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
// Payment links (products.payment_link, e.g. https://paystack.shop/pay/<slug>): the owner's own Paystack payment
// page is used instead of a payment Skyfly opens. A payment page cannot carry Skyfly's order reference, so the
// order is saved first and the customer is sent to the link; the verified payment is then matched to the order
// (matchLinkPayment) by payment link, exact amount, currency, mode and the customer's email. See
// docs/scaleforge-training.md, "Payment links".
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
  // The training's own Paystack payment link, when it has one: the customer pays there (one training per order).
  // Payment links are live links on the owner's account, so they are used with a live key only: with a test key
  // (the test transaction before going live) every training uses a Paystack test checkout, never a real charge.
  const { rows: items } = await pool.query(
    'SELECT oi.product_code, p.payment_link FROM order_items oi LEFT JOIN products p ON p.business_id = $2 AND p.code = oi.product_code WHERE oi.order_id = $1', [o.id, o.business_id]);
  if (c.mode === 'live' && items.some((i) => i.payment_link)) {
    if (items.length !== 1) throw new PaystackOrderError('Please pay for one training at a time.', { status: 409, code: 'ONE_LINK_PER_ORDER' });
    // A placeholder attempt (no Paystack reference exists yet): matchLinkPayment replaces it with the payment's.
    await pool.query(
      `INSERT INTO payment_transactions (business_id, order_id, provider, kind, status, amount_minor, currency, account_id, provider_ref)
       VALUES ($1, $2, 'paystack', 'payment', 'pending', $3, 'NGN', $4, $5) ON CONFLICT (provider, provider_ref) DO NOTHING`,
      [o.business_id, o.id, o.total_minor, c.mode, `${LINK_PREFIX}${o.reference}-${o.attempt}`]);
    await pool.query("UPDATE orders SET payment_status = 'pending', updated_at = now() WHERE id = $1 AND payment_status IN ('unpaid', 'failed', 'pending')", [o.id]);
    return { redirectUrl: items[0].payment_link, provider: 'paystack', link: true, confirmationUrl: `${baseUrl}/o/${o.reference}?t=${o.access_token}` };
  }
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
  // A payment-link attempt has no Paystack reference to ask about; reconcilePaystackLinks finds its payment.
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
  try {
    if ((event.event === 'charge.success' || event.event === 'charge.failed') && typeof d.reference === 'string') {
      // Only an attempt Skyfly itself opened (its reference is in Skyfly's own records) can change an order.
      r = await applyPaystackTx(pool, config, d.reference, event.event === 'charge.failed' ? { ...d, status: 'failed' } : d, 'Paystack webhook (signature verified)', { onPaid }, { markPaid, markFailed });
      // Not a payment Skyfly opened: perhaps one made on a training's payment link.
      if (r.outcome === 'unknown_payment' && event.event === 'charge.success') r = await matchLinkPayment(pool, config, d, 'Paystack webhook (signature verified)', { onPaid });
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

// ---------- Payment links ----------
export const LINK_PREFIX = 'link:';
const LINK_RE = /^https:\/\/paystack\.(shop|com)\/pay\/([A-Za-z0-9_-]{2,100})$/;
export const linkSlug = (url) => LINK_RE.exec(String(url ?? '').trim())?.[2] ?? null;
export const validPaymentLink = (url) => linkSlug(url) !== null;

// Which of the Hub's payment links a Paystack payment was made on. Paystack records the payment page's address
// with the transaction (metadata.referrer); the numeric page id fields are checked too where Paystack sends them.
export function identifyLink(tx, links) {
  const hay = JSON.stringify([tx?.metadata ?? null, tx?.source ?? null, tx?.page ?? null, tx?.page_id ?? null, tx?.payment_page ?? null]).toLowerCase();
  return links.find((l) => new RegExp(`/pay/${l.slug.toLowerCase().replace(/[-]/g, '\\-')}(?![a-z0-9_-])`).test(hay)) ?? null;
}

async function hubLinks(pool, hub) {
  const { rows } = await pool.query('SELECT code, name, price_minor, payment_link FROM products WHERE business_id = $1 AND payment_link IS NOT NULL', [hub]);
  return rows.map((r) => ({ code: r.code, name: r.name, priceMinor: Number(r.price_minor), slug: linkSlug(r.payment_link) })).filter((l) => l.slug);
}

// A verified, successful Paystack payment (from the signed webhook, Skyfly's own verify call or the list of recent
// payments) that Skyfly did not open itself. It changes an order only when:
//   - the order is in ScaleForge Business Hub, unpaid, paid by Paystack, with a pending payment-link attempt for
//     exactly this amount, in NGN, in the same mode (test/live) as the payment;
//   - the order is for the training whose link was used (or, when Paystack's record does not show the link, for a
//     training with a payment link at exactly this price);
//   - the email the customer gave Skyfly is the email they paid with, and the order was saved in the 7 days before.
// Each Paystack payment is applied to one order only (its reference becomes that attempt's reference, which is
// unique). A payment on a Hub link that fits no order is kept for the owner to review; any other payment on the
// same Paystack account is ignored and nothing about it is stored.
export async function matchLinkPayment(pool, config, tx, source, { onPaid = null } = {}) {
  const c = conf(config);
  if (!c || !tx || tx.status !== 'success' || typeof tx.reference !== 'string') return { outcome: 'ignored' };
  const hub = await hubBusinessId(pool);
  if (!hub) return { outcome: 'ignored' };
  const { markPaid } = await import('./payments.js');
  // Already applied (a repeated webhook, the return page after the webhook, the periodic check): same path, once.
  const { rows: [known] } = await pool.query("SELECT 1 FROM payment_transactions WHERE provider = 'paystack' AND provider_ref = $1", [tx.reference]);
  if (known) return markPaid(pool, config, { provider: 'paystack', ref: tx.reference, paymentId: String(tx.id), amountMinor: tx.amount, currency: tx.currency, accountId: tx.domain, source }, { onPaid });
  const links = await hubLinks(pool, hub);
  if (!links.length || String(tx.currency).toUpperCase() !== 'NGN') return { outcome: 'ignored' };
  // The Hub's subaccount, when configured: a payment without it belongs to someone else on this Paystack account.
  if (c.subaccount && (tx.subaccount?.subaccount_code ?? (typeof tx.subaccount === 'string' ? tx.subaccount : null)) !== c.subaccount) return { outcome: 'ignored' };
  const used = identifyLink(tx, links);
  const amount = Number(tx.amount);
  const candidates = used ? [used] : links.filter((l) => l.priceMinor === amount);
  if (!candidates.length) return { outcome: 'ignored' };
  const email = String(tx.customer?.email ?? '').trim().toLowerCase();
  const paidAt = new Date(tx.paid_at ?? tx.paidAt ?? tx.transaction_date ?? Date.now());
  const at = Number.isNaN(paidAt.getTime()) ? new Date() : paidAt;
  const { rows: fits } = email ? await pool.query(
    `SELECT t.id AS tid, o.id AS order_id, (SELECT oi.product_code FROM order_items oi WHERE oi.order_id = o.id LIMIT 1) AS product_code
       FROM orders o JOIN payment_transactions t ON t.order_id = o.id
      WHERE o.business_id = $1 AND o.payment_method = 'paystack' AND o.payment_status <> 'paid' AND o.payment_status <> 'refunded'
        AND lower(o.email) = $2 AND o.created_at > $3::timestamptz - interval '48 hours' AND o.created_at < $3::timestamptz + interval '10 minutes'
        AND t.provider = 'paystack' AND t.kind = 'payment' AND t.provider_ref LIKE 'link:%' AND t.status IN ('created', 'pending', 'canceled', 'failed')
        AND t.amount_minor = $4 AND t.currency = 'NGN' AND t.account_id = $5
        AND EXISTS (SELECT 1 FROM order_items oi WHERE oi.order_id = o.id AND oi.product_code = ANY($6::text[]))
      ORDER BY t.id DESC`, [hub, email, at.toISOString(), amount, String(tx.domain), candidates.map((l) => l.code)]) : { rows: [] };
  const m = fits[0];
  // Two same-priced trainings (e.g. both ₦7,500) waiting for this customer and Paystack's record does not show which
  // link was used: Skyfly never guesses. Nobody is enrolled; the owner sees it under "Paystack payments to review".
  const fitCodes = [...new Set(fits.map((f) => f.product_code))];
  const customer = {
    name: [tx.customer?.first_name, tx.customer?.last_name].filter(Boolean).join(' ').slice(0, 200) || null,
    email: email.slice(0, 200) || null, phone: tx.customer?.phone ? String(tx.customer.phone).slice(0, 40) : null,
  };
  const record = (productCode, orderId, outcome) => pool.query(
    `INSERT INTO paystack_link_payments (business_id, reference, paystack_id, product_code, link_slug, customer_name, email, phone, amount_minor, currency, mode, paid_at, order_id, outcome)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'NGN', $10, $11, $12, $13)
     ON CONFLICT (reference) DO UPDATE SET order_id = EXCLUDED.order_id, outcome = EXCLUDED.outcome, updated_at = now()
       WHERE paystack_link_payments.outcome <> 'matched'`,
    [hub, tx.reference.slice(0, 200), String(tx.id).slice(0, 40), productCode, (links.find((l) => l.code === productCode) ?? used)?.slug ?? '',
      customer.name, customer.email, customer.phone, amount, tx.domain === 'live' ? 'live' : 'test', at.toISOString(), orderId, outcome]);
  if (!used && fitCodes.length > 1) {
    await record(fitCodes.join(', '), null, 'ambiguous');
    await pool.query("INSERT INTO audit_log (business_id, action, entity_type, entity_id, details) VALUES ($1, 'payment.link_ambiguous', 'paystack_payment', $2, $3)",
      [hub, String(tx.id).slice(0, 40), JSON.stringify({ reference: tx.reference, candidates: fitCodes, amount, source })]);
    return { outcome: 'ambiguous_link_payment' };
  }
  if (!m) {
    // Paid on the Hub's link but no Skyfly order fits: kept for the owner (only when the link itself is known).
    if (!used || used.priceMinor !== amount) return { outcome: 'ignored' };
    await record(used.code, null, 'unmatched');
    await pool.query("INSERT INTO audit_log (business_id, action, entity_type, entity_id, details) VALUES ($1, 'payment.link_unmatched', 'paystack_payment', $2, $3)",
      [hub, String(tx.id).slice(0, 40), JSON.stringify({ reference: tx.reference, product: used.code, amount, source })]);
    return { outcome: 'unmatched_link_payment' };
  }
  // The attempt takes the payment's reference: unique, so the same payment can never pay a second order.
  try {
    const { rowCount } = await pool.query("UPDATE payment_transactions SET provider_ref = $2, status = 'pending', failure_reason = NULL, updated_at = now() WHERE id = $1 AND provider_ref LIKE 'link:%'", [m.tid, tx.reference]);
    if (!rowCount) return { outcome: 'pending' };
  } catch (err) {
    if (err.code !== '23505') throw err;
  }
  const r = await markPaid(pool, config, { provider: 'paystack', ref: tx.reference, paymentId: String(tx.id), amountMinor: tx.amount, currency: tx.currency, accountId: tx.domain, source: `${source}, payment link ${links.find((l) => l.code === m.product_code)?.slug ?? ''}`.trim() }, { onPaid });
  if (r.outcome === 'paid' || r.outcome === 'already_paid') await record(m.product_code, m.order_id, 'matched');
  return r;
}

// Back from a payment link: Paystack adds ?reference=… to the redirect URL set on the payment page. Skyfly asks
// Paystack about that reference itself; the visit alone changes nothing. Returns the order it was matched to.
export async function checkLinkReturn(pool, config, reference, { onPaid = null } = {}) {
  if (!conf(config) || typeof reference !== 'string' || !/^[A-Za-z0-9_.=-]{4,200}$/.test(reference)) return { outcome: 'ignored' };
  const tx = await call(config, `/transaction/verify/${encodeURIComponent(reference)}`).catch(() => null);
  if (!tx || tx.reference !== reference) return { outcome: 'ignored' };
  const r = tx.status === 'success' ? await matchLinkPayment(pool, config, tx, 'Paystack (checked by Skyfly after the payment link)', { onPaid }) : { outcome: 'pending' };
  const hub = await hubBusinessId(pool);
  const { rows: [o] } = await pool.query(
    `SELECT o.reference, o.access_token FROM payment_transactions t JOIN orders o ON o.id = t.order_id
      WHERE t.provider = 'paystack' AND t.provider_ref = $1 AND o.business_id = $2`, [reference, hub]);
  return { ...r, order: o ?? null };
}

// Missed webhook and closed tab: every 10 minutes Skyfly reads the successful payments of the last 2 days from
// Paystack (server to server) and matches the ones on the Hub's links. Only when a payment link is set up.
let lastLinkCheck = 0;
export async function reconcilePaystackLinks(pool, config, { onPaid = null, force = false } = {}) {
  if (!conf(config) || conf(config).mode !== 'live') return []; // payment links are live links (see startPaystackPayment)
  if (!force && Date.now() - lastLinkCheck < 10 * 60 * 1000) return [];
  const hub = await hubBusinessId(pool);
  if (!hub || !(await hubLinks(pool, hub)).length) return [];
  if (!force) lastLinkCheck = Date.now();
  const from = new Date(Date.now() - 2 * 864e5).toISOString();
  const out = [];
  for (let page = 1; page <= 5; page += 1) {
    const list = await call(config, `/transaction?status=success&perPage=100&page=${page}&from=${encodeURIComponent(from)}`);
    if (!Array.isArray(list) || !list.length) break;
    const refs = list.map((t) => t.reference).filter((x) => typeof x === 'string');
    const { rows: done } = await pool.query(
      `SELECT provider_ref AS ref FROM payment_transactions WHERE provider = 'paystack' AND provider_ref = ANY($1::text[]) AND status = 'succeeded'
       UNION SELECT reference FROM paystack_link_payments WHERE reference = ANY($1::text[])`, [refs]);
    const skip = new Set(done.map((d) => d.ref));
    for (const tx of list) {
      if (skip.has(tx.reference)) continue;
      const r = await matchLinkPayment(pool, config, tx, 'Paystack (recent payments checked by Skyfly)', { onPaid }).catch((err) => ({ outcome: 'error', error: String(err.message).slice(0, 120) }));
      if (r.outcome !== 'ignored') out.push({ ref: tx.reference, ...r });
    }
    if (list.length < 100) break;
  }
  return out;
}

// Start-up report (Render log), never a key: what ScaleForge Business Hub's training payments run on, and what the
// owner must set in Paystack. Used to check the production setup after a deploy.
export async function paystackSetupReport(pool, config) {
  const c = conf(config);
  const raw = String(process.env.SCALEFORGE_PAYSTACK_SECRET_KEY ?? '');
  const hub = await hubBusinessId(pool);
  const links = hub ? await hubLinks(pool, hub) : [];
  const base = String(config.publicBaseUrl ?? '').replace(/\/+$/, '') || 'https://<your Skyfly address>';
  const key = c ? `key set (${c.mode}, ending …${c.keyHint ?? String(c.secretKey).trim().slice(-4)})`
    : raw.startsWith('sk_live_') ? 'live key present but IGNORED (SCALEFORGE_PAYSTACK_LIVE_APPROVED is not "yes")'
      : 'NOT SET (SCALEFORGE_PAYSTACK_SECRET_KEY): training payments cannot be confirmed';
  return [
    `ScaleForge Paystack: ${key} | Hub ${hub ? `#${hub}` : 'NOT FOUND'} | subaccount check: ${c?.subaccount ?? 'not set'}`
      + ` | payment links: ${links.length ? links.map((l) => `${l.code} → ${l.slug} (NGN ${l.priceMinor / 100})`).join(', ') : 'none'}`,
    `ScaleForge Paystack: in Paystack set the webhook URL ${base}/webhooks/paystack/orders and, on each payment link, the redirect URL ${base}/pay/paystack/link-return`,
  ];
}
