// Live check of the guided setup (/welcome) on the deployed Skyfly, on a phone-sized screen, in the dedicated demo
// business "Skyfly Video Demo (test)" (its restricted live-test owner). Public registration is closed in production,
// so the journey starts at the setup itself: business, goals, ONE short message to Cloudy (the real AI onboarding),
// AI team, tools checklist, plan, finish → dashboard. Another test business's owner must be refused. Nothing is
// paid, sent, connected or launched.
//   SKYFLY_URL=https://getskyfly.com SKYFLY_OWNER_PASSWORD=… OUT=dir node test/e2e/live-welcome.e2e.js
import { chromium, devices } from 'playwright-core';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

const SKYFLY = (process.env.SKYFLY_URL || '').replace(/\/+$/, '');
if (!/^https:\/\/[a-z0-9-]+\.onrender\.com$|^https:\/\/getskyfly\.com$|^http:\/\/localhost:\d+$/.test(SKYFLY)) throw new Error('Set SKYFLY_URL');
const PASSWORD = process.env.SKYFLY_OWNER_PASSWORD;
if (!PASSWORD) throw new Error('No live-test sign-in: run this through the "Live onboarding (guided setup) check" workflow');
const OUT = process.env.OUT || 'welcome-evidence';
await mkdir(OUT, { recursive: true });
let failed = 0; const evidence = {};
const step = async (name, fn) => { try { const i = await fn(); console.log(`PASS  ${name}${i ? ` — ${i}` : ''}`); } catch (e) { failed += 1; console.log(`FAIL  ${name} — ${String(e.message).split('\n')[0].slice(0, 400)}`); } };
const ok = (c, m) => { if (!c) throw new Error(m); };

const browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
async function signIn(email, ctxOpts = { viewport: { width: 1280, height: 900 } }) {
  const p = await (await browser.newContext(ctxOpts)).newPage();
  await p.goto(`${SKYFLY}/login`);
  await p.fill('#email', email); await p.fill('#password', PASSWORD);
  await Promise.all([p.waitForLoadState('load'), p.click('main button[type=submit]')]);
  ok(!p.url().endsWith('/login'), `sign-in refused for ${email}`);
  return { p, own: p.url().match(/\/businesses\/(\d+)/)?.[1] ?? null };
}
const { p, own: D } = await signIn('e2e-video-owner@skyfly.invalid', { ...devices['iPhone 13'] });
ok(D, 'the demo owner has no business');
const WB = `${SKYFLY}/businesses/${D}/welcome`;
const fits = async (name) => { const w = await p.evaluate(() => document.documentElement.scrollWidth); ok(w <= p.viewportSize().width, `${name}: ${w}px wide on a ${p.viewportSize().width}px phone`); };
const next = () => Promise.all([p.waitForLoadState('load'), p.click('.wz-next')]);
const shot = (n) => p.screenshot({ path: path.join(OUT, `${n}.png`), fullPage: true });

