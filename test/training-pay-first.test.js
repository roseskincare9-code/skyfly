// Skill Forge training checkout, payment first (Paystack TEST MODE, as before going live):
//   Enrol → name, email, phone → Skyfly saves a payment-pending order and opens a Paystack checkout for it (the
//   training's own amount) → the customer pays → Skyfly asks Paystack itself → only then Paid, enrolled, and the
//   thank-you page. Cancelled, abandoned or failed payments never show a thank-you page or give access.
// Paystack's API is a stand-in here (same requests and replies as https://api.paystack.co in test mode).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createHmac } from 'node:crypto';
import request from 'supertest';
import { setup, resetDatabase, signUp, openClientSignup, csrfToken } from './helpers.js';
import { installPackagedPages } from '../src/services/packagedPages.js';
import { ensureScaleForgeHub } from '../src/services/setup.js';
import { clearOriginCache } from '../src/lib/origins.js';

const SECRET = 'sk_test_pay_first_only';
const META_LINK = 'https://paystack.shop/pay/nuohd66fo4';
const COURSES = {
  'ai-content-creation-monetisation': 750000,
  'whatsapp-business-sales-mastery': 750000,
  'meta-ads-mastery': 1500000,
};
// Stand-in Paystack: initialize opens a checkout; verify answers what the test set for each reference.
const ps = { init: [], verify: [], status: {} };
const mock = createServer(async (req, res) => {
  let raw = ''; for await (const c of req) raw += c;
  const url = new URL(req.url, 'http://x');
  res.writeHead(200, { 'content-type': 'application/json' });
  if (url.pathname === '/transaction/initialize') {
    const b = JSON.parse(raw); ps.init.push(b);
    return res.end(JSON.stringify({ status: true, data: { authorization_url: `https://checkout.paystack.com/${b.reference}`, reference: b.reference } }));
  }
  const ref = decodeURIComponent(url.pathname.replace('/transaction/verify/', '')); ps.verify.push(ref);
  const st = ps.status[ref] ?? 'abandoned';
  const init = ps.init.find((i) => i.reference === ref);
  res.end(JSON.stringify({ status: true, data: { id: 70000 + ps.verify.length, reference: ref, status: st, amount: init?.amount, currency: 'NGN', domain: 'test', gateway_response: st === 'failed' ? 'Declined' : st } }));
});
await new Promise((r) => mock.listen(0, r));
const { pool, app: ex, config } = setup({ allowedOrigins: [], payments: { paystackOrders: { secretKey: SECRET, mode: 'test', apiBase: `http://127.0.0.1:${mock.address().port}` } } });
const app = ex.listen(0);
const quiet = { log: () => {}, error: () => {} };
const one = async (q, p = []) => (await pool.query(q, p)).rows[0];
let hub; let owner; let n = 0;

const enrol = (slug, customer = {}) => request(app).post('/api/public/orders').set('Origin', 'null').send({
  landingPage: slug, idempotencyKey: `pay-first-${++n}-000000000000`, paymentMethod: 'paystack',
  customer: { name: 'Ada Learner', phone: `0803${String(2000000 + n)}`, email: 'ada@example.com', address: '', state: '', ...customer },
  items: [{ product: slug, quantity: 1 }] });
const orderOf = (ref) => one('SELECT * FROM orders WHERE reference = $1', [ref]);
const page = (o, extra = '') => request(app).get(`/o/${o.reference}?t=${o.access_token}${extra}`);
const back = (o) => request(app).get(`/pay/paystack/return?o=${o.reference}&t=${o.access_token}`);
const enrolments = (id) => one('SELECT count(*)::int AS n FROM enrolments WHERE order_id = $1', [id]).then((r) => r.n);
const hook = (event) => {
  const body = JSON.stringify(event);
  return request(app).post('/webhooks/paystack/orders').set('Content-Type', 'application/json')
    .set('x-paystack-signature', createHmac('sha512', SECRET).update(body).digest('hex')).send(body);
};
const THANKS = /Thank you|We have received your order/;

before(async () => {
  await resetDatabase(pool); await openClientSignup(pool);
  owner = await signUp(app, { name: 'Platform owner', email: 'laroseskincare3@gmail.com' });
  hub = (await ensureScaleForgeHub(pool, quiet)).businessId;
  const out = await installPackagedPages(pool, { publicBaseUrl: 'http://skyfly.test', pagesBaseUrl: '' }, { log: quiet });
  // These tests sell the courses through Skyfly's Paystack checkout: the packaged Selar links are taken off.
  await pool.query('UPDATE products SET external_checkout_url = NULL');
  assert.equal(out.filter((r) => r.status === 'published').length, 3);
  // Paystack test mode: the training pages in test mode (a test key pays test orders only).
  await pool.query('UPDATE landing_pages SET test_mode = true WHERE business_id = $1', [hub]);
  clearOriginCache();
});
after(async () => { app.close(); mock.close(); await pool.end(); });

