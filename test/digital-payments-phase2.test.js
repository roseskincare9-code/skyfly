// Skyfly digital product payments, Phase 2 (ScaleForge Business Hub, Paystack TEST MODE, stand-in Paystack API):
//   - every product pays on a checkout Skyfly opens; Skyfly only ever asks Paystack about its own references and
//     payments (the Paystack account is shared with Larose Skincare): no transaction lists, no other references;
//   - per-product payment settings (Paystack on/off, confirmation message, private access instructions), Hub only;
//   - access shown and emailed only after the verified payment, once; removed by a refund;
//   - refunds: requested by the owner through Paystack, or made in the Paystack dashboard, found without the webhook.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createHmac } from 'node:crypto';
import request from 'supertest';
import { setup, resetDatabase, signUp, openClientSignup, csrfToken } from './helpers.js';
import { installPackagedPages } from '../src/services/packagedPages.js';
import { ensureScaleForgeHub } from '../src/services/setup.js';
import { reconcilePayments } from '../src/services/payments.js';
import { clearOriginCache } from '../src/lib/origins.js';

const SECRET = 'sk_test_phase2_only';
// Stand-in Paystack (same requests and replies as https://api.paystack.co): records every request.
const ps = { calls: [], init: {}, status: {}, refunds: [], nextRefund: 500 };
const paystack = createServer(async (req, res) => {
  let raw = ''; for await (const c of req) raw += c;
  const url = new URL(req.url, 'http://x');
  ps.calls.push({ method: req.method, path: url.pathname, query: Object.fromEntries(url.searchParams), body: raw ? JSON.parse(raw) : null });
  const json = (o, s = 200) => { res.writeHead(s, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
  if (req.headers.authorization !== `Bearer ${SECRET}`) return json({ status: false, message: 'Invalid key' }, 401);
  if (url.pathname === '/transaction/initialize') {
    const b = JSON.parse(raw); ps.init[b.reference] = { ...b, id: 880000 + Object.keys(ps.init).length };
    return json({ status: true, data: { authorization_url: `https://checkout.paystack.com/${b.reference}`, reference: b.reference } });
  }
  const v = /^\/transaction\/verify\/(.+)$/.exec(url.pathname);
  if (v) {
    const ref = decodeURIComponent(v[1]); const i = ps.init[ref];
    if (!i) return json({ status: false, message: 'Transaction reference not found' }, 400);
    return json({ status: true, data: { id: i.id, reference: ref, status: ps.status[ref] ?? 'abandoned', amount: i.amount, currency: 'NGN', domain: 'test' } });
  }
  if (url.pathname === '/refund' && req.method === 'POST') {
    const b = JSON.parse(raw); const tx = Object.values(ps.init).find((i) => String(i.id) === String(b.transaction));
    if (!tx) return json({ status: false, message: 'Transaction not found' }, 400);
    const r = { id: ps.nextRefund += 1, transaction: { id: tx.id, reference: tx.reference }, amount: tx.amount, currency: 'NGN', status: 'pending', domain: 'test' };
    ps.refunds.push(r);
    return json({ status: true, message: 'Refund has been queued for processing', data: r });
  }
  if (url.pathname === '/refund' && req.method === 'GET') {
    // Like Paystack: only the refunds of the transaction asked about.
    return json({ status: true, data: ps.refunds.filter((r) => String(r.transaction.id) === String(url.searchParams.get('transaction'))).map((r) => ({ ...r, transaction: r.transaction.id })) });
  }
  json({ status: false, message: 'not stood in' }, 404);
});
// Stand-in email provider (Resend's API shape): records every email.
const mail = [];
const emailApi = createServer(async (req, res) => {
  let raw = ''; for await (const c of req) raw += c;
  mail.push(JSON.parse(raw || '{}'));
  res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ id: `em_${mail.length}` }));
});
await new Promise((r) => paystack.listen(0, r));
await new Promise((r) => emailApi.listen(0, r));
const { pool, app: ex, config } = setup({
  allowedOrigins: [], publicBaseUrl: 'http://skyfly.test',
  payments: { paystackOrders: { secretKey: SECRET, mode: 'test', apiBase: `http://127.0.0.1:${paystack.address().port}` } },
  notifyEmail: { provider: 'resend', apiKey: 're_test_not_real_000', fromEmail: 'no-reply@getskyfly.test', fromName: 'Skyfly' },
  emailApiBase: `http://127.0.0.1:${emailApi.address().port}`,
});
const app = ex.listen(0);
const quiet = { log: () => {}, error: () => {} };
const one = async (q, p = []) => (await pool.query(q, p)).rows[0];
let hub; let owner; let laroseOwner; let larose; let n = 0;
const ACCESS = 'Join the class here: https://t.me/+private-ai-class\nUse code AI2026.';

