// Stripe Payment Links on a business's OWN Stripe account (buy.stripe.com links it made itself).
//
// The page saves the order in Skyfly first and sends the customer to the payment link with
// client_reference_id = the Skyfly order reference. Stripe then sends a signed webhook to this business's
// own endpoint (/webhooks/stripe/payment-links/<token>), signed with that endpoint's secret, which the owner
// saved in Skyfly (encrypted). The order becomes Paid only when ALL of these hold:
//   - the Stripe-Signature is valid for this business's endpoint secret (and at most 5 minutes old);
//   - the event is a completed Checkout Session with payment_status "paid";
//   - client_reference_id is an order reference of the SAME business;
//   - Stripe's amount_total and currency equal the order's total and currency;
//   - live events apply to real orders only, Stripe test-mode events to test orders only.
// Each event is applied once (repeated deliveries change nothing); an order already Paid stays as it is.
// Marking Paid runs the usual after-payment step (server-side Purchase to the page's pixels, deduplicated
// per order and pixel). Nothing is ever charged, refunded or changed at Stripe.
import { randomBytes, randomUUID } from 'node:crypto';
import { CREDENTIALS, sealCredential, openCredential } from '../lib/credentials.js';
import { audit } from '../lib/audit.js';
import { verifyStripeSignature, firstDelivery, noteOutcome } from './payments.js';

export const LINK_EVENTS = ['checkout.session.completed', 'checkout.session.async_payment_succeeded'];
const PROVIDER = 'stripe_link';
const SECRET_RE = /^whsec_[A-Za-z0-9+/=_-]{16,200}$/;

export class LinkSetupError extends Error {}

export const endpointPath = (token) => `/webhooks/stripe/payment-links/${token}`;

export async function linkEndpoint(pool, businessId) {
  const { rows: [e] } = await pool.query(
    `SELECT business_id, token, signing_secret_enc IS NOT NULL AS has_secret, created_at, updated_at,
            last_event_at, last_event_type, last_livemode, last_outcome
       FROM stripe_link_webhooks WHERE business_id = $1`, [businessId]);
  return e ?? null;
}

// Creates the business's endpoint address once (the same address afterwards).
export async function ensureLinkEndpoint(pool, req, businessId) {
  const token = randomBytes(18).toString('base64url');
  const { rowCount } = await pool.query(
    'INSERT INTO stripe_link_webhooks (business_id, token, created_by) VALUES ($1, $2, $3) ON CONFLICT (business_id) DO NOTHING',
    [businessId, token, req?.session?.userId ?? null]);
  if (rowCount) await audit(pool, req, { action: 'payments.stripe_links_endpoint_created', businessId });
  return linkEndpoint(pool, businessId);
}

// Saves (or replaces) the endpoint's signing secret, encrypted. The secret is never shown again.
export async function saveLinkSecret(pool, config, req, businessId, secret) {
  const s = String(secret ?? '').trim();
  if (!SECRET_RE.test(s)) throw new LinkSetupError('Paste the endpoint\'s signing secret from Stripe: it starts with whsec_.');
  if (!config.encryptionKey) throw new LinkSetupError('Skyfly cannot store secrets yet (SKYFLY_ENCRYPTION_KEY is not set on the server).');
  const credId = randomUUID(); // a new credential record each time (the old one is revoked)
  const { rowCount } = await pool.query(
    'UPDATE stripe_link_webhooks SET signing_secret_enc = $2, cred_id = $3, updated_at = now() WHERE business_id = $1',
    [businessId, sealCredential(config, CREDENTIALS.stripe_link_signing_secret, { business_id: businessId, cred_id: credId }, s), credId]);
  if (!rowCount) throw new LinkSetupError('Create the webhook address first.');
  await audit(pool, req, { action: 'payments.stripe_links_secret_saved', businessId });
}

export async function recentLinkPayments(pool, businessId, limit = 15) {
  const { rows } = await pool.query(
    `SELECT p.created_at, p.event_type, p.livemode, p.amount_minor, p.currency, p.outcome, p.detail, p.client_reference_id,
            o.id AS order_id, o.reference
       FROM stripe_link_payments p LEFT JOIN orders o ON o.id = p.order_id
      WHERE p.business_id = $1 ORDER BY p.id DESC LIMIT $2`, [businessId, limit]);
  return rows;
}