test('Enrol goes straight to a Paystack checkout for that training, at its own price; no thank-you before payment', async () => {
  for (const [slug, amount] of Object.entries(COURSES)) {
    const cat = (await request(app).get(`/api/public/pages/${slug}/catalog`).set('Origin', 'null')).body;
    assert.deepEqual(cat.paystack, { currency: 'NGN' }, 'Skyfly opens the checkout (no payment links)');
    const before = ps.init.length;
    const r = await enrol(slug, { email: `first-${slug}@example.com` });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    const init = ps.init[before];
    assert.equal(ps.init.length, before + 1);
    assert.equal(r.body.payment.redirectUrl, `https://checkout.paystack.com/${init.reference}`);
    assert.notEqual(r.body.payment.redirectUrl, META_LINK);
    assert.equal(init.amount, amount);
    assert.equal(init.currency, 'NGN');
    assert.equal(init.email, `first-${slug}@example.com`);
    assert.equal(init.metadata.skyfly_order, r.body.reference);
    assert.match(init.callback_url, /\/pay\/paystack\/return\?o=/);
    const o = await orderOf(r.body.reference);
    assert.deepEqual([Number(o.business_id), o.payment_method, o.payment_status, o.is_test], [hub, 'paystack', 'pending', true]);
    const item = await one('SELECT product_code, line_total_minor FROM order_items WHERE order_id = $1', [o.id]);
    assert.deepEqual([item.product_code, Number(item.line_total_minor)], [slug, amount]);
    // Opening the order page before paying: the payment is being confirmed, no thank-you, no access.
    const p = await page(o).expect(200);
    assert.match(p.text, /Confirming your payment/);
    assert.doesNotMatch(p.text, THANKS);
    assert.equal(await enrolments(o.id), 0);
  }
});

test('paid: Skyfly verifies with Paystack, then Paid, enrolled once, and only now the thank-you page', async () => {
  const r = await enrol('ai-content-creation-monetisation', { email: 'paid@example.com' });
  const ref = ps.init.at(-1).reference;
  const o = await orderOf(r.body.reference);
  ps.status[ref] = 'success';
  const v = ps.verify.length;
  const b = await back(o).expect(302);
  assert.equal(ps.verify.length, v + 1, 'Skyfly asked Paystack');
  assert.equal(b.headers.location, `/o/${o.reference}?t=${o.access_token}`);
  const after = await orderOf(o.reference);
  assert.equal(after.payment_status, 'paid');
  assert.equal(await enrolments(o.id), 1);
  const p = await page(o).expect(200);
  assert.match(p.text, /<h1 data-payment-successful>Payment successful<\/h1>/);
  assert.match(p.text, /Thank you, Ada\. You are enrolled in/);
  assert.match(p.text, /Paid<\/strong> with Paystack[\s\S]*Your enrolment is confirmed/);
  // Coming back again, or Paystack's signed webhook for the same payment: nothing changes (once).
  await back(o).expect(302);
  const h = await hook({ event: 'charge.success', data: { id: 1, reference: ref, amount: 750000, currency: 'NGN', status: 'success', domain: 'test' } });
  assert.ok(['already_paid', 'ignored'].includes(h.body.outcome) || h.body.duplicate, JSON.stringify(h.body));
  assert.equal(await enrolments(o.id), 1);
  assert.equal((await one("SELECT count(*)::int AS n FROM order_status_history WHERE order_id = $1 AND to_status = 'paid'", [o.id])).n, 1);
});

