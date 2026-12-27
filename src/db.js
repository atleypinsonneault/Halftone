import fs from 'node:fs';
import path from 'node:path';
import pg from 'pg';
import { ROOT_DIR } from './config.js';
import { SEED_PRODUCTS } from './seed-data.js';
import { nowIso } from './util.js';

const { Pool } = pg;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS admins (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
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

CREATE TABLE IF NOT EXISTS stored_files (
  name TEXT PRIMARY KEY,
  size INTEGER NOT NULL,
  data BYTEA NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS products (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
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
  file_path TEXT NOT NULL REFERENCES stored_files(name),
  file_size INTEGER NOT NULL,
  active INTEGER NOT NULL DEFAULT 1,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS orders (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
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
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  order_id INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  product_id INTEGER REFERENCES products(id) ON DELETE SET NULL,
  slug TEXT NOT NULL,
  title TEXT NOT NULL,
  price_cents INTEGER NOT NULL,
  file_name TEXT NOT NULL,
  file_path TEXT NOT NULL REFERENCES stored_files(name),
  file_size INTEGER NOT NULL,
  download_token TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_order_items_order ON order_items(order_id);
CREATE INDEX IF NOT EXISTS idx_order_items_file ON order_items(file_path);
`;

/**
 * Creates a PostgreSQL connection pool and ensures the schema exists.
 * Every query helper in this app accepts either the pool or a transaction client.
 */
export async function openDatabase(config) {
  const pool = new Pool({ connectionString: config.databaseUrl, max: 10, idleTimeoutMillis: 30_000 });
  pool.on('error', (err) => {
    console.error(`[db] Idle PostgreSQL client error: ${err.message}`);
  });
  await pool.query(SCHEMA);
  return pool;
}

/** True when a PostgreSQL unique/primary-key constraint rejected the write. */
export function isUniqueViolation(err) {
  return err?.code === '23505';
}

/** Runs `fn(client)` inside BEGIN/COMMIT, rolling back if it throws. */
export async function withTransaction(pool, fn) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

export async function getSetting(db, key) {
  const { rows } = await db.query('SELECT value FROM settings WHERE key = $1', [key]);
  return rows[0] ? rows[0].value : null;
}

export async function setSetting(db, key, value) {
  await db.query(
    'INSERT INTO settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value',
    [key, String(value)]
  );
}

export async function getStoreSettings(db, config) {
  const { rows } = await db.query('SELECT key, value FROM settings');
  const map = new Map(rows.map((row) => [row.key, row.value]));
  const text = (key, fallback = '') => (map.has(key) ? map.get(key) : fallback);
  return {
    storeName: text('store_name', config.storeName) || config.storeName,
    tagline: text('store_tagline', config.storeTagline) || config.storeTagline,
    announcement: text('store_announcement', ''),
    supportEmail: text('store_support_email', ''),
  };
}

/** Stores a downloadable file's bytes in PostgreSQL under the given name. */
export async function putStoredFile(exec, name, data) {
  await exec.query('INSERT INTO stored_files (name, size, data, created_at) VALUES ($1, $2, $3, $4)', [
    name,
    data.length,
    data,
    nowIso(),
  ]);
}

/** Returns { name, size, data } or null. `data` is a Buffer. */
export async function getStoredFile(exec, name) {
  const { rows } = await exec.query('SELECT name, size, data FROM stored_files WHERE name = $1', [name]);
  return rows[0] || null;
}

export async function hasStoredFile(exec, name) {
  const { rows } = await exec.query('SELECT 1 FROM stored_files WHERE name = $1', [name]);
  return rows.length > 0;
}

export async function deleteStoredFile(exec, name) {
  await exec.query('DELETE FROM stored_files WHERE name = $1', [name]);
}

const SEED_VERSION = '1';

/**
 * Applies first-run defaults: store settings and the starter catalog. Runs once
 * per database (tracked with a settings flag), so admin edits are never undone.
 */
export async function seedDatabase(db, config, logger = console) {
  const defaults = [
    ['store_name', config.storeName],
    ['store_tagline', config.storeTagline],
    ['store_announcement', 'Instant delivery. Pay in Nano. No account needed.'],
    ['store_support_email', ''],
  ];
  for (const [key, value] of defaults) {
    await db.query('INSERT INTO settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO NOTHING', [key, value]);
  }

  if ((await getSetting(db, 'seed_version')) === SEED_VERSION) return;

  const { rows } = await db.query('SELECT COUNT(*) AS count FROM products');
  if (Number(rows[0].count) === 0) {
    const prepared = SEED_PRODUCTS.map((spec) => {
      const sourcePath = path.join(ROOT_DIR, 'seed', 'files', spec.sourceFile);
      if (!fs.existsSync(sourcePath)) {
        throw new Error(
          `Seed file is missing: seed/files/${spec.sourceFile}. Run "python scripts/build_seed_assets.py" first.`
        );
      }
      const ext = path.extname(spec.sourceFile).toLowerCase();
      const storedName = `seed-${spec.slug}${ext}`;
      const data = fs.readFileSync(sourcePath);
      return { ...spec, storedName, data };
    });

    await withTransaction(db, async (client) => {
      const now = nowIso();
      for (let index = 0; index < prepared.length; index++) {
        const p = prepared[index];
        await putStoredFile(client, p.storedName, p.data);
        await client.query(
          `INSERT INTO products
            (slug, title, tagline, description, price_cents, category, format, cover, details,
             file_name, file_path, file_size, active, sort_order, created_at, updated_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)`,
          [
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
            p.data.length,
            1,
            p.sortOrder ?? index + 1,
            now,
            now,
          ]
        );
      }
      await setSetting(client, 'seed_version', SEED_VERSION);
    });
    logger.info?.(`[seed] Added ${prepared.length} starter products.`);
  } else {
    await setSetting(db, 'seed_version', SEED_VERSION);
  }
}

export async function slugExists(db, slug, exceptId = null) {
  const { rows } =
    exceptId === null
      ? await db.query('SELECT id FROM products WHERE slug = $1', [slug])
      : await db.query('SELECT id FROM products WHERE slug = $1 AND id <> $2', [slug, exceptId]);
  return rows.length > 0;
}

export async function nextProductSortOrder(db) {
  const { rows } = await db.query('SELECT COALESCE(MAX(sort_order), 0) AS max_sort FROM products');
  return Number(rows[0].max_sort) + 1;
}
