// End-to-end (real Skyfly server, Chromium on a phone screen): ScaleForge Business Hub sells the Meta Ads training.
// Skyfly starts on an empty database with the Super Admin account: it creates ScaleForge Business Hub and installs
// the packaged Meta Ads page into it (with the three trainings). A customer arrives from a Facebook ad (UTM),
// taps Enrol, fills in name, phone and email (no address), taps Continue to payment and is sent at once to the owner's own Paystack
// payment link (paystack.shop/pay/nuohd66fo4). A stand-in of that payment page and of Paystack's API (signs its
// webhook with the Hub's secret key like the real one) takes the payment: the customer types their email there
// again, as on the real page. The order is Pending until Paystack's confirmation is matched to it; then Paid,
// enrolled, Purchase sent server-side once (never in the browser), and it shows in the Hub's Training and Orders
// screens with the Paystack reference.
//   npm run test:e2e:training
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdirSync } from 'node:fs';
import { createHmac, randomBytes } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { chromium, devices } from 'playwright-core';
import { createPool } from '../../src/db.js';
import { hashPassword } from '../../src/lib/passwords.js';
import { encrypt } from '../../src/lib/secrets.js';
import { resetDatabase, testDatabaseUrl } from '../helpers.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const shots = path.join(root, 'test/e2e/screenshots/training');
mkdirSync(shots, { recursive: true });
const DASH = 'http://localhost:3121';
const PS = 'http://localhost:3122';
const SECRET = 'sk_live_e2e_stand_in_only'; // the stand-in plays live mode (real customers); nothing reaches Paystack
const KEY = randomBytes(32);