test('cancelled / abandoned on Paystack: "Payment not completed", no thank-you, no access; Try again opens a new checkout', async () => {
  const r = await enrol('whatsapp-business-sales-mastery', { email: 'cancel@example.com' });
  const first = ps.init.at(-1).reference;
  const o = await orderOf(r.body.reference);
  ps.status[first] = 'abandoned';
  await back(o).expect(302);
  assert.equal((await orderOf(o.reference)).payment_status, 'failed');
  assert.equal((await one('SELECT status FROM payment_transactions WHERE provider_ref = $1', [first])).status, 'canceled');
  const p = await page(o).expect(200);
  assert.match(p.text, /Payment not completed/);
  assert.match(p.text, /data-try-again/);
  assert.match(p.text, /href="[^"]*\/whatsapp-business-sales-mastery\/">Back to the course page/);
  assert.doesNotMatch(p.text, THANKS);
  assert.equal(await enrolments(o.id), 0);
  // Try again: a new Paystack checkout for the same order (new reference, same amount).
  const again = await request(app).post(`/o/${o.reference}/pay`).type('form').send({ t: o.access_token }).expect(303);
  const second = ps.init.at(-1);
  assert.notEqual(second.reference, first);
  assert.equal(second.amount, 750000);
  assert.equal(again.headers.location, `https://checkout.paystack.com/${second.reference}`);
  ps.status[second.reference] = 'success';
  await back(o).expect(302);
  assert.equal((await orderOf(o.reference)).payment_status, 'paid');
  assert.match((await page(o).expect(200)).text, /Thank you/);
  assert.equal(await enrolments(o.id), 1);
});

test('declined: "Payment not completed"; still processing: "Confirming your payment" re-checks, never a thank-you', async () => {
  const d = await enrol('meta-ads-mastery', { email: 'declined@example.com' });
  ps.status[ps.init.at(-1).reference] = 'failed';
  const od = await orderOf(d.body.reference);
  await back(od).expect(302);
  const pd = await page(od).expect(200);
  assert.match(pd.text, /Payment not completed/);
  assert.doesNotMatch(pd.text, THANKS);
  assert.equal(await enrolments(od.id), 0);

  const s = await enrol('meta-ads-mastery', { email: 'slow@example.com' });
  ps.status[ps.init.at(-1).reference] = 'ongoing';
  const os = await orderOf(s.body.reference);
  await back(os).expect(302);
  assert.equal((await orderOf(os.reference)).payment_status, 'pending');
  const ps1 = await page(os).expect(200);
  assert.match(ps1.text, /Confirming your payment/);
  assert.match(ps1.text, new RegExp(`http-equiv="refresh" content="5;url=/pay/paystack/return\\?o=${os.reference}&amp;t=${os.access_token}&amp;n=1"`));
  const recheck = await request(app).get(`/pay/paystack/return?o=${os.reference}&t=${os.access_token}&n=3`).expect(302);
  assert.equal(recheck.headers.location, `/o/${os.reference}?t=${os.access_token}&n=3`);
  const long = await page(os, '&n=12').expect(200);
  assert.doesNotMatch(long.text, /http-equiv="refresh"/);
  assert.match(long.text, /data-check-again/);
  assert.doesNotMatch(long.text, THANKS);
  assert.equal(await enrolments(os.id), 0);
});

test('a visit is never proof: a wrong token, a made-up return, a forged webhook or a short payment change nothing', async () => {
  const r = await enrol('ai-content-creation-monetisation', { email: 'forge@example.com' });
  const ref = ps.init.at(-1).reference;
  const o = await orderOf(r.body.reference);
  await request(app).get(`/o/${o.reference}?t=wrong-token-0000000000000`).expect(404);
  await request(app).get(`/pay/paystack/return?o=${o.reference}&t=wrong-token-0000000000000`).expect(404);
  await request(app).get(`/pay/paystack/return?o=${o.reference}&t=${o.access_token}&status=success&reference=${ref}`).expect(302);
  const forgedBody = JSON.stringify({ event: 'charge.success', data: { id: 5, reference: ref, amount: 750000, currency: 'NGN', status: 'success', domain: 'test' } });
  await request(app).post('/webhooks/paystack/orders').set('Content-Type', 'application/json')
    .set('x-paystack-signature', createHmac('sha512', 'sk_test_someone_else').update(forgedBody).digest('hex')).send(forgedBody).expect(401);
  const short = await hook({ event: 'charge.success', data: { id: 6, reference: ref, amount: 10000, currency: 'NGN', status: 'success', domain: 'test' } });
  assert.equal(short.body.outcome, 'mismatch_amount');
  const live = await hook({ event: 'charge.success', data: { id: 7, reference: ref, amount: 750000, currency: 'NGN', status: 'success', domain: 'live' } });
  assert.equal(live.body.outcome, 'mismatch_account');
  assert.notEqual((await orderOf(o.reference)).payment_status, 'paid');
  assert.doesNotMatch((await page(o)).text, THANKS);
  assert.equal(await enrolments(o.id), 0);
});

