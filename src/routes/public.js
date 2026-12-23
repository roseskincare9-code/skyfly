import express, { Router } from 'express';
import { linkifyText } from '../lib/linkify.js';
import rateLimit, { ipKeyGenerator } from 'express-rate-limit';
import { timingSafeEqual } from 'node:crypto';
import { asyncHandler } from '../lib/http.js';
import { createOrder, OrderError, validateOrderInput, isTestName } from '../services/orders.js';
import { startPayment, usableGateways } from '../services/payments.js';
import { startPaystackPayment, paystackAvailable } from '../services/paystackOrders.js';
import { recordPurchase } from '../services/pixels.js';
import { maskPhone, whatsappDigits } from '../lib/phone.js';
import { allKnownOrigins, originsForPage } from '../lib/origins.js';
import { hashApiKey } from '../lib/apiKeys.js';
import { subscriptionState } from '../services/tenancy.js';
import { browserConfig, markBrowserSeen } from '../services/pixels.js';
import { confirmVerification } from '../services/orderNotifications.js';
import { validateCheckoutInput, saveCheckout, resumeCheckout, linkOrder } from '../services/checkouts.js';
import { TRANSFER_PAYMENT_LABELS } from '../lib/statuses.js';
import { validateLeadInput, saveLead, LeadError } from '../services/leads.js';
import { parseConfig as parseTransferConfig, requestConfirmation, confirmationText, TransferError, paidContactUrl } from '../services/bankTransfer.js';

// Used when a business has no WhatsApp number in Settings.
export const DEFAULT_WHATSAPP = '+2349049206695';

// CORS for the public order API. Preflights are answered for any registered
// page's website; the POST itself is checked against the specific page.
function cors(pool, config) {
  return asyncHandler(async (req, res, next) => {
    const origin = req.headers.origin;
    res.vary('Origin');
    if (origin) {
      const known = await allKnownOrigins(pool, config);
      if (!known.has(origin)) {
        return res.status(403).json({ ok: false, error: 'ORIGIN_NOT_ALLOWED', message: 'This website is not allowed to submit orders.' });
      }
      res.set('Access-Control-Allow-Origin', origin);
      res.set('Access-Control-Allow-Methods', 'POST, OPTIONS');
      res.set('Access-Control-Allow-Headers', 'Content-Type');
      res.set('Access-Control-Max-Age', '600');
    }
    if (req.method === 'OPTIONS') return res.sendStatus(204);
    next();
  });
}

// Server-to-server callers authenticate with "Authorization: Bearer sky_...".
async function apiKeyAuth(pool, req) {
  const header = req.get('authorization') || '';
  const match = header.match(/^Bearer\s+(sky_[A-Za-z0-9_-]{20,})$/);
  if (!match) return null;
  const { rows } = await pool.query(
    'UPDATE api_keys SET last_used_at = now() WHERE key_hash = $1 AND revoked_at IS NULL RETURNING business_id',
    [hashApiKey(match[1])],
  );
  return rows[0] ? { businessId: rows[0].business_id } : false;
}

function baseUrl(req, config) {
  return config.publicBaseUrl || `${req.protocol}://${req.get('host')}`;
}

// The page a public request is for (body.landingPage, or body.page for "Tag loaded" reports), also
// from the text/plain body navigator.sendBeacon sends.
function bodySlug(req, field = 'landingPage') {
  let body = req.body;
  if (typeof body === 'string') { try { body = JSON.parse(body); } catch { return ''; } }
  return typeof body?.[field] === 'string' ? body[field] : '';
}

