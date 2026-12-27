import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import http from 'node:http';
import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { createApp } from '../src/app.js';
import { mapPaymentStatus, signWebhookPayload, verifyWebhookSignature } from '../src/nanswap.js';

const APP_URL = 'http://127.0.0.1:3999';
const WEBHOOK_SECRET = 'whsec_test_secret';
const API_KEY = 'nsp_test_key';
const ADMIN_EMAIL = 'owner@example.com';
const SIGNUP_CODE = 'signup-code-for-tests';
const ADMIN_PASSWORD = 'correct-horse-battery';

let app;
let server;
let close;
let base;
let mock;
let db;
let schema;
let invoices = [];
let lastInvoiceHeaders = null;

function startMockNanswap() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => (body += chunk));
      req.on('end', () => {
        const url = new URL(req.url, 'http://mock');
        if (req.method === 'POST' && url.pathname === '/pay/order') {
          lastInvoiceHeaders = req.headers;
          const payload = JSON.parse(body);
          const invoice = {
            success: true,
            invoiceId: `inv_${invoices.length + 1}`,
            invoiceIdPartner: payload.invoiceId,
            paymentLink: `https://pay.example.test/${payload.invoiceId}`,
            status: 'waiting',
            payinCurrency: 'XNO',
            payinAddress: 'nano_1testaddress',
            expectedAmountFrom: '0.5',
            paymentCurrency: 'XNO',
            expireAt: new Date(Date.now() + 3600_000).toISOString(),
            request: payload,
          };
          invoices.push(invoice);
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify(invoice));
          return;
        }
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'not found in mock' }));
      });
    });
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

