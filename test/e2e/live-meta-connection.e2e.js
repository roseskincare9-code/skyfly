// Live check of the Meta Ads Manager connection path on the deployed Skyfly, as a business owner sees it, in the
// dedicated demo business "Skyfly Video Demo (test)" (no Meta ad account). Read-only towards Meta: it opens
// Integrations from the sidebar, follows the Meta Ads Manager entry to AI Media Buyer → Advertising Settings,
// checks the "Connect with Facebook" button and what it does, the OAuth callback's refusal of a forged return,
// Cloudy's description of the connection, and that another business's owner cannot reach any of it.
// If Skyfly's Meta app is set up on the server, the start is checked up to Meta's official dialog address
// (never followed: no Facebook sign-in, no ad account, nothing in Meta changes).
//   SKYFLY_URL=https://getskyfly.com SKYFLY_OWNER_PASSWORD=… OUT=dir node test/e2e/live-meta-connection.e2e.js
import { chromium } from 'playwright-core';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

const SKYFLY = (process.env.SKYFLY_URL || '').replace(/\/+$/, '');
if (!/^https:\/\/[a-z0-9-]+\.onrender\.com$|^https:\/\/getskyfly\.com$|^http:\/\/localhost:\d+$/.test(SKYFLY)) throw new Error('Set SKYFLY_URL');
const PASSWORD = process.env.SKYFLY_OWNER_PASSWORD;
if (!PASSWORD) throw new Error('No live-test sign-in: run this through the "Live Meta connection check" workflow');
const OUT = process.env.OUT || 'meta-evidence';
await mkdir(OUT, { recursive: true });
let failed = 0;
const evidence = {};
const step = async (name, fn) => { try { const i = await fn(); console.log(`PASS  ${name}${i ? ` — ${i}` : ''}`); return true; } catch (e) { failed += 1; console.log(`FAIL  ${name} — ${String(e.message).split('\n')[0].slice(0, 500)}`); return false; } };
const ok = (c, m) => { if (!c) throw new Error(m); };

const browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
async function signIn(email) {
  const p = await (await browser.newContext({ viewport: { width: 1280, height: 900 } })).newPage();
  await p.goto(`${SKYFLY}/login`);
  await p.fill('#email', email); await p.fill('#password', PASSWORD);
  await Promise.all([p.waitForLoadState('load'), p.click('main button[type=submit]')]);
  ok(!p.url().endsWith('/login'), `sign-in refused for ${email}`);
  return { p, own: p.url().match(/\/businesses\/(\d+)/)?.[1] ?? null };
}
const csrfOf = async (p, url) => { const r = await p.request.get(url); return /name="_csrf" value="([^"]+)"/.exec(await r.text())?.[1] ?? ''; };

const { p, own: D } = await signIn('e2e-video-owner@skyfly.invalid');
ok(D, 'the demo owner has no business');
const BASE = `${SKYFLY}/businesses/${D}`;
let loginOn = null;

await step('the demo business is the dedicated test business, with no Meta ad account', async () => {
  const page = await (await p.request.get(`${BASE}/media-buyer?tab=settings`)).text();
  ok(/Skyfly Video Demo \(test\)/.test(page), 'not the demo business');
  ok(!/Verified with Meta/.test(page), 'a Meta account is connected: this check must run without one');
  return `business #${D}`;
});

await step('Integrations (opened from the sidebar) lists Meta Ads Manager with its real state', async () => {
  await p.goto(BASE);
  await Promise.all([p.waitForLoadState('load'), p.click('nav a[href$="/integrations"]')]);
  ok(/\/integrations$/.test(p.url()), `sidebar went to ${p.url()}`);
  const card = p.locator('[data-integration="meta-ads"]');
  ok(await card.count() === 1, 'no Meta Ads Manager entry on Integrations');
  ok(/Meta Ads Manager/.test(await card.innerText()), 'entry not labelled Meta Ads Manager');
  const state = await card.getAttribute('data-meta-state'); loginOn = (await card.getAttribute('data-meta-login')) === 'on';
  ok(state === 'not_connected', `state ${state} (the demo business has no account)`);
  await p.screenshot({ path: path.join(OUT, '1-integrations.png'), fullPage: true });
  Object.assign(evidence, { integrationsState: state, facebookLoginOnServer: loginOn, cardText: (await card.innerText()).replace(/\s+/g, ' ').trim() });
  return `state ${state}; Facebook Login on the server: ${loginOn ? 'on' : 'off'}`;
});

