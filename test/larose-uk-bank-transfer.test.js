// Larose UK page, Package 1 (£75) can also be paid by UK bank transfer (an extra option next to Stripe) (Payoneer GBP receiving account in Citibank's name):
// the shipped one-time page update, the order saved as AWAITING PAYMENT, the customer's payment instructions page
// with the exact bank details, the one "I HAVE PAID — CONFIRM MY ORDER" button (back to the order page, no WhatsApp before the
// payment is verified; never marks anything paid), and the review in the dashboard (only an owner or manager verifies money; staff cannot; another business sees nothing).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, cpSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import request from 'supertest';
import { setup, resetDatabase, csrfToken } from './helpers.js';
import { installPackagedPage, applyPackagedUpdates, applyConnect } from '../src/services/packagedPages.js';
import { hashPassword } from '../src/lib/passwords.js';
import { confirmationText } from '../src/services/bankTransfer.js';

const SRC = path.resolve('landing-pages/install/larose-uk');
const { pool, app } = setup({ allowedOrigins: [] });
const quiet = { log: () => {}, error: () => {} };
const cfg = { publicBaseUrl: 'http://skyfly.test' };
const BANK = [
  ['Bank', 'Citibank'], ['Beneficiary', 'LAROSE SKINCARE LLC'], ['Transfer type', 'Local transfer'], ['Sort code', '18-50-08'],
  ['Account number', '57227272'], ['IBAN', 'GB88CITI18500857227272'], ['BIC/SWIFT', 'CITIGB2L'],
  ['Bank address', 'Canada Square, Canary Wharf, London, E14 5LB, United Kingdom'],
];
let larose; let other; let pageId; let dir; let base;
const agents = {};

function packageFor(business) {
  const d = mkdtempSync(path.join(tmpdir(), 'pkg-uk-bt-'));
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
const order = (key, product, extra = {}) => request(app).post('/api/public/orders').set('Origin', 'null').send({
  landingPage: 'larose-uk', idempotencyKey: key, paymentMethod: 'bank_transfer',
  customer: { name: 'TEST ORDER Jane Smith', phone: '+447700900123', email: 'jane@example.co.uk', address: '1 Test Street, London' },
  items: [{ product, quantity: 1 }], ...extra,
});
const pathOf = (url) => new URL(url).pathname + new URL(url).search;
async function csrfOf(agent, url) {
  const res = await agent.get(url).expect(200);
  return res.text.match(/name="_csrf" value="([^"]+)"/)[1];
}

before(async () => {
  await resetDatabase(pool);
  const hash = await hashPassword('correct-horse-battery');
  const user = async (email, name) => (await pool.query('INSERT INTO users (email, password_hash, name, email_verified_at) VALUES ($1, $2, $3, now()) RETURNING id', [email, hash, name])).rows[0].id;
  const owner = await user('owner@larose.test', 'Larose Owner');
  ({ rows: [larose] } = await pool.query("INSERT INTO businesses (owner_id, name, slug, currency, subscription_status) VALUES ($1, 'Larose Natural Skincare Nigeria', 'larose-nigeria', 'NGN', 'internal') RETURNING id, slug", [owner]));
  await pool.query("INSERT INTO business_members (business_id, user_id, role) VALUES ($1, $2, 'owner')", [larose.id, owner]);
  for (const [email, role] of [['manager@larose.test', 'manager'], ['staff@larose.test', 'staff']]) {
    await pool.query('INSERT INTO business_members (business_id, user_id, role) VALUES ($1, $2, $3)', [larose.id, await user(email, role), role]);
  }
  const o2 = await user('owner@other.test', 'Other');
  ({ rows: [other] } = await pool.query("INSERT INTO businesses (owner_id, name, slug, currency, subscription_status) VALUES ($1, 'Other Shop', 'other-shop', 'NGN', 'internal') RETURNING id, slug", [o2]));
  await pool.query("INSERT INTO business_members (business_id, user_id, role) VALUES ($1, $2, 'owner')", [other.id, o2]);
  dir = packageFor(larose);
  const r = await installPackagedPage(pool, cfg, dir, { log: quiet });
  assert.equal(r.status, 'published', JSON.stringify(r));
  pageId = r.pageId;
  base = `/businesses/${larose.id}`;
  for (const k of ['owner@larose.test', 'manager@larose.test', 'staff@larose.test', 'owner@other.test']) agents[k] = await signIn(k);
});
after(() => pool.end());