const enrol = (slug, customer = {}) => request(app).post('/api/public/orders').set('Origin', 'null').send({
  landingPage: slug, idempotencyKey: `phase2-${++n}-000000000000`, paymentMethod: 'paystack',
  customer: { name: 'Ada Learner', phone: `0803${String(3000000 + n)}`, email: `ada${n}@example.com`, address: '', state: '', ...customer },
  items: [{ product: slug, quantity: 1 }] });
const orderOf = (ref) => one('SELECT * FROM orders WHERE reference = $1', [ref]);
const page = (o) => request(app).get(`/o/${o.reference}?t=${o.access_token}`);
const back = (o) => request(app).get(`/pay/paystack/return?o=${o.reference}&t=${o.access_token}`);
const productId = (code) => one('SELECT id FROM products WHERE business_id = $1 AND code = $2', [hub, code]).then((r) => r.id);
async function saveSettings(code, { paystack = true, confirmation = '', access = '' }) {
  const id = await productId(code);
  const p = await one('SELECT * FROM products WHERE id = $1', [id]);
  const token = await csrfToken(owner, `/businesses/${hub}/products`);
  return owner.post(`/businesses/${hub}/products/${id}`).type('form').send({
    _csrf: token, name: p.name, price: String(Number(p.price_minor) / 100), sort_order: String(p.sort_order), active: 'on',
    payment_settings: '1', ...(paystack ? { paystack_enabled: 'on' } : {}), confirmation_message: confirmation, access_instructions: access });
}
async function paid(slug, customer = {}) {
  const r = await enrol(slug, customer);
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const ref = Object.keys(ps.init).at(-1);
  ps.status[ref] = 'success';
  await back(await orderOf(r.body.reference)).expect(302);
  const o = await orderOf(r.body.reference);
  assert.equal(o.payment_status, 'paid');
  return { o, ref, txId: ps.init[ref].id };
}

before(async () => {
  await resetDatabase(pool); await openClientSignup(pool);
  owner = await signUp(app, { name: 'Platform owner', email: 'laroseskincare3@gmail.com' });
  hub = (await ensureScaleForgeHub(pool, quiet)).businessId;
  laroseOwner = await signUp(app, { name: 'Larose owner', email: 'owner@larose.test', business: 'Larose Natural Skincare Nigeria' });
  larose = await one("SELECT id FROM businesses WHERE name = 'Larose Natural Skincare Nigeria'");
  await pool.query("INSERT INTO products (business_id, code, name, price_minor) VALUES ($1, 'glow', 'Glow set', 2350000)", [larose.id]);
  const out = await installPackagedPages(pool, { publicBaseUrl: 'http://skyfly.test', pagesBaseUrl: '' }, { log: quiet });
  // These tests sell the courses through Skyfly's Paystack checkout: the packaged Selar links are taken off.
  await pool.query('UPDATE products SET external_checkout_url = NULL');
  assert.equal(out.filter((r) => r.status === 'published').length, 3);
  await pool.query('UPDATE landing_pages SET test_mode = true WHERE business_id = $1', [hub]);
  clearOriginCache();
});
after(async () => { app.close(); paystack.close(); emailApi.close(); await pool.end(); });

