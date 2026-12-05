// Customer segmentation and retention reporting, computed from the business's own orders, checkouts and
// email history (no AI, no external data). Customers are grouped by phone number, as on the Customers page.
// Test orders and cancelled/returned orders never count.

const LIVE = `NOT o.is_test AND o.status NOT IN ('cancelled', 'returned')`;

export const SEGMENTS = {
  vip: { label: 'VIP', help: '3 or more delivered orders' },
  repeat: { label: 'Repeat', help: '2 or more orders, the latest in the last 90 days' },
  new: { label: 'New', help: 'First order in the last 30 days' },
  awaiting: { label: 'Awaiting delivery', help: 'Has orders, none delivered yet (pending, processing or dispatched)' },
  one_time: { label: 'One-time', help: 'One delivered order, 30–60 days ago' },
  at_risk: { label: 'At risk', help: 'Last order 60–120 days ago' },
  lapsed: { label: 'Lapsed', help: 'Last order more than 120 days ago' },
};

// SQL: one row per customer (phone) with their segment.
const CUSTOMERS = `
  WITH c AS (
    SELECT o.phone, count(*)::int AS orders, count(*) FILTER (WHERE o.status = 'delivered')::int AS delivered,
           min(o.created_at) AS first_order, max(o.created_at) AS last_order
      FROM orders o WHERE o.business_id = $1 AND ${LIVE} AND o.phone IS NOT NULL GROUP BY o.phone
  )
  SELECT c.*, CASE
           WHEN c.delivered >= 3 THEN 'vip'
           WHEN c.orders >= 2 AND c.last_order > now() - interval '90 days' THEN 'repeat'
           WHEN c.first_order > now() - interval '30 days' THEN 'new'
           WHEN c.delivered = 0 AND c.last_order > now() - interval '60 days' THEN 'awaiting'
           WHEN c.last_order > now() - interval '60 days' THEN 'one_time'
           WHEN c.last_order > now() - interval '120 days' THEN 'at_risk'
           ELSE 'lapsed' END AS segment
    FROM c`;

export async function segmentCounts(pool, businessId) {
  const { rows } = await pool.query(`SELECT segment, count(*)::int AS n FROM (${CUSTOMERS}) s GROUP BY segment`, [businessId]);
  const counts = Object.fromEntries(Object.keys(SEGMENTS).map((k) => [k, 0]));
  for (const r of rows) counts[r.segment] = r.n;
  return counts;
}

// Phones in a segment (used to filter the Customers list; never leaves the business).
export const segmentFilterSql = (param) => `o.phone IN (SELECT phone FROM (${CUSTOMERS}) s WHERE s.segment = $${param})`;

export async function retentionReport(pool, businessId, { months = 6 } = {}) {
  const [{ rows: monthly }, { rows: [rates] }, { rows: checkouts }, { rows: assisted }, { rows: [abandonedOnly] }] = await Promise.all([
    // Revenue per month split by new vs returning customers (returning = had an earlier live order), per currency.
    pool.query(
      `SELECT to_char(date_trunc('month', o.created_at AT TIME ZONE b.timezone), 'YYYY-MM') AS month, o.currency,
              count(*) FILTER (WHERE NOT r.returning)::int AS new_orders, count(*) FILTER (WHERE r.returning)::int AS returning_orders,
              coalesce(sum(o.total_minor) FILTER (WHERE NOT r.returning), 0)::bigint AS new_revenue,
              coalesce(sum(o.total_minor) FILTER (WHERE r.returning), 0)::bigint AS returning_revenue,
              count(*) FILTER (WHERE o.status = 'delivered')::int AS delivered
         FROM orders o JOIN businesses b ON b.id = o.business_id
         CROSS JOIN LATERAL (SELECT EXISTS (SELECT 1 FROM orders e WHERE e.business_id = o.business_id AND e.phone = o.phone
                               AND e.created_at < o.created_at AND NOT e.is_test AND e.status NOT IN ('cancelled', 'returned')) AS returning) r
        WHERE o.business_id = $1 AND ${LIVE} AND o.created_at > date_trunc('month', now()) - make_interval(months => $2 - 1)
        GROUP BY 1, 2 ORDER BY 1 DESC, 2`, [businessId, months]),
    pool.query(
      `SELECT count(*)::int AS customers, count(*) FILTER (WHERE orders > 1)::int AS repeat_customers,
              count(*) FILTER (WHERE delivered > 0)::int AS delivered_customers
         FROM (SELECT o.phone, count(*) AS orders, count(*) FILTER (WHERE o.status = 'delivered') AS delivered
                 FROM orders o WHERE o.business_id = $1 AND ${LIVE} AND o.phone IS NOT NULL GROUP BY o.phone) c`, [businessId]),
    // Checkout recovery (last 90 days).
    pool.query(
      `SELECT c.currency, count(*) FILTER (WHERE c.abandoned_at IS NOT NULL)::int AS abandoned,
              count(*) FILTER (WHERE c.status = 'recovered')::int AS recovered,
              coalesce(sum(c.total_minor) FILTER (WHERE c.status = 'recovered'), 0)::bigint AS recovered_value
         FROM checkout_sessions c WHERE c.business_id = $1 AND NOT c.is_test AND c.started_at > now() - interval '90 days'
        GROUP BY c.currency`, [businessId]),
    // Orders placed within 7 days after the customer was sent a lifecycle email (last 90 days). Shown as
    // "email-assisted": the email came first, which does not prove it caused the order.
    pool.query(
      `SELECT o.currency, count(*)::int AS orders, coalesce(sum(o.total_minor), 0)::bigint AS revenue
         FROM orders o
        WHERE o.business_id = $1 AND ${LIVE} AND o.created_at > now() - interval '90 days' AND o.email IS NOT NULL
          AND EXISTS (SELECT 1 FROM email_messages m WHERE m.business_id = o.business_id AND m.kind = 'automation' AND m.status = 'sent'
                        AND m.to_email = lower(o.email) AND m.sent_at < o.created_at AND m.sent_at > o.created_at - interval '7 days'
                        AND (m.order_id IS NULL OR m.order_id <> o.id))
        GROUP BY o.currency`, [businessId]),
    pool.query(
      `SELECT count(DISTINCT lower(c.email))::int AS n FROM checkout_sessions c
        WHERE c.business_id = $1 AND NOT c.is_test AND c.status = 'abandoned' AND c.email IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM orders o WHERE o.business_id = c.business_id AND lower(o.email) = lower(c.email) AND NOT o.is_test)`, [businessId]),
  ]);
  const repeatRate = rates.customers ? Math.round((rates.repeat_customers / rates.customers) * 1000) / 10 : null;
  return { monthly, ...rates, repeatRate, checkouts, assisted, abandonedOnly: abandonedOnly.n };
}
