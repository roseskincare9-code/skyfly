// Naira (NGN) course payments for ScaleForge Business Hub, on the Hub's OWN Paystack account
// (config.payments.paystackOrders, from SCALEFORGE_PAYSTACK_SECRET_KEY). Skyfly's own plan billing
// (services/billing.js, Skyfly's Paystack account) is separate and unchanged.
//
// Flow: the order is saved in Skyfly first (Payment pending). Skyfly asks Paystack to open a payment for that
// exact order: reference = "<order reference>-<attempt>", amount = Skyfly's own total (never the browser's).
// The customer pays on Paystack's page and comes back to /pay/paystack/return, which ASKS Paystack
// (server-to-server) and never marks anything Paid by itself. The order becomes Paid only in payments.markPaid():
//   - from Paystack's webhook whose x-paystack-signature (HMAC-SHA512 with the Hub's secret key) is valid, or
//   - from Skyfly's own GET /transaction/verify/<reference> with the secret key,
// and only when amount, currency and mode (test/live) equal what Skyfly asked for. Each confirmation is applied
// once; a repeated webhook or a refresh changes nothing (and Purchase is sent once per order).
//
// Test keys (sk_test_…) take test orders only (page in test mode or a "TEST ORDER" name), so a real customer can
// never be marked Paid by a test payment.
import { createHmac, timingSafeEqual } from 'node:crypto';
import { HUB } from './setup.js';

export class PaystackOrderError extends Error {
  constructor(message, { status = 502, code = 'PAYMENT_ERROR' } = {}) { super(message); this.status = status; this.code = code; }
}

const conf = (config) => config.payments?.paystackOrders ?? null;

// The ScaleForge Business Hub's ID: the business recorded when it was created (survives a rename), else its slug.
export async function hubBusinessId(pool) {
  const { rows: [done] } = await pool.query("SELECT business_id FROM audit_log WHERE action = 'business.scaleforge_hub_created' AND business_id IS NOT NULL ORDER BY id LIMIT 1");
  const id = done?.business_id ?? (await pool.query('SELECT id FROM businesses WHERE slug = $1', [HUB.slug])).rows[0]?.id ?? null;
  return id ? Number(id) : null;
}

// Can this business take Paystack payments for this order (test orders only with a test key)?
export async function paystackAvailable(pool, config, businessId, { isTest = false } = {}) {
  const c = conf(config);
  if (!c) return false;
  if (Number(businessId) !== (await hubBusinessId(pool))) return false;
  return c.mode === 'live' || isTest;
}

