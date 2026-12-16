// Bank transfer orders: the page's receiving details, the customer's "I have paid" form, and the review in the
// dashboard. A submission NEVER changes the order's payment status: the order stays unpaid ("AWAITING PAYMENT")
// until a person with the right role confirms in Skyfly that the money arrived in the account.
import { audit } from '../lib/audit.js';

export class TransferError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

export const RECEIPT_TYPES = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'application/pdf': 'pdf' };
export const RECEIPT_MAX_BYTES = 5 * 1024 * 1024;
export const MAX_SUBMISSIONS_PER_ORDER = 10;
export const METHOD_STATES = ['available', 'unconfirmed'];

const text = (v, max) => String(v ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);

// A page's bank transfer settings (landing_pages.bank_transfer), checked before they are stored or shown.
//   { currency, products: [codes], accountName, details: [{ label, value }], methods: [{ name, status, note }],
//     offers: { code: { title, price, gift } }, whatsapp, note }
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
    note: text(raw.note, 500),
  };
}

// The amount as typed ("75", "£75.00", "1,075.5") in minor units; null when it is not a positive amount.
export function parseAmount(v) {
  const s = String(v ?? '').replace(/[£$€₦,\s]/g, '').replace(/^(GBP|USD|EUR|NGN)/i, '');
  if (!/^\d{1,9}(\.\d{1,2})?$/.test(s)) return null;
  const minor = Math.round(Number(s) * 100);
  return minor > 0 ? minor : null;
}

export function validateSubmission(body, file) {
  const fields = {};
  const payerName = text(body?.payer_name, 120);
  const orderNumber = text(body?.order_number, 40).toUpperCase();
  const amountMinor = parseAmount(body?.amount);
  const reference = text(body?.payment_reference, 120);
  if (payerName.length < 2) fields.payer_name = 'Enter the full name on the bank account you paid from.';
  if (!orderNumber) fields.order_number = 'Enter your order number.';
  if (amountMinor === null) fields.amount = 'Enter the amount you transferred, e.g. 75.00.';
  if (!reference) fields.payment_reference = 'Enter the payment reference you used for the transfer.';
  if (file) {
    if (!RECEIPT_TYPES[file.mimetype]) fields.receipt = 'The receipt must be a JPG, PNG, WebP image or a PDF.';
    else if (file.size > RECEIPT_MAX_BYTES) fields.receipt = 'The receipt must be 5 MB or smaller.';
    else if (!looksLike(file.buffer, file.mimetype)) fields.receipt = 'That file does not look like an image or PDF. Please choose another one.';
  }
  return { fields, ok: Object.keys(fields).length === 0, value: { payerName, orderNumber, amountMinor, reference } };
}

// The file's first bytes must match its type (a renamed file is refused).
function looksLike(buf, type) {
  if (!buf || buf.length < 4) return false;
  if (type === 'image/jpeg') return buf[0] === 0xff && buf[1] === 0xd8;
  if (type === 'image/png') return buf.subarray(0, 4).toString('hex') === '89504e47';
  if (type === 'image/webp') return buf.subarray(0, 4).toString() === 'RIFF' && buf.subarray(8, 12).toString() === 'WEBP';
  if (type === 'application/pdf') return buf.subarray(0, 4).toString() === '%PDF';
  return false;
}

// Saves a customer's "I have paid" form. The order's payment status is not touched here.
export async function submitPayment(pool, order, body, file) {
  if (order.payment_method !== 'bank_transfer') throw new TransferError(409, 'This order is not paid by bank transfer.');
  if (order.payment_status === 'paid') throw new TransferError(409, 'This order is already marked as paid. Thank you!');
  const v = validateSubmission(body, file);
  if (!v.ok) return { ok: false, fields: v.fields };
  const { rows: [n] } = await pool.query('SELECT count(*)::int AS n FROM payment_submissions WHERE order_id = $1', [order.id]);
  if (n.n >= MAX_SUBMISSIONS_PER_ORDER) throw new TransferError(429, 'We already have your payment details for this order. Please message us on WhatsApp if anything changed.');
  const { value } = v;
  const { rows: [s] } = await pool.query(
    `INSERT INTO payment_submissions (business_id, order_id, payer_name, order_number, amount_minor, currency, payment_reference,
                                      receipt, receipt_type, receipt_name, receipt_size)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING id, created_at`,
    [order.business_id, order.id, value.payerName, value.orderNumber, value.amountMinor, order.currency, value.reference,
      file ? file.buffer : null, file ? file.mimetype : null, file ? text(file.originalname, 120) || `receipt.${RECEIPT_TYPES[file.mimetype]}` : null, file ? file.size : null]);
  await pool.query("INSERT INTO audit_log (business_id, user_id, action, entity_type, entity_id, details) VALUES ($1, NULL, 'payment.transfer_submitted', 'order', $2, $3)",
    [order.business_id, order.reference, JSON.stringify({ submission: String(s.id), receipt: Boolean(file), amountMatches: value.amountMinor === Number(order.total_minor), orderNumberMatches: value.orderNumber === order.reference })]);
  return { ok: true, id: s.id };
}