await step('the demo business is the dedicated test business', async () => {
  await p.goto(WB);
  ok(/Skyfly Video Demo \(test\)/.test(await p.content()), 'not the demo business');
  ok(await p.locator('[data-welcome]').count() === 1, `no guided setup (HTTP page ${p.url()})`);
  return `business #${D}`;
});
await step('step 1 on a phone: business type, category, location (validation keeps the answers)', async () => {
  await p.goto(`${WB}?step=business`); await fits('step 1');
  await p.check('input[name=business_type][value=products]');
  await p.selectOption('#industry', 'Beauty and skincare');
  await p.fill('#location', 'Lagos, Nigeria'); await p.fill('#website', 'not a website');
  await next();
  ok(/website address/.test(await p.textContent('[data-error]')), 'invalid website accepted');
  ok(await p.inputValue('#location') === 'Lagos, Nigeria', 'answers lost');
  await p.fill('#website', 'getskyfly.com'); await shot('1-business'); await next();
  ok(/step=goals/.test(p.url()), `went to ${p.url()}`);
});
await step('step 2: goals and challenges', async () => {
  await fits('step 2');
  await p.check('input[name=goals][value=online_sales]'); await p.check('input[name=challenges][value=ads_cost]');
  await next(); ok(/step=cloudy/.test(p.url()), `went to ${p.url()}`);
});
await step('step 3: Cloudy\'s real AI onboarding answers one message and saves facts to the profile', async () => {
  await fits('step 3');
  ok(await p.locator('[data-ai-off]').count() === 0, 'the AI is off in production');
  const before = await p.locator('.wz-msg').count();
  await p.fill('#message', 'Synthetic test business. We sell a demo glow serum for 12500 naira to women aged 25 to 40 in Lagos and Abuja; customers pay on delivery.');
  await Promise.all([p.waitForLoadState('load', { timeout: 90000 }), p.click('form[data-form=cloudy] button[type=submit]')]);
  const after = await p.locator('.wz-msg').count();
  ok(after >= before + 2, `no reply from Cloudy (${before} → ${after} messages)${await p.locator('[data-error]').count() ? `: ${await p.textContent('[data-error]')}` : ''}`);
  const reply = (await p.locator('.wz-msg.ai').last().innerText()).trim();
  evidence.cloudyReply = reply.slice(0, 400);
  await shot('3-cloudy'); await next(); ok(/step=team/.test(p.url()), `went to ${p.url()}`);
  return `reply: "${reply.slice(0, 160)}…"`;
});
// If the Cloudy step failed, move on from it so the remaining steps are still checked on their own.
if (!/step=team/.test(p.url())) { await p.goto(`${WB}?step=cloudy`); await next(); }
await step('step 4: AI team introduced; Cloudy set to "prepare drafts for my approval"', async () => {
  await fits('step 4');
  const n = await p.locator('[data-agent]').count(); ok(n >= 5, `${n} agents`);
  await p.check('input[name=level][value=prepare]'); await shot('4-team'); await next();
  ok(/step=connect/.test(p.url()), `went to ${p.url()}`);
  return `${n} agents`;
});
await step('step 5: tools checklist shows real states', async () => {
  await fits('step 5');
  const states = await p.$$eval('[data-check]', (els) => els.map((e) => `${e.dataset.check}:${e.dataset.done}`));
  ok(states.includes('meta:false'), `Meta should be not connected in the demo business (${states.join(', ')})`);
  evidence.checklist = states; await shot('5-tools'); await next();
  ok(/step=plan/.test(p.url()), `went to ${p.url()}`);
  return states.join(', ');
});
await step('step 6: plan step shows the account state; no payment is offered while online payment is not open', async () => {
  await fits('step 6');
  const state = (await p.textContent('[data-sub-state]')).trim();
  evidence.planState = state;
  ok(await p.locator('[data-plan-option]').count() === 2, 'plans not shown');
  ok(await p.locator('[data-pay]').count() === 0, 'a payment button is offered');
  await shot('6-plan'); await next(); ok(/step=done/.test(p.url()), `went to ${p.url()}`);
  return state;
});
await step('finish → dashboard confirms setup and stops prompting', async () => {
  await fits('step 7');
  await Promise.all([p.waitForLoadState('load'), p.click('[data-finish]')]);
  ok(/\?welcome=done$/.test(p.url()), `went to ${p.url()}`);
  ok(await p.locator('[data-welcome-done]').count() === 1, 'no confirmation');
  ok(await p.locator('[data-welcome-card]').count() === 0, 'still prompting');
  await fits('dashboard'); await shot('7-dashboard');
});
await step('the AI Media Buyer does not ask again what setup already saved', async () => {
  const page = await (await p.request.get(`${SKYFLY}/businesses/${D}/media-buyer?tab=settings`)).text();
  ok(/id="industry"[^>]*value="Beauty and skincare"/.test(page), 'category not in the advertising profile');
  ok(/id="business_location"[^>]*value="Lagos, Nigeria"/.test(page), 'location not in the advertising profile');
});
await step('another business\'s owner cannot open or change this business\'s setup', async () => {
  const { p: other } = await signIn('e2e-iso-new@skyfly.invalid');
  const codes = [(await other.request.get(WB, { maxRedirects: 0 })).status()];
  const tok = /name="_csrf" value="([^"]+)"/.exec(await (await other.request.get(`${SKYFLY}/`)).text())?.[1] ?? '';
  for (const s of ['business', 'goals', 'team', 'finish', 'cloudy/message']) codes.push((await other.request.post(`${WB}/${s}`, { form: { _csrf: tok, business_type: 'services', industry: 'Other', industry_other: 'x', location: 'x', goals: 'leads', level: 'read', message: 'x' }, maxRedirects: 0 })).status());
  ok(codes.every((c) => c === 404 || c === 403), `codes ${codes.join(',')}`);
  return `refused: HTTP ${[...new Set(codes)].join('/')} for ${codes.length} requests`;
});

await writeFile(path.join(OUT, 'evidence.json'), JSON.stringify(evidence, null, 1));
await browser.close();
console.log(failed ? `${failed} check(s) FAILED` : 'All checks passed');
process.exit(failed ? 1 : 0);
