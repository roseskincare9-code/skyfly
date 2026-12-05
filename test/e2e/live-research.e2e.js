// Live check of Cloudy's Buyer Research on the deployed Skyfly: signs in as the owner of the demo TEST business
// (never a customer's business), starts ONE research run (real OpenAI web search, a few searches), waits for it
// and checks the report: sections present, sources found, evidence labels shown. Prints counts only.
// Costs one research run. Changes nothing in Meta.
//   SKYFLY_URL=… SKYFLY_OWNER_PASSWORD=… QUESTION=… MARKETS=… node test/e2e/live-research.e2e.js
import { chromium } from 'playwright-core';

const SKYFLY = (process.env.SKYFLY_URL || '').replace(/\/+$/, '');
if (!/^https:\/\/[a-z0-9-]+\.onrender\.com$|^https:\/\/getskyfly\.com$|^http:\/\/localhost:\d+$/.test(SKYFLY)) throw new Error('Set SKYFLY_URL');
if (!process.env.SKYFLY_OWNER_PASSWORD) throw new Error('No live-test sign-in: run this through the "Live Buyer Research" workflow');
const QUESTION = (process.env.QUESTION || 'Research this product and find the people most likely to buy it.').slice(0, 500);
const MARKETS = (process.env.MARKETS || '').slice(0, 200);
let failed = 0;
const step = async (name, fn) => { try { const i = await fn(); console.log(`PASS  ${name}${i ? ` — ${i}` : ''}`); } catch (e) { failed += 1; console.log(`FAIL  ${name} — ${String(e.message).split('\n')[0].slice(0, 400)}`); } };
const ok = (c, m) => { if (!c) throw new Error(m); };

const browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
const p = await (await browser.newContext()).newPage();
let mb; let url;
await step('sign in as the demo test business owner', async () => {
  await p.goto(`${SKYFLY}/login`);
  await p.fill('#email', 'e2e-owner-a@skyfly.invalid'); await p.fill('#password', process.env.SKYFLY_OWNER_PASSWORD);
  await Promise.all([p.waitForLoadState('load'), p.click('main button[type=submit]')]);
  const own = p.url().match(/\/businesses\/(\d+)/)?.[1];
  ok(own, 'no business after sign-in');
  mb = `${SKYFLY}/businesses/${own}/media-buyer`;
  return `business #${own}`;
});
await step('Buyer Research tab is there and switched on', async () => {
  await p.goto(`${mb}?tab=research`);
  ok(await p.locator('[data-research-form]').count(), 'no research form');
  ok(!(await p.locator('[data-research-off]').count()), 'research is switched off (no OpenAI key)');
  return 'form shown';
});
await step('start one research run', async () => {
  await p.fill('#rs-q', QUESTION); if (MARKETS) await p.fill('#rs-m', MARKETS);
  await Promise.all([p.waitForLoadState('load'), p.click('[data-research-start]')]);
  url = p.url();
  ok(/\/research\/\d+$/.test(url), `not on a research page: ${url.replace(SKYFLY, '')} ${(await p.locator('.error').first().textContent().catch(() => '')) ?? ''}`);
  return url.replace(SKYFLY, '');
});
await step('the research finishes with a grounded report', async () => {
  let status = 'running';
  for (let i = 0; i < 60 && status === 'running'; i += 1) { await p.waitForTimeout(6000); await p.goto(url); status = await p.locator('main[data-research]').getAttribute('data-status'); }
  if (status !== 'ok') throw new Error(`status ${status}: ${(await p.locator('[data-failed]').textContent().catch(() => '')) || ''}`.trim());
  const count = (sel) => p.locator(sel).count();
  const n = { sources: await count('[data-sources] li'), verified: await count('[data-evidence="verified_source"]'), own: await count('[data-evidence="own_data"]'),
    estimate: await count('[data-evidence="estimate"]'), hypothesis: await count('[data-evidence="hypothesis"]'), competitors: await count('[data-competitor]'), tiers: await count('[data-tier]') };
  for (const s of ['[data-summary]', '[data-profiles]', '[data-intent]', '[data-demand]', '[data-competitors]', '[data-audiences]', '[data-acquisition]']) ok(await count(s), `missing section ${s}`);
  ok(n.sources > 0, 'no web sources found');
  const meta = (await p.locator('main p.muted').first().textContent()) ?? '';
  return `${n.sources} sources · findings: ${n.verified} verified, ${n.own} own data, ${n.estimate} estimates, ${n.hypothesis} hypotheses · ${n.competitors} competitors · ${n.tiers} intent signals · ${meta.match(/\d+ web search\(es\)/)?.[0] ?? ''}`;
});
await browser.close();
console.log(failed ? `\n${failed} check(s) FAILED` : '\nLive Buyer Research check passed');
process.exit(failed ? 1 : 0);
