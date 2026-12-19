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
