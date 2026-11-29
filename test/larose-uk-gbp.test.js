// The owner's UK page (landing-pages/install/larose-uk) inside the EXISTING Larose business (NGN): the page and
// its products are priced in GBP, orders are recorded in GBP, the business stays NGN, and money is never added
// up across currencies (dashboard, analytics, customers). The Stripe payment links and the page's own Meta Pixel
// are kept; version 2 changes only the storage-safe timer and the order step (Skyfly first, then Stripe).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, cpSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import request from 'supertest';
import { setup, resetDatabase, csrfToken } from './helpers.js';
import { installPackagedPage, applyConnect } from '../src/services/packagedPages.js';
import { hashPassword } from '../src/lib/passwords.js';
import { pagePixels, browserConfig } from '../src/services/pixels.js';

const SRC = path.resolve('landing-pages/install/larose-uk');
const { pool, app } = setup({ allowedOrigins: [] });
const quiet = { log: () => {}, error: () => {} };
const cfg = { publicBaseUrl: 'http://skyfly.test' };
let larose; let other; let pageId; let owner; let outsider; let ngPageId;

function packageFor(business) {
  const d = mkdtempSync(path.join(tmpdir(), 'pkg-uk-'));
  cpSync(SRC, d, { recursive: true });
  const m = JSON.parse(readFileSync(path.join(d, 'manifest.json'), 'utf8'));
  m.business = { ...m.business, id: business.id, slug: business.slug };
  writeFileSync(path.join(d, 'manifest.json'), JSON.stringify(m));
  return d;
}
async function signIn(email) {
  const agent = request.agent(app);
  const _csrf = await csrfToken(agent, '/login');
  await agent.post('/login').type('form').send({ _csrf, email, password: 'correct-horse-battery' }).expect(302);
  return agent;
}
const ukOrder = (key, extra = {}) => request(app).post('/api/public/orders').set('Origin', 'null').send({
  landingPage: 'larose-uk', idempotencyKey: key,
  customer: { name: 'Jane Smith', phone: '+447700900123', email: 'jane@example.co.uk', address: '10 Downing Street, London SW1A 2AA' },
  items: [{ product: 'uk-package-2', quantity: 1, unitPrice: 120 }], ...extra,
});

before(async () => {
  await resetDatabase(pool);
  const hash = await hashPassword('correct-horse-battery');
  const { rows: [u] } = await pool.query("INSERT INTO users (email, password_hash, name, email_verified_at) VALUES ('owner@larose.test', $1, 'Larose', now()) RETURNING id", [hash]);
  ({ rows: [larose] } = await pool.query("INSERT INTO businesses (owner_id, name, slug, currency, delivery_fee_minor, subscription_status) VALUES ($1, 'Larose Natural Skincare Nigeria', 'larose-nigeria', 'NGN', 300000, 'internal') RETURNING id, slug", [u.id]));
  await pool.query("INSERT INTO business_members (business_id, user_id, role) VALUES ($1, $2, 'owner')", [larose.id, u.id]);
  const { rows: [u2] } = await pool.query("INSERT INTO users (email, password_hash, name, email_verified_at) VALUES ('owner@other.test', $1, 'Other', now()) RETURNING id", [hash]);
  ({ rows: [other] } = await pool.query("INSERT INTO businesses (owner_id, name, slug, currency, subscription_status) VALUES ($1, 'Other Shop', 'other-shop', 'NGN', 'internal') RETURNING id, slug", [u2.id]));
  await pool.query("INSERT INTO business_members (business_id, user_id, role) VALUES ($1, $2, 'owner')", [other.id, u2.id]);
  // An existing Nigerian page, product and paid order (must stay exactly as they are).
  const { rows: [p] } = await pool.query("INSERT INTO products (business_id, code, name, price_minor) VALUES ($1, 'ng-package-1', 'NG Package 1', 2350000) RETURNING id", [larose.id]);
  const { rows: [lp] } = await pool.query("INSERT INTO landing_pages (business_id, name, slug, status) VALUES ($1, 'Larose Nigeria', 'larosenigeria', 'active') RETURNING id", [larose.id]);
  await pool.query('INSERT INTO landing_page_products (landing_page_id, product_id) VALUES ($1, $2)', [lp.id, p.id]);
  ngPageId = lp.id;
  await pool.query(`INSERT INTO tracking_pixels (business_id, platform, name, pixel_id, enabled, all_pages, events)
    VALUES ($1, 'meta', 'Main Meta pixel', '1357015185691765', true, true, ARRAY['PageView','ViewContent','InitiateCheckout','Lead','Purchase'])`, [larose.id]);
  await pool.query(`INSERT INTO orders (business_id, landing_page_id, reference, access_token, idempotency_key, request_fingerprint, customer_name, phone, address, currency, total_minor, status, payment_status, source)
    VALUES ($1, $2, 'LR-NGOLD01', 'tok', 'ng-old-order-0000000001', 'fp', 'Ada Obi', '+2348031234567', 'Lagos', 'NGN', 2650000, 'delivered', 'paid', 'web')`, [larose.id, lp.id]);
});
after(() => pool.end());

