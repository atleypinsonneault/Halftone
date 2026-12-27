import crypto from 'node:crypto';
import { timingSafeEqualStrings } from './util.js';

const REQUEST_TIMEOUT_MS = 15_000;

export class NanswapError extends Error {
  constructor(message, { code = 'api', status = null } = {}) {
    super(message);
    this.name = 'NanswapError';
    this.code = code;
    this.status = status;
  }
}

/**
 * Maps Nanswap Pay's raw invoice status onto our internal order status.
 * Unknown statuses stay "pending" so an unexpected value can never unlock a
 * download — only an explicit "completed" status does that.
 */
export function mapPaymentStatus(rawStatus) {
  const status = typeof rawStatus === 'string' ? rawStatus.trim().toLowerCase() : '';
  switch (status) {
    case 'completed':
      return 'completed';
    case 'refunded':
      return 'refunded';
    case 'expired':
      return 'expired';
    case 'underpaid':
      return 'underpaid';
    case 'error':
    case 'processing-error':
    case 'failed':
      return 'failed';
    case 'pending-currency':
    case 'waiting':
    case 'confirming':
    case 'exchanging':
    case 'sending':
    case 'processing':
      return 'pending';
    default:
      return 'pending';
  }
}

/**
 * Nanswap signs webhooks with hex HMAC-SHA512 over JSON.stringify(payload,
 * Object.keys(payload).sort()) using the webhook secret. This mirrors that
 * canonical serialisation and compares signatures in constant time.
 */
export function signWebhookPayload(payload, secret) {
  const canonical = JSON.stringify(payload, Object.keys(payload).sort());
  return crypto.createHmac('sha512', secret).update(canonical, 'utf8').digest('hex');
}

export function verifyWebhookSignature(payload, providedSignature, secret) {
  if (typeof providedSignature !== 'string' || typeof secret !== 'string' || secret === '') return false;
  const provided = providedSignature.trim().toLowerCase();
  if (!/^[0-9a-f]{128}$/.test(provided)) return false;
  let expected;
  try {
    expected = signWebhookPayload(payload, secret);
  } catch {
    return false;
  }
  return timingSafeEqualStrings(provided, expected);
}

export function createNanswapClient(config, { fetchImpl = globalThis.fetch } = {}) {
  const configured = Boolean(config.nanswapApiKey);
  const keyHeader = 'x-nanswap-pay-key';

  async function request(method, endpoint, { query = null, body = undefined } = {}) {
    if (!configured) {
      throw new NanswapError('NANSWAP_PAY_API_KEY is not set.', { code: 'not_configured' });
    }
    let url;
    try {
      url = new URL(`${config.nanswapApiBase}${endpoint}`);
    } catch {
      throw new NanswapError('NANSWAP_PAY_API_BASE is not a valid URL.', { code: 'invalid_base' });
    }
    if (query) {
      for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value);
    }

    let response;
    try {
      response = await fetchImpl(url, {
        method,
        headers: {
          [keyHeader]: config.nanswapApiKey,
          Accept: 'application/json',
          ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch (err) {
      const timedOut = err?.name === 'TimeoutError' || err?.name === 'AbortError';
      throw new NanswapError(
        timedOut ? 'Nanswap Pay did not respond in time.' : 'Could not reach Nanswap Pay.',
        { code: 'network' }
      );
    }

    const httpStatus = response.status;
    let text = '';
    try {
      text = await response.text();
    } catch {
      text = '';
    }
    let data = null;
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        data = null;
      }
    }

    // Nanswap reports many failures as HTTP 200 with an { error } body, and
    // rate limits with HTTP 429. Handle both shapes.
    const providerError =
      data && typeof data === 'object' && !Array.isArray(data) && data.error !== undefined && data.error !== null
        ? String(data.error)
        : '';
    if (httpStatus === 429 || /rate.?limit/i.test(providerError)) {
      throw new NanswapError('Nanswap Pay is rate limiting requests right now.', {
        code: 'rate_limited',
        status: httpStatus,
      });
    }
    if (providerError) {
      throw new NanswapError(providerError.slice(0, 300), { code: 'api', status: httpStatus });
    }
    if (!response.ok) {
      throw new NanswapError(`Nanswap Pay returned HTTP ${httpStatus}.`, { code: 'api', status: httpStatus });
    }
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      throw new NanswapError('Nanswap Pay returned an unexpected response.', { code: 'invalid_response' });
    }
    if (data.success === false) {
      throw new NanswapError('Nanswap Pay rejected the request.', { code: 'api', status: httpStatus });
    }
    return data;
  }

  return {
    configured,
    createInvoice(payload) {
      return request('POST', '/order', { body: payload });
    },
    getInvoice(invoiceId) {
      return request('GET', '/order', { query: { id: invoiceId } });
    },
  };
}
