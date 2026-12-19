// Launching the three training pages before live Paystack payments are switched on.
//  - No key, or a test key only: the pages are published and open (HTTP 200); a real customer is never offered
//    Paystack, is never sent to a payment link, and an enrolment request is saved as an unpaid order (no payment,
//    no enrolment) in ScaleForge Business Hub.
//  - Test key (the Paystack test transaction before going live): every training, Meta Ads included, uses a Paystack
//    test checkout opened by Skyfly, never the live ₦15,000 payment link, so no test can make a real charge.
//  - Live key: the Meta Ads training keeps its own payment link; the two ₦7,500 trainings use a checkout opened
//    by Skyfly for that one order (until their own links are added).
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import request from 'supertest';
import { setup, resetDatabase, signUp, openClientSignup } from './helpers.js';
import { installPackagedPages } from '../src/services/packagedPages.js';
import { ensureScaleForgeHub } from '../src/services/setup.js';
import { clearOriginCache } from '../src/lib/origins.js';

const META_LINK = 'https://paystack.shop/pay/nuohd66fo4';
const SLUGS = ['ai-content-creation-monetisation', 'whatsapp-business-sales-mastery', 'meta-ads-mastery'];
const quiet = { log: () => {}, error: () => {} };
const calls = [];
const mock = createServer(async (req, res) => {
  let raw = ''; for await (const c of req) raw += c;
  const b = raw ? JSON.parse(raw) : {};
  calls.push({ path: new URL(req.url, 'http://x').pathname, body: b });
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ status: true, data: { authorization_url: `https://checkout.paystack.com/${b.reference}`, reference: b.reference } }));
});
await new Promise((r) => mock.listen(0, r));
after(() => mock.close());
const apiBase = `http://127.0.0.1:${mock.address().port}`;

async function launch(paystackOrders) {
  const { pool, app: ex } = setup({ allowedOrigins: [], payments: paystackOrders ? { paystackOrders: { ...paystackOrders, apiBase } } : {} });
  const app = ex.listen(0);
  await resetDatabase(pool); await openClientSignup(pool);
  await signUp(app, { name: 'Platform owner', email: 'laroseskincare3@gmail.com' });
  const hub = (await ensureScaleForgeHub(pool, quiet)).businessId;
  const out = await installPackagedPages(pool, { publicBaseUrl: 'http://skyfly.test', pagesBaseUrl: '' }, { log: quiet });
  assert.equal(out.filter((r) => r.status === 'published').length, 3, JSON.stringify(out));
  clearOriginCache();
  return { pool, app, hub, close: async () => { app.close(); await pool.end(); } };
}
let n = 0;
const order = (app, slug, method, name = 'Ada Customer') => request(app).post('/api/public/orders').set('Origin', 'null').send({
  landingPage: slug, idempotencyKey: `go-live-${++n}-0000000000`, paymentMethod: method,
  customer: { name, phone: `0803${String(1000000 + n)}`, email: `buyer${n}@example.com`, address: '', state: '' },
  items: [{ product: slug, quantity: 1 }] });

for (const [label, key] of [['no key', null], ['test key only', { secretKey: 'sk_test_go_live_only', mode: 'test' }]]) {
  test(`live payments off (${label}): pages open, no Paystack, unpaid orders only, no enrolment`, async () => {
    const s = await launch(key);
    try {
      for (const slug of SLUGS) {
        assert.equal((await request(s.app).get(`/p/${slug}/`)).status, 200);
        const cat = (await request(s.app).get(`/api/public/pages/${slug}/catalog`).set('Origin', 'null')).body;
        assert.ok(!cat.paystack && !cat.online, `${slug}: no payment offered`);
        assert.equal((await order(s.app, slug, 'paystack')).status, 409);
        const r = await order(s.app, slug, 'cod');
        assert.equal(r.status, 201);
        assert.equal(r.body.payment ?? null, null);
        const o = (await s.pool.query('SELECT business_id, payment_status FROM orders WHERE reference = $1', [r.body.reference])).rows[0];
        assert.deepEqual([Number(o.business_id), o.payment_status], [Number(s.hub), 'unpaid']);
      }
      assert.equal((await s.pool.query('SELECT count(*)::int AS n FROM enrolments')).rows[0].n, 0);
      assert.equal((await s.pool.query('SELECT count(*)::int AS n FROM payment_transactions')).rows[0].n, 0);
    } finally { await s.close(); }
  });
}

test('test key: a TEST ORDER on any training (Meta Ads included) uses a Paystack test checkout, never the live link', async () => {
  const s = await launch({ secretKey: 'sk_test_go_live_only', mode: 'test' });
  try {
    await s.pool.query("UPDATE landing_pages SET test_mode = true WHERE business_id = $1", [s.hub]);
    clearOriginCache();
    for (const slug of SLUGS) {
      const cat = (await request(s.app).get(`/api/public/pages/${slug}/catalog`).set('Origin', 'null')).body;
      assert.deepEqual(cat.paystack, { currency: 'NGN', links: [] }, slug);
      calls.length = 0;
      const r = await order(s.app, slug, 'paystack', 'TEST ORDER Ada');
      assert.equal(r.status, 201, JSON.stringify(r.body));
      assert.match(r.body.payment.redirectUrl, /^https:\/\/checkout\.paystack\.com\//, slug);
      assert.notEqual(r.body.payment.redirectUrl, META_LINK);
      assert.equal(calls.length, 1); assert.equal(calls[0].path, '/transaction/initialize');
      const t = (await s.pool.query("SELECT t.account_id, t.provider_ref FROM payment_transactions t JOIN orders o ON o.id = t.order_id WHERE o.reference = $1", [r.body.reference])).rows[0];
      assert.equal(t.account_id, 'test');
      assert.doesNotMatch(t.provider_ref, /^link:/);
    }
  } finally { await s.close(); }
});

test('live key: Meta Ads keeps its own payment link; each ₦7,500 training gets a checkout for that one order', async () => {
  const s = await launch({ secretKey: 'sk_live_go_live_only', mode: 'live' });
  try {
    const links = (await s.pool.query('SELECT code, payment_link FROM products WHERE business_id = $1 ORDER BY code', [s.hub])).rows;
    assert.deepEqual(links.map((p) => [p.code, p.payment_link]), [
      ['ai-content-creation-monetisation', null], ['meta-ads-mastery', META_LINK], ['whatsapp-business-sales-mastery', null]]);
    const refs = new Set();
    for (const slug of SLUGS) {
      calls.length = 0;
      const r = await order(s.app, slug, 'paystack');
      assert.equal(r.status, 201, JSON.stringify(r.body));
      if (slug === 'meta-ads-mastery') { assert.equal(r.body.payment.redirectUrl, META_LINK); assert.equal(calls.length, 0); continue; }
      assert.equal(calls.length, 1);
      assert.equal(calls[0].body.amount, 750000);
      assert.equal(calls[0].body.metadata.skyfly_order, r.body.reference);
      assert.ok(!refs.has(calls[0].body.reference)); refs.add(calls[0].body.reference);
      assert.equal(r.body.payment.redirectUrl, `https://checkout.paystack.com/${calls[0].body.reference}`);
    }
  } finally { await s.close(); }
});
