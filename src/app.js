import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import helmet from 'helmet';
import { rateLimit } from 'express-rate-limit';
import multer from 'multer';
import { loadConfig } from './config.js';
import {
  getStoreSettings,
  nextProductSortOrder,
  openDatabase,
  seedDatabase,
  setSetting,
  slugExists,
} from './db.js';
import { createNanswapClient, verifyWebhookSignature } from './nanswap.js';
import {
  PASSWORD_MAX_LENGTH,
  PASSWORD_MIN_LENGTH,
  createAuth,
  hashPassword,
  simulatePasswordCheck,
  validateNewPassword,
  verifyPassword,
} from './auth.js';
import { createOrderService } from './orders.js';
import { COVERS, COVER_VALUES } from './seed-data.js';
import {
  HttpError,
  centsToAmount,
  isValidEmail,
  mimeTypeForFilename,
  normalizeEmail,
  nowIso,
  parseBool,
  parseIdParam,
  parseJsonArray,
  parsePositiveInt,
  parsePriceToCents,
  randomHex,
  slugify,
  timingSafeEqualStrings,
  toCsv,
} from './util.js';

const ALLOWED_UPLOAD_EXTENSIONS = new Set([
  '.zip',
  '.pdf',
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
  '.csv',
  '.epub',
  '.mp3',
  '.mp4',
  '.txt',
  '.md',
]);
const ALLOWED_UPLOAD_LABEL = [...ALLOWED_UPLOAD_EXTENSIONS].map((ext) => ext.slice(1)).join(', ');
const ORDER_STATUSES = ['creating', 'pending', 'completed', 'expired', 'underpaid', 'failed', 'refunded'];
const DOWNLOAD_TOKEN_RE = /^[A-Za-z0-9_-]{20,128}$/;

function asyncHandler(fn) {
  return (req, res, next) => {
    Promise.resolve(fn(req, res, next)).catch(next);
  };
}

function safeUnlink(filePath) {
  if (!filePath) return;
  try {
    fs.unlinkSync(filePath);
  } catch {
    /* ignore missing files and cleanup errors */
  }
}

function isUniqueConstraintError(err) {
  return /UNIQUE constraint failed|PRIMARY KEY/i.test(String(err?.message || ''));
}

function sanitizeFileName(raw) {
  if (typeof raw !== 'string') return '';
  const flattened = raw.replace(/\\/g, '/');
  const base = path.basename(flattened);
  return base
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/[<>:"/\\|?*]/g, '_')
    .replace(/^\.+/, '')
    .trim()
    .slice(0, 160)
    .trim();
}

function resolveDownloadName({ requestedRaw, fallbackName, ext, label = 'Download filename' }) {
  const raw = typeof requestedRaw === 'string' && requestedRaw.trim() !== '' ? requestedRaw.trim() : fallbackName;
  if (typeof raw !== 'string' || raw.trim() === '') {
    throw new HttpError(400, `${label} is required.`);
  }
  if (raw.length > 300) throw new HttpError(400, `${label} must be at most 300 characters.`);
  let name = sanitizeFileName(raw);
  if (!name) throw new HttpError(400, `${label} contains only characters that are not allowed.`);
  const nameExt = path.extname(name).toLowerCase();
  if (!nameExt) name = `${name}${ext}`;
  else if (nameExt !== ext) {
    throw new HttpError(400, `The ${label.toLowerCase()} must end in ${ext} so it matches the stored file.`);
  }
  if (name.length > 150) name = `${name.slice(0, 150 - ext.length)}${ext}`;
  return name;
}

function bodyText(body, key, { required = false, min = 0, max = 200, label = key } = {}) {
  const raw = body?.[key];
  if (Array.isArray(raw)) throw new HttpError(400, `${label} was provided more than once.`);
  let text = '';
  if (raw !== undefined && raw !== null) {
    if (typeof raw !== 'string' && typeof raw !== 'number' && typeof raw !== 'boolean') {
      throw new HttpError(400, `${label} is invalid.`);
    }
    text = String(raw).trim();
  }
  if (text === '') {
    if (required) throw new HttpError(400, `${label} is required.`);
    return '';
  }
  if (text.length < min) throw new HttpError(400, `${label} must be at least ${min} characters.`);
  if (text.length > max) throw new HttpError(400, `${label} must be at most ${max} characters.`);
  return text;
}

function parseDetailsInput(raw) {
  if (raw === undefined || raw === null) return [];
  let parts = null;
  if (Array.isArray(raw)) {
    parts = raw;
  } else if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (trimmed === '') return [];
    if (trimmed.startsWith('[')) {
      try {
        const parsed = JSON.parse(trimmed);
        if (Array.isArray(parsed)) parts = parsed;
      } catch {
        parts = null;
      }
    }
    if (parts === null) parts = trimmed.split(/\r?\n/);
  } else {
    throw new HttpError(400, 'Product details must be a list of short lines.');
  }
  const result = [];
  for (const part of parts) {
    if (typeof part !== 'string') continue;
    const text = part.trim().replace(/^[-*•]\s+/, '').trim();
    if (!text) continue;
    if (text.length > 240) throw new HttpError(400, 'Each product detail line must be 240 characters or fewer.');
    if (!result.includes(text)) result.push(text);
  }
  if (result.length > 12) throw new HttpError(400, 'Add at most 12 product detail lines.');
  return result;
}

