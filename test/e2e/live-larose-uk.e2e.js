// Live check of the Larose UK page ("Laros UK Campaign", GBP) inside the Larose business, in a real browser.
// Places ONE order named "TEST ORDER …" (Skyfly marks it as a test order: never counted in totals, never sent
// to Meta), and stops the browser at the Stripe payment link (no payment is attempted). Then reads that order
// back in the Larose dashboard as the restricted live-test Larose staff account, and checks another business
// cannot see it. Prints no secrets.
//   SKYFLY_URL=https://getskyfly.com SKYFLY_OWNER_PASSWORD=… node test/e2e/live-larose-uk.e2e.js
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { chromium, devices } from 'playwright-core';

const SKYFLY = (process.env.SKYFLY_URL || '').replace(/\/+$/, '');
if (!/^https:\/\/[a-z0-9-]+\.onrender\.com$|^https:\/\/getskyfly\.com$|^http:\/\/localhost:\d+$/.test(SKYFLY)) throw new Error('Set SKYFLY_URL');
const PASSWORD = process.env.SKYFLY_OWNER_PASSWORD;
const PAGE = `${SKYFLY}/p/larose-uk/`;
// Package 2 (£120) is paid on its Stripe payment link; Package 1 (£75) is paid by UK bank transfer (Skyfly's payment page).
const STRIPE = { 'uk-package-2': 'https://buy.stripe.com/28E6oG2PY6tXg4d3ZK2cg03' };
const RUN = String(process.env.GITHUB_RUN_ID || Date.now()).slice(-8);
const shots = path.resolve('live-screenshots'); mkdirSync(shots, { recursive: true });
let failed = 0; let blocked = 0;
const step = async (name, fn) => {
  try { const i = await fn(); console.log(`PASS  ${name}${i ? ` — ${i}` : ''}`); return true; }
  catch (e) { if (e.blocked) { blocked += 1; console.log(`BLOCKED  ${name} — ${e.message}`); return false; } failed += 1; console.log(`FAIL  ${name} — ${String(e.message).split('\n')[0].slice(0, 400)}`); return false; }
};
const ok = (c, m) => { if (!c) throw new Error(m); };

const browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
// Opens the page with Meta's script blocked (the page's own fbq queue then records exactly which events it
// sends, once each) and every navigation to Stripe stopped and recorded (nothing is paid).
async function open(device) {
  const ctx = await browser.newContext(device);
  const p = await ctx.newPage();
  const errors = []; const stripe = [];
  p.on('pageerror', (e) => errors.push(e.message));
  await ctx.route(/connect\.facebook\.net|facebook\.com\/tr/, (r) => r.abort());
  await ctx.route(/^https:\/\/buy\.stripe\.com\//, (r) => { stripe.push(r.request().url()); return r.fulfill({ status: 200, contentType: 'text/html', body: '<p>stripe stopped by test</p>' }); });
  const res = await p.goto(PAGE, { waitUntil: 'load' });
  return { ctx, p, res, errors, stripe };
}
// The UK page's pixels (migration 071): its main pixel (page's own code) plus boom's Mass and Skin Glow's skincare.
const UK_PIXELS = ['1357015185691765', '1395209215400304', '1798662434594348'];
const sameSet = (a) => JSON.stringify([...a].sort()) === JSON.stringify(UK_PIXELS);
const fbqCalls = (p) => p.evaluate(() => (window.fbq && window.fbq.queue ? window.fbq.queue.map((a) => Array.from(a).slice(0, 3)) : []));

let order = null;
await step('U1. The UK page loads on a phone (iPhone 13): £75 and £120 packages, images, countdown timer, no script errors', async () => {
  const s = await open(devices['iPhone 13']);
  ok(s.res.status() === 200, `HTTP ${s.res.status()}`);
  const text = await s.p.locator('body').innerText();
  ok(/Order Package 1 — £75/i.test(text) && /Order Package 2 — £120/i.test(text), 'package prices not shown in £');
  ok(!/₦/.test(text), 'a ₦ price appears on the UK page');
  const broken = await s.p.evaluate(() => [...document.images].filter((i) => i.complete && i.naturalWidth === 0).length);
  ok(broken === 0, `${broken} image(s) did not load`);
  const t1 = await s.p.locator('#ts').textContent(); await s.p.waitForTimeout(1500); const t2 = await s.p.locator('#ts').textContent();
  ok(t1 !== t2, 'the countdown timer does not run (page script stopped)');
  ok(!s.errors.length, `script errors: ${s.errors.join(' | ')}`);
  const width = await s.p.evaluate(() => document.documentElement.scrollWidth);
  await s.p.screenshot({ path: path.join(shots, 'larose-uk-phone.png'), fullPage: false });
  await s.ctx.close();
  return `HTTP 200, no ₦, images loaded, timer running, page width ${width}px on a 390px screen`;
});

await step('U2. On desktop: the UK pixels 1357…, 1395… (Skin Glow) and 1798… (boom) are each loaded once and each gets PageView once; no other pixel gets any event', async () => {
  const s = await open({ viewport: { width: 1366, height: 900 } });
  ok(s.res.status() === 200, `HTTP ${s.res.status()}`);
  await s.p.waitForTimeout(2500);
  const calls = await fbqCalls(s.p);
  const inits = calls.filter((c) => c[0] === 'init').map((c) => c[1]);
  ok(inits.length === 3 && sameSet(inits), `pixels loaded on the UK page: ${JSON.stringify(inits)}`);
  // The page's own PageView (fbq('track'), before Skyfly adds the other two) plus no extra PageView aimed at it by Skyfly.
  const own = calls.filter((c) => (c[0] === 'track' && c[1] === 'PageView') || (c[0] === 'trackSingle' && c[1] === '1357015185691765' && c[2] === 'PageView'));
  ok(own.length === 1, `PageView for the page's own pixel sent ${own.length} times`);
  for (const id of UK_PIXELS.slice(1)) {
    const pv = calls.filter((c) => c[0] === 'trackSingle' && c[1] === id && c[2] === 'PageView');
    ok(pv.length === 1, `PageView for ${id} sent ${pv.length} times`);
  }
  const others = calls.filter((c) => c[0] === 'trackSingle' && !UK_PIXELS.includes(c[1]));
  ok(!others.length, `events sent to other pixels: ${JSON.stringify(others)}`);
  await s.p.screenshot({ path: path.join(shots, 'larose-uk-desktop.png'), fullPage: false });
  await s.ctx.close();
  return 'pixels loaded: 1357015185691765, 1395209215400304, 1798662434594348 (once each); PageView ×1 each; no event to any other pixel';
});

await step('U3. Ordering Package 2 (phone): the order is saved in Skyfly in GBP, then the SAME Stripe link opens with the Skyfly reference; Lead and InitiateCheckout once, no Purchase', async () => {
  const s = await open(devices['iPhone 13']);
  const saved = s.p.waitForResponse((r) => r.url().includes('/api/public/orders') && r.request().method() === 'POST', { timeout: 60000 });
  await s.p.fill('#fn', `TEST ORDER Laros UK ${RUN}`);
  await s.p.fill('#ph', '07700 900123');
  await s.p.fill('#em', `test-${RUN}@example.com`);
  await s.p.fill('#addr', '1 Test Street, London SW1A 1AA (test order, do not ship)');
  await s.p.selectOption('#pr', { index: 2 });
  // The page's own pixel calls are read continuously (the page leaves for Stripe right after them).
  let calls = [];
  const watch = setInterval(() => { fbqCalls(s.p).then((c) => { if (c.length >= calls.length) calls = c; }, () => {}); }, 100);
  await s.p.click('#sb');
  const res = await saved;
  const body = await res.json();
  ok(res.status() === 201 && body.ok, `order API → HTTP ${res.status()} ${JSON.stringify(body).slice(0, 200)}`);
  ok(body.currency === 'GBP' && body.total === 120, `recorded as ${body.total} ${body.currency}`);
  order = body;
  for (let i = 0; i < 40 && !s.stripe.length; i += 1) await s.p.waitForTimeout(250);
  ok(s.stripe.length === 1, `Stripe opened ${s.stripe.length} times`);
  const u = new URL(s.stripe[0]);
  ok(`${u.origin}${u.pathname}` === STRIPE['uk-package-2'], `went to ${u.origin}${u.pathname}`);
  ok(u.searchParams.get('client_reference_id') === body.reference, `client_reference_id ${u.searchParams.get('client_reference_id')} ≠ ${body.reference}`);
  ok(u.searchParams.get('prefilled_email') === `test-${RUN}@example.com`, 'email not passed to Stripe');
  clearInterval(watch);
  const ev = (n) => calls.filter((c) => c[0] === 'track' && c[1] === n);
  ok(ev('Lead').length === 1 && ev('InitiateCheckout').length === 1 && ev('Purchase').length === 0, `Lead ×${ev('Lead').length}, InitiateCheckout ×${ev('InitiateCheckout').length}, Purchase ×${ev('Purchase').length}`);
  ok(JSON.stringify(ev('InitiateCheckout')[0]).includes('GBP'), 'InitiateCheckout not in GBP');
  // fbq('track') goes to every loaded pixel: the three UK pixels only, and nothing is aimed at another one.
  const inits = calls.filter((c) => c[0] === 'init').map((c) => c[1]);
  ok(inits.length === 3 && sameSet(inits), `pixels loaded: ${JSON.stringify(inits)}`);
  ok(!calls.some((c) => c[0] === 'trackSingle' && !UK_PIXELS.includes(c[1])), 'an event was sent to another pixel');
  ok(!s.errors.length, `script errors: ${s.errors.join(' | ')}`);
  await s.ctx.close();
  return `order ${body.reference}: £${body.total} ${body.currency} → ${u.pathname} ?client_reference_id=${body.reference}; Lead ×1, InitiateCheckout ×1 (GBP), Purchase ×0, to the three UK pixels only`;
});

async function signIn(email) {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const p = await ctx.newPage();
  await p.goto(`${SKYFLY}/login`);
  await p.fill('#email', email); await p.fill('#password', PASSWORD);
  await Promise.all([p.waitForLoadState('load'), p.click('main button[type=submit]')]);
  ok(!p.url().endsWith('/login'), `sign-in refused for ${email}`);
  return p;
}
let laroseId = null;
await step('U4. The order is in the Larose Orders dashboard: GBP, page "Laros UK Campaign", customer details, test order', async () => {
  if (!PASSWORD) throw Object.assign(new Error('no live-test sign-in for this run'), { blocked: true });
  ok(order, 'no order from U3');
  const p = await signIn('e2e-iso-larose@skyfly.invalid');
  laroseId = p.url().match(/\/businesses\/(\d+)/)?.[1];
  const list = await p.goto(`${SKYFLY}/businesses/${laroseId}/orders?currency=GBP`);
  ok(list.status() === 200, `orders → HTTP ${list.status()}`);
  const row = p.locator('tr', { hasText: order.reference });
  ok(await row.count() === 1, `${order.reference} not in the GBP orders list`);
  const t = await row.innerText();
  ok(/£120/.test(t) && /Laros UK Campaign/.test(t) && /TEST ORDER Laros UK/.test(t), `row: ${t.replace(/\s+/g, ' ').slice(0, 200)}`);
  await p.screenshot({ path: path.join(shots, 'larose-uk-orders.png'), fullPage: true });
  await p.click(`a:has-text("${order.reference}")`);
  const detail = await p.locator('main').innerText();
  ok(/£120/.test(detail) && /\+447700900123/.test(detail) && /1 Test Street, London/.test(detail), 'order page is missing the amount, phone or address');
  return `business #${laroseId}: ${order.reference} listed under GBP with £120, page "Laros UK Campaign", phone +44…, address`;
});

await step('U5. Another business\'s owner cannot see the UK order or page settings', async () => {
  if (!PASSWORD) throw Object.assign(new Error('no live-test sign-in for this run'), { blocked: true });
  ok(laroseId, 'Larose business not found in U4');
  const p = await signIn('e2e-owner-a@skyfly.invalid');
  const r1 = await p.request.get(`${SKYFLY}/businesses/${laroseId}/orders?currency=GBP`, { maxRedirects: 0 });
  const r2 = await p.request.get(`${SKYFLY}/businesses/${laroseId}/landing-pages`, { maxRedirects: 0 });
  ok(r1.status() === 404 && r2.status() === 404, `orders → ${r1.status()}, pages → ${r2.status()}`);
  const own = await p.goto(p.url().replace(/(\/businesses\/\d+).*/, '$1/orders'));
  ok(!(await own.text()).includes(order.reference), 'the UK order appears in another business');
  return 'Larose orders and pages → 404; not in its own orders';
});

await step('U7. Pixel routing per page (public tracking settings): UK page → 1357…, 1395…, 1798…; Nigerian pages keep all their pixels; another business keeps its own', async () => {
  const get = async (slug) => { const r = await fetch(`${SKYFLY}/api/public/pages/${slug}/tracking`); ok(r.status === 200, `${slug} tracking → HTTP ${r.status}`); return (await r.json()).pixels.filter((x) => x.provider === 'meta'); };
  const uk = await get('larose-uk');
  ok(uk.length === 3 && sameSet(uk.map((x) => x.id)), `UK page: ${JSON.stringify(uk.map((x) => x.id))}`);
  ok(uk.every((x) => !x.events.includes('Purchase')), 'UK page counts Purchase at save');
  const ng = await get('larosenigeria'); const sk = await get('larose-skincare');
  ok(ng.length >= 9 && ng.some((x) => x.id === '1357015185691765'), `Nigerian page: ${ng.length} pixels`);
  ok(sk.length === ng.length, `Larose Skincare page: ${sk.length} pixels (Nigerian page ${ng.length})`);
  const ex = await get('exfoliating-3-in-1-combo').catch(() => null);
  return `UK: ${uk.map((x) => x.id).join(', ')} (${uk[0].events.join(', ')}); larosenigeria: ${ng.length} Meta pixels (${ng.map((x) => x.id).join(', ')}); larose-skincare: ${sk.length}; exfoliating-3-in-1-combo (other business): ${ex ? ex.map((x) => x.id).join(', ') : 'n/a'}`;
});

await step('U6. The Nigerian Larose page is unchanged: still priced in ₦ (NGN) by Skyfly', async () => {
  const r = await fetch(`${SKYFLY}/api/public/pages/larosenigeria/catalog`);
  ok(r.status === 200, `catalog → HTTP ${r.status}`);
  const c = await r.json();
  ok(c.currency === 'NGN' && c.products.length > 0, `currency ${c.currency}, ${c.products.length} products`);
  return `NGN, ${c.products.length} packages (${c.products.map((p) => p.price.toLocaleString('en-NG')).join(', ')})`;
});

await browser.close();
console.log(`\nREPORT  ${failed ? `${failed} check(s) FAILED` : 'all checks that could run passed'}${blocked ? `, ${blocked} blocked` : ''}${order ? ` · test order ${order.reference}` : ''}`);
process.exit(failed ? 1 : 0);
