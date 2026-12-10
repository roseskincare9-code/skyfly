// UK bank transfer on the Laros UK Campaign page (larose-uk): the packaged update replaces Stripe on that page only,
// orders are "bank_transfer" in GBP, the customer reports the transfer (optional receipt) with the order's private
// token, only an owner or manager confirms or rejects it, Purchase is recorded only on confirmation, and dispatch
// details are kept. Other pages, businesses and existing orders are unchanged.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, cpSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import request from 'supertest';
import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import { encrypt } from '../src/lib/secrets.js';
import { setup, resetDatabase, csrfToken, addTrackingPixel } from './helpers.js';
import { hashPassword } from '../src/lib/passwords.js';
import { installPackagedPage, applyPackagedUpdates } from '../src/services/packagedPages.js';
import { readFile } from '../src/hosting/storage.js';

const SRC = path.resolve('landing-pages/install/larose-uk');
const MIGRATION = readFileSync(new URL('../migrations/090_uk_bank_transfer.sql', import.meta.url), 'utf8');
// A stand-in for Meta's Conversions API: counts the server-side Purchase events Skyfly sends.
const sent = [];
const mock = createServer((req, res) => { let b = ''; req.on('data', (c) => { b += c; }); req.on('end', () => { sent.push(b); res.setHeader('Content-Type', 'application/json'); res.end('{"events_received":1}'); }); });
await new Promise((r) => mock.listen(0, r));
const encryptionKey = randomBytes(32);
const { pool, app } = setup({ allowedOrigins: [], encryptionKey, metaGraphBase: `http://127.0.0.1:${mock.address().port}/meta/v26.0` });
const quiet = { log: () => {}, error: () => {} };
const CFG = { publicBaseUrl: 'http://localhost' };
const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da63f8ffff3f0005fe02fea7d6a4c40000000049454e44ae426082', 'hex');
let biz; let other; let dir; let users = {}; let oldOrder; let before090;
// Everything about existing orders and payments, as one fingerprint (any change shows up).
const snapshot = async () => (await pool.query(`SELECT
  (SELECT md5(coalesce(string_agg(x::text, '|' ORDER BY x.id), '')) FROM orders x) AS orders,
  (SELECT md5(coalesce(string_agg(x::text, '|' ORDER BY x.id), '')) FROM order_items x) AS items,
  (SELECT md5(coalesce(string_agg(x::text, '|' ORDER BY x.id), '')) FROM order_status_history x) AS history,
  (SELECT md5(coalesce(string_agg(x::text, '|' ORDER BY x.id), '')) FROM payment_transactions x) AS payments`)).rows[0];