function validateProductInput(body) {
  const title = bodyText(body, 'title', { required: true, min: 2, max: 80, label: 'Title' });
  const tagline = bodyText(body, 'tagline', { required: true, min: 4, max: 180, label: 'Short description' });
  const description = bodyText(body, 'description', { required: true, min: 10, max: 4000, label: 'Description' });

  const priceRaw = body?.price;
  if (priceRaw === undefined || priceRaw === null || (typeof priceRaw === 'string' && priceRaw.trim() === '')) {
    throw new HttpError(400, 'Price is required.');
  }
  if (typeof priceRaw !== 'string' && typeof priceRaw !== 'number') {
    throw new HttpError(400, 'Price is invalid.');
  }
  const priceCents = parsePriceToCents(typeof priceRaw === 'string' ? priceRaw.trim() : priceRaw);
  if (priceCents === null || priceCents <= 0) {
    throw new HttpError(400, 'Enter a price like 24 or 24.00 (between 0.01 and 9999999.99).');
  }

  const category = bodyText(body, 'category', { required: true, min: 2, max: 40, label: 'Category' });
  const format = bodyText(body, 'format', { required: true, min: 2, max: 60, label: 'Format label' });
  const cover = bodyText(body, 'cover', { required: true, max: 120, label: 'Cover' });
  if (!COVER_VALUES.has(cover)) throw new HttpError(400, 'Choose one of the available cover designs.');

  const details = parseDetailsInput(body?.details);

  let sortOrder;
  const sortRaw = bodyText(body, 'sortOrder', { max: 12, label: 'Sort order' });
  if (sortRaw !== '') {
    if (!/^\d{1,6}$/.test(sortRaw)) throw new HttpError(400, 'Sort order must be a whole number between 0 and 999999.');
    sortOrder = Number(sortRaw);
  }

  let active;
  const activeRaw = body?.active;
  if (activeRaw !== undefined && activeRaw !== null && activeRaw !== '') {
    active = parseBool(activeRaw);
    if (active === null) throw new HttpError(400, 'Active must be true or false.');
  }

  const slugRaw = bodyText(body, 'slug', { max: 80, label: 'URL slug' });
  const fileNameRaw = bodyText(body, 'fileName', { max: 300, label: 'Download filename' });

  return { title, tagline, description, priceCents, category, format, cover, details, sortOrder, active, slugRaw, fileNameRaw };
}

function parseOffset(value) {
  if (typeof value !== 'string' || !/^\d{1,9}$/.test(value)) return 0;
  return Number(value);
}

