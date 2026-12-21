// End-to-end, Paystack TEST MODE (real Skyfly server, Chromium on an Android phone screen): the payment-first
// enrolment journey on the three Skill Forge training pages in ScaleForge Business Hub.
//   Enrol → name, email, phone → "Continue to payment" → Paystack checkout (the training's own amount) → pay →
//   Skyfly asks Paystack (server to server) → Paid, enrolled → thank-you page. Never a thank-you before that.
// Covered: paid (AI Content, ₦7,500); cancelled then Try again and paid (WhatsApp, ₦7,500); declined, then paid by
// bank transfer that Paystack confirms a little later while the "Confirming your payment" page re-checks by
// itself (Meta Ads, ₦15,000, never the live payment link in test mode); and the page while payments are closed.
// Paystack's API and checkout page are stand-ins (test mode, key sk_test_…); nothing reaches Paystack.
//   npm run test:e2e:pay-first
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { chromium, devices } from 'playwright-core';
import { createPool } from '../../src/db.js';
import { hashPassword } from '../../src/lib/passwords.js';
import { resetDatabase, testDatabaseUrl } from '../helpers.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const shots = path.join(root, 'test/e2e/screenshots/pay-first');
mkdirSync(shots, { recursive: true });
const DASH = 'http://localhost:3131';
const PS = 'http://localhost:3132';
const SECRET = 'sk_test_e2e_stand_in_only';
const META_LINK = 'https://paystack.shop/pay/nuohd66fo4';

