// Stripe payment links on the business's OWN Stripe account (the Laros UK Campaign page): a signed Stripe
// webhook marks the matching Skyfly order Paid and sends one server-side Purchase to the page's pixel only.
// Stripe and Meta are stand-ins here: nothing is charged and nothing reaches real ad reports.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createHmac, randomBytes } from 'node:crypto';
import path from 'node:path';
import request from 'supertest';
import { setup, resetDatabase, csrfToken } from './helpers.js';
import { installPackagedPage } from '../src/services/packagedPages.js';
import { hashPassword } from '../src/lib/passwords.js';
import { encrypt } from '../src/lib/secrets.js';
import { CREDENTIALS, openCredential } from '../src/lib/credentials.js';

const metaCalls = [];
const mock = createServer((req, res) => {
  let body = ''; req.on('data', (c) => { body += c; });
  req.on('end', () => { metaCalls.push({ url: req.url, body: JSON.parse(body || '{}') }); res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('{"events_received":1}'); });
});
await new Promise((r) => mock.listen(0, r));
const encryptionKey = randomBytes(32);
const { pool, app } = setup({ encryptionKey, metaGraphBase: `http://127.0.0.1:${mock.address().port}/meta/v26.0` });
const MAIN = '1357015185691765';
const OTHER_ID = '1798662434594348';
const SECRET = 'whsec_testSecretForLaroseUk1234567890';
let larose; let other; let owner; let url; let otherUrl; let ngOrderId;

const sign = (raw, secret = SECRET, t = Math.floor(Date.now() / 1000)) => `t=${t},v1=${createHmac('sha256', secret).update(`${t}.${raw}`).digest('hex')}`;
let n = 0;
const sessionEvent = (ref, { amount = 12000, currency = 'gbp', paid = true, livemode = true, type = 'checkout.session.completed', id } = {}) => ({
  id: id ?? `evt_${(n += 1)}`, type, livemode, object: 'event',
  data: { object: { id: `cs_live_${n}`, object: 'checkout.session', mode: 'payment', client_reference_id: ref, amount_total: amount, currency,
    payment_status: paid ? 'paid' : 'unpaid', payment_intent: `pi_${n}`, payment_link: 'plink_power_glow' } },
});
const deliver = (u, event, { secret = SECRET, header } = {}) => {
  const raw = JSON.stringify(event);
  return request(app).post(u).set('Content-Type', 'application/json').set('Stripe-Signature', header ?? sign(raw, secret)).send(raw);
};
const ukOrder = async (key, product = 'uk-package-2', name = 'Jane Smith') => {
  const r = await request(app).post('/api/public/orders').set('Origin', 'null').send({
    landingPage: 'larose-uk', idempotencyKey: key,
    customer: { name, phone: '+447700900123', email: 'jane@example.co.uk', address: '10 Downing Street, London SW1A 2AA' },
    items: [{ product, quantity: 1 }],
  });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return (await pool.query('SELECT * FROM orders WHERE reference = $1', [r.body.reference])).rows[0];
};
const order = async (id) => (await pool.query('SELECT * FROM orders WHERE id = $1', [id])).rows[0];
const purchasesFor = (ref) => metaCalls.filter((c) => c.body?.data?.[0]?.event_name === 'Purchase' && c.body.data[0].event_id === `purchase_${ref}`);

