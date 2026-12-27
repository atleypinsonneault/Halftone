import crypto from 'node:crypto';
import {
  HttpError,
  centsToAmount,
  isValidEmail,
  normalizeEmail,
  nowIso,
  parsePriceToCents,
  randomToken,
  truncate,
} from './util.js';
import { mapPaymentStatus, NanswapError } from './nanswap.js';
import { hasStoredFile, isUniqueViolation, withTransaction } from './db.js';

const PUBLIC_TOKEN_RE = /^[A-Za-z0-9_-]{16,128}$/;
const ORDER_NUMBER_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
const CLOSED_UNPAID_STATUSES = new Set(['expired', 'failed', 'underpaid']);
const MAX_ORDER_ITEMS = 20;
const SYNC_THROTTLE_MS = 3500;

function generateOrderNumber() {
  let result = '';
  for (let i = 0; i < 8; i++) result += ORDER_NUMBER_ALPHABET[crypto.randomInt(0, ORDER_NUMBER_ALPHABET.length)];
  return `HT-${result}`;
}

function normalizeHttpUrl(value) {
  if (typeof value !== 'string') return null;
  const input = value.trim();
  if (!input || input.length > 2000) return null;
  try {
    const url = new URL(input);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    return url.href;
  } catch {
    return null;
  }
}

function normalizeDate(value) {
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function optionalText(value, maxLength) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  const text = String(value).trim();
  return text ? text.slice(0, maxLength) : null;
}

/**
 * Serialises an order for the customer-facing status page. Download links and
 * file names are only included once the provider has confirmed payment.
 */
function serializePublicOrder(order, items, settings = null) {
  const completed = order.status === 'completed';
  const payWindowOpen = order.status === 'pending' || order.status === 'underpaid';
  return {
    orderNumber: order.order_number,
    token: order.public_token,
    status: order.status,
    paymentStatus: order.payment_status,
    email: order.email,
    currency: order.currency,
    subtotalCents: order.subtotal_cents,
    subtotal: centsToAmount(order.subtotal_cents),
    createdAt: order.created_at,
    updatedAt: order.updated_at,
    paidAt: order.paid_at || null,
    expiresAt: order.expires_at || null,
    paymentLink: payWindowOpen && order.payment_link ? order.payment_link : null,
    payment: payWindowOpen
      ? {
          payinCurrency: order.payin_currency || 'XNO',
          payinAddress: order.payin_address || null,
          expectedAmountFrom: order.expected_amount_from ?? null,
        }
      : null,
    items: items.map((item) => ({
      id: item.id,
      slug: item.slug,
      title: item.title,
      priceCents: item.price_cents,
      price: centsToAmount(item.price_cents),
      fileName: completed ? item.file_name : null,
      fileSize: completed ? item.file_size : null,
      downloadUrl: completed ? `/api/downloads/${item.download_token}` : null,
    })),
    ...(settings ? { supportEmail: settings.supportEmail || '' } : {}),
  };
}

async function getOrderRow(exec, id, { forUpdate = false } = {}) {
  const { rows } = await exec.query(`SELECT * FROM orders WHERE id = $1${forUpdate ? ' FOR UPDATE' : ''}`, [id]);
  return rows[0] || null;
}

async function getItems(exec, orderId) {
  const { rows } = await exec.query('SELECT * FROM order_items WHERE order_id = $1 ORDER BY id ASC', [orderId]);
  return rows;
}

