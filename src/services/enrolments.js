// Training enrolments: access to a course a customer bought.
//
// An enrolment is created ONLY when its order is Paid: by the payment gateway's verified confirmation
// (payments.markPaid) or by the business owner marking a Payment-on-Delivery / bank-transfer order Paid on the
// order page. Only orders from a digital page (landing_pages.digital) are enrolled, one enrolment per training
// bought. Creating is idempotent (a repeated confirmation adds nothing). When the order stops being Paid
// (refunded, or the owner changes it back), its enrolments are revoked, never deleted.
import { randomBytes } from 'node:crypto';

export async function grantEnrolments(pool, orderId) {
  const { rows: [o] } = await pool.query(
    `SELECT o.id, o.business_id, o.payment_status, o.customer_name, o.email, o.phone, lp.digital
       FROM orders o LEFT JOIN landing_pages lp ON lp.id = o.landing_page_id AND lp.business_id = o.business_id
      WHERE o.id = $1`, [orderId]);
  if (!o || o.payment_status !== 'paid' || !o.digital) return { granted: 0 };
  const { rows: items } = await pool.query('SELECT product_id, product_code, product_name FROM order_items WHERE order_id = $1 ORDER BY id', [orderId]);
  let granted = 0;
  for (const i of items) {
    const { rowCount } = await pool.query(
      `INSERT INTO enrolments (business_id, order_id, product_id, product_code, product_name, customer_name, email, phone, access_token)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       ON CONFLICT (order_id, product_code) DO UPDATE SET status = 'active', revoked_at = NULL, revoked_reason = NULL
         WHERE enrolments.status = 'revoked'`,
      [o.business_id, o.id, i.product_id, i.product_code, i.product_name, o.customer_name, o.email, o.phone, randomBytes(24).toString('base64url')]);
    granted += rowCount;
  }
  if (granted) {
    await pool.query("INSERT INTO audit_log (business_id, action, entity_type, entity_id, details) VALUES ($1, 'enrolment.granted', 'order', $2, $3)",
      [o.business_id, String(o.id), JSON.stringify({ trainings: items.map((i) => i.product_code) })]);
  }
  return { granted };
}

export async function revokeEnrolments(pool, orderId, reason) {
  const { rows } = await pool.query(
    `UPDATE enrolments SET status = 'revoked', revoked_at = now(), revoked_reason = $2
      WHERE order_id = $1 AND status = 'active' RETURNING business_id, product_code`, [orderId, String(reason).slice(0, 200)]);
  if (rows.length) {
    await pool.query("INSERT INTO audit_log (business_id, action, entity_type, entity_id, details) VALUES ($1, 'enrolment.revoked', 'order', $2, $3)",
      [rows[0].business_id, String(orderId), JSON.stringify({ trainings: rows.map((r) => r.product_code), reason })]);
  }
  return { revoked: rows.length };
}

// The business's enrolments (dashboard). Always scoped to one business.
export async function listEnrolments(pool, businessId, { product = '', status = '' } = {}) {
  const { rows } = await pool.query(
    `SELECT e.id, e.product_code, e.product_name, e.customer_name, e.email, e.phone, e.status, e.granted_at, e.revoked_at, e.revoked_reason,
            e.completed_at, o.id AS order_id, o.reference
       FROM enrolments e JOIN orders o ON o.id = e.order_id AND o.business_id = e.business_id
      WHERE e.business_id = $1 AND ($2 = '' OR e.product_code = $2) AND ($3 = '' OR e.status = $3)
      ORDER BY e.granted_at DESC LIMIT 500`, [businessId, product, status]);
  const { rows: totals } = await pool.query(
    `SELECT product_code, max(product_name) AS product_name, count(*) FILTER (WHERE status = 'active')::int AS active, count(*)::int AS total
       FROM enrolments WHERE business_id = $1 GROUP BY product_code ORDER BY max(product_name)`, [businessId]);
  return { rows, totals };
}

