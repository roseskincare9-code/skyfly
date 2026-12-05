// Live check of Audience Intelligence on the deployed Skyfly: signs in as the owner of the demo TEST business
// (never a customer's business), builds ONE audience plan (one OpenAI call, no web search), waits for it and
// checks the page: sections, evidence labels, the Meta-connection state. Then checks that another test business's
// owner cannot open the plan. Prints counts only. Changes nothing in Meta.
//   SKYFLY_URL=… SKYFLY_OWNER_PASSWORD=… node test/e2e/live-audiences.e2e.js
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
await step('Audience Intelligence tab is there and switched on', async () => {
  await p.goto(`${mb}?tab=audiences`);
  ok(await p.locator('[data-audience-form]').count(), 'no audience form');
  ok(!(await p.locator('[data-audiences-off]').count()), 'switched off (no OpenAI key)');
  const existing = await p.locator('[data-audience-row]').first().locator('a').getAttribute('href').catch(() => null);
  return existing ? `existing plan ${existing.replace(/.*\//, '#')}` : 'no plan yet';
});
await step('build (or update) one audience plan', async () => {
  const existing = await p.locator('[data-audience-row] a').first().getAttribute('href').catch(() => null);
  if (existing) { await p.goto(`${SKYFLY}${existing}`); await Promise.all([p.waitForLoadState('load'), p.click('[data-update]')]); } // update in place, no duplicate
  else { await p.fill('#au-f', 'Live check: first audience plan'); await Promise.all([p.waitForLoadState('load'), p.click('[data-audience-start]')]); }
  url = p.url();
  ok(/\/audiences\/\d+$/.test(url), `not on a plan page: ${url.replace(SKYFLY, '')} ${(await p.locator('.error').first().textContent().catch(() => '')) ?? ''}`);
  return `${existing ? 'updated' : 'created'} ${url.replace(SKYFLY, '')}`;
});
await step('the plan finishes, labelled and Meta-checked (or marked as needing a connection)', async () => {
  let status = 'running';
  for (let i = 0; i < 50 && status === 'running'; i += 1) { await p.waitForTimeout(6000); await p.goto(url); status = await p.locator('main[data-audiences]').getAttribute('data-status'); }
  if (status !== 'ok') throw new Error(`status ${status}: ${(await p.locator('[data-failed]').textContent().catch(() => '')) || ''}`.trim());
  const count = (sel) => p.locator(sel).count();
  for (const s of ['[data-summary]', '[data-meta-check]', '[data-audience-table]', '[data-exclusions]', '[data-test-structure]', '[data-first-party]']) ok(await count(s), `missing section ${s}`);
  const connected = await p.locator('main[data-audiences]').getAttribute('data-connected');
  const ev = {}; for (const e of ['buyer_quality', 'research_verified', 'research_unverified', 'estimate', 'hypothesis']) ev[e] = await count(`[data-evidence="${e}"]`);
  const ms = {}; for (const m of ['verified_in_meta', 'partly_in_meta', 'not_found_in_meta', 'available_in_account', 'to_be_created', 'no_meta_terms', 'needs_meta_connection']) ms[m] = await count(`[data-meta-status="${m}"]`);
  const audiences = await count('[data-audience]');
  ok(audiences > 0, 'no audiences');
  if (connected === 'false') ok(await count('[data-meta-disconnected]'), 'disconnected state not explained');
  const version = (await p.locator('h1').textContent()).match(/version (\d+)/)?.[1];
  return `version ${version} · ${audiences} audiences · ${await count('[data-test-adset]')} test ad sets · Meta ${connected === 'true' ? 'connected' : 'NOT connected'} · evidence ${JSON.stringify(ev)} · Meta status ${JSON.stringify(Object.fromEntries(Object.entries(ms).filter(([, v]) => v)))}`;
});
await step('another business owner cannot open this plan', async () => {
  const b = await signIn('e2e-owner-b@skyfly.invalid');
  const own = b.url().match(/\/businesses\/(\d+)/)?.[1];
  ok(own && !url.includes(`/businesses/${own}/`), 'owner B landed in the same business');
  const id = url.match(/(\d+)$/)[1];
  const r1 = await b.goto(url); const r2 = await b.goto(`${SKYFLY}/businesses/${own}/media-buyer/audiences/${id}`);
  ok([403, 404].includes(r1.status()) && r2.status() === 404, `got ${r1.status()} / ${r2.status()}`);
  return `${r1.status()} in A's workspace, ${r2.status()} through B's own`;
});
await browser.close();
console.log(failed ? `\n${failed} check(s) FAILED` : '\nLive Audience Intelligence check passed');
process.exit(failed ? 1 : 0);
