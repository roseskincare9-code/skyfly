// Skill Forge "WhatsApp Business & Sales Mastery" page (landing-pages/install/skillforge-whatsapp-sales):
// installed into the ScaleForge Business Hub only (found by its creation record AND its slug), with the three
// Skill Forge trainings as digital products. Its enrol form needs no delivery address, saves an unpaid order
// in the Hub, then sends the customer to the owner's Paystack payment link. Purchase is counted only once the
// order is marked Paid (purchase_on_payment). Physical products still require an address.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import request from 'supertest';
import { setup, resetDatabase } from './helpers.js';
import { installPackagedPage } from '../src/services/packagedPages.js';
import { ensureScaleForgeHub } from '../src/services/setup.js';
import { createManualOrder, DIGITAL_ADDRESS } from '../src/services/orders.js';

const DIR = path.resolve('landing-pages/install/skillforge-whatsapp-sales');
const PAYSTACK = 'https://paystack.shop/pay/a-aou5gidm';
const { pool, app } = setup({ allowedOrigins: [] });
const quiet = { log: () => {}, error: () => {} };
let hub; let larose; let pageId; let n = 0;

const order = (overrides = {}) => {
  n += 1;
  return request(app).post('/api/public/orders').set('Origin', 'null').send({
    landingPage: 'skillforge-whatsapp-sales', idempotencyKey: `skillforge-test-${n}-0000000000`,
    customer: { name: 'TEST ORDER Chioma', phone: '08031234567', email: 'chioma@example.com' },
    items: [{ product: 'whatsapp-sales-mastery', quantity: 1, unitPrice: 7500 }],
    ...overrides,
  });
};

before(async () => {
  await resetDatabase(pool);
  const { rows: [admin] } = await pool.query("INSERT INTO users (email, password_hash, name, is_platform_admin) VALUES ('laroseskincare3@gmail.com', 'x', 'Owner', true) RETURNING id");
  ({ rows: [larose] } = await pool.query("INSERT INTO businesses (owner_id, name, slug, currency, delivery_fee_minor) VALUES ($1, 'Larose Natural Skincare Nigeria', 'larose-nigeria', 'NGN', 250000) RETURNING id", [admin.id]));
  await pool.query("INSERT INTO business_members (business_id, user_id, role) VALUES ($1, $2, 'owner')", [larose.id, admin.id]);
  await pool.query("INSERT INTO products (business_id, code, name, price_minor) VALUES ($1, 'whatsapp-sales-mastery', 'Larose product with the same code', 990000)", [larose.id]);
  const r = await ensureScaleForgeHub(pool, quiet);
  hub = { id: r.businessId };
  // A delivery fee on the Hub must not be charged for training.
  await pool.query('UPDATE businesses SET delivery_fee_minor = 150000 WHERE id = $1', [hub.id]);
});
after(() => pool.end());

test('not installed while the Hub does not match the manifest (slug changed): nothing changes', async () => {
  await pool.query("UPDATE businesses SET slug = 'something-else' WHERE id = $1", [hub.id]);
  assert.equal((await installPackagedPage(pool, { publicBaseUrl: 'http://skyfly.test' }, DIR, { log: quiet })).status, 'skipped_business');
  await pool.query("UPDATE businesses SET slug = 'scaleforge-business-hub' WHERE id = $1", [hub.id]);
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM landing_pages')).rows[0].n, 0);
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM products WHERE business_id = $1', [hub.id])).rows[0].n, 0);
});

test('installs into the Hub only: three digital trainings, one on the page, published, Purchase only on payment', async () => {
  const r = await installPackagedPage(pool, { publicBaseUrl: 'http://skyfly.test' }, DIR, { log: quiet });
  assert.equal(r.status, 'published', JSON.stringify(r));
  pageId = r.pageId;
  const { rows: [page] } = await pool.query('SELECT business_id, status, purchase_on_payment FROM landing_pages WHERE id = $1', [pageId]);
  assert.deepEqual([page.business_id, page.status, page.purchase_on_payment], [hub.id, 'active', true]);
  const { rows: products } = await pool.query('SELECT code, price_minor, is_digital FROM products WHERE business_id = $1 ORDER BY sort_order', [hub.id]);
  assert.deepEqual(products.map((p) => `${p.code}:${p.price_minor}:${p.is_digital}`),
    ['whatsapp-sales-mastery:750000:true', 'ai-content-academy:750000:true', 'facebook-instagram-ads-mastery:1500000:true']);
  const { rows: onPage } = await pool.query('SELECT p.code FROM landing_page_products lpp JOIN products p ON p.id = lpp.product_id WHERE lpp.landing_page_id = $1', [pageId]);
  assert.deepEqual(onPage.map((p) => p.code), ['whatsapp-sales-mastery']);
  // Larose's catalogue is untouched (same product code, its own price).
  const { rows: lp } = await pool.query('SELECT code, price_minor, is_digital FROM products WHERE business_id = $1', [larose.id]);
  assert.deepEqual(lp.map((p) => `${p.code}:${p.price_minor}:${p.is_digital}`), ['whatsapp-sales-mastery:990000:false']);
});

