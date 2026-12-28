// Real-browser check of both Skyfly addresses, desktop and phone sizes: status, whether the page actually rendered
// (visible heading and sign-in form), console and page errors, failed requests. Screenshots to ./incident-shots.
// Signed out only; creates nothing.
import { chromium, devices } from 'playwright-core';
import { mkdirSync } from 'node:fs';

mkdirSync('incident-shots', { recursive: true });
const browser = await chromium.launch();
const targets = [];
for (const base of ['https://getskyfly.com', 'https://skyfly-gybf.onrender.com']) {
  for (const path of ['/', '/login', '/pricing']) {
    for (const view of ['desktop', 'phone']) targets.push({ base, path, view });
  }
}
let failed = 0;
for (const t of targets) {
  const ctx = await browser.newContext(t.view === 'phone' ? { ...devices['Pixel 7'] } : { viewport: { width: 1366, height: 900 } });
  const page = await ctx.newPage();
  const errors = []; const failedReq = [];
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text().slice(0, 160)); });
  page.on('pageerror', (e) => errors.push(`pageerror: ${String(e.message).slice(0, 160)}`));
  page.on('requestfailed', (r) => failedReq.push(`${new URL(r.url()).pathname} ${r.failure()?.errorText}`));
  const started = Date.now();
  let status = 0; let rendered = false; let h1 = '';
  try {
    const res = await page.goto(`${t.base}${t.path}`, { waitUntil: 'load', timeout: 60000 });
    status = res?.status() ?? 0;
    h1 = ((await page.locator('h1').first().textContent({ timeout: 5000 }).catch(() => '')) || '').trim().slice(0, 60);
    rendered = Boolean(h1) && await page.locator('h1').first().isVisible();
    if (t.path === '/login') rendered = rendered && await page.locator('#email').isVisible() && await page.locator('#password').isVisible();
  } catch (e) { errors.push(`navigation: ${String(e.message).split('\n')[0].slice(0, 160)}`); }
  const name = `${t.base.replace('https://', '').replace(/\./g, '_')}${t.path.replace(/\//g, '_') || '_'}${t.view}.png`;
  await page.screenshot({ path: `incident-shots/${name}`, fullPage: false }).catch(() => {});
  const ok = status === 200 && rendered;
  if (!ok) failed += 1;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${t.base}${t.path} [${t.view}] HTTP ${status} in ${Date.now() - started} ms · rendered: ${rendered ? `yes ("${h1}")` : 'NO'} · console errors ${errors.length}${errors.length ? ` (${errors.join(' | ')})` : ''} · failed requests ${failedReq.length}${failedReq.length ? ` (${failedReq.join(' | ')})` : ''}`);
  await ctx.close();
}
await browser.close();
console.log(failed ? `${failed} page(s) failed` : 'All pages rendered in a real browser');
process.exit(failed ? 1 : 0);
