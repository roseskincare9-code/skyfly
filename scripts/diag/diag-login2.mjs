// Diagnostic branch only (never merged). Sign-in and workspace check with the restricted synthetic live-test
// account e2e-tests@skyfly.invalid (labelled test business only; synthetic data), on a desktop AND on a phone
// (iPhone 13): sign in, dashboard, orders, an order, customers, products, Media Buyer, pages, analytics,
// integrations, settings (links opened only; nothing saved). Then the owner-style traps: opening /login or
// /admin/login while a session is already open. Screenshots of the test business only.
import { chromium, devices } from 'playwright-core';
import { mkdir } from 'node:fs/promises';
const BASE = 'https://getskyfly.com';
const PASSWORD = process.env.SKYFLY_OWNER_PASSWORD;
if (!PASSWORD) throw new Error('no live-test sign-in');
const OUT = 'diag-evidence'; await mkdir(OUT, { recursive: true });
let failed = 0; const pass = (m) => console.log(`PASS  ${m}`); const fail = (m) => { failed += 1; console.log(`FAIL  ${m}`); };
const errText = /something went wrong|internal server error|application error|cannot (get|post)|bad gateway|service unavailable|page not found/i;
const browser = await chromium.launch();
async function run(label, email, ctxOpts) {
  console.log(`\n== ${label}`);
  const tag = label.replace(/\W+/g, '-');
  const ctx = await browser.newContext(ctxOpts); const p = await ctx.newPage();
  const jsErrors = []; p.on('pageerror', (e) => jsErrors.push(String(e.message).slice(0, 100)));
  let t = Date.now();
  const r0 = await p.goto(`${BASE}/login`, { waitUntil: 'load', timeout: 90000 });
  pass(`sign-in page HTTP ${r0.status()} in ${Date.now() - t} ms`);
  const btn = p.locator('main button[type=submit]');
  (await btn.isVisible()) ? pass('"Log in" button visible on this screen') : fail('"Log in" button not visible');
  await p.fill('#email', email); await p.fill('#password', PASSWORD);
  t = Date.now(); await Promise.all([p.waitForLoadState('load'), btn.click()]);
  const landed = new URL(p.url()).pathname;
  await p.screenshot({ path: `${OUT}/${tag}-1-signed-in.png`, fullPage: true });
  if (landed === '/login') { fail('sign-in refused'); await ctx.close(); return; }
  pass(`signed in; landed on ${landed.replace(/\d+/g, ':id')} in ${Date.now() - t} ms`);
  const biz = p.url().match(/\/businesses\/(\d+)/)?.[1] ?? (await p.locator('a[href^="/businesses/"]').first().getAttribute('href').catch(() => ''))?.match(/\/businesses\/(\d+)/)?.[1];
  if (!biz) { fail('no business workspace after sign-in'); await ctx.close(); return; }
  for (const sub of ['', '/orders', '/customers', '/products', '/media-buyer', '/landing-pages', '/analytics', '/integrations', '/settings']) {
    t = Date.now();
    try {
      const r = await p.goto(`${BASE}/businesses/${biz}${sub}`, { waitUntil: 'load', timeout: 60000 });
      const body = await p.locator('body').innerText(); const ms = Date.now() - t; const where = new URL(p.url()).pathname;
      const name = sub || '(dashboard)';
      if (r.status() < 400 && !errText.test(body) && where !== '/login') pass(`${name} — HTTP ${r.status()} in ${ms} ms${ms > 5000 ? ' (SLOW)' : ''}`);
      else fail(`${name} — HTTP ${r.status()}${where === '/login' ? ' (sent back to sign-in)' : ''}${errText.test(body) ? ' (error message on page)' : ''}`);
      if (['', '/orders', '/customers'].includes(sub)) await p.screenshot({ path: `${OUT}/${tag}-${sub.replace('/', '') || 'dashboard'}.png`, fullPage: true });
      if (sub === '/orders') {
        const links = await p.locator(`a[href^="/businesses/${biz}/orders/"]`).evaluateAll((as) => as.map((a) => a.getAttribute('href')).filter((h) => /\/orders\/\d+$/.test(h)));
        console.log(`INFO  test orders listed: ${links.length}`);
        if (links[0]) { t = Date.now(); const ro = await p.goto(BASE + links[0], { waitUntil: 'load' }); const b = await p.locator('body').innerText();
          await p.screenshot({ path: `${OUT}/${tag}-order.png`, fullPage: true });
          (ro.status() < 400 && !errText.test(b)) ? pass(`a test order's page — HTTP ${ro.status()} in ${Date.now() - t} ms`) : fail(`a test order's page — HTTP ${ro.status()}`); }
      }
    } catch (e) { fail(`${sub || 'dashboard'} — ${e.name}`); }
  }
  const width = await p.evaluate(() => document.documentElement.scrollWidth);
  console.log(`INFO  page width ${width}px on a ${p.viewportSize().width}px screen; JavaScript errors: ${jsErrors.length}${jsErrors.length ? ` (${[...new Set(jsErrors)].slice(0, 3).join(' | ')})` : ''}`);
  const rl = await p.goto(`${BASE}/login`, { waitUntil: 'load' });
  console.log(`INFO  opening /login while signed in → HTTP ${rl.status()}, ${await p.locator('[data-signed-in]').count() ? '"You are signed in" page (Continue / Sign out), not the form' : 'sign-in form'}`);
  const ra = await p.goto(`${BASE}/admin/login`, { waitUntil: 'load' });
  console.log(`INFO  opening /admin/login while signed in with a non-admin account → HTTP ${ra.status()}${/page not found/i.test(await p.locator('body').innerText()) ? ' "Page not found."' : ''}`);
  await ctx.close();
}
await run('Desktop', 'e2e-tests@skyfly.invalid', { viewport: { width: 1280, height: 900 } });
await run('Phone (iPhone 13)', 'e2e-tests@skyfly.invalid', { ...devices['iPhone 13'] });
await browser.close();
console.log(failed ? `\nRESULT: ${failed} failed` : '\nRESULT: all passed');
process.exit(failed ? 1 : 0);