test('the three courses keep their prices; payment settings default to Paystack on, nothing private set', async () => {
  const { rows } = await pool.query('SELECT code, price_minor, paystack_enabled, confirmation_message, access_instructions, payment_link FROM products WHERE business_id = $1 ORDER BY sort_order', [hub]);
  assert.deepEqual(rows.map((r) => [r.code, Number(r.price_minor), r.paystack_enabled, r.confirmation_message, r.access_instructions, r.payment_link]), [
    ['ai-content-creation-monetisation', 750000, true, null, null, null],
    ['whatsapp-business-sales-mastery', 750000, true, null, null, null],
    ['meta-ads-mastery', 1500000, true, null, null, null],
  ]);
});

test('payment settings: the Hub owner sets them per product; Larose has no such settings and cannot set them', async () => {
  const form = await owner.get(`/businesses/${hub}/products`).expect(200);
  assert.equal((form.text.match(/data-payment-settings/g) || []).length, 3);
  assert.doesNotMatch(form.text, /payment_link/);
  await saveSettings('ai-content-creation-monetisation', { confirmation: 'Welcome to the AI Academy!', access: ACCESS }).then((r) => assert.equal(r.status, 302, r.text));
  const p = await one("SELECT paystack_enabled, confirmation_message, access_instructions FROM products WHERE business_id = $1 AND code = 'ai-content-creation-monetisation'", [hub]);
  assert.deepEqual([p.paystack_enabled, p.confirmation_message, p.access_instructions], [true, 'Welcome to the AI Academy!', ACCESS]);
  assert.equal((await one("SELECT count(*)::int AS n FROM audit_log WHERE action = 'product.payment_settings' AND business_id = $1", [hub])).n, 1);
  // Larose: no payment settings on its Products screen; sending them changes nothing.
  const lform = await laroseOwner.get(`/businesses/${larose.id}/products`).expect(200);
  assert.doesNotMatch(lform.text, /data-payment-settings/);
  const glow = await one("SELECT * FROM products WHERE business_id = $1 AND code = 'glow'", [larose.id]);
  const token = await csrfToken(laroseOwner, `/businesses/${larose.id}/products`);
  await laroseOwner.post(`/businesses/${larose.id}/products/${glow.id}`).type('form').send({ _csrf: token, name: glow.name, price: '23500', sort_order: '0', active: 'on', payment_settings: '1', access_instructions: 'x' }).expect(302);
  const g2 = await one('SELECT price_minor, paystack_enabled, access_instructions FROM products WHERE id = $1', [glow.id]);
  assert.deepEqual([Number(g2.price_minor), g2.paystack_enabled, g2.access_instructions], [2350000, true, null]);
  // Larose cannot reach the Hub's products by changing the address.
  const hubProduct = await productId('ai-content-creation-monetisation');
  const t2 = await csrfToken(laroseOwner, `/businesses/${larose.id}/products`);
  const cross = await laroseOwner.post(`/businesses/${hub}/products/${hubProduct}`).type('form').send({ _csrf: t2, name: 'x', price: '1', payment_settings: '1', access_instructions: 'stolen' });
  assert.ok([403, 404].includes(cross.status), String(cross.status));
  assert.equal((await one('SELECT access_instructions FROM products WHERE id = $1', [hubProduct])).access_instructions, ACCESS);
});

