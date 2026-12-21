// Training: course sales and enrolments of a business that sells training (a business with a digital landing
// page, e.g. ScaleForge Business Hub). Every query is scoped to the signed-in member's own business
// (req.business.id, checked by the workspace on the server); nothing here takes a business ID from the request.
import { Router } from 'express';
import { asyncHandler } from '../lib/http.js';
import { listEnrolments } from '../services/enrolments.js';
import { toCsv } from '../lib/csv.js';
import { audit } from '../lib/audit.js';
import { listLeads, leadCounts, setLeadStatus, LEAD_STATUSES } from '../services/leads.js';

const LEAD_LABELS = { checkout_opened: 'Lead: sent to Selar, payment not confirmed', paid_confirmed: 'Paid: confirmed on Selar', not_paid: 'Checked on Selar: not paid' };
const leadFilters = (q) => ({
  product: /^[a-z0-9][a-z0-9-]{0,49}$/.test(String(q.lead_product ?? '')) ? String(q.lead_product) : '',
  status: LEAD_STATUSES.includes(q.lead_status) ? q.lead_status : '',
});

const LAGOS = "'Africa/Lagos'";
// Revenue is money actually received: Paid orders only (never a checkout, a pending payment or a test order).
const BUCKETS = {
  daily: { trunc: 'day', count: 14, step: '1 day', label: 'Last 14 days' },
  weekly: { trunc: 'week', count: 8, step: '1 week', label: 'Last 8 weeks' },
  monthly: { trunc: 'month', count: 6, step: '1 month', label: 'Last 6 months' },
};

export async function trainingSales(pool, businessId) {
  const { rows: [totals] } = await pool.query(
    `SELECT count(*)::int AS orders,
            count(*) FILTER (WHERE payment_status = 'paid')::int AS paid,
            count(*) FILTER (WHERE payment_status IN ('unpaid', 'pending', 'failed') AND status NOT IN ('cancelled', 'returned'))::int AS pending,
            count(*) FILTER (WHERE status IN ('cancelled', 'returned'))::int AS cancelled,
            coalesce(sum(total_minor) FILTER (WHERE payment_status = 'paid'), 0)::bigint AS revenue,
            max(currency) AS currency
       FROM orders WHERE business_id = $1 AND NOT is_test`, [businessId]);
  const { rows: byProduct } = await pool.query(
    `SELECT p.code, p.name, p.price_minor, coalesce(p.currency, b.currency) AS currency, p.active,
            count(DISTINCT x.order_id)::int AS orders,
            count(DISTINCT x.order_id) FILTER (WHERE x.payment_status = 'paid')::int AS paid,
            count(DISTINCT x.order_id) FILTER (WHERE x.payment_status IN ('unpaid', 'pending', 'failed') AND x.status NOT IN ('cancelled', 'returned'))::int AS pending,
            count(DISTINCT x.order_id) FILTER (WHERE x.status IN ('cancelled', 'returned'))::int AS cancelled,
            coalesce(sum(x.line_total_minor) FILTER (WHERE x.payment_status = 'paid'), 0)::bigint AS revenue,
            (SELECT count(*)::int FROM enrolments e WHERE e.business_id = p.business_id AND e.product_code = p.code AND e.status = 'active') AS enrolled,
            (SELECT string_agg(lp.name, ', ' ORDER BY lp.name) FROM landing_page_products lpp JOIN landing_pages lp ON lp.id = lpp.landing_page_id
              WHERE lpp.product_id = p.id AND lp.business_id = p.business_id AND lp.status <> 'archived') AS pages
       FROM products p JOIN businesses b ON b.id = p.business_id
       LEFT JOIN (SELECT i.product_code, i.line_total_minor, o.id AS order_id, o.payment_status, o.status
                    FROM order_items i JOIN orders o ON o.id = i.order_id WHERE o.business_id = $1 AND NOT o.is_test) x ON x.product_code = p.code
      WHERE p.business_id = $1
      GROUP BY p.id, b.currency ORDER BY p.sort_order, p.id`, [businessId]);
  const series = {};
  for (const [key, b] of Object.entries(BUCKETS)) {
    const { rows } = await pool.query(
      `WITH periods AS (
         SELECT generate_series(date_trunc('${b.trunc}', now() AT TIME ZONE ${LAGOS}) - ($2 - 1) * interval '${b.step}',
                                date_trunc('${b.trunc}', now() AT TIME ZONE ${LAGOS}), interval '${b.step}') AS start)
       SELECT to_char(p.start, 'YYYY-MM-DD') AS start, count(o.id)::int AS paid, coalesce(sum(o.total_minor), 0)::bigint AS revenue
         FROM periods p LEFT JOIN orders o ON o.business_id = $1 AND NOT o.is_test AND o.payment_status = 'paid'
          AND date_trunc('${b.trunc}', o.created_at AT TIME ZONE ${LAGOS}) = p.start
        GROUP BY p.start ORDER BY p.start`, [businessId, b.count]);
    series[key] = { label: b.label, rows: rows.map((r) => ({ ...r, revenue: Number(r.revenue) })) };
  }
  return { totals: { ...totals, revenue: Number(totals.revenue) }, byProduct: byProduct.map((r) => ({ ...r, revenue: Number(r.revenue) })), series };
}

