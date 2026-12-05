// Live check of Claudia (campaign strategy) on the deployed Skyfly: signs in as the owner of the demo TEST business
// (never a customer's business), runs the inspection (no AI), builds or updates ONE strategy (one AI call), waits
// for it and checks the page: readiness, sections, evidence labels. Then checks that another test business's owner
// cannot open it. Prints counts only. Changes nothing in Meta; nothing is approved or built.
//   SKYFLY_URL=… SKYFLY_OWNER_PASSWORD=… node test/e2e/live-strategy.e2e.js
import { chromium } from 'playwright-core';

const SKYFLY = (process.env.SKYFLY_URL || '').replace(/\/+$/, '');
if (!/^https:\/\/[a-z0-9-]+\.onrender\.com$|^https:\/\/getskyfly\.com$|^http:\/\/localhost:\d+$/.test(SKYFLY)) throw new Error('Set SKYFLY_URL');
if (!process.env.SKYFLY_OWNER_PASSWORD) throw new Error('No live-test sign-in: run this through the "Live Buyer Research" workflow');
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
let p; let mb; let url;
await step('sign in as the demo test business owner', async () => {
  p = await signIn('e2e-owner-a@skyfly.invalid');
  const own = p.url().match(/\/businesses\/(\d+)/)?.[1];
  ok(own, 'no business after sign-in');
  mb = `${SKYFLY}/businesses/${own}/media-buyer`;
  return `business #${own}`;
});
await step('Claudia tab and the inspection (no AI)', async () => {
  await p.goto(`${mb}?tab=strategy&inspect=1`);
  ok(await p.locator('[data-strategy-form]').count(), 'no strategy form');
  ok(!(await p.locator('[data-strategy-off]').count()), 'switched off (no AI key)');
  const n = {}; for (const st of ['ok', 'warning', 'missing', 'needs_connection']) n[st] = await p.locator(`[data-inspection] [data-check-status="${st}"]`).count();
  ok(n.ok + n.warning + n.missing + n.needs_connection > 0, 'no inspection');
  return `${(await p.locator('[data-claudia-engine]').textContent()).trim().slice(0, 60)} · inspection ${JSON.stringify(n)}`;
});
await step('build (or update) one strategy', async () => {
  await p.goto(`${mb}?tab=strategy`);
  const existing = await p.locator('[data-strategy-row] a').first().getAttribute('href').catch(() => null);
  if (existing) { await p.goto(`${SKYFLY}${existing}`); await Promise.all([p.waitForLoadState('load'), p.click('[data-update]')]); }
  else { await p.fill('#st-f', 'Live check: first strategy'); await Promise.all([p.waitForLoadState('load'), p.click('[data-strategy-start]')]); }
  url = p.url();
  ok(/\/strategy\/\d+$/.test(url), `not on a strategy page: ${url.replace(SKYFLY, '')} ${(await p.locator('.error').first().textContent().catch(() => '')) ?? ''}`);
  return `${existing ? 'updated' : 'created'} ${url.replace(SKYFLY, '')}`;
});
await step('the strategy finishes with readiness, campaigns, briefs and evidence labels', async () => {
  let status = 'running';
  for (let i = 0; i < 50 && status === 'running'; i += 1) { await p.waitForTimeout(6000); await p.goto(url); status = await p.locator('main[data-strategy]').getAttribute('data-status'); }
  if (status !== 'ok') throw new Error(`status ${status}: ${(await p.locator('[data-failed]').textContent().catch(() => '')) || ''}`.trim());
  const count = (sel) => p.locator(sel).count();
  for (const s of ['[data-summary]', '[data-understanding]', '[data-segments]', '[data-campaigns]', '[data-briefs]', '[data-kpis]', '[data-inspection]']) ok(await count(s), `missing section ${s}`);
  const readiness = await p.locator('[data-readiness]').getAttribute('data-readiness');
  const ev = {}; for (const e of ['buyer_quality', 'audience_verified_in_meta', 'research_verified', 'research_unverified', 'own_data', 'estimate', 'hypothesis']) { const c = await count(`[data-evidence="${e}"]`); if (c) ev[e] = c; }
  const version = (await p.locator('h1').textContent()).match(/version (\d+)/)?.[1];
  return `version ${version} · readiness ${readiness} · ${await count('[data-campaign-role]')} campaign(s) · ${await count('[data-brief]')} brief(s) · evidence ${JSON.stringify(ev)}`;
});
await step('another business owner cannot open this strategy', async () => {
  const b = await signIn('e2e-owner-b@skyfly.invalid');
  const own = b.url().match(/\/businesses\/(\d+)/)?.[1];
  ok(own && !url.includes(`/businesses/${own}/`), 'owner B landed in the same business');
  const id = url.match(/(\d+)$/)[1];
  const r1 = await b.goto(url); const r2 = await b.goto(`${SKYFLY}/businesses/${own}/media-buyer/strategy/${id}`);
  ok([403, 404].includes(r1.status()) && r2.status() === 404, `got ${r1.status()} / ${r2.status()}`);
  return `${r1.status()} in A's workspace, ${r2.status()} through B's own`;
});
await browser.close();
console.log(failed ? `\n${failed} check(s) FAILED` : '\nLive Claudia strategy check passed');
process.exit(failed ? 1 : 0);
