// Launching the three training pages before live Paystack payments are switched on.
//  - No key, or a test key only: the pages are published and open (HTTP 200); a real customer is never offered
//    Paystack, is never sent to a payment link, and no order is taken (a training is only ordered with payment:
//    no unpaid order, no order confirmation, no enrolment).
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
  // These tests sell the courses through Skyfly's Paystack checkout: the packaged Selar links are taken off.
  await pool.query('UPDATE products SET external_checkout_url = NULL');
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
  test(`live payments off (${label}): pages open, no Paystack, no order taken, no enrolment`, async () => {
    const s = await launch(key);
    try {
      for (const slug of SLUGS) {
        assert.equal((await request(s.app).get(`/p/${slug}/`)).status, 200);
        const cat = (await request(s.app).get(`/api/public/pages/${slug}/catalog`).set('Origin', 'null')).body;
        assert.ok(!cat.paystack && !cat.online, `${slug}: no payment offered`);
        assert.equal((await order(s.app, slug, 'paystack')).status, 409);
        // No unpaid enrolment either: a training is only ordered with payment.
        const r = await order(s.app, slug, 'cod');
        assert.equal(r.status, 409);
        assert.equal(r.body.error, 'PAYMENT_REQUIRED');
      }
      assert.equal((await s.pool.query('SELECT count(*)::int AS n FROM orders')).rows[0].n, 0);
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
      assert.deepEqual(cat.paystack, { currency: 'NGN' }, slug);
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

test('live key: every training, Meta Ads included, gets a Paystack checkout opened by Skyfly for that one order; an old stored payment link is never used', async () => {
  const s = await launch({ secretKey: 'sk_live_go_live_only', mode: 'live' });
  try {
    // A payment link still stored on a product (as production has for Meta Ads): kept in the data, never used.
    await s.pool.query("UPDATE products SET payment_link = $2 WHERE business_id = $1 AND code = 'meta-ads-mastery'", [s.hub, META_LINK]);
    const cat = (await request(s.app).get('/api/public/pages/meta-ads-mastery/catalog').set('Origin', 'null')).body;
    assert.deepEqual(cat.paystack, { currency: 'NGN' });
    const refs = new Set();
    const prices = { 'ai-content-creation-monetisation': 750000, 'whatsapp-business-sales-mastery': 750000, 'meta-ads-mastery': 1500000 };
    for (const slug of SLUGS) {
      calls.length = 0;
      const r = await order(s.app, slug, 'paystack');
      assert.equal(r.status, 201, JSON.stringify(r.body));
      assert.notEqual(r.body.payment.redirectUrl, META_LINK, slug);
      assert.equal(calls.length, 1);
      assert.equal(calls[0].path, '/transaction/initialize');
      assert.equal(calls[0].body.amount, prices[slug]);
      assert.equal(calls[0].body.currency, 'NGN');
      assert.equal(calls[0].body.metadata.skyfly_order, r.body.reference);
      assert.equal(calls[0].body.channels, undefined, 'payment methods are not restricted: Paystack shows what the account has enabled');
      assert.equal(calls[0].body.subaccount, undefined, 'no settlement subaccount unless one is configured');
      assert.ok(!refs.has(calls[0].body.reference)); refs.add(calls[0].body.reference);
      assert.equal(r.body.payment.redirectUrl, `https://checkout.paystack.com/${calls[0].body.reference}`);
    }
    // The old payment-link return address asks Paystack about nothing (it could name another business's payment).
    calls.length = 0;
    const back = await request(s.app).get('/pay/paystack/link-return?reference=T123456larose');
    assert.equal(back.status, 200);
    assert.equal(calls.length, 0);
  } finally { await s.close(); }
});

test('live key with a settlement subaccount: each checkout settles to it', async () => {
  const s = await launch({ secretKey: 'sk_live_go_live_only', mode: 'live', subaccount: 'ACCT_skillforge1' });
  try {
    calls.length = 0;
    const r = await order(s.app, 'whatsapp-business-sales-mastery', 'paystack');
    assert.equal(r.status, 201, JSON.stringify(r.body));
    assert.equal(calls[0].body.subaccount, 'ACCT_skillforge1');
    assert.equal(calls[0].body.amount, 750000);
  } finally { await s.close(); }
});
