// Skill Forge launch (ScaleForge Business Hub, Paystack TEST MODE, stand-in Paystack API): each course's private
// Telegram access link, the "Payment successful" page with a JOIN YOUR TRAINING button, the access email, the
// student export, and the checkout's WhatsApp phone field.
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

const SECRET = 'sk_test_launch_only';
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
  landingPage: slug, idempotencyKey: `launch-${++n}-000000000000`, paymentMethod: 'paystack',
  customer: { name: 'Ada Learner', phone: `0803${String(3000000 + n)}`, email: `ada${n}@example.com`, address: '', state: '', ...customer },
  items: [{ product: slug, quantity: 1 }] });
const orderOf = (ref) => one('SELECT * FROM orders WHERE reference = $1', [ref]);
const page = (o) => request(app).get(`/o/${o.reference}?t=${o.access_token}`);
const back = (o) => request(app).get(`/pay/paystack/return?o=${o.reference}&t=${o.access_token}`);
const productId = (code) => one('SELECT id FROM products WHERE business_id = $1 AND code = $2', [hub, code]).then((r) => r.id);
async function saveSettings(code, { paystack = true, confirmation = '', access = '', url = '' }) {
  const id = await productId(code);
  const p = await one('SELECT * FROM products WHERE id = $1', [id]);
  const token = await csrfToken(owner, `/businesses/${hub}/products`);
  return owner.post(`/businesses/${hub}/products/${id}`).type('form').send({
    _csrf: token, name: p.name, price: String(Number(p.price_minor) / 100), sort_order: String(p.sort_order), active: 'on',
    payment_settings: '1', ...(paystack ? { paystack_enabled: 'on' } : {}), confirmation_message: confirmation, access_instructions: access, access_url: url });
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


const LINKS = {
  'ai-content-creation-monetisation': 'https://t.me/+AiClassPrivate01',
  'whatsapp-business-sales-mastery': 'https://t.me/+WaClassPrivate02',
  'meta-ads-mastery': 'https://t.me/joinchat/MetaClass03',
};
const toCustomer = (email) => mail.filter((m) => (m.to ?? [])[0] === email);

test('Telegram links: the Hub owner sets one per course; only Telegram invitation links are accepted; Larose cannot set them', async () => {
  for (const [code, url] of Object.entries(LINKS)) {
    const r = await saveSettings(code, { url, confirmation: 'Welcome to Skill Forge!' });
    assert.equal(r.status, 302, r.text);
  }
  const { rows } = await pool.query('SELECT code, access_url FROM products WHERE business_id = $1 ORDER BY sort_order', [hub]);
  assert.deepEqual(Object.fromEntries(rows.map((x) => [x.code, x.access_url])), LINKS);
  // Not a Telegram invitation link: refused, nothing changed.
  for (const bad of ['https://example.com/join', 'http://t.me/+abc', 'https://t.me/+abc"><script>', 'javascript:alert(1)', 'https://paystack.shop/pay/x']) {
    const r = await saveSettings('meta-ads-mastery', { url: bad });
    assert.notEqual(r.status, 302, bad);
  }
  assert.equal((await one("SELECT access_url FROM products WHERE business_id = $1 AND code = 'meta-ads-mastery'", [hub])).access_url, LINKS['meta-ads-mastery']);
  // The database refuses one too, whatever writes it.
  await assert.rejects(pool.query("UPDATE products SET access_url = 'https://evil.example/x' WHERE business_id = $1 AND code = 'meta-ads-mastery'", [hub]));
  // Larose's product form has no such field, and Larose cannot change a Hub product.
  const lf = await laroseOwner.get(`/businesses/${larose.id}/products`).expect(200);
  assert.doesNotMatch(lf.text, /data-access-url/);
  const id = await productId('meta-ads-mastery');
  const lt = await csrfToken(laroseOwner, `/businesses/${larose.id}/products`);
  const cross = await laroseOwner.post(`/businesses/${hub}/products/${id}`).type('form').send({ _csrf: lt, name: 'x', price: '1', payment_settings: '1', access_url: 'https://t.me/+stolen' });
  assert.ok([403, 404].includes(cross.status));
  assert.equal((await one('SELECT access_url FROM products WHERE id = $1', [id])).access_url, LINKS['meta-ads-mastery']);
  // The owner's form shows the field with the saved link.
  const f = await owner.get(`/businesses/${hub}/products`).expect(200);
  assert.equal((f.text.match(/data-access-url/g) || []).length, 3);
});

test('Telegram links are never public: not on the pages, not in the catalog, not before the verified payment', async () => {
  for (const code of Object.keys(LINKS)) {
    const pub = await request(app).get(`/p/${code}/`).expect(200);
    const cat = await request(app).get(`/api/public/pages/${code}/catalog`).set('Origin', 'null');
    for (const url of Object.values(LINKS)) for (const text of [pub.text, cat.text]) assert.ok(!text.includes(url.slice(8)), `${code}: ${url}`);
  }
  const r = await enrol('meta-ads-mastery', { email: 'unpaid@example.com' });
  assert.ok(!r.text.includes('MetaClass03'));
  const o = await orderOf(r.body.reference);
  const wait = await page(o).expect(200);
  assert.ok(!wait.text.includes('MetaClass03'));
  assert.doesNotMatch(wait.text, /data-join-training|data-payment-successful/);
  // Cancelled on Paystack: still nothing.
  await back(o).expect(302);
  assert.equal((await orderOf(r.body.reference)).payment_status, 'failed');
  assert.ok(!(await page(o)).text.includes('MetaClass03'));
  assert.equal(toCustomer('unpaid@example.com').length, 0);
});

test('each course delivers its own link: Payment successful page with JOIN YOUR TRAINING, and one email with the same link', async () => {
  const price = { 'ai-content-creation-monetisation': '₦7,500', 'whatsapp-business-sales-mastery': '₦7,500', 'meta-ads-mastery': '₦15,000' };
  for (const [code, url] of Object.entries(LINKS)) {
    const email = `student-${code}@example.com`;
    const { o } = await paid(code, { email, name: 'Chidi Okafor' });
    const done = await page(o).expect(200);
    assert.match(done.text, /<h1 data-payment-successful>Payment successful<\/h1>/);
    assert.match(done.text, /Thank you, Chidi\. You are enrolled in <strong>/);
    assert.match(done.text, new RegExp(`Amount paid</span><span id="total">${price[code]}`));
    assert.ok(done.text.includes(o.reference));
    assert.match(done.text, /Chidi Okafor/);
    assert.ok(done.text.includes(`<a class="join" href="${url}" target="_blank" rel="noopener noreferrer" data-join-training>JOIN YOUR TRAINING</a>`), code);
    for (const other of Object.values(LINKS).filter((u) => u !== url)) assert.ok(!done.text.includes(other), `${code} page shows only its own link`);
    const m = toCustomer(email);
    assert.equal(m.length, 1, code);
    assert.ok(m[0].html.includes(`href="${url}"`) && m[0].html.includes('JOIN YOUR TRAINING'));
    assert.ok(m[0].text.includes(url));
    assert.ok(m[0].text.includes(`Your payment of ${price[code]} is confirmed`));
    for (const other of Object.values(LINKS).filter((u) => u !== url)) assert.ok(!m[0].html.includes(other) && !m[0].text.includes(other));
    // Verified again (return visit, background check): no second email, no second enrolment.
    await back(o).expect(302);
    await reconcilePayments(pool, config, quiet);
    assert.equal(toCustomer(email).length, 1);
    assert.equal((await one('SELECT count(*)::int AS n FROM enrolments WHERE order_id = $1', [o.id])).n, 1);
  }
});

test('the owner replaces a link without editing code: order pages show the new one; a resend carries it', async () => {
  const { o } = await paid('whatsapp-business-sales-mastery', { email: 'rotate@example.com' });
  const NEW = 'https://t.me/+WaClassNewLink9';
  assert.equal((await saveSettings('whatsapp-business-sales-mastery', { url: NEW })).status, 302);
  const p = await page(o).expect(200);
  assert.ok(p.text.includes(`href="${NEW}"`));
  assert.ok(!p.text.includes(LINKS['whatsapp-business-sales-mastery']));
  const t = await csrfToken(owner, `/businesses/${hub}/orders/${o.id}`);
  await owner.post(`/businesses/${hub}/orders/${o.id}/access-email`).type('form').send({ _csrf: t }).expect(302);
  const m = toCustomer('rotate@example.com');
  assert.equal(m.length, 2);
  assert.ok(m[1].html.includes(NEW));
  LINKS['whatsapp-business-sales-mastery'] = NEW;
});

test('refund: the JOIN button and link disappear from the order page', async () => {
  const { o, txId } = await paid('ai-content-creation-monetisation', { email: 'refund@example.com' });
  assert.ok((await page(o)).text.includes('data-join-training'));
  const t = await csrfToken(owner, `/businesses/${hub}/orders/${o.id}`);
  await owner.post(`/businesses/${hub}/orders/${o.id}/payment/refund`).type("form").send({ _csrf: t }).expect(302);
  const r = ps.refunds.find((x) => x.transaction.id === txId);
  assert.ok(r, 'refund requested from Paystack for this payment');
  r.status = 'processed';
  await pool.query('UPDATE payment_transactions SET refund_checked_at = NULL WHERE order_id = $1', [o.id]);
  await reconcilePayments(pool, config, quiet);
  assert.equal((await orderOf(o.reference)).payment_status, 'refunded');
  const after = await page(o).expect(200);
  assert.doesNotMatch(after.text, /data-join-training|data-payment-successful/);
  assert.ok(!after.text.includes(LINKS['ai-content-creation-monetisation']));
});

test('student export: the Hub owner downloads its own students only; Larose cannot', async () => {
  const csv = await owner.get(`/businesses/${hub}/training/students.csv`).expect(200);
  assert.match(csv.headers['content-type'], /text\/csv/);
  const lines = csv.text.replace(/^\ufeff/, '').trim().split('\n');
  assert.match(lines[0], /^Training,Student,Email,WhatsApp phone,Access/);
  assert.ok(lines.length >= 5);
  assert.ok(csv.text.includes('student-meta-ads-mastery@example.com'));
  assert.ok(!csv.text.includes('t.me'), 'no access links in the export');
  const only = await owner.get(`/businesses/${hub}/training/students.csv?product=meta-ads-mastery&status=active`).expect(200);
  assert.ok(!only.text.includes('student-whatsapp-business-sales-mastery@example.com'));
  const page2 = await owner.get(`/businesses/${hub}/training`).expect(200);
  assert.match(page2.text, /data-students-export/);
  const cross = await laroseOwner.get(`/businesses/${hub}/training/students.csv`);
  assert.ok([403, 404].includes(cross.status));
  const own = await laroseOwner.get(`/businesses/${larose.id}/training/students.csv`);
  assert.ok(!own.text.includes('example.com'), 'Larose sees none of the Hub students');
});

test('checkout asks for the WhatsApp phone number on course pages (the SDK form)', async () => {
  const sdk = await request(app).get('/sdk/skyfly.js').expect(200);
  assert.match(sdk.text, /WhatsApp phone number \*/);
});

test('course pages: how the training is delivered, FAQ, price on the Enrol buttons; no Telegram link; all buttons go to the checkout', async () => {
  const price = { 'ai-content-creation-monetisation': '₦7,500', 'whatsapp-business-sales-mastery': '₦7,500', 'meta-ads-mastery': '₦15,000' };
  for (const [code, amount] of Object.entries(price)) {
    const pub = await request(app).get(`/p/${code}/`).expect(200);
    assert.match(pub.text, /<section class="how band" id="how">/, code);
    assert.match(pub.text, /<h2>How the training is delivered<\/h2>/);
    assert.match(pub.text, /<section class="faq band" id="faq">/);
    assert.equal((pub.text.match(/<details><summary>/g) || []).length, 8, code);
    assert.ok(pub.text.includes(`data-product="${code}">Enrol now · ${amount}</a>`), code);
    assert.ok(pub.text.includes(`data-place="Enrol now · ${amount}"`), code);
    assert.ok(pub.text.includes('<a href="#faq">FAQ</a>'));
    assert.ok(pub.text.includes('<!-- skyfly-update:launch-1 -->'));
    assert.doesNotMatch(pub.text, /<span class="month">December enrolment|t\.me\//);
    // Every Enrol link on the page goes to this page's own checkout.
    for (const a of pub.text.match(/<a [^>]*>Enrol[^<]*<\/a>/g) ?? []) assert.match(a, /href="#(checkout|enrol)"/, a);
  }
});

test('page update: applied once to a live page that is still the packaged version; an owner-edited page is never overwritten', async () => {
  const { installPackagedPages: install } = await import('../src/services/packagedPages.js');
  // Running again changes nothing (already applied).
  const before = (await one('SELECT count(*)::int AS n FROM page_versions')).n;
  const again = await install(pool, { publicBaseUrl: 'http://skyfly.test', pagesBaseUrl: '' }, { log: quiet });
  assert.deepEqual(again.filter((r) => r.status !== 'skipped_business').map((r) => r.status).sort(), ['exists', 'exists', 'exists']);
  assert.equal((await one('SELECT count(*)::int AS n FROM page_versions')).n, before);
  // As in production today: the live page is the connected version from before the update. It is updated once.
  // (the page published before this update, in the Meta Ads page's blue design: a copy kept as a test fixture)
  const { readFileSync } = await import('node:fs');
  const lp = await one("SELECT id FROM landing_pages WHERE slug = 'whatsapp-business-sales-mastery'");
  const cur = await one("SELECT id, entry_path, landing_page_id AS page_id FROM page_versions WHERE id = (SELECT published_version_id FROM landing_pages WHERE id = $1)", [lp.id]);
  const { deriveVersion: derive } = await import('../src/hosting/connect.js');
  const oldHtml = readFileSync(new URL('./fixtures/packaged-before-launch-1/whatsapp-business-sales-mastery.html', import.meta.url), 'utf8');
  const prev = await derive(pool, cur, oldHtml, new Map(), 'Checkout connected (before launch-1)', null);
  await pool.query('UPDATE landing_pages SET published_version_id = $2 WHERE id = $1', [lp.id, prev]);
  assert.match((await request(app).get('/p/whatsapp-business-sales-mastery/')).text, /#1d2bd8/i, 'the old blue page is live');
  const up = await install(pool, { publicBaseUrl: 'http://skyfly.test', pagesBaseUrl: '' }, { log: quiet });
  assert.deepEqual(up.filter((r) => r.status !== 'skipped_business').map((r) => r.status).sort(), ['exists', 'exists', 'updated']);
  const pub = await request(app).get('/p/whatsapp-business-sales-mastery/').expect(200);
  assert.match(pub.text, /How the training is delivered/);
  assert.match(pub.text, /#073b30/, 'its own deep green');
  assert.doesNotMatch(pub.text, /#1d2bd8/i, 'no longer the Meta Ads blue');
  const updatedWa = (await one('SELECT published_version_id AS v FROM landing_pages WHERE id = $1', [lp.id])).v;
  // The owner changed that old page themselves (it is no longer byte-for-byte the packaged one): never overwritten.
  const owned = await derive(pool, cur, oldHtml.replace('<a href="#included">What you get</a></div>', '<a href="#included">Included</a></div>'), new Map(), 'Owner edit', null);
  await pool.query('UPDATE landing_pages SET published_version_id = $2 WHERE id = $1', [lp.id, owned]);
  const kept = await install(pool, { publicBaseUrl: 'http://skyfly.test', pagesBaseUrl: '' }, { log: quiet });
  assert.deepEqual(kept.filter((r) => r.status !== 'skipped_business').map((r) => r.status).sort(), ['exists', 'exists', 'exists']);
  assert.equal((await one('SELECT published_version_id AS v FROM landing_pages WHERE id = $1', [lp.id])).v, owned);
  const ownPage = await request(app).get('/p/whatsapp-business-sales-mastery/').expect(200);
  assert.match(ownPage.text, />Included<\/a>/);
  assert.doesNotMatch(ownPage.text, /How the training is delivered/);
  // Same for a page updated by text edits (Facebook & Instagram Ads): an owner-changed text is never overwritten.
  const meta = await one("SELECT id FROM landing_pages WHERE slug = 'meta-ads-mastery'");
  const mcur = await one("SELECT id, entry_path, landing_page_id AS page_id FROM page_versions WHERE id = (SELECT published_version_id FROM landing_pages WHERE id = $1)", [meta.id]);
  const { readFile: rf } = await import('../src/hosting/storage.js');
  const mhtml = (await rf(pool, mcur.id, mcur.entry_path)).data.toString('utf8').replace('<!-- skyfly-update:launch-1 -->', '');
  const mown = await derive(pool, mcur, mhtml.replace('<a href="#faq">FAQ</a>', '<a href="#faq">Questions</a>'), new Map(), 'Owner edit', null);
  await pool.query('UPDATE landing_pages SET published_version_id = $2 WHERE id = $1', [meta.id, mown]);
  await install(pool, { publicBaseUrl: 'http://skyfly.test', pagesBaseUrl: '' }, { log: quiet });
  assert.equal((await one('SELECT published_version_id AS v FROM landing_pages WHERE id = $1', [meta.id])).v, mown);
  // Back to the updated pages for the next tests.
  await pool.query('UPDATE landing_pages SET published_version_id = $2 WHERE id = $1', [lp.id, updatedWa]);
  await pool.query('UPDATE landing_pages SET published_version_id = $2 WHERE id = $1', [meta.id, mcur.id]);
});

test('each course page keeps its own colours: AI vermilion, WhatsApp deep green, Facebook & Instagram Ads ultramarine', async () => {
  const css = async (code) => (await request(app).get(`/p/${code}/`).expect(200)).text;
  const ai = await css('ai-content-creation-monetisation');
  const wa = await css('whatsapp-business-sales-mastery');
  const meta = await css('meta-ads-mastery');
  assert.match(ai, /#ff4a1c/i); assert.match(ai, /Sofia\+Sans\+Condensed/); assert.doesNotMatch(ai, /#1d2bd8|#073b30/i);
  assert.match(wa, /#073b30/i); assert.match(wa, /#ffc83d/i); assert.match(wa, /family=Archivo/); assert.doesNotMatch(wa, /#1d2bd8|#ff4a1c/i);
  assert.match(meta, /#1d2bd8/i); assert.doesNotMatch(meta, /#ff4a1c|#073b30/i);
});