async function api(pathname, { method = 'GET', body, cookie, headers = {} } = {}) {
  const res = await fetch(`${base}${pathname}`, {
    method,
    headers: {
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...(cookie ? { cookie } : {}),
      ...headers,
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
    redirect: 'manual',
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: res.status, json, text, headers: res.headers };
}

function webhook(payload, { secret = WEBHOOK_SECRET, signature } = {}) {
  const sig = signature ?? signWebhookPayload(payload, secret);
  return api('/api/webhooks/nanswap', {
    method: 'POST',
    body: payload,
    headers: { 'x-nanswap-sig': sig },
  });
}

before(async () => {
  const baseUrl = process.env.DATABASE_URL;
  if (!baseUrl || !/^postgres(ql)?:\/\//i.test(baseUrl)) {
    throw new Error('Set DATABASE_URL to a PostgreSQL connection string to run the tests.');
  }
  // Each run gets its own schema so tests never touch real data.
  schema = `halftone_test_${randomBytes(6).toString('hex')}`;
  const admin = new pg.Client({ connectionString: baseUrl });
  await admin.connect();
  await admin.query(`CREATE SCHEMA ${schema}`);
  await admin.end();
  const scopedUrl = new URL(baseUrl);
  scopedUrl.searchParams.set('options', `-c search_path=${schema}`);

  mock = await startMockNanswap();
  const env = {
    NODE_ENV: 'test',
    PORT: '3999',
    DATABASE_URL: scopedUrl.toString(),
    APP_URL,
    ADMIN_EMAIL,
    ADMIN_SIGNUP_CODE: SIGNUP_CODE,
    NANSWAP_PAY_API_KEY: API_KEY,
    NANSWAP_PAY_WEBHOOK_SECRET: WEBHOOK_SECRET,
    NANSWAP_PAY_API_BASE: `http://127.0.0.1:${mock.address().port}/pay`,
  };
  const created = await createApp({ env, logger: { info() {}, warn() {}, error() {} } });
  app = created.app;
  close = created.close;
  db = created.db;
  await new Promise((resolve) => {
    server = app.listen(0, '127.0.0.1', resolve);
  });
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  await new Promise((resolve) => server.close(resolve));
  await close();
  await new Promise((resolve) => mock.close(resolve));
  const admin = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await admin.connect();
  await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
  await admin.end();
});

test('mapPaymentStatus only unlocks on an explicit completed status', () => {
  assert.equal(mapPaymentStatus('completed'), 'completed');
  assert.equal(mapPaymentStatus(' COMPLETED '), 'completed');
  assert.equal(mapPaymentStatus('waiting'), 'pending');
  assert.equal(mapPaymentStatus('something-new'), 'pending');
  assert.equal(mapPaymentStatus('processing-error'), 'failed');
  assert.equal(mapPaymentStatus(undefined), 'pending');
});

test('webhook signatures are verified over canonical JSON', () => {
  const payload = { invoiceId: 'inv_1', status: 'completed', priceAmount: 24, priceCurrency: 'USD' };
  const sig = signWebhookPayload(payload, WEBHOOK_SECRET);
  assert.equal(verifyWebhookSignature(payload, sig, WEBHOOK_SECRET), true);
  assert.equal(verifyWebhookSignature({ ...payload, status: 'waiting' }, sig, WEBHOOK_SECRET), false);
  assert.equal(verifyWebhookSignature(payload, sig, 'other-secret'), false);
  assert.equal(verifyWebhookSignature(payload, 'not-hex', WEBHOOK_SECRET), false);
});

test('health and store endpoints respond with seeded catalog', async () => {
  const health = await api('/api/health');
  assert.equal(health.status, 200);
  assert.equal(health.json.ok, true);

  const store = await api('/api/store');
  assert.equal(store.status, 200);
  assert.equal(store.json.paymentsEnabled, true);
  assert.equal(store.json.products.length, 6);
  assert.ok(store.json.products.every((p) => p.slug && p.price !== undefined));
});

let order;
const product = { slug: 'atlas-icon-system', priceUsd: 24 };

test('creating an order calls Nanswap with the order number and XNO payin', async () => {
  const res = await api('/api/orders', {
    method: 'POST',
    body: { email: 'buyer@example.com', items: [product.slug] },
  });
  assert.equal(res.status, 201, res.text);
  assert.match(res.json.token, /^[A-Za-z0-9_-]{20,}$/);
  assert.match(res.json.orderNumber, /\S/);
  assert.equal(res.json.paymentUrl, 'https://pay.example.test/' + res.json.orderNumber);
  order = res.json;

  const sent = invoices[0].request;
  assert.equal(sent.invoiceId, order.orderNumber);
  assert.equal(sent.payinCurrency, 'XNO');
  assert.equal(sent.priceAmount, product.priceUsd);
  assert.equal(sent.priceCurrency, 'USD');
  assert.equal(lastInvoiceHeaders['x-nanswap-pay-key'], API_KEY);
  // Return links must point at the real order page route, or Nanswap's "Return" button breaks.
  assert.equal(sent.successUrl, `${APP_URL}/orders/${order.token}?status=success`);
  assert.equal(sent.cancelUrl, `${APP_URL}/orders/${order.token}?status=cancelled`);
});

test('download is locked until the order is paid (403 payment_required)', async () => {
  const detail = await api(`/api/orders/${order.token}`);
  assert.equal(detail.status, 200);
  assert.equal(detail.json.order.status, 'pending');

  const download = await api(`/api/downloads/${'a'.repeat(32)}`);
  assert.equal(download.status, 404);

  const tokenRow = await getDownloadToken(order.token);
  const locked = await api(`/api/downloads/${tokenRow}`);
  assert.equal(locked.status, 403);
  assert.equal(locked.json.code, 'payment_required');
});

async function getDownloadToken(orderToken) {
  // The public order payload hides download tokens until payment, so read the item row directly.
  const { rows } = await db.query(
    'SELECT oi.download_token FROM order_items oi JOIN orders o ON o.id = oi.order_id WHERE o.public_token = $1',
    [orderToken]
  );
  return rows[0].download_token;
}

test('webhooks with a bad signature are rejected and change nothing', async () => {
  const payload = { invoiceId: invoices[0].invoiceId, invoicePartnerId: order.orderNumber, status: 'completed', priceAmount: 24, priceCurrency: 'USD' };
  const res = await webhook(payload, { secret: 'wrong-secret' });
  assert.equal(res.status, 401);

  const detail = await api(`/api/orders/${order.token}`);
  assert.equal(detail.json.order.status, 'pending');
});

test('a signed webhook with a mismatched amount is refused', async () => {
  const payload = { invoiceId: invoices[0].invoiceId, invoicePartnerId: order.orderNumber, status: 'completed', priceAmount: 1, priceCurrency: 'USD' };
  const res = await webhook(payload);
  assert.equal(res.status, 400);
});

test('a signed completed webhook unlocks the download, and replays are idempotent', async () => {
  const payload = {
    invoiceId: invoices[0].invoiceId,
    invoicePartnerId: order.orderNumber,
    status: 'completed',
    priceAmount: 24,
    priceCurrency: 'USD',
  };
  const first = await webhook(payload);
  assert.equal(first.status, 200, first.text);
  assert.equal(first.json.status, 'completed');
  assert.equal(first.json.duplicate, false);

  const replay = await webhook(payload);
  assert.equal(replay.status, 200);
  assert.equal(replay.json.duplicate, true);

  const detail = await api(`/api/orders/${order.token}`);
  assert.equal(detail.json.order.status, 'completed');

  const tokenRow = await getDownloadToken(order.token);
  const download = await api(`/api/downloads/${tokenRow}`);
  assert.equal(download.status, 200);
  assert.match(download.headers.get('content-disposition') || '', /attachment/);
  assert.ok(download.text.length > 0);
});

test('a webhook that reports refunded revokes nothing else and stays final', async () => {
  const payload = {
    invoiceId: invoices[0].invoiceId,
    invoicePartnerId: order.orderNumber,
    status: 'refunded',
    priceAmount: 24,
    priceCurrency: 'USD',
  };
  const res = await webhook(payload);
  assert.equal(res.status, 200);
  assert.equal(res.json.status, 'refunded');

  const later = await webhook({ ...payload, status: 'completed' });
  assert.equal(later.json.status, 'refunded');
});

test('admin signup requires the configured email and code', async () => {
  const session = await api('/api/admin/session');
  assert.equal(session.json.signupOpen, true);

  const wrong = await api('/api/admin/signup', {
    method: 'POST',
    body: { email: ADMIN_EMAIL, signupCode: 'nope', password: ADMIN_PASSWORD },
  });
  assert.equal(wrong.status, 403);
  assert.equal(wrong.json.code, 'signup_rejected');

  const short = await api('/api/admin/signup', {
    method: 'POST',
    body: { email: ADMIN_EMAIL, signupCode: SIGNUP_CODE, password: 'short' },
  });
  assert.equal(short.status, 400);
});

test('admin signup succeeds once, then closes; login issues a session cookie', async () => {
  const created = await api('/api/admin/signup', {
    method: 'POST',
    body: { email: ADMIN_EMAIL, signupCode: SIGNUP_CODE, password: ADMIN_PASSWORD },
  });
  assert.equal(created.status, 201, created.text);
  assert.equal(created.json.admin.email, ADMIN_EMAIL);

  const again = await api('/api/admin/signup', {
    method: 'POST',
    body: { email: ADMIN_EMAIL, signupCode: SIGNUP_CODE, password: ADMIN_PASSWORD },
  });
  assert.equal(again.status, 403);
  assert.equal(again.json.code, 'signup_closed');

  const badLogin = await api('/api/admin/login', {
    method: 'POST',
    body: { email: ADMIN_EMAIL, password: 'wrong-password-here' },
  });
  assert.equal(badLogin.status, 401);

  const login = await api('/api/admin/login', {
    method: 'POST',
    body: { email: ADMIN_EMAIL, password: ADMIN_PASSWORD },
  });
  assert.equal(login.status, 200, login.text);
  const setCookie = login.headers.get('set-cookie') || '';
  assert.match(setCookie, /admin_session=/);
  assert.match(setCookie, /HttpOnly/);
  assert.match(setCookie, /SameSite=Strict/);
  const cookie = setCookie.split(';')[0];

  const stats = await api('/api/admin/stats');
  assert.equal(stats.status, 401);

  const authed = await api('/api/admin/stats', { cookie });
  assert.equal(authed.status, 200);
  // The earlier refund test moved the only order to refunded.
  assert.equal(authed.json.stats.orders.byStatus.refunded, 1);
  assert.equal(authed.json.stats.orders.completed, 0);
});

test('admin mutations reject cross-site origins', async () => {
  const login = await api('/api/admin/login', {
    method: 'POST',
    body: { email: ADMIN_EMAIL, password: ADMIN_PASSWORD },
  });
  const cookie = (login.headers.get('set-cookie') || '').split(';')[0];
  const res = await api('/api/admin/logout', {
    method: 'POST',
    cookie,
    headers: { origin: 'https://evil.example' },
  });
  assert.equal(res.status, 403);
  assert.equal(res.json.code, 'cross_origin_blocked');
});