// Handles one delivery to /webhooks/stripe/payment-links/:token. Returns { status, body } for the response.
// 2xx tells Stripe the event was received (also for events Skyfly records but does not apply); 4xx/5xx makes
// Stripe retry, which is only wanted when the event could not be checked or saved.
export async function handleLinkWebhook(pool, config, { token, rawBody, signature, now = Date.now(), onPaid = null }) {
  if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{10,64}$/.test(token)) return { status: 404, body: { ok: false, error: 'UNKNOWN_ENDPOINT' } };
  const { rows: [ep] } = await pool.query('SELECT * FROM stripe_link_webhooks WHERE token = $1', [token]);
  if (!ep) return { status: 404, body: { ok: false, error: 'UNKNOWN_ENDPOINT' } };
  if (!ep.signing_secret_enc || !config.encryptionKey) return { status: 503, body: { ok: false, error: 'NOT_SET_UP' } };
  let secret;
  try { secret = openCredential(config, CREDENTIALS.stripe_link_signing_secret, ep); /* bound to the endpoint's own business */ } catch { return { status: 503, body: { ok: false, error: 'NOT_SET_UP' } }; }
  const event = verifyStripeSignature(secret, rawBody, signature, now);
  if (!event || typeof event.id !== 'string' || typeof event.type !== 'string') return { status: 400, body: { ok: false, error: 'BAD_SIGNATURE' } };

  const businessId = ep.business_id;
  const livemode = event.livemode === true;
  const key = `${businessId}:${event.id}`;
  await pool.query(
    'UPDATE stripe_link_webhooks SET last_event_at = now(), last_event_type = $2, last_livemode = $3 WHERE business_id = $1',
    [businessId, event.type.slice(0, 100), livemode]);
  if (!(await firstDelivery(pool, PROVIDER, key, event.type.slice(0, 100)))) return { status: 200, body: { ok: true, duplicate: true } };

  let result;
  try {
    result = LINK_EVENTS.includes(event.type)
      ? await applySession(pool, { businessId, event, livemode })
      : { outcome: 'ignored', detail: `Event type ${event.type} is not used (only completed checkouts).` };
  } catch (err) {
    // Not applied: forget the delivery so Stripe's retry is processed again.
    await pool.query('DELETE FROM payment_webhook_events WHERE provider = $1 AND event_id = $2', [PROVIDER, key]).catch(() => {});
    throw err;
  }
  await noteOutcome(pool, PROVIDER, key, result.outcome, result.orderId);
  await pool.query('UPDATE stripe_link_webhooks SET last_outcome = $2 WHERE business_id = $1', [businessId, result.outcome]);
  if (result.outcome === 'paid' && onPaid) await Promise.resolve(onPaid(result.orderId)).catch((err) => console.error('After-payment step failed:', err.message));
  return { status: 200, body: { ok: true, outcome: result.outcome } };
}

async function applySession(pool, { businessId, event, livemode }) {
  const s = event.data?.object ?? {};
  const ref = typeof s.client_reference_id === 'string' ? s.client_reference_id.slice(0, 200) : null;
  const facts = {
    session: typeof s.id === 'string' ? s.id.slice(0, 200) : null,
    paymentIntent: typeof s.payment_intent === 'string' ? s.payment_intent.slice(0, 200) : (typeof s.payment_intent?.id === 'string' ? s.payment_intent.id.slice(0, 200) : null),
    paymentLink: typeof s.payment_link === 'string' ? s.payment_link.slice(0, 200) : null,
    amount: Number.isSafeInteger(s.amount_total) ? s.amount_total : null,
    currency: typeof s.currency === 'string' ? s.currency.toUpperCase().slice(0, 10) : null,
  };
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const record = async (outcome, detail, orderId = null) => {
      await client.query(
        `INSERT INTO stripe_link_payments (business_id, order_id, event_id, event_type, session_id, payment_intent, payment_link,
                                           client_reference_id, livemode, amount_minor, currency, outcome, detail)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13) ON CONFLICT (business_id, event_id) DO NOTHING`,
        [businessId, orderId, event.id, event.type, facts.session, facts.paymentIntent, facts.paymentLink, ref, livemode,
          facts.amount, facts.currency, outcome, detail ? String(detail).slice(0, 500) : null]);
      await client.query('COMMIT');
      return { outcome, orderId };
    };

    if (s.object !== undefined && s.object !== 'checkout.session') return record('ignored', 'Not a Checkout Session.');
    if (s.payment_status !== 'paid') return record('awaiting_payment', `Stripe payment status: ${String(s.payment_status ?? 'unknown').slice(0, 40)}.`);
    if (!ref) return record('no_reference', 'The payment has no Skyfly order reference (client_reference_id).');
    const { rows: [o] } = await client.query(
      'SELECT id, reference, business_id, total_minor, currency, payment_status, is_test FROM orders WHERE reference = $1 AND business_id = $2 FOR UPDATE',
      [ref, businessId]);
    if (!o) return record('no_matching_order', `No order ${ref} in this business.`);
    if (livemode && o.is_test) return record('test_order_live_payment', 'A live payment for a test order: not applied. Check it in Stripe.', o.id);
    if (!livemode && !o.is_test) return record('test_event', 'Stripe test-mode event for a real order: not applied (test events only apply to test orders).', o.id);
    if (facts.currency !== String(o.currency).toUpperCase()) return record('mismatch_currency', `Stripe ${facts.currency ?? '?'} vs order ${o.currency}.`, o.id);
    if (facts.amount === null || Number(facts.amount) !== Number(o.total_minor)) return record('mismatch_amount', `Stripe ${facts.amount ?? '?'} vs order ${o.total_minor} (minor units).`, o.id);
    if (o.payment_status === 'paid') return record('already_paid', 'The order was already Paid; nothing changed. If the customer paid twice, check Stripe.', o.id);

    await client.query("UPDATE orders SET payment_status = 'paid', updated_at = now() WHERE id = $1 AND business_id = $2", [o.id, businessId]);
    await client.query(
      `INSERT INTO order_status_history (order_id, from_status, to_status, note, changed_by, kind) VALUES ($1, $2, 'paid', $3, NULL, 'payment')`,
      [o.id, o.payment_status, `Paid with a Stripe payment link${facts.paymentIntent ? ` (${facts.paymentIntent})` : ''}, confirmed by a signed Stripe webhook${livemode ? '' : ' (Stripe test mode)'}.`]);
    await client.query(
      `INSERT INTO audit_log (business_id, user_id, action, entity_type, entity_id, details) VALUES ($1, NULL, 'payment.stripe_link_paid', 'order', $2, $3)`,
      [businessId, o.reference, JSON.stringify({ session: facts.session, payment_intent: facts.paymentIntent, amount: facts.amount, currency: facts.currency, livemode })]);
    return record('paid', null, o.id);
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}
