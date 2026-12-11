// Read-only live check that signed-in pages are never stored by the browser, in a real browser.
// Signs in with the platform owner's sign-in (SKYFLY_OWNER_EMAIL / SKYFLY_OWNER_PASSWORD, GitHub secrets, never
// printed). Opens the owner's first business: dashboard, orders, customers, settings. Checks their
// Cache-Control headers. Signs out, presses Back and checks that the sign-in page is shown, not the orders page.
// Also checks that public pages and static files keep their caching. Creates, changes and sends nothing.
// Prints only paths, HTTP statuses and headers: never page content, customer data or the sign-in details.
//
//   SKYFLY_URL=https://getskyfly.com SKYFLY_OWNER_EMAIL=… SKYFLY_OWNER_PASSWORD=… node test/e2e/live-no-store.e2e.js
import { chromium } from 'playwright-core';

const SKYFLY = (process.env.SKYFLY_URL || '').replace(/\/+$/, '');
if (!/^https:\/\/[a-z0-9.-]+$|^http:\/\/localhost:\d+$/.test(SKYFLY)) throw new Error('Set SKYFLY_URL');
const EMAIL = process.env.SKYFLY_OWNER_EMAIL || '';
const PASSWORD = process.env.SKYFLY_OWNER_PASSWORD || '';
if (!EMAIL || !PASSWORD) { console.log('NOT RUN  Set SKYFLY_OWNER_EMAIL and SKYFLY_OWNER_PASSWORD.'); process.exit(1); }

const results = [];
const check = (name, ok, detail) => { results.push(ok); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name} — ${detail}`); };
const noStore = (cc) => /(^|,\s*)no-store(,|$)/.test(cc || '') && !/public|max-age=[1-9]/.test(cc || '');

const browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
try {
  const context = await browser.newContext();
  const page = await context.newPage();

  // Visitors: public pages and static files are unchanged.
  const anon = await context.request.get(`${SKYFLY}/terms`, { maxRedirects: 0 });
  const anonCc = anon.headers()['cache-control'] || '';
  check('Public page for visitors keeps its caching', anon.status() === 200 && !/no-store/.test(anonCc), `/terms HTTP ${anon.status()}, Cache-Control "${anonCc || '(none)'}"`);
  await page.goto(`${SKYFLY}/login`);
  const asset = await page.evaluate(() => [...document.querySelectorAll('script[src^="/static/"], link[rel=stylesheet][href^="/static/"]')].map((e) => e.getAttribute('src') || e.getAttribute('href'))[0] || '');
  if (asset) {
    const a = await context.request.get(`${SKYFLY}${asset}`);
    const cc = a.headers()['cache-control'] || '';
    check('Static file keeps long caching', a.status() === 200 && /max-age=[1-9]/.test(cc), `${asset.split('?')[0]} Cache-Control "${cc}"`);
  } else {
    check('Static file keeps long caching', true, 'the sign-in page links no /static file (nothing to check)');
  }

  // Sign in through the normal form.
  await page.fill('#email', EMAIL);
  await page.fill('#password', PASSWORD);
  await Promise.all([page.waitForLoadState('load'), page.click('form[action="/login"] button[type=submit], form[action="/login"] [type=submit]')]);
  await page.waitForLoadState('networkidle').catch(() => {});
  const signedIn = !/\/login(\?|$)/.test(new URL(page.url()).pathname + new URL(page.url()).search) && await page.locator('form[action="/logout"]').count() > 0;
  check('Sign-in works', signedIn, signedIn ? `landed on ${new URL(page.url()).pathname}` : `still on ${new URL(page.url()).pathname}`);
  if (!signedIn) throw new Error('could not sign in');

  // The owner's first business.
  await page.goto(`${SKYFLY}/`);
  const href = await page.evaluate(() => (document.querySelector('a[href^="/businesses/"]')?.getAttribute('href') || '').match(/^\/businesses\/\d+/)?.[0] || '');
  check('Signed-in home lists a business', Boolean(href), href ? `first business ${href}` : 'no business link');
  if (!href) throw new Error('no business');

  const paths = ['/', '/account', href, `${href}/orders`, `${href}/customers`, `${href}/settings`, `${href}/media-buyer/finance`];
  const bad = [];
  for (const p of paths) {
    const resp = await page.goto(`${SKYFLY}${p}`);
    const h = resp.headers();
    const cc = h['cache-control'] || '';
    const ok = resp.status() < 500 && noStore(cc) && /no-cache/.test(h.pragma || '') && /cookie/i.test(h.vary || '');
    console.log(`  ${p.replace(/\d+/g, 'N')}: HTTP ${resp.status()}, Cache-Control "${cc || '(none)'}", Pragma "${h.pragma || ''}", Vary "${h.vary || ''}"`);
    if (!ok) bad.push(p.replace(/\d+/g, 'N'));
  }
  check('Signed-in pages are never stored (no-store, Pragma no-cache, Vary Cookie)', bad.length === 0, bad.length ? `not protected: ${bad.join(', ')}` : `${paths.length} pages, including orders, customers and Ad Finance`);

  // Sign out on the orders page, then press Back.
  const orders = `${SKYFLY}${href}/orders`;
  await page.goto(orders);
  await Promise.all([page.waitForURL((u) => !u.pathname.endsWith('/orders'), { timeout: 30000 }), page.locator('form[action="/logout"] [type=submit], form[action="/logout"] button').first().click()]);
  const afterOut = new URL(page.url()).pathname;
  await page.goBack({ waitUntil: 'load' }).catch(() => {});
  await page.waitForLoadState('networkidle').catch(() => {});
  const backPath = new URL(page.url()).pathname;
  const backShowsOrders = backPath.endsWith('/orders') && await page.locator('form[action="/logout"]').count() > 0;
  const backOnLogin = backPath === '/login' || await page.locator('form[action="/login"]').count() > 0;
  check('Back after sign-out shows the sign-in page, not the orders page', !backShowsOrders && backOnLogin, `after sign-out: ${afterOut}; after Back: ${backPath.replace(/\d+/g, 'N')} (${backOnLogin ? 'sign-in form' : 'no sign-in form'})`);

  const again = await context.request.get(orders, { maxRedirects: 0 });
  check('Orders page after sign-out requires sign-in', [302, 303].includes(again.status()) && /\/login/.test(again.headers().location || ''), `HTTP ${again.status()} → ${again.headers().location || ''}`);
} catch (err) {
  check('Live no-store check', false, err.message.replace(EMAIL, '…').replace(PASSWORD, '…'));
} finally {
  await browser.close();
}
const failed = results.filter((x) => !x).length;
console.log(failed ? `\n${failed} check(s) failed, ${results.length - failed} passed` : `\nAll ${results.length} checks passed`);
process.exit(failed ? 1 : 0);