test('Paystack turned off for one product: its page offers no order form, the server takes no order; on again, it works', async () => {
  await saveSettings('whatsapp-business-sales-mastery', { paystack: false }).then((r) => assert.equal(r.status, 302));
  const cat = (await request(app).get('/api/public/pages/whatsapp-business-sales-mastery/catalog').set('Origin', 'null')).body;
  assert.deepEqual(cat.products[0].pay, { paystack: false });
  const before = await one('SELECT count(*)::int AS n FROM orders WHERE business_id = $1', [hub]);
  const r = await enrol('whatsapp-business-sales-mastery');
  assert.equal(r.status, 409);
  assert.equal(r.body.error, 'PAYMENT_REQUIRED');
  assert.equal((await one('SELECT count(*)::int AS n FROM orders WHERE business_id = $1', [hub])).n, before.n);
  // The other courses are unaffected.
  assert.deepEqual((await request(app).get('/api/public/pages/meta-ads-mastery/catalog').set('Origin', 'null')).body.products[0].pay, { paystack: true });
  await saveSettings('whatsapp-business-sales-mastery', { paystack: true });
  assert.equal((await enrol('whatsapp-business-sales-mastery')).status, 201);
});

test('access instructions: never public, never before the verified payment; after it, shown once enrolled and emailed once', async () => {
  // Never on the public page or in its catalog.
  const pub = await request(app).get('/p/ai-content-creation-monetisation/').expect(200);
  const cat = await request(app).get('/api/public/pages/ai-content-creation-monetisation/catalog').set('Origin', 'null');
  for (const text of [pub.text, cat.text]) { assert.ok(!text.includes('t.me/+private-ai-class')); assert.ok(!text.includes('AI2026')); }
  const toCustomer = () => mail.filter((m) => (m.to ?? [])[0] === 'access@example.com');
  const mails = 0;
  const r = await enrol('ai-content-creation-monetisation', { email: 'access@example.com' });
  const o0 = await orderOf(r.body.reference);
  // Before payment: the payment status page, without the access.
  const wait = await page(o0);
  assert.ok(!wait.text.includes('private-ai-class'));
  assert.ok(!r.text.includes('private-ai-class'), 'not in the order reply either');
  assert.equal(toCustomer().length, mails, 'no email before payment');
  // Paid (verified with Paystack on return).
  const ref = Object.keys(ps.init).at(-1); ps.status[ref] = 'success';
  await back(o0).expect(302);
  const o = await orderOf(r.body.reference);
  assert.equal(o.payment_status, 'paid');
  const done = await page(o).expect(200);
  assert.match(done.text, /data-access-instructions/);
  assert.match(done.text, /Welcome to the AI Academy!/);
  assert.match(done.text, /<a href="https:\/\/t\.me\/\+private-ai-class" target="_blank" rel="noopener noreferrer">/);
  assert.match(done.text, /Use code AI2026\./);
  // One email, to the customer, with the access.
  assert.equal(toCustomer().length, mails + 1);
  const m = toCustomer().at(-1);
  assert.deepEqual(m.to, ['access@example.com']);
  assert.match(m.subject, /enrolled: AI Content Creation & Monetisation Academy/);
  assert.match(m.text, /t\.me\/\+private-ai-class/);
  assert.match(m.text, new RegExp(`/o/${o.reference}\\?t=${o.access_token}`));
  assert.ok(o.access_emailed_at);
  // A later confirmation of the same payment (webhook, background check) sends nothing again.
  const body = JSON.stringify({ event: 'charge.success', data: { id: ps.init[ref].id, reference: ref, amount: 750000, currency: 'NGN', status: 'success', domain: 'test' } });
  await request(app).post('/webhooks/paystack/orders').set('Content-Type', 'application/json').set('x-paystack-signature', createHmac('sha512', SECRET).update(body).digest('hex')).send(body).expect(200);
  await reconcilePayments(pool, config);
  assert.equal(toCustomer().length, mails + 1);
  // The owner can resend it (for example after changing the access instructions); Larose cannot, for a Hub order.
  const lt = await csrfToken(laroseOwner, `/businesses/${larose.id}/orders`);
  const cross = await laroseOwner.post(`/businesses/${hub}/orders/${o.id}/access-email`).type('form').send({ _csrf: lt });
  assert.ok([403, 404].includes(cross.status));
  const crossOwn = await laroseOwner.post(`/businesses/${larose.id}/orders/${o.id}/access-email`).type('form').send({ _csrf: lt });
  assert.equal(crossOwn.status, 404);
  assert.equal(toCustomer().length, mails + 1);
  const t = await csrfToken(owner, `/businesses/${hub}/orders/${o.id}`);
  await owner.post(`/businesses/${hub}/orders/${o.id}/access-email`).type('form').send({ _csrf: t }).expect(302);
  assert.equal(toCustomer().length, mails + 2);
});