// ---------- stand-in Paystack (test mode): API + hosted checkout with Pay / Bank transfer / Decline / Cancel
const tx = {}; const verified = [];
const naira = (k) => `₦${(k / 100).toLocaleString('en-NG')}`;
const mock = createServer(async (req, res) => {
  let raw = ''; for await (const c of req) raw += c;
  const url = new URL(req.url, PS);
  const json = (o, s = 200) => { res.writeHead(s, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
  if (url.pathname === '/transaction/initialize') {
    if (req.headers.authorization !== `Bearer ${SECRET}`) return json({ status: false, message: 'Invalid key' }, 401);
    const b = JSON.parse(raw);
    tx[b.reference] = { id: 9000 + Object.keys(tx).length, reference: b.reference, amount: b.amount, currency: b.currency, status: 'abandoned', domain: 'test',
      callback: b.callback_url, cancel: b.metadata?.cancel_action, email: b.email, order: b.metadata?.skyfly_order };
    return json({ status: true, data: { authorization_url: `${PS}/checkout/${b.reference}`, reference: b.reference } });
  }
  const v = /^\/transaction\/verify\/(.+)$/.exec(url.pathname);
  if (v) {
    const t = tx[decodeURIComponent(v[1])]; verified.push(decodeURIComponent(v[1]));
    if (t?.successAt && Date.now() >= t.successAt) t.status = 'success';
    return t ? json({ status: true, data: { ...t, gateway_response: t.status === 'failed' ? 'Declined (test card)' : t.status } }) : json({ status: false, message: 'not found' }, 400);
  }
  const c = /^\/checkout\/(.+)$/.exec(url.pathname);
  const t = c && tx[decodeURIComponent(c[1])];
  if (t && req.method === 'GET') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    return res.end(`<!doctype html><meta name="viewport" content="width=device-width"><title>Paystack checkout (TEST MODE stand-in)</title>
      <body style="font-family:system-ui,sans-serif;margin:0;background:#f3f5f9"><div style="background:#ff9f1c;color:#111;padding:8px 16px;font-size:13px;font-weight:600">TEST MODE · stand-in for Paystack's checkout · no real money</div>
      <main style="max-width:420px;margin:24px auto;background:#fff;border-radius:14px;padding:22px;box-shadow:0 4px 18px rgba(0,0,0,.08)">
      <p style="margin:0;color:#667">${t.email}</p><h1 id="amount" style="margin:6px 0 18px">Pay ${naira(t.amount)}</h1>
      <form method="post"><input type="hidden" name="do" value="pay"><button id="pay" style="width:100%;padding:14px;border:0;border-radius:10px;background:#0ba4db;color:#fff;font-weight:700;font-size:16px">Pay ${naira(t.amount)} (test card 4084 0840 8408 4081)</button></form>
      <form method="post" style="margin-top:10px"><input type="hidden" name="do" value="transfer"><button id="transfer" style="width:100%;padding:12px;border:1px solid #ccd;border-radius:10px;background:#fff">Pay with bank transfer (confirmed a few seconds later)</button></form>
      <form method="post" style="margin-top:10px"><input type="hidden" name="do" value="decline"><button id="decline" style="width:100%;padding:12px;border:1px solid #ccd;border-radius:10px;background:#fff">Use a declined test card</button></form>
      <p style="text-align:center;margin:16px 0 0"><a id="cancel" href="${t.cancel}">Cancel payment</a></p></main></body>`);
  }
  if (t && req.method === 'POST') {
    // Like Paystack: the result is recorded, then the customer is sent back to the callback URL (no webhook here:
    // Skyfly must verify the payment itself).
    const what = new URLSearchParams(raw).get('do');
    if (what === 'pay') t.status = 'success';
    if (what === 'decline') t.status = 'failed';
    if (what === 'transfer') { t.status = 'ongoing'; t.successAt = Date.now() + 7000; }
    res.writeHead(302, { location: `${t.callback}&reference=${t.reference}&trxref=${t.reference}` }); return res.end();
  }
  json({ status: false }, 404);
});
await new Promise((r) => mock.listen(3132, r));

// ---------- Skyfly on an empty database (Super Admin only), with a Paystack TEST key
const pool = createPool(testDatabaseUrl(), false);
await resetDatabase(pool);
await pool.query("INSERT INTO users (email, password_hash, name, is_platform_admin, email_verified_at) VALUES ('laroseskincare3@gmail.com', $1, 'Platform owner', true, now())", [await hashPassword('e2e-owner-password-long')]);
const server = spawn('node', ['src/server.js'], {
  cwd: root,
  env: {
    ...process.env, PORT: '3131', NODE_ENV: 'development', DATABASE_URL: testDatabaseUrl(), SESSION_SECRET: 'e2e-secret',
    ALLOW_SIGNUP: 'false', ALLOWED_ORIGINS: '', PUBLIC_BASE_URL: DASH, PAGES_BASE_URL: '',
    SCALEFORGE_PAYSTACK_SECRET_KEY: SECRET, PAYSTACK_API_BASE: PS,
  },
  stdio: ['ignore', 'ignore', 'inherit'],
});
const one = async (q, p = []) => (await pool.query(q, p)).rows[0];
let hubId = null;
for (let i = 0; i < 100 && !hubId; i += 1) {
  hubId = (await one("SELECT count(*)::int AS n, min(business_id) AS b FROM landing_pages WHERE status = 'active' AND slug IN ('ai-content-creation-monetisation','whatsapp-business-sales-mastery','meta-ads-mastery')").catch(() => null));
  hubId = hubId?.n === 3 ? hubId.b : null;
  if (!hubId) await new Promise((r) => setTimeout(r, 300));
}
// Paystack test mode: the training pages in test mode (a test key takes test orders only).
await pool.query('UPDATE landing_pages SET test_mode = true WHERE business_id = $1', [hubId]);
// This run sells the courses through Skyfly's Paystack checkout: the packaged Selar links are taken off.
await pool.query('UPDATE products SET external_checkout_url = NULL WHERE business_id = $1', [hubId]);

const browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
const step = async (name, fn) => { try { await fn(); } catch (err) { console.log(`  ✗ ${name}`); throw err; } console.log(`  ✓ ${name}`); };
const ctx = await browser.newContext({ ...devices['Pixel 7'] });
await ctx.route('https://fonts.googleapis.com/**', (route) => route.fulfill({ contentType: 'text/css', body: '' }));
await ctx.route('https://connect.facebook.net/**', (route) => route.fulfill({ contentType: 'application/javascript', body: '' }));
const liveLink = []; ctx.on('request', (r) => { if (r.url().startsWith(META_LINK)) liveLink.push(r.url()); });
const page = await ctx.newPage();
const errors = []; page.on('pageerror', (e) => errors.push(e.message));
const orderBy = (email) => one('SELECT o.*, (SELECT count(*)::int FROM enrolments e WHERE e.order_id = o.id) AS enrolled FROM orders o WHERE email = $1 ORDER BY id DESC LIMIT 1', [email]);
const THANKS = /Thank you|We have received your order|Payment successful/;

async function enrolTo(slug, course, price, email, shot) {
  await page.goto(`${DASH}/p/${slug}/`);
  await page.locator('header [data-skyfly-buy]').first().click();
  await page.locator('.sky-co form').waitFor();
  assert.match(await page.locator('.sky-co').innerText(), new RegExp(`${course.replace(/[&]/g, '.')}[\\s\\S]*${price}`));
  await page.fill('#sky-name', 'TEST ORDER Ada Learner');
  await page.fill('#sky-email', email);
  await page.fill('#sky-phone', '0803 555 0101');
  assert.equal(await page.locator('.sky-co button[type=submit]').innerText(), 'Continue to payment');
  if (shot) await page.locator('#checkout').screenshot({ path: path.join(shots, shot) });
  await Promise.all([page.waitForURL(`${PS}/checkout/**`), page.locator('.sky-co button[type=submit]').click()]);
  assert.match(await page.locator('#amount').innerText(), new RegExp(price));
}

try {
  await step('AI Content (₦7,500): Enrol → details → straight to the Paystack checkout; the order waits, unpaid, with no confirmation', async () => {
    await enrolTo('ai-content-creation-monetisation', 'AI Content Creation & Monetisation Academy', '₦7,500', 'ai@example.com', '1-ai-details.png');
    const o = await orderBy('ai@example.com');
    assert.deepEqual([Number(o.business_id), o.payment_status, Number(o.total_minor), o.is_test, o.enrolled], [Number(hubId), 'pending', 750000, true, 0]);
    assert.equal(tx[`${o.reference}-1`].amount, 750000);
    await page.screenshot({ path: path.join(shots, '2-ai-paystack-checkout.png') });
  });

  await step('AI Content: pays → back on Skyfly, which asks Paystack itself → Paid, enrolled → only now the thank-you page', async () => {
    const n = verified.length;
    await Promise.all([page.waitForURL(`${DASH}/o/**`), page.locator('#pay').click()]);
    await page.getByText('Your enrolment is confirmed.').waitFor();
    const o = await orderBy('ai@example.com');
    assert.ok(verified.length > n, 'Skyfly verified the payment with Paystack');
    assert.deepEqual([o.payment_status, o.enrolled], ['paid', 1]);
    assert.match(await page.locator('h1').innerText(), /Payment successful/);
    assert.match(await page.locator('.sub').first().innerText(), /Thank you, TEST\. You are enrolled in/);
    await page.screenshot({ path: path.join(shots, '3-ai-thank-you.png'), fullPage: true });
  });

  await step('WhatsApp (₦7,500): cancels on Paystack → "Payment not completed", no thank-you, not enrolled', async () => {
    await enrolTo('whatsapp-business-sales-mastery', 'WhatsApp Business & Sales Mastery', '₦7,500', 'wa@example.com');
    await Promise.all([page.waitForURL(`${DASH}/o/**`), page.locator('#cancel').click()]);
    await page.getByRole('heading', { name: 'Payment not completed' }).waitFor();
    assert.doesNotMatch(await page.locator('body').innerText(), THANKS);
    const o = await orderBy('wa@example.com');
    assert.deepEqual([o.payment_status, o.enrolled], ['failed', 0]);
    await page.screenshot({ path: path.join(shots, '4-whatsapp-not-completed.png'), fullPage: true });
  });

  await step('WhatsApp: Try again → a new Paystack checkout for the same order → pays → thank-you, enrolled once', async () => {
    await Promise.all([page.waitForURL(`${PS}/checkout/**`), page.locator('[data-try-again]').click()]);
    assert.match(await page.locator('#amount').innerText(), /₦7,500/);
    await Promise.all([page.waitForURL(`${DASH}/o/**`), page.locator('#pay').click()]);
    await page.getByText('Your enrolment is confirmed.').waitFor();
    const o = await orderBy('wa@example.com');
    assert.deepEqual([o.payment_status, o.enrolled], ['paid', 1]);
    assert.equal((await one("SELECT count(*)::int AS n FROM orders WHERE email = 'wa@example.com'")).n, 1, 'one order');
    assert.equal((await one('SELECT count(*)::int AS n FROM payment_transactions WHERE order_id = $1', [o.id])).n, 2, 'two attempts');
  });

  await step('Meta Ads (₦15,000): test mode never uses the live payment link; a declined card → "Payment not completed"', async () => {
    await enrolTo('meta-ads-mastery', 'Facebook & Instagram Ads Mastery', '₦15,000', 'meta@example.com', '5-meta-details.png');
    assert.equal(liveLink.length, 0, 'never the live ₦15,000 link');
    const o = await orderBy('meta@example.com');
    assert.equal(tx[`${o.reference}-1`].amount, 1500000);
    await Promise.all([page.waitForURL(`${DASH}/o/**`), page.locator('#decline').click()]);
    await page.getByRole('heading', { name: 'Payment not completed' }).waitFor();
    assert.deepEqual([(await orderBy('meta@example.com')).payment_status, (await orderBy('meta@example.com')).enrolled], ['failed', 0]);
  });

  await step('Meta Ads: bank transfer → "Confirming your payment…" re-checks by itself → Paystack confirms → thank-you', async () => {
    await Promise.all([page.waitForURL(`${PS}/checkout/**`), page.locator('[data-try-again]').click()]);
    await Promise.all([page.waitForURL(`${DASH}/o/**`), page.locator('#transfer').click()]);
    await page.getByRole('heading', { name: 'Confirming your payment…' }).waitFor();
    assert.doesNotMatch(await page.locator('body').innerText(), THANKS);
    assert.equal((await orderBy('meta@example.com')).enrolled, 0);
    await page.screenshot({ path: path.join(shots, '6-meta-confirming.png') });
    await page.getByText('Your enrolment is confirmed.').waitFor({ timeout: 30000 });
    const o = await orderBy('meta@example.com');
    assert.deepEqual([o.payment_status, o.enrolled, Number(o.total_minor)], ['paid', 1, 1500000]);
    await page.screenshot({ path: path.join(shots, '7-meta-thank-you.png'), fullPage: true });
  });

  await step('while online payment is closed, a course page offers no order form (no unpaid order, no confirmation)', async () => {
    const closed = await ctx.newPage();
    await closed.route('**/api/public/pages/*/catalog', async (route) => {
      const r = await route.fetch(); const body = await r.json(); body.paystack = null;
      route.fulfill({ response: r, body: JSON.stringify(body) });
    });
    await closed.goto(`${DASH}/p/ai-content-creation-monetisation/`);
    await closed.locator('header [data-skyfly-buy]').first().click();
    await closed.locator('[data-skyfly-pay-closed]').waitFor();
    assert.equal(await closed.locator('.sky-co form').count(), 0);
    await closed.locator('#checkout').screenshot({ path: path.join(shots, '8-payments-closed.png') });
    await closed.close();
  });

  await step('the Hub owner sees 3 paid orders (₦30,000 of test orders), each enrolled once; no extra orders', async () => {
    const { rows } = await pool.query("SELECT email, payment_status, total_minor FROM orders WHERE business_id = $1 ORDER BY id", [hubId]);
    assert.deepEqual(rows.map((r) => [r.email, r.payment_status, Number(r.total_minor) / 100]),
      [['ai@example.com', 'paid', 7500], ['wa@example.com', 'paid', 7500], ['meta@example.com', 'paid', 15000]]);
    assert.equal((await one('SELECT count(*)::int AS n FROM enrolments')).n, 3);
    const dash = await (await browser.newContext({ viewport: { width: 1280, height: 900 } })).newPage();
    await dash.goto(`${DASH}/login`);
    await dash.fill('input[name=email]', 'laroseskincare3@gmail.com');
    await dash.fill('input[name=password]', 'e2e-owner-password-long');
    await Promise.all([dash.waitForURL((u) => !u.pathname.startsWith('/login')), dash.locator('form button[type=submit]').click()]);
    await dash.goto(`${DASH}/businesses/${hubId}/orders?test=1`);
    await dash.screenshot({ path: path.join(shots, '9-dashboard-orders.png'), fullPage: true });
  });

  assert.deepEqual(errors, [], 'no script errors on the page');
  console.log(`Pay-first e2e (Paystack test mode): all steps passed. Screenshots in ${shots}`);
} finally {
  await browser.close();
  server.kill();
  mock.close();
  await pool.end();
}
