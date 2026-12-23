// Bank transfer orders: the page's receiving details, the customer's one "I HAVE PAID — CONFIRM MY ORDER" button,
// and the review in the dashboard. The button only records the customer's request (payment status 'pending',
// "Payment confirmation requested") and hands over to WhatsApp: it NEVER marks the order paid. Only an owner or
// manager, after checking that the money arrived in the account, sets "Payment verified" (paid) or "Payment failed".
import { audit } from '../lib/audit.js';
import { formatMoney } from '../lib/money.js';

export class TransferError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

export const METHOD_STATES = ['available', 'unconfirmed'];

const text = (v, max) => String(v ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);

// A page's bank transfer settings (landing_pages.bank_transfer), checked before they are stored or shown.
//   { currency, products: [codes], accountName, details: [{ label, value }], methods: [{ name, status, note }],
//     offers: { code: { title, price, gift } }, whatsapp, brand, note, contactAfterPayment }
// contactAfterPayment: true → the page's WhatsApp contact is shown to a customer ONLY once their order's payment is
// verified (payment status Paid, set by the business after checking the money arrived). Never before payment, never
// for "I HAVE PAID" alone, never on the sales page. Applies to every order from that page (bank transfer or online).
export function parseConfig(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const products = Array.isArray(raw.products) ? raw.products.map((c) => text(c, 60)).filter(Boolean) : [];
  const details = Array.isArray(raw.details) ? raw.details.map((d) => ({ label: text(d?.label, 60), value: text(d?.value, 200) })).filter((d) => d.label && d.value) : [];
  const methods = Array.isArray(raw.methods) ? raw.methods.map((m) => ({ name: text(m?.name, 120), status: METHOD_STATES.includes(m?.status) ? m.status : 'unconfirmed', note: text(m?.note, 300) })).filter((m) => m.name) : [];
  if (!products.length || !details.length) return null;
  const offers = {};
  for (const [code, o] of Object.entries(raw.offers ?? {})) offers[text(code, 60)] = { title: text(o?.title, 160), price: text(o?.price, 40), gift: text(o?.gift, 160) };
  return {
    currency: text(raw.currency, 3).toUpperCase() || null,
    products, details, methods, offers,
    whatsapp: String(raw.whatsapp ?? '').replace(/\D/g, '').slice(0, 15) || null,
    brand: text(raw.brand, 80) || null,
    note: text(raw.note, 500),
    contactAfterPayment: raw.contactAfterPayment === true,
  };
}

// The post-payment WhatsApp contact for an order from a "contact after payment" page: a link only when the order's
// payment is verified (Paid); null otherwise. The message names the order so the team can find it at once.
export function paidContactUrl({ wa, brand, order }) {
  if (!wa || order?.payment_status !== 'paid') return null;
  const msg = `Hello ${brand}. My payment for order ${order.reference} has been confirmed. I would like to speak with a representative.`;
  return `https://wa.me/${wa}?text=${encodeURIComponent(msg)}`;
}

// The WhatsApp message the customer sends after paying: everything the team needs to find the order.
export function confirmationText({ brand, order, items }) {
  const product = items.filter((i) => !i.is_upsell).concat(items.filter((i) => i.is_upsell))
    .map((i) => `${i.is_upsell ? 'Add-on: ' : ''}${i.product_name}${Number(i.quantity) > 1 ? ` × ${i.quantity}` : ''}`).join(', ');
  return [
    `Hello ${brand}. I have completed my payment and would like you to confirm my order.`,
    '',
    `Order number: ${order.reference}`,
    `Name: ${order.customer_name}`,
    `Product: ${product}`,
    `Amount: ${formatMoney(order.total_minor, order.currency)}`,
    'Payment status: bank transfer sent, awaiting your confirmation',
    '',
    'Please confirm receipt of my payment. Thank you.',
  ].join('\n');
}