// The customer's access email, once per order, after the verified payment (every confirmation path goes through
// payments.markPaid). It carries each product's confirmation message and private access instructions, and the
// private link to the order page. Nothing is sent before payment, for a refunded order, or without an email.
export async function sendAccessEmail(pool, config, orderId) {
  const p = config.notifyEmail;
  if (!p?.apiKey || !p.fromEmail) return { sent: false, reason: 'email not set up' };
  // Claimed first, so two confirmations at once can never send it twice.
  const { rows: [o] } = await pool.query(
    `UPDATE orders o SET access_emailed_at = now() FROM landing_pages lp, businesses b
      WHERE o.id = $1 AND lp.id = o.landing_page_id AND lp.business_id = o.business_id AND lp.digital AND b.id = o.business_id
        AND o.payment_status = 'paid' AND o.email IS NOT NULL AND o.access_emailed_at IS NULL
      RETURNING o.id, o.reference, o.access_token, o.customer_name, o.email, o.business_id, o.total_minor, o.currency, b.name AS business_name`, [orderId]);
  if (!o) return { sent: false, reason: 'not due' };
  const { rows: items } = await pool.query(
    `SELECT i.product_name, i.line_total_minor, p.confirmation_message, p.access_instructions, p.access_url
       FROM order_items i JOIN products p ON p.id = i.product_id AND p.business_id = $2
       JOIN enrolments e ON e.order_id = i.order_id AND e.product_code = i.product_code AND e.status = 'active'
      WHERE i.order_id = $1 ORDER BY i.id`, [o.id, o.business_id]);
  if (!items.length) { await pool.query('UPDATE orders SET access_emailed_at = NULL WHERE id = $1', [o.id]); return { sent: false, reason: 'no active enrolment' }; }
  const { sendEmail } = await import('./emailProviders.js');
  const { linkifyText } = await import('../lib/linkify.js');
  const { formatMoney } = await import('../lib/money.js');
  const paid = formatMoney(o.total_minor, o.currency);
  const esc = (v) => String(v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const first = String(o.customer_name).split(' ')[0];
  const page = config.publicBaseUrl ? `${config.publicBaseUrl}/o/${o.reference}?t=${o.access_token}` : null;
  const text = [`Hi ${first},`, '', `Your payment of ${paid} is confirmed and you are enrolled (order ${o.reference}).`, '',
    ...items.flatMap((i) => [i.product_name, ...(i.confirmation_message ? [i.confirmation_message] : []),
      ...(i.access_url ? [`Join your training on Telegram (private, please do not share): ${i.access_url}`] : []),
      ...(i.access_instructions ? ['Your access (private, please do not share):', i.access_instructions] : i.access_url ? [] : ['We will send your access details shortly.']), '']),
    ...(page ? [`Your order page: ${page}`, ''] : []), o.business_name].join('\n');
  const html = `<p>Hi ${esc(first)},</p><p>Your payment of <strong>${esc(paid)}</strong> is confirmed and you are enrolled (order <strong>${esc(o.reference)}</strong>).</p>`
    + items.map((i) => `<h3 style="margin:16px 0 4px">${esc(i.product_name)}</h3>${i.confirmation_message ? `<p>${linkifyText(i.confirmation_message)}</p>` : ''}`
      + (i.access_url ? `<p style="margin:12px 0"><a href="${esc(i.access_url)}" style="display:inline-block;padding:14px 22px;border-radius:999px;background:#ff5b2e;color:#ffffff;font-weight:700;text-decoration:none">JOIN YOUR TRAINING</a></p><p style="margin:0 0 8px;font-size:13px;color:#555">Private Telegram link, please do not share: <a href="${esc(i.access_url)}">${esc(i.access_url)}</a></p>` : '')
      + (i.access_instructions ? `<p style="margin:4px 0"><strong>Your access</strong> (private, please do not share):</p><div style="padding:12px;border-radius:8px;background:#f2f4ff">${linkifyText(i.access_instructions)}</div>` : i.access_url ? '' : '<p>We will send your access details shortly.</p>')).join('')
    + (page ? `<p style="margin-top:16px"><a href="${esc(page)}">Open your order page</a></p>` : '') + `<p>${esc(o.business_name)}</p>`;
  try {
    await sendEmail({ provider: p.provider, apiKey: p.apiKey, baseOverride: config.emailApiBase || null }, {
      to: o.email, fromEmail: p.fromEmail, fromName: o.business_name, replyTo: null, headers: {},
      idempotencyKey: `access:${o.reference}`, subject: `You're enrolled: ${items.map((i) => i.product_name).join(', ')}`.slice(0, 200), text, html,
    });
  } catch (err) {
    // Not sent: released, so the next confirmation check (or a resend) tries again.
    await pool.query('UPDATE orders SET access_emailed_at = NULL WHERE id = $1', [o.id]);
    throw err;
  }
  await pool.query("INSERT INTO audit_log (business_id, action, entity_type, entity_id, details) VALUES ($1, 'enrolment.access_emailed', 'order', $2, $3)",
    [o.business_id, String(o.id), JSON.stringify({ products: items.map((i) => i.product_name), withAccess: items.some((i) => i.access_instructions || i.access_url) })]);
  return { sent: true };
}