before(async () => {
  await resetDatabase(pool);
  const hash = await hashPassword('correct-horse-battery');
  const user = async (email) => (await pool.query('INSERT INTO users (email, password_hash, name, email_verified_at) VALUES ($1, $2, $1, now()) RETURNING id', [email, hash])).rows[0].id;
  const o1 = await user('owner@larose.test');
  const o2 = await user('owner@other.test');
  await pool.query("INSERT INTO businesses (owner_id, name, slug, currency, subscription_status) VALUES ($1, 'Placeholder', 'placeholder-one', 'NGN', 'internal')", [o1]);
  ({ rows: [larose] } = await pool.query("INSERT INTO businesses (owner_id, name, slug, currency, subscription_status) VALUES ($1, 'Larose Natural Skincare Nigeria', 'larose-nigeria', 'NGN', 'internal') RETURNING id", [o1]));
  ({ rows: [other] } = await pool.query("INSERT INTO businesses (owner_id, name, slug, currency, subscription_status) VALUES ($1, 'Other Shop', 'other-shop', 'NGN', 'internal') RETURNING id", [o2]));
  await pool.query("INSERT INTO business_members (business_id, user_id, role) VALUES ($1, $2, 'owner'), ($3, $4, 'owner')", [larose.id, o1, other.id, o2]);
  // Pixels as in production: the main pixel and another all-pages ID, both with server Purchase set up here.
  for (const id of [MAIN, OTHER_ID]) {
    await pool.query(`INSERT INTO tracking_pixels (business_id, platform, name, pixel_id, enabled, all_pages, events, server_purchase, access_token_enc)
      VALUES ($1, 'meta', $2, $2, true, true, ARRAY['PageView','ViewContent','InitiateCheckout','Lead','Purchase'], true, $3)`, [larose.id, id, encrypt(encryptionKey, `TOKEN-${id}`)]);
  }
  // An existing Nigerian order (must never change).
  const { rows: [ng] } = await pool.query("INSERT INTO landing_pages (business_id, name, slug, status) VALUES ($1, 'Larose Nigeria', 'larosenigeria', 'active') RETURNING id", [larose.id]);
  ({ rows: [{ id: ngOrderId }] } = await pool.query(`INSERT INTO orders (business_id, landing_page_id, reference, access_token, idempotency_key, request_fingerprint, customer_name, phone, address, currency, total_minor, status, payment_status, source)
    VALUES ($1, $2, 'LR-NGOLD01', 'tok', 'ng-old-order-0000000001', 'fp', 'Ada Obi', '+2348031234567', 'Lagos', 'NGN', 2650000, 'pending', 'unpaid', 'web') RETURNING id`, [larose.id, ng.id]));
  const r = await installPackagedPage(pool, { publicBaseUrl: 'http://skyfly.test' }, path.resolve('landing-pages/install/larose-uk'), { log: { log: () => {}, error: () => {} } });
  assert.equal(r.status, 'published', JSON.stringify(r));

  owner = request.agent(app);
  let _csrf = await csrfToken(owner, '/login');
  await owner.post('/login').type('form').send({ _csrf, email: 'owner@larose.test', password: 'correct-horse-battery' }).expect(302);
  const pay = `/businesses/${larose.id}/payments`;
  _csrf = await csrfToken(owner, pay);
  await owner.post(`${pay}/stripe-links/endpoint`).type('form').send({ _csrf }).expect(302);
  let page = await owner.get(pay).expect(200);
  url = new URL(/data-link-url[^>]*>([^<]+)</.exec(page.text)[1]).pathname;
  _csrf = await csrfToken(owner, pay);
  await owner.post(`${pay}/stripe-links/secret`).type('form').send({ _csrf, signing_secret: SECRET }).expect(302);
  page = await owner.get(pay).expect(200);
  assert.ok(!page.text.includes(SECRET), 'the signing secret is never shown again');

  // The other business has its own endpoint and secret.
  const { rows: [t] } = await pool.query("INSERT INTO stripe_link_webhooks (business_id, token, signing_secret_enc) VALUES ($1, 'otherbusinesstoken123', $2) RETURNING token", [other.id, encrypt(encryptionKey, 'whsec_otherBusinessSecret12345678')]);
  otherUrl = `/webhooks/stripe/payment-links/${t.token}`;
});
after(() => { mock.close(); return pool.end(); });