// ---------- stand-in Paystack + Meta Conversions API
const tx = {}; const metaEvents = [];
const mock = createServer(async (req, res) => {
  let raw = ''; for await (const c of req) raw += c;
  const url = new URL(req.url, PS);
  const json = (o, s = 200) => { res.writeHead(s, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
  if (url.pathname.startsWith('/meta/')) { metaEvents.push(...(JSON.parse(raw || '{}').data ?? [])); return json({ events_received: 1 }); }
  if (url.pathname === '/transaction/initialize') {
    if (req.headers.authorization !== `Bearer ${SECRET}`) return json({ status: false, message: 'Invalid key' }, 401);
    const b = JSON.parse(raw);
    tx[b.reference] = { id: 7000 + Object.keys(tx).length, reference: b.reference, amount: b.amount, currency: b.currency, status: 'ongoing', domain: 'live', callback: b.callback_url, email: b.email };
    return json({ status: true, data: { authorization_url: `${PS}/checkout/${b.reference}`, reference: b.reference } });
  }
  if (url.pathname === '/transaction' && req.method === 'GET') return json({ status: true, data: Object.values(tx).filter((t) => t.status === 'success') });
  const v = /^\/transaction\/verify\/(.+)$/.exec(url.pathname);
  if (v) { const t = tx[decodeURIComponent(v[1])]; return t ? json({ status: true, data: t }) : json({ status: false, message: 'not found' }, 400); }
  const c = /^\/checkout\/(.+)$/.exec(url.pathname);
  if (c && req.method === 'GET') {
    const t = tx[decodeURIComponent(c[1])];
    res.writeHead(200, { 'content-type': 'text/html' });
    return res.end(`<!doctype html><meta name="viewport" content="width=device-width"><title>Paystack (stand-in)</title><body style="font-family:sans-serif;padding:24px">
      <h1>Paystack checkout (test stand-in)</h1><p id="amount">NGN ${(t.amount / 100).toLocaleString('en-NG')}</p><p>${t.email}</p>
      <form method="post"><button id="pay" style="padding:14px 20px">Pay NGN ${(t.amount / 100).toLocaleString('en-NG')}</button></form></body>`);
  }
  if (c && req.method === 'POST') {
    // Like Paystack: the payment succeeds, the signed webhook goes to the business's URL, the customer returns.
    const t = tx[decodeURIComponent(c[1])]; t.status = 'success';
    const body = JSON.stringify({ event: 'charge.success', data: { id: t.id, reference: t.reference, amount: t.amount, currency: t.currency, status: 'success', domain: 'live', customer: { email: t.email } } });
    const hook = await fetch(`${DASH}/webhooks/paystack/orders`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-paystack-signature': createHmac('sha512', SECRET).update(body).digest('hex') }, body });
    t.webhook = await hook.json();
    res.writeHead(302, { location: t.callback }); return res.end();
  }
  json({ status: false }, 404);
});
await new Promise((r) => mock.listen(3122, r));

// ---------- Skyfly on an empty database, with only the Super Admin account
const pool = createPool(testDatabaseUrl(), false);
await resetDatabase(pool);
await pool.query("INSERT INTO users (email, password_hash, name, is_platform_admin, email_verified_at) VALUES ('laroseskincare3@gmail.com', $1, 'Platform owner', true, now())", [await hashPassword('e2e-owner-password-long')]);
const server = spawn('node', ['src/server.js'], {
  cwd: root,
  env: {
    ...process.env, PORT: '3121', NODE_ENV: 'development', DATABASE_URL: testDatabaseUrl(), SESSION_SECRET: 'e2e-secret',
    ALLOW_SIGNUP: 'false', ALLOWED_ORIGINS: '', PUBLIC_BASE_URL: DASH, PAGES_BASE_URL: '', SKYFLY_ENCRYPTION_KEY: KEY.toString('base64'),
    SCALEFORGE_PAYSTACK_SECRET_KEY: SECRET, SCALEFORGE_PAYSTACK_LIVE_APPROVED: 'yes', PAYSTACK_API_BASE: PS, META_GRAPH_BASE: `${PS}/meta/v26.0`,
  },
  stdio: ['ignore', 'inherit', 'inherit'],
});
const one = async (q, p = []) => (await pool.query(q, p)).rows[0];
let hubId = null;
for (let i = 0; i < 100 && !hubId; i += 1) {
  hubId = (await one("SELECT lp.business_id FROM landing_pages lp WHERE lp.slug = 'meta-ads-mastery' AND lp.status = 'active'").catch(() => null))?.business_id ?? null;
  if (!hubId) await new Promise((r) => setTimeout(r, 300));
}

const browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
const step = async (name, fn) => { try { await fn(); } catch (err) { console.log(`  ✗ ${name}`); throw err; } console.log(`  ✓ ${name}`); };
try {
  let reference; let paystackRef;
  await step('start-up created ScaleForge Business Hub and installed the Meta Ads page and three trainings into it', async () => {
    assert.ok(hubId, 'page installed');
    const hub = await one('SELECT name, slug, currency FROM businesses WHERE id = $1', [hubId]);
    assert.deepEqual([hub.name, hub.slug, hub.currency], ['ScaleForge Business Hub', 'scaleforge-business-hub', 'NGN']);
    const { rows } = await pool.query('SELECT name, price_minor FROM products WHERE business_id = $1 ORDER BY sort_order', [hubId]);
    assert.deepEqual(rows.map((r) => [r.name, Number(r.price_minor) / 100]), [['AI Content Creation & Monetisation Academy', 7500], ['WhatsApp Business & Sales Mastery', 7500], ['Facebook & Instagram Ads Mastery', 15000]]);
    // The Hub's Meta pixel, with server-side Purchase (token stored encrypted, as the Pixels screen saves it).
    await pool.query(`INSERT INTO tracking_pixels (business_id, platform, name, pixel_id, enabled, all_pages, events, server_purchase, access_token_enc)
      VALUES ($1, 'meta', 'Hub pixel', '998877665544', true, true, $2, true, $3)`, [hubId, ['PageView', 'ViewContent', 'InitiateCheckout', 'AddToCart', 'Lead', 'Purchase'], encrypt(KEY, 'TOKEN-hub-e2e-xxxxxxxxxxxxxxxx')]);
  });

  const ctx = await browser.newContext({ ...devices['Pixel 7'] });
  // The page's Meta script: a stand-in records what the page sends to Meta in the browser.
  await ctx.route('https://connect.facebook.net/**', (route) => route.fulfill({ contentType: 'application/javascript', body:
    'window.__fb=[];var q=(window.fbq&&window.fbq.queue)||[];window.fbq.callMethod=function(){window.__fb.push([].slice.call(arguments))};q.forEach(function(a){window.fbq.callMethod.apply(null,a)});' }));
  // The owner's Paystack payment link (stand-in, same fields as the real page: first name, last name, email, ₦15,000).
  const LINK = 'https://paystack.shop/pay/nuohd66fo4';
  await ctx.route(`${LINK}**`, async (route) => {
    const r = route.request();
    if (r.method() === 'GET') {
      return route.fulfill({ contentType: 'text/html', body: `<!doctype html><meta name="viewport" content="width=device-width"><title>Pay for INSTAGRAM AND FACEBOOK ADS MASTERING class - Paystack</title>
        <body style="font-family:sans-serif;padding:24px"><h1>INSTAGRAM AND FACEBOOK ADS MASTERING class</h1><p>BY LAROSE SKINCARE (payment page stand-in)</p>
        <form method="post"><label>First name <input name="first" value=""></label><br><label>Last name <input name="last"></label><br>
        <label>Email address <input name="email" id="ps-email"></label><p id="amount">NGN 15,000</p><button id="pay" style="padding:14px 20px">Pay now</button></form></body>` });
    }
    // Paid: Paystack records the payment page's address with it, signs the webhook, then redirects to the page's redirect URL.
    const f = new URLSearchParams(r.postData() || '');
    const id = 7100 + Object.keys(tx).length;
    const t = { id, reference: `T${id}e2e`, amount: 1500000, currency: 'NGN', status: 'success', domain: 'live', paid_at: new Date().toISOString(),
      metadata: { referrer: LINK }, customer: { email: f.get('email'), first_name: f.get('first'), last_name: f.get('last'), phone: null } };
    tx[t.reference] = t;
    const body = JSON.stringify({ event: 'charge.success', data: t });
    t.webhook = await (await fetch(`${DASH}/webhooks/paystack/orders`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-paystack-signature': createHmac('sha512', SECRET).update(body).digest('hex') }, body })).json();
    return route.fulfill({ status: 302, headers: { location: `${DASH}/pay/paystack/link-return?reference=${t.reference}` } });
  });
  await ctx.route('https://fonts.googleapis.com/**', (route) => route.fulfill({ contentType: 'text/css', body: '' }));
  const page = await ctx.newPage();
  const errors = []; page.on('pageerror', (e) => errors.push(e.message));

  await step('all three training pages open (HTTP 200) on an Android phone and a desktop; Enrol opens the checkout for that training', async () => {
    const pages = [
      ['ai-content-creation-monetisation', 'Create content faster with AI, and learn how to earn from it.', 'AI Content Creation & Monetisation Academy', '₦7,500'],
      ['whatsapp-business-sales-mastery', 'Turn WhatsApp chats into orders, not just conversations.', 'WhatsApp Business & Sales Mastery', '₦7,500'],
      ['meta-ads-mastery', 'Stop boosting posts and hoping for customers.', 'Facebook & Instagram Ads Mastery', '₦15,000'],
    ];
    const desktop = await browser.newContext({ viewport: { width: 1366, height: 900 } });
    for (const c of [ctx, desktop]) {
      await c.route('https://fonts.googleapis.com/**', (route) => route.fulfill({ contentType: 'text/css', body: '' }));
      const kind = c === ctx ? 'android' : 'desktop';
      for (const [slug, headline, course, price] of pages) {
        const tab = await c.newPage();
        const pageErrors = []; tab.on('pageerror', (err) => pageErrors.push(err.message));
        const res = await tab.goto(`${DASH}/p/${slug}/`);
        assert.equal(res.status(), 200, `${slug} ${kind}`);
        await tab.getByRole('heading', { name: headline }).waitFor();
        assert.ok(await tab.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), `${slug} ${kind}: no sideways scroll`);
        await tab.screenshot({ path: path.join(shots, `0-${kind}-${slug}.png`) });
        await tab.locator('header').getByRole('link', { name: 'Enrol now' }).click();
        await tab.locator('.sky-co form').waitFor();
        const form = await tab.locator('.sky-co').innerText();
        assert.ok(form.includes(course) && form.includes(price), `${slug} ${kind}: checkout shows ${course} ${price}: ${form}`);
        assert.equal(await tab.locator('.sky-co textarea[name=address]').count(), 0);
        await tab.locator('#checkout').screenshot({ path: path.join(shots, `0-${kind}-${slug}-checkout.png`) });
        assert.deepEqual(pageErrors, [], `${slug} ${kind}: no script errors`);
        await tab.close();
      }
    }
    await desktop.close();
  });

  await step('phone: the page opens from an ad with its original design; nothing is wider than the screen', async () => {
    await page.goto(`${DASH}/p/meta-ads-mastery/?utm_source=facebook&utm_campaign=december-enrolment`);
    await page.getByRole('heading', { name: 'Stop boosting posts and hoping for customers.' }).waitFor();
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), 'no sideways scroll');
    await page.screenshot({ path: path.join(shots, '1-phone-hero.png') });
  });

  await step('Enrol now opens Skyfly\'s checkout for the training: name, phone, email, no address', async () => {
    await page.locator('header').getByRole('link', { name: 'Enrol now' }).click();
    await page.locator('.sky-co form').waitFor();
    assert.equal(await page.locator('.sky-co textarea[name=address]').count(), 0, 'no address field');
    assert.match(await page.locator('.sky-co').innerText(), /Facebook & Instagram Ads Mastery[\s\S]*₦15,000/);
    await page.fill('#sky-name', 'Chioma Okafor');
    await page.fill('#sky-phone', '0803 123 4567');
    await page.locator('.sky-co button[type=submit]').click();
    assert.match(await page.locator('.sky-co [data-err]').innerText(), /email/i, 'email required for the receipt and access');
    await page.fill('#sky-email', 'chioma@example.com');
    // Payment first: the button goes straight to Paystack (no review step, no order confirmation on the page).
    assert.equal(await page.locator('.sky-co button[type=submit]').innerText(), 'Continue to payment');
    assert.match(await page.locator('[data-skyfly-pay-note]').innerText(), /Paystack[\s\S]*same email/);
    await page.locator('#checkout').screenshot({ path: path.join(shots, '2-phone-checkout.png') });
  });

  await step('Continue to payment: the order is saved in the Hub (Payment pending) and the customer is sent to Paystack at once', async () => {
    await Promise.all([page.waitForURL('https://paystack.shop/pay/nuohd66fo4'), page.locator('.sky-co button[type=submit]').click()]);
    const o = await one("SELECT * FROM orders WHERE customer_name = 'Chioma Okafor'");
    reference = o.reference;
    assert.deepEqual([Number(o.business_id), o.payment_method, o.payment_status, Number(o.total_minor), o.currency, o.utm_campaign], [Number(hubId), 'paystack', 'pending', 1500000, 'NGN', 'december-enrolment']);
    assert.equal((await one('SELECT count(*)::int AS n FROM enrolments WHERE order_id = $1', [o.id])).n, 0);
    assert.equal(metaEvents.filter((e) => e.event_name === 'Purchase').length, 0);
    assert.match(await page.locator('#amount').innerText(), /15,000/);
    assert.equal((await one("SELECT provider_ref FROM payment_transactions WHERE order_id = $1", [o.id])).provider_ref, `link:${o.reference}-1`);
    await page.screenshot({ path: path.join(shots, '4-paystack-stand-in.png') });
  });

  await step('pay on Paystack: signed confirmation → Paid, enrolled; the customer sees it', async () => {
    await page.fill('input[name=first]', 'Chioma');
    await page.fill('input[name=last]', 'Okafor');
    await page.fill('#ps-email', 'chioma@example.com');
    await Promise.all([page.waitForURL(`${DASH}/o/**`), page.locator('#pay').click()]);
    paystackRef = Object.keys(tx).find((k) => tx[k].metadata?.referrer);
    assert.equal(tx[paystackRef].webhook.outcome, 'paid');
    await page.getByText('Your enrolment is confirmed.').waitFor();
    await page.screenshot({ path: path.join(shots, '5-phone-confirmation.png'), fullPage: true });
    const o = await one('SELECT id, payment_status FROM orders WHERE reference = $1', [reference]);
    assert.equal(o.payment_status, 'paid');
    assert.equal((await one("SELECT count(*)::int AS n FROM enrolments WHERE order_id = $1 AND status = 'active'", [o.id])).n, 1);
  });

  await step('tracking: ViewContent and InitiateCheckout in the browser, never Purchase there; Purchase once from the server, ₦15,000, after payment', async () => {
    for (let i = 0; i < 30 && !metaEvents.some((e) => e.event_name === 'Purchase'); i += 1) await new Promise((r) => setTimeout(r, 200));
    const purchases = metaEvents.filter((e) => e.event_name === 'Purchase');
    assert.equal(purchases.length, 1);
    assert.deepEqual([purchases[0].custom_data.value, purchases[0].custom_data.currency], [15000, 'NGN']);
    // Browser events were recorded on the landing page (before the redirect): look them up in the server's log of browser
    // events is not available, so reopen the page and check the same calls happen there.
    const p2 = await ctx.newPage();
    await p2.goto(`${DASH}/p/meta-ads-mastery/`);
    await p2.locator('header').getByRole('link', { name: 'Enrol now' }).click();
    await p2.waitForFunction(() => (window.__fb || []).some((c) => c[0] === 'trackSingle' && c[2] === 'InitiateCheckout'), null, { timeout: 15000 });
    const names = await p2.evaluate(() => window.__fb.filter((c) => c[0] === 'trackSingle').map((c) => c[2]));
    for (const e of ['PageView', 'ViewContent', 'InitiateCheckout']) assert.ok(names.includes(e), `${e} in ${names}`);
    assert.ok(!names.includes('Purchase'), 'no browser Purchase');
    await p2.close();
  });

  await step('the Hub owner sees the sale under Training and Orders, with the transaction reference', async () => {
    const dash = await (await browser.newContext({ viewport: { width: 1280, height: 900 } })).newPage();
    await dash.goto(`${DASH}/login`);
    await dash.fill('input[name=email]', 'laroseskincare3@gmail.com');
    await dash.fill('input[name=password]', 'e2e-owner-password-long');
    await Promise.all([dash.waitForURL((u) => !u.pathname.startsWith('/login')), dash.locator('form button[type=submit]').click()]);
    await dash.goto(`${DASH}/businesses/${hubId}/training`);
    assert.equal(await dash.locator('[data-paid-orders]').innerText(), '1');
    assert.match(await dash.locator('[data-revenue]').innerText(), /15,000/);
    assert.match(await dash.locator('[data-enrolments]').innerText(), /Chioma Okafor[\s\S]*Facebook & Instagram Ads Mastery[\s\S]*Enrolled/);
    await dash.screenshot({ path: path.join(shots, '6-dashboard-training.png'), fullPage: true });
    await dash.goto(`${DASH}/businesses/${hubId}/orders?product=meta-ads-mastery`);
    await dash.getByText('Chioma Okafor').first().waitFor();
    const o = await one('SELECT id FROM orders WHERE reference = $1', [reference]);
    await dash.goto(`${DASH}/businesses/${hubId}/orders/${o.id}`);
    const text = await dash.locator('main').innerText();
    for (const t of ['Chioma Okafor', 'chioma@example.com', reference, paystackRef, 'Paystack', 'Enrolled']) assert.ok(text.includes(t), t);
    await dash.screenshot({ path: path.join(shots, '7-dashboard-order.png'), fullPage: true });
  });

  assert.deepEqual(errors, [], 'no script errors on the page');
  console.log(`Training e2e: all steps passed. Screenshots in ${shots}`);
} finally {
  await browser.close();
  server.kill();
  mock.close();
  await pool.end();
}