export function createOrderService({ db, config, nanswap, logger = console }) {
  // Tracks the last time a public page polled the provider for a given order,
  // so failed syncs are throttled too (last_synced_at only records successes).
  const lastPollAttempt = new Map();

  async function markCreatingOrderFailed(orderId, message) {
    await db.query(
      `UPDATE orders SET status = 'failed', payment_status = 'error', last_error = $1, updated_at = $2
        WHERE id = $3 AND status = 'creating'`,
      [truncate(message, 500), nowIso(), orderId]
    );
  }

  async function buildCreateResult(orderId) {
    const order = await getOrderRow(db, orderId);
    if (!order) throw new HttpError(500, 'The order could not be loaded.');
    const paymentUrl = order.status === 'pending' ? order.payment_link || null : null;
    return { token: order.public_token, orderNumber: order.order_number, paymentUrl };
  }

  async function createOrder({ email, items }) {
    if (!nanswap.configured) {
      throw new HttpError(503, 'Nano payments are not configured on this store yet. Please try again later.', {
        code: 'payments_unavailable',
      });
    }

    const normalizedEmail = normalizeEmail(email);
    if (!isValidEmail(normalizedEmail)) {
      throw new HttpError(400, 'Please enter a valid email address.');
    }

    if (!Array.isArray(items) || items.length === 0) {
      throw new HttpError(400, 'Your cart is empty.');
    }
    const slugs = [];
    for (const raw of items) {
      if (typeof raw !== 'string') throw new HttpError(400, 'Your cart contains an invalid item.');
      const slug = raw.trim();
      if (!slug || slug.length > 80) throw new HttpError(400, 'Your cart contains an invalid item.');
      if (!slugs.includes(slug)) slugs.push(slug);
    }
    if (slugs.length === 0) throw new HttpError(400, 'Your cart is empty.');
    if (slugs.length > MAX_ORDER_ITEMS) throw new HttpError(400, 'Too many different items in one order.');

    const { rows: found } = await db.query('SELECT * FROM products WHERE slug = ANY($1::text[])', [slugs]);
    const bySlug = new Map(found.map((row) => [row.slug, row]));
    const products = [];
    for (const slug of slugs) {
      const product = bySlug.get(slug);
      if (!product || !product.active) {
        throw new HttpError(400, 'One of the items in your cart is no longer available. Please refresh your cart.', {
          code: 'item_unavailable',
        });
      }
      if (!(await hasStoredFile(db, product.file_path))) {
        logger.error?.(`[orders] Product ${product.slug} is active but its file is missing.`);
        throw new HttpError(503, `"${product.title}" is temporarily unavailable. Please try again later.`);
      }
      products.push(product);
    }

    const subtotalCents = products.reduce((sum, product) => sum + product.price_cents, 0);
    if (!Number.isSafeInteger(subtotalCents) || subtotalCents <= 0) {
      throw new HttpError(500, 'The order total could not be calculated.');
    }
    const currency = config.currency;
    const publicToken = randomToken(24);
    const now = nowIso();

    let orderId = null;
    let orderNumber = '';
    for (let attempt = 0; attempt < 6 && orderId === null; attempt++) {
      orderNumber = generateOrderNumber();
      try {
        orderId = await withTransaction(db, async (client) => {
          const { rows } = await client.query(
            `INSERT INTO orders
              (order_number, public_token, email, status, payment_status, currency, subtotal_cents, created_at, updated_at)
             VALUES ($1, $2, $3, 'creating', 'creating', $4, $5, $6, $6)
             RETURNING id`,
            [orderNumber, publicToken, normalizedEmail, currency, subtotalCents, now]
          );
          const newId = Number(rows[0].id);
          for (const product of products) {
            await client.query(
              `INSERT INTO order_items
                (order_id, product_id, slug, title, price_cents, file_name, file_path, file_size, download_token, created_at)
               VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
              [
                newId,
                product.id,
                product.slug,
                product.title,
                product.price_cents,
                product.file_name,
                product.file_path,
                product.file_size,
                randomToken(24),
                now,
              ]
            );
          }
          return newId;
        });
      } catch (err) {
        if (isUniqueViolation(err)) {
          orderId = null;
          continue;
        }
        throw err;
      }
    }
    if (orderId === null) throw new HttpError(500, 'Could not create the order. Please try again.');

    const orderPage = `${config.appUrl}/orders/${publicToken}`;
    const invoiceRequest = {
      priceAmount: Number(centsToAmount(subtotalCents)),
      priceCurrency: currency,
      payinCurrency: 'XNO',
      invoiceId: orderNumber,
      successUrl: `${orderPage}?status=success`,
      cancelUrl: `${orderPage}?status=cancelled`,
    };
    if (config.callbackEligible) {
      invoiceRequest.callbackUrl = `${config.appUrl}/api/webhooks/nanswap`;
    }

    let invoice;
    try {
      invoice = await nanswap.createInvoice(invoiceRequest);
    } catch (err) {
      const message = err instanceof NanswapError ? err.message : 'Unexpected error while creating the invoice.';
      logger.error?.(`[orders] Nanswap invoice creation failed for ${orderNumber}: ${message}`);
      await markCreatingOrderFailed(orderId, message);
      const freshOrder = await getOrderRow(db, orderId);
      // A webhook might have confirmed the order while the create call was in flight.
      if (freshOrder && (freshOrder.status === 'completed' || freshOrder.status === 'refunded')) {
        return buildCreateResult(orderId);
      }
      if (err instanceof NanswapError && err.code === 'not_configured') {
        throw new HttpError(503, 'Nano payments are not configured on this store yet. Please try again later.', {
          code: 'payments_unavailable',
        });
      }
      if (err instanceof NanswapError && err.code === 'rate_limited') {
        throw new HttpError(503, 'Payments are busy right now. Please try again in a moment.', {
          code: 'invoice_failed',
        });
      }
      throw new HttpError(502, 'We could not start the Nano payment. Please try again in a moment.', {
        code: 'invoice_failed',
      });
    }

    const providerInvoiceId = optionalText(invoice.invoiceId, 200);
    const partnerReference = optionalText(invoice.invoiceIdPartner, 200);
    const paymentLink = normalizeHttpUrl(invoice.paymentLink);
    const invoiceProblem = !providerInvoiceId
      ? 'Nanswap response did not include an invoice id.'
      : partnerReference && partnerReference !== orderNumber
        ? 'Nanswap response invoiceIdPartner did not match the order number.'
        : !paymentLink
          ? 'Nanswap response did not include a valid payment link.'
          : null;
    if (invoiceProblem) {
      logger.error?.(`[orders] Invalid Nanswap create response for ${orderNumber}: ${invoiceProblem}`);
      await markCreatingOrderFailed(orderId, invoiceProblem);
      const freshOrder = await getOrderRow(db, orderId);
      if (freshOrder && (freshOrder.status === 'completed' || freshOrder.status === 'refunded')) {
        return buildCreateResult(orderId);
      }
      throw new HttpError(502, 'We could not start the Nano payment. Please try again in a moment.', {
        code: 'invoice_failed',
      });
    }

    const rawStatus = optionalText(invoice.status, 64) || 'waiting';
    const mapped = mapPaymentStatus(rawStatus);
    const syncedAt = nowIso();
    const invoiceFields = {
      invoice_id: providerInvoiceId,
      payment_link: paymentLink,
      payin_currency: optionalText(invoice.payinCurrency, 16) || 'XNO',
      payin_address: optionalText(invoice.payinAddress, 200),
      expected_amount_from: optionalText(invoice.expectedAmountFrom, 80),
      payout_currency: optionalText(invoice.paymentCurrency, 32),
      expires_at: normalizeDate(invoice.expireAt),
    };

    // Only move the order out of "creating" if no webhook beat us to it. If a
    // webhook already advanced the status, just fill in the invoice metadata.
    const current = await getOrderRow(db, orderId);
    if (!current) throw new HttpError(500, 'The order could not be loaded.');
    if (current.status === 'creating') {
      const nowAfter = nowIso();
      const paidAt = mapped === 'completed' ? nowAfter : null;
      const refundedAt = mapped === 'refunded' ? nowAfter : null;
      await db.query(
        `UPDATE orders
            SET status = $1, payment_status = $2, nanswap_invoice_id = $3, payment_link = $4,
                payin_currency = $5, payin_address = $6, expected_amount_from = $7, payout_currency = $8,
                expires_at = $9, paid_at = COALESCE(paid_at, $10), refunded_at = COALESCE(refunded_at, $11),
                last_error = NULL, last_synced_at = $12, updated_at = $13
          WHERE id = $14 AND status = 'creating'`,
        [
          mapped,
          truncate(rawStatus, 64),
          invoiceFields.invoice_id,
          invoiceFields.payment_link,
          invoiceFields.payin_currency,
          invoiceFields.payin_address,
          invoiceFields.expected_amount_from,
          invoiceFields.payout_currency,
          invoiceFields.expires_at,
          paidAt,
          refundedAt,
          syncedAt,
          nowAfter,
          orderId,
        ]
      );
    } else {
      await db.query(
        `UPDATE orders
            SET nanswap_invoice_id = COALESCE(nanswap_invoice_id, $1),
                payment_link = COALESCE(payment_link, $2),
                payin_currency = COALESCE(payin_currency, $3),
                payin_address = COALESCE(payin_address, $4),
                expected_amount_from = COALESCE(expected_amount_from, $5),
                payout_currency = COALESCE(payout_currency, $6),
                expires_at = COALESCE(expires_at, $7),
                last_error = NULL,
                last_synced_at = $8
          WHERE id = $9`,
        [
          invoiceFields.invoice_id,
          invoiceFields.payment_link,
          invoiceFields.payin_currency,
          invoiceFields.payin_address,
          invoiceFields.expected_amount_from,
          invoiceFields.payout_currency,
          invoiceFields.expires_at,
          syncedAt,
          orderId,
        ]
      );
    }

    return buildCreateResult(orderId);
  }

  /**
   * Applies a provider status payload (webhook or GET /order refresh) to an
   * order. The order row is locked (SELECT ... FOR UPDATE) for the whole
   * read-validate-write, so concurrent deliveries cannot interleave.
   */
  function applyProviderUpdate(orderId, payload, { source = 'webhook', strict = true } = {}) {
    return withTransaction(db, async (client) => {
      const order = await getOrderRow(client, orderId, { forUpdate: true });
      if (!order) throw new HttpError(404, 'Order not found.');
      return applyPayloadToOrder(client, order, payload, { source, strict });
    });
  }

  async function applyPayloadToOrder(client, order, payload, { source, strict }) {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      throw new HttpError(400, 'Invalid payment payload.');
    }

    const rawStatus = typeof payload.status === 'string' ? payload.status.trim().toLowerCase() : '';
    if (!rawStatus || rawStatus.length > 64) {
      throw new HttpError(400, 'Payment payload is missing a valid status.');
    }

    const partnerRaw = payload.invoicePartnerId ?? payload.invoiceIdPartner;
    const partnerId = partnerRaw === undefined || partnerRaw === null ? '' : String(partnerRaw).trim();
    if (partnerId && partnerId !== order.order_number) {
      throw new HttpError(400, 'Payment reference does not match this order.');
    }

    const invoiceRaw = payload.invoiceId;
    const providerInvoiceId = invoiceRaw === undefined || invoiceRaw === null ? '' : String(invoiceRaw).trim();
    if (strict && !providerInvoiceId) {
      throw new HttpError(400, 'Payment payload is missing an invoice id.');
    }
    if (providerInvoiceId && order.nanswap_invoice_id && providerInvoiceId !== order.nanswap_invoice_id) {
      throw new HttpError(400, 'Payment invoice id does not match this order.');
    }

    const hasCurrency =
      payload.priceCurrency !== undefined && payload.priceCurrency !== null && String(payload.priceCurrency).trim() !== '';
    const hasAmount =
      payload.priceAmount !== undefined && payload.priceAmount !== null && String(payload.priceAmount).trim() !== '';
    if (strict && (!hasCurrency || !hasAmount)) {
      throw new HttpError(400, 'Payment payload is missing the expected price.');
    }
    if (hasCurrency && String(payload.priceCurrency).trim().toUpperCase() !== order.currency.toUpperCase()) {
      throw new HttpError(400, 'Payment currency does not match this order.');
    }
    if (hasAmount) {
      const amountCents = parsePriceToCents(payload.priceAmount);
      if (amountCents === null || amountCents !== order.subtotal_cents) {
        throw new HttpError(400, 'Payment amount does not match this order.');
      }
    }

    const currentStatus = order.status;
    const mapped = mapPaymentStatus(rawStatus);
    const now = nowIso();
    let nextStatus = currentStatus;
    let nextPaymentStatus = order.payment_status;
    let paidAt = order.paid_at || null;
    let refundedAt = order.refunded_at || null;

    if (currentStatus === 'refunded') {
      // Refunded is final; later events never re-enable downloads.
      nextStatus = 'refunded';
      nextPaymentStatus = 'refunded';
    } else if (mapped === 'completed') {
      nextStatus = 'completed';
      nextPaymentStatus = 'completed';
      if (!paidAt) paidAt = now;
    } else if (mapped === 'refunded') {
      nextStatus = 'refunded';
      nextPaymentStatus = 'refunded';
      if (!refundedAt) refundedAt = now;
    } else if (currentStatus === 'completed') {
      // Keep the original completion; ignore late or out-of-order events.
      nextStatus = 'completed';
      nextPaymentStatus = 'completed';
    } else if (mapped === 'pending' && CLOSED_UNPAID_STATUSES.has(currentStatus)) {
      // A closed invoice must not reopen just because an older "waiting" event arrives.
      nextStatus = currentStatus;
      nextPaymentStatus = order.payment_status;
    } else {
      nextStatus = mapped;
      nextPaymentStatus = rawStatus;
    }

    const changed = nextStatus !== currentStatus || nextPaymentStatus !== order.payment_status;

    const nextValues = {
      nanswap_invoice_id: order.nanswap_invoice_id || providerInvoiceId || null,
      payment_link: order.payment_link || normalizeHttpUrl(payload.paymentLink) || null,
      payin_currency: optionalText(payload.payinCurrency, 16) || order.payin_currency || null,
      payin_address: optionalText(payload.payinAddress, 200) || order.payin_address || null,
      expected_amount_from: optionalText(payload.expectedAmountFrom, 80) || order.expected_amount_from || null,
      payout_currency:
        optionalText(payload.payoutCurrency ?? payload.paymentCurrency, 32) || order.payout_currency || null,
      payout_hash: optionalText(payload.payoutHash, 200) || order.payout_hash || null,
      expires_at: normalizeDate(payload.expireAt) || order.expires_at || null,
    };

    await client.query(
      `UPDATE orders
          SET status = $1, payment_status = $2, nanswap_invoice_id = $3, payment_link = $4,
              payin_currency = $5, payin_address = $6, expected_amount_from = $7, payout_currency = $8,
              payout_hash = $9, expires_at = $10, paid_at = $11, refunded_at = $12,
              last_error = NULL, last_synced_at = $13, updated_at = $14
        WHERE id = $15`,
      [
        nextStatus,
        truncate(nextPaymentStatus, 64),
        nextValues.nanswap_invoice_id,
        nextValues.payment_link,
        nextValues.payin_currency,
        nextValues.payin_address,
        nextValues.expected_amount_from,
        nextValues.payout_currency,
        nextValues.payout_hash,
        nextValues.expires_at,
        paidAt,
        refundedAt,
        now,
        now,
        order.id,
      ]
    );

    if (changed) {
      logger.info?.(`[orders] ${order.order_number}: ${currentStatus} -> ${nextStatus} (${source}, provider status "${rawStatus}")`);
    }
    return { changed, order: await getOrderRow(client, order.id) };
  }

  async function syncOrder(orderId) {
    const initial = await getOrderRow(db, orderId);
    if (!initial) throw new HttpError(404, 'Order not found.');
    if (!nanswap.configured) {
      throw new HttpError(503, 'Nano payments are not configured on this server.', { code: 'payments_unavailable' });
    }
    if (!initial.nanswap_invoice_id) {
      throw new HttpError(400, 'This order has no Nanswap invoice to refresh yet.');
    }

    let invoice;
    try {
      invoice = await nanswap.getInvoice(initial.nanswap_invoice_id);
    } catch (err) {
      const message = err instanceof NanswapError ? err.message : 'Unexpected error while refreshing the invoice.';
      logger.warn?.(`[orders] Sync failed for ${initial.order_number}: ${message}`);
      await db.query('UPDATE orders SET last_error = $1 WHERE id = $2', [truncate(message, 500), initial.id]);
      if (err instanceof NanswapError && err.code === 'not_configured') {
        throw new HttpError(503, 'Nano payments are not configured on this server.', { code: 'payments_unavailable' });
      }
      throw new HttpError(502, 'Could not refresh the payment status from Nanswap. Please try again shortly.', {
        code: 'sync_failed',
      });
    }

    // Re-read after the await: a webhook may have updated the order meanwhile.
    const fresh = await getOrderRow(db, initial.id);
    if (!fresh) throw new HttpError(404, 'Order not found.');
    if (!invoice || typeof invoice !== 'object' || Array.isArray(invoice)) {
      await db.query('UPDATE orders SET last_error = $1 WHERE id = $2', ['Nanswap returned an unexpected response.', fresh.id]);
      throw new HttpError(502, 'Could not refresh the payment status from Nanswap. Please try again shortly.', {
        code: 'sync_failed',
      });
    }
    const partnerReference = optionalText(invoice.invoiceIdPartner, 200);
    if (partnerReference && partnerReference !== fresh.order_number) {
      const message = 'Nanswap returned an invoice that does not match this order.';
      await db.query('UPDATE orders SET last_error = $1 WHERE id = $2', [message, fresh.id]);
      throw new HttpError(502, message, { code: 'sync_failed' });
    }
    return applyProviderUpdate(fresh.id, invoice, { source: 'sync', strict: false });
  }

  async function processWebhook(payload) {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      throw new HttpError(400, 'Invalid webhook payload.');
    }
    const partnerRaw = payload.invoicePartnerId ?? payload.invoiceIdPartner;
    const partnerId = partnerRaw === undefined || partnerRaw === null ? '' : String(partnerRaw).trim();
    const invoiceRaw = payload.invoiceId;
    const invoiceId = invoiceRaw === undefined || invoiceRaw === null ? '' : String(invoiceRaw).trim();
    if (!invoiceId) throw new HttpError(400, 'Webhook payload is missing an invoice id.');

    let order = null;
    if (partnerId) {
      order = (await db.query('SELECT * FROM orders WHERE order_number = $1', [partnerId])).rows[0] || null;
    }
    if (!order) {
      order = (await db.query('SELECT * FROM orders WHERE nanswap_invoice_id = $1 LIMIT 1', [invoiceId])).rows[0] || null;
    }
    if (!order) {
      throw new HttpError(404, 'No order matches this payment. If you are testing from the Nanswap dashboard, use an invoice created by this store.');
    }
    if (partnerId && partnerId !== order.order_number) {
      throw new HttpError(400, 'Payment reference does not match this order.');
    }
    if (order.nanswap_invoice_id && order.nanswap_invoice_id !== invoiceId) {
      throw new HttpError(400, 'Payment invoice id does not match this order.');
    }
    // applyProviderUpdate re-reads and re-validates the order under a row lock.
    return applyProviderUpdate(order.id, payload, { source: 'webhook', strict: true });
  }

  function shouldPollSync(order) {
    if (!order.nanswap_invoice_id || !nanswap.configured) return false;
    if (order.status !== 'pending') return false;
    const now = Date.now();
    const lastAttempt = lastPollAttempt.get(order.id) || 0;
    if (now - lastAttempt < SYNC_THROTTLE_MS) return false;
    const lastSync = order.last_synced_at ? Date.parse(order.last_synced_at) : NaN;
    if (Number.isFinite(lastSync) && now - lastSync < SYNC_THROTTLE_MS) return false;
    return true;
  }

  async function getPublicOrderByToken(token) {
    if (typeof token !== 'string' || !PUBLIC_TOKEN_RE.test(token)) return null;
    let order = (await db.query('SELECT * FROM orders WHERE public_token = $1', [token])).rows[0] || null;
    if (!order) return null;
    if (shouldPollSync(order)) {
      lastPollAttempt.set(order.id, Date.now());
      try {
        await syncOrder(order.id);
      } catch (err) {
        logger.warn?.(`[orders] Background sync for ${order.order_number} failed: ${err?.message || err}`);
      }
      order = (await getOrderRow(db, order.id)) || order;
    }
    return serializePublicOrder(order, await getItems(db, order.id));
  }

  async function getAdminOrder(orderId) {
    const order = await getOrderRow(db, orderId);
    if (!order) return null;
    const items = await getItems(db, orderId);
    return {
      id: order.id,
      orderNumber: order.order_number,
      email: order.email,
      status: order.status,
      paymentStatus: order.payment_status,
      currency: order.currency,
      subtotalCents: order.subtotal_cents,
      subtotal: centsToAmount(order.subtotal_cents),
      nanswapInvoiceId: order.nanswap_invoice_id || null,
      paymentLink: order.payment_link || null,
      payinCurrency: order.payin_currency || null,
      payinAddress: order.payin_address || null,
      expectedAmountFrom: order.expected_amount_from ?? null,
      payoutCurrency: order.payout_currency || null,
      payoutHash: order.payout_hash || null,
      expiresAt: order.expires_at || null,
      lastError: order.last_error || null,
      lastSyncedAt: order.last_synced_at || null,
      createdAt: order.created_at,
      updatedAt: order.updated_at,
      paidAt: order.paid_at || null,
      refundedAt: order.refunded_at || null,
      items: items.map((item) => ({
        id: item.id,
        productId: item.product_id ?? null,
        slug: item.slug,
        title: item.title,
        priceCents: item.price_cents,
        price: centsToAmount(item.price_cents),
        fileName: item.file_name,
        fileSize: item.file_size,
        downloadUrl: order.status === 'completed' ? `/api/downloads/${item.download_token}` : null,
      })),
    };
  }

  return {
    createOrder,
    syncOrder,
    processWebhook,
    getPublicOrderByToken,
    getAdminOrder,
  };
}