async function call(config, path, { method = 'GET', body } = {}) {
  const c = conf(config);
  if (!c) throw new PaystackOrderError('Paystack is not set up for this business yet.', { status: 503, code: 'NOT_CONFIGURED' });
  const res = await fetch(`${c.apiBase}${path}`, {
    method, headers: { Authorization: `Bearer ${c.secretKey}`, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(20000),
  });
  const j = await res.json().catch(() => ({}));
  if (!res.ok || j.status === false) throw new PaystackOrderError(`Paystack: ${j.message || `HTTP ${res.status}`}`.slice(0, 200));
  return j.data;
}

// Opens a Paystack payment for an unpaid Paystack order. Returns { redirectUrl }.
export async function startPaystackPayment(pool, config, orderId, { baseUrl }) {
  const { rows: [o] } = await pool.query(
    `SELECT id, business_id, reference, access_token, total_minor, currency, payment_method, payment_status, email, is_test, customer_name, phone,
            (SELECT count(*)::int FROM payment_transactions t WHERE t.order_id = orders.id AND t.kind = 'payment') + 1 AS attempt
       FROM orders WHERE id = $1`, [orderId]);
  if (!o || o.payment_method !== 'paystack') throw new PaystackOrderError('This order is not paid with Paystack.', { status: 400, code: 'NOT_ONLINE' });
  if (o.payment_status === 'paid') throw new PaystackOrderError('This order is already paid.', { status: 409, code: 'ALREADY_PAID' });
  if (o.currency !== 'NGN') throw new PaystackOrderError('Paystack payment is in NGN only.', { status: 400, code: 'CURRENCY' });
  if (!o.email) throw new PaystackOrderError('An email address is needed for the payment receipt.', { status: 400, code: 'EMAIL' });
  if (!(await paystackAvailable(pool, config, o.business_id, { isTest: o.is_test }))) {
    throw new PaystackOrderError('Online payment is not available for this order right now.', { status: 409, code: 'GATEWAY_UNAVAILABLE' });
  }
  const c = conf(config);
  const ref = `${o.reference}-${o.attempt}`;
  const back = `${baseUrl}/pay/paystack/return?o=${encodeURIComponent(o.reference)}&t=${o.access_token}`;
  const data = await call(config, '/transaction/initialize', {
    method: 'POST',
    body: {
      email: o.email, amount: Number(o.total_minor), currency: 'NGN', reference: ref, callback_url: back,
      metadata: { skyfly_order: o.reference, business_id: Number(o.business_id), cancel_action: back,
        custom_fields: [{ display_name: 'Order', variable_name: 'skyfly_order', value: o.reference }] },
    },
  });
  if (!data?.authorization_url) throw new PaystackOrderError('Paystack did not return a payment page.');
  await pool.query(
    `INSERT INTO payment_transactions (business_id, order_id, provider, kind, status, amount_minor, currency, account_id, provider_ref)
     VALUES ($1, $2, 'paystack', 'payment', 'pending', $3, 'NGN', $4, $5) ON CONFLICT (provider, provider_ref) DO NOTHING`,
    [o.business_id, o.id, o.total_minor, c.mode, ref]);
  await pool.query("UPDATE orders SET payment_status = 'pending', updated_at = now() WHERE id = $1 AND payment_status IN ('unpaid', 'failed', 'pending')", [o.id]);
  return { redirectUrl: data.authorization_url, provider: 'paystack', confirmationUrl: `${baseUrl}/o/${o.reference}?t=${o.access_token}` };
}

// Paystack's own record of one attempt, applied through markPaid / markFailed (server-to-server).
export async function checkPaystack(pool, config, t, opts = {}) {
  const { markPaid, markFailed } = await import('./payments.js');
  const tx = await call(config, `/transaction/verify/${encodeURIComponent(t.provider_ref)}`);
  return applyPaystackTx(pool, config, t.provider_ref, tx, 'Paystack (checked by Skyfly)', opts, { markPaid, markFailed });
}

async function applyPaystackTx(pool, config, ref, tx, source, opts, { markPaid, markFailed }) {
  if (!tx || tx.reference !== ref) return { outcome: 'pending' };
  if (tx.status === 'success') {
    return markPaid(pool, config, { provider: 'paystack', ref, paymentId: String(tx.id), amountMinor: tx.amount, currency: tx.currency, accountId: tx.domain, source }, opts);
  }
  if (tx.status === 'failed' || tx.status === 'reversed') return markFailed(pool, { provider: 'paystack', ref, reason: `Paystack: ${tx.gateway_response || tx.status}` });
  return { outcome: 'pending' }; // ongoing / abandoned / pending: the customer may still pay
}

// x-paystack-signature = HMAC-SHA512 of the exact raw body with the Hub's secret key.
export function verifyPaystackOrderWebhook(config, rawBody, signature) {
  const key = conf(config)?.secretKey;
  if (!key || !signature) return null;
  const expected = createHmac('sha512', key).update(rawBody).digest();
  const got = Buffer.from(String(signature), 'hex');
  if (got.length !== expected.length || !timingSafeEqual(got, expected)) return null;
  try { return JSON.parse(rawBody); } catch { return null; }
}

export async function handlePaystackOrderWebhook(pool, config, { rawBody, signature, onPaid = null }) {
  const event = verifyPaystackOrderWebhook(config, rawBody, signature);
  if (!event) return { status: 401, body: { ok: false, error: 'BAD_SIGNATURE' } };
  const { markPaid, markFailed, markRefunded, firstDelivery, noteOutcome } = await import('./payments.js');
  const d = event.data ?? {};
  const eventId = `${event.event}:${String(d.id ?? d.reference ?? '').slice(0, 80)}`;
  if (!(await firstDelivery(pool, 'paystack', eventId, String(event.event).slice(0, 60)))) return { status: 200, body: { ok: true, duplicate: true } };
  let r = { outcome: 'ignored' };
  if ((event.event === 'charge.success' || event.event === 'charge.failed') && typeof d.reference === 'string') {
    // Only an attempt Skyfly itself opened (its reference is in Skyfly's own records) can change an order.
    r = await applyPaystackTx(pool, config, d.reference, event.event === 'charge.failed' ? { ...d, status: 'failed' } : d, 'Paystack webhook (signature verified)', { onPaid }, { markPaid, markFailed });
  } else if (event.event === 'refund.processed') {
    const txId = d.transaction?.id ?? d.transaction_id;
    if (txId != null) r = await markRefunded(pool, { provider: 'paystack', paymentId: String(txId), amountMinor: d.amount, refundRef: `refund-${d.id ?? txId}`, source: 'Paystack webhook (signature verified)' });
  }
  await noteOutcome(pool, 'paystack', eventId, r.outcome, r.orderId);
  return { status: 200, body: { ok: true, outcome: r.outcome } };
}
