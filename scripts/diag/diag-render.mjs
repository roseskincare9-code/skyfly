// Diagnostic branch only (never merged). Renders getskyfly.com in real WebKit (iPhone, as Safari) and Chromium
// (desktop, Android): screenshot of the home page, failed sub-requests (CSS, fonts, scripts), console errors,
// whether the "Log In" button is visible and actually receives a tap, and whether tapping it opens the sign-in
// form. Signed-out only; no account is used.
import { webkit, chromium, devices } from 'playwright-core';
import { mkdir } from 'node:fs/promises';
const OUT = 'diag-evidence'; await mkdir(OUT, { recursive: true });
const BASE = 'https://getskyfly.com';
const runs = [['iphone-safari', webkit, devices['iPhone 13']], ['iphone-se-safari', webkit, devices['iPhone SE']], ['desktop-chrome', chromium, { viewport: { width: 1366, height: 768 } }], ['android-chrome', chromium, devices['Pixel 7']]];
for (const [name, engine, opts] of runs) {
  console.log(`\n== ${name}`);
  const browser = await engine.launch();
  const p = await (await browser.newContext(opts)).newPage();
  const failed = []; const errors = []; const subs = [];
  p.on('requestfailed', (r) => failed.push(`${r.url().replace(BASE, '')} ${r.failure()?.errorText}`));
  p.on('response', (r) => { if (r.url() !== `${BASE}/` && r.url().startsWith(BASE)) subs.push(`${r.status()} ${r.url().replace(BASE, '').slice(0, 60)}`); });
  p.on('console', (m) => { if (m.type() === 'error') errors.push(m.text().slice(0, 200)); });
  p.on('pageerror', (e) => errors.push(`pageerror ${String(e.message).slice(0, 200)}`));
  let t = Date.now();
  try {
    const r = await p.goto(`${BASE}/`, { waitUntil: 'load', timeout: 60000 });
    console.log(`home HTTP ${r.status()} loaded in ${Date.now() - t} ms; headers: CSP ${r.headers()['content-security-policy'] ? 'yes' : 'no'}, cache ${r.headers()['cache-control']}`);
  } catch (e) { console.log(`home FAILED ${e.message.split('\n')[0]}`); }
  await p.waitForTimeout(1500);
  await p.screenshot({ path: `${OUT}/${name}-home.png`, fullPage: false });
  console.log(`sub-requests: ${subs.join(', ') || 'none'}`);
  console.log(`failed requests: ${failed.join(' | ') || 'none'}; console errors: ${errors.join(' | ') || 'none'}`);
  const info = await p.evaluate(() => {
    const vis = (el) => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none' && Number(s.opacity) > 0.1 ? r : null; };
    const links = [...document.querySelectorAll('a[href="/login"]')].map((a) => { const r = vis(a); if (!r) return 'hidden'; const top = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2); return `${a.textContent.trim()} at ${Math.round(r.x)},${Math.round(r.y)} ${Math.round(r.width)}x${Math.round(r.height)} ${r.y > innerHeight ? '(below the fold)' : ''} tap reaches it: ${top === a || a.contains(top) ? 'yes' : `NO (covered by <${top?.tagName?.toLowerCase()} class="${top?.className}">)`}`; });
    const body = document.body; const cs = getComputedStyle(body);
    return { links, text: body.innerText.length, bg: cs.backgroundColor, font: cs.fontFamily.slice(0, 60), width: document.documentElement.scrollWidth, vw: innerWidth, title: document.title, styled: document.styleSheets.length };
  });
  console.log(`page: title "${info.title}", ${info.text} characters, stylesheets ${info.styled}, width ${info.width}/${info.vw}, font ${info.font}`);
  console.log(`"Log In" links: ${info.links.join(' || ') || 'NONE'}`);
  // The home page's own sign-in form (PR #172): visible without scrolling, and it really submits (made-up account).
  try {
    const f = p.locator('[data-home-signin]');
    if (await f.count()) {
      const box = await f.boundingBox();
      console.log(`home sign-in form: visible ${await f.isVisible()}, top at ${Math.round(box.y)} px of a ${p.viewportSize().height} px screen${box.y + 120 < p.viewportSize().height ? ' (on the first screen)' : ' (BELOW the first screen)'}`);
      await p.fill('#home-email', `render-check-${name}@skyfly.invalid`); await p.fill('#home-password', 'not-a-real-password');
      t = Date.now();
      const [resp] = await Promise.all([p.waitForNavigation({ timeout: 20000 }), p.click('[data-home-signin-submit]')]);
      const txt = await p.locator('body').innerText();
      console.log(`home form submit → HTTP ${resp?.status()} in ${Date.now() - t} ms; answer: ${/Invalid email or password/.test(txt) ? 'normal "Invalid email or password" (form works)' : /session expired/i.test(txt) ? 'CSRF REFUSED' : 'OTHER'}`);
      await p.goto(`${BASE}/`, { waitUntil: 'load' });
    } else console.log('home sign-in form: not on the page');
  } catch (e) { console.log(`home sign-in form FAILED: ${e.message.split('\n')[0]}`); }
  try {
    const link = p.locator('a[href="/login"]:visible').first();
    t = Date.now();
    await Promise.all([p.waitForURL(/\/login$/, { timeout: 20000 }), link.tap ? link.click() : link.click()]);
    await p.waitForLoadState('load');
    const form = await p.locator('#email').isVisible() && await p.locator('#password').isVisible() && await p.locator('main button[type=submit]').isVisible();
    console.log(`tap "Log In" → ${new URL(p.url()).pathname} in ${Date.now() - t} ms; sign-in form visible: ${form ? 'yes' : 'NO'}`);
    await p.screenshot({ path: `${OUT}/${name}-login.png`, fullPage: false });
  } catch (e) { console.log(`tap "Log In" FAILED: ${e.message.split('\n')[0]}`); }
  console.log(`failed requests after tap: ${failed.join(' | ') || 'none'}; console errors: ${errors.join(' | ') || 'none'}`);
  await browser.close();
}
