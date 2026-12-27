import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ROOT_DIR } from './config.js';
import { SEED_PRODUCTS } from './seed-data.js';
import { nowIso } from './util.js';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS admins (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  email TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  admin_id INTEGER NOT NULL REFERENCES admins(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sessions_admin ON sessions(admin_id);
CREATE INDEX IF NOT EXISTS idx_sessions_expires ON sessions(expires_at);

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS products (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  slug TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL,
  tagline TEXT NOT NULL,
  description TEXT NOT NULL,
  price_cents INTEGER NOT NULL CHECK (price_cents > 0),
  category TEXT NOT NULL,
  format TEXT NOT NULL,
  cover TEXT NOT NULL,
  details TEXT NOT NULL DEFAULT '[]',
  file_name TEXT NOT NULL,
  file_path TEXT NOT NULL,
  file_size INTEGER NOT NULL,
  active INTEGER NOT NULL DEFAULT 1,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS orders (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  order_number TEXT NOT NULL UNIQUE,
  public_token TEXT NOT NULL UNIQUE,
  email TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'creating',
  payment_status TEXT NOT NULL DEFAULT 'creating',
  currency TEXT NOT NULL,
  subtotal_cents INTEGER NOT NULL,
  nanswap_invoice_id TEXT,
  payment_link TEXT,
  payin_currency TEXT,
  payin_address TEXT,
  expected_amount_from TEXT,
  payout_currency TEXT,
  payout_hash TEXT,
  expires_at TEXT,
  paid_at TEXT,
  refunded_at TEXT,
  last_error TEXT,
  last_synced_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_orders_created ON orders(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_orders_status ON orders(status);
CREATE INDEX IF NOT EXISTS idx_orders_invoice ON orders(nanswap_invoice_id);

CREATE TABLE IF NOT EXISTS order_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  product_id INTEGER REFERENCES products(id) ON DELETE SET NULL,
  slug TEXT NOT NULL,
  title TEXT NOT NULL,
  price_cents INTEGER NOT NULL,
  file_name TEXT NOT NULL,
  file_path TEXT NOT NULL,
  file_size INTEGER NOT NULL,
  download_token TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_order_items_order ON order_items(order_id);
CREATE INDEX IF NOT EXISTS idx_order_items_file ON order_items(file_path);
`;

export function ensureDataDirs(config) {
  fs.mkdirSync(config.dataDir, { recursive: true });
  fs.mkdirSync(config.filesDir, { recursive: true });
  fs.mkdirSync(config.tmpDir, { recursive: true });
}

export function openDatabase(config) {
  ensureDataDirs(config);
  const db = new DatabaseSync(config.dbPath);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA busy_timeout = 5000;');
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec(SCHEMA);
  return db;
}

export function getSetting(db, key) {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
  return row ? row.value : null;
}

export function setSetting(db, key, value) {
  db.prepare(
    'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
  ).run(key, String(value));
}

export function getStoreSettings(db, config) {
  const rows = db.prepare('SELECT key, value FROM settings').all();
  const map = new Map(rows.map((row) => [row.key, row.value]));
  const text = (key, fallback = '') => (map.has(key) ? map.get(key) : fallback);
  return {
    storeName: text('store_name', config.storeName) || config.storeName,
    tagline: text('store_tagline', config.storeTagline) || config.storeTagline,
    announcement: text('store_announcement', ''),
    supportEmail: text('store_support_email', ''),
  };
}

const SEED_VERSION = '1';

/**
 * Applies first-run defaults: store settings and the starter catalog. Runs once
 * per database (tracked with a settings flag), so admin edits are never undone.
 */
export function seedDatabase(db, config, logger = console) {
  const insertSetting = db.prepare('INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)');
  insertSetting.run('store_name', config.storeName);
  insertSetting.run('store_tagline', config.storeTagline);
  insertSetting.run('store_announcement', 'Instant delivery. Pay in Nano. No account needed.');
  insertSetting.run('store_support_email', '');

  if (getSetting(db, 'seed_version') === SEED_VERSION) return;

  const productCount = db.prepare('SELECT COUNT(*) AS count FROM products').get().count;
  if (productCount === 0) {
    const prepared = [];
    for (const spec of SEED_PRODUCTS) {
      const sourcePath = path.join(ROOT_DIR, 'seed', 'files', spec.sourceFile);
      if (!fs.existsSync(sourcePath)) {
        throw new Error(
          `Seed file is missing: seed/files/${spec.sourceFile}. Run "python scripts/build_seed_assets.py" first.`
        );
      }
      const ext = path.extname(spec.sourceFile).toLowerCase();
      const storedName = `seed-${spec.slug}${ext}`;
      const destPath = path.join(config.filesDir, storedName);
      fs.copyFileSync(sourcePath, destPath);
      const stat = fs.statSync(destPath);
      prepared.push({ ...spec, storedName, size: stat.size });
    }

    const now = nowIso();
    db.exec('BEGIN IMMEDIATE');
    try {
      const insert = db.prepare(
        `INSERT INTO products
          (slug, title, tagline, description, price_cents, category, format, cover, details,
           file_name, file_path, file_size, active, sort_order, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      );
      for (let index = 0; index < prepared.length; index++) {
        const p = prepared[index];
        insert.run(
          p.slug,
          p.title,
          p.tagline,
          p.description,
          p.priceCents,
          p.category,
          p.format,
          p.cover,
          JSON.stringify(p.details),
          p.sourceFile,
          p.storedName,
          p.size,
          1,
          p.sortOrder ?? index + 1,
          now,
          now
        );
      }
      setSetting(db, 'seed_version', SEED_VERSION);
      db.exec('COMMIT');
    } catch (err) {
      try {
        db.exec('ROLLBACK');
      } catch {
        /* ignore rollback errors */
      }
      throw err;
    }
    logger.info?.(`[seed] Added ${prepared.length} starter products.`);
  } else {
    setSetting(db, 'seed_version', SEED_VERSION);
  }
}

export function slugExists(db, slug, exceptId = null) {
  const row =
    exceptId === null
      ? db.prepare('SELECT id FROM products WHERE slug = ?').get(slug)
      : db.prepare('SELECT id FROM products WHERE slug = ? AND id != ?').get(slug, exceptId);
  return Boolean(row);
}

export function nextProductSortOrder(db) {
  const row = db.prepare('SELECT COALESCE(MAX(sort_order), 0) AS max_sort FROM products').get();
  return Number(row.max_sort) + 1;
}