test('no duplicate orders: coming back for the same training reuses the unpaid order; a payment already made is not taken twice', async () => {
  const count = async () => (await one('SELECT count(*)::int AS n FROM orders WHERE business_id = $1', [hub])).n;
  const a = await enrol('whatsapp-business-sales-mastery', { email: 'Again@Example.com', phone: '0803 999 0000' });
  const firstRef = ps.init.at(-1).reference;
  const n0 = await count();
  // Someone who knows only the email (different phone): a separate order; the customer's order link is not given out.
  const x = await enrol('whatsapp-business-sales-mastery', { email: 'again@example.com', phone: '08031230000' });
  assert.notEqual(x.body.reference, a.body.reference);
  assert.ok(!JSON.stringify(x.body).includes((await orderOf(a.body.reference)).access_token), 'the first order\'s private link is not in the reply');
  await pool.query('DELETE FROM orders WHERE reference = $1', [x.body.reference]);
  // Closed Paystack without paying, enrols again (same email, any case, same phone): same order, new attempt.
  const b = await enrol('whatsapp-business-sales-mastery', { email: 'again@example.com', phone: '08039990000' });
  assert.equal(b.status, 200);
  assert.equal(b.body.reference, a.body.reference);
  assert.equal(await count(), n0);
  const secondRef = ps.init.at(-1).reference;
  assert.notEqual(secondRef, firstRef);
  assert.equal((await one('SELECT status FROM payment_transactions WHERE provider_ref = $1', [firstRef])).status, 'canceled');
  // A different training is its own order.
  const c = await enrol('ai-content-creation-monetisation', { email: 'again@example.com' });
  assert.notEqual(c.body.reference, a.body.reference);
  assert.equal(await count(), n0 + 1);
  // The customer did pay the second attempt, then enrols again before coming back: no new checkout, straight to
  // the thank-you page (Skyfly asked Paystack first).
  ps.status[secondRef] = 'success';
  const inits = ps.init.length;
  const d = await enrol('whatsapp-business-sales-mastery', { email: 'again@example.com', phone: '08039990000' });
  assert.equal(ps.init.length, inits, 'no new Paystack checkout');
  const o = await orderOf(a.body.reference);
  assert.equal(o.payment_status, 'paid');
  assert.ok(d.body.payment.redirectUrl.endsWith(`/o/${o.reference}?t=${o.access_token}`), d.body.payment.redirectUrl);
  assert.equal(await enrolments(o.id), 1);
  // Paid orders are never reused: a new enrolment for the same training is a new order.
  const e = await enrol('whatsapp-business-sales-mastery', { email: 'again@example.com', phone: '08039990000' });
  assert.notEqual(e.body.reference, a.body.reference);
});

test('a second payment for an already paid order is flagged for refund; the enrolment and order count once', async () => {
  const r = await enrol('meta-ads-mastery', { email: 'twotabs@example.com' });
  const o = await orderOf(r.body.reference);
  const first = ps.init.at(-1).reference;
  // Second tab: the order page's "Pay now" while the first checkout is still open (Paystack: ongoing).
  ps.status[first] = 'ongoing';
  await request(app).post(`/o/${o.reference}/pay`).type('form').send({ t: o.access_token }).expect(303);
  const second = ps.init.at(-1).reference;
  assert.notEqual(second, first);
  // Both get paid.
  assert.equal((await hook({ event: 'charge.success', data: { id: 801, reference: first, amount: 1500000, currency: 'NGN', status: 'success', domain: 'test' } })).body.outcome, 'paid');
  assert.equal((await hook({ event: 'charge.success', data: { id: 802, reference: second, amount: 1500000, currency: 'NGN', status: 'success', domain: 'test' } })).body.outcome, 'already_paid');
  assert.equal(await enrolments(o.id), 1);
  assert.equal((await one("SELECT count(*)::int AS n FROM audit_log WHERE action = 'payment.duplicate' AND entity_id = $1", [String(o.id)])).n, 1);
  const t = await owner.get(`/businesses/${hub}/training`).expect(200);
  assert.match(t.text, /data-duplicate-payments/);
  assert.match(t.text, new RegExp(o.reference));
});

