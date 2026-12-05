// Live check of the WordPress / WooCommerce and Telegram connectors on the deployed Skyfly (production-safe).
// Uses only the restricted live-test accounts and the labelled demo TEST business. It proves, on the real server:
//   - the new pages and the Integrations cards are deployed, and Cloudy lists both connectors (not as "planned");
//   - WordPress: a private network address is refused before any request; a public https site that is not
//     WordPress is refused after Skyfly reached it (no credentials are sent: the first request is anonymous);
//   - Telegram: a well-formed but invented bot token is refused BY TELEGRAM (proves the server reaches
//     api.telegram.org) and nothing is saved; the public webhook refuses unknown addresses;
//   - Larose staff (orders only) cannot open either page; owner B cannot open the demo business's pages.
// Nothing is connected or saved, no message is sent to anyone, no store or order is touched, no AI is used.
//   SKYFLY_URL=… SKYFLY_OWNER_PASSWORD=… node test/e2e/live-connectors.e2e.js
import { chromium } from 'playwright-core';
import { randomBytes } from 'node:crypto';

const SKYFLY = (process.env.SKYFLY_URL || '').replace(/\/+$/, '');
if (!/^https:\/\/[a-z0-9-]+\.onrender\.com$|^https:\/\/getskyfly\.com$|^http:\/\/localhost:\d+$/.test(SKYFLY)) throw new Error('Set SKYFLY_URL');
if (!process.env.SKYFLY_OWNER_PASSWORD) throw new Error('No live-test sign-in: run this through the "Live Buyer Research" workflow (check: connectors)');
let failed = 0;
const step = async (name, fn) => { try { const i = await fn(); console.log(`PASS  ${name}${i ? ` — ${i}` : ''}`); } catch (e) { failed += 1; console.log(`FAIL  ${name} — ${String(e.message).split('\n')[0].slice(0, 400)}`); } };
const ok = (c, m) => { if (!c) throw new Error(m); };
const browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
const signIn = async (email, opts = {}) => {
  const p = await (await browser.newContext(opts)).newPage();
  await p.goto(`${SKYFLY}/login`);
  await p.fill('#email', email); await p.fill('#password', process.env.SKYFLY_OWNER_PASSWORD);
  await Promise.all([p.waitForLoadState('load'), p.click('main button[type=submit]')]);
  return p;
};
const text = async (p, sel) => ((await p.locator(sel).count()) ? (await p.locator(sel).first().innerText()).replace(/\s+/g, ' ').trim() : '');

let p; let base;
await step('sign in as the demo test business owner; Integrations lists WordPress / WooCommerce and Telegram', async () => {
  p = await signIn('e2e-owner-a@skyfly.invalid');
  const own = p.url().match(/\/businesses\/(\d+)/)?.[1];
  ok(own, 'no business after sign-in');
  base = `${SKYFLY}/businesses/${own}`;
  const r = await p.goto(`${base}/integrations`);
  ok(r.status() === 200, `HTTP ${r.status()}`);
  ok(await p.locator('[data-integration="wordpress"]').count() === 1 && await p.locator('[data-integration="telegram"]').count() === 1, 'cards missing');
  return `business #${own}`;
});

await step('Cloudy Command Center lists both connectors with a verified status, not as "planned"', async () => {
  const r = await p.goto(`${base}/cloudy`);
  ok(r.status() === 200, `HTTP ${r.status()}`);
  const statuses = await p.locator('[data-connector]').evaluateAll((rows) => rows.map((x) => `${x.dataset.connector}=${x.dataset.connectorStatus}`));
  ok(statuses.some((s) => s.startsWith('wordpress=')) && statuses.some((s) => s.startsWith('telegram=')), `statuses: ${statuses.join(', ')}`);
  const planned = await text(p, '[data-planned]');
  ok(!/WordPress/.test(planned) && !/Telegram/.test(planned), 'still listed as planned');
  return statuses.filter((s) => /^(wordpress|telegram)=/.test(s)).join(', ');
});

let wpBefore = null;
await step('WordPress: a private network address is refused before any request, nothing saved', async () => {
  const r = await p.goto(`${base}/wordpress`);
  ok(r.status() === 200, `HTTP ${r.status()}`);
  wpBefore = await p.locator('[data-wp-connection]').count() ? await p.locator('[data-wp-connection]').getAttribute('data-wp-connection') : 'none';
  ok(wpBefore === 'none', `the demo business already has a WordPress connection (${wpBefore}); this check never replaces one`);
  await p.fill('#site_url', 'https://10.0.0.1');
  await p.selectOption('#auth_kind', 'woocommerce_key');
  await p.fill('#login', `ck_${'0'.repeat(40)}`); await p.fill('#secret', `cs_${'0'.repeat(40)}`);
  await Promise.all([p.waitForLoadState('load'), p.click('[data-wp-connect] button[type=submit]')]);
  const err = await text(p, '[data-wp-error]');
  ok(/not a public website/i.test(err), `message: ${err || 'none'}`);
  ok(await p.locator('[data-wp-connection]').count() === 0, 'a connection was saved');
  return err;
});

