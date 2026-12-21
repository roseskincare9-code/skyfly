// Paystack restricted keys (rk_live_… / rk_test_…) for ScaleForge Business Hub's course payments:
//   - a restricted LIVE key is a live key: ignored until SCALEFORGE_PAYSTACK_LIVE_APPROVED=yes, never a test key;
//   - a key in any other format is ignored (payments stay closed);
//   - with a restricted live key, the whole journey works on the four calls Skyfly makes (initialize, verify by its
//     own reference, refund, refunds of its own payment), each sent with that key, and nothing else is asked;
//   - no webhook is accepted with a restricted key (Paystack does not sign with it); payments are confirmed by
//     Skyfly's own verification instead.
// Stand-in Paystack API: no real Paystack call, no real money.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createHmac } from 'node:crypto';
import request from 'supertest';
import { setup, resetDatabase, signUp, openClientSignup } from './helpers.js';
import { loadConfig, paystackKeyMode } from '../src/config.js';
import { installPackagedPages } from '../src/services/packagedPages.js';
import { ensureScaleForgeHub } from '../src/services/setup.js';
import { reconcilePayments, refundOrder } from '../src/services/payments.js';
import { paystackSetupReport } from '../src/services/paystackOrders.js';
import { clearOriginCache } from '../src/lib/origins.js';

describe('key format', () => {
  const saved = { ...process.env };
  after(() => { process.env = saved; });
  const hubConfig = (env) => {
    process.env = { ...saved, SESSION_SECRET: 'x'.repeat(40), ...env };
    for (const k of Object.keys(env)) if (env[k] === undefined) delete process.env[k];
    return loadConfig().payments.paystackOrders;
  };

  test('sk_/rk_ live and test keys are recognised; anything else is not a key', () => {
    assert.equal(paystackKeyMode('rk_live_abc123'), 'live');
    assert.equal(paystackKeyMode('sk_live_abc123'), 'live');
    assert.equal(paystackKeyMode(' rk_live_abc123 '), 'live');
    assert.equal(paystackKeyMode('rk_test_abc123'), 'test');
    assert.equal(paystackKeyMode('sk_test_abc123'), 'test');
    for (const k of ['', undefined, 'pk_live_abc', 'pk_test_abc', 'rk_liveabc', 'RK_LIVE_abc', 'abc', 'live_rk_abc']) assert.equal(paystackKeyMode(k), null, String(k));
  });

  test('a restricted LIVE key is never treated as a test key: ignored until live payments are approved', () => {
    assert.equal(hubConfig({ SCALEFORGE_PAYSTACK_SECRET_KEY: 'rk_live_abc123', SCALEFORGE_PAYSTACK_LIVE_APPROVED: undefined }), null);
    assert.equal(hubConfig({ SCALEFORGE_PAYSTACK_SECRET_KEY: 'rk_live_abc123', SCALEFORGE_PAYSTACK_LIVE_APPROVED: 'true' }), null);
    const c = hubConfig({ SCALEFORGE_PAYSTACK_SECRET_KEY: 'rk_live_abc123', SCALEFORGE_PAYSTACK_LIVE_APPROVED: 'yes' });
    assert.equal(c.mode, 'live');
    assert.equal(c.restricted, true);
    assert.equal(c.secretKey, 'rk_live_abc123');
  });

  test('restricted test key: test mode; secret keys unchanged; unknown formats close payments', () => {
    const t = hubConfig({ SCALEFORGE_PAYSTACK_SECRET_KEY: 'rk_test_abc123', SCALEFORGE_PAYSTACK_LIVE_APPROVED: undefined });
    assert.deepEqual([t.mode, t.restricted], ['test', true]);
    assert.equal(hubConfig({ SCALEFORGE_PAYSTACK_SECRET_KEY: 'sk_live_abc123', SCALEFORGE_PAYSTACK_LIVE_APPROVED: undefined }), null);
    const s = hubConfig({ SCALEFORGE_PAYSTACK_SECRET_KEY: 'sk_live_abc123', SCALEFORGE_PAYSTACK_LIVE_APPROVED: 'yes' });
    assert.deepEqual([s.mode, s.restricted], ['live', false]);
    assert.deepEqual([hubConfig({ SCALEFORGE_PAYSTACK_SECRET_KEY: 'sk_test_abc123', SCALEFORGE_PAYSTACK_LIVE_APPROVED: undefined }).mode], ['test']);
    assert.equal(hubConfig({ SCALEFORGE_PAYSTACK_SECRET_KEY: 'pk_live_abc123', SCALEFORGE_PAYSTACK_LIVE_APPROVED: 'yes' }), null);
    assert.equal(hubConfig({ SCALEFORGE_PAYSTACK_SECRET_KEY: 'typo_live_abc', SCALEFORGE_PAYSTACK_LIVE_APPROVED: 'yes' }), null);
  });

  test("Skyfly's own billing key (PAYSTACK_SECRET_KEY) is a separate setting and is not affected", () => {
    process.env = { ...saved, SESSION_SECRET: 'x'.repeat(40), SCALEFORGE_PAYSTACK_SECRET_KEY: 'rk_live_abc123', SCALEFORGE_PAYSTACK_LIVE_APPROVED: 'yes' };
    delete process.env.PAYSTACK_SECRET_KEY; delete process.env.PAYSTACK_LIVE_APPROVED;
    const c = loadConfig();
    assert.equal(c.payments.paystack, null);
    assert.equal(c.payments.paystackOrders.secretKey, 'rk_live_abc123');
  });
});