// The customer pressed "I HAVE PAID — CONFIRM MY ORDER". Recorded on the order itself (never a new order):
// Awaiting payment or Payment failed → Payment confirmation requested, with the time of the first request; pressing
// again only counts it. A verified (paid) or refunded order is never changed. Returns the order's payment status.
export async function requestConfirmation(pool, orderId) {
  const client = await pool.connect();
  let r;
  try {
    await client.query('BEGIN');
    const { rows: [o] } = await client.query(
      'SELECT id, business_id, reference, payment_method, payment_status FROM orders WHERE id = $1 FOR UPDATE', [orderId]);
    if (!o || o.payment_method !== 'bank_transfer') throw new TransferError(409, 'This order is not paid by bank transfer.');
    if (['paid', 'refunded'].includes(o.payment_status)) { await client.query('ROLLBACK'); return { status: o.payment_status, changed: false }; }
    const changed = o.payment_status !== 'pending';
    await client.query(
      `UPDATE orders SET payment_status = 'pending', updated_at = now(), payment_confirmation_last_at = now(),
              payment_confirmation_requests = payment_confirmation_requests + 1,
              payment_confirmation_requested_at = CASE WHEN $2 THEN now() ELSE coalesce(payment_confirmation_requested_at, now()) END
        WHERE id = $1`, [o.id, changed]);
    if (changed) {
      await client.query("INSERT INTO order_status_history (order_id, from_status, to_status, note, changed_by, kind) VALUES ($1, $2, 'pending', $3, NULL, 'payment')",
        [o.id, o.payment_status, 'The customer pressed "I HAVE PAID — CONFIRM MY ORDER" (payment confirmation requested). Not yet verified: check the account before marking it paid.']);
      await client.query("INSERT INTO audit_log (business_id, user_id, action, entity_type, entity_id, details) VALUES ($1, NULL, 'payment.transfer_confirmation_requested', 'order', $2, $3)",
        [o.business_id, o.reference, JSON.stringify({ from: o.payment_status })]);
    }
    await client.query('COMMIT');
    r = { status: 'pending', changed };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally { client.release(); }
  return r;
}

// How many bank transfer orders of this business are waiting for someone to check the account.
export async function requestedCount(pool, businessId) {
  const { rows: [r] } = await pool.query(
    "SELECT count(*)::int AS n FROM orders WHERE business_id = $1 AND payment_method = 'bank_transfer' AND payment_status = 'pending'", [businessId]);
  return r.n;
}

// An owner's or manager's decision after checking the receiving account. verify: the money arrived → Paid
// ("Payment verified"). fail: not received → "Payment failed" (the customer can press the button again later).
// Returns { paid: true } when the order became Paid now (the caller then runs the usual after-payment step).
export async function reviewTransfer(pool, req, { orderId, decision, note }) {
  if (!['verify', 'fail'].includes(decision)) throw new TransferError(400, 'Unknown decision.');
  const businessId = req.business.id;
  const reviewNote = text(note, 500) || null;
  const to = decision === 'verify' ? 'paid' : 'failed';
  const client = await pool.connect();
  let result;
  try {
    await client.query('BEGIN');
    const { rows: [o] } = await client.query('SELECT id, reference, payment_method, payment_status FROM orders WHERE id = $1 AND business_id = $2 FOR UPDATE', [orderId, businessId]);
    if (!o) throw new TransferError(404, 'Order not found.');
    if (o.payment_method !== 'bank_transfer') throw new TransferError(409, 'This order is not paid by bank transfer.');
    if (['paid', 'refunded'].includes(o.payment_status)) throw new TransferError(409, `The order is already ${o.payment_status === 'paid' ? 'Payment verified' : 'Refunded'}.`);
    if (o.payment_status === to) throw new TransferError(409, 'The order is already marked Payment failed.');
    await client.query('UPDATE orders SET payment_status = $3, updated_at = now() WHERE id = $1 AND business_id = $2', [o.id, businessId, to]);
    await client.query("INSERT INTO order_status_history (order_id, from_status, to_status, note, changed_by, kind) VALUES ($1, $2, $3, $4, $5, 'payment')",
      [o.id, o.payment_status, to, `${decision === 'verify' ? 'Bank transfer verified: the money arrived in the account' : 'Bank transfer not received (payment failed)'}${reviewNote ? `: ${reviewNote}` : ''}.`, req.session.userId]);
    await client.query('COMMIT');
    result = { paid: decision === 'verify', reference: o.reference, from: o.payment_status };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally { client.release(); }
  await audit(pool, req, {
    action: decision === 'verify' ? 'payment.transfer_verified' : 'payment.transfer_failed', businessId, entityType: 'order', entityId: result.reference,
    details: { from: result.from, to },
  });
  return result;
}
