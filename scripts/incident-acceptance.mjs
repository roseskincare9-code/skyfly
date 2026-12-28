// Final acceptance test (incident of 28 Dec 2026): signs in with the restricted live-test owner of the demo TEST
// business on BOTH addresses, on desktop Chrome and an Android phone (Pixel 7, Android Chrome user agent), and
// opens every sidebar page plus team, Cloudy and video. Checks each page really rendered (visible heading, no
// console errors, no failed same-site requests). One database write: a test task in the TEST business, then
// cancelled. No customer data, no AI call, nothing sent, nothing in Meta, no payments. Screenshots to ./acceptance.
import { chromium, devices } from 'playwright-core';
import { mkdirSync } from 'node:fs';

const PASSWORD = process.env.SKYFLY_OWNER_PASSWORD;
if (!PASSWORD) throw new Error('needs the live-test sign-in (scripts/e2e-login.mjs enable)');
mkdirSync('acceptance', { recursive: true });
const browser = await chromium.launch();
let failed = 0; let passed = 0;
const res = (ok, name, info = '') => { if (ok) passed += 1; else failed += 1; console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${info ? ` — ${info}` : ''}`); };

for (const base of ['https://getskyfly.com', 'https://skyfly-gybf.onrender.com']) {
  for (const view of ['desktop', 'android']) {
    const tag = `${base.replace('https://', '')} [${view}]`;
    const ctx = await browser.newContext(view === 'android' ? { ...devices['Pixel 7'] } : { viewport: { width: 1366, height: 900 } });
    const p = await ctx.newPage();
    const errors = []; const failedReq = [];
    p.on('console', (m) => { if (m.type() === 'error') errors.push(m.text().slice(0, 140)); });
    p.on('pageerror', (e) => errors.push(`pageerror ${String(e.message).slice(0, 140)}`));
    p.on('requestfailed', (r) => { if (r.url().startsWith(base)) failedReq.push(`${new URL(r.url()).pathname} ${r.failure()?.errorText}`); });
    const shot = (n) => p.screenshot({ path: `acceptance/${base.replace('https://', '').replace(/\./g, '_')}_${view}_${n}.png` }).catch(() => {});
    try {
      const home = await p.goto(`${base}/`, { waitUntil: 'load', timeout: 60000 });
      res(home.status() === 200 && await p.locator('h1').first().isVisible(), `${tag} homepage renders`, `HTTP ${home.status()}`);
      await shot('home');
      await p.goto(`${base}/login`, { waitUntil: 'load' });
      await p.fill('#email', 'e2e-owner-a@skyfly.invalid'); await p.fill('#password', PASSWORD);
      await Promise.all([p.waitForLoadState('load'), p.click('main button[type=submit]')]);
      const own = p.url().match(/\/businesses\/(\d+)/)?.[1];
      res(Boolean(own) && new URL(p.url()).origin === base, `${tag} sign-in → dashboard on the same address`, own ? `business #${own}` : `ended at ${new URL(p.url()).pathname}`);
      if (!own) { await shot('login-failed'); await ctx.close(); continue; }
      await shot('dashboard');
      const biz = `${base}/businesses/${own}`;
      const nav = await p.locator('nav.side-nav a').evaluateAll((as) => as.map((a) => a.getAttribute('href')));
      const pages = [...new Set([...nav.filter((h) => h?.startsWith(`/businesses/${own}`)), `/businesses/${own}/team`, `/businesses/${own}/cloudy`])];
      for (const path of pages) {
        const before = errors.length; const beforeF = failedReq.length;
        const r = await p.goto(`${base}${path}`, { waitUntil: 'load', timeout: 60000 });
        const h1 = ((await p.locator('h1').first().textContent({ timeout: 5000 }).catch(() => '')) || '').trim().slice(0, 40);
        const ok = r.status() === 200 && Boolean(h1) && errors.length === before && failedReq.length === beforeF;
        res(ok, `${tag} ${path.replace(`/businesses/${own}`, '') || '/ (dashboard)'}`, `HTTP ${r.status()} · "${h1}"${errors.length > before ? ` · console: ${errors.slice(before).join(' | ')}` : ''}${failedReq.length > beforeF ? ` · failed: ${failedReq.slice(beforeF).join(' | ')}` : ''}`);
        if (!ok) await shot(path.split('/').pop() || 'page');
      }
      // A database-backed operation in the TEST business: add a task, then cancel it.
      if (view === 'desktop') {
        await p.goto(`${biz}/cloudy`);
        const title = `Acceptance test ${Date.now()}`;
        await p.fill('[data-tasks] input[name=title]', title);
        await Promise.all([p.waitForLoadState('load'), p.click('[data-tasks] form:last-of-type button[type=submit]')]);
        const row = p.locator('[data-task]', { hasText: title });
        const added = await row.count() === 1;
        if (added) await Promise.all([p.waitForLoadState('load'), row.locator('button', { hasText: 'Cancel' }).click()]);
        const gone = await p.locator('[data-task]', { hasText: title }).count() === 0;
        res(added && gone, `${tag} database write and read (test task added, then cancelled)`);
      }
      // Video generation: the worker is alive and seen recently.
      const hz = await (await p.request.get(`${base}/healthz`)).json();
      const seen = Date.now() - Date.parse(hz.videoWorker?.seenAt ?? 0);
      res(hz.status === 'ok' && hz.videoWorker?.alive && seen < 10 * 60e3, `${tag} database + video worker (health)`, `status ${hz.status} · migrations pending ${hz.migrations?.pending} · video worker seen ${Math.round(seen / 1000)} s ago · commit ${hz.videoWorker?.commit}`);
      await Promise.all([p.waitForLoadState('load'), p.locator('form[action="/logout"] button').first().click().catch(() => p.goto(`${base}/login`))]);
    } catch (e) { res(false, `${tag} unexpected stop`, String(e.message).split('\n')[0].slice(0, 200)); await shot('error'); }
    await ctx.close();
  }
}
await browser.close();
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
