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
// Every payment is a checkout Skyfly opens itself through Paystack's API (hosted checkout), tied to one order by its
// reference. The old payment-link mode (the owner's own Paystack payment pages, matched afterwards by email) has
// been removed: the Hub shares its Paystack account with Larose Skincare, and Skyfly must never list, read or
// match that account's other transactions. Skyfly only ever asks Paystack about references it created itself.
//
// Test keys (sk_test_… or restricted rk_test_…) take test orders only (page in test mode or a "TEST ORDER" name), so a real customer can
// never be marked Paid by a test payment.
import { createHmac, timingSafeEqual } from 'node:crypto';
import { HUB } from './setup.js';
import { paystackKeyMode } from '../config.js';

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
export async function startPaystackPayment(pool, config, orderId, { baseUrl, ...opts }) {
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
  const confirmationUrl = `${baseUrl}/o/${o.reference}?t=${o.access_token}`;
  // A new attempt for an order that already has one (the customer came back to pay again): first ask Paystack
  // about the earlier attempts, so a payment already made is applied (and shown) instead of being taken twice.
  // Earlier attempts Paystack reports as not completed are closed; the new attempt replaces them. Attempts closed in
  // the last 2 days are asked about again: the customer may have paid on that older Paystack page after all.
  const { rows: earlier } = await pool.query(
    `SELECT * FROM payment_transactions WHERE order_id = $1 AND provider = 'paystack' AND kind = 'payment' AND provider_ref NOT LIKE 'link:%'
        AND (status IN ('created', 'pending') OR (status = 'canceled' AND created_at > now() - interval '48 hours'))
      ORDER BY id DESC LIMIT 10`,
    [o.id]);
  for (const t of earlier) {
    const r = await checkPaystack(pool, config, t, { onPaid: opts.onPaid ?? null }).catch(() => ({ outcome: 'pending' }));
    if (r.outcome === 'paid' || r.outcome === 'already_paid') return { redirectUrl: confirmationUrl, provider: 'paystack', alreadyPaid: true, confirmationUrl };
    if (r.outcome === 'pending' && r.paystackStatus === 'abandoned') {
      await pool.query("UPDATE payment_transactions SET status = 'canceled', failure_reason = 'Not completed on Paystack; replaced by a new attempt', updated_at = now() WHERE id = $1 AND status IN ('created', 'pending')", [t.id]);
    }
  }
  const ref = `${o.reference}-${o.attempt}`;
  const back = `${baseUrl}/pay/paystack/return?o=${encodeURIComponent(o.reference)}&t=${o.access_token}`;
  const data = await call(config, '/transaction/initialize', {
    method: 'POST',
    body: {
      email: o.email, amount: Number(o.total_minor), currency: 'NGN', reference: ref, callback_url: back,
      metadata: { skyfly_order: o.reference, business_id: Number(o.business_id), cancel_action: back,
        custom_fields: [{ display_name: 'Order', variable_name: 'skyfly_order', value: o.reference }] },
      // Optional: settle Skill Forge's money to its own Paystack subaccount (SCALEFORGE_PAYSTACK_SUBACCOUNT, ACCT_…).
      // Not set: the main account, as before. Payment methods are not restricted: Paystack shows every channel
      // enabled on the account (cards, bank transfer, USSD, Apple Pay…). The amount is always in NGN.
      ...(c.subaccount ? { subaccount: c.subaccount } : {}),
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
  // An attempt from the removed payment-link mode has no Paystack reference to ask about (closed after a day).
  if (String(t.provider_ref).startsWith(LINK_PREFIX)) return { outcome: 'pending' };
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
  return { outcome: 'pending', paystackStatus: String(tx.status ?? '') }; // ongoing / abandoned / pending: not paid (yet)
}

// x-paystack-signature = HMAC-SHA512 of the exact raw body with the Hub's secret key.
export function verifyPaystackOrderWebhook(config, rawBody, signature) {
  const c = conf(config);
  const key = c?.secretKey;
  // A restricted key (rk_…) is not what Paystack signs webhooks with: none is accepted, and payments are confirmed
  // by Skyfly's own verification (return check and background check) instead.
  if (!key || c.restricted || !signature) return null;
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
  try {
    if ((event.event === 'charge.success' || event.event === 'charge.failed') && typeof d.reference === 'string') {
      // Only an attempt Skyfly itself opened (its reference is in Skyfly's own records) can change an order.
      r = await applyPaystackTx(pool, config, d.reference, event.event === 'charge.failed' ? { ...d, status: 'failed' } : d, 'Paystack webhook (signature verified)', { onPaid }, { markPaid, markFailed });
      // Not a payment Skyfly opened (for example a Larose Skincare sale on the shared Paystack account): ignored, and
      // nothing about it is kept.
      if (r.outcome === 'unknown_payment') r = { outcome: 'ignored' };
    } else if (event.event === 'refund.processed') {
      const txId = d.transaction?.id ?? d.transaction_id;
      if (txId != null) r = await markRefunded(pool, { provider: 'paystack', paymentId: String(txId), amountMinor: d.amount, refundRef: `refund-${d.id ?? txId}`, source: 'Paystack webhook (signature verified)' });
    }
  } catch (err) {
    // Not applied (for example the database was briefly unavailable): forget the delivery, so Paystack's retry of
    // this same event is applied instead of being skipped as a duplicate. Paystack retries on a non-200 reply.
    await pool.query("DELETE FROM payment_webhook_events WHERE provider = 'paystack' AND event_id = $1", [eventId]).catch(() => {});
    throw err;
  }
  // Not the Hub's payment (another business on the same Paystack account): nothing about it is kept, not even the
  // delivery record. A retried delivery is simply ignored again.
  if (r.outcome === 'ignored' && String(event.event).startsWith('charge.')) await pool.query("DELETE FROM payment_webhook_events WHERE provider = 'paystack' AND event_id = $1", [eventId]);
  else await noteOutcome(pool, 'paystack', eventId, r.outcome, r.orderId);
  return { status: 200, body: { ok: true, outcome: r.outcome } };
}

// ---------- Refunds (the Hub's own Paystack payments only) ----------
// The Paystack account is shared with Larose Skincare: Skyfly refunds, and asks about refunds of, only payments it
// recorded itself for the Hub (by their Paystack transaction ID). It never lists the account's refunds as a whole.

// Owner-requested full refund of a paid Hub order. The order becomes Refunded (and access is revoked) only when
// Paystack reports the refund as processed: at once if it already is, otherwise through reconcilePaystackRefunds.
export async function refundPaystackPayment(pool, config, { businessId, orderId }) {
  const c = conf(config);
  if (!c) throw new PaystackOrderError('Paystack is not set up for this business.', { status: 409, code: 'NOT_CONFIGURED' });
  if (Number(businessId) !== (await hubBusinessId(pool))) throw new PaystackOrderError('Paystack refunds are not available for this business.', { status: 403, code: 'NOT_HUB' });
  const { rows: [t] } = await pool.query(
    `SELECT * FROM payment_transactions WHERE order_id = $1 AND business_id = $2 AND provider = 'paystack' AND kind = 'payment' AND status = 'succeeded'
      ORDER BY id DESC LIMIT 1`, [orderId, businessId]);
  if (!t || !t.provider_payment_id) throw new PaystackOrderError('There is no completed Paystack payment on this order to refund.', { status: 400, code: 'NOT_REFUNDABLE' });
  if (t.account_id !== c.mode) throw new PaystackOrderError(`This payment was made in ${t.account_id} mode; Skyfly is now using a ${c.mode} key. Refund it in the Paystack dashboard.`, { status: 409, code: 'MODE' });
  // One refund request per order: a placeholder row (unique reference) is taken first, so a double click or two
  // tabs can never ask Paystack twice.
  const hold = `refund-request-${t.id}`;
  const { rows: [already] } = await pool.query(
    "SELECT status FROM payment_transactions WHERE order_id = $1 AND provider = 'paystack' AND kind = 'refund' AND status IN ('pending', 'refunded') LIMIT 1", [orderId]);
  if (already) throw new PaystackOrderError(already.status === 'refunded' ? 'This payment is already refunded.' : 'A refund is already requested for this payment; Skyfly updates the order when Paystack processes it.', { status: 409, code: 'ALREADY_REQUESTED' });
  const { rowCount } = await pool.query(
    `INSERT INTO payment_transactions (business_id, order_id, provider, kind, status, amount_minor, currency, account_id, provider_ref, provider_payment_id)
     VALUES ($1, $2, 'paystack', 'refund', 'pending', $3, $4, $5, $6, $7) ON CONFLICT (provider, provider_ref) DO NOTHING`,
    [t.business_id, t.order_id, t.amount_minor, t.currency, t.account_id, hold, t.provider_payment_id]);
  if (!rowCount) throw new PaystackOrderError('A refund is already being requested for this payment.', { status: 409, code: 'ALREADY_REQUESTED' });
  let r;
  try {
    r = await call(config, '/refund', { method: 'POST', body: { transaction: String(t.provider_payment_id) } });
  } catch (err) {
    await pool.query("DELETE FROM payment_transactions WHERE provider = 'paystack' AND provider_ref = $1 AND status = 'pending'", [hold]);
    throw err;
  }
  const ref = `refund-${r?.id ?? t.provider_payment_id}`;
  await pool.query(
    "UPDATE payment_transactions SET provider_ref = $2, amount_minor = $3, updated_at = now() WHERE provider = 'paystack' AND provider_ref = $1",
    [hold, ref, Number(r?.amount ?? t.amount_minor)]);
  await pool.query('UPDATE payment_transactions SET refund_checked_at = now() WHERE id = $1', [t.id]);
  if (r?.status === 'processed') {
    const { markRefunded } = await import('./payments.js');
    return { ...(await markRefunded(pool, { provider: 'paystack', paymentId: String(t.provider_payment_id), amountMinor: Number(r.amount ?? t.amount_minor), refundRef: ref, source: 'refund requested in Skyfly' })), refundStatus: r.status };
  }
  return { outcome: 'refund_pending', orderId: t.order_id, refundStatus: String(r?.status ?? 'pending') };
}

// Refunds made in the Paystack dashboard (or requested in Skyfly), found without the account's webhook: for each of
// the Hub's own succeeded payments, Skyfly asks Paystack for that one transaction's refunds. Recent payments every
// 6 hours, older ones daily (for 120 days), and a payment with a refund in progress every 10 minutes.
export async function reconcilePaystackRefunds(pool, config, { limit = 25 } = {}) {
  const c = conf(config);
  if (!c) return [];
  const hub = await hubBusinessId(pool);
  if (!hub) return [];
  const { markRefunded } = await import('./payments.js');
  const { rows } = await pool.query(
    `SELECT t.* FROM payment_transactions t
      WHERE t.business_id = $1 AND t.provider = 'paystack' AND t.kind = 'payment' AND t.status = 'succeeded' AND t.account_id = $2
        AND t.provider_payment_id IS NOT NULL AND t.created_at > now() - interval '120 days'
        AND (t.refund_checked_at IS NULL
          OR (EXISTS (SELECT 1 FROM payment_transactions r WHERE r.order_id = t.order_id AND r.provider = 'paystack' AND r.kind = 'refund' AND r.status = 'pending')
              AND t.refund_checked_at < now() - interval '10 minutes')
          OR (t.created_at > now() - interval '14 days' AND t.refund_checked_at < now() - interval '6 hours')
          OR t.refund_checked_at < now() - interval '24 hours')
      ORDER BY t.refund_checked_at NULLS FIRST LIMIT $3`, [hub, c.mode, limit]);
  const out = [];
  for (const t of rows) {
    try {
      const list = await call(config, `/refund?transaction=${encodeURIComponent(t.provider_payment_id)}`);
      for (const r of Array.isArray(list) ? list : []) {
        // Only refunds of this very payment count (never another transaction on the shared account).
        if (String(r?.transaction?.id ?? r?.transaction ?? '') !== String(t.provider_payment_id) || r.id == null) continue;
        const ref = `refund-${r.id}`;
        if (r.status === 'processed') {
          // A refund Skyfly requested is still waiting under its request reference only if Paystack's reply was lost.
          await pool.query("DELETE FROM payment_transactions WHERE provider = 'paystack' AND provider_ref = $1 AND status = 'pending'", [`refund-request-${t.id}`]);
          const res = await markRefunded(pool, { provider: 'paystack', paymentId: String(t.provider_payment_id), amountMinor: Number(r.amount), refundRef: ref, source: 'Paystack (checked by Skyfly)' });
          if (res.outcome === 'refunded') out.push({ ref: t.provider_ref, refund: r.id, ...res });
        } else if (r.status === 'failed') {
          await pool.query("UPDATE payment_transactions SET status = 'failed', failure_reason = 'Paystack: refund failed', updated_at = now() WHERE provider = 'paystack' AND provider_ref = $1 AND status = 'pending'", [ref]);
        } else {
          // Pending / processing (e.g. made in the Paystack dashboard): shown on the order as a refund in progress.
          await pool.query(
            `INSERT INTO payment_transactions (business_id, order_id, provider, kind, status, amount_minor, currency, account_id, provider_ref, provider_payment_id)
             VALUES ($1, $2, 'paystack', 'refund', 'pending', $3, $4, $5, $6, $7) ON CONFLICT (provider, provider_ref) DO NOTHING`,
            [t.business_id, t.order_id, Number(r.amount ?? t.amount_minor), t.currency, t.account_id, ref, t.provider_payment_id]);
        }
      }
      await pool.query('UPDATE payment_transactions SET refund_checked_at = now() WHERE id = $1', [t.id]);
    } catch (err) {
      out.push({ ref: t.provider_ref, outcome: 'error', error: String(err.message).slice(0, 120) });
    }
  }
  return out;
}

// Attempts made by the removed payment-link mode carry this prefix (no Paystack reference to ask about).
export const LINK_PREFIX = 'link:';

// Start-up report (Render log), never a key: what ScaleForge Business Hub's payments run on. Used to check the
// production setup after a deploy. The webhook is not required (Option A: Larose keeps the account's webhook).
export async function paystackSetupReport(pool, config) {
  const c = conf(config);
  const raw = String(process.env.SCALEFORGE_PAYSTACK_SECRET_KEY ?? '');
  const hub = await hubBusinessId(pool);
  const key = c ? `key set (${c.mode}${c.restricted ? ', restricted key' : ''}, ending …${c.keyHint ?? String(c.secretKey).trim().slice(-4)})`
    : paystackKeyMode(raw) === 'live' ? 'live key present but IGNORED (SCALEFORGE_PAYSTACK_LIVE_APPROVED is not "yes")'
      : raw.trim() ? 'key in an unknown format, IGNORED (expected sk_live_, rk_live_, sk_test_ or rk_test_): payments for digital products are closed'
        : 'NOT SET (SCALEFORGE_PAYSTACK_SECRET_KEY): payments for digital products are closed';
  return [
    `ScaleForge Paystack: ${key} | Hub ${hub ? `#${hub}` : 'NOT FOUND'} | settlement subaccount: ${c?.subaccount ?? 'not set (main account)'}`
      + ' | checkout: opened by Skyfly (API) | confirmation: return check + background check (the account webhook is not changed)',
  ];
}
