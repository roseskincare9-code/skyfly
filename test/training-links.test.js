// ScaleForge Business Hub: the Meta Ads training paid on the owner's OWN Paystack payment link
// (https://paystack.shop/pay/nuohd66fo4, ₦15,000), against a stand-in Paystack that behaves like the real API.
// The order is saved in Skyfly first; the customer is sent to the link; the payment becomes Paid ONLY when Paystack
// confirms it (signed webhook, Skyfly's own verify on return, or Skyfly reading the recent payments), with the link,
// exact amount, currency, mode and the customer's email matching. One payment pays one order, once. Other payments
// on the same Paystack account (Larose's sales) are ignored and nothing about them is stored. A payment on the
// link that fits no order is kept for the owner to review, in the Hub only.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createHmac, randomBytes } from 'node:crypto';
import path from 'node:path';
import request from 'supertest';
import { setup, resetDatabase, csrfToken, signUp, openClientSignup, addTrackingPixel } from './helpers.js';
import { installPackagedPage } from '../src/services/packagedPages.js';
import { ensureScaleForgeHub } from '../src/services/setup.js';
import { reconcilePayments } from '../src/services/payments.js';
import { reconcilePaystackLinks, identifyLink, matchLinkPayment, paystackSetupReport } from '../src/services/paystackOrders.js';
import { encrypt } from '../src/lib/secrets.js';
import { clearOriginCache } from '../src/lib/origins.js';