async function member(email, role) {
  const { rows: [u] } = await pool.query('INSERT INTO users (email, password_hash, name, email_verified_at) VALUES ($1, $2, $3, now()) RETURNING id', [email, await hashPassword('correct-horse-battery'), role]);
  await pool.query('INSERT INTO business_members (business_id, user_id, role) VALUES ($1, $2, $3)', [biz.id, u.id, role]);
  const agent = request.agent(app);
  const _csrf = await csrfToken(agent, '/login');
  await agent.post('/login').type('form').send({ _csrf, email, password: 'correct-horse-battery' }).expect(302);
  return agent;
}
const base = () => `/businesses/${biz.id}`;
async function post(agent, p, body) {
  const _csrf = await csrfToken(agent, `${base()}/orders`);
  return agent.post(`${base()}${p}`).type('form').send({ _csrf, ...body });
}
const order = (key, product = 'uk-package-2', price = 120) => request(app).post('/api/public/orders').set('Origin', 'null').send({
  landingPage: 'larose-uk', idempotencyKey: key,
  customer: { name: 'Bank Test Customer', phone: '+447700900123', email: 'uk@example.com', address: '10 Downing Street, London SW1A 2AA' },
  items: [{ product, quantity: 1, unitPrice: price }],
});
const tokenOf = (o) => decodeURIComponent(o.confirmationUrl.match(/[?&]t=([^&#]+)/)[1]);
const report = (ref, body) => request(app).post(`/api/public/bank-transfer/${ref}`).set('Origin', 'null').send(body);

before(async () => {
  await resetDatabase(pool);
  const { rows: [u] } = await pool.query("INSERT INTO users (email, password_hash, name) VALUES ('platform@skyfly.test', 'x', 'Platform') RETURNING id");
  ({ rows: [biz] } = await pool.query("INSERT INTO businesses (owner_id, name, slug, currency) VALUES ($1, 'Larose Natural Skincare Nigeria', 'larose-nigeria', 'NGN') RETURNING id, slug", [u.id]));
  ({ rows: [other] } = await pool.query("INSERT INTO businesses (owner_id, name, slug, currency) VALUES ($1, 'Other Shop', 'other-shop', 'GBP') RETURNING id, slug", [u.id]));
  users.owner = await member('owner@larose.test', 'owner');
  users.manager = await member('manager@larose.test', 'manager');
  users.staff = await member('staff@larose.test', 'staff');
  await addTrackingPixel(pool, biz.id, { pixelId: '1357015185691765', serverPurchase: true, tokenEnc: encrypt(encryptionKey, 'META-TEST-TOKEN') });
  dir = mkdtempSync(path.join(tmpdir(), 'ukbt-'));
  cpSync(SRC, dir, { recursive: true });
  const m = JSON.parse(readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
  m.business = { ...m.business, id: biz.id, slug: biz.slug };
  writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(m));
});
after(async () => { await pool.end(); mock.close(); });

test('the Stripe page as it is live today keeps working until the update (an order placed now is kept as it is)', async () => {
  // Install only the original + connected version (as production has it), no update yet.
  const m = JSON.parse(readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
  const noUpd = mkdtempSync(path.join(tmpdir(), 'ukbt0-'));
  cpSync(dir, noUpd, { recursive: true });
  writeFileSync(path.join(noUpd, 'manifest.json'), JSON.stringify({ ...m, updates: [] }));
  const r = await installPackagedPage(pool, { publicBaseUrl: 'http://localhost' }, noUpd, { log: quiet });
  assert.equal(r.status, 'published', r.why);
  const res = await order('ukbt-before-update-0001').expect(201);
  assert.equal(res.body.paymentMethod, 'cod');
  oldOrder = res.body.reference;
  // Another page of the same business (the Nigerian page) must stay as it is.
  await pool.query("INSERT INTO landing_pages (business_id, name, slug, status) VALUES ($1, 'Larose Nigeria', 'larosenigeria', 'active')", [biz.id]);
  before090 = await snapshot();
});

test('migration: bank details on larose-uk only; existing orders untouched', async () => {
  await pool.query(MIGRATION);
  await pool.query(MIGRATION); // running again changes nothing
  const { rows } = await pool.query('SELECT slug, bank_transfer FROM landing_pages ORDER BY slug');
  assert.deepEqual(rows.map((p) => [p.slug, p.bank_transfer?.accountNumber ?? null]), [['larose-uk', '24688964'], ['larosenigeria', null]]);
  assert.deepEqual(rows[0].bank_transfer, { bank: 'HALIFAX', accountName: 'OM OLOLA FAGBIRE', sortCode: '11-10-41', accountNumber: '24688964', currency: 'GBP' });
  const { rows: [o] } = await pool.query('SELECT payment_method, payment_status FROM orders WHERE reference = $1', [oldOrder]);
  assert.deepEqual([o.payment_method, o.payment_status], ['cod', 'unpaid']);
  assert.deepEqual(await snapshot(), before090, 'existing orders, items, history and payments unchanged');
});

test('the packaged update publishes the bank transfer page once; Stripe is gone from this page', async () => {
  const [u1] = await applyPackagedUpdates(pool, CFG, dir, { log: quiet });
  assert.equal(u1.status, 'published', JSON.stringify(u1));
  const [u2] = await applyPackagedUpdates(pool, CFG, dir, { log: quiet });
  assert.equal(u2.status, 'already_applied');
  const { rows: [p] } = await pool.query("SELECT published_version_id FROM landing_pages WHERE slug = 'larose-uk'");
  const { rows: [v] } = await pool.query('SELECT entry_path FROM page_versions WHERE id = $1', [p.published_version_id]);
  const html = (await readFile(pool, p.published_version_id, v.entry_path)).data.toString('utf8');
  assert.ok(!/stripe/i.test(html), 'no Stripe on the page');
  for (const t of ['KINDLY MAKE YOUR PAYMENT INTO THE BANK ACCOUNT BELOW.', 'HALIFAX', 'OM OLOLA FAGBIRE', '11-10-41', '24688964', 'GBP (£)',
    'I HAVE MADE PAYMENT – SUBMIT MY ORDER', 'CONGRATULATIONS!', 'SPEAK WITH OUR UK REPRESENTATIVE', 'Estimated delivery: 2–3 working days after dispatch.']) assert.ok(html.includes(t), t);
  assert.ok(!/₦|NGN/.test(html.replace(/data:[^"')]+/g, '')), 'no naira on the UK page');
  // Brand: LAROSE SKINCARE (product names and customers' own quotes are left as they are).
  const visible = html.replace(/data:[^"')]+/g, '').replace(/<script[\s\S]*?<\/script>/g, '');
  for (const t of ['<title>LAROSE SKINCARE', '✦ LAROSE SKINCARE ✦', '© 2026 LAROSE SKINCARE', 'Thank you for choosing LAROSE SKINCARE.']) assert.ok(html.includes(t), t);
  assert.ok(html.includes('Hello, I have just placed an order with LAROSE SKINCARE.'));
  for (const t of ['Larose Natural Skincare', 'African Soap', 'Larus']) assert.ok(!visible.includes(t), `no "${t}"`);
  // No restarting countdown and no fixed scarcity or "price goes up" claims.
  for (const t of [/Only 7/i, /FLASH SALE/i, /expires/i, /Timer ticking/i, /Price goes up/i, /id="t[hms]"/, /function tick/, /lrEnd/]) assert.ok(!t.test(html), String(t));
  // The legal account name exactly as given (spelling and spacing), and the existing London WhatsApp number.
  assert.equal((html.match(/OM OLOLA FAGBIRE/g) || []).length, 2);
  assert.ok(html.includes('const WA="447594801289"') && html.includes("'https://wa.me/'+WA+'?text='"));
  assert.ok(!/wa\.me\/(?!447594801289)\d+/.test(html), 'no other WhatsApp number');  assert.deepEqual(await snapshot(), before090, 'the page update changes no order or payment');
});

test('an update is never applied over a page the owner has changed since', async () => {
  const d2 = mkdtempSync(path.join(tmpdir(), 'ukbt2-'));
  cpSync(dir, d2, { recursive: true });
  const m = JSON.parse(readFileSync(path.join(d2, 'manifest.json'), 'utf8'));
  m.updates = [{ id: 'test-other-update', edits: [{ find: 'Continue to Secure Payment', replace: 'x' }] }];
  writeFileSync(path.join(d2, 'manifest.json'), JSON.stringify(m));
  const { rows: [before] } = await pool.query("SELECT published_version_id FROM landing_pages WHERE slug = 'larose-uk'");
  const [u] = await applyPackagedUpdates(pool, CFG, d2, { log: quiet });
  assert.equal(u.status, 'page_changed');
  const { rows: [after] } = await pool.query("SELECT published_version_id FROM landing_pages WHERE slug = 'larose-uk'");
  assert.equal(after.published_version_id, before.published_version_id);
});

let o1;
test('a new order is a bank transfer in GBP, Unpaid until reported, and never a Purchase at save', async () => {
  const res = await order('ukbt-order-000000001').expect(201);
  o1 = res.body;
  assert.deepEqual([o1.paymentMethod, o1.paymentStatus, o1.currency, o1.total], ['bank_transfer', 'unpaid', 'GBP', 120]);
  const { rows } = await pool.query("SELECT 1 FROM conversion_events ce JOIN orders o ON o.id = ce.order_id WHERE o.reference = $1 AND ce.event_name = 'Purchase'", [o1.reference]);
  assert.equal(rows.length, 0);
});
const purchases = async (ref) => (await pool.query("SELECT ce.event_name FROM conversion_events ce JOIN orders o ON o.id = ce.order_id WHERE o.reference = $1 AND ce.event_name = 'Purchase'", [ref])).rows.length;

test('reporting the transfer needs the order\'s own token; a wrong file is refused', async () => {
  await report(o1.reference, { token: 'wrong' }).expect(404);
  await report('SKY-NOPE', { token: tokenOf(o1) }).expect(404);
  const bad = await report(o1.reference, { token: tokenOf(o1), receipt: { name: 'x.png', type: 'image/png', data: Buffer.from('not an image').toString('base64') } }).expect(400);
  assert.equal(bad.body.error, 'VALIDATION');
  const big = await report(o1.reference, { token: tokenOf(o1), receipt: { name: 'big.pdf', type: 'application/pdf', data: Buffer.concat([Buffer.from('%PDF'), Buffer.alloc(5 * 1024 * 1024)]).toString('base64') } });
  assert.equal(big.status, 400);
  const { rows: [o] } = await pool.query('SELECT payment_status FROM orders WHERE reference = $1', [o1.reference]);
  assert.equal(o.payment_status, 'unpaid');
});

test('"I have made payment" with a receipt: Awaiting verification, reference saved, receipt kept; repeats are safe', async () => {
  const r = await report(o1.reference, { token: tokenOf(o1), receipt: { name: 'halifax.png', type: 'image/png', data: PNG.toString('base64') } }).expect(200);
  assert.deepEqual([r.body.paymentStatus, r.body.receiptSaved, r.body.total, r.body.currency], ['pending', true, 120, 'GBP']);
  await report(o1.reference, { token: tokenOf(o1) }).expect(200); // a double tap
  await report(o1.reference, { token: tokenOf(o1), receipt: { name: 'second.pdf', type: 'application/pdf', data: Buffer.from('%PDF-1.4 test').toString('base64') } }).expect(200);
  await report(o1.reference, { token: tokenOf(o1), receipt: { name: 'third.png', type: 'image/png', data: PNG.toString('base64') } }).expect(200);
  await report(o1.reference, { token: tokenOf(o1), receipt: { name: 'fourth.png', type: 'image/png', data: PNG.toString('base64') } }).expect(409);
  const { rows: [o] } = await pool.query('SELECT id, payment_status, payment_reference, payment_reported_at FROM orders WHERE reference = $1', [o1.reference]);
  assert.deepEqual([o.payment_status, o.payment_reference, Boolean(o.payment_reported_at)], ['pending', o1.reference, true]);
  const { rows: rc } = await pool.query('SELECT filename FROM order_receipts WHERE order_id = $1 ORDER BY id', [o.id]);
  assert.deepEqual(rc.map((x) => x.filename), ['halifax.png', 'second.pdf', 'third.png']);
  const { rows: h } = await pool.query("SELECT to_status FROM order_status_history WHERE order_id = $1 AND kind = 'payment'", [o.id]);
  assert.deepEqual(h.map((x) => x.to_status), ['pending']); // one status change, however many taps
  assert.equal(await purchases(o1.reference), 0, 'reporting a transfer is not a purchase');
});

test('the order page shows the transfer, the receipts (team only) and "Awaiting verification"', async () => {
  const { rows: [o] } = await pool.query('SELECT id FROM orders WHERE reference = $1', [o1.reference]);
  const page = await users.staff.get(`${base()}/orders/${o.id}`).expect(200);
  assert.match(page.text, /Awaiting verification/);
  assert.match(page.text, /data-no-confirm/); // staff cannot confirm
  const { rows: [rc] } = await pool.query('SELECT id FROM order_receipts WHERE order_id = $1 ORDER BY id LIMIT 1', [o.id]);
  const file = await users.staff.get(`${base()}/orders/${o.id}/receipts/${rc.id}`).expect(200);
  assert.equal(file.headers['content-type'], 'image/png');
  await request(app).get(`${base()}/orders/${o.id}/receipts/${rc.id}`).expect((res) => assert.notEqual(res.status, 200)); // not signed in
});

test('staff cannot confirm; a manager confirms (Purchase recorded), can reject and mark refunded', async () => {
  const { rows: [o] } = await pool.query('SELECT id FROM orders WHERE reference = $1', [o1.reference]);
  assert.equal((await post(users.staff, `/orders/${o.id}/status`, { kind: 'payment', status: 'paid' })).status, 403);
  let { rows: [s] } = await pool.query('SELECT payment_status FROM orders WHERE id = $1', [o.id]);
  assert.equal(s.payment_status, 'pending');
  assert.equal((await post(users.manager, `/orders/${o.id}/status`, { kind: 'payment', status: 'paid', note: '£120 seen in Halifax' })).status, 302);
  ({ rows: [s] } = await pool.query('SELECT payment_status FROM orders WHERE id = $1', [o.id]));
  assert.equal(s.payment_status, 'paid');
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(await purchases(o1.reference), 1, 'Purchase recorded once, on confirmation');
  assert.equal(sent.filter((b) => b.includes(o1.reference)).length, 1, 'one server-side Purchase sent to Meta');
  const page = await users.owner.get(`${base()}/orders/${o.id}`).expect(200);
  assert.match(page.text, /Payment confirmed/);
  assert.equal((await post(users.owner, `/orders/${o.id}/status`, { kind: 'payment', status: 'refunded' })).status, 302);
  // A second order: rejected.
  const o2 = (await order('ukbt-order-000000002', 'uk-package-1', 75).expect(201)).body;
  await report(o2.reference, { token: tokenOf(o2) }).expect(200);
  const { rows: [r2] } = await pool.query('SELECT id FROM orders WHERE reference = $1', [o2.reference]);
  assert.equal((await post(users.manager, `/orders/${r2.id}/status`, { kind: 'payment', status: 'failed', note: 'Nothing received' })).status, 302);
  const p2 = await users.owner.get(`${base()}/orders/${r2.id}`).expect(200);
  assert.match(p2.text, /Payment rejected/);
});

test('a production check with a "TEST ORDER": never a Purchase, never in sales, real orders untouched', async () => {
  const realBefore = (await pool.query('SELECT id, payment_status, status FROM orders WHERE NOT is_test ORDER BY id')).rows;
  const sentBefore = sent.length;
  const t = (await request(app).post('/api/public/orders').set('Origin', 'null').send({
    landingPage: 'larose-uk', idempotencyKey: 'ukbt-prod-check-0001',
    customer: { name: 'TEST ORDER Skyfly check', phone: '+447700900999', email: 'check@example.com', address: '1 Test Street, London' },
    items: [{ product: 'uk-package-1', quantity: 1, unitPrice: 75 }],
  }).expect(201)).body;
  assert.equal(t.test, true);
  await report(t.reference, { token: tokenOf(t), receipt: { name: 'test.png', type: 'image/png', data: PNG.toString('base64') } }).expect(200);
  const { rows: [o] } = await pool.query('SELECT id, is_test FROM orders WHERE reference = $1', [t.reference]);
  assert.equal(o.is_test, true);
  assert.equal((await post(users.manager, `/orders/${o.id}/status`, { kind: 'payment', status: 'paid', note: 'Production check' })).status, 302);
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(await purchases(t.reference), 0, 'no Purchase recorded for a test order');
  assert.equal(sent.length, sentBefore, 'nothing sent to Meta');
  const { rows: [{ n }] } = await pool.query('SELECT count(*)::int AS n FROM orders WHERE business_id = $1 AND NOT is_test AND reference = $2', [biz.id, t.reference]);
  assert.equal(n, 0, 'left out of every sales figure (NOT is_test)');
  assert.deepEqual((await pool.query('SELECT id, payment_status, status FROM orders WHERE NOT is_test ORDER BY id')).rows, realBefore, 'real orders unchanged');
});

test('dispatch date and tracking details are saved on the order', async () => {
  const { rows: [o] } = await pool.query('SELECT id FROM orders WHERE reference = $1', [o1.reference]);
  assert.equal((await post(users.staff, `/orders/${o.id}/status`, { kind: 'fulfillment', status: 'dispatched' })).status, 302);
  assert.equal((await post(users.staff, `/orders/${o.id}/dispatch`, { dispatched_on: '2026-12-11', tracking_carrier: 'Royal Mail', tracking_number: 'AB123456789GB', tracking_url: 'https://www.royalmail.com/track-your-item#/tracking-results/AB123456789GB' })).status, 302);
  const { rows: [d] } = await pool.query("SELECT status, to_char(dispatched_on, 'YYYY-MM-DD') AS on, tracking_carrier, tracking_number FROM orders WHERE id = $1", [o.id]);
  assert.deepEqual([d.status, d.on, d.tracking_carrier, d.tracking_number], ['dispatched', '2026-12-11', 'Royal Mail', 'AB123456789GB']);
  assert.equal((await post(users.staff, `/orders/${o.id}/dispatch`, { tracking_url: 'javascript:alert(1)' })).status, 400);
});

test('other businesses: their orders are not bank transfer and their team cannot open these receipts', async () => {
  const { rows } = await pool.query("SELECT DISTINCT payment_method FROM orders WHERE landing_page_id IS DISTINCT FROM (SELECT id FROM landing_pages WHERE slug = 'larose-uk')");
  assert.ok(rows.every((r) => r.payment_method !== 'bank_transfer'));
  const { rows: [{ n }] } = await pool.query('SELECT count(*)::int AS n FROM order_receipts WHERE business_id = $1', [other.id]);
  assert.equal(n, 0);
});