function escapeLike(value) {
  return value.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

function serializePublicProduct(row, currency) {
  return {
    id: row.id,
    slug: row.slug,
    title: row.title,
    tagline: row.tagline,
    description: row.description,
    priceCents: row.price_cents,
    price: centsToAmount(row.price_cents),
    currency,
    category: row.category,
    format: row.format,
    cover: row.cover,
    details: parseJsonArray(row.details),
  };
}

function serializeAdminProduct(row) {
  return {
    id: row.id,
    slug: row.slug,
    title: row.title,
    tagline: row.tagline,
    description: row.description,
    priceCents: row.price_cents,
    price: centsToAmount(row.price_cents),
    category: row.category,
    format: row.format,
    cover: row.cover,
    details: parseJsonArray(row.details),
    fileName: row.file_name,
    fileSize: row.file_size,
    active: Boolean(row.active),
    sortOrder: row.sort_order,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function summarizeOrderRow(row) {
  return {
    id: row.id,
    orderNumber: row.order_number,
    email: row.email,
    status: row.status,
    paymentStatus: row.payment_status,
    currency: row.currency,
    subtotalCents: row.subtotal_cents,
    subtotal: centsToAmount(row.subtotal_cents),
    itemCount: Number(row.item_count ?? 0),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    paidAt: row.paid_at || null,
    lastError: row.last_error || null,
  };
}

export function createApp({ config: providedConfig, env = process.env, fetchImpl, logger = console } = {}) {
  const config = providedConfig || loadConfig(env);
  const db = openDatabase(config);
  try {
    seedDatabase(db, config, logger);
  } catch (err) {
    try {
      db.close();
    } catch {
      /* ignore */
    }
    throw err;
  }

  const nanswap = createNanswapClient(config, { fetchImpl });
  const auth = createAuth({ db, config });
  const orders = createOrderService({ db, config, nanswap, logger });

  let closed = false;
  function close() {
    if (closed) return;
    closed = true;
    try {
      db.close();
    } catch {
      /* ignore */
    }
  }

  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', config.isProduction ? 1 : false);

  app.use(
    helmet({
      contentSecurityPolicy: {
        useDefaults: true,
        directives: {
          defaultSrc: ["'self'"],
          scriptSrc: ["'self'"],
          styleSrc: ["'self'"],
          imgSrc: ["'self'", 'data:'],
          fontSrc: ["'self'"],
          connectSrc: ["'self'"],
          objectSrc: ["'none'"],
          baseUri: ["'self'"],
          formAction: ["'self'"],
          frameAncestors: ["'none'"],
          upgradeInsecureRequests: config.isProduction ? [] : null,
        },
      },
      crossOriginEmbedderPolicy: false,
      hsts: config.isProduction ? { maxAge: 15552000, includeSubDomains: true } : false,
      referrerPolicy: { policy: 'strict-origin-when-cross-origin' },
    })
  );

  app.use(
    express.static(config.publicDir, {
      index: false,
      redirect: false,
      etag: true,
      maxAge: config.isProduction ? 600_000 : 0,
    })
  );

  // General API headers and JSON body parsing.
  app.use('/api', (req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    next();
  });
  app.use('/api', express.json({ limit: '100kb', type: ['application/json', 'application/*+json'] }));

  function makeRateLimiter({ windowMs, limit, message, code = 'rate_limited' }) {
    return rateLimit({
      windowMs,
      limit,
      standardHeaders: 'draft-8',
      legacyHeaders: false,
      skip: () => config.disableRateLimits,
      handler: (req, res) => {
        res.status(429).json({ error: message, code });
      },
    });
  }

  const orderLimiter = makeRateLimiter({
    ...config.orderRateLimit,
    message: 'Too many checkout attempts from this address. Please wait a few minutes and try again.',
  });
  const authLimiter = makeRateLimiter({
    ...config.adminAuthRateLimit,
    message: 'Too many sign-in attempts. Please wait a few minutes and try again.',
  });
  const adminApiLimiter = makeRateLimiter({
    ...config.adminApiRateLimit,
    message: 'Too many admin requests. Please slow down and try again shortly.',
  });

  // ---------------------------------------------------------------------------
  // Public API
  // ---------------------------------------------------------------------------

  app.get('/api/health', (req, res) => {
    res.json({ ok: true, service: 'halftone', time: nowIso() });
  });

  app.get('/api/store', (req, res) => {
    const settings = getStoreSettings(db, config);
    const rows = db.prepare('SELECT * FROM products WHERE active = 1 ORDER BY sort_order ASC, id ASC').all();
    res.json({
      store: {
        name: settings.storeName,
        tagline: settings.tagline,
        announcement: settings.announcement,
        supportEmail: settings.supportEmail,
      },
      currency: config.currency,
      paymentsEnabled: nanswap.configured,
      products: rows.map((row) => serializePublicProduct(row, config.currency)),
    });
  });

  app.post(
    '/api/orders',
    orderLimiter,
    asyncHandler(async (req, res) => {
      const body = req.body;
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        throw new HttpError(400, 'Invalid request body.');
      }
      const result = await orders.createOrder({ email: body.email, items: body.items });
      res.status(201).json(result);
    })
  );

  app.get(
    '/api/orders/:token',
    asyncHandler(async (req, res) => {
      const order = await orders.getPublicOrderByToken(req.params.token);
      if (!order) throw new HttpError(404, 'We could not find that order.');
      res.json({ order });
    })
  );

  app.get('/api/downloads/:token', (req, res, next) => {
    try {
      const token = req.params.token;
      if (typeof token !== 'string' || !DOWNLOAD_TOKEN_RE.test(token)) {
        throw new HttpError(404, 'Download not found.');
      }
      const row = db
        .prepare(
          `SELECT oi.file_name, oi.file_path, o.status AS order_status, o.order_number
             FROM order_items oi
             JOIN orders o ON o.id = oi.order_id
            WHERE oi.download_token = ?`
        )
        .get(token);
      if (!row) throw new HttpError(404, 'Download not found.');
      if (row.order_status !== 'completed') {
        throw new HttpError(403, 'This download unlocks once the payment for the order is confirmed.', {
          code: 'payment_required',
        });
      }
      const base = path.resolve(config.filesDir);
      const absolutePath = path.resolve(base, row.file_path);
      if (absolutePath === base || !absolutePath.startsWith(base + path.sep)) {
        throw new HttpError(404, 'The file for this download is unavailable.');
      }
      let stat;
      try {
        stat = fs.statSync(absolutePath);
      } catch {
        stat = null;
      }
      if (!stat || !stat.isFile()) {
        logger.error?.(`[downloads] File missing for order ${row.order_number}: ${row.file_path}`);
        throw new HttpError(404, 'The file for this download is unavailable. Please contact support.');
      }

      res.setHeader('Cache-Control', 'private, no-store');
      res.setHeader('Content-Type', mimeTypeForFilename(row.file_name));
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.download(absolutePath, row.file_name, { dotfiles: 'deny' }, (err) => {
        if (!err) return;
        if (res.headersSent) {
          res.destroy();
          return;
        }
        if (err.code === 'ENOENT') {
          res.status(404).json({ error: 'The file for this download is unavailable. Please contact support.' });
        } else {
          next(err);
        }
      });
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/webhooks/nanswap', (req, res, next) => {
    try {
      if (!config.nanswapWebhookSecret) {
        logger.warn?.('[webhook] Received a Nanswap webhook, but NANSWAP_PAY_WEBHOOK_SECRET is not set.');
        res.status(503).json({ error: 'Webhook handling is not configured.' });
        return;
      }
      const payload = req.body;
      if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
        res.status(400).json({ error: 'Invalid webhook payload.' });
        return;
      }
      const signature = req.get('x-nanswap-sig');
      if (!verifyWebhookSignature(payload, signature, config.nanswapWebhookSecret)) {
        logger.warn?.('[webhook] Rejected a Nanswap webhook with an invalid signature.');
        res.status(401).json({ error: 'Invalid webhook signature.' });
        return;
      }
      try {
        const result = orders.processWebhook(payload);
        res.status(200).json({ received: true, duplicate: !result.changed, status: result.order.status });
      } catch (err) {
        if (err instanceof HttpError) {
          logger.warn?.(`[webhook] ${err.status}: ${err.message}`);
          res.status(err.status).json({ error: err.message });
          return;
        }
        throw err;
      }
    } catch (err) {
      next(err);
    }
  });

  // ---------------------------------------------------------------------------
  // Admin API
  // ---------------------------------------------------------------------------

  function isAllowedOrigin(origin, req) {
    let parsed;
    try {
      parsed = new URL(origin);
    } catch {
      return false;
    }
    if (parsed.origin !== origin) return false;
    const allowed = new Set([config.appUrl]);
    const host = req.get('host');
    if (host) allowed.add(`${req.protocol}://${host}`);
    return allowed.has(parsed.origin);
  }

  function sameOriginGuard(req, res, next) {
    if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') return next();
    const reject = () => res.status(403).json({ error: 'Cross-origin request blocked.', code: 'cross_origin_blocked' });
    const fetchSite = String(req.headers['sec-fetch-site'] || '').toLowerCase();
    if (fetchSite === 'cross-site') return reject();
    const origin = req.headers.origin;
    const referer = req.headers.referer;
    if (origin !== undefined) {
      if (typeof origin !== 'string' || origin === '' || origin === 'null' || !isAllowedOrigin(origin, req)) {
        return reject();
      }
      return next();
    }
    if (referer !== undefined) {
      if (typeof referer !== 'string' || referer === '') return reject();
      let refererOrigin;
      try {
        refererOrigin = new URL(referer).origin;
      } catch {
        return reject();
      }
      if (!isAllowedOrigin(refererOrigin, req)) return reject();
      return next();
    }
    // Non-browser clients (curl, tests) do not send Origin or Referer.
    return next();
  }

  const admin = express.Router();

  function adminCount() {
    return Number(db.prepare('SELECT COUNT(*) AS count FROM admins').get().count);
  }

  function signupConfigured() {
    return Boolean(config.adminEmail && config.adminSignupCode);
  }

  admin.get('/session', (req, res) => {
    const sessionAdmin = auth.getAdminFromRequest(req);
    const configured = signupConfigured();
    res.json({
      admin: sessionAdmin ? { id: sessionAdmin.id, email: sessionAdmin.email } : null,
      signupOpen: adminCount() === 0 && configured,
      signupConfigured: configured,
      passwordMinLength: PASSWORD_MIN_LENGTH,
    });
  });

  admin.post(
    '/signup',
    authLimiter,
    asyncHandler(async (req, res) => {
      if (adminCount() > 0) {
        throw new HttpError(403, 'Admin signup is closed because an administrator account already exists.', {
          code: 'signup_closed',
        });
      }
      if (!signupConfigured()) {
        throw new HttpError(
          403,
          'Admin signup is not configured. Add ADMIN_EMAIL and ADMIN_SIGNUP_CODE to the server environment, then restart.',
          { code: 'signup_not_configured' }
        );
      }
      const email = normalizeEmail(req.body?.email);
      const signupCode = typeof req.body?.signupCode === 'string' ? req.body.signupCode : '';
      const password = typeof req.body?.password === 'string' ? req.body.password : '';
      if (!isValidEmail(email)) throw new HttpError(400, 'Enter a valid email address.');
      if (!signupCode) throw new HttpError(400, 'Enter the signup code from the server configuration.');
      const passwordProblem = validateNewPassword(password);
      if (passwordProblem) throw new HttpError(400, passwordProblem);

      // Compare both values in constant time without short-circuiting.
      const emailOk = timingSafeEqualStrings(email, config.adminEmail);
      const codeOk = timingSafeEqualStrings(signupCode, config.adminSignupCode);
      if (!emailOk || !codeOk) {
        throw new HttpError(403, 'The signup email or code does not match the server configuration.', {
          code: 'signup_rejected',
        });
      }

      const passwordHash = await hashPassword(password);

      let adminId;
      db.exec('BEGIN IMMEDIATE');
      try {
        // Re-check after the async hash so two simultaneous signups cannot both succeed.
        if (adminCount() > 0) {
          throw new HttpError(403, 'Admin signup is closed because an administrator account already exists.', {
            code: 'signup_closed',
          });
        }
        const result = db
          .prepare('INSERT INTO admins (email, password_hash, created_at) VALUES (?, ?, ?)')
          .run(email, passwordHash, nowIso());
        adminId = Number(result.lastInsertRowid);
        db.exec('COMMIT');
      } catch (err) {
        try {
          db.exec('ROLLBACK');
        } catch {
          /* ignore */
        }
        if (isUniqueConstraintError(err)) {
          throw new HttpError(403, 'Admin signup is closed because an administrator account already exists.', {
            code: 'signup_closed',
          });
        }
        throw err;
      }

      const token = auth.createSession(adminId);
      auth.setSessionCookie(res, token);
      logger.info?.(`[admin] Created the first administrator account (${email}). Signup is now closed.`);
      res.status(201).json({ admin: { id: adminId, email } });
    })
  );

  admin.post(
    '/login',
    authLimiter,
    asyncHandler(async (req, res) => {
      const email = normalizeEmail(req.body?.email);
      const password = typeof req.body?.password === 'string' ? req.body.password : '';
      if (!email || !password || password.length > PASSWORD_MAX_LENGTH) {
        throw new HttpError(400, 'Enter your email and password.');
      }
      const row = db.prepare('SELECT * FROM admins WHERE email = ?').get(email);
      if (!row) {
        await simulatePasswordCheck(password);
        throw new HttpError(401, 'Invalid email or password.');
      }
      const valid = await verifyPassword(password, row.password_hash);
      if (!valid) throw new HttpError(401, 'Invalid email or password.');
      const token = auth.createSession(row.id);
      auth.setSessionCookie(res, token);
      res.json({ admin: { id: row.id, email: row.email } });
    })
  );

  admin.post('/logout', (req, res) => {
    auth.destroySession(req);
    auth.clearSessionCookie(res);
    res.json({ ok: true });
  });

  // Everything below requires a valid admin session.
  admin.use(auth.requireAdmin);

  admin.post(
    '/password',
    asyncHandler(async (req, res) => {
      const currentPassword = typeof req.body?.currentPassword === 'string' ? req.body.currentPassword : '';
      const newPassword = typeof req.body?.newPassword === 'string' ? req.body.newPassword : '';
      if (!currentPassword) throw new HttpError(400, 'Enter your current password.');
      const problem = validateNewPassword(newPassword);
      if (problem) throw new HttpError(400, problem);
      if (newPassword === currentPassword) {
        throw new HttpError(400, 'Choose a password that is different from your current one.');
      }
      const row = db.prepare('SELECT * FROM admins WHERE id = ?').get(req.admin.id);
      if (!row) throw new HttpError(401, 'Please sign in to continue.');
      const valid = await verifyPassword(currentPassword, row.password_hash);
      if (!valid) throw new HttpError(400, 'Your current password is incorrect.');
      const passwordHash = await hashPassword(newPassword);
      db.prepare('UPDATE admins SET password_hash = ? WHERE id = ?').run(passwordHash, row.id);
      // Revoke every existing session (including any stolen cookie), then sign this browser back in.
      auth.destroyAllSessions(row.id);
      const token = auth.createSession(row.id);
      auth.setSessionCookie(res, token);
      res.json({ ok: true });
    })
  );

  admin.get('/settings', (req, res) => {
    res.json({ settings: getStoreSettings(db, config), currency: config.currency });
  });

  admin.put(
    '/settings',
    asyncHandler(async (req, res) => {
      const storeName = bodyText(req.body, 'storeName', { required: true, min: 1, max: 60, label: 'Store name' });
      const tagline = bodyText(req.body, 'tagline', { required: true, min: 1, max: 160, label: 'Tagline' });
      const announcement = bodyText(req.body, 'announcement', { max: 240, label: 'Announcement' });
      const supportRaw = bodyText(req.body, 'supportEmail', { max: 254, label: 'Support email' });
      const supportEmail = supportRaw.toLowerCase();
      if (supportEmail && !isValidEmail(supportEmail)) {
        throw new HttpError(400, 'Support email must be a valid email address, or left blank.');
      }
      db.exec('BEGIN IMMEDIATE');
      try {
        setSetting(db, 'store_name', storeName);
        setSetting(db, 'store_tagline', tagline);
        setSetting(db, 'store_announcement', announcement);
        setSetting(db, 'store_support_email', supportEmail);
        db.exec('COMMIT');
      } catch (err) {
        try {
          db.exec('ROLLBACK');
        } catch {
          /* ignore */
        }
        throw err;
      }
      res.json({ settings: getStoreSettings(db, config) });
    })
  );

  admin.get('/stats', (req, res) => {
    const productRow = db
      .prepare('SELECT COUNT(*) AS total, COALESCE(SUM(CASE WHEN active = 1 THEN 1 ELSE 0 END), 0) AS active FROM products')
      .get();
    const statusRows = db.prepare('SELECT status, COUNT(*) AS count FROM orders GROUP BY status').all();
    const byStatus = Object.fromEntries(ORDER_STATUSES.map((status) => [status, 0]));
    let totalOrders = 0;
    for (const row of statusRows) {
      byStatus[row.status] = Number(row.count);
      totalOrders += Number(row.count);
    }
    const revenueRow = db
      .prepare("SELECT COALESCE(SUM(subtotal_cents), 0) AS cents FROM orders WHERE status = 'completed'")
      .get();
    const customerRow = db
      .prepare("SELECT COUNT(DISTINCT email) AS count FROM orders WHERE status = 'completed'")
      .get();
    const recentOrders = db
      .prepare(
        `SELECT o.*, (SELECT COUNT(*) FROM order_items oi WHERE oi.order_id = o.id) AS item_count
           FROM orders o
          ORDER BY o.created_at DESC, o.id DESC
          LIMIT 5`
      )
      .all()
      .map(summarizeOrderRow);

    res.json({
      stats: {
        products: { total: Number(productRow.total), active: Number(productRow.active) },
        orders: { total: totalOrders, completed: byStatus.completed, byStatus },
        revenueCents: Number(revenueRow.cents),
        revenue: centsToAmount(revenueRow.cents),
        customers: Number(customerRow.count),
        currency: config.currency,
        recentOrders,
      },
      setup: {
        paymentsConfigured: nanswap.configured,
        webhookSecretConfigured: Boolean(config.nanswapWebhookSecret),
        webhookUrl: `${config.appUrl}/api/webhooks/nanswap`,
        webhookReachable: config.callbackEligible,
        appUrl: config.appUrl,
        appUrlIsPublic: config.callbackEligible,
        appUrlIsHttps: config.appUrl.startsWith('https://'),
        isProduction: config.isProduction,
        adminBootstrapConfigured: signupConfigured(),
        currency: config.currency,
      },
    });
  });

  function buildOrderFilters(query) {
    const where = [];
    const params = [];
    const status = typeof query.status === 'string' ? query.status.trim().toLowerCase() : '';
    if (status) {
      if (!ORDER_STATUSES.includes(status)) throw new HttpError(400, 'Unknown order status filter.');
      where.push('o.status = ?');
      params.push(status);
    }
    const q = typeof query.q === 'string' ? query.q.trim() : '';
    if (q.length > 100) throw new HttpError(400, 'Search query is too long.');
    if (q) {
      const pattern = `%${escapeLike(q)}%`;
      where.push(
        "(o.order_number LIKE ? ESCAPE '\\' OR o.email LIKE ? ESCAPE '\\' OR o.nanswap_invoice_id LIKE ? ESCAPE '\\')"
      );
      params.push(pattern, pattern, pattern);
    }
    return { whereSql: where.length > 0 ? `WHERE ${where.join(' AND ')}` : '', params, status, q };
  }

  admin.get('/orders/export.csv', (req, res) => {
    const { whereSql, params } = buildOrderFilters(req.query);
    const rows = db
      .prepare(
        `SELECT o.*,
                (SELECT GROUP_CONCAT(oi.title, '; ') FROM order_items oi WHERE oi.order_id = o.id) AS items_label,
                (SELECT COUNT(*) FROM order_items oi WHERE oi.order_id = o.id) AS item_count
           FROM orders o
           ${whereSql}
          ORDER BY o.created_at DESC, o.id DESC
          LIMIT 10000`
      )
      .all(...params);
    const header = [
      'Order number',
      'Created at',
      'Status',
      'Provider status',
      'Email',
      'Items',
      'Item count',
      'Currency',
      'Subtotal',
      'Paid at',
      'Refunded at',
      'Nanswap invoice id',
      'Payout hash',
      'Last error',
    ];
    const body = rows.map((row) => [
      row.order_number,
      row.created_at,
      row.status,
      row.payment_status,
      row.email,
      row.items_label || '',
      Number(row.item_count || 0),
      row.currency,
      centsToAmount(row.subtotal_cents),
      row.paid_at || '',
      row.refunded_at || '',
      row.nanswap_invoice_id || '',
      row.payout_hash || '',
      row.last_error || '',
    ]);
    const csv = toCsv([header, ...body]);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="halftone-orders-${nowIso().slice(0, 10)}.csv"`);
    res.send(csv);
  });

  admin.get('/orders', (req, res) => {
    const { whereSql, params, status, q } = buildOrderFilters(req.query);
    const limit = Math.min(parsePositiveInt(req.query.limit, 25), 100);
    const offset = parseOffset(req.query.offset);
    const total = Number(db.prepare(`SELECT COUNT(*) AS count FROM orders o ${whereSql}`).get(...params).count);
    const rows = db
      .prepare(
        `SELECT o.*, (SELECT COUNT(*) FROM order_items oi WHERE oi.order_id = o.id) AS item_count
           FROM orders o
           ${whereSql}
          ORDER BY o.created_at DESC, o.id DESC
          LIMIT ? OFFSET ?`
      )
      .all(...params, limit, offset);
    res.json({
      orders: rows.map(summarizeOrderRow),
      total,
      limit,
      offset,
      filters: { status, q },
      statuses: ORDER_STATUSES,
    });
  });

  admin.post(
    '/orders/:id/sync',
    asyncHandler(async (req, res) => {
      const id = parseIdParam(req.params.id);
      if (id === null) throw new HttpError(400, 'Invalid order id.');
      const existing = db.prepare('SELECT id FROM orders WHERE id = ?').get(id);
      if (!existing) throw new HttpError(404, 'Order not found.');
      await orders.syncOrder(id);
      res.json({ order: orders.getAdminOrder(id) });
    })
  );

  admin.get('/orders/:id', (req, res) => {
    const id = parseIdParam(req.params.id);
    if (id === null) throw new HttpError(400, 'Invalid order id.');
    const order = orders.getAdminOrder(id);
    if (!order) throw new HttpError(404, 'Order not found.');
    res.json({ order });
  });

  admin.get('/products', (req, res) => {
    const rows = db.prepare('SELECT * FROM products ORDER BY sort_order ASC, id ASC').all();
    res.json({ products: rows.map(serializeAdminProduct), covers: COVERS });
  });

  function isStoredFileReferenced(storedName) {
    if (db.prepare('SELECT 1 AS found FROM products WHERE file_path = ? LIMIT 1').get(storedName)) return true;
    if (db.prepare('SELECT 1 AS found FROM order_items WHERE file_path = ? LIMIT 1').get(storedName)) return true;
    return false;
  }

  function removeFileIfUnreferenced(storedName) {
    if (!storedName) return;
    if (isStoredFileReferenced(storedName)) return;
    const base = path.resolve(config.filesDir);
    const absolute = path.resolve(base, storedName);
    if (absolute === base || !absolute.startsWith(base + path.sep)) return;
    try {
      fs.unlinkSync(absolute);
    } catch (err) {
      if (err.code !== 'ENOENT') logger.warn?.(`[admin] Could not remove unreferenced file ${storedName}: ${err.message}`);
    }
  }

  const upload = multer({
    storage: multer.diskStorage({
      destination: (req, file, cb) => cb(null, config.tmpDir),
      filename: (req, file, cb) => {
        const ext = path.extname(file.originalname || '').toLowerCase();
        cb(null, `upload-${Date.now()}-${randomHex(10)}${ALLOWED_UPLOAD_EXTENSIONS.has(ext) ? ext : '.part'}`);
      },
    }),
    limits: { fileSize: config.maxUploadBytes, files: 1, fields: 30, fieldSize: 128 * 1024 },
    fileFilter: (req, file, cb) => {
      const ext = path.extname(file.originalname || '').toLowerCase();
      if (!ALLOWED_UPLOAD_EXTENSIONS.has(ext)) {
        cb(
          new HttpError(
            400,
            `Unsupported file type "${ext || 'unknown'}". Allowed extensions: ${ALLOWED_UPLOAD_LABEL}.`
          )
        );
        return;
      }
      cb(null, true);
    },
  });

  function makeSlugForCreate(slugRaw, title) {
    const explicit = slugify(slugRaw);
    if (slugRaw && !explicit) {
      throw new HttpError(400, 'URL slug must contain at least one letter or number.');
    }
    if (explicit) {
      if (slugExists(db, explicit)) {
        throw new HttpError(409, 'That URL slug is already in use. Choose another one.', { code: 'slug_taken' });
      }
      return explicit;
    }
    const base = slugify(title) || 'product';
    let candidate = base;
    let suffix = 2;
    while (slugExists(db, candidate)) {
      candidate = `${base.slice(0, 64)}-${suffix}`;
      suffix += 1;
      if (suffix > 500) throw new HttpError(500, 'Could not generate a unique URL slug. Enter one manually.');
    }
    return candidate;
  }

  function makeSlugForUpdate(slugRaw, title, existing) {
    if (!slugRaw) return existing.slug;
    const next = slugify(slugRaw);
    if (!next) throw new HttpError(400, 'URL slug must contain at least one letter or number.');
    if (next !== existing.slug && slugExists(db, next, existing.id)) {
      throw new HttpError(409, 'That URL slug is already in use. Choose another one.', { code: 'slug_taken' });
    }
    return next;
  }

  admin.post(
    '/products',
    upload.single('file'),
    asyncHandler(async (req, res) => {
      const tmpPath = req.file?.path || null;
      let destPath = null;
      try {
        const input = validateProductInput(req.body);
        if (!req.file) throw new HttpError(400, 'Choose a digital file to sell with this product.');
        const ext = path.extname(req.file.filename).toLowerCase();
        if (!ALLOWED_UPLOAD_EXTENSIONS.has(ext)) {
          throw new HttpError(400, `Unsupported file type. Allowed extensions: ${ALLOWED_UPLOAD_LABEL}.`);
        }
        const slug = makeSlugForCreate(input.slugRaw, input.title);
        const fileName = resolveDownloadName({
          requestedRaw: input.fileNameRaw,
          fallbackName: req.file.originalname || `download${ext}`,
          ext,
        });
        const storedName = `upload-${randomHex(16)}${ext}`;
        destPath = path.join(config.filesDir, storedName);
        fs.renameSync(req.file.path, destPath);
        const size = fs.statSync(destPath).size;
        const now = nowIso();
        const sortOrder = input.sortOrder ?? nextProductSortOrder(db);
        const active = input.active ?? true;
        const result = db
          .prepare(
            `INSERT INTO products
              (slug, title, tagline, description, price_cents, category, format, cover, details,
               file_name, file_path, file_size, active, sort_order, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .run(
            slug,
            input.title,
            input.tagline,
            input.description,
            input.priceCents,
            input.category,
            input.format,
            input.cover,
            JSON.stringify(input.details),
            fileName,
            storedName,
            size,
            active ? 1 : 0,
            sortOrder,
            now,
            now
          );
        const row = db.prepare('SELECT * FROM products WHERE id = ?').get(Number(result.lastInsertRowid));
        res.status(201).json({ product: serializeAdminProduct(row) });
      } catch (err) {
        safeUnlink(tmpPath);
        safeUnlink(destPath);
        if (isUniqueConstraintError(err)) {
          throw new HttpError(409, 'That URL slug is already in use. Choose another one.', { code: 'slug_taken' });
        }
        throw err;
      }
    })
  );

  admin.put(
    '/products/:id',
    upload.single('file'),
    asyncHandler(async (req, res) => {
      const tmpPath = req.file?.path || null;
      let destPath = null;
      try {
        const id = parseIdParam(req.params.id);
        if (id === null) throw new HttpError(400, 'Invalid product id.');
        const existing = db.prepare('SELECT * FROM products WHERE id = ?').get(id);
        if (!existing) throw new HttpError(404, 'Product not found.');

        const input = validateProductInput(req.body);
        const slug = makeSlugForUpdate(input.slugRaw, input.title, existing);

        let nextStoredName = existing.file_path;
        let nextFileSize = existing.file_size;
        let nextExt = path.extname(existing.file_path).toLowerCase();
        if (req.file) {
          nextExt = path.extname(req.file.filename).toLowerCase();
          if (!ALLOWED_UPLOAD_EXTENSIONS.has(nextExt)) {
            throw new HttpError(400, `Unsupported file type. Allowed extensions: ${ALLOWED_UPLOAD_LABEL}.`);
          }
          nextStoredName = `upload-${randomHex(16)}${nextExt}`;
          destPath = path.join(config.filesDir, nextStoredName);
          fs.renameSync(req.file.path, destPath);
          nextFileSize = fs.statSync(destPath).size;
        }

        const fileName = resolveDownloadName({
          requestedRaw: input.fileNameRaw,
          fallbackName: req.file ? req.file.originalname || `download${nextExt}` : existing.file_name,
          ext: nextExt,
        });

        const active = input.active ?? Boolean(existing.active);
        const sortOrder = input.sortOrder ?? existing.sort_order;
        const now = nowIso();
        try {
          db.prepare(
            `UPDATE products
                SET slug = ?, title = ?, tagline = ?, description = ?, price_cents = ?, category = ?,
                    format = ?, cover = ?, details = ?, file_name = ?, file_path = ?, file_size = ?,
                    active = ?, sort_order = ?, updated_at = ?
              WHERE id = ?`
          ).run(
            slug,
            input.title,
            input.tagline,
            input.description,
            input.priceCents,
            input.category,
            input.format,
            input.cover,
            JSON.stringify(input.details),
            fileName,
            nextStoredName,
            nextFileSize,
            active ? 1 : 0,
            sortOrder,
            now,
            id
          );
        } catch (err) {
          if (isUniqueConstraintError(err)) {
            throw new HttpError(409, 'That URL slug is already in use. Choose another one.', { code: 'slug_taken' });
          }
          throw err;
        }

        const row = db.prepare('SELECT * FROM products WHERE id = ?').get(id);
        if (existing.file_path !== nextStoredName) removeFileIfUnreferenced(existing.file_path);
        res.json({ product: serializeAdminProduct(row) });
      } catch (err) {
        safeUnlink(tmpPath);
        safeUnlink(destPath);
        throw err;
      }
    })
  );

  admin.patch('/products/:id/active', (req, res) => {
    const id = parseIdParam(req.params.id);
    if (id === null) throw new HttpError(400, 'Invalid product id.');
    const existing = db.prepare('SELECT * FROM products WHERE id = ?').get(id);
    if (!existing) throw new HttpError(404, 'Product not found.');
    const active = parseBool(req.body?.active);
    if (active === null) throw new HttpError(400, 'Active must be true or false.');
    db.prepare('UPDATE products SET active = ?, updated_at = ? WHERE id = ?').run(active ? 1 : 0, nowIso(), id);
    const row = db.prepare('SELECT * FROM products WHERE id = ?').get(id);
    res.json({ product: serializeAdminProduct(row) });
  });

  admin.delete('/products/:id', (req, res) => {
    const id = parseIdParam(req.params.id);
    if (id === null) throw new HttpError(400, 'Invalid product id.');
    const existing = db.prepare('SELECT * FROM products WHERE id = ?').get(id);
    if (!existing) throw new HttpError(404, 'Product not found.');
    const used = Number(db.prepare('SELECT COUNT(*) AS count FROM order_items WHERE product_id = ?').get(id).count);
    if (used > 0) {
      throw new HttpError(
        409,
        'This product appears in existing orders, so it cannot be deleted. Deactivate it instead to remove it from the storefront.',
        { code: 'product_in_orders' }
      );
    }
    db.prepare('DELETE FROM products WHERE id = ?').run(id);
    removeFileIfUnreferenced(existing.file_path);
    res.json({ ok: true });
  });

  app.use('/api/admin', adminApiLimiter, sameOriginGuard, admin);

  // Unknown API routes always answer with JSON (must come after the admin mount).
  app.use('/api', (req, res) => {
    res.status(404).json({ error: 'Not found.' });
  });

  // ---------------------------------------------------------------------------
  // SPA pages and static fallbacks
  // ---------------------------------------------------------------------------

  app.use((req, res, next) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') return next();
    if (req.path.startsWith('/api/')) return next();
    if (req.path.includes('.')) return next();
    if (!req.accepts('html')) return next();
    const isAdmin = req.path === '/admin' || req.path.startsWith('/admin/');
    res.setHeader('Cache-Control', 'no-cache');
    // Pass `root` so dot-directories above the app (e.g. ~/.deepai-code) are not treated as dotfiles.
    res.sendFile(isAdmin ? 'admin.html' : 'index.html', { root: config.publicDir }, (err) => {
      if (err && !res.headersSent) next(err);
    });
  });

  app.use((req, res) => {
    res.status(404).type('text/plain').send('Not found.');
  });

  // ---------------------------------------------------------------------------
  // Error handling
  // ---------------------------------------------------------------------------

  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    if (res.headersSent) {
      if (req.path.startsWith('/api/')) return res.destroy();
      return next(err);
    }

    if (err instanceof multer.MulterError) {
      const status = err.code === 'LIMIT_FILE_SIZE' ? 413 : 400;
      const message =
        err.code === 'LIMIT_FILE_SIZE'
          ? `That file is larger than the ${Math.round(config.maxUploadBytes / (1024 * 1024))} MB upload limit.`
          : err.code === 'LIMIT_UNEXPECTED_FILE' || err.code === 'LIMIT_FILE_COUNT'
            ? 'Only one file can be uploaded per product.'
            : 'The upload could not be processed. Check the form and try again.';
      res.status(status).json({ error: message, code: 'upload_failed' });
      return;
    }

    if (err instanceof HttpError) {
      if (err.headers) {
        for (const [key, value] of Object.entries(err.headers)) res.setHeader(key, value);
      }
      res.status(err.status).json({
        error: err.message,
        ...(err.code ? { code: err.code } : {}),
      });
      return;
    }

    if (err && (err.type === 'entity.parse.failed' || (err instanceof SyntaxError && err.status === 400))) {
      res.status(400).json({ error: 'Request body must be valid JSON.' });
      return;
    }
    if (err && err.type === 'entity.too.large') {
      res.status(413).json({ error: 'Request body is too large.' });
      return;
    }

    logger.error?.('[error] Unhandled request error:', err);
    const message = 'Something went wrong on our side. Please try again.';
    if (req.path.startsWith('/api/')) {
      res.status(500).json({ error: message });
    } else {
      res.status(500).type('text/plain').send(message);
    }
  });

  // Expose the prepared statements/collections used by tests and graceful shutdown.
  return { app, db, close, config, orders };
}
