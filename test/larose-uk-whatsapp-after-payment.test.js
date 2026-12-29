// Larose UK page: NO WhatsApp on the sales page; the WhatsApp contact ("CLICK HERE TO SPEAK WITH OUR REPRESENTATIVE")
// appears ONLY on the customer's private order page once the payment is verified (Paid) by the business. Covers the
// shipped page update (only WhatsApp items change; prices, packages, Selar links, bank transfer and form unchanged),
// the Selar journey (saved order → verified by the business → contact shown), the bank transfer journey (I HAVE PAID →
// still hidden → owner verifies → shown), and that pages without the setting keep their WhatsApp behaviour.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, cpSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import request from 'supertest';
import { setup, resetDatabase, csrfToken } from './helpers.js';
import { installPackagedPage, applyPackagedUpdates, applyConnect } from '../src/services/packagedPages.js';
import { hashPassword } from '../src/lib/passwords.js';
import { selarLinks } from './larose-uk-selar-links.js';

const SRC = path.resolve('landing-pages/install/larose-uk');
const { pool, app } = setup({ allowedOrigins: [] });
const quiet = { log: () => {}, error: () => {} };
const cfg = { publicBaseUrl: 'http://skyfly.test' };
const m = JSON.parse(readFileSync(path.join(SRC, 'manifest.json'), 'utf8'));
const waUpdate = m.updates.find((u) => u.id === '2026-12-22-whatsapp-after-payment');
const installed = applyConnect(readFileSync(path.join(SRC, 'index.html'), 'utf8'), m.connect ?? []);
// The page as it is live today: installed, then the bank transfer and Selar updates (both applied in production).
const liveToday = m.updates.slice(0, m.updates.indexOf(waUpdate)).reduce((h, u) => applyConnect(h, u.edits), installed);
const after1 = applyConnect(liveToday, waUpdate.edits);
const PHRASE = 'CLICK HERE TO SPEAK WITH OUR REPRESENTATIVE';
const PAID_MSG = 'Payment confirmed! Thank you for choosing Larose Afrika. Our customer support representative is ready to assist you.';
// Any WhatsApp contact: a wa.me / api.whatsapp.com link, the page's WhatsApp icon, the floating button or the number.
const WA_CONTACT = /wa\.me|api\.whatsapp\.com|#waico|class="wafbtn|class="wa-sbtn|class="waf"|447594801289|\+44 7594 801289/;
let larose; let base; const agents = {};