test('the shipped update: exact edits on the page as installed; BOTH Stripe links kept; above the script only two wording lines and the Package 1 payment choice change', () => {
  const m = JSON.parse(readFileSync(path.join(SRC, 'manifest.json'), 'utf8'));
  const [u] = m.updates;
  assert.equal(u.id, '2026-12-20-package-1-bank-transfer-option');
  assert.deepEqual(u.bankTransfer.details.map((d) => [d.label, d.value]), BANK);
  assert.deepEqual(u.bankTransfer.products, ['uk-package-1']);
  assert.deepEqual(u.bankTransfer.methods.map((x) => [x.name, x.status]), [['GBP local bank transfer', 'available'], ['International bank transfer', 'unconfirmed'], ['International money transfer', 'unconfirmed']]);
  assert.deepEqual(u.bankTransfer.offers['uk-package-1'], { title: '1KG Halfcast Super Fort Herbal Soap', price: '£75', gift: 'ONE Glow Oil' });
  const v2 = applyConnect(readFileSync(path.join(SRC, 'index.html'), 'utf8'), m.connect);
  const v3 = applyConnect(v2, u.edits);
  // Bank transfer is an ADDITIONAL option: the Stripe payment links object is byte-for-byte unchanged.
  const payObj = (s) => s.slice(s.indexOf('const PAY={'), s.indexOf('};', s.indexOf('const PAY={')) + 2);
  assert.equal(payObj(v3), payObj(v2));
  assert.match(payObj(v3), /bJe14mfCKcSl7xHbsc2cg02/);
  assert.match(v3, /let url=PAY\[pr\];/);
  // Card checkout is the default choice; the bank option is used only when chosen, and only for Package 1.
  assert.match(v3, /name="pm" value="card" checked/);
  assert.match(v3, /SKY_TRANSFER\.indexOf\(pk\.code\)>-1&&pmSel&&pmSel\.value==='bank'/);
  for (const s of ['https://buy.stripe.com/bJe14mfCKcSl7xHbsc2cg02', 'https://buy.stripe.com/28E6oG2PY6tXg4d3ZK2cg03', "fbq('init','1357015185691765')", 'https://sheetdb.io/api/v1/m111fq96ve953', 'const WA="447594801289"',
    '£75', '£120', '1kg Larose Halfcast Super Fort Herbal Soap', 'FREE Fruita Glow Oil', 'Continue to Secure Payment']) assert.ok(v3.includes(s), s);
  assert.match(v3, /if\(byTransfer\)order\.paymentMethod='bank_transfer'/);
  assert.match(v3, /window\.location\.href=r\.data\.confirmationUrl/);
  // No payment link of any other kind (e.g. Payoneer) is added.
  assert.doesNotMatch(v3, /payoneer/i);
  // The design is unchanged: apart from the two wording lines and the payment choice, everything before the script is identical.
  const head = (s) => s.slice(0, s.indexOf('const WA="447594801289"'));
  const strip = (s) => [0, 1, 2].reduce((acc, i) => acc.replace(u.edits[i].replace, u.edits[i].find), s);
  assert.equal(strip(head(v3)), head(v2));
});

