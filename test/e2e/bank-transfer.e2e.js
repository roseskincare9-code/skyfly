// Browser test (local Skyfly, Chromium) of the Larose UK page's £75 bank transfer checkout on a phone and on a
// desktop, through the real start-up path: Skyfly installs the shipped page into business #2 "larose-nigeria" and
// applies the shipped one-time update (UK bank transfer as an EXTRA option for Package 1). Then, per device: Package 1
// with the default choice (card) → its Stripe link as before; Package 1 with "UK bank transfer" chosen → the payment
// instructions page (exact bank details, Copy buttons that really copy, offer, methods, AWAITING PAYMENT) → "I HAVE
// PAID" with a reference and a receipt → still AWAITING PAYMENT. Package 2 still goes to its Stripe link (stopped
// before Stripe). Finally the owner reviews in the dashboard: one submission rejected (order stays unpaid), one
// confirmed after ticking "the money has arrived" (order Paid; the customer's page shows PAID).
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

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const shots = path.join(root, 'test/e2e/screenshots/bank-transfer');
mkdirSync(shots, { recursive: true });
const SKYFLY = 'http://localhost:3120';
const BANK = [
  ['Bank', 'Citibank'], ['Beneficiary', 'LAROSE SKINCARE LLC'], ['Transfer type', 'Local transfer'], ['Sort code', '18-50-08'],
  ['Account number', '57227272'], ['IBAN', 'GB88CITI18500857227272'], ['BIC/SWIFT', 'CITIGB2L'],
  ['Bank address', 'Canada Square, Canary Wharf, London, E14 5LB, United Kingdom'],
];
const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da63f8ffff3f0005fe02fea7d6a4a40000000049454e44ae426082', 'hex');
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
  const stripe = [];
  // Nothing leaves this machine: Stripe is recorded and stopped; fonts, Meta and the Google Sheet are blocked.
  await ctx.route(/^https?:\/\/(?!localhost)/, (route) => {
    if (/buy\.stripe\.com/.test(route.request().url())) stripe.push(route.request().url());
    return route.abort();
  });
  const p = await ctx.newPage();
  const fill = async (pkg) => {
    await p.goto(`${SKYFLY}/p/larose-uk/`, { waitUntil: 'load' });
    await p.fill('#fn', `TEST ORDER ${name} Customer`);
    await p.fill('#addr', '1 Test Street, London SW1A 1AA');
    await p.fill('#ph', '07700 900123');
    await p.fill('#em', `test-${name.toLowerCase()}@example.com`);
    await p.selectOption('#pr', pkg);
  };

  await step(`${name}: Package 1 (£75) shows the payment choice with card (Stripe) selected; Package 2 shows no choice`, async () => {
    await fill(P2);
    assert.equal(await p.isVisible('#payChoice'), false, 'no choice for Package 2');
    await p.selectOption('#pr', P1);
    assert.equal(await p.isVisible('#payChoice'), true, 'choice shown for Package 1');
    assert.equal(await p.isChecked('input[name="pm"][value="card"]'), true, 'card is the default');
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

  await step(`${name}: Package 1 (£75) with the default (card) still goes to its Stripe link, with the order reference`, async () => {
    await fill(P1);
    await p.click('#sb');
    for (let i = 0; i < 50 && !stripe.length; i += 1) await sleep(200);
    assert.equal(stripe.length, 1);
    const u = new URL(stripe[0]);
    assert.equal(`${u.origin}${u.pathname}`, 'https://buy.stripe.com/bJe14mfCKcSl7xHbsc2cg02');
    const ref = u.searchParams.get('client_reference_id');
    const o = await orderRow(ref);
    assert.deepEqual([o.payment_method, Number(o.total_minor), o.currency], ['cod', 7500, 'GBP']);
    stripe.length = 0;
    return ref;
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
    return ref;
  });

  await step(`${name}: the page shows the exact bank details, each with a Copy button, the offer and AWAITING PAYMENT`, async () => {
    for (const [label, value] of BANK) {
      const row = p.locator(`[data-detail="${label}"]`);
      assert.equal((await row.locator('.v').textContent()).trim(), value, label);
      assert.ok(await row.locator('button.copy').isVisible(), `${label}: Copy button visible`);
    }
    assert.equal(await p.locator('[data-status="awaiting"]').textContent(), 'AWAITING PAYMENT');
    assert.equal((await p.textContent('[data-offer="title"]')).trim(), '1KG Halfcast Super Fort Herbal Soap');
    assert.equal((await p.textContent('[data-offer="price"]')).trim(), 'Price: £75');
    assert.equal((await p.textContent('[data-offer="gift"]')).trim(), 'FREE GIFT: ONE Glow Oil');
    assert.equal((await p.textContent('#bt-amount')).trim(), '£75');
    assert.deepEqual(await p.locator('[data-method]').evaluateAll((els) => els.map((e) => [e.querySelector('strong').textContent, e.dataset.method])),
      [['GBP local bank transfer', 'available'], ['International bank transfer', 'unconfirmed'], ['International money transfer', 'unconfirmed']]);
    // Nothing overflows the screen sideways.
    assert.ok(await p.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), 'no sideways scrolling');
    await p.screenshot({ path: path.join(shots, `${name.toLowerCase()}-1-payment-instructions.png`), fullPage: true });
  });

  await step(`${name}: Copy really copies (sort code, account number, IBAN)`, async () => {
    for (const label of ['Sort code', 'Account number', 'IBAN']) {
      const btn = p.locator(`[data-detail="${label}"] button.copy`);
      await btn.click();
      await p.waitForFunction((b) => b.textContent === 'Copied ✓', await btn.elementHandle(), { timeout: 3000 });
      assert.equal(await p.evaluate(() => navigator.clipboard.readText()), BANK.find(([l]) => l === label)[1]);
    }
  });

  await step(`${name}: "I HAVE PAID" with an empty form sends nothing; with the details and a receipt it is recorded, order still AWAITING PAYMENT`, async () => {
    await p.fill('#amount', '');
    await p.click('#paid-form button[type=submit]');
    assert.ok(p.url().includes('?t='), 'stayed on the page (the browser asks for the missing fields)');
    assert.equal((await pool.query('SELECT count(*)::int AS n FROM payment_submissions s JOIN orders o ON o.id = s.order_id WHERE o.reference = $1', [placed[name].ref])).rows[0].n, 0);
    await p.fill('#amount', '75.00');
    await p.fill('#payment_reference', `TEST-REF-${name.toUpperCase()}`);
    await p.setInputFiles('#receipt', { name: 'receipt.png', mimeType: 'image/png', buffer: PNG });
    await Promise.all([p.waitForURL(/sent=1/), p.click('#paid-form button[type=submit]')]);
    assert.ok(await p.locator('[data-submitted]').isVisible());
    assert.equal(await p.locator('[data-status="awaiting"]').textContent(), 'AWAITING PAYMENT');
    const { rows: [s] } = await pool.query('SELECT s.payment_reference, s.amount_minor, s.receipt_type, s.status FROM payment_submissions s JOIN orders o ON o.id = s.order_id WHERE o.reference = $1', [placed[name].ref]);
    assert.deepEqual([s.payment_reference, Number(s.amount_minor), s.receipt_type, s.status], [`TEST-REF-${name.toUpperCase()}`, 7500, 'image/png', 'submitted']);
    assert.equal((await orderRow(placed[name].ref)).payment_status, 'unpaid');
    await p.screenshot({ path: path.join(shots, `${name.toLowerCase()}-2-after-i-have-paid.png`), fullPage: true });
    // The WhatsApp confirmation stays available, to the UK number, with the order number.
    const wa = await p.getAttribute('a.wa', 'href');
    assert.ok(wa.startsWith('https://wa.me/447594801289?text=') && decodeURIComponent(wa).includes(placed[name].ref), wa);
  });

  await step(`${name}: Package 2 (£120) is unchanged: saved in Skyfly, then its Stripe payment link with the order reference`, async () => {
    await fill(P2);
    await p.click('#sb');
    for (let i = 0; i < 50 && !stripe.length; i += 1) await sleep(200);
    assert.equal(stripe.length, 1);
    const u = new URL(stripe[0]);
    assert.equal(`${u.origin}${u.pathname}`, 'https://buy.stripe.com/28E6oG2PY6tXg4d3ZK2cg03');
    const ref = u.searchParams.get('client_reference_id');
    const o = await orderRow(ref);
    assert.deepEqual([o.payment_method, Number(o.total_minor)], ['cod', 12000]);
    return ref;
  });
  await ctx.close();
}