export function publicRoutes({ pool, config, onOrderSaved = () => {}, onPaid = null, load = null }) {
  const router = Router();
  // Each business's public requests take a fair share of the database (services/load.js).
  const fair = (lane, kind, slugOf) => (load ? load.guard(lane, kind, slugOf) : (req, res, next) => next());
  const cached = (cache, key, fn) => (load ? load.caches[cache].get(key, fn) : fn());

  // Checkout progress (abandoned checkouts): saved often while a customer fills in an order form, so
  // it has its own, higher rate limit and never uses up the customer's order attempts. Accepts JSON
  // and the text/plain body that navigator.sendBeacon sends when the page is closed.
  const checkouts = Router();
  checkouts.use(cors(pool, config));
  checkouts.use((req, res, next) => { res.set('Cross-Origin-Resource-Policy', 'cross-origin'); next(); });
  checkouts.use(rateLimit({
    windowMs: 10 * 60 * 1000, limit: config.orderRateLimit * 15, keyGenerator: (req) => ipKeyGenerator(req.ip),
    standardHeaders: 'draft-7', legacyHeaders: false, skip: (req) => req.method === 'OPTIONS',
    handler: (req, res) => res.status(429).json({ ok: false, error: 'RATE_LIMITED' }),
  }));
  checkouts.use(express.json({ limit: '20kb' }), express.text({ limit: '20kb', type: 'text/plain' }));
  checkouts.post('/', fair('read', 'checkout', (req) => bodySlug(req)), asyncHandler(async (req, res) => {
    if (!req.headers.origin) return res.status(401).json({ ok: false, error: 'UNAUTHORIZED' });
    let body = req.body;
    if (typeof body === 'string') { try { body = JSON.parse(body); } catch { return res.status(400).json({ ok: false, error: 'BAD_REQUEST' }); } }
    if (typeof body?.website === 'string' && body.website.trim() !== '') return res.status(400).json({ ok: false, error: 'VALIDATION' });
    try {
      const { rows: [dest] } = await pool.query('SELECT order_destination FROM landing_pages WHERE slug = $1', [String(body?.landingPage ?? '').toLowerCase()]);
      if (dest?.order_destination === 'whatsapp') return res.json({ ok: true, ended: true });
      res.json(await saveCheckout(pool, validateCheckoutInput(body), { origin: req.headers.origin }, config));
    } catch (err) {
      if (err instanceof OrderError) return res.status(err.status).json({ ok: false, error: err.code });
      throw err;
    }
  }));
  // Resume link (?skyfly_checkout=…): the page and the chosen products only, never personal details.
  checkouts.get('/:token', asyncHandler(async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const r = await resumeCheckout(pool, req.params.token);
    if (!r) return res.status(404).json({ ok: false, error: 'NOT_FOUND' });
    res.json({ ok: true, ...r });
  }));
  checkouts.use((err, req, res, next) => {
    const status = err.type === 'entity.parse.failed' || err.type === 'entity.too.large' ? 400 : 500;
    if (status === 500) console.error('Checkout API error:', err.message);
    res.status(status).json({ ok: false, error: status === 400 ? 'BAD_REQUEST' : 'SERVER_ERROR' });
  });
  router.use('/api/public/checkouts', checkouts);

  // "Browser tag loaded": a published page reports which tracking IDs' scripts loaded on it (text/plain
  // from navigator.sendBeacon). Only that page's business's IDs that track that page are updated; a
  // website not registered for the page is refused.
  const seen = Router();
  seen.use(cors(pool, config));
  seen.use(rateLimit({ windowMs: 10 * 60 * 1000, limit: config.orderRateLimit * 15, keyGenerator: (req) => ipKeyGenerator(req.ip), standardHeaders: 'draft-7', legacyHeaders: false, skip: (req) => req.method === 'OPTIONS', handler: (req, res) => res.status(429).json({ ok: false }) }));
  seen.use(express.text({ limit: '10kb', type: 'text/plain' }), express.json({ limit: '10kb' }));
  seen.post('/', fair('read', 'beacon', (req) => bodySlug(req, 'page')), asyncHandler(async (req, res) => {
    let body = req.body;
    if (typeof body === 'string') { try { body = JSON.parse(body); } catch { return res.status(400).json({ ok: false }); } }
    const slug = String(body?.page ?? '').toLowerCase();
    const page = await cached('page', `seen:${slug}`, async () => (await pool.query(
      `SELECT lp.id, lp.slug, lp.business_id, lp.url, lp.custom_domain, (lp.published_version_id IS NOT NULL) AS hosted, b.subdomain AS business_subdomain
         FROM landing_pages lp JOIN businesses b ON b.id = lp.business_id WHERE lp.slug = $1 AND lp.status = 'active'`, [slug])).rows[0] ?? null);
    if (!page || !originsForPage(page, config).has(req.headers.origin)) return res.status(403).json({ ok: false });
    // The same report from the same page within 10 minutes changes nothing (Skyfly records a
    // pixel at most every 10 minutes): answered without touching the database.
    if (!load?.alreadySeen(page.slug, body?.pixels)) await markBrowserSeen(pool, page, body?.pixels);
    res.json({ ok: true });
  }));
  router.use('/api/public/pixels-seen', seen);

  const api = Router();
  api.use(cors(pool, config));
  // Cross-origin responses must be readable by the landing page.
  api.use((req, res, next) => { res.set('Cross-Origin-Resource-Policy', 'cross-origin'); next(); });
  api.use(rateLimit({
    windowMs: 10 * 60 * 1000,
    // Always counted per IP (made-up keys can't buy extra attempts); servers using an
    // API key send many customers' orders from one IP, so they get a higher allowance.
    limit: (req) => (req.get('authorization') ? config.orderRateLimit * 15 : config.orderRateLimit),
    keyGenerator: (req) => ipKeyGenerator(req.ip),
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    skip: (req) => req.method === 'OPTIONS',
    handler: (req, res) => res.status(429).json({
      ok: false, error: 'RATE_LIMITED', message: 'Too many attempts. Please wait a few minutes and try again.',
    }),
  }));
  api.use(express.json({ limit: '20kb' }));
  // Per business as well: a flood of orders on one page (e.g. a bot) can't fill the database for
  // everyone. The limit is far above real demand (config.orderBusinessLimit per 10 minutes).
  const perBusiness = load ? rateLimit({
    windowMs: 10 * 60 * 1000,
    limit: config.orderBusinessLimit ?? 1000,
    keyGenerator: async (req) => `business:${await load.businessOfSlug(bodySlug(req))}`,
    standardHeaders: 'draft-7', legacyHeaders: false,
    handler: (req, res) => res.status(429).json({ ok: false, error: 'RATE_LIMITED', message: 'This shop is receiving too many orders right now. Please try again in a few minutes.' }),
  }) : (req, res, next) => next();

  api.post('/orders', perBusiness, fair('order', 'order', (req) => bodySlug(req)), asyncHandler(async (req, res) => {
    // Honeypot field: real customers never see or fill it.
    if (typeof req.body?.website === 'string' && req.body.website.trim() !== '') {
      return res.status(400).json({ ok: false, error: 'VALIDATION', message: 'Your order could not be submitted.' });
    }
    try {
      const key = await apiKeyAuth(pool, req);
      if (key === false) return res.status(401).json({ ok: false, error: 'UNAUTHORIZED', message: 'Invalid or revoked API key.' });
      if (key) {
        // The business API (API keys) is part of the client's subscription.
        const { rows: [b] } = await pool.query(
          'SELECT subscription_status, subscription_expires_on, (now() AT TIME ZONE timezone)::date::text AS local_today FROM businesses WHERE id = $1', [key.businessId]);
        if (!subscriptionState(b).open) return res.status(402).json({ ok: false, error: 'SUBSCRIPTION_INACTIVE', message: 'This Skyfly account is not active. Contact the Skyfly team to renew.' });
      }
      if (!key && !req.headers.origin) {
        return res.status(401).json({ ok: false, error: 'UNAUTHORIZED', message: 'Browser requests must come from a registered website; server requests need an API key.' });
      }
      // A page set to "WhatsApp direct" takes orders as WhatsApp conversations, not in Skyfly. A digital page
      // (training) needs no delivery address.
      const { rows: [dest] } = await pool.query('SELECT order_destination, digital, bank_transfer FROM landing_pages WHERE slug = $1', [String(req.body?.landingPage ?? '').trim().toLowerCase()]);
      const input = validateOrderInput(req.body, { digital: dest?.digital === true });
      if (!key && dest?.order_destination === 'whatsapp') {
        return res.status(409).json({ ok: false, error: 'WHATSAPP_ONLY', message: 'This page takes orders on WhatsApp. Please use the WhatsApp button.' });
      }
      const client = { ip: req.ip, userAgent: (req.get('user-agent') || '').slice(0, 400) };
      const { order, replayed } = await createOrder(pool, input, { ...(key || { origin: req.headers.origin }), client }, config);
      // The checkout session this order completes (same business only; a retry changes nothing).
      await linkOrder(pool, order.id, { checkoutId: typeof req.body?.checkoutId === 'string' ? req.body.checkoutId : null })
        .catch((err) => console.error('Checkout link error:', err.message));
      const online = order.payment_method === 'stripe' || order.payment_method === 'paypal' || order.payment_method === 'paystack';
      if (!replayed) {
        onOrderSaved(order.id);
        // An online or bank transfer order is a purchase only once it is Paid (then onPaid records it).
        if (!online && order.payment_method !== 'bank_transfer') recordPurchase(pool, config, order.id, { trigger: 'saved' }).catch((err) => console.error('Purchase event error:', err.message));
      }
      // Online (USD): the gateway's checkout on the business's own account. The order is already saved;
      // if the gateway cannot be reached, the confirmation page offers "Pay now" again.
      let payment = null;
      if (online && order.payment_status !== 'paid') {
        payment = await (order.payment_method === 'paystack' ? startPaystackPayment : startPayment)(pool, config, order.id, { baseUrl: baseUrl(req, config), onPaid })
          .then((p) => ({ provider: p.provider, redirectUrl: p.redirectUrl }))
          .catch((err) => { console.error('Payment start failed:', err.message); return { provider: order.payment_method, error: 'We saved your order but could not open the payment page. Use "Pay now" on the next page to try again.' }; });
      } else if (order.payment_method === 'paystack' && order.payment_status === 'paid') {
        // The same form sent again after the payment was confirmed: straight to the thank-you page.
        payment = { provider: 'paystack', redirectUrl: `${baseUrl(req, config)}/o/${order.reference}?t=${order.access_token}` };
      }
      // Reached only after the order is committed: the reply is the proof of a saved order.
      const { rows: [biz] } = await pool.query(
        'SELECT b.slug, b.name, b.whatsapp_number FROM orders o JOIN businesses b ON b.id = o.business_id WHERE o.id = $1', [order.id]);
      const { rows: lines } = await pool.query(
        'SELECT product_name, quantity, line_total_minor, is_upsell, options FROM order_items WHERE order_id = $1 ORDER BY id', [order.id]);
      // The business's own WhatsApp number (the Larose default for Larose only), with the order reference prefilled.
      const number = biz.whatsapp_number || (biz.slug === 'larose-nigeria' ? DEFAULT_WHATSAPP : null);
      res.status(replayed ? 200 : 201).json({
        ok: true,
        saved: true,
        reference: order.reference,
        business: biz.slug,
        // Same ID for the browser pixel and the server event, so the platform counts one purchase.
        purchaseEventId: `purchase_${order.reference}`,
        total: Number(order.total_minor) / 100,
        deliveryFee: Number(order.delivery_fee_minor ?? 0) / 100,
        currency: order.currency,
        confirmationUrl: `${baseUrl(req, config)}/o/${order.reference}?t=${order.access_token}`,
        // What Skyfly saved and priced (packages and any add-on), for the page's thank-you message.
        items: lines.map((l) => ({ name: l.product_name, quantity: l.quantity, total: Number(l.line_total_minor) / 100, upsell: l.is_upsell, options: l.options ?? null })),
        // "Checkout + WhatsApp" pages show an optional WhatsApp button after the save; "Checkout" pages none, and
        // "contact after payment" pages never before the payment is verified (the order page shows it once Paid).
        whatsappUrl: number && dest?.order_destination !== 'checkout' && parseTransferConfig(dest?.bank_transfer)?.contactAfterPayment !== true ? `https://wa.me/${whatsappDigits(number)}?text=${encodeURIComponent(`Hi ${biz.name}! I just placed order ${order.reference}. Please confirm my order. Thank you!`)}` : null,
        replayed,
        paymentMethod: order.payment_method ?? 'cod',
        paymentStatus: order.payment_status ?? 'unpaid',
        // Online orders: where to send the customer to pay (USD, on the business's own Stripe / PayPal).
        payment,
        // Test orders ("TEST ORDER …", or any order from a page in test mode) are never counted as purchases.
        test: Boolean(order.is_test) || isTestName(input.customer.name),
      });
    } catch (err) {
      if (err instanceof OrderError) {
        return res.status(err.status).json({ ok: false, error: err.code, message: err.message, ...err.details });
      }
      throw err;
    }
  }));

  // Lead before an external checkout (Selar): the customer's contact details are saved, then the browser is sent
  // to the product's own Selar checkout (the address comes from Skyfly's product record, never the browser).
  // No order is created, nobody is enrolled and no purchase is counted: Selar takes the payment.
  api.post('/leads', perBusiness, fair('order', 'lead', (req) => bodySlug(req)), asyncHandler(async (req, res) => {
    if (typeof req.body?.website === 'string' && req.body.website.trim() !== '') {
      return res.status(400).json({ ok: false, error: 'VALIDATION', message: 'Your details could not be sent.' });
    }
    if (!req.headers.origin) return res.status(401).json({ ok: false, error: 'UNAUTHORIZED', message: 'Browser requests must come from a registered website.' });
    try {
      const input = validateLeadInput(req.body);
      const lead = await saveLead(pool, input, { origin: req.headers.origin, config });
      res.status(lead.repeated ? 200 : 201).json({
        ok: true, saved: true, provider: 'selar', checkoutUrl: lead.checkoutUrl,
        // The same ID for every pixel, so a repeat submission is not counted as a second lead.
        leadEventId: `lead_${lead.id}`, value: Number(lead.product.price_minor) / 100, currency: lead.product.currency,
        product: lead.product.code, test: lead.isTest,
      });
    } catch (err) {
      if (err instanceof LeadError) return res.status(err.status).json({ ok: false, error: err.code, message: err.message, ...(err.fields ? { fields: err.fields } : {}) });
      throw err;
    }
  }));

  // JSON errors for the API (malformed JSON, database down) so the form can show a retry message.
  api.use((err, req, res, next) => {
    const status = err.type === 'entity.parse.failed' || err.type === 'entity.too.large' ? 400 : 500;
    if (status === 500) console.error('Order API error:', err.message);
    res.status(status).json({
      ok: false,
      error: status === 400 ? 'BAD_REQUEST' : 'SERVER_ERROR',
      message: 'We could not save your order. Please try again in a moment.',
    });
  });

  // Search engines: public pages may be crawled (order and unsubscribe pages are private and also carry noindex).
  // The sitemap lists the published training (digital) pages on this address; other pages are left as they are.
  router.get('/robots.txt', (req, res) => {
    res.set('Cache-Control', 'public, max-age=3600');
    res.type('text/plain').send(['User-agent: *', 'Allow: /', 'Disallow: /o/', 'Disallow: /u/', 'Disallow: /notify/', ...(config.publicBaseUrl ? [`Sitemap: ${config.publicBaseUrl}/sitemap.xml`] : []), ''].join('\n'));
  });
  router.get('/sitemap.xml', asyncHandler(async (req, res) => {
    const base = config.publicBaseUrl || `${req.protocol}://${req.get('host')}`;
    const { rows } = await pool.query(
      `SELECT lp.slug, coalesce(v.created_at, lp.updated_at) AS changed FROM landing_pages lp LEFT JOIN page_versions v ON v.id = lp.published_version_id
        WHERE lp.status = 'active' AND lp.published_version_id IS NOT NULL AND lp.digital AND lp.custom_domain IS NULL ORDER BY lp.slug`);
    const xml = (v) => String(v).replace(/[<>&'"]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', "'": '&apos;', '"': '&quot;' }[c]));
    res.set('Cache-Control', 'public, max-age=3600');
    res.type('application/xml').send(`<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${rows.map((r) =>
      `  <url><loc>${xml(`${base}/p/${r.slug}/`)}</loc>${r.changed ? `<lastmod>${new Date(r.changed).toISOString().slice(0, 10)}</lastmod>` : ''}</url>`).join('\n')}\n</urlset>\n`);
  }));

  // Public, read-only tracking settings for a page (pixel IDs are public anyway; no secrets).
  router.get('/api/public/pages/:slug/tracking', fair('read', 'tracking', (req) => req.params.slug), asyncHandler(async (req, res) => {
    res.set('Access-Control-Allow-Origin', '*');
    res.set('Cross-Origin-Resource-Policy', 'cross-origin');
    res.set('Cache-Control', 'public, max-age=60');
    const slug = String(req.params.slug);
    const page = await cached('page', `tracking:${slug}`, async () => (await pool.query(
      "SELECT id, slug, business_id FROM landing_pages WHERE slug = $1 AND status = 'active'", [slug],
    )).rows[0] ?? null);
    if (!page) return res.status(404).json({ page: req.params.slug, pixels: [] });
    res.json(await cached('tracking', page.id, () => browserConfig(pool, page, config)));
  }));

  // Public catalog for the drop-in checkout: the page's active products and Skyfly's prices
  // (shown to the customer; the order is priced again by Skyfly when it is saved).
  router.get('/api/public/pages/:slug/catalog', fair('read', 'catalog', (req) => req.params.slug), asyncHandler(async (req, res) => {
    res.set('Access-Control-Allow-Origin', '*');
    res.set('Cross-Origin-Resource-Policy', 'cross-origin');
    res.set('Cache-Control', 'public, max-age=60');
    const body = await cached('catalog', String(req.params.slug), () => catalog(String(req.params.slug)));
    if (!body) return res.status(404).json({ page: req.params.slug, products: [] });
    res.json(body);
  }));

  // The page's catalog, or null when there is no such active page.
  async function catalog(slug) {
    const { rows: [page] } = await pool.query(
      `SELECT lp.id, lp.slug, lp.digital, lp.test_mode, lp.upsell_headline, lp.upsell_text, lp.order_destination, coalesce(lp.currency, b.currency) AS currency, b.currency AS business_currency, b.whatsapp_number, b.slug AS business_slug,
              b.delivery_fee_minor, b.free_delivery_from_minor, b.usd_delivery_fee_minor, b.id AS business_id,
              u.code AS upsell_code, u.usd_price_minor AS upsell_usd_price, u.name AS upsell_name, u.price_minor AS upsell_price, u.compare_at_price_minor AS upsell_compare_at
         FROM landing_pages lp JOIN businesses b ON b.id = lp.business_id
         LEFT JOIN products u ON u.id = lp.upsell_product_id AND u.active AND u.business_id = lp.business_id
        WHERE lp.slug = $1 AND lp.status = 'active'`, [slug]);
    if (!page) return null;
    const { rows } = await pool.query(
      `SELECT p.code, p.name, p.price_minor, p.usd_price_minor, p.description, p.compare_at_price_minor, p.options, p.paystack_enabled, p.external_checkout_url FROM products p JOIN landing_page_products lpp ON lpp.product_id = p.id
        WHERE lpp.landing_page_id = $1 AND p.active ORDER BY p.sort_order, p.id`, [page.id]);
    const number = page.whatsapp_number || (page.business_slug === 'larose-nigeria' ? DEFAULT_WHATSAPP : null);
    // Online payment: only gateways this business connected and enabled, and only products with a USD
    // price the business set (shown in USD; never converted).
    const gateways = await usableGateways(pool, config, page.business_id);
    const online = gateways.length && rows.some((p) => p.usd_price_minor !== null) ? {
      currency: 'USD', gateways, delivery: Number(page.usd_delivery_fee_minor) / 100,
      prices: Object.fromEntries(rows.filter((p) => p.usd_price_minor !== null && !(p.options ?? []).some((g) => g.values.some((v) => v.delta_minor))).map((p) => [p.code, Number(p.usd_price_minor) / 100])),
      ...(page.upsell_code && page.upsell_usd_price !== null ? { upsell: Number(page.upsell_usd_price) / 100 } : {}),
    } : null;
    // Paystack (NGN, the business's own account): offered on NGN pages of the business it is set up for; with a
    // test key only on pages in test mode. Every product pays on a checkout Skyfly opens (no payment links).
    const paystack = page.currency === 'NGN' && await paystackAvailable(pool, config, page.business_id, { isTest: page.test_mode })
      ? { currency: 'NGN' } : null;
    return {
      online,
      paystack,
      // Training and other online products: no delivery address, no delivery fee, one of each.
      digital: page.digital === true,
      page: page.slug, currency: page.currency, whatsapp: number ? whatsappDigits(number) : null,
      // whatsapp = the button opens a WhatsApp conversation (no order in Skyfly); checkout /
      // checkout_whatsapp = Skyfly's checkout (with an optional WhatsApp button after the save).
      destination: page.order_destination,
      products: rows.map((p) => ({
        code: p.code, name: p.name, price: Number(p.price_minor) / 100,
        ...(p.description ? { description: p.description } : {}),
        ...(p.compare_at_price_minor && Number(p.compare_at_price_minor) > Number(p.price_minor) ? { compareAt: Number(p.compare_at_price_minor) / 100 } : {}),
        ...(p.options?.length ? { options: p.options.map((g) => ({ name: g.name, values: g.values.map((v) => ({ label: v.label, delta: v.delta_minor / 100 })) })) } : {}),
        // Digital products: the payment methods this product takes (Products screen), within what the page offers.
        // A product with a Selar checkout pays only there (contact details first, then Selar); never on Paystack.
        ...(page.digital ? { pay: { paystack: Boolean(paystack) && p.paystack_enabled !== false && !p.external_checkout_url } } : {}),
        ...(page.digital && p.external_checkout_url ? { checkout: { provider: 'selar', url: p.external_checkout_url } } : {}),
      })),
      // Delivery fee (0 = free), free from this subtotal when set. Skyfly charges it again when saving.
      // (A page priced in another currency than the business has no delivery fee: the fee is in the business's currency.)
      delivery: page.digital || page.currency !== page.business_currency ? { fee: 0, freeFrom: null }
        : { fee: Number(page.delivery_fee_minor) / 100, freeFrom: page.free_delivery_from_minor === null ? null : Number(page.free_delivery_from_minor) / 100 },
      // Optional add-on offered at checkout (null when none is set). Skyfly prices it again on saving.
      upsell: page.upsell_code ? {
        code: page.upsell_code, name: page.upsell_name, price: Number(page.upsell_price) / 100,
        // The usual price, shown crossed out (only when higher than the add-on price).
        ...(page.upsell_compare_at && Number(page.upsell_compare_at) > Number(page.upsell_price) ? { compareAt: Number(page.upsell_compare_at) / 100 } : {}),
        headline: page.upsell_headline || `Add ${page.upsell_name}`, text: page.upsell_text || '',
      } : null,
    };
  }

  router.use('/api/public', api);

  // Customer confirmation page. The secret token in the link keeps orders private.
  router.get('/o/:reference', asyncHandler(async (req, res) => {
    const { rows } = await pool.query(
      `SELECT o.id, o.reference, o.access_token, o.customer_name, o.phone, o.state, o.address, o.currency, o.delivery_fee_minor,
              o.total_minor, o.created_at, o.payment_method, o.payment_status, o.payment_confirmation_requested_at, b.name AS business_name, b.whatsapp_number, b.slug AS business_slug,
              lp.bank_transfer, coalesce(lp.digital, false) AS digital, lp.slug AS page_slug
         FROM orders o JOIN businesses b ON b.id = o.business_id LEFT JOIN landing_pages lp ON lp.id = o.landing_page_id AND lp.business_id = o.business_id
        WHERE o.reference = $1`,
      [String(req.params.reference).toUpperCase()],
    );
    const order = rows[0];
    const token = Buffer.from(String(req.query.t ?? ''));
    const expected = Buffer.from(order?.access_token ?? '');
    if (!order || token.length !== expected.length || !timingSafeEqual(token, expected)) {
      return res.status(404).render('error', { message: 'Order not found.' });
    }
    const items = await pool.query(
      'SELECT product_name, quantity, unit_price_minor, line_total_minor, is_upsell FROM order_items WHERE order_id = $1 ORDER BY id',
      [order.id],
    );
    const firstName = order.customer_name.split(' ')[0];
    const waText = `Hi ${order.business_name}! I just placed order ${order.reference}. Please confirm my order. Thank you!`;
    // Each business's own number only; the Larose default applies to the Larose business alone.
    const number = order.whatsapp_number || (order.business_slug === 'larose-nigeria' ? DEFAULT_WHATSAPP : null);
    const waUrl = number ? `https://wa.me/${whatsappDigits(number)}?text=${encodeURIComponent(waText)}` : null;

    res.set('Cache-Control', 'no-store');
    res.set('Referrer-Policy', 'no-referrer');
    if (order.payment_method === 'bank_transfer') return renderTransfer(res, order, { number });
    // "Contact after payment" pages (Larose UK): no WhatsApp until the payment is verified (Paid); then the
    // post-payment contact section. A checkout click or a return from the checkout is never proof of payment.
    const pageTransfer = parseTransferConfig(order.bank_transfer);
    if (pageTransfer?.contactAfterPayment && !order.digital) {
      const wa = pageTransfer.whatsapp || (number ? whatsappDigits(number) : null);
      return res.render('confirmation', {
        order, items: items.rows, firstName, waUrl: null, maskedPhone: maskPhone(order.phone), delivery: [],
        afterPayment: true, brandName: pageTransfer.brand || order.business_name, paidContactUrl: paidContactUrl({ wa, brand: pageTransfer.brand || order.business_name, order }),
      });
    }
    // Training (digital) orders paid with Paystack: the thank-you page only once Skyfly has verified the payment
    // with Paystack (status Paid). Before that the customer sees the payment's state, never an order confirmation.
    if (order.digital && order.payment_method === 'paystack' && !['paid', 'refunded'].includes(order.payment_status)) {
      const n = Math.max(0, Math.min(99, parseInt(String(req.query.n ?? '0'), 10) || 0));
      const state = order.payment_status === 'pending' ? (n < 12 ? 'confirming' : 'confirming_long') : 'not_completed';
      const back = `/pay/paystack/return?o=${encodeURIComponent(order.reference)}&t=${order.access_token}`;
      return res.render('payment-status', {
        order, items: items.rows, state, recheckUrl: `${back}&n=${n + 1}`, checkUrl: `${back}&n=0`,
        courseUrl: order.page_slug ? `${config.pagesBaseUrl ? config.pagesBaseUrl : '/p'}/${order.page_slug}/` : null,
      });
    }
    // Digital products, once paid and while the enrolment is active: each product's confirmation message and its
    // private access instructions (never shown before the verified payment, after a refund, or on a public page).
    let delivery = [];
    if (order.digital && order.payment_status === 'paid') {
      const { rows: d } = await pool.query(
        `SELECT i.product_name, p.confirmation_message, p.access_instructions, p.access_url, e.status AS enrolment
           FROM order_items i JOIN orders o ON o.id = i.order_id
           JOIN products p ON p.id = i.product_id AND p.business_id = o.business_id
           LEFT JOIN enrolments e ON e.order_id = i.order_id AND e.product_code = i.product_code AND e.business_id = o.business_id
          WHERE i.order_id = $1 ORDER BY i.id`, [order.id]);
      delivery = d.filter((x) => x.enrolment === 'active' && (x.confirmation_message || x.access_instructions || x.access_url))
        .map((x) => ({ product: x.product_name, message: linkifyText(x.confirmation_message), access: linkifyText(x.access_instructions), url: x.access_url || null }));
    }
    res.render('confirmation', {
      order, items: items.rows, firstName, waUrl, maskedPhone: maskPhone(order.phone), delivery,
    });
  }));

  // Bank transfer orders: the payment instructions page (order, amount, receiving details, payment reference,
  // the methods genuinely available) with ONE button, "I HAVE PAID — CONFIRM MY ORDER". Nothing to type: the
  // order already holds the customer's details. The order stays unpaid until someone in the business verifies
  // in Skyfly that the money arrived.
  async function transferContext(order, number) {
    const transfer = parseTransferConfig(order.bank_transfer);
    const { rows: items } = await pool.query(
      'SELECT product_code, product_name, quantity, line_total_minor, is_upsell FROM order_items WHERE order_id = $1 ORDER BY id', [order.id]);
    const wa = transfer?.whatsapp || (number ? whatsappDigits(number) : null);
    const brand = transfer?.brand || order.business_name;
    return { transfer, items, wa, brand };
  }
  async function renderTransfer(res, order, { number, error = null, status = 200 }) {
    const { transfer, items, wa, brand } = await transferContext(order, number);
    // The page's offer text for the package ordered (e.g. the free gift), when the page names one.
    const offer = transfer ? items.map((i) => transfer.offers[i.product_code]).find((o) => o?.title) ?? null : null;
    const help = `Hello ${brand}. I have a question about paying for order ${order.reference}.`;
    // "Contact after payment" pages: no WhatsApp at all until an owner or manager has verified the money (Paid).
    const afterPayment = transfer?.contactAfterPayment === true;
    // This page's one form hands over to WhatsApp (the button's answer redirects there): allowed for this page only.
    const csp = res.get('Content-Security-Policy');
    if (csp && !afterPayment) res.set('Content-Security-Policy', csp.replace("form-action 'self'", "form-action 'self' https://wa.me https://api.whatsapp.com"));
    res.status(status).render('bank-transfer', {
      order, items, offer, transfer, error, brand, TRANSFER_PAYMENT_LABELS,
      firstName: order.customer_name.split(' ')[0],
      product: items.filter((i) => !i.is_upsell).map((i) => i.product_name).join(', ') || items.map((i) => i.product_name).join(', '),
      hasWhatsapp: Boolean(wa) && !afterPayment,
      helpUrl: wa && !afterPayment ? `https://wa.me/${wa}?text=${encodeURIComponent(help)}` : null,
      afterPayment,
      paidContactUrl: afterPayment ? paidContactUrl({ wa, brand, order }) : null,
    });
  }
  const transferLimit = rateLimit({
    windowMs: 15 * 60 * 1000, limit: 20, keyGenerator: (req) => ipKeyGenerator(req.ip), standardHeaders: 'draft-7', legacyHeaders: false,
    handler: (req, res) => res.status(429).render('error', { message: 'Too many attempts. Please wait a few minutes and try again, or message us on WhatsApp.' }),
  });
  // "I HAVE PAID — CONFIRM MY ORDER": records the request on this order (never a new order; pressing again only
  // counts it), then opens WhatsApp with the order's details. It never marks the order paid.
  router.post('/o/:reference/confirm-payment', transferLimit, express.urlencoded({ extended: false, limit: '1kb' }), asyncHandler(async (req, res) => {
    const { rows: [order] } = await pool.query(
      `SELECT o.id, o.business_id, o.reference, o.access_token, o.customer_name, o.currency, o.total_minor,
              o.payment_method, o.payment_status, b.name AS business_name, b.whatsapp_number, b.slug AS business_slug, lp.bank_transfer
         FROM orders o JOIN businesses b ON b.id = o.business_id LEFT JOIN landing_pages lp ON lp.id = o.landing_page_id AND lp.business_id = o.business_id
        WHERE o.reference = $1`, [String(req.params.reference).toUpperCase()]);
    const token = Buffer.from(String(req.body?.t ?? ''));
    const expected = Buffer.from(order?.access_token ?? '');
    if (!order || token.length !== expected.length || !timingSafeEqual(token, expected)) return res.status(404).render('error', { message: 'Order not found.' });
    res.set('Cache-Control', 'no-store');
    res.set('Referrer-Policy', 'no-referrer');
    const number = order.whatsapp_number || (order.business_slug === 'larose-nigeria' ? DEFAULT_WHATSAPP : null);
    try {
      await requestConfirmation(pool, order.id);
    } catch (err) {
      if (err instanceof TransferError) return renderTransfer(res, order, { number, error: err.message, status: err.status });
      throw err;
    }
    const { items, wa, brand, transfer } = await transferContext(order, number);
    // No WhatsApp hand-over for an unverified transfer on "contact after payment" pages: back to the order page,
    // which shows "Payment confirmation requested" until the business verifies the money.
    if (!wa || transfer?.contactAfterPayment) return res.redirect(303, `/o/${order.reference}?t=${order.access_token}#status`);
    res.redirect(303, `https://wa.me/${wa}?text=${encodeURIComponent(confirmationText({ brand, order, items }))}`);
  }));

  // Unsubscribe from a business's emails. The link's token identifies the contact. Opening the
  // link shows a confirm button (so mail scanners don't unsubscribe people); mail apps use the
  // one-click POST (List-Unsubscribe-Post).
  const unsubscribe = async (token) => {
    if (!/^[0-9a-f]{64}$/.test(String(token))) return null;
    const { rows: [c] } = await pool.query(
      `SELECT c.id, c.business_id, c.unsubscribed_at, b.name AS business_name FROM email_contacts c JOIN businesses b ON b.id = c.business_id
        WHERE c.unsubscribe_token = $1`, [token]);
    return c ?? null;
  };
  // Order-notification address check: the link opens a page, and only its button confirms
  // (so email scanners that open links can't confirm an address by themselves).
  router.get('/notify/verify/:token', (req, res) => {
    if (!/^[A-Za-z0-9_-]{20,64}$/.test(req.params.token)) return res.status(404).render('error', { message: 'This link is not valid.' });
    res.set('Cache-Control', 'no-store');
    res.render('notify-verify', { token: req.params.token, done: null });
  });
  router.post('/notify/verify/:token', express.urlencoded({ extended: false, limit: '1kb' }), asyncHandler(async (req, res) => {
    const done = await confirmVerification(pool, req.params.token);
    if (!done) return res.status(404).render('error', { message: 'This link is not valid any more (it works once, for 48 hours). Send a new one from Settings → Order notifications.' });
    res.set('Cache-Control', 'no-store');
    res.render('notify-verify', { token: null, done });
  }));

  router.get('/u/:token', asyncHandler(async (req, res) => {
    const c = await unsubscribe(req.params.token);
    if (!c) return res.status(404).render('error', { message: 'This unsubscribe link is not valid.' });
    res.set('Cache-Control', 'no-store');
    res.render('unsubscribe', { c, token: req.params.token, done: Boolean(c.unsubscribed_at) });
  }));
  router.post('/u/:token', express.urlencoded({ extended: false, limit: '2kb' }), asyncHandler(async (req, res) => {
    const c = await unsubscribe(req.params.token);
    if (!c) return res.status(404).render('error', { message: 'This unsubscribe link is not valid.' });
    if (!c.unsubscribed_at) {
      await pool.query('UPDATE email_contacts SET unsubscribed_at = now(), marketing_consent = false, updated_at = now() WHERE id = $1', [c.id]);
      // Anything still queued for this person is skipped.
      await pool.query("UPDATE email_messages SET status = 'skipped', reason = 'Contact unsubscribed', updated_at = now() WHERE contact_id = $1 AND status = 'queued'", [c.id]);
      await pool.query("INSERT INTO audit_log (business_id, action, entity_type, entity_id) VALUES ($1, 'contact.unsubscribed', 'contact', $2)", [c.business_id, String(c.id)]);
    }
    if (req.body?.['List-Unsubscribe'] === 'One-Click') return res.status(200).send('Unsubscribed');
    res.render('unsubscribe', { c, token: req.params.token, done: true });
  }));

  return router;
}
