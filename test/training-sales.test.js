// ScaleForge Business Hub training sales, end to end against a stand-in Paystack that behaves like the real API:
// the packaged Meta Ads page installs into the Hub only (with its three trainings); a customer enrols without a
// delivery address; the order is saved in the Hub, then paid with Paystack. The order becomes Paid ONLY from
// Paystack's signed webhook or Skyfly's own verification, with the exact amount and currency; the return page,
// a forged or short webhook change nothing; every confirmation applies once; the customer is enrolled only
// when Paid; Purchase goes to Meta once, only for the Paid order; a test key never pays a real order; the Hub's
// orders, enrolments and sales are invisible to another business (Larose).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createHmac, createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import request from 'supertest';
import { setup, resetDatabase, csrfToken, signUp, openClientSignup, addTrackingPixel } from './helpers.js';
import { installPackagedPage, applyConnect } from '../src/services/packagedPages.js';
import { ensureScaleForgeHub } from '../src/services/setup.js';
import { reconcilePayments } from '../src/services/payments.js';
import { encrypt } from '../src/lib/secrets.js';
import { clearOriginCache } from '../src/lib/origins.js';

// ---------- stand-ins: Paystack (the Hub's account) and Meta's Conversions API
const SECRET = 'sk_live_scaleforge_hub_test_only';
const ps = { tx: {}, calls: [] };
const meta = { calls: [] };
const mock = createServer(async (req, res) => {
  let raw = ''; for await (const c of req) raw += c;
  const p = new URL(req.url, 'http://x').pathname;
  const send = (o, s = 200) => { res.writeHead(s, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
  if (p.startsWith('/meta/')) { meta.calls.push({ url: req.url, body: JSON.parse(raw || '{}') }); return send({ events_received: 1 }); }
  ps.calls.push({ method: req.method, path: p, auth: req.headers.authorization, body: raw ? JSON.parse(raw) : null });
  if (req.headers.authorization !== `Bearer ${SECRET}`) return send({ status: false, message: 'Invalid key' }, 401);
  if (p === '/transaction/initialize' && req.method === 'POST') {
    const b = JSON.parse(raw);
    ps.tx[b.reference] = { id: 9000 + Object.keys(ps.tx).length, reference: b.reference, amount: b.amount, currency: b.currency, status: 'ongoing', domain: 'live', email: b.email };
    return send({ status: true, data: { authorization_url: `https://checkout.paystack.com/${b.reference}`, access_code: 'ac', reference: b.reference } });
  }
  const v = /^\/transaction\/verify\/(.+)$/.exec(p);
  if (v) { const t = ps.tx[decodeURIComponent(v[1])]; return t ? send({ status: true, data: t }) : send({ status: false, message: 'Transaction reference not found' }, 400); }
  send({ status: false, message: 'not mocked' }, 404);
});
await new Promise((r) => mock.listen(0, r));
const BASE = `http://127.0.0.1:${mock.address().port}`;

const encryptionKey = randomBytes(32);
const { pool, config, app: expressApp } = setup({
  allowedOrigins: [], encryptionKey, metaGraphBase: `${BASE}/meta/v26.0`,
  payments: { paystackOrders: { secretKey: SECRET, mode: 'live', apiBase: BASE } },
});
const app = expressApp.listen(0);
const PKG = path.resolve('landing-pages/install/meta-ads-mastery');
const quiet = { log: () => {}, error: () => {} };
let hub; let larose; let hubOwner; let laroseOwner; let pageId; let laroseOrderId;

const one = async (q, p = []) => (await pool.query(q, p)).rows[0];
const hook = (event, secret = SECRET) => {
  const body = JSON.stringify(event);
  return request(app).post('/webhooks/paystack/orders').set('Content-Type', 'application/json')
    .set('x-paystack-signature', createHmac('sha512', secret).update(body).digest('hex')).send(body);
};
let n = 0;
const enrol = (customer = {}, extra = {}) => request(app).post('/api/public/orders').set('Origin', 'http://pages.test').send({
  landingPage: 'meta-ads-mastery', idempotencyKey: `training-order-${String(++n).padStart(12, '0')}`,
  customer: { name: 'Chioma Okafor', phone: '08031234567', email: 'chioma@example.com', ...customer },
  items: [{ product: 'meta-ads-mastery', quantity: 1 }], paymentMethod: 'paystack',
  attribution: { pageUrl: 'http://pages.test/meta-ads-mastery/?utm_source=facebook&utm_campaign=december', utm_source: 'facebook', utm_campaign: 'december' },
  ...extra,
});
const orderOf = (ref) => one('SELECT * FROM orders WHERE reference = $1', [ref]);
const purchases = (orderId) => one("SELECT count(*)::int AS n FROM conversion_events WHERE order_id = $1 AND event_name = 'Purchase'", [orderId]).then((r) => r.n);

before(async () => {
  await resetDatabase(pool);
  await openClientSignup(pool);
  // The Super Admin account (owner of the Hub) and the Larose business, owned by someone else.
  hubOwner = await signUp(app, { name: 'Platform owner', email: 'laroseskincare3@gmail.com' });
  await pool.query("UPDATE users SET is_platform_admin = true WHERE email = 'laroseskincare3@gmail.com'");
  laroseOwner = await signUp(app, { name: 'Larose owner', email: 'owner@larose.test', business: 'Larose Natural Skincare Nigeria' });
  larose = await one("SELECT id, slug FROM businesses WHERE name = 'Larose Natural Skincare Nigeria'");
  const r = await ensureScaleForgeHub(pool, quiet);
  hub = await one('SELECT id, slug FROM businesses WHERE id = $1', [r.businessId]);
  // A Larose page (physical products, needs an address) with one order, for the isolation checks.
  const { rows: [lp] } = await pool.query("INSERT INTO landing_pages (business_id, name, slug, status, order_destination) VALUES ($1, 'Larose page', 'larose-page', 'active', 'checkout') RETURNING id", [larose.id]);
  const { rows: [pr] } = await pool.query("INSERT INTO products (business_id, code, name, price_minor) VALUES ($1, 'glow', 'Glow set', 2350000) RETURNING id", [larose.id]);
  await pool.query('INSERT INTO landing_page_products (landing_page_id, product_id) VALUES ($1, $2)', [lp.id, pr.id]);
  await pool.query("UPDATE landing_pages SET url = 'https://larose.test/' WHERE id = $1", [lp.id]);
  const lo = await request(app).post('/api/public/orders').set('Origin', 'https://larose.test').send({
    landingPage: 'larose-page', idempotencyKey: 'larose-order-0000000001', customer: { name: 'Ngozi Eze', phone: '08035550000', address: '4 Awolowo Road, Ikoyi' }, items: [{ product: 'glow', quantity: 1 }] });
  assert.equal(lo.status, 201, JSON.stringify(lo.body));
  laroseOrderId = (await orderOf(lo.body.reference)).id;
});
after(async () => { app.close(); mock.close(); await pool.end(); });

test('the shipped package: version 1 is the owner\'s page byte for byte; every connection step applies once', () => {
  const m = JSON.parse(readFileSync(path.join(PKG, 'manifest.json'), 'utf8'));
  assert.deepEqual([m.business.hub, m.business.slug, m.page.digital, m.page.purchaseOn, m.page.currency], ['scaleforge', 'scaleforge-business-hub', true, 'payment', 'NGN']);
  const original = readFileSync(path.join(PKG, 'index.html'), 'utf8');
  const connected = applyConnect(original, m.connect);
  // The design and copy are untouched: every heading, the price, the disclaimer.
  for (const text of ['Stop boosting posts and hoping for customers.', 'What you will learn', 'Who this training is for', '₦15,000', 'Advertising results are not guaranteed.']) assert.ok(connected.includes(text), text);
  assert.equal((connected.match(/data-skyfly-buy data-product="meta-ads-mastery"/g) || []).length, 2);
  assert.equal((connected.match(/data-skyfly-checkout/g) || []).length, 1);
});

test('installs into ScaleForge Business Hub only: the page (digital, Purchase on payment) and the three trainings', async () => {
  const r = await installPackagedPage(pool, { publicBaseUrl: 'http://skyfly.test', pagesBaseUrl: 'http://pages.test' }, PKG, { log: quiet });
  assert.equal(r.status, 'published', JSON.stringify(r));
  pageId = r.pageId;
  clearOriginCache(); // the known-websites list is cached for 30 s; the new page's address joins it
  const page = await one('SELECT * FROM landing_pages WHERE id = $1', [pageId]);
  assert.deepEqual([Number(page.business_id), page.status, page.digital, page.purchase_on_payment, page.order_destination], [hub.id, 'active', true, true, 'checkout']);
  const { rows: products } = await pool.query('SELECT business_id, code, name, price_minor FROM products WHERE business_id = $1 ORDER BY sort_order', [hub.id]);
  assert.deepEqual(products.map((p) => [p.code, p.name, Number(p.price_minor)]), [
    ['ai-content-creation-monetisation', 'AI Content Creation & Monetisation Academy', 750000],
    ['whatsapp-business-sales-mastery', 'WhatsApp Business & Sales Mastery', 750000],
    ['meta-ads-mastery', 'Facebook & Instagram Ads Mastery', 1500000],
  ]);
  // The owner's ₦15,000 Paystack payment link comes with the package. These tests cover the API checkout (used for a
  // training without a link), so the link is cleared here; test/training-links.test.js covers the link.
  assert.equal((await one("SELECT payment_link FROM products WHERE business_id = $1 AND code = 'meta-ads-mastery'", [hub.id])).payment_link, 'https://paystack.shop/pay/nuohd66fo4');
  await pool.query("UPDATE products SET payment_link = NULL WHERE business_id = $1", [hub.id]);
  // Only the Meta Ads training is sold on this page.
  const { rows: onPage } = await pool.query('SELECT p.code FROM landing_page_products l JOIN products p ON p.id = l.product_id WHERE l.landing_page_id = $1', [pageId]);
  assert.deepEqual(onPage.map((x) => x.code), ['meta-ads-mastery']);
  // Version 1 = the owner's file exactly.
  const { rows: [v1] } = await pool.query("SELECT f.sha256 FROM page_versions v JOIN page_files f ON f.version_id = v.id WHERE v.id = $1 AND f.path = 'index.html'", [r.versions[0]]);
  assert.equal(v1.sha256, createHash('sha256').update(readFileSync(path.join(PKG, 'index.html'))).digest('hex'));
  // Larose: nothing added.
  assert.equal((await one('SELECT count(*)::int AS n FROM products WHERE business_id = $1', [larose.id])).n, 1);
  // Never twice.
  assert.equal((await installPackagedPage(pool, config, PKG, { log: quiet })).status, 'exists');
});

test('a renamed or different Hub address name: nothing is installed', async () => {
  const { mkdtempSync, cpSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const d = mkdtempSync(path.join(tmpdir(), 'pkg-'));
  cpSync(PKG, d, { recursive: true });
  const m = JSON.parse(readFileSync(path.join(d, 'manifest.json'), 'utf8'));
  m.business.slug = larose.slug; m.page.slug = 'meta-ads-copy';
  writeFileSync(path.join(d, 'manifest.json'), JSON.stringify(m));
  assert.equal((await installPackagedPage(pool, config, d, { log: quiet })).status, 'skipped_business');
  assert.equal((await one("SELECT count(*)::int AS n FROM landing_pages WHERE slug = 'meta-ads-copy'")).n, 0);
});

test('the hosted page loads with the original design, Skyfly\'s SDK and the checkout; the catalog offers Paystack in ₦, no delivery', async () => {
  const res = await request(app).get('/p/meta-ads-mastery/').expect(200);
  assert.match(res.text, /Stop boosting posts and hoping for customers\./);
  assert.match(res.text, /data-skyfly-checkout data-product="meta-ads-mastery"/);
  assert.match(res.text, /sdk\/skyfly\.js/);
  const cat = (await request(app).get('/api/public/pages/meta-ads-mastery/catalog').expect(200)).body;
  assert.equal(cat.digital, true);
  assert.deepEqual(cat.paystack, { currency: 'NGN', links: [] });
  assert.deepEqual(cat.products.map((p) => [p.code, p.price]), [['meta-ads-mastery', 15000]]);
  assert.deepEqual(cat.delivery, { fee: 0, freeFrom: null });
});

test('a training order needs no address, is saved in the Hub as Payment pending, and opens Paystack for Skyfly\'s own amount', async () => {
  // Meta pixel with server-side Purchase on the Hub, to check Purchase timing.
  await addTrackingPixel(pool, hub.id, { pixelId: '111122223333', serverPurchase: true, tokenEnc: encrypt(encryptionKey, 'TOKEN-hub-xxxxxxxxxxxxxxxxxxxx') });
  const r = await enrol();
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.equal(r.body.currency, 'NGN');
  assert.equal(r.body.total, 15000);
  assert.equal(r.body.paymentStatus, 'pending');
  assert.equal(r.body.payment.redirectUrl, `https://checkout.paystack.com/${r.body.reference}-1`);
  const o = await orderOf(r.body.reference);
  assert.deepEqual([Number(o.business_id), o.payment_method, o.payment_status, o.address, o.utm_campaign], [hub.id, 'paystack', 'pending', '', 'december']);
  const init = ps.calls.find((c) => c.path === '/transaction/initialize');
  assert.deepEqual([init.body.amount, init.body.currency, init.body.reference, init.body.email], [1500000, 'NGN', `${r.body.reference}-1`, 'chioma@example.com']);
  assert.match(init.body.callback_url, /\/pay\/paystack\/return\?o=/);
  // Not a purchase, not enrolled.
  assert.equal(await purchases(o.id), 0);
  assert.equal((await one('SELECT count(*)::int AS n FROM enrolments WHERE order_id = $1', [o.id])).n, 0);
  // A retried submission is the same order (no second order, no second Paystack payment).
  const again = await request(app).post('/api/public/orders').set('Origin', 'http://pages.test').send({
    landingPage: 'meta-ads-mastery', idempotencyKey: `training-order-${String(n).padStart(12, '0')}`,
    customer: { name: 'Chioma Okafor', phone: '08031234567', email: 'chioma@example.com' }, items: [{ product: 'meta-ads-mastery', quantity: 1 }], paymentMethod: 'paystack',
    attribution: { pageUrl: 'http://pages.test/meta-ads-mastery/?utm_source=facebook&utm_campaign=december', utm_source: 'facebook', utm_campaign: 'december' } });
  assert.equal(again.status, 200);
  assert.equal(again.body.reference, r.body.reference);
  assert.equal((await one('SELECT count(*)::int AS n FROM orders WHERE business_id = $1', [hub.id])).n, 1);
});

test('an email is required for a Paystack payment; a non-training page still requires an address', async () => {
  const r = await enrol({ email: '' });
  assert.equal(r.status, 400);
  assert.ok(r.body.fields.email);
  const l = await request(app).post('/api/public/orders').set('Origin', 'https://larose.test').send({
    landingPage: 'larose-page', idempotencyKey: 'larose-order-0000000002', customer: { name: 'Ngozi Eze', phone: '08035550000' }, items: [{ product: 'glow', quantity: 1 }] });
  assert.equal(l.status, 400);
  assert.ok(l.body.fields.address);
});

test('the return page, a forged webhook and a short payment never mark the order Paid', async () => {
  const o = await one("SELECT * FROM orders WHERE business_id = $1 AND payment_method = 'paystack' ORDER BY id LIMIT 1", [hub.id]);
  const ref = `${o.reference}-1`;
  // Customer comes back while Paystack still says "ongoing": Skyfly asks Paystack; nothing changes.
  const back = await request(app).get(`/pay/paystack/return?o=${o.reference}&t=${o.access_token}`);
  assert.equal(back.status, 302);
  assert.equal((await orderOf(o.reference)).payment_status, 'pending');
  // Not paid yet: the order page shows the payment being confirmed, never a thank-you or order confirmation.
  const page = await request(app).get(`/o/${o.reference}?t=${o.access_token}`).expect(200);
  assert.match(page.text, /Confirming your payment/);
  assert.doesNotMatch(page.text, /Thank you|We have received your order/);
  // Forged: signed with another key.
  const forged = await hook({ event: 'charge.success', data: { id: 1, reference: ref, amount: 1500000, currency: 'NGN', status: 'success', domain: 'live' } }, 'sk_live_someone_else');
  assert.equal(forged.status, 401);
  // Genuine signature but ₦100 instead of ₦15,000.
  const short = await hook({ event: 'charge.success', data: { id: 2, reference: ref, amount: 10000, currency: 'NGN', status: 'success', domain: 'live' } });
  assert.equal(short.body.outcome, 'mismatch_amount');
  // Test-mode payment against a live order.
  const testPay = await hook({ event: 'charge.success', data: { id: 3, reference: ref, amount: 1500000, currency: 'NGN', status: 'success', domain: 'test' } });
  assert.equal(testPay.body.outcome, 'mismatch_account');
  // A reference Skyfly never opened (and no payment link is set up here): ignored, nothing changes.
  const unknown = await hook({ event: 'charge.success', data: { id: 4, reference: 'SF-NOT-OURS-1', amount: 1500000, currency: 'NGN', status: 'success', domain: 'live' } });
  assert.equal(unknown.body.outcome, 'ignored');
  const after = await orderOf(o.reference);
  assert.equal(after.payment_status, 'pending');
  assert.equal(await purchases(o.id), 0);
  assert.equal((await one('SELECT count(*)::int AS n FROM enrolments WHERE order_id = $1', [o.id])).n, 0);
});

test('Paystack\'s signed confirmation marks it Paid once, enrols the customer once and sends Purchase once', async () => {
  const o = await one("SELECT * FROM orders WHERE business_id = $1 AND payment_method = 'paystack' ORDER BY id LIMIT 1", [hub.id]);
  const event = { event: 'charge.success', data: { id: 9000, reference: `${o.reference}-1`, amount: 1500000, currency: 'NGN', status: 'success', domain: 'live' } };
  const r = await hook(event);
  assert.equal(r.body.outcome, 'paid');
  assert.equal((await hook(event)).body.duplicate, true);
  // A second, different delivery for the same payment (e.g. after a verify) changes nothing either.
  ps.tx[`${o.reference}-1`].status = 'success';
  await request(app).get(`/pay/paystack/return?o=${o.reference}&t=${o.access_token}`);
  const paid = await orderOf(o.reference);
  assert.equal(paid.payment_status, 'paid');
  const { rows: e } = await pool.query('SELECT business_id, product_code, status, email FROM enrolments WHERE order_id = $1', [o.id]);
  assert.deepEqual(e.map((x) => [Number(x.business_id), x.product_code, x.status, x.email]), [[hub.id, 'meta-ads-mastery', 'active', 'chioma@example.com']]);
  assert.equal((await one("SELECT count(*)::int AS n FROM order_status_history WHERE order_id = $1 AND kind = 'payment' AND to_status = 'paid'", [o.id])).n, 1);
  assert.match((await one("SELECT note FROM order_status_history WHERE order_id = $1 AND to_status = 'paid'", [o.id])).note, /Paystack 9000: ₦15,000\.00 NGN confirmed by Paystack webhook/);
  // Purchase: once, ₦15,000, after the verified payment.
  await new Promise((res) => setTimeout(res, 200));
  assert.equal(await purchases(o.id), 1);
  const sent = meta.calls.filter((c) => c.body.data?.[0]?.event_name === 'Purchase');
  assert.equal(sent.length, 1);
  assert.deepEqual([sent[0].body.data[0].custom_data.value, sent[0].body.data[0].custom_data.currency], [15000, 'NGN']);
  // Confirmation page.
  const page = await request(app).get(`/o/${o.reference}?t=${o.access_token}`).expect(200);
  assert.match(page.text, /Paid<\/strong> with Paystack/);
  assert.match(page.text, /enrolment is confirmed/);
});

test('verification on the customer\'s return works without the webhook; the owner cannot override a Paystack status', async () => {
  const r = await enrol({ name: 'Tunde Bakare', phone: '08029998888', email: 'tunde@example.com' });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const o = await orderOf(r.body.reference);
  ps.tx[`${o.reference}-1`].status = 'success';
  await request(app).get(`/pay/paystack/return?o=${o.reference}&t=${o.access_token}`).expect(302);
  assert.equal((await orderOf(o.reference)).payment_status, 'paid');
  assert.equal((await one("SELECT count(*)::int AS n FROM enrolments WHERE order_id = $1 AND status = 'active'", [o.id])).n, 1);
  const _csrf = await csrfToken(hubOwner, `/businesses/${hub.id}/orders/${o.id}`);
  const manual = await hubOwner.post(`/businesses/${hub.id}/orders/${o.id}/status`).type('form').send({ _csrf, kind: 'payment', status: 'unpaid' });
  assert.equal(manual.status, 409);
  assert.equal((await orderOf(o.reference)).payment_status, 'paid');
});

test('a missed webhook is caught by the background check (still only with Paystack\'s own answer)', async () => {
  const r = await enrol({ name: 'Bisi Ade', phone: '08027776666', email: 'bisi@example.com' });
  const o = await orderOf(r.body.reference);
  await pool.query("UPDATE payment_transactions SET created_at = now() - interval '20 minutes' WHERE order_id = $1", [o.id]);
  await reconcilePayments(pool, config, {});
  assert.equal((await orderOf(o.reference)).payment_status, 'pending', 'still ongoing at Paystack');
  ps.tx[`${o.reference}-1`].status = 'success';
  await reconcilePayments(pool, config, {});
  assert.equal((await orderOf(o.reference)).payment_status, 'paid');
  assert.equal((await one('SELECT count(*)::int AS n FROM enrolments WHERE order_id = $1', [o.id])).n, 1);
});

test('a refund confirmed by Paystack revokes access', async () => {
  const o = await one("SELECT * FROM orders WHERE customer_name = 'Bisi Ade'");
  const tx = ps.tx[`${o.reference}-1`];
  const r = await hook({ event: 'refund.processed', data: { id: 77, amount: 1500000, transaction: { id: tx.id, reference: tx.reference } } });
  assert.equal(r.body.outcome, 'refunded');
  assert.equal((await orderOf(o.reference)).payment_status, 'refunded');
  assert.equal((await one('SELECT status FROM enrolments WHERE order_id = $1', [o.id])).status, 'revoked');
});

test('with a TEST key, real customers cannot pay (no Paid by test money); test orders can', async () => {
  config.payments.paystackOrders.mode = 'test';
  try {
    const real = await enrol({ name: 'Real Customer', phone: '08020001111', email: 'real@example.com' });
    assert.equal(real.status, 409);
    assert.equal(real.body.error, 'GATEWAY_UNAVAILABLE');
    const t = await enrol({ name: 'TEST ORDER Ada', phone: '08020002222', email: 'ada@example.com' });
    assert.equal(t.status, 201, JSON.stringify(t.body));
    assert.equal((await orderOf(t.body.reference)).is_test, true);
  } finally { config.payments.paystackOrders.mode = 'live'; }
});

test('a training is never ordered without payment; an unpaid order waits: no Purchase, no access, until paid (or the owner marks it Paid)', async () => {
  // Payment on delivery / no payment: refused, nothing saved (no unpaid order, no confirmation).
  const before = (await one('SELECT count(*)::int AS n FROM orders WHERE business_id = $1', [hub.id])).n;
  const cod = await enrol({ name: 'Emeka Obi', phone: '08021113333', email: 'emeka@example.com' }, { paymentMethod: 'cod' });
  assert.equal(cod.status, 409);
  assert.equal(cod.body.error, 'PAYMENT_REQUIRED');
  assert.equal((await one('SELECT count(*)::int AS n FROM orders WHERE business_id = $1', [hub.id])).n, before);
  // A Paystack order not paid (yet): the owner can still mark it Paid after a bank transfer they checked.
  const r = await enrol({ name: 'Emeka Obi', phone: '08021113333', email: 'emeka@example.com' });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const o = await orderOf(r.body.reference);
  assert.equal(o.payment_status, 'pending');
  await new Promise((res) => setTimeout(res, 100));
  assert.equal(await purchases(o.id), 0, 'purchase only on payment');
  assert.equal((await one('SELECT count(*)::int AS n FROM enrolments WHERE order_id = $1', [o.id])).n, 0);
  // Its payment status is Paystack's alone: the owner cannot mark it Paid by hand.
  const _csrf = await csrfToken(hubOwner, `/businesses/${hub.id}/orders/${o.id}`);
  await hubOwner.post(`/businesses/${hub.id}/orders/${o.id}/status`).type('form').send({ _csrf, kind: 'payment', status: 'paid' }).expect(409);
  assert.equal((await orderOf(r.body.reference)).payment_status, 'pending');
  assert.equal((await one('SELECT count(*)::int AS n FROM enrolments WHERE order_id = $1', [o.id])).n, 0);
  // Paystack's verified confirmation: Paid and enrolled.
  const paid = await hook({ event: 'charge.success', data: { id: 9100, reference: `${o.reference}-1`, amount: 1500000, currency: 'NGN', status: 'success', domain: 'live' } });
  assert.equal(paid.body.outcome, 'paid');
  assert.equal((await one("SELECT count(*)::int AS n FROM enrolments WHERE order_id = $1 AND status = 'active'", [o.id])).n, 1);
});

test('the Hub dashboard: Training totals and sales by programme, orders filtered by training, order details', async () => {
  const t = await hubOwner.get(`/businesses/${hub.id}/training`).expect(200);
  // Orders (test order excluded): Chioma, Tunde, Bisi (refunded), Emeka = 4; paid: Chioma, Tunde, Emeka = 3.
  assert.match(t.text, /data-total-orders>4</);
  assert.match(t.text, /data-paid-orders>3</);
  assert.match(t.text, /data-revenue>₦45,000/);
  assert.match(t.text, /data-product="ai-content-creation-monetisation"/);
  assert.match(t.text, /data-product="whatsapp-business-sales-mastery"/);
  assert.match(t.text, /Chioma Okafor/);
  for (const period of ['daily', 'weekly', 'monthly']) await hubOwner.get(`/businesses/${hub.id}/training?period=${period}`).expect(200);
  // Navigation shows Training for the Hub.
  assert.match(t.text, /href="\/businesses\/\d+\/training"/);
  const list = await hubOwner.get(`/businesses/${hub.id}/orders?product=meta-ads-mastery&payment=paid`).expect(200);
  assert.match(list.text, /Chioma Okafor/);
  assert.doesNotMatch(list.text, /Bisi Ade/);
  const o = await one("SELECT * FROM orders WHERE customer_name = 'Chioma Okafor'");
  const d = await hubOwner.get(`/businesses/${hub.id}/orders/${o.id}`).expect(200);
  for (const text of ['Chioma Okafor', o.phone, 'chioma@example.com', 'Facebook &amp; Instagram Ads Mastery', o.reference, `${o.reference}-1`, 'Paystack', 'Enrolled']) assert.ok(d.text.includes(text), text);
});

test('isolation: Larose sees none of the Hub\'s orders, enrolments or sales, by any URL; the Hub sees none of Larose\'s', async () => {
  const o = await one("SELECT * FROM orders WHERE customer_name = 'Chioma Okafor'");
  for (const url of [`/businesses/${hub.id}/training`, `/businesses/${hub.id}/orders`, `/businesses/${hub.id}/orders/${o.id}`, `/businesses/${hub.id}/orders?product=meta-ads-mastery`]) {
    const r = await laroseOwner.get(url);
    assert.ok([403, 404].includes(r.status), `${url} → ${r.status}`);
    assert.doesNotMatch(r.text, /Chioma/);
  }
  // Larose's own workspace, with the Hub's order ID: not found; its own lists hold only its own order.
  assert.equal((await laroseOwner.get(`/businesses/${larose.id}/orders/${o.id}`)).status, 404);
  const own = await laroseOwner.get(`/businesses/${larose.id}/orders?product=meta-ads-mastery`).expect(200);
  assert.doesNotMatch(own.text, /Chioma/);
  const tr = await laroseOwner.get(`/businesses/${larose.id}/training`).expect(200);
  assert.doesNotMatch(tr.text, /Chioma|Facebook &amp; Instagram/);
  assert.doesNotMatch(tr.text, /href="\/businesses\/\d+\/training"[^>]*>[^<]*<[^>]*>[^<]*Training/, 'no Training menu for a business without a training page');
  // The Hub's owner cannot open Larose's order inside the Hub.
  assert.equal((await hubOwner.get(`/businesses/${hub.id}/orders/${laroseOrderId}`)).status, 404);
  // Database guard: an enrolment cannot point at another business's order.
  await assert.rejects(pool.query("INSERT INTO enrolments (business_id, order_id, product_code, product_name, customer_name, phone, access_token) VALUES ($1, $2, 'x', 'x', 'x', '1', 'tok-cross-business-000000')", [hub.id, laroseOrderId]), /cross-business reference refused/);
});
