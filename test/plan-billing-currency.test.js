// Skyfly plan billing is currency-ready but offers NGN only: USD is not shown and cannot be started until the owner
// confirms Paystack's USD settlement (PAYSTACK_USD_ENABLED=yes) AND plans have USD prices. Each payment is recorded,
// verified and accounted in its own currency, never converted; a duplicate partial refund counts once; Skyfly's
// billing uses only Skyfly's own Paystack key and never touches a business's own payment records.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createHmac } from 'node:crypto';
import request from 'supertest';
import { setup, resetDatabase, csrfToken, signUp, openClientSignup } from './helpers.js';
import { PLANS, offeredCurrencies } from '../src/lib/plans.js';
import { payCurrencies } from '../src/services/billing.js';

const SECRET = 'sk_test_skyfly_platform';
const ps = { tx: {}, calls: [] };
const mock = createServer(async (req, res) => {
  let raw = ''; for await (const c of req) raw += c;
  const p = new URL(req.url, 'http://x').pathname;
  ps.calls.push({ path: p, auth: req.headers.authorization, body: raw ? JSON.parse(raw) : null });
  const send = (o, s = 200) => { res.writeHead(s, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
  if (req.headers.authorization !== `Bearer ${SECRET}`) return send({ status: false, message: 'Invalid key' }, 401);
  if (p === '/transaction/initialize') {
    const b = JSON.parse(raw);
    ps.tx[b.reference] = { reference: b.reference, amount: b.amount, currency: b.currency, status: 'ongoing', channel: 'card' };
    return send({ status: true, data: { authorization_url: `https://checkout.paystack.com/${b.reference}`, reference: b.reference } });
  }
  const v = /^\/transaction\/verify\/(.+)$/.exec(p);
  if (v) { const t = ps.tx[decodeURIComponent(v[1])]; return send({ status: true, data: { ...t, paid_at: new Date().toISOString() } }); }
  send({ status: false, message: 'not mocked' }, 404);
});
await new Promise((r) => mock.listen(0, r));

const { pool, config, app: expressApp } = setup({ payments: { paystack: { secretKey: SECRET, mode: 'live', apiBase: `http://127.0.0.1:${mock.address().port}`, currencies: ['NGN'] } } });
const app = expressApp.listen(0);
let owner; let A;
const sql1 = async (q, p = []) => Object.values((await pool.query(q, p)).rows[0] ?? {})[0];
const subPage = () => owner.get(`/businesses/${A}/subscription`).expect(200).then((r) => r.text);
const checkout = async (plan, currency) => { const _csrf = await csrfToken(owner, `/businesses/${A}/subscription`); return owner.post(`/businesses/${A}/subscription/checkout`).type('form').send({ _csrf, plan, ...(currency ? { currency } : {}) }); };
const lastPay = () => pool.query('SELECT * FROM subscription_payments WHERE business_id = $1 ORDER BY id DESC LIMIT 1', [A]).then((r) => r.rows[0]);
const hook = (event) => { const body = JSON.stringify(event); return request(app).post('/webhooks/paystack').set('Content-Type', 'application/json').set('x-paystack-signature', createHmac('sha512', SECRET).update(body).digest('hex')).send(body); };
const withUsd = async ({ enabled, prices }, fn) => {
  const was = config.payments.paystack.currencies;
  config.payments.paystack.currencies = enabled ? ['NGN', 'USD'] : ['NGN'];
  if (prices) { PLANS.business_pro.prices.USD = 4900; PLANS.agency_vip.prices.USD = 9900; }
  try { return await fn(); } finally { config.payments.paystack.currencies = was; delete PLANS.business_pro.prices.USD; delete PLANS.agency_vip.prices.USD; }
};

before(async () => {
  await resetDatabase(pool);
  await signUp(app, { name: 'Founder', email: 'founder@skyfly.test' });
  await openClientSignup(pool);
  owner = await signUp(app, { name: 'Owner', email: 'owner@shop.test', business: 'Glow Shop' });
  A = await sql1("SELECT id FROM businesses WHERE name = 'Glow Shop'");
});
after(async () => { app.close(); mock.close(); await pool.end(); });

test('today only NGN is offered: no USD button or price, and a USD checkout is refused before Paystack is called', async () => {
  assert.deepEqual(payCurrencies(config), ['NGN']);
  assert.deepEqual(offeredCurrencies(['NGN', 'USD']), ['NGN'], 'even switched on, USD needs plan prices first');
  const page = await subPage();
  assert.equal((page.match(/data-pay-currency="NGN"/g) ?? []).length, 2);
  assert.doesNotMatch(page, /data-pay-currency="USD"|US\$|\$49/);
  const calls = ps.calls.length;
  for (const cur of ['USD', 'usd', 'EUR', 'XYZ1']) {
    const r = await checkout('business_pro', cur);
    assert.equal(r.status, 400, cur); assert.match(r.text, /is not available\. Plans are paid in NGN/);
  }
  assert.equal(ps.calls.length, calls, 'Paystack never called');
  assert.equal(await sql1('SELECT count(*)::int FROM subscription_payments'), 0, 'nothing recorded');
  // Switched on but not priced: still NGN only.
  await withUsd({ enabled: true, prices: false }, async () => {
    assert.equal((await checkout('business_pro', 'USD')).status, 400);
    assert.doesNotMatch(await subPage(), /data-pay-currency="USD"/);
  });
});

test('NGN checkout: Paystack is asked for exactly ₦199,000 in NGN; payment recorded in NGN; activation keeps NGN', async () => {
  const r = await checkout('business_pro', 'NGN');
  assert.equal(r.status, 303);
  const init = ps.calls.at(-1);
  assert.equal(init.path, '/transaction/initialize');
  assert.deepEqual([init.body.amount, init.body.currency, init.body.metadata.currency], [19900000, 'NGN', 'NGN']);
  const pay = await lastPay();
  assert.deepEqual([Number(pay.amount_minor), pay.currency, pay.status], [19900000, 'NGN', 'pending']);
  // A form without a currency (older page) still means NGN.
  assert.equal((await checkout('agency_vip')).status, 303);
  assert.equal((await lastPay()).currency, 'NGN');
  ps.tx[pay.reference].status = 'success';
  assert.equal((await hook({ event: 'charge.success', data: { ...ps.tx[pay.reference] } })).body.outcome, 'activated');
  assert.equal((await hook({ event: 'charge.success', data: { ...ps.tx[pay.reference] } })).body.outcome, 'already_applied', 'duplicate webhook');
  assert.equal(await sql1('SELECT subscription_currency FROM businesses WHERE id = $1', [A]), 'NGN');
});

test('when USD is confirmed and priced (future): USD checkout, records and activation stay in USD; an NGN payment for it never activates', async () => {
  await withUsd({ enabled: true, prices: true }, async () => {
    const page = await subPage();
    assert.match(page, /data-pay-currency="USD"/);
    assert.match(page, /data-pay-currency="NGN"/);
    const r = await checkout('business_pro', 'USD');
    assert.equal(r.status, 303);
    assert.deepEqual([ps.calls.at(-1).body.amount, ps.calls.at(-1).body.currency], [4900, 'USD']);
    const pay = await lastPay();
    assert.deepEqual([Number(pay.amount_minor), pay.currency], [4900, 'USD']);
    // Paid in the wrong currency (or converted somewhere): recorded, not activated.
    const wrong = await hook({ event: 'charge.success', data: { reference: pay.reference, amount: 4900, currency: 'NGN', status: 'success' } });
    assert.equal(wrong.body.outcome, 'mismatch');
    ps.tx[pay.reference].status = 'success';
    assert.equal((await hook({ event: 'charge.success', data: { ...ps.tx[pay.reference] } })).body.outcome, 'activated');
    const b = (await pool.query('SELECT subscription_currency, subscription_price_minor::int AS price FROM businesses WHERE id = $1', [A])).rows[0];
    assert.deepEqual(b, { subscription_currency: 'USD', price: 4900 });
    const audit = await sql1("SELECT details FROM audit_log WHERE business_id = $1 AND action = 'subscription.paid' ORDER BY id DESC LIMIT 1", [A]);
    assert.equal(audit.currency, 'USD');
  });
});

test('refunds: a repeated refund event counts once; a refund in another currency is never applied', async () => {
  await pool.query("UPDATE businesses SET subscription_status = 'trial', plan = NULL, subscription_expires_on = current_date + 2 WHERE id = $1", [A]);
  await checkout('business_pro', 'NGN');
  const pay = await lastPay();
  ps.tx[pay.reference].status = 'success';
  await hook({ event: 'charge.success', data: { ...ps.tx[pay.reference] } });
  const partial = { event: 'refund.processed', data: { id: 9001, transaction_reference: pay.reference, amount: 5000000, currency: 'NGN' } };
  assert.equal((await hook(partial)).body.outcome, 'partially_refunded');
  assert.equal((await hook(partial)).body.outcome, 'duplicate', 'Paystack retried the same refund');
  assert.equal(Number(await sql1('SELECT refunded_minor FROM subscription_payments WHERE reference = $1', [pay.reference])), 5000000, 'counted once');
  const usd = await hook({ event: 'refund.processed', data: { id: 9002, transaction_reference: pay.reference, amount: 1000, currency: 'USD' } });
  assert.equal(usd.body.outcome, 'currency_mismatch');
  assert.equal(Number(await sql1('SELECT refunded_minor FROM subscription_payments WHERE reference = $1', [pay.reference])), 5000000);
  assert.ok(await sql1("SELECT count(*)::int FROM audit_log WHERE action = 'subscription.refund_currency_mismatch'") === 1);
  assert.equal((await hook({ event: 'refund.processed', data: { id: 9003, transaction_reference: pay.reference, amount: 14900000, currency: 'NGN' } })).body.outcome, 'refunded');
});

test('Skyfly billing uses only Skyfly\'s own Paystack key and never writes a business\'s own payment records', async () => {
  assert.ok(ps.calls.length > 0);
  assert.ok(ps.calls.every((c) => c.auth === `Bearer ${SECRET}`));
  assert.equal(await sql1('SELECT count(*)::int FROM payment_transactions'), 0);
  assert.equal(await sql1('SELECT count(*)::int FROM orders'), 0);
  const admin = (await pool.query("SELECT details FROM audit_log WHERE action = 'subscription.checkout_started' ORDER BY id DESC LIMIT 1")).rows[0];
  assert.equal(admin.details.currency, 'NGN');
});