test('the updates are applied once to the published page (bank transfer settings saved; online payment moved to Selar; WhatsApp only after payment); running again changes nothing', async () => {
  const { rows: [before1] } = await pool.query('SELECT published_version_id, bank_transfer FROM landing_pages WHERE id = $1', [pageId]);
  assert.equal(before1.bank_transfer, null);
  const r = await applyPackagedUpdates(pool, cfg, dir, { log: quiet });
  assert.deepEqual(r.map((x) => [x.id, x.status]), [['2026-12-20-package-1-bank-transfer-option', 'applied'], ['2026-12-21-selar-online-payment', 'applied'], ['2026-12-22-whatsapp-after-payment', 'applied'], ['2026-12-29-uk-dataset-single-events', 'applied']]);
  const { rows: [after1] } = await pool.query('SELECT published_version_id, bank_transfer, status FROM landing_pages WHERE id = $1', [pageId]);
  assert.notEqual(after1.published_version_id, before1.published_version_id);
  assert.equal(after1.status, 'active');
  assert.deepEqual(after1.bank_transfer.details.map((d) => [d.label, d.value]), BANK);
  assert.equal(after1.bank_transfer.contactAfterPayment, true);
  const again = await applyPackagedUpdates(pool, cfg, dir, { log: quiet });
  assert.deepEqual(again.map((x) => x.status), ['already_applied', 'already_applied', 'already_applied', 'already_applied']);
  assert.equal((await pool.query('SELECT published_version_id FROM landing_pages WHERE id = $1', [pageId])).rows[0].published_version_id, after1.published_version_id);
  const page = await request(app).get('/p/larose-uk/').expect(200);
  assert.match(page.text, /SKY_TRANSFER=\["uk-package-1"\]/);
  assert.doesNotMatch(page.text, /buy\.stripe\.com/, 'Stripe links removed by the Selar update');
  assert.match(page.text, /id="payChoice"/);
});

test('an update is never applied over a page the owner has changed since (skipped, nothing changed)', async () => {
  const d = packageFor(other);
  const m = JSON.parse(readFileSync(path.join(d, 'manifest.json'), 'utf8'));
  m.page.slug = 'other-uk'; m.updates[0].edits[0].find = 'text that is not on the page';
  writeFileSync(path.join(d, 'manifest.json'), JSON.stringify(m));
  const r = await installPackagedPage(pool, cfg, d, { log: quiet });
  assert.equal(r.status, 'published');
  const { rows: [b] } = await pool.query('SELECT published_version_id FROM landing_pages WHERE id = $1', [r.pageId]);
  const u = await applyPackagedUpdates(pool, cfg, d, { log: quiet });
  assert.equal(u[0].status, 'skipped');
  const { rows: [a] } = await pool.query('SELECT published_version_id, bank_transfer FROM landing_pages WHERE id = $1', [r.pageId]);
  assert.deepEqual([a.published_version_id, a.bank_transfer], [b.published_version_id, null]);
});

test('Package 1 by bank transfer is saved as AWAITING PAYMENT (unpaid) with a private payment page; Package 2 cannot be paid this way', async () => {
  const r = await order('uk-bt-0000000000001', 'uk-package-1');
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.deepEqual([r.body.total, r.body.currency, r.body.paymentMethod, r.body.paymentStatus], [75, 'GBP', 'bank_transfer', 'unpaid']);
  assert.match(r.body.confirmationUrl, /\/o\/[A-Z]+-[A-Z0-9]+\?t=/);
  const { rows: [o] } = await pool.query('SELECT payment_method, payment_status, total_minor FROM orders WHERE reference = $1', [r.body.reference]);
  assert.deepEqual([o.payment_method, o.payment_status, Number(o.total_minor)], ['bank_transfer', 'unpaid', 7500]);
  const p2 = await order('uk-bt-0000000000002', 'uk-package-2');
  assert.equal(p2.status, 409);
  assert.equal(p2.body.error, 'PAYMENT_METHOD_UNAVAILABLE');
  // Package 2 the usual way (Stripe link on the page) is unchanged: saved as before.
  const s = await order('uk-bt-0000000000003', 'uk-package-2', { paymentMethod: undefined });
  assert.equal(s.status, 201);
  assert.equal(s.body.paymentMethod, 'cod');
});

