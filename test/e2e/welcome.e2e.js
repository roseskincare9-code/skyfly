// Browser check of the new-customer journey on a phone (iPhone 13) and a desktop: registration → guided setup
// (business, goals, Cloudy, AI team, tools, plan) → dashboard. Every step fits the phone screen without sideways
// scrolling, the answers are saved, and the dashboard stops prompting once setup is finished. Local server and
// test database only.   node --env-file=.env.test test/e2e/welcome.e2e.js
import { spawn } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { chromium, devices } from 'playwright-core';
import { createPool } from '../../src/db.js';
import { resetDatabase, testDatabaseUrl, openClientSignup } from '../helpers.js';
import { signUpInBrowser } from './signup.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const shots = path.join(root, 'test/e2e/screenshots/welcome');
mkdirSync(shots, { recursive: true });
const DASH = 'http://localhost:3117';

const pool = createPool(testDatabaseUrl(), false);
await resetDatabase(pool);
const server = spawn('node', ['src/server.js'], {
  cwd: root,
  env: {
    ...process.env, PORT: '3117', NODE_ENV: 'development', DATABASE_URL: testDatabaseUrl(), SESSION_SECRET: 'e2e-secret-welcome',
    ALLOW_SIGNUP: 'first', AUTO_SETUP_LAROSE: 'false', ALLOWED_ORIGINS: '', PUBLIC_BASE_URL: DASH, SKYFLY_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
    OPENAI_API_KEY: '', ANTHROPIC_API_KEY: '', PAYSTACK_SECRET_KEY: '',
  },
  stdio: ['ignore', 'inherit', 'inherit'],
});
for (let i = 0; i < 50; i += 1) {
  try { if ((await fetch(`${DASH}/healthz`)).ok) break; } catch { /* starting */ }
  await new Promise((r) => setTimeout(r, 200));
}

const browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
let failed = 0;
const step = async (name, fn) => { try { await fn(); console.log(`  ✓ ${name}`); } catch (err) { failed += 1; console.log(`  ✗ ${name}: ${err.message.split('\n')[0]}`); } };
const fits = async (p, name) => {
  const w = await p.evaluate(() => document.documentElement.scrollWidth);
  const vw = p.viewportSize().width;
  assert.ok(w <= vw, `${name}: page is ${w}px wide on a ${vw}px screen (sideways scrolling)`);
};
const next = (p) => Promise.all([p.waitForLoadState('load'), p.click('.wz-next')]);

try {
  // The platform owner's account (first sign-up), then public business registration is opened.
  const founder = await (await browser.newContext()).newPage();
  await signUpInBrowser(founder, DASH, { name: 'Founder', email: 'founder@skyfly.test', password: 'correct-horse-battery' });
  await openClientSignup(pool);

  for (const [size, ctxOpts] of [['phone', { ...devices['iPhone 13'] }], ['desktop', { viewport: { width: 1280, height: 860 } }]]) {
    const p = await (await browser.newContext(ctxOpts)).newPage();
    const biz = `Glow ${size} (test)`;
    let id;
    await step(`${size}: registration takes the new owner straight to the guided setup`, async () => {
      await signUpInBrowser(p, DASH, { name: `Ada ${size}`, email: `ada-${size}@glow.test`, password: 'correct-horse-battery', business: biz });
      assert.match(p.url(), /\/businesses\/\d+\/welcome$/);
      id = p.url().match(/\/businesses\/(\d+)/)[1];
      assert.match(await p.textContent('[data-progress]'), /Step 1 of 7/);
      await fits(p, 'step 1'); await p.screenshot({ path: path.join(shots, `${size}-1-business.png`), fullPage: true });
    });
    await step(`${size}: business type, category and location (an error keeps the answers)`, async () => {
      await p.check('input[name=business_type][value=products]');
      await p.selectOption('#industry', 'Beauty and skincare');
      await p.fill('#location', 'Lagos, Nigeria');
      await p.fill('#website', 'not a website');
      await next(p);
      assert.match(await p.textContent('[data-error]'), /website address/);
      assert.equal(await p.inputValue('#location'), 'Lagos, Nigeria');
      await p.fill('#website', 'glow.ng');
      await next(p);
      assert.match(p.url(), /step=goals/);
    });
    await step(`${size}: goals and challenges`, async () => {
      await fits(p, 'step 2');
      await p.check('input[name=goals][value=online_sales]');
      await p.check('input[name=challenges][value=ads_cost]');
      await p.screenshot({ path: path.join(shots, `${size}-2-goals.png`), fullPage: true });
      await next(p);
      assert.match(p.url(), /step=cloudy/);
    });
    await step(`${size}: Cloudy step says honestly that the AI is off here, shows what is missing, and continues`, async () => {
      await fits(p, 'step 3');
      assert.equal(await p.locator('[data-ai-off]').count(), 1);
      assert.doesNotMatch(await p.textContent('[data-cloudy-missing]'), /category/);
      await next(p);
      assert.match(p.url(), /step=team/);
    });
    await step(`${size}: the AI team is introduced and activated at "prepare"`, async () => {
      await fits(p, 'step 4');
      assert.ok(await p.locator('[data-agent]').count() >= 5);
      await p.check('input[name=level][value=prepare]');
      await p.screenshot({ path: path.join(shots, `${size}-4-team.png`), fullPage: true });
      await next(p);
      assert.match(p.url(), /step=connect/);
    });
    await step(`${size}: tools checklist with real states`, async () => {
      await fits(p, 'step 5');
      assert.equal(await p.getAttribute('[data-check="products"]', 'data-done'), 'false');
      assert.equal(await p.getAttribute('[data-check="meta"]', 'data-done'), 'false');
      await next(p);
      assert.match(p.url(), /step=plan/);
    });
    await step(`${size}: plans and trial shown; no payment button while online payment is off`, async () => {
      await fits(p, 'step 6');
      assert.match(await p.textContent('[data-sub-state]'), /free trial/);
      assert.equal(await p.locator('[data-pay]').count(), 0);
      assert.equal(await p.locator('[data-billing-off]').count(), 1);
      await p.screenshot({ path: path.join(shots, `${size}-6-plan.png`), fullPage: true });
      await next(p);
      assert.match(p.url(), /step=done/);
    });
    await step(`${size}: finish → dashboard confirms, no longer prompts, saved answers are in the profile`, async () => {
      await fits(p, 'step 7');
      await Promise.all([p.waitForLoadState('load'), p.click('[data-finish]')]);
      assert.match(p.url(), new RegExp(`/businesses/${id}\\?welcome=done$`));
      assert.equal(await p.locator('[data-welcome-done]').count(), 1);
      assert.equal(await p.locator('[data-welcome-card]').count(), 0);
      await fits(p, 'dashboard'); await p.screenshot({ path: path.join(shots, `${size}-7-dashboard.png`), fullPage: true });
      const { rows: [r] } = await pool.query('SELECT o.business_type, o.completed_at IS NOT NULL AS done, a.industry, a.business_location FROM business_onboarding o JOIN ad_profiles a USING (business_id) WHERE business_id = $1', [id]);
      assert.deepEqual(r, { business_type: 'products', done: true, industry: 'Beauty and skincare', business_location: 'Lagos, Nigeria' });
    });
  }
} finally {
  await browser.close();
  server.kill();
  await pool.end();
}
console.log(failed ? `${failed} check(s) failed` : 'All welcome checks passed');
process.exit(failed ? 1 : 0);