test('the secret is stored encrypted; the endpoint address is shown to the owner only', async () => {
  const { rows: [e] } = await pool.query('SELECT business_id, cred_id, token, signing_secret_enc FROM stripe_link_webhooks WHERE business_id = $1', [larose.id]);
  assert.ok(e.signing_secret_enc.startsWith('v2.') && !e.signing_secret_enc.includes('whsec_'));
  // Sealed for this business and this endpoint's credential record only.
  assert.match(openCredential({ encryptionKey }, CREDENTIALS.stripe_link_signing_secret, e), /^whsec_/);
  assert.throws(() => openCredential({ encryptionKey }, CREDENTIALS.stripe_link_signing_secret, { ...e, business_id: Number(e.business_id) + 1 }), /can't be used/);
  assert.equal(url, `/webhooks/stripe/payment-links/${e.token}`);
  const _csrf = await csrfToken(owner, `/businesses/${larose.id}/payments`);
  const bad = await owner.post(`/businesses/${larose.id}/payments/stripe-links/secret`).type('form').send({ _csrf, signing_secret: 'sk_live_nope' });
  assert.equal(bad.status, 400);
  assert.match(bad.text, /starts with whsec_/);
});

test('a signed live payment for £120 marks the UK order Paid and sends one Purchase, to pixel 1357015185691765 only', async () => {
  const o = await ukOrder('uk-link-order-000000001');
  assert.equal(o.currency, 'GBP');
  assert.equal(Number(o.total_minor), 12000);
  assert.equal(o.payment_status, 'unpaid');
  const before0 = metaCalls.length;
  const res = await deliver(url, sessionEvent(o.reference)).expect(200);
  assert.equal(res.body.outcome, 'paid');
  assert.equal((await order(o.id)).payment_status, 'paid');
  const { rows: hist } = await pool.query("SELECT from_status, to_status, note, changed_by FROM order_status_history WHERE order_id = $1 AND kind = 'payment'", [o.id]);
  assert.equal(hist.length, 1);
  assert.equal(hist[0].changed_by, null);
  assert.match(hist[0].note, /signed Stripe webhook/);
  const sent = metaCalls.slice(before0);
  assert.equal(sent.length, 1);
  assert.ok(sent[0].url.startsWith(`/meta/v26.0/${MAIN}/events`));
  assert.equal(sent[0].body.data[0].event_id, `purchase_${o.reference}`);
  assert.equal(sent[0].body.data[0].custom_data.currency, 'GBP');
  assert.equal(Number(sent[0].body.data[0].custom_data.value), 120);
});

test('repeated deliveries and a second event for the same order change nothing and send no second Purchase', async () => {
  const o = await ukOrder('uk-link-order-000000002', 'uk-package-1', 'Ama Mensah');
  assert.equal(Number(o.total_minor), 7500);
  const ev = sessionEvent(o.reference, { amount: 7500 });
  assert.equal((await deliver(url, ev).expect(200)).body.outcome, 'paid');
  assert.equal((await deliver(url, ev).expect(200)).body.duplicate, true);
  const again = await deliver(url, sessionEvent(o.reference, { amount: 7500, type: 'checkout.session.async_payment_succeeded' })).expect(200);
  assert.equal(again.body.outcome, 'already_paid');
  assert.equal(purchasesFor(o.reference).length, 1);
  const { rows } = await pool.query("SELECT count(*)::int AS n FROM order_status_history WHERE order_id = $1 AND kind = 'payment'", [o.id]);
  assert.equal(rows[0].n, 1);
});

test('wrong amount, wrong currency, unpaid, no reference, unknown order: recorded, never marked Paid', async () => {
  const o = await ukOrder('uk-link-order-000000003', 'uk-package-2', 'Kofi Boateng');
  const out = async (ev) => (await deliver(url, ev).expect(200)).body.outcome;
  assert.equal(await out(sessionEvent(o.reference, { amount: 7500 })), 'mismatch_amount');
  assert.equal(await out(sessionEvent(o.reference, { currency: 'usd' })), 'mismatch_currency');
  assert.equal(await out(sessionEvent(o.reference, { paid: false })), 'awaiting_payment');
  assert.equal(await out(sessionEvent(null)), 'no_reference');
  assert.equal(await out(sessionEvent('LR-DOESNOTEXIST')), 'no_matching_order');
  assert.equal(await out({ id: 'evt_other_type', type: 'charge.succeeded', livemode: true, data: { object: {} } }), 'ignored');
  assert.equal((await order(o.id)).payment_status, 'unpaid');
  assert.equal(purchasesFor(o.reference).length, 0);
  const page = await owner.get(`/businesses/${larose.id}/payments`).expect(200);
  assert.match(page.text, /mismatch_amount/);
  assert.match(page.text, /Marked Paid/);
});

test('bad or old signatures, other secrets and unknown addresses are refused', async () => {
  const o = await ukOrder('uk-link-order-000000004', 'uk-package-2', 'Efua Ansah');
  await deliver(url, sessionEvent(o.reference), { secret: 'whsec_somebodyElsesSecret123456' }).expect(400);
  const ev = sessionEvent(o.reference); const raw = JSON.stringify(ev);
  await deliver(url, ev, { header: sign(raw, SECRET, Math.floor(Date.now() / 1000) - 3600) }).expect(400);
  await deliver(url, ev, { header: 'garbage' }).expect(400);
  await deliver('/webhooks/stripe/payment-links/notarealtoken0000', ev).expect(404);
  assert.equal((await order(o.id)).payment_status, 'unpaid');
});

test('another business cannot mark Laros orders Paid, even with a valid signature for its own endpoint', async () => {
  const o = await ukOrder('uk-link-order-000000005', 'uk-package-2', 'Yaw Darko');
  const res = await deliver(otherUrl, sessionEvent(o.reference), { secret: 'whsec_otherBusinessSecret12345678' }).expect(200);
  assert.equal(res.body.outcome, 'no_matching_order');
  assert.equal((await order(o.id)).payment_status, 'unpaid');
});

test('Stripe test-mode events never mark a real order Paid; they mark a TEST ORDER Paid without any Purchase', async () => {
  const real = await ukOrder('uk-link-order-000000006', 'uk-package-2', 'Abena Owusu');
  assert.equal((await deliver(url, sessionEvent(real.reference, { livemode: false })).expect(200)).body.outcome, 'test_event');
  assert.equal((await order(real.id)).payment_status, 'unpaid');
  const t = await ukOrder('uk-link-order-000000007', 'uk-package-2', 'TEST ORDER Boss Lady');
  assert.equal(t.is_test, true);
  const before0 = metaCalls.length;
  assert.equal((await deliver(url, sessionEvent(t.reference, { livemode: false })).expect(200)).body.outcome, 'paid');
  assert.equal((await order(t.id)).payment_status, 'paid');
  assert.equal(metaCalls.length, before0, 'a test order never sends a real Purchase');
  // A live payment for a test order is not applied.
  const t2 = await ukOrder('uk-link-order-000000008', 'uk-package-2', 'TEST ORDER Two');
  assert.equal((await deliver(url, sessionEvent(t2.reference)).expect(200)).body.outcome, 'test_order_live_payment');
});

test('nothing else changes: the Nigerian order, the pixels and the UK page limit stay as they were', async () => {
  const ng = await order(ngOrderId);
  assert.equal(ng.payment_status, 'unpaid');
  const { rows } = await pool.query('SELECT pixel_id, enabled, all_pages FROM tracking_pixels WHERE business_id = $1 ORDER BY id', [larose.id]);
  assert.deepEqual(rows.map((r) => [r.pixel_id, r.enabled, r.all_pages]), [[MAIN, true, true], [OTHER_ID, true, true]]);
  assert.equal(metaCalls.filter((c) => c.url.includes(`/${OTHER_ID}/`)).length, 0, 'the UK page never sends to the other pixel');
  const { rows: [uk] } = await pool.query("SELECT purchase_on_payment, pixel_allowlist FROM landing_pages WHERE slug = 'larose-uk'");
  assert.equal(uk.purchase_on_payment, true);
  assert.equal(uk.pixel_allowlist.length, 1);
});