test('paid on an older Paystack tab that Skyfly had closed: found on return, on retry and by the hourly check (no webhook)', async () => {
  const { reconcilePayments } = await import('../src/services/payments.js');
  const phone = '0803 777 0001';
  // Tab A opens a checkout; tab B enrols again while A is still open (Paystack: abandoned) → A closed, B opened.
  const a = await enrol('ai-content-creation-monetisation', { email: 'oldtab@example.com', phone });
  const first = ps.init.at(-1).reference;
  await enrol('ai-content-creation-monetisation', { email: 'oldtab@example.com', phone });
  const second = ps.init.at(-1).reference;
  assert.equal((await one('SELECT status FROM payment_transactions WHERE provider_ref = $1', [first])).status, 'canceled');
  // The customer pays in tab A after all and comes back from Paystack: Skyfly asks about A too.
  ps.status[first] = 'success';
  await back(await orderOf(a.body.reference)).expect(302);
  let o = await orderOf(a.body.reference);
  assert.equal(o.payment_status, 'paid');
  assert.equal(await enrolments(o.id), 1);
  assert.match((await page(o)).text, THANKS);
  assert.equal((await one('SELECT status FROM payment_transactions WHERE provider_ref = $1', [second])).status, 'canceled');

  // Same, but the customer closes the tab right after paying: the hourly check finds it.
  const c = await enrol('meta-ads-mastery', { email: 'closedtab@example.com', phone });
  const c1 = ps.init.at(-1).reference;
  await back(await orderOf(c.body.reference)).expect(302); // cancelled on Paystack → closed as not completed
  assert.equal((await one('SELECT status FROM payment_transactions WHERE provider_ref = $1', [c1])).status, 'canceled');
  ps.status[c1] = 'success';
  await reconcilePayments(pool, config);
  assert.equal((await orderOf(c.body.reference)).payment_status, 'failed', 'not asked again within the hour');
  await pool.query("UPDATE payment_transactions SET updated_at = now() - interval '2 hours' WHERE provider_ref = $1", [c1]);
  const out = await reconcilePayments(pool, config);
  assert.ok(out.some((r) => r.ref === c1 && r.outcome === 'paid'), JSON.stringify(out));
  o = await orderOf(c.body.reference);
  assert.equal(o.payment_status, 'paid');
  assert.equal(await enrolments(o.id), 1);
});

test('a webhook that fails while being applied is applied when Paystack retries it (not skipped as a duplicate)', async () => {
  const { handlePaystackOrderWebhook } = await import('../src/services/paystackOrders.js');
  const r = await enrol('whatsapp-business-sales-mastery', { email: 'retry@example.com', phone: '0803 777 0002' });
  const ref = ps.init.at(-1).reference;
  const rawBody = JSON.stringify({ event: 'charge.success', data: { id: 9901, reference: ref, amount: 750000, currency: 'NGN', status: 'success', domain: 'test' } });
  const signature = createHmac('sha512', SECRET).update(rawBody).digest('hex');
  // The database is briefly unavailable while the payment is applied.
  const flaky = { query: (...a) => pool.query(...a), connect: async () => { throw new Error('database briefly unavailable'); } };
  await assert.rejects(handlePaystackOrderWebhook(flaky, config, { rawBody, signature }), /briefly unavailable/);
  assert.equal((await orderOf(r.body.reference)).payment_status, 'pending');
  // Paystack retries the same event.
  const again = await handlePaystackOrderWebhook(pool, config, { rawBody, signature });
  assert.equal(again.body.outcome, 'paid');
  assert.equal((await orderOf(r.body.reference)).payment_status, 'paid');
  // A further retry is the duplicate it now is.
  assert.equal((await handlePaystackOrderWebhook(pool, config, { rawBody, signature })).body.duplicate, true);
});

test('payments not open (no key): the course pages take no order at all', async () => {
  const saved = config.payments.paystackOrders;
  config.payments.paystackOrders = null;
  try {
    for (const slug of Object.keys(COURSES)) {
      clearOriginCache();
      const cat = (await request(app).get(`/api/public/pages/${slug}/catalog`).set('Origin', 'null')).body;
      assert.ok(!cat.paystack);
      const before = (await one('SELECT count(*)::int AS n FROM orders')).n;
      const r = await request(app).post('/api/public/orders').set('Origin', 'null').send({
        landingPage: slug, idempotencyKey: `pay-first-cod-${++n}-000000000`, paymentMethod: 'cod',
        customer: { name: 'Ada Learner', phone: '08031112222', email: 'cod@example.com', address: '', state: '' }, items: [{ product: slug, quantity: 1 }] });
      assert.equal(r.status, 409);
      assert.equal((await one('SELECT count(*)::int AS n FROM orders')).n, before);
    }
  } finally { config.payments.paystackOrders = saved; }
});
