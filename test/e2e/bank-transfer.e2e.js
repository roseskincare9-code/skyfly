// Browser test (local Skyfly, Chromium) of the Larose UK page's £75 bank transfer checkout on a phone and on a
// desktop, through the real start-up path: Skyfly installs the shipped page into business #2 "larose-nigeria" and
// applies the shipped one-time updates (UK bank transfer as an EXTRA option for Package 1; online payment moved from
// Stripe to Selar). Then, per device: Package 1 with the default choice (online payment) → the exact Selar link; Package 1 with "UK bank transfer" chosen → the payment page
// (order number, product, £75, exact bank details and payment reference with Copy buttons that really copy, nothing to
// type) → "I HAVE PAID — CONFIRM MY ORDER" → WhatsApp (stopped before leaving) with the order's details; the order is
// "Payment confirmation requested", never paid, and pressing again creates nothing new. Package 2 goes to the exact
// Selar link (stopped before Selar); nothing ever goes to Stripe. Finally the owner reviews in the dashboard: one order marked Payment failed (not
// paid), one Payment verified after ticking "the money has arrived" (the customer's page shows Payment verified).
//   node --env-file=.env.test test/e2e/bank-transfer.e2e.js        Screenshots: test/e2e/screenshots/bank-transfer/
import { spawn } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { chromium, devices } from 'playwright-core';
import { createPool } from '../../src/db.js';
import { hashPassword } from '../../src/lib/passwords.js';
import { resetDatabase, testDatabaseUrl } from '../helpers.js';
import { selarLinks } from '../larose-uk-selar-links.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const shots = path.join(root, 'test/e2e/screenshots/bank-transfer');
mkdirSync(shots, { recursive: true });
const SKYFLY = 'http://localhost:3120';
const BANK = [
  ['Bank', 'Citibank'], ['Beneficiary', 'LAROSE SKINCARE LLC'], ['Transfer type', 'Local transfer'], ['Sort code', '18-50-08'],
  ['Account number', '57227272'], ['IBAN', 'GB88CITI18500857227272'], ['BIC/SWIFT', 'CITIGB2L'],
  ['Bank address', 'Canada Square, Canary Wharf, London, E14 5LB, United Kingdom'],
];
const P1 = 'Package 1 – The Starter Glow (1kg Soap + Free Glow Oil) – £75';
const P2 = 'Package 2 – The Power Glow (2kg Soap + Free Glow Oil) – £120';

const pool = createPool(testDatabaseUrl(), false);
await resetDatabase(pool);
// Business #2 "larose-nigeria" (as in production), with its owner; business #1 is someone else's.
const hash = await hashPassword('correct-horse-battery');
const { rows: [other] } = await pool.query("INSERT INTO users (email, password_hash, name, email_verified_at) VALUES ('other@shop.test', $1, 'Other', now()) RETURNING id", [hash]);
await pool.query("INSERT INTO businesses (id, owner_id, name, slug, currency, subscription_status) VALUES (1, $1, 'Other Shop', 'other-shop', 'NGN', 'internal')", [other.id]);
const { rows: [owner] } = await pool.query("INSERT INTO users (email, password_hash, name, email_verified_at) VALUES ('owner@larose.test', $1, 'Larose Owner', now()) RETURNING id", [hash]);
await pool.query("INSERT INTO businesses (id, owner_id, name, slug, currency, subscription_status, whatsapp_number, order_prefix) VALUES (2, $1, 'Larose Natural Skincare Nigeria', 'larose-nigeria', 'NGN', 'internal', '+2349049206695', 'LR')", [owner.id]);
await pool.query("SELECT setval('businesses_id_seq', 2)");
await pool.query("INSERT INTO business_members (business_id, user_id, role) VALUES (1, $1, 'owner'), (2, $2, 'owner')", [other.id, owner.id]);