test('the payment page: order number, product, GBP amount, exact bank details with Copy buttons, payment reference, only available methods; NO form fields; private link only', async () => {
  const r = await order('uk-bt-0000000000001', 'uk-package-1');
  const res = await request(app).get(pathOf(r.body.confirmationUrl)).expect(200);
  assert.equal(res.headers['cache-control'], 'no-store');
  assert.match(res.text, new RegExp(`id="bt-ref">${r.body.reference}<`));
  assert.match(res.text, /data-product>1KG Halfcast Super Fort Herbal Soap</);
  assert.match(res.text, /data-offer="gift">FREE GIFT: ONE Glow Oil/);
  assert.match(res.text, /id="bt-amount">£75</);
  for (const [label, value] of BANK) {
    assert.ok(res.text.includes(`data-detail="${label}"`), label);
    assert.ok(res.text.includes(`>${value.replace(/&/g, '&amp;')}</div>`), value);
  }
  assert.match(res.text, new RegExp(`data-detail="Payment reference"[\\s\\S]*?id="bt-payref">${r.body.reference}<`));
  assert.equal((res.text.match(/class="copy" data-copy=/g) ?? []).length, BANK.length + 2); // + order number + payment reference
  assert.match(res.text, /data-status="unpaid">Awaiting payment</);
  // Only methods that are genuinely available are offered.
  assert.equal((res.text.match(/data-method="available"/g) ?? []).length, 1);
  assert.match(res.text, /data-method="available"><strong>GBP local bank transfer/);
  assert.doesNotMatch(res.text, /Not confirmed yet|International money transfer/);
  // The customer types nothing: no name, order number, amount, reference or receipt fields; no long "How to pay".
  assert.doesNotMatch(res.text, /<input[^>]+type="(text|file)"|name="(payer_name|order_number|amount|payment_reference|receipt)"|How to pay|multipart/);
  assert.equal((res.text.match(/<input /g) ?? []).length, 1, 'only the hidden order token');
  assert.match(res.text, /data-instruction>Complete your bank transfer using the payment details above\. Once you've made payment, click the button below to confirm your order with our team\.</);
  assert.equal((res.text.match(/I HAVE PAID — CONFIRM MY ORDER/g) ?? []).length, 1);
  assert.match(res.text, new RegExp(`action="/o/${r.body.reference}/confirm-payment"`));
  assert.match(res.text, /src="\/static\/copy\.js\?v=2"/);
  assert.doesNotMatch(res.text, /payoneer\.com|buy\.stripe\.com/i);
  await request(app).get(`/o/${r.body.reference}?t=wrong-token-0000000000`).expect(404);
  await request(app).get(`/o/${r.body.reference}`).expect(404);
});

test('"I HAVE PAID — CONFIRM MY ORDER": records the request on the SAME order, returns to the order page (no WhatsApp before verification), never marks it paid; pressing again creates nothing new', async () => {
  const r = await order('uk-bt-0000000000001', 'uk-package-1');
  const t = new URL(r.body.confirmationUrl).searchParams.get('t');
  const before = (await pool.query('SELECT count(*)::int AS n FROM orders')).rows[0].n;
  await request(app).post(`/o/${r.body.reference}/confirm-payment`).type('form').send({ t: 'wrong-token-0000000000' }).expect(404);
  await request(app).post(`/o/${r.body.reference}/confirm-payment`).type('form').send({}).expect(404);
  assert.equal((await pool.query('SELECT payment_status FROM orders WHERE reference = $1', [r.body.reference])).rows[0].payment_status, 'unpaid');

  const res = await request(app).post(`/o/${r.body.reference}/confirm-payment`).type('form').send({ t }).expect(303);
  // The Larose UK page shows WhatsApp only after the payment is verified: back to the private order page.
  assert.equal(res.headers.location, `/o/${r.body.reference}?t=${t}#status`);
  assert.doesNotMatch(res.headers.location, /wa\.me|whatsapp/i);
  // The order details message (used by pages without "contact after payment") is unchanged.
  const { rows: [od] } = await pool.query('SELECT reference, customer_name, total_minor, currency FROM orders WHERE reference = $1', [r.body.reference]);
  const { rows: odItems } = await pool.query('SELECT product_name, quantity, is_upsell FROM order_items o JOIN orders x ON x.id = o.order_id WHERE x.reference = $1', [r.body.reference]);
  assert.equal(confirmationText({ brand: 'Larose Skincare', order: od, items: odItems }), [
    'Hello Larose Skincare. I have completed my payment and would like you to confirm my order.',
    '',
    `Order number: ${r.body.reference}`,
    'Name: TEST ORDER Jane Smith',
    'Product: UK Package 1 – The Starter Glow (1kg Soap + Free Glow Oil)',
    'Amount: £75',
    'Payment status: bank transfer sent, awaiting your confirmation',
    '',
    'Please confirm receipt of my payment. Thank you.',
  ].join('\n'));
  const { rows: [o] } = await pool.query('SELECT id, payment_status, payment_confirmation_requested_at AS at, payment_confirmation_requests AS n, customer_name, address, total_minor FROM orders WHERE reference = $1', [r.body.reference]);
  assert.deepEqual([o.payment_status, o.n, o.customer_name, o.address, Number(o.total_minor)], ['pending', 1, 'TEST ORDER Jane Smith', '1 Test Street, London', 7500]);
  assert.ok(o.at);
  // Pressed again: the same order, the first time kept, only counted. No new order.
  await request(app).post(`/o/${r.body.reference}/confirm-payment`).type('form').send({ t }).expect(303);
  const { rows: [o2] } = await pool.query('SELECT payment_status, payment_confirmation_requested_at AS at, payment_confirmation_requests AS n FROM orders WHERE id = $1', [o.id]);
  assert.deepEqual([o2.payment_status, o2.n, o2.at.toISOString()], ['pending', 2, o.at.toISOString()]);
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM orders')).rows[0].n, before);
  const { rows: h } = await pool.query("SELECT from_status, to_status FROM order_status_history WHERE order_id = $1 AND kind = 'payment'", [o.id]);
  assert.deepEqual(h.map((x) => [x.from_status, x.to_status]), [['unpaid', 'pending']]);
  const page = await request(app).get(pathOf(r.body.confirmationUrl)).expect(200);
  assert.match(page.text, /data-status="pending">Payment confirmation requested</);
  assert.match(page.text, /data-requested/);
  assert.match(page.text, /I HAVE PAID — CONFIRM MY ORDER/);
  assert.doesNotMatch(page.text, /wa\.me|whatsapp|data-paid-contact/i, 'no WhatsApp for an unverified transfer');
  // No purchase is reported to the ad pixels for an unverified bank transfer.
  const { rows: ev } = await pool.query("SELECT count(*)::int AS n FROM conversion_events WHERE order_id = $1 AND event_name = 'Purchase'", [o.id]);
  assert.equal(ev[0].n, 0);
  // A Payment on Delivery order cannot use the button.
  const cod = await order('uk-bt-0000000000003', 'uk-package-2', { paymentMethod: undefined });
  const ct = new URL(cod.body.confirmationUrl).searchParams.get('t');
  await request(app).post(`/o/${cod.body.reference}/confirm-payment`).type('form').send({ t: ct }).expect(409);
});

test('dashboard: the request is listed and filtered; staff can view but not verify; another business sees nothing', async () => {
  const r = await order('uk-bt-0000000000001', 'uk-package-1');
  const { rows: [o] } = await pool.query('SELECT id FROM orders WHERE reference = $1', [r.body.reference]);
  const list = await agents['owner@larose.test'].get(`${base}/orders`).expect(200);
  assert.match(list.text, /data-transfers-banner/);
  assert.match(list.text, /1 bank transfer: payment confirmation requested/);
  assert.match(list.text, /data-transfer-badge/);
  assert.match(list.text, /Payment confirmation requested/);
  const filtered = await agents['owner@larose.test'].get(`${base}/orders?transfer=requested`).expect(200);
  assert.ok(filtered.text.includes(r.body.reference));
  const view = await agents['owner@larose.test'].get(`${base}/orders/${o.id}`).expect(200);
  for (const s of [r.body.reference, 'TEST ORDER Jane Smith', '1 Test Street, London', '£75', 'Bank transfer', 'data-requested-at', 'pressed 2 times', 'data-verify-form', 'data-fail-form', '+447700900123']) assert.ok(view.text.includes(s), s);
  assert.match(view.text, /data-payment-status="pending">Payment confirmation requested</);

  const staff = agents['staff@larose.test'];
  const sv = await staff.get(`${base}/orders/${o.id}`).expect(200);
  assert.match(sv.text, /Payment confirmation requested/);
  assert.doesNotMatch(sv.text, /data-verify-form|data-fail-form/);
  let _csrf = await csrfOf(staff, `${base}/orders/${o.id}`);
  await staff.post(`${base}/orders/${o.id}/transfer/verify`).type('form').send({ _csrf, checked: 'yes' }).expect(403);
  await staff.post(`${base}/orders/${o.id}/status`).type('form').send({ _csrf, kind: 'payment', status: 'paid' }).expect(403);

  const out = agents['owner@other.test'];
  await out.get(`/businesses/${larose.id}/orders/${o.id}`).expect((x) => assert.ok([403, 404].includes(x.status)));
  await out.get(`/businesses/${other.id}/orders/${o.id}`).expect(404);
  _csrf = await csrfOf(out, `/businesses/${other.id}/orders`);
  await out.post(`/businesses/${other.id}/orders/${o.id}/transfer/verify`).type('form').send({ _csrf, checked: 'yes' }).expect(404);
  assert.equal((await pool.query('SELECT payment_status FROM orders WHERE id = $1', [o.id])).rows[0].payment_status, 'pending');
});

test('dashboard: "Payment failed" keeps it unpaid; the customer can ask again; "Payment verified" needs the "money arrived" tick and happens once', async () => {
  const r = await order('uk-bt-0000000000001', 'uk-package-1');
  const t = new URL(r.body.confirmationUrl).searchParams.get('t');
  const { rows: [o] } = await pool.query('SELECT id FROM orders WHERE reference = $1', [r.body.reference]);
  const mgr = agents['manager@larose.test'];
  let _csrf = await csrfOf(mgr, `${base}/orders/${o.id}`);
  await mgr.post(`${base}/orders/${o.id}/transfer/fail`).type('form').send({ _csrf, note: 'not in the account after 2 days' }).expect(302);
  assert.equal((await pool.query('SELECT payment_status FROM orders WHERE id = $1', [o.id])).rows[0].payment_status, 'failed');
  const cust = await request(app).get(pathOf(r.body.confirmationUrl)).expect(200);
  assert.match(cust.text, /data-status="failed">Payment failed</);
  assert.match(cust.text, /data-failed/);
  // The customer checks and presses the button again.
  await request(app).post(`/o/${r.body.reference}/confirm-payment`).type('form').send({ t }).expect(303);
  assert.equal((await pool.query('SELECT payment_status FROM orders WHERE id = $1', [o.id])).rows[0].payment_status, 'pending');

  const owner = agents['owner@larose.test'];
  _csrf = await csrfOf(owner, `${base}/orders/${o.id}`);
  await owner.post(`${base}/orders/${o.id}/transfer/verify`).type('form').send({ _csrf }).expect(400);
  assert.equal((await pool.query('SELECT payment_status FROM orders WHERE id = $1', [o.id])).rows[0].payment_status, 'pending');
  await owner.post(`${base}/orders/${o.id}/transfer/verify`).type('form').send({ _csrf, checked: 'yes', note: 'seen in Payoneer' }).expect(302);
  assert.equal((await pool.query('SELECT payment_status FROM orders WHERE id = $1', [o.id])).rows[0].payment_status, 'paid');
  await owner.post(`${base}/orders/${o.id}/transfer/verify`).type('form').send({ _csrf, checked: 'yes' }).expect(409);
  const { rows: h } = await pool.query("SELECT from_status, to_status, note FROM order_status_history WHERE order_id = $1 AND kind = 'payment' ORDER BY id", [o.id]);
  assert.deepEqual(h.map((x) => [x.from_status, x.to_status]), [['unpaid', 'pending'], ['pending', 'failed'], ['failed', 'pending'], ['pending', 'paid']]);
  assert.match(h[3].note, /Bank transfer verified: the money arrived/);
  const { rows: a } = await pool.query("SELECT action FROM audit_log WHERE business_id = $1 AND action LIKE 'payment.transfer_%' ORDER BY id", [larose.id]);
  assert.deepEqual(a.map((x) => x.action), ['payment.transfer_confirmation_requested', 'payment.transfer_failed', 'payment.transfer_confirmation_requested', 'payment.transfer_verified']);
  const cust2 = await request(app).get(pathOf(r.body.confirmationUrl)).expect(200);
  assert.match(cust2.text, /data-status="paid">Payment verified</);
  assert.match(cust2.text, /data-verified/);
  assert.doesNotMatch(cust2.text, /CONFIRM MY ORDER|data-bank-details/);
  // A verified order is never changed by the button.
  await request(app).post(`/o/${r.body.reference}/confirm-payment`).type('form').send({ t }).expect(303);
  assert.equal((await pool.query('SELECT payment_status FROM orders WHERE id = $1', [o.id])).rows[0].payment_status, 'paid');
});