export async function submissionsFor(pool, businessId, orderId) {
  const { rows } = await pool.query(
    `SELECT s.id, s.payer_name, s.order_number, s.amount_minor, s.currency, s.payment_reference, s.receipt_type, s.receipt_name, s.receipt_size,
            s.status, s.review_note, s.reviewed_at, s.created_at, u.name AS reviewed_by_name
       FROM payment_submissions s LEFT JOIN users u ON u.id = s.reviewed_by
      WHERE s.business_id = $1 AND s.order_id = $2 ORDER BY s.id DESC`, [businessId, orderId]);
  return rows;
}

export async function openSubmissionCount(pool, businessId) {
  const { rows: [r] } = await pool.query("SELECT count(DISTINCT order_id)::int AS n FROM payment_submissions WHERE business_id = $1 AND status = 'submitted'", [businessId]);
  return r.n;
}

export async function receiptFor(pool, businessId, orderId, submissionId) {
  const { rows: [r] } = await pool.query(
    'SELECT receipt, receipt_type, receipt_name FROM payment_submissions WHERE id = $1 AND order_id = $2 AND business_id = $3 AND receipt IS NOT NULL',
    [submissionId, orderId, businessId]);
  return r ?? null;
}

// A reviewer's decision. confirm: the money is in the account → the submission is confirmed and the order Paid
// (in one transaction, with the order's history). reject: the submission is rejected; the order stays unpaid.
// Returns { paid: true } when the order became Paid now (the caller then runs the usual after-payment step).
export async function reviewSubmission(pool, req, { orderId, submissionId, decision, note }) {
  if (!['confirm', 'reject'].includes(decision)) throw new TransferError(400, 'Unknown decision.');
  const businessId = req.business.id;
  const reviewNote = text(note, 500) || null;
  const client = await pool.connect();
  let result;
  try {
    await client.query('BEGIN');
    const { rows: [o] } = await client.query('SELECT id, reference, payment_method, payment_status FROM orders WHERE id = $1 AND business_id = $2 FOR UPDATE', [orderId, businessId]);
    if (!o) throw new TransferError(404, 'Order not found.');
    const { rows: [s] } = await client.query('SELECT id, status, amount_minor, currency FROM payment_submissions WHERE id = $1 AND order_id = $2 AND business_id = $3 FOR UPDATE', [submissionId, o.id, businessId]);
    if (!s) throw new TransferError(404, 'Payment submission not found.');
    if (s.status !== 'submitted') throw new TransferError(409, `This submission was already ${s.status}.`);
    if (decision === 'confirm' && o.payment_status === 'paid') throw new TransferError(409, 'The order is already Paid.');
    await client.query('UPDATE payment_submissions SET status = $2, review_note = $3, reviewed_by = $4, reviewed_at = now() WHERE id = $1',
      [s.id, decision === 'confirm' ? 'confirmed' : 'rejected', reviewNote, req.session.userId]);
    if (decision === 'confirm') {
      await client.query("UPDATE orders SET payment_status = 'paid', updated_at = now() WHERE id = $1 AND business_id = $2", [o.id, businessId]);
      await client.query("INSERT INTO order_status_history (order_id, from_status, to_status, note, changed_by, kind) VALUES ($1, $2, 'paid', $3, $4, 'payment')",
        [o.id, o.payment_status, `Bank transfer confirmed in the account (payment submission #${s.id})${reviewNote ? `: ${reviewNote}` : ''}.`, req.session.userId]);
    } else {
      await client.query('INSERT INTO order_status_history (order_id, from_status, to_status, note, changed_by, kind) VALUES ($1, $2, $2, $3, $4, \'payment\')',
        [o.id, o.payment_status, `Bank transfer submission #${s.id} rejected: funds not verified${reviewNote ? ` (${reviewNote})` : ''}. The order stays unpaid.`, req.session.userId]);
    }
    await client.query('COMMIT');
    result = { paid: decision === 'confirm', reference: o.reference, from: o.payment_status };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally { client.release(); }
  await audit(pool, req, {
    action: decision === 'confirm' ? 'payment.transfer_confirmed' : 'payment.transfer_rejected', businessId, entityType: 'order', entityId: result.reference,
    details: { submission: String(submissionId), from: result.from, to: decision === 'confirm' ? 'paid' : result.from },
  });
  return result;
}