test('the published page keeps its design and sends enrolments to Skyfly, then to the Paystack link', async () => {
  const res = await request(app).get('/p/skillforge-whatsapp-sales/').expect(200);
  assert.match(res.text, /You have customers viewing your WhatsApp Status/);
  assert.match(res.text, /Module \$\{i\+1\}/);
  assert.match(res.text, /data-skyfly-form data-product="whatsapp-sales-mastery" data-price="7500"/);
  assert.ok(res.text.includes(`data-skyfly-redirect="${PAYSTACK}"`));
  assert.match(res.text, /sdk\/skyfly\.js/);
});

test('an enrolment needs no address: saved unpaid in the Hub at Skyfly\'s price, no delivery fee', async () => {
  const r = await order();
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.deepEqual([r.body.total, r.body.currency], [7500, 'NGN']);
  const { rows: [o] } = await pool.query('SELECT business_id, address, delivery_fee_minor, payment_status, email, landing_page_id FROM orders WHERE reference = $1', [r.body.reference]);
  assert.deepEqual([o.business_id, o.address, Number(o.delivery_fee_minor), o.payment_status, o.email, Number(o.landing_page_id)],
    [hub.id, DIGITAL_ADDRESS, 0, 'unpaid', 'chioma@example.com', Number(pageId)]);
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM orders WHERE business_id = $1', [larose.id])).rows[0].n, 0);
  // A double tap (same key, same details) saves one order.
  n -= 1;
  const again = await order();
  assert.equal(again.status, 200);
  assert.equal(again.body.reference, r.body.reference);
});

test('a wrong price, a training not on this page, or missing name/phone are refused', async () => {
  assert.equal((await order({ items: [{ product: 'whatsapp-sales-mastery', quantity: 1, unitPrice: 5000 }] })).status, 409);
  const notHere = await order({ items: [{ product: 'facebook-instagram-ads-mastery', quantity: 1 }] });
  assert.equal(notHere.status, 400);
  assert.ok(notHere.body.fields.items);
  const bad = await order({ customer: { name: '', phone: '12', email: '' } });
  assert.equal(bad.status, 400);
  assert.ok(bad.body.fields.name && bad.body.fields.phone);
  assert.equal(bad.body.fields.address, undefined);
});

test('physical products still need a delivery address', async () => {
  const { rows: [p] } = await pool.query("INSERT INTO products (business_id, code, name, price_minor) VALUES ($1, 'printed-workbook', 'Printed workbook', 500000) RETURNING id", [hub.id]);
  await pool.query('INSERT INTO landing_page_products (landing_page_id, product_id) VALUES ($1, $2)', [pageId, p.id]);
  const r = await order({ items: [{ product: 'printed-workbook', quantity: 1 }] });
  assert.equal(r.status, 400);
  assert.ok(r.body.fields.address);
  const ok = await order({ items: [{ product: 'printed-workbook', quantity: 1 }], customer: { name: 'TEST ORDER Ade', phone: '08031234567', address: '12 Allen Avenue, Ikeja' } });
  assert.equal(ok.status, 201, JSON.stringify(ok.body));
  assert.equal(ok.body.total, 5000 + 1500); // the Hub's delivery fee applies to a delivered product
  await pool.query('DELETE FROM landing_page_products WHERE product_id = $1', [p.id]);
});

test('manual orders: a digital training needs no address; a physical product still does', async () => {
  const { rows: [b] } = await pool.query('SELECT * FROM businesses WHERE id = $1', [hub.id]);
  const { rows: [t] } = await pool.query("SELECT id FROM products WHERE business_id = $1 AND code = 'facebook-instagram-ads-mastery'", [hub.id]);
  const o = await createManualOrder(pool, b, null, { name: 'TEST ORDER Bola', phone: '08031234567', product_0: String(t.id), quantity_0: '1' });
  const { rows: [row] } = await pool.query('SELECT address, total_minor FROM orders WHERE id = $1', [o.id]);
  assert.deepEqual([row.address, Number(row.total_minor)], [DIGITAL_ADDRESS, 1500000]);
  const { rows: [w] } = await pool.query("SELECT id FROM products WHERE business_id = $1 AND code = 'printed-workbook'", [hub.id]);
  await assert.rejects(createManualOrder(pool, b, null, { name: 'TEST ORDER Bola', phone: '08031234567', product_0: String(w.id), quantity_0: '1' }),
    (err) => Boolean(err.details?.fields?.address));
});

test('Purchase is never counted when an enrolment is saved, only once it is marked Paid', async () => {
  await pool.query("INSERT INTO tracking_pixels (business_id, platform, name, pixel_id, enabled, all_pages, events) VALUES ($1, 'meta', 'Skill Forge', '123456789012345', true, true, ARRAY['PageView','ViewContent','InitiateCheckout','Lead','Purchase'])", [hub.id]);
  const res = await request(app).get('/api/public/pages/skillforge-whatsapp-sales/tracking').expect(200);
  const events = JSON.stringify(res.body);
  assert.match(events, /InitiateCheckout/);
  assert.doesNotMatch(events, /"Purchase"/);
});

test('never installed twice', async () => {
  assert.equal((await installPackagedPage(pool, { publicBaseUrl: 'http://skyfly.test' }, DIR, { log: quiet })).status, 'exists');
});
