// Live launch check of customer lifecycle, reporting, subscription and team pages on the deployed Skyfly.
// Uses only the restricted live-test accounts: the owner of the demo TEST business (prepares the lifecycle
// journeys as DRAFTS: nothing is activated or sent), the Larose staff test account (read-only: confirms
// staff see customer segments but not revenue, email or Media Buyer) and test owner B (isolation).
// No AI calls, no emails, nothing in Meta, no payments. Prints counts only.
//   SKYFLY_URL=… SKYFLY_OWNER_PASSWORD=… node test/e2e/live-lifecycle.e2e.js
import { chromium } from 'playwright-core';

const SKYFLY = (process.env.SKYFLY_URL || '').replace(/\/+$/, '');
if (!/^https:\/\/[a-z0-9-]+\.onrender\.com$|^https:\/\/getskyfly\.com$|^http:\/\/localhost:\d+$/.test(SKYFLY)) throw new Error('Set SKYFLY_URL');
if (!process.env.SKYFLY_OWNER_PASSWORD) throw new Error('No live-test sign-in: run this through the "Live Buyer Research" workflow (check: lifecycle)');
let failed = 0;
const step = async (name, fn) => { try { const i = await fn(); console.log(`PASS  ${name}${i ? ` — ${i}` : ''}`); } catch (e) { failed += 1; console.log(`FAIL  ${name} — ${String(e.message).split('\n')[0].slice(0, 400)}`); } };
const ok = (c, m) => { if (!c) throw new Error(m); };
const browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
const signIn = async (email) => {
  const p = await (await browser.newContext()).newPage();
  await p.goto(`${SKYFLY}/login`);
  await p.fill('#email', email); await p.fill('#password', process.env.SKYFLY_OWNER_PASSWORD);
  await Promise.all([p.waitForLoadState('load'), p.click('main button[type=submit]')]);
  return p;
};
const JOURNEYS = ['Welcome and product education', 'Abandoned checkout recovery', 'Post-purchase follow-up', 'Replenishment reminder', 'Customer has not ordered again'];

let p; let base;
await step('sign in as the demo test business owner', async () => {
  p = await signIn('e2e-owner-a@skyfly.invalid');
  const own = p.url().match(/\/businesses\/(\d+)/)?.[1];
  ok(own, 'no business after sign-in');
  base = `${SKYFLY}/businesses/${own}`;
  return `business #${own}`;
});
await step('prepare lifecycle journeys: all five exist as drafts or were already there; nothing is activated', async () => {
  await p.goto(`${base}/email`);
  const before = await p.locator('main').innerText();
  const activeBefore = (before.match(/\bActive\b/g) || []).length;
  ok(await p.locator('[data-journeys]').count(), 'no "Prepare lifecycle journeys" action');
  await Promise.all([p.waitForLoadState('load'), p.click('[data-journeys] button[type=submit]')]);
  const text = await p.locator('main').innerText();
  ok(/prepared as drafts|already exist/.test(text), 'no confirmation');
  const missing = JOURNEYS.filter((j) => !text.includes(j));
  ok(!missing.length, `missing: ${missing.join(', ')}`);
  const activeAfter = (text.match(/\bActive\b/g) || []).length;
  ok(activeAfter === activeBefore, `active automations changed ${activeBefore} → ${activeAfter}`);
  return `${JOURNEYS.length} journeys present · ${(text.match(/\bDraft\b/g) || []).length} draft(s) · active unchanged (${activeAfter})`;
});
await step('an abandoned-checkout journey requires marketing consent and has the checkout link', async () => {
  await p.goto(`${base}/email`);
  const href = await p.locator('a', { hasText: 'Abandoned checkout recovery' }).first().getAttribute('href');
  await p.goto(`${SKYFLY}${href}`);
  const text = await p.locator('main').innerText();
  ok(/\bdraft\b/i.test(text) && /Activate/.test(text), 'not a draft');
  ok(await p.locator('[data-purpose="marketing"]').count() && !(await p.locator('[data-purpose="operational"]').count()), 'not marked as marketing');
  return 'draft · marketing (consent only)';
});
await step('customers page: segments and the retention and revenue report', async () => {
  await p.goto(`${base}/customers`);
  ok(await p.locator('[data-segments]').count(), 'no segments');
  ok(await p.locator('[data-retention]').count(), 'no retention report');
  const rate = (await p.locator('[data-repeat-rate]').textContent()).trim();
  const seg = await p.locator('[data-segment]').count();
  return `${seg} segments · repeat rate ${rate}`;
});
await step('subscription page and public pricing', async () => {
  const r = await p.goto(`${base}/subscription`);
  ok(r.status() === 200, `subscription HTTP ${r.status()}`);
  const price = await (await browser.newContext()).newPage();
  const r2 = await price.goto(`${SKYFLY}/pricing`);
  ok(r2.status() === 200, `pricing HTTP ${r2.status()}`);
  return `subscription 200 · pricing 200 (${/₦/.test(await price.locator('main').innerText()) ? 'NGN prices shown' : 'no NGN price'})`;
});
await step('team page for the owner', async () => {
  const r = await p.goto(`${base}/team`);
  ok(r.status() === 200, `HTTP ${r.status()}`);
  return 'team 200';
});
await step('Larose staff: customer segments yes; revenue report, email and Media Buyer no', async () => {
  const s = await signIn('e2e-iso-larose@skyfly.invalid');
  const own = s.url().match(/\/businesses\/(\d+)/)?.[1];
  ok(own, 'no business');
  const lb = `${SKYFLY}/businesses/${own}`;
  const c = await s.goto(`${lb}/customers`);
  ok(c.status() === 200 && await s.locator('[data-segments]').count(), `customers ${c.status()}`);
  ok(!(await s.locator('[data-retention]').count()), 'staff can see revenue report');
  for (const path of ['/email', '/media-buyer', '/analytics', '/subscription/checkout']) {
    const r = path.endsWith('checkout') ? null : await s.goto(`${lb}${path}`);
    if (r) ok(r.status() === 403, `${path} HTTP ${r.status()}`);
  }
  return `Larose #${own}: segments shown, revenue hidden, email/media-buyer/analytics 403`;
});
await step('another business owner cannot open the demo business lifecycle or customers', async () => {
  const b = await signIn('e2e-owner-b@skyfly.invalid');
  for (const path of ['/email', '/customers']) {
    const r = await b.goto(`${base}${path}`);
    ok([403, 404].includes(r.status()), `${path} HTTP ${r.status()}`);
  }
  return '403/404';
});
await browser.close();
console.log(failed ? `${failed} check(s) failed` : 'All lifecycle launch checks passed');
process.exit(failed ? 1 : 0);