const SECRET = 'sk_live_scaleforge_hub_links_test_only';
const LINK = 'https://paystack.shop/pay/nuohd66fo4';
const ps = { tx: {}, calls: [] };
const meta = { calls: [] };
const mock = createServer(async (req, res) => {
  let raw = ''; for await (const c of req) raw += c;
  const u = new URL(req.url, 'http://x'); const p = u.pathname;
  const send = (o, s = 200) => { res.writeHead(s, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
  if (p.startsWith('/meta/')) { meta.calls.push({ url: req.url, body: JSON.parse(raw || '{}') }); return send({ events_received: 1 }); }
  ps.calls.push({ method: req.method, path: p, query: u.search });
  if (req.headers.authorization !== `Bearer ${SECRET}`) return send({ status: false, message: 'Invalid key' }, 401);
  const v = /^\/transaction\/verify\/(.+)$/.exec(p);
  if (v) { const t = ps.tx[decodeURIComponent(v[1])]; return t ? send({ status: true, data: t }) : send({ status: false, message: 'Transaction reference not found' }, 400); }
  if (p === '/transaction' && req.method === 'GET') return send({ status: true, data: Object.values(ps.tx).filter((t) => t.status === 'success') });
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
let hub; let larose; let hubOwner; let laroseOwner; let laroseOrderId; let laroseProductId;

const one = async (q, p = []) => (await pool.query(q, p)).rows[0];
const hook = (event, secret = SECRET) => {
  const body = JSON.stringify(event);
  return request(app).post('/webhooks/paystack/orders').set('Content-Type', 'application/json')
    .set('x-paystack-signature', createHmac('sha512', secret).update(body).digest('hex')).send(body);
};
let n = 0;
const enrol = (customer = {}) => request(app).post('/api/public/orders').set('Origin', 'http://pages.test').send({
  landingPage: 'meta-ads-mastery', idempotencyKey: `link-order-${String(++n).padStart(12, '0')}`,
  customer: { name: 'Chioma Okafor', phone: '08031234567', email: 'chioma@example.com', ...customer },
  items: [{ product: 'meta-ads-mastery', quantity: 1 }], paymentMethod: 'paystack',
  attribution: { pageUrl: 'http://pages.test/meta-ads-mastery/?utm_source=facebook', utm_source: 'facebook' },
});
const orderOf = (ref) => one('SELECT * FROM orders WHERE reference = $1', [ref]);
const purchases = (orderId) => one("SELECT count(*)::int AS n FROM conversion_events WHERE order_id = $1 AND event_name = 'Purchase'", [orderId]).then((r) => r.n);
const enrolled = (orderId) => one("SELECT count(*)::int AS n FROM enrolments WHERE order_id = $1 AND status = 'active'", [orderId]).then((r) => r.n);
const stored = (ref) => one('SELECT * FROM paystack_link_payments WHERE reference = $1', [ref]);
// A payment as Paystack records it. On a payment page, Paystack keeps the page's address in metadata.referrer.
let txn = 0;
const pay = ({ email = 'chioma@example.com', amount = 1500000, referrer = `${LINK}`, domain = 'live', status = 'success', first = 'Chioma', last = 'Okafor', phone = null, ...extra } = {}) => {
  const id = 7700000 + (++txn);
  const t = { id, reference: `T${id}abc`, amount, currency: 'NGN', status, domain, paid_at: new Date().toISOString(),
    metadata: referrer ? { referrer } : '', customer: { email, first_name: first, last_name: last, phone }, gateway_response: 'Successful', ...extra };
  ps.tx[t.reference] = t;
  return t;
};

before(async () => {
  await resetDatabase(pool);
  await openClientSignup(pool);
  hubOwner = await signUp(app, { name: 'Platform owner', email: 'laroseskincare3@gmail.com' });
  await pool.query("UPDATE users SET is_platform_admin = true WHERE email = 'laroseskincare3@gmail.com'");
  laroseOwner = await signUp(app, { name: 'Larose owner', email: 'owner@larose.test', business: 'Larose Natural Skincare Nigeria' });
  larose = await one("SELECT id, slug FROM businesses WHERE name = 'Larose Natural Skincare Nigeria'");
  hub = await one('SELECT id FROM businesses WHERE id = $1', [(await ensureScaleForgeHub(pool, quiet)).businessId]);
  // Larose: a page, a product and an order of its own, for the isolation checks.
  const { rows: [lp] } = await pool.query("INSERT INTO landing_pages (business_id, name, slug, status, order_destination, url) VALUES ($1, 'Larose page', 'larose-page', 'active', 'checkout', 'https://larose.test/') RETURNING id", [larose.id]);
  const { rows: [pr] } = await pool.query("INSERT INTO products (business_id, code, name, price_minor) VALUES ($1, 'glow', 'Glow set', 1500000) RETURNING id", [larose.id]);
  laroseProductId = pr.id;
  await pool.query('INSERT INTO landing_page_products (landing_page_id, product_id) VALUES ($1, $2)', [lp.id, pr.id]);
  const lo = await request(app).post('/api/public/orders').set('Origin', 'https://larose.test').send({
    landingPage: 'larose-page', idempotencyKey: 'larose-order-0000000001', customer: { name: 'Ngozi Eze', phone: '08035550000', email: 'chioma@example.com', address: '4 Awolowo Road, Ikoyi' }, items: [{ product: 'glow', quantity: 1 }] });
  assert.equal(lo.status, 201, JSON.stringify(lo.body));
  laroseOrderId = (await orderOf(lo.body.reference)).id;
  const r = await installPackagedPage(pool, { publicBaseUrl: 'http://skyfly.test', pagesBaseUrl: 'http://pages.test' }, PKG, { log: quiet });
  assert.equal(r.status, 'published', JSON.stringify(r));
  clearOriginCache();
  await addTrackingPixel(pool, hub.id, { pixelId: '111122223333', serverPurchase: true, tokenEnc: encrypt(encryptionKey, 'TOKEN-hub-xxxxxxxxxxxxxxxxxxxx') });
});
after(async () => { app.close(); mock.close(); await pool.end(); });

test('the Meta Ads training uses the owner\'s ₦15,000 link: the checkout says so, and the customer is sent to it after the order is saved', async () => {
  const p = await one("SELECT payment_link, price_minor FROM products WHERE business_id = $1 AND code = 'meta-ads-mastery'", [hub.id]);
  assert.deepEqual([p.payment_link, Number(p.price_minor)], [LINK, 1500000]);
  const cat = (await request(app).get('/api/public/pages/meta-ads-mastery/catalog').expect(200)).body;
  assert.deepEqual(cat.paystack, { currency: 'NGN', links: ['meta-ads-mastery'] });
  const r = await enrol();
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.equal(r.body.payment.redirectUrl, LINK);
  const o = await orderOf(r.body.reference);
  assert.deepEqual([Number(o.business_id), o.payment_method, o.payment_status], [hub.id, 'paystack', 'pending']);
  const t = await one('SELECT provider_ref, status, amount_minor, account_id FROM payment_transactions WHERE order_id = $1', [o.id]);
  assert.deepEqual([t.provider_ref, t.status, Number(t.amount_minor), t.account_id], [`link:${o.reference}-1`, 'pending', 1500000, 'live']);
  // No payment was opened through the API, nothing is paid, nobody is enrolled.
  assert.equal(ps.calls.filter((c) => c.path === '/transaction/initialize').length, 0);
  assert.equal(await enrolled(o.id), 0);
  assert.equal(await purchases(o.id), 0);
  // "Pay now" on the confirmation page sends the customer to the same link (a new attempt).
  const again = await request(app).post(`/o/${o.reference}/pay`).type('form').send({ t: o.access_token });
  assert.equal(again.status, 303);
  assert.equal(again.headers.location, LINK);
});

test('other payments on the same Paystack account are ignored and not stored: wrong link, wrong amount, a forged webhook', async () => {
  const o = await one("SELECT * FROM orders WHERE business_id = $1 ORDER BY id LIMIT 1", [hub.id]);
  // A Larose skincare sale on another payment page, different amount: ignored, nothing kept.
  const skincare = pay({ email: 'buyer@example.com', amount: 2350000, referrer: 'https://paystack.shop/pay/larose-glow' });
  assert.equal((await hook({ event: 'charge.success', data: skincare })).body.outcome, 'ignored');
  assert.equal(await stored(skincare.reference), undefined);
  // ₦100 on the training link (the old "any amount" link would allow it): not Paid, not kept.
  const short = pay({ amount: 10000 });
  assert.equal((await hook({ event: 'charge.success', data: short })).body.outcome, 'ignored');
  // ₦15,000 on another page by someone else: ignored.
  const other = pay({ email: 'someone@example.com', referrer: 'https://paystack.shop/pay/larose-bundle' });
  assert.equal((await hook({ event: 'charge.success', data: other })).body.outcome, 'ignored');
  assert.equal(await stored(other.reference), undefined);
  // The right payment, signed with the wrong key: refused.
  const forged = pay();
  assert.equal((await hook({ event: 'charge.success', data: forged }, 'sk_live_someone_else')).status, 401);
  delete ps.tx[forged.reference];
  // A payment Paystack has not completed ("abandoned"): nothing.
  const abandoned = pay({ status: 'abandoned' });
  const back = await request(app).get(`/pay/paystack/link-return?reference=${abandoned.reference}`).expect(200);
  assert.match(back.text, /Payment received|enrolment is confirmed by email/);
  delete ps.tx[abandoned.reference];
  assert.equal((await orderOf(o.reference)).payment_status, 'pending');
  assert.equal(await enrolled(o.id), 0);
  assert.equal((await one('SELECT count(*)::int AS n FROM paystack_link_payments')).n, 0);
});

test('Paystack\'s signed confirmation of the link payment marks the order Paid once, enrols once, sends Purchase once', async () => {
  const o = await one("SELECT * FROM orders WHERE business_id = $1 ORDER BY id LIMIT 1", [hub.id]);
  // The customer typed their email with capitals on Paystack: still the same customer.
  const t = pay({ email: 'Chioma@Example.com' });
  const r = await hook({ event: 'charge.success', data: t });
  assert.equal(r.body.outcome, 'paid', JSON.stringify(r.body));
  assert.equal((await hook({ event: 'charge.success', data: t })).body.duplicate, true);
  const paid = await orderOf(o.reference);
  assert.equal(paid.payment_status, 'paid');
  assert.equal(await enrolled(o.id), 1);
  const tx = await one("SELECT provider_ref, provider_payment_id, status FROM payment_transactions WHERE order_id = $1 AND status = 'succeeded'", [o.id]);
  assert.deepEqual([tx.provider_ref, tx.provider_payment_id], [t.reference, String(t.id)]);
  const s = await stored(t.reference);
  assert.deepEqual([s.outcome, Number(s.order_id), s.product_code, s.link_slug, Number(s.business_id)], ['matched', Number(o.id), 'meta-ads-mastery', 'nuohd66fo4', hub.id]);
  assert.match((await one("SELECT note FROM order_status_history WHERE order_id = $1 AND to_status = 'paid'", [o.id])).note, /₦15,000\.00 NGN confirmed by Paystack webhook \(signature verified\), payment link nuohd66fo4/);
  await new Promise((res) => setTimeout(res, 200));
  assert.equal(await purchases(o.id), 1);
  // Paystack sends the customer back with ?reference=…: Skyfly checks it and shows the order (no second Paid).
  const back = await request(app).get(`/pay/paystack/link-return?reference=${t.reference}`);
  assert.equal(back.status, 302);
  assert.equal(back.headers.location, `/o/${o.reference}?t=${o.access_token}`);
  const page = await request(app).get(back.headers.location).expect(200);
  assert.match(page.text, /Your enrolment is confirmed/);
  assert.equal((await one("SELECT count(*)::int AS n FROM order_status_history WHERE order_id = $1 AND to_status = 'paid'", [o.id])).n, 1);
  assert.equal(await purchases(o.id), 1);
  // The same payment can never pay a second order by the same customer.
  const second = await enrol();
  const o2 = await orderOf(second.body.reference);
  await reconcilePaystackLinks(pool, config, { force: true });
  await request(app).get(`/pay/paystack/link-return?reference=${t.reference}`);
  assert.equal((await orderOf(o2.reference)).payment_status, 'pending');
  assert.equal(await enrolled(o2.id), 0);
  await pool.query("UPDATE orders SET status = 'cancelled' WHERE id = $1", [o2.id]);
});

test('webhook missed and tab closed: Skyfly finds the payment in Paystack\'s recent payments; the return page alone also works', async () => {
  // Missed webhook: only the periodic check sees it.
  const a = await enrol({ name: 'Bola Ade', email: 'bola@example.com', phone: '08030000001' });
  const oa = await orderOf(a.body.reference);
  const ta = pay({ email: 'bola@example.com', first: 'Bola', last: 'Ade' });
  const out = await reconcilePayments(pool, config, {});
  assert.ok(out.some((x) => x.ref === ta.reference && x.outcome === 'paid'), JSON.stringify(out));
  assert.equal((await orderOf(oa.reference)).payment_status, 'paid');
  assert.equal(await enrolled(oa.id), 1);
  // Return page only (no webhook yet): Skyfly verifies with Paystack and matches.
  const b = await enrol({ name: 'Tunde Bello', email: 'tunde@example.com', phone: '08030000002' });
  const ob = await orderOf(b.body.reference);
  const tb = pay({ email: 'tunde@example.com', first: 'Tunde', last: 'Bello' });
  const back = await request(app).get(`/pay/paystack/link-return?reference=${tb.reference}`);
  assert.equal(back.headers.location, `/o/${ob.reference}?t=${ob.access_token}`);
  assert.equal((await orderOf(ob.reference)).payment_status, 'paid');
  // Then the webhook arrives: applied once only.
  assert.equal((await hook({ event: 'charge.success', data: tb })).body.outcome, 'already_paid');
  assert.equal((await one("SELECT count(*)::int AS n FROM order_status_history WHERE order_id = $1 AND to_status = 'paid'", [ob.id])).n, 1);
});

test('when Paystack\'s record does not show the link, the order still matches by training price and email, never another price', async () => {
  const c = await enrol({ name: 'Ada Obi', email: 'ada@example.com', phone: '08030000003' });
  const oc = await orderOf(c.body.reference);
  const wrong = pay({ email: 'ada@example.com', amount: 750000, referrer: null });
  assert.equal((await hook({ event: 'charge.success', data: wrong })).body.outcome, 'ignored');
  assert.equal((await orderOf(oc.reference)).payment_status, 'pending');
  const t = pay({ email: 'ada@example.com', referrer: null });
  assert.equal((await hook({ event: 'charge.success', data: t })).body.outcome, 'paid');
  assert.equal(await enrolled(oc.id), 1);
});

test('a test-mode payment never pays a live order', async () => {
  const d = await enrol({ name: 'Emeka Eze', email: 'emeka@example.com', phone: '08030000004' });
  const od = await orderOf(d.body.reference);
  const t = pay({ email: 'emeka@example.com', domain: 'test' });
  await hook({ event: 'charge.success', data: t });
  assert.equal((await orderOf(od.reference)).payment_status, 'pending');
  assert.equal(await enrolled(od.id), 0);
  await pool.query("UPDATE orders SET status = 'cancelled' WHERE id = $1", [od.id]);
});

test('paid on the link with no Skyfly order (or another email): kept for the Hub owner to review, nobody enrolled, Larose never sees it', async () => {
  const t = pay({ email: 'direct@example.com', first: 'Direct', last: 'Buyer' });
  assert.equal((await hook({ event: 'charge.success', data: t })).body.outcome, 'unmatched_link_payment');
  const s = await stored(t.reference);
  assert.deepEqual([Number(s.business_id), s.outcome, s.order_id, s.email, s.customer_name, Number(s.amount_minor)], [hub.id, 'unmatched', null, 'direct@example.com', 'Direct Buyer', 1500000]);
  assert.equal((await one("SELECT count(*)::int AS n FROM enrolments WHERE email = 'direct@example.com'")).n, 0);
  const back = await request(app).get(`/pay/paystack/link-return?reference=${t.reference}`).expect(200);
  assert.match(back.text, /could not link it to your enrolment form automatically/);
  const page = await hubOwner.get(`/businesses/${hub.id}/training`).expect(200);
  assert.match(page.text, /Paystack payments to review/);
  assert.ok(page.text.includes('direct@example.com') && page.text.includes(t.reference));
  assert.match(page.text, /Paid on Paystack link paystack\.shop\/pay\/nuohd66fo4/);
  for (const url of [`/businesses/${hub.id}/training`, `/businesses/${larose.id}/training`]) {
    const r = await laroseOwner.get(url);
    assert.doesNotMatch(r.text, /direct@example\.com/);
  }
  // Database guard: a link payment cannot point at another business's order.
  await assert.rejects(pool.query('UPDATE paystack_link_payments SET order_id = $2 WHERE reference = $1', [t.reference, laroseOrderId]), /cross-business reference refused/);
  // Larose's own ₦15,000 order by the same email is never paid by a Hub link payment.
  assert.notEqual((await one('SELECT payment_status FROM orders WHERE id = $1', [laroseOrderId])).payment_status, 'paid');
});

test('a refund confirmed by Paystack revokes access', async () => {
  const s = await one("SELECT * FROM paystack_link_payments WHERE outcome = 'matched' ORDER BY id LIMIT 1");
  const r = await hook({ event: 'refund.processed', data: { id: 551, amount: 1500000, transaction: { id: Number(s.paystack_id), reference: s.reference } } });
  assert.equal(r.body.outcome, 'refunded');
  assert.equal((await one('SELECT payment_status FROM orders WHERE id = $1', [s.order_id])).payment_status, 'refunded');
  assert.equal(await enrolled(s.order_id), 0);
});

test('only the Hub can set a product\'s Paystack link, and only a real Paystack payment page address', async () => {
  const pid = (await one("SELECT id FROM products WHERE business_id = $1 AND code = 'whatsapp-business-sales-mastery'", [hub.id])).id;
  const form = await hubOwner.get(`/businesses/${hub.id}/products`).expect(200);
  assert.match(form.text, /data-payment-link/);
  const base = { name: 'WhatsApp Business & Sales Mastery', price: '7500', sort_order: '2', active: 'on' };
  let _csrf = await csrfToken(hubOwner, `/businesses/${hub.id}/products`);
  const bad = await hubOwner.post(`/businesses/${hub.id}/products/${pid}`).type('form').send({ _csrf, ...base, payment_link: 'https://evil.example/pay/x' });
  assert.equal(bad.status, 400);
  _csrf = await csrfToken(hubOwner, `/businesses/${hub.id}/products`);
  await hubOwner.post(`/businesses/${hub.id}/products/${pid}`).type('form').send({ _csrf, ...base, payment_link: 'https://paystack.shop/pay/whatsapp-sales/' }).expect(302);
  assert.equal((await one('SELECT payment_link FROM products WHERE id = $1', [pid])).payment_link, 'https://paystack.shop/pay/whatsapp-sales');
  // Larose: no field, and a posted link is ignored.
  const lform = await laroseOwner.get(`/businesses/${larose.id}/products`).expect(200);
  assert.doesNotMatch(lform.text, /data-payment-link/);
  _csrf = await csrfToken(laroseOwner, `/businesses/${larose.id}/products`);
  await laroseOwner.post(`/businesses/${larose.id}/products/${laroseProductId}`).type('form').send({ _csrf, name: 'Glow set', price: '15000', sort_order: '0', active: 'on', payment_link: LINK }).expect(302);
  assert.equal((await one('SELECT payment_link FROM products WHERE id = $1', [laroseProductId])).payment_link, null);
});

test('identifyLink: the slug must match exactly (no prefix match)', () => {
  const links = [{ code: 'a', slug: 'nuohd66fo4' }];
  assert.equal(identifyLink({ metadata: { referrer: 'https://paystack.shop/pay/nuohd66fo4' } }, links)?.code, 'a');
  assert.equal(identifyLink({ metadata: { referrer: 'https://paystack.com/pay/nuohd66fo4,https://getskyfly.com/' } }, links)?.code, 'a');
  assert.equal(identifyLink({ metadata: { referrer: 'https://paystack.shop/pay/nuohd66fo4-copy' } }, links), null);
  assert.equal(identifyLink({ metadata: '' }, links), null);
});

// ---------- Final review: the two ₦7,500 trainings, duplicates, forged references, other businesses' payments
const AI = 'https://paystack.shop/pay/sf-ai-content';
const WA = 'https://paystack.shop/pay/sf-whatsapp-sales';
const sevenFive = (code, customer) => request(app).post('/api/public/orders').set('Origin', 'http://pages.test').send({
  landingPage: 'sf-trainings', idempotencyKey: `link-order-${String(++n).padStart(12, '0')}`,
  customer: { name: 'Kemi Adeyemi', phone: '08030000010', email: 'kemi@example.com', ...customer }, items: [{ product: code, quantity: 1 }], paymentMethod: 'paystack' });

test('review: each training has its own link; one link can never be set on two trainings', async () => {
  await pool.query("UPDATE products SET payment_link = $2 WHERE business_id = $1 AND code = 'ai-content-creation-monetisation'", [hub.id, AI]);
  await pool.query("UPDATE products SET payment_link = $2 WHERE business_id = $1 AND code = 'whatsapp-business-sales-mastery'", [hub.id, WA]);
  await assert.rejects(pool.query("UPDATE products SET payment_link = $2 WHERE business_id = $1 AND code = 'ai-content-creation-monetisation'", [hub.id, LINK]), /products_payment_link_unique/);
  const pid = (await one("SELECT id FROM products WHERE business_id = $1 AND code = 'ai-content-creation-monetisation'", [hub.id])).id;
  const _csrf = await csrfToken(hubOwner, `/businesses/${hub.id}/products`);
  const r = await hubOwner.post(`/businesses/${hub.id}/products/${pid}`).type('form').send({ _csrf, name: 'AI Content Creation & Monetisation Academy', price: '7500', sort_order: '1', active: 'on', payment_link: WA });
  assert.equal(r.status, 409);
  assert.match(r.text, /already used by another training/);
  assert.equal((await one('SELECT payment_link FROM products WHERE id = $1', [pid])).payment_link, AI);
  // A page selling both ₦7,500 trainings.
  const { rows: [lp] } = await pool.query("INSERT INTO landing_pages (business_id, name, slug, status, order_destination, url, digital, currency) VALUES ($1, 'Trainings', 'sf-trainings', 'active', 'checkout', 'http://pages.test/sf-trainings/', true, 'NGN') RETURNING id", [hub.id]);
  await pool.query("INSERT INTO landing_page_products (landing_page_id, product_id) SELECT $1, id FROM products WHERE business_id = $2 AND code IN ('ai-content-creation-monetisation', 'whatsapp-business-sales-mastery')", [lp.id, hub.id]);
  clearOriginCache();
  const report = await paystackSetupReport(pool, { ...config, publicBaseUrl: 'https://getskyfly.com' });
  assert.match(report[0], /key set \(live, ending …only\) \| Hub #\d+ \| subaccount check: not set \| payment links: .*meta-ads-mastery → nuohd66fo4 \(NGN 15000\)/);
  assert.match(report[1], /https:\/\/getskyfly\.com\/webhooks\/paystack\/orders.*https:\/\/getskyfly\.com\/pay\/paystack\/link-return/);
  assert.doesNotMatch(report.join(' '), new RegExp(SECRET));
});

test('review: the two ₦7,500 trainings are never confused: by link when Paystack shows it, never by guessing when it does not', async () => {
  const ai = await sevenFive('ai-content-creation-monetisation');
  assert.equal(ai.status, 201, JSON.stringify(ai.body));
  assert.equal(ai.body.payment.redirectUrl, AI);
  const wa = await sevenFive('whatsapp-business-sales-mastery');
  assert.equal(wa.body.payment.redirectUrl, WA);
  const oAi = await orderOf(ai.body.reference); const oWa = await orderOf(wa.body.reference);
  // ₦7,500 with no link in Paystack's record, two ₦7,500 trainings waiting: nobody enrolled, owner reviews.
  const unknown = pay({ email: 'kemi@example.com', amount: 750000, referrer: null });
  assert.equal((await hook({ event: 'charge.success', data: unknown })).body.outcome, 'ambiguous_link_payment');
  assert.deepEqual([(await orderOf(oAi.reference)).payment_status, (await orderOf(oWa.reference)).payment_status], ['pending', 'pending']);
  assert.equal((await stored(unknown.reference)).outcome, 'ambiguous');
  const page = await hubOwner.get(`/businesses/${hub.id}/training`).expect(200);
  assert.match(page.text, /Which training\? One of: (ai-content-creation-monetisation, whatsapp-business-sales-mastery|whatsapp-business-sales-mastery, ai-content-creation-monetisation)/);
  // Paid on the WhatsApp link: only the WhatsApp order is paid and enrolled.
  const viaWa = pay({ email: 'kemi@example.com', amount: 750000, referrer: WA });
  assert.equal((await hook({ event: 'charge.success', data: viaWa })).body.outcome, 'paid');
  assert.deepEqual([(await orderOf(oAi.reference)).payment_status, (await orderOf(oWa.reference)).payment_status], ['pending', 'paid']);
  assert.deepEqual((await pool.query('SELECT product_code FROM enrolments WHERE order_id = ANY($1)', [[oAi.id, oWa.id]])).rows.map((r) => r.product_code), ['whatsapp-business-sales-mastery']);
  // Now only the AI order waits: a ₦7,500 payment without the link fits exactly one training.
  const later = pay({ email: 'kemi@example.com', amount: 750000, referrer: null });
  assert.equal((await hook({ event: 'charge.success', data: later })).body.outcome, 'paid');
  assert.equal((await one('SELECT product_code FROM enrolments WHERE order_id = $1', [oAi.id])).product_code, 'ai-content-creation-monetisation');
  // Paid on the AI link for a WhatsApp-only customer: never paid as WhatsApp.
  const w2 = await sevenFive('whatsapp-business-sales-mastery', { email: 'sade@example.com', name: 'Sade Ojo', phone: '08030000011' });
  const crossed = pay({ email: 'sade@example.com', amount: 750000, referrer: AI });
  assert.equal((await hook({ event: 'charge.success', data: crossed })).body.outcome, 'unmatched_link_payment');
  assert.equal((await orderOf(w2.body.reference)).payment_status, 'pending');
});

test('review: paying twice never enrols twice; the second payment is kept for the owner (to refund)', async () => {
  const r = await enrol({ name: 'Femi Ola', email: 'femi@example.com', phone: '08030000012' });
  const o = await orderOf(r.body.reference);
  const first = pay({ email: 'femi@example.com' });
  assert.equal((await hook({ event: 'charge.success', data: first })).body.outcome, 'paid');
  const second = pay({ email: 'femi@example.com' });
  assert.equal((await hook({ event: 'charge.success', data: second })).body.outcome, 'unmatched_link_payment');
  await reconcilePaystackLinks(pool, config, { force: true });
  await request(app).get(`/pay/paystack/link-return?reference=${second.reference}`);
  assert.equal((await one("SELECT count(*)::int AS n FROM enrolments WHERE email = 'femi@example.com'")).n, 1);
  assert.equal((await one("SELECT count(*)::int AS n FROM order_status_history WHERE order_id = $1 AND to_status = 'paid'", [o.id])).n, 1);
  assert.equal((await stored(second.reference)).outcome, 'unmatched');
});

test('review: forged or unknown references and success-page visits give no access', async () => {
  const r = await enrol({ name: 'Ife Musa', email: 'ife@example.com', phone: '08030000013' });
  const o = await orderOf(r.body.reference);
  // A reference Paystack does not know, a malformed one, an unpaid one: nothing.
  for (const ref of ['T999999fake', '../../transaction', 'x', '']) {
    const res = await request(app).get(`/pay/paystack/link-return?reference=${encodeURIComponent(ref)}`);
    assert.ok([200, 302].includes(res.status));
    assert.ok(!res.headers.location, `no order shown for ${ref}`);
  }
  const unpaid = pay({ email: 'ife@example.com', status: 'abandoned' });
  await request(app).get(`/pay/paystack/link-return?reference=${unpaid.reference}`).expect(200);
  // The confirmation page and the return page of the order itself never mark it Paid.
  await request(app).get(`/o/${o.reference}?t=${o.access_token}`).expect(200);
  await request(app).get(`/pay/paystack/return?o=${o.reference}&t=${o.access_token}`);
  // A webhook body copied from a real payment but signed by someone else: refused.
  const real = pay({ email: 'ife@example.com' });
  assert.equal((await hook({ event: 'charge.success', data: real }, 'sk_live_forger')).status, 401);
  delete ps.tx[real.reference];
  assert.equal((await orderOf(o.reference)).payment_status, 'pending');
  assert.equal(await enrolled(o.id), 0);
  // A reference already used by another order cannot pay this one.
  const used = await one("SELECT reference FROM paystack_link_payments WHERE outcome = 'matched' ORDER BY id LIMIT 1");
  await request(app).get(`/pay/paystack/link-return?reference=${used.reference}`);
  assert.equal((await orderOf(o.reference)).payment_status, 'pending');
});

test('review: Larose payments on the same account are never counted (even same email and price); nothing about them is kept', async () => {
  // A Hub customer with a pending ₦15,000 order buys ₦15,000 of skincare from Larose on another payment page.
  const r = await enrol({ name: 'Ngozi Eze', email: 'ngozi@example.com', phone: '08030000014' });
  const o = await orderOf(r.body.reference);
  const skincare = pay({ email: 'ngozi@example.com', referrer: 'https://paystack.shop/pay/larose-glow-set' });
  // With the Hub's subaccount configured, the Larose payment (no subaccount) is ignored outright.
  const withSub = { ...config, payments: { ...config.payments, paystackOrders: { ...config.payments.paystackOrders, subaccount: 'ACCT_scaleforge' } } };
  assert.equal((await matchLinkPayment(pool, withSub, skincare, 'test')).outcome, 'ignored');
  assert.equal((await orderOf(o.reference)).payment_status, 'pending');
  // A payment into the Hub's subaccount on the Hub's link is matched.
  const hubPay = pay({ email: 'ngozi@example.com', subaccount: { subaccount_code: 'ACCT_scaleforge' } });
  assert.equal((await matchLinkPayment(pool, withSub, hubPay, 'test')).outcome, 'paid');
  // A Larose payment's webhook leaves no record at all (not even the delivery).
  const other = pay({ email: 'buyer2@example.com', amount: 990000, referrer: 'https://paystack.shop/pay/larose-serum' });
  assert.equal((await hook({ event: 'charge.success', data: other })).body.outcome, 'ignored');
  assert.equal((await one("SELECT count(*)::int AS n FROM payment_webhook_events WHERE event_id = $1", [`charge.success:${other.id}`])).n, 0);
  assert.equal(await stored(other.reference), undefined);
  assert.equal((await one("SELECT count(*)::int AS n FROM paystack_link_payments WHERE email LIKE 'buyer%'")).n, 0);
  // The 10-minute check over all recent payments: none of Larose's is matched or kept.
  const before = (await one('SELECT count(*)::int AS n FROM paystack_link_payments')).n;
  const out = await reconcilePaystackLinks(pool, config, { force: true });
  assert.ok(!out.some((x) => [skincare.reference, other.reference].includes(x.ref)), JSON.stringify(out));
  assert.equal((await one('SELECT count(*)::int AS n FROM paystack_link_payments')).n, before);
  // Larose's own order (same email as a Hub customer) is untouched.
  assert.notEqual((await one('SELECT payment_status FROM orders WHERE id = $1', [laroseOrderId])).payment_status, 'paid');
});

test('review: an order older than 48 hours is not paid by a new payment', async () => {
  const r = await enrol({ name: 'Old Order', email: 'old@example.com', phone: '08030000015' });
  const o = await orderOf(r.body.reference);
  await pool.query("UPDATE orders SET created_at = now() - interval '3 days' WHERE id = $1", [o.id]);
  const t = pay({ email: 'old@example.com' });
  assert.equal((await hook({ event: 'charge.success', data: t })).body.outcome, 'unmatched_link_payment');
  assert.equal((await orderOf(o.reference)).payment_status, 'pending');
});