try {
  await step('start-up installed the UK page into business #2 and applied the bank transfer update once', async () => {
    assert.ok(installed, 'page with bank transfer settings');
    const { rows } = await pool.query("SELECT details->>'update' AS u FROM audit_log WHERE action = 'page.packaged_update'");
    assert.deepEqual(rows.map((r) => r.u), ['2026-12-20-package-1-bank-transfer-option']);
  });
  await device('Phone', devices['iPhone 13']);
  await device('Desktop', { viewport: { width: 1280, height: 900 } });

  await step('owner: the order list shows the payment submissions waiting for verification', async () => {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const p = await ctx.newPage();
    await p.goto(`${SKYFLY}/login`);
    await p.fill('#email', 'owner@larose.test');
    await p.fill('#password', 'correct-horse-battery');
    await Promise.all([p.waitForLoadState('load'), p.click('main button[type=submit]')]);
    await p.goto(`${SKYFLY}/businesses/2/orders`);
    assert.match(await p.textContent('[data-transfers-banner]'), /2 bank transfers waiting for verification/);
    assert.equal(await p.locator('[data-transfer-badge]').count(), 2);
    await p.screenshot({ path: path.join(shots, 'owner-1-orders-list.png'), fullPage: true });

    // Reject the phone order's submission: the order stays unpaid.
    const phone = await orderRow(placed.Phone.ref);
    await p.goto(`${SKYFLY}/businesses/2/orders/${phone.id}`);
    assert.match(await p.textContent('[data-transfers]'), /TEST-REF-PHONE/);
    await p.screenshot({ path: path.join(shots, 'owner-2-order-submission.png'), fullPage: true });
    await p.fill('[data-reject-form] input[name=note]', 'TEST: not in the account');
    await Promise.all([p.waitForURL(/transfer=rejected/), p.click('[data-reject-form] button[type=submit]')]);
    assert.equal((await orderRow(placed.Phone.ref)).payment_status, 'unpaid');

    // Confirm the desktop order's submission: the tick is required first.
    const desk = await orderRow(placed.Desktop.ref);
    await p.goto(`${SKYFLY}/businesses/2/orders/${desk.id}`);
    await p.click('[data-confirm-form] button[type=submit]');
    assert.ok(!p.url().includes('transfer=confirmed'), 'not confirmed without the tick');
    assert.equal((await orderRow(placed.Desktop.ref)).payment_status, 'unpaid');
    await p.check('[data-confirm-form] input[name=checked]');
    await Promise.all([p.waitForURL(/transfer=confirmed/), p.click('[data-confirm-form] button[type=submit]')]);
    assert.equal((await orderRow(placed.Desktop.ref)).payment_status, 'paid');
    await p.screenshot({ path: path.join(shots, 'owner-3-confirmed.png'), fullPage: true });
    await ctx.close();
  });

  await step('customer pages after review: confirmed order shows PAID; rejected one still AWAITING PAYMENT with a clear message', async () => {
    const ctx = await browser.newContext(devices['iPhone 13']);
    const p = await ctx.newPage();
    await p.goto(placed.Desktop.url);
    assert.equal(await p.locator('[data-status="paid"]').textContent(), 'PAID');
    assert.equal(await p.locator('#paid-form').count(), 0);
    await p.goto(placed.Phone.url);
    assert.equal(await p.locator('[data-status="awaiting"]').textContent(), 'AWAITING PAYMENT');
    assert.match(await p.textContent('#status'), /could not find your transfer/);
    await p.screenshot({ path: path.join(shots, 'phone-3-after-rejection.png'), fullPage: true });
    await ctx.close();
  });
} finally {
  await browser.close();
  server.kill();
  await pool.end();
}
console.log(failed ? `${failed} check(s) FAILED, ${passed} passed` : `All ${passed} checks passed`);
process.exit(failed ? 1 : 0);