await step('the Meta Ads Manager entry opens AI Media Buyer → Advertising Settings at the connection section', async () => {
  await Promise.all([p.waitForLoadState('load'), p.click('[data-integration="meta-ads"]')]);
  ok(/\/media-buyer\?tab=settings#meta-connection$/.test(p.url()), `went to ${p.url()}`);
  ok(await p.locator('#meta-connection').isVisible(), 'connection section not visible');
  const btn = p.locator('[data-fb-start]');
  ok(await btn.count() === 1, 'no Connect with Facebook button');
  const disabled = await btn.isDisabled();
  ok(disabled === !loginOn, `button ${disabled ? 'disabled' : 'enabled'} but Facebook Login is ${loginOn ? 'on' : 'off'}`);
  if (!loginOn) evidence.offMessage = (await p.locator('[data-fb-off]').innerText()).trim();
  ok(await p.locator('form[action$="/media-buyer/connect"] input[name=token]').count() === 1, 'no System User token form');
  await p.locator('#meta-connection').screenshot({ path: path.join(OUT, '2-advertising-settings.png') });
  return `Connect with Facebook ${disabled ? `disabled: "${evidence.offMessage}"` : 'enabled'}; System User token form present`;
});

await step('Connect with Facebook: the server starts the official Meta OAuth dialog, or says exactly why it cannot', async () => {
  const r = await p.request.post(`${BASE}/media-buyer/connect/facebook`, { form: { _csrf: await csrfOf(p, `${BASE}/media-buyer?tab=settings`) }, maxRedirects: 0 });
  if (!loginOn) {
    const body = await r.text();
    ok(r.status() === 409 && /Facebook Login is not set up on the server yet \(missing [A-Z_, ]+\)/.test(body), `HTTP ${r.status()}`);
    evidence.startRefusal = /Facebook Login is not set up on the server yet \(missing [A-Z_, ]+\)/.exec(body)[0];
    return `HTTP 409: ${evidence.startRefusal}`;
  }
  ok(r.status() === 303, `HTTP ${r.status()}`);
  const u = new URL(r.headers().location);
  ok(u.origin === 'https://www.facebook.com' && /^\/v\d+\.\d+\/dialog\/oauth$/.test(u.pathname), `dialog ${u.origin}${u.pathname}`);
  ok(u.searchParams.get('redirect_uri') === `${SKYFLY}/meta/oauth/callback`, `redirect_uri ${u.searchParams.get('redirect_uri')}`);
  ok(/^\d{6,20}$/.test(u.searchParams.get('client_id') ?? ''), 'no app id');
  ok((u.searchParams.get('state') ?? '').length >= 20, 'no state');
  const scopes = u.searchParams.get('scope'); const cfg = u.searchParams.get('config_id');
  ok(cfg || /ads_read/.test(scopes ?? ''), 'neither config_id nor advertising scopes');
  evidence.dialog = { path: u.pathname, redirect_uri: u.searchParams.get('redirect_uri'), app_id: u.searchParams.get('client_id'), scope: scopes, config_id: cfg ? 'set' : null };
  return `303 → ${u.origin}${u.pathname}, redirect ${u.searchParams.get('redirect_uri')}, ${cfg ? 'Login for Business configuration' : `scopes ${scopes}`}`;
});

await step('the OAuth callback refuses a forged or cancelled return (nothing stored)', async () => {
  const forged = await p.request.get(`${SKYFLY}/meta/oauth/callback?state=${'f'.repeat(32)}&code=forged`, { maxRedirects: 0 });
  ok(forged.status() === 400 && /expired or was not started from your account/.test(await forged.text()), `forged: HTTP ${forged.status()}`);
  const none = await p.request.get(`${SKYFLY}/meta/oauth/callback?error=access_denied`, { maxRedirects: 0 });
  ok(none.status() === 400, `no state: HTTP ${none.status()}`);
  return 'HTTP 400 for a forged state and for a return without state';
});

await step('Cloudy\'s Command Center describes the Meta connection accurately (where, and whether Facebook sign-in works)', async () => {
  const page = await (await p.request.get(`${BASE}/cloudy`)).text();
  const row = /<tr data-connector="meta_ads" data-connector-status="([a-z_]+)">([\s\S]*?)<\/tr>/.exec(page);
  ok(row, 'no Meta Ads Manager row');
  const text = row[2].replace(/<[^>]+>/g, ' ').replace(/&#34;|&quot;/g, '"').replace(/&#39;/g, "'").replace(/\s+/g, ' ').trim();
  ok(row[1] === 'not_connected', `status ${row[1]}`);
  ok(/AI Media Buyer → Advertising Settings/.test(text), `detail: ${text}`);
  ok(loginOn ? /Connect with Facebook/.test(text) : /Facebook sign-in is not available yet .*System User token/.test(text), `detail: ${text}`);
  evidence.cloudy = text;
  return text.slice(0, 260);
});

await step('another business\'s owner cannot see or use this business\'s Meta connection', async () => {
  const { p: other } = await signIn('e2e-iso-new@skyfly.invalid');
  const codes = [];
  for (const u of [`${BASE}/integrations`, `${BASE}/media-buyer?tab=settings`, `${BASE}/cloudy`]) codes.push((await other.request.get(u, { maxRedirects: 0 })).status());
  const tok = await csrfOf(other, `${SKYFLY}/`);
  for (const u of [`${BASE}/media-buyer/connect/facebook`, `${BASE}/media-buyer/connect/facebook/refresh`, `${BASE}/media-buyer/connect`]) {
    codes.push((await other.request.post(u, { form: { _csrf: tok, ad_account_id: 'act_123456789', token: 'x' }, maxRedirects: 0 })).status());
  }
  ok(codes.every((c) => [302, 403, 404].includes(c)) && !codes.includes(200) && !codes.includes(303), `codes ${codes.join(',')}`);
  for (const u of [`${BASE}/integrations`]) { const r = await other.request.get(u); ok(!/Skyfly Video Demo/.test(await r.text()), 'demo business shown to another owner'); }
  evidence.isolation = codes;
  return `refused: HTTP ${[...new Set(codes)].join('/')} for ${codes.length} requests`;
});

await writeFile(path.join(OUT, 'evidence.json'), JSON.stringify(evidence, null, 1));
await browser.close();
console.log(failed ? `${failed} check(s) FAILED` : 'All checks passed');
process.exit(failed ? 1 : 0);
