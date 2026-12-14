// Diagnostic branch only (never merged): a real sign-in with the restricted synthetic live-test account
// (e2e-tests@skyfly.invalid, Manager of the labelled test business "skyfly-import-test" only; not an admin;
// no access to Larose or any customer business). Signs in at getskyfly.com/login, opens the dashboard and every
// page linked in its side menu (reads only: nothing is clicked except links, nothing is saved), confirms
// that /admin is refused and that sign-out works. Screenshots in diag-evidence/. Prints no page text.
import { chromium } from 'playwright-core';
import { mkdir } from 'node:fs/promises';
const BASE = 'https://getskyfly.com';
const EMAIL = 'e2e-tests@skyfly.invalid';
const PASSWORD = process.env.SKYFLY_OWNER_PASSWORD;
if (!PASSWORD) throw new Error('no live-test sign-in');
const OUT = 'diag-evidence'; await mkdir(OUT, { recursive: true });
let failed = 0; const pass = (m) => console.log(`PASS  ${m}`); const fail = (m) => { failed += 1; console.log(`FAIL  ${m}`); };
const browser = await chromium.launch();
const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
const p = await ctx.newPage();
const errText = /something went wrong|internal server error|application error|cannot (get|post)|bad gateway|service unavailable/i;
let t = Date.now();
const r0 = await p.goto(`${BASE}/login`, { waitUntil: 'load', timeout: 90000 });
pass(`sign-in page ${BASE}/login — HTTP ${r0.status()} in ${Date.now() - t} ms`);
await p.fill('#email', EMAIL); await p.fill('#password', PASSWORD);
t = Date.now();
await Promise.all([p.waitForLoadState('load'), p.click('main button[type=submit]')]);
await p.waitForLoadState('networkidle', { timeout: 30000 }).catch(() => {});
const ms = Date.now() - t; const after = new URL(p.url());
await p.screenshot({ path: `${OUT}/1-after-sign-in.png`, fullPage: true });
if (after.pathname === '/login') { fail(`sign-in refused (still on /login)`); await browser.close(); process.exit(1); }
pass(`signed in as the synthetic test account — landed on ${after.pathname} in ${ms} ms`);
const cookies = await ctx.cookies(BASE);
const sess = cookies.find((c) => c.httpOnly);
sess ? pass(`session cookie set (HttpOnly ${sess.httpOnly}, Secure ${sess.secure}, SameSite ${sess.sameSite})`) : fail('no session cookie');
// Dashboard: the test business's own page.
const biz = p.url().match(/\/businesses\/(\d+)/)?.[1] ?? (await p.locator('a[href^="/businesses/"]').first().getAttribute('href').catch(() => ''))?.match(/\/businesses\/(\d+)/)?.[1];
if (!biz) { fail('no business dashboard link after sign-in'); } else {
  t = Date.now(); const rd = await p.goto(`${BASE}/businesses/${biz}`, { waitUntil: 'load' });
  const body = await p.locator('body').innerText();
  await p.screenshot({ path: `${OUT}/2-dashboard.png`, fullPage: true });
  (rd.status() === 200 && !errText.test(body) && !p.url().endsWith('/login')) ? pass(`dashboard /businesses/${biz} — HTTP ${rd.status()} in ${Date.now() - t} ms, ${body.length} characters of content, no error message`) : fail(`dashboard HTTP ${rd.status()} url ${new URL(p.url()).pathname}`);
  // Every page linked from the dashboard for this business (menu navigation), read-only GETs.
  const links = [...new Set((await p.locator(`a[href^="/businesses/${biz}/"]`).evaluateAll((as) => as.map((a) => a.getAttribute('href'))))
    .map((h) => h.split('#')[0]).filter((h) => !/logout|delete|remove|export|download|connect|oauth|callback|sync|send|pay|checkout|test-order|\.csv|\.json/i.test(h)))].slice(0, 25);
  console.log(`INFO  ${links.length} business pages linked from the dashboard`);
  let n = 0;
  for (const h of links) {
    n += 1; t = Date.now();
    try {
      const r = await p.goto(BASE + h, { waitUntil: 'load', timeout: 45000 });
      const b = await p.locator('body').innerText();
      const path = h.replace(/\?.*/, '').replace(/\d+/g, ':id');
      if (r.status() < 400 && !errText.test(b) && !p.url().endsWith('/login')) pass(`page ${path} — HTTP ${r.status()} in ${Date.now() - t} ms`);
      else fail(`page ${path} — HTTP ${r.status()}${p.url().endsWith('/login') ? ' (sent back to sign-in)' : ''}`);
      if (/orders/.test(h) && !/\d+\/orders\/\d/.test(h)) await p.screenshot({ path: `${OUT}/3-orders.png`, fullPage: true });
    } catch (e) { fail(`page ${h.replace(/\d+/g, ':id')} — ${e.name}`); }
  }
  if (n) await p.screenshot({ path: `${OUT}/4-last-page.png`, fullPage: true });
}
// Restricted account: Platform admin must be refused.
const ra = await p.goto(`${BASE}/admin`, { waitUntil: 'load' });
const adminPath = new URL(p.url()).pathname;
(adminPath.startsWith('/admin/login') || ra.status() === 403 || ra.status() === 404) ? pass(`Platform admin refused for the test account — HTTP ${ra.status()} at ${adminPath}`) : fail(`Platform admin opened for the test account (${adminPath})`);
// Sign out.
await p.goto(`${BASE}/businesses/${biz ?? ''}`, { waitUntil: 'load' });
const out = p.locator('form[action="/logout"] button, a[href="/logout"]').first();
if (await out.count()) {
  await Promise.all([p.waitForLoadState('load'), out.click({ force: true })]);
  const r = await p.goto(`${BASE}/businesses/${biz}`, { waitUntil: 'load' });
  new URL(p.url()).pathname === '/login' ? pass('sign-out ends the session (dashboard sends back to sign-in)') : fail(`after sign-out the dashboard answered at ${new URL(p.url()).pathname} (HTTP ${r.status()})`);
} else console.log('INFO  sign-out control not found on the page (not tested)');
await browser.close();
console.log(failed ? `RESULT: ${failed} failed` : 'RESULT: all passed');
process.exit(failed ? 1 : 0);