test('the shipped package targets business #2 "larose-nigeria" in GBP; version 2 changes only the timer and the order step', () => {
  const m = JSON.parse(readFileSync(path.join(SRC, 'manifest.json'), 'utf8'));
  assert.deepEqual([m.business.id, m.business.slug, m.business.currency], [2, 'larose-nigeria', undefined]);
  assert.deepEqual([m.page.slug, m.page.name, m.page.currency], ['larose-uk', 'Laros UK Campaign', 'GBP']);
  assert.deepEqual(m.products.map((p) => [p.code, p.price, p.currency]), [['uk-package-1', 75, 'GBP'], ['uk-package-2', 120, 'GBP']]);
  assert.deepEqual(m.pixels, [{ platform: 'meta', name: 'Laros UK pixel', pixelId: '1357015185691765', events: ['PageView', 'InitiateCheckout', 'Lead'] }]);
  assert.equal(m.page.purchaseOn, 'payment');
  const original = readFileSync(path.join(SRC, 'index.html'), 'utf8');
  const connected = applyConnect(original, m.connect);
  // The owner's Stripe payment links, prices, Meta Pixel, Google Sheet and WhatsApp number are all still there.
  for (const s of ['https://buy.stripe.com/bJe14mfCKcSl7xHbsc2cg02', 'https://buy.stripe.com/28E6oG2PY6tXg4d3ZK2cg03', "fbq('init','1357015185691765')",
    'https://sheetdb.io/api/v1/m111fq96ve953', 'const WA="447594801289"', '£75', '£120']) {
    assert.ok(original.includes(s) && connected.includes(s), s);
  }
  // Everything before the script is unchanged (design, text, images).
  const head = (s) => s.slice(0, s.indexOf('const WA="447594801289"'));
  assert.equal(head(connected), head(original));
  assert.match(connected, /\/api\/public\/orders/);
  assert.match(connected, /client_reference_id='\+encodeURIComponent\(ref\|\|/);
  assert.doesNotMatch(connected, /fbq\('track','Purchase'/);
});

test('installs into the existing Larose business: GBP page and products, NGN business and Nigerian order untouched, page-only pixel', async () => {
  const r = await installPackagedPage(pool, cfg, packageFor(larose), { log: quiet });
  assert.equal(r.status, 'published', JSON.stringify(r));
  assert.equal(r.url, 'http://skyfly.test/p/larose-uk/');
  pageId = r.pageId;
  const { rows: [page] } = await pool.query('SELECT business_id, name, currency, status FROM landing_pages WHERE id = $1', [pageId]);
  assert.deepEqual([page.business_id, page.name, page.currency, page.status], [larose.id, 'Laros UK Campaign', 'GBP', 'active']);
  const { rows: products } = await pool.query("SELECT code, price_minor, currency FROM products WHERE business_id = $1 AND code LIKE 'uk-%' ORDER BY code", [larose.id]);
  assert.deepEqual(products.map((p) => [p.code, Number(p.price_minor), p.currency]), [['uk-package-1', 7500, 'GBP'], ['uk-package-2', 12000, 'GBP']]);
  assert.equal((await pool.query('SELECT currency FROM businesses WHERE id = $1', [larose.id])).rows[0].currency, 'NGN');
  const { rows: [ng] } = await pool.query("SELECT currency, total_minor, status, payment_status FROM orders WHERE reference = 'LR-NGOLD01'");
  assert.deepEqual([ng.currency, Number(ng.total_minor), ng.status, ng.payment_status], ['NGN', 2650000, 'delivered', 'paid']);
  // The business's existing record of pixel 1357015185691765 is reused exactly as it is (no duplicate, nothing changed).
  const { rows: px } = await pool.query('SELECT pixel_id, all_pages, events, name FROM tracking_pixels WHERE business_id = $1', [larose.id]);
  assert.deepEqual(px.map((x) => [x.pixel_id, x.all_pages, x.events.join(','), x.name]), [['1357015185691765', true, 'PageView,ViewContent,InitiateCheckout,Lead,Purchase', 'Main Meta pixel']]);
  assert.equal((await pool.query('SELECT purchase_on_payment FROM landing_pages WHERE id = $1', [pageId])).rows[0].purchase_on_payment, true);
  // Served at /p/larose-uk/ with the page's images.
  const res = await request(app).get('/p/larose-uk/').expect(200);
  assert.match(res.text, /The Power Glow/);
  const img = res.text.match(/src="(images\/img-[^"]+)"/)[1];
  assert.equal((await request(app).get(`/p/larose-uk/${img}`)).status, 200);
  const cat = await request(app).get('/api/public/pages/larose-uk/catalog').expect(200);
  assert.equal(cat.body.currency, 'GBP');
  assert.deepEqual(cat.body.delivery, { fee: 0, freeFrom: null });
});

test('an order from the UK page is recorded in GBP (£120, no ₦ delivery fee), in Larose, from "Laros UK Campaign"', async () => {
  const r = await ukOrder('uk-order-000000000001');
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.deepEqual([r.body.currency, r.body.total], ['GBP', 120]);
  const { rows: [o] } = await pool.query(
    `SELECT o.business_id, o.currency, o.total_minor, o.delivery_fee_minor, o.customer_name, o.phone, o.email, o.address, o.status, o.payment_status, lp.name AS page,
            (SELECT json_agg(json_build_object('code', i.product_code, 'qty', i.quantity, 'unit', i.unit_price_minor)) FROM order_items i WHERE i.order_id = o.id) AS items
       FROM orders o JOIN landing_pages lp ON lp.id = o.landing_page_id WHERE o.reference = $1`, [r.body.reference]);
  assert.deepEqual([o.business_id, o.currency, Number(o.total_minor), Number(o.delivery_fee_minor), o.page], [larose.id, 'GBP', 12000, 0, 'Laros UK Campaign']);
  assert.deepEqual([o.customer_name, o.phone, o.email, o.address], ['Jane Smith', '+447700900123', 'jane@example.co.uk', '10 Downing Street, London SW1A 2AA']);
  assert.deepEqual([o.status, o.payment_status], ['pending', 'unpaid']);
  assert.deepEqual(o.items, [{ code: 'uk-package-2', qty: 1, unit: 12000 }]);
  // The same submission again: the same order, never a second one.
  const again = await ukOrder('uk-order-000000000001');
  assert.equal(again.body.reference, r.body.reference);
  // A ₦ price sent for a £ package is refused (prices come from Skyfly).
  const wrong = await ukOrder('uk-order-000000000002', { items: [{ product: 'uk-package-2', quantity: 1, unitPrice: 120000 }] });
  assert.equal(wrong.status, 409);
});

test('a ₦ product cannot be sold on the £ page; a £ product cannot be added to a ₦ page', async () => {
  await pool.query('INSERT INTO landing_page_products (landing_page_id, product_id) SELECT $1, id FROM products WHERE code = $2', [pageId, 'ng-package-1']);
  const r = await request(app).post('/api/public/orders').set('Origin', 'null').send({
    landingPage: 'larose-uk', idempotencyKey: 'uk-order-000000000003',
    customer: { name: 'Jane Smith', phone: '+447700900123', address: 'London' }, items: [{ product: 'ng-package-1', quantity: 1 }],
  });
  assert.equal(r.status, 400);
  assert.equal(r.body.error, 'UNKNOWN_PRODUCT');
  await pool.query("DELETE FROM landing_page_products WHERE landing_page_id = $1 AND product_id = (SELECT id FROM products WHERE code = 'ng-package-1')", [pageId]);

  owner = await signIn('owner@larose.test');
  const base = `/businesses/${larose.id}/landing-pages`;
  const { rows: [ngPage] } = await pool.query("SELECT id FROM landing_pages WHERE slug = 'larosenigeria'");
  const { rows: uk } = await pool.query("SELECT id FROM products WHERE code LIKE 'uk-%'");
  const _csrf = await csrfToken(owner, `${base}/${ngPage.id}`);
  const res = await owner.post(`${base}/${ngPage.id}`).type('form').send({ _csrf, name: 'Larose Nigeria', slug: 'larosenigeria', status: 'active', products: uk.map((p) => String(p.id)) });
  assert.equal(res.status, 302);
  assert.match(decodeURIComponent(res.headers.location), /priced in NGN, but "UK Package/);
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM landing_page_products lpp JOIN products p ON p.id = lpp.product_id WHERE lpp.landing_page_id = $1 AND p.currency = $2', [ngPage.id, 'GBP'])).rows[0].n, 0);
});

test('dashboard: ₦ totals are only ₦ orders; the £ order is shown on its own under "Other currencies"', async () => {
  await pool.query("UPDATE orders SET payment_status = 'paid' WHERE currency = 'GBP'");
  const page = await owner.get(`/businesses/${larose.id}`).expect(200);
  // Paid revenue in ₦ is the Nigerian order only (₦26,500), never ₦26,500 + 120 or + 12,000.
  assert.match(page.text, /₦26,500<\/div><div class="l">Paid revenue/);
  assert.match(page.text, /data-foreign="GBP"[\s\S]{0,400}£120/);
  const an = await owner.get(`/businesses/${larose.id}/analytics?days=30`).expect(200);
  assert.match(an.text, /data-foreign="GBP"/);
  const cust = await owner.get(`/businesses/${larose.id}/customers`).expect(200);
  assert.match(cust.text, /£120/);
  assert.match(cust.text, /₦26,500/);
});

test('orders can be filtered by currency (GBP) and by the UK page; the Nigerian order stays separate', async () => {
  const gbp = await owner.get(`/businesses/${larose.id}/orders?currency=GBP`).expect(200);
  assert.match(gbp.text, /Jane Smith/);
  assert.doesNotMatch(gbp.text, /Ada Obi/);
  assert.match(gbp.text, /data-currency-filter/);
  const byPage = await owner.get(`/businesses/${larose.id}/orders?page=${pageId}`).expect(200);
  assert.match(byPage.text, /Laros UK Campaign/);
  assert.doesNotMatch(byPage.text, /Ada Obi/);
  const csv = await owner.get(`/businesses/${larose.id}/orders/export.csv?currency=GBP`).expect(200);
  assert.match(csv.text, /GBP/);
  assert.doesNotMatch(csv.text, /Ada Obi/);
});

test('another business cannot see the UK page\'s orders or page', async () => {
  outsider = await signIn('owner@other.test');
  const { rows: [o] } = await pool.query("SELECT id FROM orders WHERE currency = 'GBP' LIMIT 1");
  assert.equal((await outsider.get(`/businesses/${larose.id}/orders?currency=GBP`)).status, 404);
  assert.equal((await outsider.get(`/businesses/${larose.id}/orders/${o.id}`)).status, 404);
  assert.equal((await outsider.get(`/businesses/${larose.id}/landing-pages/${pageId}`)).status, 404);
  const own = await outsider.get(`/businesses/${other.id}/orders`).expect(200);
  assert.doesNotMatch(own.text, /Jane Smith/);
});

test('Purchase on the UK page counts only once an order is marked Paid; the Nigerian page still counts at save', async () => {
  // Same pixel, two pages: the UK page (paid on Stripe) never counts Purchase at save, in the browser or the server.
  const uk = await pagePixels(pool, larose.id, pageId);
  const ng = await pagePixels(pool, larose.id, ngPageId);
  assert.deepEqual(uk.map((s) => [s.pixel_id, s.events.includes('Purchase')]), [['1357015185691765', false]]);
  assert.deepEqual(ng.map((s) => [s.pixel_id, s.events.includes('Purchase')]), [['1357015185691765', true]]);
  const { rows: [page] } = await pool.query('SELECT * FROM landing_pages WHERE id = $1', [pageId]);
  const browser = await browserConfig(pool, page);
  assert.ok(browser.pixels.every((p) => !p.events.includes('Purchase')), JSON.stringify(browser.pixels));
  // The pixel record itself is unchanged for every other page.
  assert.deepEqual((await pool.query('SELECT events FROM tracking_pixels WHERE business_id = $1', [larose.id])).rows[0].events, ['PageView', 'ViewContent', 'InitiateCheckout', 'Lead', 'Purchase']);
});