await step('WordPress: a public https site that is not WordPress is reached and refused, nothing saved', async () => {
  await p.goto(`${base}/wordpress`);
  await p.fill('#site_url', 'https://example.com');
  await p.selectOption('#auth_kind', 'woocommerce_key');
  await p.fill('#login', `ck_${'0'.repeat(40)}`); await p.fill('#secret', `cs_${'0'.repeat(40)}`);
  await Promise.all([p.waitForLoadState('load', { timeout: 60000 }), p.click('[data-wp-connect] button[type=submit]')]);
  const err = await text(p, '[data-wp-error]');
  // Any of these proves the server made the anonymous request to the site and judged the answer.
  ok(/does not look like a WordPress site|did not answer with WordPress REST data|Not found on the site|not available on the site/i.test(err), `message: ${err || 'none'}`);
  ok(await p.locator('[data-wp-connection]').count() === 0, 'a connection was saved');
  return err;
});

let tgBefore = null;
await step('Telegram: an invented bot token is refused by Telegram itself, nothing saved', async () => {
  const r = await p.goto(`${base}/telegram`);
  ok(r.status() === 200, `HTTP ${r.status()}`);
  tgBefore = await p.locator('[data-tg-connection]').count() ? await p.locator('[data-tg-connection]').getAttribute('data-tg-connection') : 'none';
  ok(tgBefore === 'none', `the demo business already has a bot (${tgBefore}); this check never replaces one`);
  // Well-formed, random, belongs to no bot: Telegram answers 401 Unauthorized.
  await p.fill('#token', `1${randomBytes(4).readUInt32BE(0) % 900000000 + 100000000}:${randomBytes(26).toString('base64url').slice(0, 35)}`);
  await Promise.all([p.waitForLoadState('load', { timeout: 60000 }), p.click('[data-tg-connect] button[type=submit]')]);
  const err = await text(p, '[data-tg-error]');
  ok(/refused the bot token/i.test(err), `message: ${err || 'none'}`);
  ok(await p.locator('[data-tg-connection]').count() === 0, 'a bot was saved');
  return err;
});

await step('Telegram webhook: an unknown address or missing secret is refused (401)', async () => {
  const r1 = await fetch(`${SKYFLY}/webhooks/telegram/${randomBytes(24).toString('base64url')}`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-telegram-bot-api-secret-token': 'not-the-secret' }, body: '{"update_id":1,"message":{"text":"/start","chat":{"id":1,"type":"private"}}}' });
  const r2 = await fetch(`${SKYFLY}/webhooks/telegram/short`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  ok(r1.status === 401 && r2.status === 401, `HTTP ${r1.status} / ${r2.status}`);
  return '401 / 401';
});

await step('both pages fit a phone screen (no sideways scrolling)', async () => {
  const m = await signIn('e2e-owner-a@skyfly.invalid', { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
  const out = [];
  for (const path of ['wordpress', 'telegram']) {
    await m.goto(`${base}/${path}`);
    const overflow = await m.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    ok(overflow <= 1, `${path}: ${overflow}px wider than the screen`);
    out.push(`${path} 0px`);
  }
  return out.join(', ');
});

await step('Larose staff (orders only) cannot open either page; owner B cannot open the demo business\'s pages', async () => {
  const s = await signIn('e2e-iso-larose@skyfly.invalid');
  const own = s.url().match(/\/businesses\/(\d+)/)?.[1];
  const codes = [];
  for (const path of ['wordpress', 'telegram']) {
    const r = await s.goto(`${SKYFLY}/businesses/${own}/${path}`);
    ok(r.status() === 403, `staff ${path} HTTP ${r.status()}`);
    codes.push(`staff ${path} 403`);
  }
  const b = await signIn('e2e-owner-b@skyfly.invalid');
  for (const path of ['wordpress', 'telegram']) {
    const r = await b.goto(`${base}/${path}`);
    ok([403, 404].includes(r.status()), `owner B ${path} HTTP ${r.status()}`);
    codes.push(`owner B ${path} ${r.status()}`);
  }
  return codes.join(' · ');
});

await browser.close();
console.log(failed ? `${failed} check(s) failed` : 'All connector checks passed');
process.exit(failed ? 1 : 0);