test('owner text is escaped on the customer page and in the email (no script from a confirmation message)', async () => {
  await saveSettings('meta-ads-mastery', { confirmation: '<script>alert(1)</script> Welcome', access: 'Join: https://example.com/class"><img src=x onerror=alert(1)>' });
  const { o } = await paid('meta-ads-mastery', { email: 'xss@example.com' });
  const html = (await page(o)).text;
  assert.ok(!html.includes('<script>alert(1)</script>'));
  assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt; Welcome'));
  assert.ok(!html.includes('<img src=x'));
  const m = mail.filter((x) => (x.to ?? [])[0] === 'xss@example.com').at(-1);
  assert.ok(!m.html.includes('<script>') && !m.html.includes('<img src=x'));
  await saveSettings('meta-ads-mastery', {});
});

test('refund requested in Skyfly: Paystack is asked for that payment only; Refunded and access removed when Paystack processes it', async () => {
  const { o, txId } = await paid('ai-content-creation-monetisation', { email: 'refund@example.com' });
  assert.equal((await one("SELECT count(*)::int AS n FROM enrolments WHERE order_id = $1 AND status = 'active'", [o.id])).n, 1);
  const view = await owner.get(`/businesses/${hub}/orders/${o.id}`).expect(200);
  assert.match(view.text, /data-refund/);
  ps.calls.length = 0;
  const t = await csrfToken(owner, `/businesses/${hub}/orders/${o.id}`);
  await owner.post(`/businesses/${hub}/orders/${o.id}/payment/refund`).type('form').send({ _csrf: t }).expect(302);
  assert.deepEqual(ps.calls.map((c) => [c.method, c.path, c.body?.transaction]), [['POST', '/refund', String(txId)]]);
  const pending = await one("SELECT status, provider_ref, amount_minor FROM payment_transactions WHERE order_id = $1 AND kind = 'refund'", [o.id]);
  assert.deepEqual([pending.status, Number(pending.amount_minor)], ['pending', 750000]);
  assert.match(pending.provider_ref, /^refund-\d+$/);
  assert.equal((await orderOf(o.reference)).payment_status, 'paid', 'not Refunded until Paystack processes it');
  const v2 = await owner.get(`/businesses/${hub}/orders/${o.id}`).expect(200);
  assert.match(v2.text, /data-refund-pending/);
  assert.doesNotMatch(v2.text, /<details data-refund/);
  // A second request (double click, other tab) is refused without asking Paystack.
  const t2 = await csrfToken(owner, `/businesses/${hub}/orders/${o.id}`);
  const again = await owner.post(`/businesses/${hub}/orders/${o.id}/payment/refund`).type('form').send({ _csrf: t2 });
  assert.equal(again.status, 400);
  assert.equal(ps.calls.filter((c) => c.path === '/refund' && c.method === 'POST').length, 1);
  // Paystack processes it; the background check finds it.
  ps.refunds.find((r) => String(r.transaction.id) === String(txId)).status = 'processed';
  await pool.query("UPDATE payment_transactions SET refund_checked_at = now() - interval '11 minutes' WHERE order_id = $1 AND kind = 'payment'", [o.id]);
  await reconcilePayments(pool, config);
  const after = await orderOf(o.reference);
  assert.equal(after.payment_status, 'refunded');
  assert.equal((await one("SELECT status FROM enrolments WHERE order_id = $1", [o.id])).status, 'revoked');
  assert.equal((await one("SELECT status FROM payment_transactions WHERE order_id = $1 AND kind = 'refund'", [o.id])).status, 'refunded');
  // The customer's page no longer shows the access.
  assert.ok(!(await page(after)).text.includes('private-ai-class'));
});

