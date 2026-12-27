import crypto from 'node:crypto';
import { promisify } from 'node:util';
import { nowIso, randomToken } from './util.js';

const scrypt = promisify(crypto.scrypt);
const SCRYPT_PARAMS = { N: 32768, r: 8, p: 1, maxmem: 96 * 1024 * 1024 };
const KEY_LENGTH = 64;
const SCRYPT_MAXMEM_VERIFY = 192 * 1024 * 1024;
const COOKIE_NAME = 'admin_session';

export const PASSWORD_MIN_LENGTH = 12;
export const PASSWORD_MAX_LENGTH = 200;

export async function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const derived = await scrypt(password, salt, KEY_LENGTH, SCRYPT_PARAMS);
  return [
    'scrypt',
    SCRYPT_PARAMS.N,
    SCRYPT_PARAMS.r,
    SCRYPT_PARAMS.p,
    salt.toString('base64url'),
    Buffer.from(derived).toString('base64url'),
  ].join('$');
}

export async function verifyPassword(password, stored) {
  try {
    const parts = String(stored).split('$');
    if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
    const N = Number(parts[1]);
    const r = Number(parts[2]);
    const p = Number(parts[3]);
    if (
      !Number.isInteger(N) || N < 2 || N > 131072 ||
      !Number.isInteger(r) || r < 1 || r > 32 ||
      !Number.isInteger(p) || p < 1 || p > 16
    ) {
      return false;
    }
    const salt = Buffer.from(parts[4], 'base64url');
    const expected = Buffer.from(parts[5], 'base64url');
    if (salt.length < 8 || expected.length < 16) return false;
    const derived = Buffer.from(await scrypt(password, salt, expected.length, { N, r, p, maxmem: SCRYPT_MAXMEM_VERIFY }));
    return derived.length === expected.length && crypto.timingSafeEqual(derived, expected);
  } catch {
    return false;
  }
}

/** Burns the same scrypt effort as a real password check (used for unknown emails). */
export async function simulatePasswordCheck(password) {
  try {
    await scrypt(String(password), Buffer.alloc(16), KEY_LENGTH, SCRYPT_PARAMS);
  } catch {
    /* ignore */
  }
}

export function validateNewPassword(password) {
  if (typeof password !== 'string' || password.length < PASSWORD_MIN_LENGTH) {
    return `Password must be at least ${PASSWORD_MIN_LENGTH} characters long.`;
  }
  if (password.length > PASSWORD_MAX_LENGTH) {
    return `Password must be at most ${PASSWORD_MAX_LENGTH} characters long.`;
  }
  return null;
}

export function hashSessionToken(token) {
  return crypto.createHash('sha256').update(token, 'utf8').digest('hex');
}

export function parseCookies(header) {
  const result = Object.create(null);
  if (typeof header !== 'string' || header === '') return result;
  for (const part of header.split(';')) {
    const index = part.indexOf('=');
    if (index < 0) continue;
    const name = part.slice(0, index).trim();
    const value = part.slice(index + 1).trim();
    if (!name || name in result) continue;
    try {
      result[name] = decodeURIComponent(value);
    } catch {
      result[name] = value;
    }
  }
  return result;
}

export function createAuth({ db, config }) {
  const cookieOptions = {
    httpOnly: true,
    sameSite: 'strict',
    secure: config.secureCookies,
    path: '/api/admin',
  };

  function getSessionToken(req) {
    const cookies = parseCookies(req.headers?.cookie || '');
    const token = cookies[COOKIE_NAME];
    return typeof token === 'string' && /^[A-Za-z0-9_-]{20,200}$/.test(token) ? token : null;
  }

  function cleanupExpiredSessions() {
    db.prepare('DELETE FROM sessions WHERE expires_at <= ?').run(nowIso());
  }

  function setSessionCookie(res, token) {
    res.cookie(COOKIE_NAME, token, { ...cookieOptions, maxAge: config.sessionTtlMs });
  }

  function clearSessionCookie(res) {
    res.clearCookie(COOKIE_NAME, cookieOptions);
  }

  function createSession(adminId) {
    cleanupExpiredSessions();
    const token = randomToken(32);
    const now = new Date();
    const expires = new Date(now.getTime() + config.sessionTtlMs);
    db.prepare('INSERT INTO sessions (token_hash, admin_id, created_at, expires_at) VALUES (?, ?, ?, ?)').run(
      hashSessionToken(token),
      adminId,
      now.toISOString(),
      expires.toISOString()
    );
    return token;
  }

  function getAdminFromRequest(req) {
    const token = getSessionToken(req);
    if (!token) return null;
    cleanupExpiredSessions();
    const row = db
      .prepare(
        `SELECT a.id, a.email, s.expires_at AS session_expires_at
           FROM sessions s
           JOIN admins a ON a.id = s.admin_id
          WHERE s.token_hash = ? AND s.expires_at > ?`
      )
      .get(hashSessionToken(token), nowIso());
    return row || null;
  }

  function requireAdmin(req, res, next) {
    const admin = getAdminFromRequest(req);
    if (!admin) {
      clearSessionCookie(res);
      return res.status(401).json({ error: 'Please sign in to continue.' });
    }
    req.admin = { id: admin.id, email: admin.email };
    return next();
  }

  function destroySession(req) {
    const token = getSessionToken(req);
    if (token) db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(hashSessionToken(token));
  }

  function destroyAllSessions(adminId) {
    db.prepare('DELETE FROM sessions WHERE admin_id = ?').run(adminId);
  }

  return {
    getSessionToken,
    setSessionCookie,
    clearSessionCookie,
    createSession,
    getAdminFromRequest,
    requireAdmin,
    destroySession,
    destroyAllSessions,
  };
}