export function trainingRoutes({ pool }) {
  const router = Router({ mergeParams: true });
  router.get('/', asyncHandler(async (req, res) => {
    const product = /^[a-z0-9][a-z0-9-]{0,49}$/.test(String(req.query.product ?? '')) ? String(req.query.product) : '';
    const status = ['active', 'revoked'].includes(req.query.status) ? req.query.status : '';
    const period = BUCKETS[req.query.period] ? req.query.period : 'daily';
    // Payments from the removed payment-link mode that matched no Skyfly order (kept for the owner to review; none new).
    const unmatchedQ = pool.query(
      `SELECT l.reference, l.outcome, l.customer_name, l.email, l.phone, l.amount_minor, l.currency, l.mode, l.paid_at, l.product_code, p.name AS product_name
         FROM paystack_link_payments l LEFT JOIN products p ON p.business_id = l.business_id AND p.code = l.product_code
        WHERE l.business_id = $1 AND l.outcome IN ('unmatched', 'ambiguous') ORDER BY l.created_at DESC LIMIT 50`, [req.business.id]);
    // A second payment for an order that was already paid (services/payments.js markPaid): to refund in Paystack.
    const duplicateQ = pool.query(
      `SELECT a.created_at, a.details, o.reference AS order_reference, o.customer_name, o.email
         FROM audit_log a JOIN orders o ON o.id::text = a.entity_id AND o.business_id = a.business_id
        WHERE a.business_id = $1 AND a.action = 'payment.duplicate' AND a.entity_type = 'order' ORDER BY a.created_at DESC LIMIT 50`, [req.business.id]);
    const lf = leadFilters(req.query);
    const [sales, enrolments, { rows: unmatched }, { rows: duplicates }, leads, leadTotals] = await Promise.all([trainingSales(pool, req.business.id), listEnrolments(pool, req.business.id, { product, status }), unmatchedQ, duplicateQ,
      listLeads(pool, req.business.id, { ...lf, limit: 200 }), leadCounts(pool, req.business.id)]);
    res.render('training', { active: 'training', sales, enrolments, unmatched, duplicates, leads, leadTotals, leadFilters: lf, LEAD_LABELS, flash: req.query.lead_saved ? 'Lead status saved.' : null, filters: { product, status, period }, BUCKETS });
  }));
  // Students (enrolments) as a spreadsheet, this business only, with the same training and access filters.
  router.get('/students.csv', asyncHandler(async (req, res) => {
    const product = /^[a-z0-9][a-z0-9-]{0,49}$/.test(String(req.query.product ?? '')) ? String(req.query.product) : '';
    const status = ['active', 'revoked'].includes(req.query.status) ? req.query.status : '';
    const { rows } = await pool.query(
      `SELECT e.product_name, e.customer_name, e.email, e.phone, e.status, e.granted_at, e.revoked_at, e.revoked_reason,
              o.reference, o.total_minor, o.currency, o.payment_status, o.is_test, o.access_emailed_at
         FROM enrolments e JOIN orders o ON o.id = e.order_id AND o.business_id = e.business_id
        WHERE e.business_id = $1 AND ($2 = '' OR e.product_code = $2) AND ($3 = '' OR e.status = $3)
        ORDER BY e.granted_at DESC`, [req.business.id, product, status]);
    await audit(pool, req, { action: 'enrolments.exported', businessId: req.business.id, details: { rows: rows.length, product, status } });
    const csv = toCsv(['Training', 'Student', 'Email', 'WhatsApp phone', 'Access', 'Enrolled (UTC)', 'Access revoked (UTC)', 'Revoked because',
      'Order reference', 'Amount paid', 'Currency', 'Payment', 'Test order', 'Access email sent (UTC)'],
    rows.map((e) => [e.product_name, e.customer_name, e.email, e.phone, e.status === 'active' ? 'Enrolled' : 'Access revoked', e.granted_at?.toISOString() ?? '',
      e.revoked_at?.toISOString() ?? '', e.revoked_reason ?? '', e.reference, Number(e.total_minor) / 100, e.currency, e.payment_status, e.is_test ? 'yes' : 'no', e.access_emailed_at?.toISOString() ?? '']));
    res.set('Content-Type', 'text/csv; charset=utf-8');
    res.set('Content-Disposition', `attachment; filename="students-${new Date().toISOString().slice(0, 10)}.csv"`);
    res.send(`\ufeff${csv}`);
  }));
  // A team member's check on Selar. Only the lead's label changes: no order, no enrolment, no purchase event.
  router.post('/leads/:leadId/status', asyncHandler(async (req, res) => {
    if (!/^\d{1,18}$/.test(req.params.leadId)) return res.status(404).render('error', { message: 'Lead not found.' });
    const status = String(req.body.status ?? '');
    if (!LEAD_STATUSES.includes(status)) return res.status(400).render('error', { message: 'Choose a valid status.' });
    const lead = await setLeadStatus(pool, req.business.id, req.params.leadId, { status, note: req.body.note, userId: req.session.userId });
    if (!lead) return res.status(404).render('error', { message: 'Lead not found.' });
    await audit(pool, req, { action: 'lead.status', businessId: req.business.id, entityType: 'lead', entityId: String(lead.id), details: { status, product: lead.product_code, note: Boolean(String(req.body.note ?? '').trim()) } });
    res.redirect(`${res.locals.base}/training?lead_saved=1#leads`);
  }));
  // Leads as a spreadsheet, this business only, with the same filters.
  router.get('/leads.csv', asyncHandler(async (req, res) => {
    const lf = leadFilters(req.query);
    const rows = await listLeads(pool, req.business.id, { ...lf, limit: 50000 });
    await audit(pool, req, { action: 'leads.exported', businessId: req.business.id, details: { rows: rows.length, ...lf } });
    const csv = toCsv(['Captured (UTC)', 'Name', 'WhatsApp phone', 'Email', 'Course', 'Price', 'Currency', 'Status', 'Sent to Selar checkout (UTC)', 'Status checked (UTC)', 'Checked by', 'Note',
      'Marketing consent', 'Test', 'UTM source', 'UTM medium', 'UTM campaign', 'UTM content', 'UTM term', 'From a Facebook ad', 'Referrer'],
    rows.map((l) => [l.created_at.toISOString(), l.customer_name, l.phone, l.email, l.product_name, Number(l.price_minor) / 100, l.currency, LEAD_LABELS[l.status],
      l.checkout_opened_at?.toISOString() ?? '', l.status_changed_at?.toISOString() ?? '', l.status_changed_by_email ?? '', l.status_note ?? '',
      l.marketing_consent ? 'yes' : 'no', l.is_test ? 'yes' : 'no', l.utm_source ?? '', l.utm_medium ?? '', l.utm_campaign ?? '', l.utm_content ?? '', l.utm_term ?? '', l.from_facebook_ad ? 'yes' : 'no', l.referrer ?? '']));
    res.set('Content-Type', 'text/csv; charset=utf-8');
    res.set('Content-Disposition', `attachment; filename="leads-${new Date().toISOString().slice(0, 10)}.csv"`);
    res.send(`\ufeff${csv}`);
  }));
  return router;
}