async function signIn(email) {
  const agent = request.agent(app);
  const _csrf = await csrfToken(agent, '/login');
  await agent.post('/login').type('form').send({ _csrf, email, password: 'correct-horse-battery' }).expect(302);
  return agent;
}
async function csrfOf(agent, url) {
  const res = await agent.get(url).expect(200);
  return res.text.match(/name="_csrf" value="([^"]+)"/)[1];
}
const order = (key, product, extra = {}) => request(app).post('/api/public/orders').set('Origin', 'null').send({
  landingPage: 'larose-uk', idempotencyKey: key,
  customer: { name: 'TEST ORDER Jane Smith', phone: '+447700900123', email: 'jane@example.co.uk', address: '1 Test Street, London' },
  items: [{ product, quantity: 1 }], ...extra,
});
const pathOf = (url) => new URL(url).pathname + new URL(url).search;
const waLinks = (html) => html.match(/https:\/\/wa\.me\/[^"]+/g) ?? [];

before(async () => {
  await resetDatabase(pool);
  const hash = await hashPassword('correct-horse-battery');
  const user = async (email) => (await pool.query('INSERT INTO users (email, password_hash, name, email_verified_at) VALUES ($1, $2, $1, now()) RETURNING id', [email, hash])).rows[0].id;
  const owner = await user('owner@larose.test');
  ({ rows: [larose] } = await pool.query("INSERT INTO businesses (owner_id, name, slug, currency, subscription_status) VALUES ($1, 'Larose Natural Skincare Nigeria', 'larose-nigeria', 'NGN', 'internal') RETURNING id, slug", [owner]));
  await pool.query("INSERT INTO business_members (business_id, user_id, role) VALUES ($1, $2, 'owner')", [larose.id, owner]);
  await pool.query("INSERT INTO business_members (business_id, user_id, role) VALUES ($1, $2, 'staff')", [larose.id, await user('staff@larose.test')]);
  const d = mkdtempSync(path.join(tmpdir(), 'pkg-uk-wa-'));
  cpSync(SRC, d, { recursive: true });
  const mm = JSON.parse(readFileSync(path.join(d, 'manifest.json'), 'utf8'));
  mm.business = { ...mm.business, id: larose.id, slug: larose.slug };
  writeFileSync(path.join(d, 'manifest.json'), JSON.stringify(mm));
  assert.equal((await installPackagedPage(pool, cfg, d, { log: quiet })).status, 'published');
  const u = await applyPackagedUpdates(pool, cfg, d, { log: quiet });
  assert.deepEqual(u.map((x) => [x.id, x.status]), [['2026-12-20-package-1-bank-transfer-option', 'applied'], ['2026-12-21-selar-online-payment', 'applied'], ['2026-12-22-whatsapp-after-payment', 'applied'], ['2026-12-29-uk-dataset-single-events', 'applied']], JSON.stringify(u));
  base = `/businesses/${larose.id}`;
  for (const k of ['owner@larose.test', 'staff@larose.test']) agents[k] = await signIn(k);
});
after(() => pool.end());

test('the update: every text it changes is on the live page exactly once; afterwards NO WhatsApp icon, button or link on the sales page', () => {
  assert.ok(waUpdate, 'update shipped');
  assert.deepEqual(m.updates.slice(0, m.updates.indexOf(waUpdate)).map((u) => u.id), ['2026-12-20-package-1-bank-transfer-option', '2026-12-21-selar-online-payment'], 'applied after the bank transfer and Selar updates');
  for (const e of waUpdate.edits) assert.equal(liveToday.split(e.find).length, 2, `found once: ${e.find.slice(0, 60)}`);
  // Before: the floating button, two WhatsApp buttons, the footer link and the script's bank transfer fallback link.
  assert.equal(waLinks(liveToday).length, 5);
  assert.equal(liveToday.split('<use href="#waico"/>').length - 1, 4, 'four WhatsApp icons (incl. the payment button)');
  assert.doesNotMatch(after1, WA_CONTACT);
  assert.equal(waLinks(after1).length, 0);
  assert.doesNotMatch(after1, /<a [^>]*whatsapp/i, 'no link mentions WhatsApp');
  // The two call-to-action buttons now take the customer to the packages, in the page's existing gold button style.
  assert.equal((after1.match(/<a class="btng" href="#packages"[^>]*onclick="smoothTo\('packages',event\)">👉 [^<]*Choose My Package<\/a>/g) ?? []).length, 2);
  assert.match(after1, /🔒 Go to Secure Payment/);
  assert.match(after1, /Once your payment is confirmed, you can speak with our representative\./);
  // The bank transfer fallback (Skyfly unreachable) no longer sends the customer to WhatsApp.
  assert.match(after1, /could not open the bank transfer details just now/);
});

test('the update changes nothing else: packages, prices, Selar links, bank transfer, form, countdown, pixel, SEO', () => {
  // Mark each edited place: the live page and the new page differ ONLY there (so nothing else moved).
  const marked = waUpdate.edits.reduce((h, e, i) => applyConnect(h, [{ find: e.find, replace: `\u0000${i}\u0000` }]), liveToday);
  const fill = (key) => marked.replace(/\u0000(\d+)\u0000/g, (_, i) => waUpdate.edits[Number(i)][key]);
  assert.equal(fill('find'), liveToday);
  assert.equal(fill('replace'), after1);
  const payObj = (s) => s.slice(s.indexOf('const PAY={'), s.indexOf('};', s.indexOf('const PAY={')) + 2);
  assert.equal(payObj(after1), payObj(liveToday), 'Selar links object byte-for-byte unchanged');
  assert.ok(payObj(after1).includes(`"${selarLinks.p1}"`) && payObj(after1).includes(`"${selarLinks.p2}"`));
  for (const s of ['SKY_TRANSFER=["uk-package-1"]', 'name="pm" value="card" checked', 'name="pm" value="bank"', 'window.location.href=r.data.confirmationUrl',
    'const url=PAY[pr];', 'window.location.href=url;', '"uk-package-1", "price": 75', '"uk-package-2", "price": 120', 'Package 1 — The Starter Glow · £75', 'Package 2 — The Power Glow · £120',
    "fbq('init','1357015185691765')", 'https://sheetdb.io/api/v1/m111fq96ve953', 'id="fn"', 'id="addr"', 'id="ph"', 'id="em"', 'id="pr"', 'Continue to Secure Payment', 'id="th"', 'id="sbot"']) {
    assert.ok(after1.includes(s), `kept: ${s}`);
  }
  const head = (h) => h.slice(0, h.indexOf('</head>'));
  assert.equal(head(after1), head(liveToday), 'head (title, description, social tags, pixel, styles) unchanged');
  // Bank transfer settings: identical to the ones live today, plus the one new setting.
  const { contactAfterPayment, ...rest } = waUpdate.bankTransfer;
  assert.equal(contactAfterPayment, true);
  assert.deepEqual(rest, m.updates[0].bankTransfer);
});

test('the served sales page: no WhatsApp contact; the order API never returns a WhatsApp link before payment', async () => {
  const page = await request(app).get('/p/larose-uk/').expect(200);
  assert.doesNotMatch(page.text, WA_CONTACT);
  assert.ok(page.text.includes(JSON.stringify(selarLinks.p1)) && page.text.includes(JSON.stringify(selarLinks.p2)));
  const { rows: [lp] } = await pool.query("SELECT bank_transfer FROM landing_pages WHERE slug = 'larose-uk'");
  assert.equal(lp.bank_transfer.contactAfterPayment, true);
  const selar = await order('uk-wa-api-00000000001', 'uk-package-2');
  const bank = await order('uk-wa-api-00000000002', 'uk-package-1', { paymentMethod: 'bank_transfer' });
  for (const r of [selar, bank]) {
    assert.equal(r.status, 201, JSON.stringify(r.body));
    assert.equal(r.body.whatsappUrl, null);
    assert.doesNotMatch(JSON.stringify(r.body), /wa\.me|447594801289/);
  }
});

test('A. Selar: saved order → order page without WhatsApp (a return from the checkout proves nothing) → business verifies (Paid) → WhatsApp contact shown once', async () => {
  const r = await order('uk-wa-selar-000000001', 'uk-package-1');
  assert.equal(r.status, 201);
  assert.deepEqual([r.body.paymentMethod, r.body.paymentStatus, r.body.total, r.body.currency], ['cod', 'unpaid', 75, 'GBP']);
  const url = pathOf(r.body.confirmationUrl);
  let page = await request(app).get(url).expect(200);
  assert.match(page.text, /data-payment-state="awaiting"/);
  assert.match(page.text, /Waiting for payment confirmation\./);
  assert.match(page.text, /We have received your order at Larose Skincare\./, 'the UK brand, not the Nigerian business name');
  assert.doesNotMatch(page.text, /Pay on delivery/, 'paid online on Selar, not on delivery');
  assert.doesNotMatch(page.text, /wa\.me|whatsapp|data-paid-contact/i);
  assert.ok(!page.text.includes(PHRASE));
  // The owner checks the sale in Selar, then marks the order Paid in Skyfly (the only proof of payment Skyfly has).
  const { rows: [o] } = await pool.query('SELECT id FROM orders WHERE reference = $1', [r.body.reference]);
  const owner = agents['owner@larose.test'];
  const _csrf = await csrfOf(owner, `${base}/orders/${o.id}`);
  await owner.post(`${base}/orders/${o.id}/status`).type('form').send({ _csrf, kind: 'payment', status: 'paid', note: 'TEST: seen in Selar' }).expect(302);
  page = await request(app).get(url).expect(200);
  assert.match(page.text, /data-payment-state="verified"/);
  assert.match(page.text, /data-paid-contact/);
  assert.match(page.text, /data-whatsapp-icon/);
  assert.equal(page.text.split(PHRASE).length, 2, 'the exact link text, once');
  assert.ok(page.text.includes(`data-paid-message>${PAID_MSG}<`), 'the exact confirmation message');
  const links = waLinks(page.text);
  assert.equal(links.length, 1, 'exactly one WhatsApp link (no duplicate)');
  const wa = new URL(links[0].replace(/&amp;/g, '&'));
  assert.equal(`${wa.origin}${wa.pathname}`, 'https://wa.me/447594801289', 'the Larose UK business number');
  assert.equal(wa.searchParams.get('text'), `Hello Larose Skincare. My payment for order ${r.body.reference} has been confirmed. I would like to speak with a representative.`);
  assert.match(page.text, /id="paid-whatsapp"[^>]*>/);
  assert.match(page.text, /<a href="https:\/\/wa\.me\/447594801289\?text=[^"]+" target="_blank" rel="noopener" id="paid-whatsapp"/);
  // Payment no longer Paid (e.g. the business corrects a mistake): the contact disappears again.
  const c2 = await csrfOf(owner, `${base}/orders/${o.id}`);
  await owner.post(`${base}/orders/${o.id}/status`).type('form').send({ _csrf: c2, kind: 'payment', status: 'unpaid' }).expect(302);
  page = await request(app).get(url).expect(200);
  assert.doesNotMatch(page.text, /wa\.me|data-paid-contact/);
  // Without the private token, nothing is shown.
  await request(app).get(`/o/${r.body.reference}?t=wrong-token-0000000000`).expect(404);
});

test('B. Bank transfer: details shown without WhatsApp → I HAVE PAID keeps it hidden → owner verifies → WhatsApp contact shown once', async () => {
  const r = await order('uk-wa-bank-0000000001', 'uk-package-1', { paymentMethod: 'bank_transfer' });
  assert.equal(r.status, 201);
  const url = pathOf(r.body.confirmationUrl);
  const t = new URL(r.body.confirmationUrl).searchParams.get('t');
  let page = await request(app).get(url).expect(200);
  assert.match(page.text, /data-bank-details/);
  assert.match(page.text, /I HAVE PAID — CONFIRM MY ORDER/);
  assert.doesNotMatch(page.text, /wa\.me|whatsapp|data-paid-contact/i);
  assert.doesNotMatch(page.headers['content-security-policy'] ?? '', /wa\.me/, 'no WhatsApp hand-over allowed by the page policy');
  // The customer says they paid: recorded, NOT paid, and no WhatsApp.
  const res = await request(app).post(`/o/${r.body.reference}/confirm-payment`).type('form').send({ t }).expect(303);
  assert.equal(res.headers.location, `/o/${r.body.reference}?t=${t}#status`);
  page = await request(app).get(url).expect(200);
  assert.match(page.text, /data-status="pending">Payment confirmation requested</);
  assert.doesNotMatch(page.text, /wa\.me|whatsapp|data-paid-contact/i);
  const { rows: [o] } = await pool.query('SELECT id, payment_status FROM orders WHERE reference = $1', [r.body.reference]);
  assert.equal(o.payment_status, 'pending');
  // Staff cannot verify money; the contact stays hidden.
  const staff = agents['staff@larose.test'];
  const sc = await csrfOf(staff, `${base}/orders/${o.id}`);
  await staff.post(`${base}/orders/${o.id}/transfer/verify`).type('form').send({ _csrf: sc, checked: 'yes' }).expect(403);
  assert.doesNotMatch((await request(app).get(url).expect(200)).text, /wa\.me|data-paid-contact/);
  // "Payment failed": still hidden, and the message no longer points to WhatsApp.
  const owner = agents['owner@larose.test'];
  let _csrf = await csrfOf(owner, `${base}/orders/${o.id}`);
  await owner.post(`${base}/orders/${o.id}/transfer/fail`).type('form').send({ _csrf }).expect(302);
  page = await request(app).get(url).expect(200);
  assert.match(page.text, /data-failed/);
  assert.doesNotMatch(page.text, /wa\.me|whatsapp|data-paid-contact/i);
  await request(app).post(`/o/${r.body.reference}/confirm-payment`).type('form').send({ t }).expect(303);
  // The owner checks the account and verifies: the contact appears.
  _csrf = await csrfOf(owner, `${base}/orders/${o.id}`);
  await owner.post(`${base}/orders/${o.id}/transfer/verify`).type('form').send({ _csrf, checked: 'yes' }).expect(302);
  page = await request(app).get(url).expect(200);
  assert.match(page.text, /data-status="paid">Payment verified</);
  assert.match(page.text, /data-paid-contact/);
  assert.match(page.text, /data-whatsapp-icon/);
  assert.equal(page.text.split(PHRASE).length, 2);
  assert.ok(page.text.includes(`data-paid-message>${PAID_MSG}<`));
  const links = waLinks(page.text);
  assert.equal(links.length, 1, 'exactly one WhatsApp link (no duplicate)');
  const wa = new URL(links[0].replace(/&amp;/g, '&'));
  assert.equal(`${wa.origin}${wa.pathname}`, 'https://wa.me/447594801289');
  assert.match(wa.searchParams.get('text'), new RegExp(`order ${r.body.reference} has been confirmed`));
  assert.doesNotMatch(page.text, /CONFIRM MY ORDER|data-bank-details/);
});

test('pages without "contact after payment" keep their WhatsApp behaviour exactly as before', async () => {
  const { rows: [lp] } = await pool.query("SELECT id, bank_transfer FROM landing_pages WHERE slug = 'larose-uk'");
  await pool.query('UPDATE landing_pages SET bank_transfer = $2 WHERE id = $1', [lp.id, JSON.stringify({ ...lp.bank_transfer, contactAfterPayment: false })]);
  try {
    const bank = await order('uk-wa-off-00000000001', 'uk-package-1', { paymentMethod: 'bank_transfer' });
    const t = new URL(bank.body.confirmationUrl).searchParams.get('t');
    const page = await request(app).get(pathOf(bank.body.confirmationUrl)).expect(200);
    assert.match(page.text, /Opens WhatsApp with your order details/);
    const res = await request(app).post(`/o/${bank.body.reference}/confirm-payment`).type('form').send({ t }).expect(303);
    assert.match(res.headers.location, /^https:\/\/wa\.me\/447594801289\?text=/);
    const cod = await order('uk-wa-off-00000000002', 'uk-package-2');
    const c = await request(app).get(pathOf(cod.body.confirmationUrl)).expect(200);
    assert.match(c.text, /Chat with us on WhatsApp/);
    assert.doesNotMatch(c.text, /data-paid-contact|data-payment-state/);
  } finally {
    await pool.query('UPDATE landing_pages SET bank_transfer = $2 WHERE id = $1', [lp.id, JSON.stringify(lp.bank_transfer)]);
  }
});
