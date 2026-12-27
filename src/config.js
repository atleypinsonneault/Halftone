import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));

export const ROOT_DIR = path.resolve(HERE, '..');

function envString(value, fallback = '') {
  if (typeof value !== 'string') return fallback;
  const trimmed = value.trim();
  return trimmed === '' ? fallback : trimmed;
}

/**
 * Returns true when the hostname could be reached by Nanswap Pay's webhook
 * delivery servers. Localhost, IP literals and Nanswap's own hosts are rejected
 * (the Nanswap API refuses them as callbackUrl values).
 */
export function isPublicCallbackHost(appUrl) {
  let host;
  try {
    host = new URL(appUrl).hostname.toLowerCase();
  } catch {
    return false;
  }
  if (!host) return false;
  if (host === 'localhost' || host.endsWith('.localhost')) return false;
  if (host.endsWith('.local') || host.endsWith('.internal')) return false;
  // IPv4 and IPv6 literals (WHATWG URL keeps brackets around IPv6 hosts).
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(host)) return false;
  if (host.includes(':') || host.startsWith('[')) return false;
  if (host === 'nanswap.com' || host.endsWith('.nanswap.com')) return false;
  return true;
}

export function normalizeAppUrl(raw, { required = false, fallbackPort = 3000 } = {}) {
  const input = envString(raw, '');
  if (!input) {
    if (required) {
      throw new Error(
        'APP_URL is required when NODE_ENV=production. Set it to your public site origin, for example https://your-store.up.railway.app'
      );
    }
    return `http://localhost:${fallbackPort}`;
  }
  let url;
  try {
    url = new URL(input);
  } catch {
    throw new Error(`APP_URL must be a valid URL (received "${input}"). Example: https://your-store.up.railway.app`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('APP_URL must start with http:// or https://.');
  }
  if (url.username || url.password) {
    throw new Error('APP_URL must not include a username or password.');
  }
  if (url.pathname && url.pathname !== '/') {
    throw new Error('APP_URL must be a site origin without a path, for example https://your-store.up.railway.app');
  }
  return url.origin;
}

export function loadConfig(env = process.env) {
  const nodeEnv = envString(env.NODE_ENV, 'development').toLowerCase();
  const isProduction = nodeEnv === 'production';

  const portRaw = envString(env.PORT, '3000');
  const port = Number(portRaw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('PORT must be an integer between 1 and 65535.');
  }

  const appUrl = normalizeAppUrl(env.APP_URL, { required: isProduction, fallbackPort: port });

  const currency = envString(env.STORE_CURRENCY, 'USD').toUpperCase();
  if (!/^[A-Z]{3,5}$/.test(currency)) {
    throw new Error('STORE_CURRENCY must be a 3–5 letter currency code, for example USD.');
  }

  const nanswapApiBaseRaw = envString(env.NANSWAP_PAY_API_BASE, 'https://api.nanswap.com/pay').replace(/\/+$/, '');
  let nanswapBase;
  try {
    nanswapBase = new URL(nanswapApiBaseRaw);
  } catch {
    throw new Error('NANSWAP_PAY_API_BASE must be a valid URL.');
  }
  if (nanswapBase.protocol !== 'http:' && nanswapBase.protocol !== 'https:') {
    throw new Error('NANSWAP_PAY_API_BASE must start with http:// or https://.');
  }

  const databaseUrl = envString(env.DATABASE_URL, '');
  if (!databaseUrl) {
    throw new Error(
      'DATABASE_URL is required. Add the PostgreSQL connection string from your Railway Postgres service (Variables tab).'
    );
  }
  if (!/^postgres(ql)?:\/\//i.test(databaseUrl)) {
    throw new Error('DATABASE_URL must start with postgresql:// or postgres://.');
  }

  return Object.freeze({
    nodeEnv,
    isProduction,
    port,
    appUrl,
    callbackEligible: isPublicCallbackHost(appUrl),
    rootDir: ROOT_DIR,
    publicDir: path.join(ROOT_DIR, 'public'),
    databaseUrl,
    tmpDir: path.join(ROOT_DIR, 'data', 'tmp'),
    currency,
    storeName: envString(env.STORE_NAME, 'Halftone'),
    storeTagline: envString(env.STORE_TAGLINE, 'Small digital goods for people who make things for the web.'),
    adminEmail: envString(env.ADMIN_EMAIL, '').toLowerCase(),
    adminSignupCode: envString(env.ADMIN_SIGNUP_CODE, ''),
    nanswapApiKey: envString(env.NANSWAP_PAY_API_KEY, ''),
    nanswapWebhookSecret: envString(env.NANSWAP_PAY_WEBHOOK_SECRET, ''),
    nanswapApiBase: nanswapBase.origin + nanswapBase.pathname.replace(/\/+$/, ''),
    secureCookies: isProduction,
    disableRateLimits: nodeEnv === 'test',
    sessionTtlMs: 7 * 24 * 60 * 60 * 1000,
    maxUploadBytes: 250 * 1024 * 1024,
    orderRateLimit: { windowMs: 10 * 60 * 1000, limit: 30 },
    adminAuthRateLimit: { windowMs: 15 * 60 * 1000, limit: 20 },
    adminApiRateLimit: { windowMs: 5 * 60 * 1000, limit: 600 },
  });
}