describe('journey with a restricted LIVE key (stand-in Paystack)', () => {
  const KEY = 'rk_live_restricted_only';
  const ps = { calls: [], init: {}, status: {}, refunds: [], nextRefund: 700 };
  const paystack = createServer(async (req, res) => {
    let raw = ''; for await (const c of req) raw += c;
    const url = new URL(req.url, 'http://x');
    ps.calls.push({ method: req.method, path: url.pathname, query: Object.fromEntries(url.searchParams), auth: req.headers.authorization });
    const json = (o, s = 200) => { res.writeHead(s, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
    if (req.headers.authorization !== `Bearer ${KEY}`) return json({ status: false, message: 'Invalid key' }, 401);
    if (url.pathname === '/transaction/initialize' && req.method === 'POST') {
      const b = JSON.parse(raw); ps.init[b.reference] = { ...b, id: 990000 + Object.keys(ps.init).length };
      return json({ status: true, data: { authorization_url: `https://checkout.paystack.com/${b.reference}`, reference: b.reference } });
    }
    const v = /^\/transaction\/verify\/(.+)$/.exec(url.pathname);
    if (v && req.method === 'GET') {
      const ref = decodeURIComponent(v[1]); const i = ps.init[ref];
      if (!i) return json({ status: false, message: 'Transaction reference not found' }, 400);
      return json({ status: true, data: { id: i.id, reference: ref, status: ps.status[ref] ?? 'abandoned', amount: i.amount, currency: 'NGN', domain: 'live' } });
    }
    if (url.pathname === '/refund' && req.method === 'POST') {
      const b = JSON.parse(raw); const tx = Object.values(ps.init).find((i) => String(i.id) === String(b.transaction));
      if (!tx) return json({ status: false, message: 'Transaction not found' }, 400);
      const r = { id: ps.nextRefund += 1, transaction: { id: tx.id, reference: tx.reference }, amount: tx.amount, currency: 'NGN', status: 'pending', domain: 'live' };
      ps.refunds.push(r);
      return json({ status: true, data: r });
    }
    if (url.pathname === '/refund' && req.method === 'GET') {
      return json({ status: true, data: ps.refunds.filter((r) => String(r.transaction.id) === String(url.searchParams.get('transaction'))).map((r) => ({ ...r, transaction: r.transaction.id })) });
    }
    json({ status: false, message: 'not stood in' }, 404);
  });
  let pool; let app; let config; let hub; let n = 0;
  const quiet = { log: () => {}, error: () => {} };
  const one = async (q, p = []) => (await pool.query(q, p)).rows[0];

  before(async () => {
    await new Promise((r) => paystack.listen(0, r));
    const s = setup({ allowedOrigins: [], publicBaseUrl: 'http://skyfly.test',
      payments: { paystackOrders: { secretKey: KEY, mode: 'live', restricted: true, apiBase: `http://127.0.0.1:${paystack.address().port}` } } });
    pool = s.pool; config = s.config; app = s.app.listen(0);
    await resetDatabase(pool); await openClientSignup(pool);
    await signUp(app, { name: 'Platform owner', email: 'laroseskincare3@gmail.com' });
    hub = (await ensureScaleForgeHub(pool, quiet)).businessId;
    await installPackagedPages(pool, { publicBaseUrl: 'http://skyfly.test', pagesBaseUrl: '' }, { log: quiet });
    // These tests sell the courses through Skyfly's Paystack checkout: the packaged Selar links are taken off.
    await pool.query('UPDATE products SET external_checkout_url = NULL');
    await pool.query('UPDATE landing_pages SET test_mode = false WHERE business_id = $1', [hub]);
    clearOriginCache();
  });
  after(async () => { app.close(); paystack.close(); await pool.end(); });

  const enrol = (slug, price) => request(app).post('/api/public/orders').set('Origin', 'null').send({
    landingPage: slug, idempotencyKey: `rk-${++n}-0000000000000000`, paymentMethod: 'paystack',
    customer: { name: 'Real Customer', phone: `0805${String(4000000 + n)}`, email: `customer${n}@example.com`, address: '', state: '' },
    items: [{ product: slug, quantity: 1, price }] });

  test('all three courses: database prices on a live checkout opened with the restricted key; paid and enrolled only after verification', async () => {
    const courses = [['ai-content-creation-monetisation', 750000], ['whatsapp-business-sales-mastery', 750000], ['meta-ads-mastery', 1500000]];
    for (const [slug, amount] of courses) {
      const r = await enrol(slug, 1); // a browser-sent price is ignored
      assert.equal(r.status, 201, JSON.stringify(r.body));
      const ref = Object.keys(ps.init).at(-1);
      assert.equal(ps.init[ref].amount, amount, slug);
      assert.equal(ps.init[ref].currency, 'NGN');
      const o = await one('SELECT * FROM orders WHERE reference = $1', [r.body.reference]);
      assert.equal(o.payment_status, 'pending');
      assert.equal((await one('SELECT count(*)::int AS n FROM enrolments WHERE order_id = $1', [o.id])).n, 0, 'no access before payment');
      // Abandoned on Paystack: the return visit shows "not completed" (Try again), never paid, no access.
      await request(app).get(`/pay/paystack/return?o=${o.reference}&t=${o.access_token}`).expect(302);
      assert.equal((await one('SELECT payment_status FROM orders WHERE id = $1', [o.id])).payment_status, 'failed');
      assert.equal((await one('SELECT count(*)::int AS n FROM enrolments WHERE order_id = $1', [o.id])).n, 0);
      ps.status[ref] = 'success';
      await request(app).get(`/pay/paystack/return?o=${o.reference}&t=${o.access_token}`).expect(302);
      const p = await one('SELECT * FROM orders WHERE id = $1', [o.id]);
      assert.equal(p.payment_status, 'paid', slug);
      assert.equal(Number(p.total_minor), amount);
      const e = await pool.query("SELECT p.code FROM enrolments e JOIN products p ON p.id = e.product_id WHERE e.order_id = $1 AND e.status = 'active'", [o.id]);
      assert.deepEqual(e.rows.map((x) => x.code), [slug], 'enrolled in the purchased course only');
      // Visiting again (and the background check) does not pay or enrol twice.
      await request(app).get(`/pay/paystack/return?o=${o.reference}&t=${o.access_token}`).expect(302);
      await reconcilePayments(pool, config, quiet);
      assert.equal((await one("SELECT count(*)::int AS n FROM payment_transactions WHERE order_id = $1 AND kind = 'payment' AND status = 'succeeded'", [o.id])).n, 1);
      assert.equal((await one('SELECT count(*)::int AS n FROM enrolments WHERE order_id = $1', [o.id])).n, 1);
    }
  });

  test('refund with the restricted key: requested for that payment only, then found processed; Refunded and access removed', async () => {
    const o = await one("SELECT o.* FROM orders o JOIN order_items i ON i.order_id = o.id JOIN products p ON p.id = i.product_id WHERE p.code = 'meta-ads-mastery' AND o.payment_status = 'paid'");
    const tx = await one("SELECT provider_payment_id FROM payment_transactions WHERE order_id = $1 AND kind = 'payment' AND status = 'succeeded'", [o.id]);
    await refundOrder(pool, config, { businessId: hub, orderId: o.id });
    const post = ps.calls.filter((c) => c.path === '/refund' && c.method === 'POST');
    assert.equal(post.length, 1);
    assert.equal(ps.refunds[0].transaction.id, Number(tx.provider_payment_id));
    ps.refunds[0].status = 'processed';
    await pool.query('UPDATE payment_transactions SET refund_checked_at = NULL WHERE order_id = $1', [o.id]);
    await reconcilePayments(pool, config, quiet);
    assert.equal((await one('SELECT payment_status FROM orders WHERE id = $1', [o.id])).payment_status, 'refunded');
    assert.equal((await one("SELECT count(*)::int AS n FROM enrolments WHERE order_id = $1 AND status = 'active'", [o.id])).n, 0);
  });

  test('only the four calls, each with the restricted key, about Skyfly\'s own references and payments only', async () => {
    const own = new Set(Object.keys(ps.init));
    const ownIds = new Set(Object.values(ps.init).map((i) => String(i.id)));
    for (const c of ps.calls) {
      assert.equal(c.auth, `Bearer ${KEY}`);
      const kind = c.method === 'POST' && c.path === '/transaction/initialize' ? 'init'
        : c.method === 'GET' && c.path.startsWith('/transaction/verify/') ? 'verify'
          : c.method === 'POST' && c.path === '/refund' ? 'refund'
            : c.method === 'GET' && c.path === '/refund' ? 'refunds' : 'OTHER';
      assert.notEqual(kind, 'OTHER', `${c.method} ${c.path}`);
      if (kind === 'verify') assert.ok(own.has(decodeURIComponent(c.path.slice('/transaction/verify/'.length))));
      if (kind === 'refunds') assert.ok(ownIds.has(c.query.transaction), 'refunds asked for Skyfly\'s own payment only');
    }
  });

  test('no webhook is accepted with a restricted key, even one signed with it; nothing is stored', async () => {
    const body = JSON.stringify({ event: 'charge.success', data: { id: 1, reference: Object.keys(ps.init)[0], status: 'success', amount: 750000, currency: 'NGN' } });
    const sig = createHmac('sha512', KEY).update(body).digest('hex');
    const before = (await one('SELECT count(*)::int AS n FROM payment_webhook_events')).n;
    await request(app).post('/webhooks/paystack/orders').set('content-type', 'application/json').set('x-paystack-signature', sig).send(body).expect(401);
    assert.equal((await one('SELECT count(*)::int AS n FROM payment_webhook_events')).n, before);
  });

  test('the start-up report names a live restricted key, never the key', async () => {
    const [line] = await paystackSetupReport(pool, config);
    assert.match(line, /key set \(live, restricted key, ending …only\)/);
    assert.doesNotMatch(line, /rk_live_/);
  });
});