const server = spawn('node', ['src/server.js'], {
  cwd: root,
  env: { ...process.env, PORT: '3120', NODE_ENV: 'development', DATABASE_URL: testDatabaseUrl(), SESSION_SECRET: 'e2e-secret', PUBLIC_BASE_URL: SKYFLY },
  stdio: ['ignore', 'inherit', 'inherit'],
});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let installed = null;
for (let i = 0; i < 150 && !installed; i += 1) {
  await sleep(200);
  ({ rows: [installed] } = await pool.query("SELECT id, bank_transfer FROM landing_pages WHERE slug = 'larose-uk' AND bank_transfer IS NOT NULL"));
}

const browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
let passed = 0; let failed = 0;
const step = async (name, fn) => {
  try { const info = await fn(); passed += 1; console.log(`PASS  ${name}${info ? ` — ${info}` : ''}`); }
  catch (err) { failed += 1; console.log(`FAIL  ${name} — ${String(err.message).split('\n').slice(0, 4).join(' ')}`); }
};
const orderRow = async (ref) => (await pool.query('SELECT id, payment_method, payment_status, total_minor, currency FROM orders WHERE reference = $1', [ref])).rows[0];
const placed = {};

async function device(name, options) {
  const ctx = await browser.newContext({ ...options, permissions: ['clipboard-read', 'clipboard-write'] });
  const selar = []; const stripe = []; const wa = [];
  // Nothing leaves this machine: Selar (and any Stripe request, which must never happen now) is recorded and stopped;
  // fonts, Meta and the Google Sheet are blocked.
  await ctx.route(/^https?:\/\/(?!localhost)/, (route) => {
    const url = route.request().url();
    if (/^https:\/\/([a-z0-9-]+\.)*selar\.(co|com)\//.test(url)) selar.push(url);
    if (/stripe\.com/.test(url)) stripe.push(url);
    return route.abort();
  });
  // WhatsApp: recorded (and stopped by the route above) whichever way the browser gets there, redirects included.
  ctx.on('request', (r) => { if (/^https:\/\/wa\.me\//.test(r.url())) wa.push(r.url()); });
  const p = await ctx.newPage();
  const fill = async (pkg) => {
    await p.goto(`${SKYFLY}/p/larose-uk/`, { waitUntil: 'load' });
    await p.fill('#fn', `TEST ORDER ${name} Customer`);
    await p.fill('#addr', '1 Test Street, London SW1A 1AA');
    await p.fill('#ph', '07700 900123');
    await p.fill('#em', `test-${name.toLowerCase()}@example.com`);
    await p.selectOption('#pr', pkg);
  };

  await step(`${name}: Package 1 (£75) shows the payment choice with "Online Card & Digital Wallet Payment – Secure Selar Checkout" selected; Package 2 shows no choice`, async () => {
    await fill(P2);
    assert.equal(await p.isVisible('#payChoice'), false, 'no choice for Package 2');
    await p.selectOption('#pr', P1);
    assert.equal(await p.isVisible('#payChoice'), true, 'choice shown for Package 1');
    assert.equal(await p.isChecked('input[name="pm"][value="card"]'), true, 'online payment is the default');
    const label = (await p.locator('input[name="pm"][value="card"]').locator('xpath=..').innerText()).replace(/\s+/g, ' ').trim();
    assert.equal(label, 'Online Card & Digital Wallet Payment – Secure Selar Checkout');
    const body = await p.content();
    assert.doesNotMatch(body, /stripe|apple pay|google pay/i, 'no Stripe, Apple Pay or Google Pay left on the page');
    assert.equal(await p.isChecked('input[name="pm"][value="bank"]'), false);
    assert.ok(await p.locator('input[name="pm"][value="bank"]').isVisible(), 'radio visible');
    await p.locator('#payChoice').scrollIntoViewIfNeeded();
    await sleep(1500); // the page fades sections in as they scroll into view
    await p.locator('#formContent').screenshot({ path: path.join(shots, `${name.toLowerCase()}-0-payment-choice.png`) });
    // The package buttons on the page select the package and show the choice too.
    await p.goto(`${SKYFLY}/p/larose-uk/`, { waitUntil: 'load' });
    await p.locator('button.pkg-cta').first().click();
    assert.equal(await p.isVisible('#payChoice'), true, 'choice shown after "Order Package 1"');
  });

  const lastOrder = async () => (await pool.query('SELECT reference, payment_method, payment_status, total_minor, currency FROM orders ORDER BY id DESC LIMIT 1')).rows[0];
  await step(`${name}: Package 1 (£75) with the default (online payment) is saved in Skyfly, then goes to the EXACT Selar link`, async () => {
    const n = (await pool.query('SELECT count(*)::int AS n FROM orders')).rows[0].n;
    await fill(P1);
    await p.click('#sb');
    for (let i = 0; i < 50 && !selar.length; i += 1) await sleep(200);
    assert.equal(selar.length, 1);
    assert.equal(selar[0], selarLinks.p1, 'the exact Selar link, nothing added');
    assert.equal(stripe.length, 0, 'nothing went to Stripe');
    assert.equal((await pool.query('SELECT count(*)::int AS n FROM orders')).rows[0].n, n + 1, 'one order saved');
    const o = await lastOrder();
    assert.deepEqual([o.payment_method, o.payment_status, Number(o.total_minor), o.currency], ['cod', 'unpaid', 7500, 'GBP']);
    selar.length = 0;
    return o.reference;
  });

  await step(`${name}: Package 1 (£75) with "UK bank transfer" chosen → the payment instructions page for the saved order`, async () => {
    await fill(P1);
    await p.check('input[name="pm"][value="bank"]');
    await Promise.all([p.waitForURL(/\/o\/[A-Z]+-[A-Z0-9]+\?t=/, { timeout: 20000 }), p.click('#sb')]);
    const ref = (await p.textContent('#bt-ref')).trim();
    placed[name] = { ref, url: p.url() };
    const o = await orderRow(ref);
    assert.deepEqual([o.payment_method, o.payment_status, Number(o.total_minor), o.currency], ['bank_transfer', 'unpaid', 7500, 'GBP']);
    assert.equal(stripe.length, 0, 'nothing went to Stripe');
    assert.equal(selar.length, 0, 'nothing went to Selar');
    return ref;
  });

  await step(`${name}: the payment page shows order number, product, GBP amount, exact bank details with Copy buttons, payment reference; no form fields`, async () => {
    assert.equal((await p.textContent('#bt-ref')).trim(), placed[name].ref);
    assert.equal((await p.textContent('[data-product]')).trim(), '1KG Halfcast Super Fort Herbal Soap');
    assert.equal((await p.textContent('[data-offer="gift"]')).trim(), 'FREE GIFT: ONE Glow Oil');
    assert.equal((await p.textContent('#bt-amount')).trim(), '£75');
    assert.equal((await p.textContent('[data-status]')).trim(), 'Awaiting payment');
    for (const [label, value] of BANK) {
      const row = p.locator(`[data-detail="${label}"]`);
      assert.equal((await row.locator('.v').textContent()).trim(), value, label);
      assert.ok(await row.locator('button.copy').isVisible(), `${label}: Copy button visible`);
    }
    assert.equal((await p.textContent('#bt-payref')).trim(), placed[name].ref);
    assert.deepEqual(await p.locator('[data-method]').evaluateAll((els) => els.map((e) => [e.querySelector('strong').textContent, e.dataset.method])), [['GBP local bank transfer', 'available']]);
    // Nothing to type: the old name / order number / amount / reference / receipt fields and "How to pay" are gone.
    assert.equal(await p.locator('input:not([type=hidden]), textarea, select').count(), 0);
    assert.ok(!(await p.textContent('body')).includes('How to pay'));
    assert.equal((await p.textContent('[data-instruction]')).trim(), "Complete your bank transfer using the payment details above. Once you've made payment, click the button below to confirm your order with our team.");
    assert.equal(await p.locator('button[type=submit]').count(), 1);
    assert.equal((await p.textContent('#confirm-btn')).trim(), 'I HAVE PAID — CONFIRM MY ORDER');
    assert.ok(await p.locator('#confirm-btn').isVisible());
    // Nothing overflows the screen sideways.
    assert.ok(await p.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), 'no sideways scrolling');
    await p.screenshot({ path: path.join(shots, `${name.toLowerCase()}-1-payment-page.png`), fullPage: true });
  });

  await step(`${name}: Copy really copies (sort code, account number, IBAN, payment reference)`, async () => {
    for (const [label, want] of [['Sort code', '18-50-08'], ['Account number', '57227272'], ['IBAN', 'GB88CITI18500857227272'], ['Payment reference', placed[name].ref]]) {
      const btn = p.locator(`[data-detail="${label}"] button.copy`);
      await btn.click();
      await p.waitForFunction((b) => b.textContent === 'Copied ✓', await btn.elementHandle(), { timeout: 3000 });
      assert.equal(await p.evaluate(() => navigator.clipboard.readText()), want, label);
    }
  });

  await step(`${name}: "I HAVE PAID — CONFIRM MY ORDER" opens WhatsApp (UK number) with the order details; the order is "Payment confirmation requested", NOT paid`, async () => {
    const { rows: [{ n: ordersBefore }] } = await pool.query('SELECT count(*)::int AS n FROM orders');
    await p.click('#confirm-btn');
    for (let i = 0; i < 50 && !wa.length; i += 1) await sleep(200);
    await sleep(1500); // let the (stopped) WhatsApp navigation settle before going back
    assert.equal(wa.length, 1, 'WhatsApp opened once');
    const u = new URL(wa[0]);
    assert.equal(`${u.origin}${u.pathname}`, 'https://wa.me/447594801289');
    const text = u.searchParams.get('text');
    for (const line of ['Hello Larose Skincare. I have completed my payment and would like you to confirm my order.', `Order number: ${placed[name].ref}`,
      `Name: TEST ORDER ${name} Customer`, 'Product: UK Package 1 – The Starter Glow (1kg Soap + Free Glow Oil)', 'Amount: £75', 'Please confirm receipt of my payment. Thank you.']) assert.ok(text.includes(line), line);
    const { rows: [o] } = await pool.query('SELECT payment_status, payment_confirmation_requested_at AS at, payment_confirmation_requests AS n FROM orders WHERE reference = $1', [placed[name].ref]);
    assert.deepEqual([o.payment_status, o.n, Boolean(o.at)], ['pending', 1, true]);
    // Back on the payment page: the new status; pressing again creates no new order.
    await p.goto(placed[name].url, { waitUntil: 'load' });
    assert.equal((await p.textContent('[data-status]')).trim(), 'Payment confirmation requested');
    assert.ok(await p.locator('[data-requested]').isVisible());
    await p.screenshot({ path: path.join(shots, `${name.toLowerCase()}-2-confirmation-requested.png`), fullPage: true });
    wa.length = 0;
    await p.click('#confirm-btn');
    for (let i = 0; i < 50 && !wa.length; i += 1) await sleep(200);
    await sleep(1500);
    assert.equal(wa.length, 1);
    assert.equal((await pool.query('SELECT count(*)::int AS n FROM orders')).rows[0].n, ordersBefore, 'no new order');
    assert.equal((await orderRow(placed[name].ref)).payment_status, 'pending');
    await p.goto(placed[name].url, { waitUntil: 'load' });
    return text.split('\n').filter(Boolean).join(' | ');
  });

  await step(`${name}: Package 2 (£120): saved in Skyfly, then the EXACT Selar link`, async () => {
    await fill(P2);
    await p.click('#sb');
    for (let i = 0; i < 50 && !selar.length; i += 1) await sleep(200);
    assert.equal(selar.length, 1);
    assert.equal(selar[0], selarLinks.p2, 'the exact Selar link, nothing added');
    assert.equal(stripe.length, 0, 'nothing went to Stripe');
    const o = await lastOrder();
    assert.deepEqual([o.payment_method, o.payment_status, Number(o.total_minor)], ['cod', 'unpaid', 12000]);
    return o.reference;
  });
  await ctx.close();
}

try {
  await step('start-up installed the UK page into business #2 and applied the bank transfer update, then the Selar update, once each', async () => {
    assert.ok(installed, 'page with bank transfer settings');
    const { rows } = await pool.query("SELECT details->>'update' AS u FROM audit_log WHERE action = 'page.packaged_update' ORDER BY id");
    assert.deepEqual(rows.map((r) => r.u), ['2026-12-20-package-1-bank-transfer-option', '2026-12-21-selar-online-payment']);
  });
  await device('Phone', devices['iPhone 13']);
  await device('Desktop', { viewport: { width: 1280, height: 900 } });

  await step('owner: the order list shows the payment confirmation requests; "Payment failed" keeps an order unpaid; "Payment verified" needs the tick', async () => {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const p = await ctx.newPage();
    await p.goto(`${SKYFLY}/login`);
    await p.fill('#email', 'owner@larose.test');
    await p.fill('#password', 'correct-horse-battery');
    await Promise.all([p.waitForLoadState('load'), p.click('main button[type=submit]')]);
    await p.goto(`${SKYFLY}/businesses/2/orders`);
    assert.match(await p.textContent('[data-transfers-banner]'), /2 bank transfers: payment confirmation requested/);
    assert.equal(await p.locator('[data-transfer-badge]').count(), 2);
    await p.screenshot({ path: path.join(shots, 'owner-1-orders-list.png'), fullPage: true });

    // The phone order: everything needed to find it, then "Payment failed".
    const phone = await orderRow(placed.Phone.ref);
    await p.goto(`${SKYFLY}/businesses/2/orders/${phone.id}`);
    const card = await p.textContent('[data-transfer-payment]');
    assert.match(card, /Payment confirmation requested/);
    assert.ok(card.includes(placed.Phone.ref) && card.includes('£75'));
    assert.match(await p.textContent('[data-requested-at]'), /pressed 2 times/);
    const main = await p.textContent('main');
    assert.ok(main.includes('TEST ORDER Phone Customer') && main.includes('1 Test Street, London SW1A 1AA') && main.includes('UK Package 1'), 'customer, address and product shown');
    await p.screenshot({ path: path.join(shots, 'owner-2-order-requested.png'), fullPage: true });
    await p.fill('[data-fail-form] input[name=note]', 'TEST: not in the account');
    await Promise.all([p.waitForURL(/transfer=failed/), p.click('[data-fail-form] button[type=submit]')]);
    assert.equal((await orderRow(placed.Phone.ref)).payment_status, 'failed');

    // The desktop order: the tick is required first, then "Payment verified".
    const desk = await orderRow(placed.Desktop.ref);
    await p.goto(`${SKYFLY}/businesses/2/orders/${desk.id}`);
    await p.click('[data-verify-form] button[type=submit]');
    assert.ok(!p.url().includes('transfer=verified'), 'not verified without the tick');
    assert.equal((await orderRow(placed.Desktop.ref)).payment_status, 'pending');
    await p.check('[data-verify-form] input[name=checked]');
    await Promise.all([p.waitForURL(/transfer=verified/), p.click('[data-verify-form] button[type=submit]')]);
    assert.equal((await orderRow(placed.Desktop.ref)).payment_status, 'paid');
    await p.screenshot({ path: path.join(shots, 'owner-3-verified.png'), fullPage: true });
    await ctx.close();
  });

  await step('customer pages after review: verified order shows "Payment verified" (no button); failed one shows "Payment failed" and the button again', async () => {
    const ctx = await browser.newContext(devices['iPhone 13']);
    const p = await ctx.newPage();
    await p.goto(placed.Desktop.url);
    assert.equal((await p.textContent('[data-status]')).trim(), 'Payment verified');
    assert.equal(await p.locator('#confirm-btn').count(), 0);
    await p.goto(placed.Phone.url);
    assert.equal((await p.textContent('[data-status]')).trim(), 'Payment failed');
    assert.ok(await p.locator('[data-failed]').isVisible());
    assert.ok(await p.locator('#confirm-btn').isVisible());
    await p.screenshot({ path: path.join(shots, 'phone-3-after-payment-failed.png'), fullPage: true });
    await ctx.close();
  });
} finally {
  await browser.close();
  server.kill();
  await pool.end();
}
console.log(failed ? `${failed} check(s) FAILED, ${passed} passed` : `All ${passed} checks passed`);
process.exit(failed ? 1 : 0);
