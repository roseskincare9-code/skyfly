// Leads for products sold on an external checkout (Selar). The customer leaves their contact details on the
// page, Skyfly saves them here, and the browser is sent to the product's own Selar checkout. Selar takes the
// payment and gives the course access. A lead is never an order: Skyfly enrols nobody, sends no access and
// never counts a purchase for it. A lead is shown as paid only after a team member checks the payment on Selar.
import { loadLandingPage, isTestName } from './orders.js';
import { originsForPage } from '../lib/origins.js';
import { normalizePhone } from '../lib/phone.js';

export const SELAR_URL_RE = /^https:\/\/selar\.(com|co)\/[A-Za-z0-9_-]+(\/[A-Za-z0-9_-]+)?$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
export const LEAD_STATUSES = ['checkout_opened', 'paid_confirmed', 'not_paid'];
// A customer who submits again (back button, double tap) within this window updates their lead, not a new one.
const REPEAT_MINUTES = 30;

export class LeadError extends Error {
  constructor(status, code, message, fields = null) { super(message); this.status = status; this.code = code; this.fields = fields; }
}

const str = (v, max) => String(v ?? '').trim().slice(0, max);
const opt = (v, max) => str(v, max) || null;

export function validateLeadInput(body) {
  const c = body?.customer ?? {};
  const fields = {};
  const name = str(c.name, 200).replace(/\s+/g, ' ');
  if (name.length < 2 || name.length > 120) fields.name = 'Enter your full name.';
  const phone = normalizePhone(c.phone);
  if (!phone) fields.phone = 'Enter a valid WhatsApp number, e.g. 08012345678.';
  const email = str(c.email, 300).toLowerCase();
  if (!email || email.length > 200 || !EMAIL_RE.test(email)) fields.email = 'Enter a valid email address.';
  const product = str(body?.product, 60).toLowerCase();
  if (!/^[a-z0-9][a-z0-9-]{0,49}$/.test(product)) fields.product = 'Choose a course.';
  const landingPage = str(body?.landingPage, 120).toLowerCase();
  if (!landingPage) fields.landingPage = 'Unknown page.';
  if (Object.keys(fields).length) throw new LeadError(400, 'VALIDATION', 'Please check your details.', fields);
  const s = body?.source ?? {};
  let referrer = opt(s.referrer, 500);
  if (referrer && !/^https?:\/\//i.test(referrer)) referrer = null;
  return {
    landingPage, product, name, phone, email, marketingConsent: c.marketingConsent === true,
    source: {
      utm_source: opt(s.utm_source, 100), utm_medium: opt(s.utm_medium, 100), utm_campaign: opt(s.utm_campaign, 150),
      utm_content: opt(s.utm_content, 150), utm_term: opt(s.utm_term, 150), fbclid: opt(s.fbclid, 500), referrer,
    },
  };
}

// Saves (or refreshes) the lead and returns the checkout to send the customer to. The checkout address always
// comes from Skyfly's own product record, never from the browser.
export async function saveLead(pool, input, { origin, config }) {
  const page = await loadLandingPage(pool, input.landingPage);
  if (!page || page.status !== 'active') throw new LeadError(400, 'UNKNOWN_LANDING_PAGE', 'This page is not taking enrolments right now.');
  if (!originsForPage(page, config).has(origin)) throw new LeadError(403, 'ORIGIN_NOT_ALLOWED', 'This website is not allowed to send details for that page.');
  // The product must be on this page, belong to this page's business, be on sale and have a Selar checkout.
  const { rows: [product] } = await pool.query(
    `SELECT p.id, p.code, p.name, p.price_minor, coalesce(p.currency, $3) AS currency, p.external_checkout_url
       FROM products p JOIN landing_page_products lpp ON lpp.product_id = p.id
      WHERE lpp.landing_page_id = $1 AND p.business_id = $2 AND p.code = $4 AND p.active`,
    [page.id, page.business_id, page.currency, input.product]);
  if (!product) throw new LeadError(400, 'UNKNOWN_PRODUCT', 'Choose a course from this page.', { product: 'Choose a course.' });
  if (!product.external_checkout_url || !SELAR_URL_RE.test(product.external_checkout_url)) {
    throw new LeadError(409, 'NO_EXTERNAL_CHECKOUT', 'Enrolment for this course is not open yet. Please check back shortly.');
  }
  const isTest = Boolean(page.test_mode) || isTestName(input.name);
  const s = input.source;
  // A repeat submission for the same course soon after: refresh that lead (still not paid).
  const { rows: [repeat] } = await pool.query(
    `UPDATE page_leads SET customer_name = $4, phone = $5, checkout_url = $6, checkout_opened_at = now(), updated_at = now(),
            marketing_consent = marketing_consent OR $7, consent_at = CASE WHEN $7 AND NOT marketing_consent THEN now() ELSE consent_at END
      WHERE id = (SELECT id FROM page_leads WHERE business_id = $1 AND email = $2 AND product_code = $3 AND status = 'checkout_opened'
                    AND created_at > now() - interval '${REPEAT_MINUTES} minutes' ORDER BY id DESC LIMIT 1)
      RETURNING id`,
    [page.business_id, input.email, product.code, input.name, input.phone, product.external_checkout_url, input.marketingConsent]);
  if (repeat) return { id: repeat.id, checkoutUrl: product.external_checkout_url, product, isTest, repeated: true };
  const { rows: [lead] } = await pool.query(
    `INSERT INTO page_leads (business_id, landing_page_id, product_id, product_code, product_name, price_minor, currency, customer_name, phone, email,
                             marketing_consent, consent_at, checkout_url, utm_source, utm_medium, utm_campaign, utm_content, utm_term, fbclid, referrer, is_test)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, CASE WHEN $11 THEN now() END, $12, $13, $14, $15, $16, $17, $18, $19, $20) RETURNING id`,
    [page.business_id, page.id, product.id, product.code, product.name, product.price_minor, product.currency, input.name, input.phone, input.email,
      input.marketingConsent, product.external_checkout_url, s.utm_source, s.utm_medium, s.utm_campaign, s.utm_content, s.utm_term, s.fbclid, s.referrer, isTest]);
  return { id: lead.id, checkoutUrl: product.external_checkout_url, product, isTest, repeated: false };
}

// The business's leads (newest first), with optional course and status filters. Always scoped to one business.
export async function listLeads(pool, businessId, { product = '', status = '', limit = 500 } = {}) {
  const { rows } = await pool.query(
    `SELECT l.id, l.product_code, l.product_name, l.price_minor, l.currency, l.customer_name, l.phone, l.email, l.marketing_consent,
            l.status, l.checkout_opened_at, l.status_changed_at, l.status_note, l.is_test, l.created_at,
            l.utm_source, l.utm_medium, l.utm_campaign, l.utm_content, l.utm_term, l.fbclid IS NOT NULL AS from_facebook_ad, l.referrer,
            u.email AS status_changed_by_email, lp.name AS page_name
       FROM page_leads l LEFT JOIN users u ON u.id = l.status_changed_by
       LEFT JOIN landing_pages lp ON lp.id = l.landing_page_id AND lp.business_id = l.business_id
      WHERE l.business_id = $1 AND ($2 = '' OR l.product_code = $2) AND ($3 = '' OR l.status = $3)
      ORDER BY l.created_at DESC, l.id DESC LIMIT $4`, [businessId, product, status, limit]);
  return rows;
}

export async function leadCounts(pool, businessId) {
  const { rows: [c] } = await pool.query(
    `SELECT count(*) FILTER (WHERE NOT is_test)::int AS total,
            count(*) FILTER (WHERE status = 'checkout_opened' AND NOT is_test)::int AS open,
            count(*) FILTER (WHERE status = 'paid_confirmed' AND NOT is_test)::int AS paid,
            count(*) FILTER (WHERE status = 'not_paid' AND NOT is_test)::int AS not_paid
       FROM page_leads WHERE business_id = $1`, [businessId]);
  return c;
}

// A team member's check on Selar: paid, not paid, or back to "not confirmed". This only changes the lead's
// label: it creates no order, no enrolment and no purchase event.
export async function setLeadStatus(pool, businessId, leadId, { status, note, userId }) {
  if (!LEAD_STATUSES.includes(status)) throw new LeadError(400, 'VALIDATION', 'Choose a valid status.');
  const cleanNote = str(note, 200) || null;
  const { rows: [lead] } = await pool.query(
    `UPDATE page_leads SET status = $3, status_note = $4, status_changed_at = now(), status_changed_by = $5, updated_at = now()
      WHERE id = $1 AND business_id = $2 RETURNING id, product_code, status`,
    [leadId, businessId, status, cleanNote, userId ?? null]);
  return lead ?? null;
}