test('refund made in the Paystack dashboard: found without the webhook, by asking about Skyfly\'s own payment only', async () => {
  const { o, txId } = await paid('whatsapp-business-sales-mastery', { email: 'dashrefund@example.com' });
  // The owner refunds in the Paystack dashboard (Skyfly is not told).
  ps.refunds.push({ id: ps.nextRefund += 1, transaction: { id: txId }, amount: 750000, currency: 'NGN', status: 'processed', domain: 'test' });
  // A refund of some other transaction on the shared account (a Larose sale) exists too.
  ps.refunds.push({ id: ps.nextRefund += 1, transaction: { id: 123456789 }, amount: 2350000, currency: 'NGN', status: 'processed', domain: 'test' });
  ps.calls.length = 0;
  await reconcilePayments(pool, config);
  assert.equal((await orderOf(o.reference)).payment_status, 'refunded');
  assert.equal((await one('SELECT status FROM enrolments WHERE order_id = $1', [o.id])).status, 'revoked');
  // Every question to Paystack named one of Skyfly's own payments; no transaction or refund lists of the account.
  const own = new Set((await pool.query("SELECT provider_payment_id FROM payment_transactions WHERE provider = 'paystack' AND kind = 'payment' AND provider_payment_id IS NOT NULL")).rows.map((r) => r.provider_payment_id));
  for (const c of ps.calls) {
    assert.notEqual(c.path, '/transaction', 'never lists the account\'s transactions');
    if (c.path === '/refund') assert.ok(own.has(c.query.transaction), `refunds asked only for Skyfly's payments (${c.query.transaction})`);
    if (c.path.startsWith('/transaction/verify/')) assert.ok(ps.init[decodeURIComponent(c.path.split('/').pop())], 'verify only Skyfly references');
  }
  assert.equal((await one("SELECT count(*)::int AS n FROM payment_transactions WHERE provider_payment_id = '123456789'")).n, 0, 'nothing about the other refund');
  // Checked again only after its interval: an immediate second run asks Paystack nothing more about it.
  ps.calls.length = 0;
  await reconcilePayments(pool, config);
  assert.equal(ps.calls.filter((c) => c.path === '/refund' && c.query.transaction === String(txId)).length, 0);
});

test('a webhook for a payment Skyfly did not open (a Larose sale on the shared account) is ignored and nothing about it is kept', async () => {
  const before = await one('SELECT count(*)::int AS n FROM payment_webhook_events');
  const body = JSON.stringify({ event: 'charge.success', data: { id: 99887766, reference: 'T-larose-sale-001', amount: 2350000, currency: 'NGN', status: 'success', domain: 'test', customer: { email: 'buyer@larose.test' } } });
  const r = await request(app).post('/webhooks/paystack/orders').set('Content-Type', 'application/json').set('x-paystack-signature', createHmac('sha512', SECRET).update(body).digest('hex')).send(body).expect(200);
  assert.equal(r.body.outcome, 'ignored');
  assert.equal((await one('SELECT count(*)::int AS n FROM payment_webhook_events')).n, before.n);
  assert.equal((await one("SELECT count(*)::int AS n FROM payment_transactions WHERE provider_ref = 'T-larose-sale-001'")).n, 0);
  assert.equal((await one("SELECT count(*)::int AS n FROM paystack_link_payments")).n, 0);
  assert.equal((await one('SELECT count(*)::int AS n FROM orders WHERE business_id = $1', [larose.id])).n, 0);
});
