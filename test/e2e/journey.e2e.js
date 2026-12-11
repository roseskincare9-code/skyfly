// The complete new-customer journey, in a real browser, on an Android phone (Pixel 7), an iPhone-size phone
// (iPhone 13) and a desktop:
//   open Skyfly → register (bot check) → verification email → verify → log in → guided setup (business, goals,
//   Cloudy, the six AI agents, permission level, tools, plan) → Paystack checkout page → dashboard
// plus the unhappy paths: invalid email, duplicate registration, failed bot check, expired verification link,
// password recovery, abandoned onboarding (resumes where it stopped), session persistence and tenant isolation.
//
// LOCAL ONLY: a throwaway database and local stand-ins for Resend (email), Cloudflare Turnstile and Paystack
// (test mode; the "checkout" is the stand-in's page, nothing is charged). This proves Skyfly's side of the
// journey. It does NOT prove delivery by the real Resend / Cloudflare / Paystack: that is the live check.
//   node --env-file=.env.test test/e2e/journey.e2e.js          (E2E_ENGINE=webkit to use WebKit / Safari's engine)
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdirSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { chromium, webkit, devices } from 'playwright-core';
import { createPool } from '../../src/db.js';
import { resetDatabase, testDatabaseUrl, openClientSignup } from '../helpers.js';
import { signUpInBrowser } from './signup.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const shots = path.join(root, 'test/e2e/screenshots/journey');
mkdirSync(shots, { recursive: true });
const DASH = 'http://localhost:3121';
const PASSWORD = 'correct-horse-battery';

// ---- Stand-ins: Resend (/emails), Turnstile (/siteverify: only "pass-token" is human), Paystack (/transaction/initialize).
const mail = [];
const paystackInits = [];
const stand = createServer((req, res) => {
  let body = ''; req.on('data', (c) => { body += c; });
  req.on('end', () => {
    const json = (code, o) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(o)); };
    if (req.url === '/emails') { mail.push(JSON.parse(body)); return json(200, { id: `m${mail.length}` }); }
    if (req.url === '/siteverify') { const ok = new URLSearchParams(body).get('response') === 'pass-token'; return json(200, ok ? { success: true } : { success: false, 'error-codes': ['invalid-input-response'] }); }
    if (req.url === '/transaction/initialize') { const b = JSON.parse(body); paystackInits.push(b); return json(200, { status: true, data: { authorization_url: `https://checkout.paystack.com/standin-${b.reference}`, reference: b.reference } }); }
    return json(404, {});
  });
});
await new Promise((r) => stand.listen(0, r));
const SI = `http://127.0.0.1:${stand.address().port}`;

const pool = createPool(testDatabaseUrl(), false);
await resetDatabase(pool);
const server = spawn('node', ['src/server.js'], {
  cwd: root,
  env: {
    ...process.env, PORT: '3121', NODE_ENV: 'development', DATABASE_URL: testDatabaseUrl(), SESSION_SECRET: 'e2e-secret-journey',
    ALLOW_SIGNUP: 'first', AUTO_SETUP_LAROSE: 'false', ALLOWED_ORIGINS: '', PUBLIC_BASE_URL: DASH, SKYFLY_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
    OPENAI_API_KEY: '', ANTHROPIC_API_KEY: '', RESEND_API_KEY: '', CLOUDFLARE_API_TOKEN: '',
    SKYFLY_NOTIFY_PROVIDER: 'resend', SKYFLY_NOTIFY_API_KEY: 're_test_0123456789abcdef', SKYFLY_NOTIFY_FROM: 'no-reply@skyfly.test', EMAIL_API_BASE: SI,
    TURNSTILE_SITE_KEY: '1x00000000000000000000AA', TURNSTILE_SECRET_KEY: 'test-secret-not-real', TURNSTILE_VERIFY_URL: `${SI}/siteverify`,
    PAYSTACK_SECRET_KEY: 'sk_test_standin0000', PAYSTACK_API_BASE: SI, AUTH_IP_LIMIT: '1000',
  },
  stdio: ['ignore', 'inherit', 'inherit'],
});
for (let i = 0; i < 50; i += 1) {
  try { if ((await fetch(`${DASH}/healthz`)).ok) break; } catch { /* starting */ }
  await new Promise((r) => setTimeout(r, 200));
}

const engine = process.env.E2E_ENGINE === 'webkit' ? webkit : chromium;
const engineName = process.env.E2E_ENGINE === 'webkit' ? 'webkit' : 'chromium';
const browser = await engine.launch(engine === chromium && process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {})
  .catch(async (err) => { server.kill(); stand.close(); await pool.end(); throw err; });
let failed = 0;
// On a failure, the page the browser was on is recorded (address, heading, screenshot) so CI shows what happened.
let current = null;
const step = async (name, fn) => {
  try { await fn(); console.log(`  ✓ ${name}`); } catch (err) {
    failed += 1; console.log(`  ✗ ${name}: ${err.message.split('\n')[0]}`);
    if (current && !current.isClosed()) {
      const where = await current.evaluate(() => `${location.pathname}${location.search} | ${(document.querySelector('h1,h2')?.textContent ?? '').trim().slice(0, 80)} | ${(document.querySelector('.error,.alert,[role=alert]')?.textContent ?? '').trim().slice(0, 120)}`).catch((e) => `unreadable (${e.message.split('\n')[0]})`);
      console.log(`      page: ${where}`);
      await current.screenshot({ path: path.join(shots, `FAILED-${engineName}-${name.replace(/[^a-z0-9]+/gi, '-').slice(0, 60)}.png`), fullPage: true }).catch(() => {});
    }
  }
};
const fits = async (p, name) => {
  const w = await p.evaluate(() => document.documentElement.scrollWidth);
  assert.ok(w <= p.viewportSize().width, `${name}: page is ${w}px wide on a ${p.viewportSize().width}px screen`);
};
// Click, then wait for the page the click leads to. waitForLoadState('load') alone returns at once when the
// current page has already loaded, so (on WebKit especially) checks could run before the form was handled.
const go = async (p, selector) => {
  const navigated = p.waitForEvent('framenavigated', { predicate: (f) => f === p.mainFrame(), timeout: 30000 });
  await p.click(selector);
  await navigated;
  await p.waitForLoadState('load');
};
const next = (p) => go(p, '.wz-next');
// "Two ways to get started": self-service registration and personal help, both visible, side by side on wide
// screens and stacked on phones, never overlapping; the sign-up button follows the real registration state.
const getStarted = async (p, name, open) => {
  const self = p.locator('[data-start-self]'); const help = p.locator('[data-start-assisted]');
  await self.scrollIntoViewIfNeeded();
  assert.ok(await self.isVisible() && await help.isVisible(), `${name}: both options visible`);
  assert.equal((await self.locator('h3').textContent()).trim(), "Create Your Business — It's Free");
  assert.equal((await p.textContent('[data-start-signup]')).trim(), open ? 'Create Your Free Business Account' : 'Free Registration — Opening Soon');
  assert.equal(await p.getAttribute('[data-start-signup]', 'href'), '/signup');
  assert.match(await help.textContent(), /Would you like personal assistance getting started\? Contact our team and we'll help you\./);
  assert.match(await help.locator('a[data-support-whatsapp]').getAttribute('href'), /^https:\/\/wa\.me\/2349049206695\?/);
  const [a, b] = [await self.boundingBox(), await help.boundingBox()];
  const overlap = a.x < b.x + b.width - 0.5 && b.x < a.x + a.width - 0.5 && a.y < b.y + b.height - 0.5 && b.y < a.y + a.height - 0.5;
  assert.ok(!overlap, `${name}: the two options overlap`);
  const vw = p.viewportSize().width;
  for (const box of [a, b]) assert.ok(box.x >= 0 && box.x + box.width <= vw + 0.5, `${name}: option fits the screen`);
  if (vw >= 900) assert.ok(Math.abs(a.y - b.y) < 2, `${name}: side by side on a wide screen`);
  else assert.ok(b.y >= a.y + a.height - 0.5, `${name}: stacked on a phone`);
  await p.screenshot({ path: path.join(shots, `${name.replace(/[^a-z0-9]+/gi, '-')}-full.png`), fullPage: true });
  await p.locator('[data-get-started]').screenshot({ path: path.join(shots, `${name.replace(/[^a-z0-9]+/gi, '-')}-get-started.png`) });
};
// The home page's account links: "Log In" and "Sign Up" are both visible, inside the screen, and overlap nothing
// else in the header, on every screen size and whatever the registration state.
const homeNav = async (p, name) => {
  const boxes = [];
  for (const sel of ['.home-top nav a[href="/pricing"]', '.home-top [data-home-login]', '.home-top [data-home-nav-signup]', '.home-top .auth-brand']) {
    const el = p.locator(sel).first();
    if (!(await el.count())) continue;
    assert.ok(await el.isVisible(), `${name}: ${sel} is visible`);
    boxes.push([sel, await el.boundingBox()]);
  }
  assert.equal(await p.textContent('.home-top [data-home-login]'), 'Log In');
  assert.equal(await p.textContent('.home-top [data-home-nav-signup]'), 'Sign Up');
  const vw = p.viewportSize().width;
  for (const [sel, b] of boxes) assert.ok(b.x >= 0 && b.x + b.width <= vw + 0.5, `${name}: ${sel} fits the screen`);
  for (let i = 0; i < boxes.length; i += 1) for (let j = i + 1; j < boxes.length; j += 1) {
    const [a, b] = [boxes[i][1], boxes[j][1]];
    const overlap = a.x < b.x + b.width - 0.5 && b.x < a.x + a.width - 0.5 && a.y < b.y + b.height - 0.5 && b.y < a.y + a.height - 0.5;
    assert.ok(!overlap, `${name}: ${boxes[i][0]} overlaps ${boxes[j][0]}`);
  }
  assert.equal(await p.locator('a[href^="/admin"]').count(), 0, `${name}: no link to the Super Admin pages`);
  // The hero reads top to bottom (heading, text, buttons), never squeezed into side-by-side columns.
  const [h1, lead, cta] = await Promise.all(['.hero h1', '.hero p.lead', '.hero [data-home-signup]'].map((sel) => p.locator(sel).boundingBox()));
  assert.ok(h1.y + h1.height <= lead.y + 1 && lead.y + lead.height <= cta.y + 1, `${name}: hero heading, text and buttons are stacked`);
};
// The Turnstile widget script is replaced by one that "ticks" the box with the given token (the real widget
// cannot run against a local server). The server still checks the token with the (stand-in) siteverify.
const bot = async (ctx, token) => {
  await ctx.unroute('https://challenges.cloudflare.com/**').catch(() => {});
  await ctx.route('https://challenges.cloudflare.com/**', (route) => route.fulfill({
    contentType: 'application/javascript',
    body: `document.querySelectorAll('.cf-turnstile').forEach((el) => { const i = document.createElement('input'); i.type = 'hidden'; i.name = 'cf-turnstile-response'; i.value = ${JSON.stringify(token)}; el.appendChild(i); el.setAttribute('data-ticked', '1'); });`,
  }));
};
const linkIn = (to, re) => {
  const m = [...mail].reverse().find((x) => JSON.stringify(x.to).includes(to) && re.test(x.subject));
  assert.ok(m, `no "${re}" email to ${to}`);
  return m.text.match(new RegExp(`${DASH.replace(/[.:/]/g, '\\$&')}(/[\\w/-]+)`))[1];
};
const logout = (p) => Promise.all([p.waitForURL((u) => !/\/businesses|\/verify-email|\/account|\/reset-password/.test(u.pathname), { timeout: 15000 }), p.evaluate(() => document.querySelector('form.logout, form[action="/logout"]').submit())]);
const login = async (p, email, password = PASSWORD, { refused = false } = {}) => {
  await p.goto(`${DASH}/login`);
  await p.fill('#email', email); await p.fill('#password', password);
  // Wait for the sign-in post itself to be answered (a bare "load" wait can return before the post starts),
  // then, when it should succeed, for the browser to leave /login.
  const answered = p.waitForResponse((r) => new URL(r.url()).pathname === '/login' && r.request().method() === 'POST', { timeout: 15000 });
  // The page the post leads to (a refused sign-in answers with the sign-in page again): waiting for "load" alone
  // returned at once on the old page, so a following check or navigation could race it (seen on WebKit).
  const navigated = p.waitForEvent('framenavigated', { predicate: (f) => f === p.mainFrame(), timeout: 15000 });
  await Promise.all([answered, p.click('form button[type=submit]')]);
  await navigated;
  await p.waitForLoadState('load');
  if (!refused) await p.waitForURL((u) => u.pathname !== '/login', { timeout: 15000 });
};

try {
  const founder = await (await browser.newContext()).newPage();
  await bot(founder.context(), 'pass-token');
  await signUpInBrowser(founder, DASH, { name: 'Founder', email: 'founder@skyfly.test', password: PASSWORD });
  await pool.query('UPDATE users SET email_verified_at = now()');
  await openClientSignup(pool);

  const ids = {};
  for (const [size, opts] of [['android', devices['Pixel 7']], ['iphone', devices['iPhone 13']], ['desktop', { viewport: { width: 1280, height: 860 } }]]) {
    const ctx = await browser.newContext(opts);
    const p = await ctx.newPage(); current = p;
    const email = `owner-${size}@glow.test`;
    const biz = `Glow Beauty Empire ${size} (test)`;
    await bot(ctx, 'pass-token');
    // The "Pay on Paystack" form goes to Skyfly as usual; Skyfly's answer must be a redirect to Paystack's checkout
    // host (checkout.paystack.com), which the page's security policy must allow. The browser is then shown a
    // stand-in page instead of following it: no request reaches Paystack, nothing is charged.
    const checkouts = [];
    await ctx.route('**/subscription/checkout', async (route) => {
      const r = await route.fetch({ maxRedirects: 0 });
      checkouts.push({ status: r.status(), location: r.headers().location });
      if (![302, 303].includes(r.status()) || !/^https:\/\/checkout\.paystack\.com\//.test(r.headers().location ?? '')) return route.fulfill({ response: r });
      return route.fulfill({ contentType: 'text/html', body: `<h1 data-standin-paystack>Paystack test checkout (stand-in) for ${r.headers().location}. Nothing is charged.</h1>` });
    });

    await step(`${size}: a new visitor opens Skyfly and reaches registration`, async () => {
      await p.goto(DASH);
      await fits(p, 'home');
      await homeNav(p, `${size} home (open)`);
      assert.equal(await p.textContent('[data-home-signup]'), 'Create Your Free Business Account', 'registration is open here, and the page says so');
      await getStarted(p, `${size} home (open)`, true);
      await p.screenshot({ path: path.join(shots, `${size}-00-home-open.png`), fullPage: false });
      await go(p, '.home-top [data-home-nav-signup]');
      assert.equal(new URL(p.url()).pathname, '/signup');
      assert.equal(await p.locator('[data-turnstile]').count(), 1, 'the bot check is on the form');
      await fits(p, 'signup');
      await p.screenshot({ path: path.join(shots, `${size}-01-signup.png`), fullPage: true });
    });
    await step(`${size}: an invalid email is refused and the answers are kept`, async () => {
      await p.fill('#name', `Ada ${size}`); await p.fill('#email', 'not-an-email');
      await p.fill('#password', PASSWORD); await p.fill('#confirm', PASSWORD);
      await p.fill('#business_name', biz); await p.check('#accept_terms');
      // The browser's own check stops "not-an-email"; the server check is exercised without it.
      await p.evaluate(() => { document.querySelector('form').noValidate = true; });
      await go(p, 'form button[type=submit]');
      assert.match(await p.textContent('.error'), /valid email/);
      assert.equal(await p.inputValue('#business_name'), biz);
      assert.equal((await pool.query('SELECT count(*)::int AS n FROM users WHERE email = $1', ['not-an-email'])).rows[0].n, 0);
    });
    await step(`${size}: a failed bot check creates nothing and says what to do`, async () => {
      await bot(ctx, 'robot-token');
      await signUpInBrowser(p, DASH, { name: `Ada ${size}`, email, password: PASSWORD, business: biz }).catch(() => {});
      assert.match(p.url(), /\/signup$/);
      assert.match(await p.textContent('.error'), /security check/);
      assert.equal((await pool.query('SELECT count(*)::int AS n FROM users WHERE email = $1', [email])).rows[0].n, 0);
      await bot(ctx, 'pass-token');
    });
    await step(`${size}: registration succeeds and the verification email arrives`, async () => {
      await signUpInBrowser(p, DASH, { name: `Ada ${size}`, email, password: PASSWORD, business: biz });
      assert.match(p.url(), /\/verify-email$/);
      assert.equal(await p.locator('[data-verify-email]').count(), 1);
      await fits(p, 'verify-email page');
      const m = mail.find((x) => JSON.stringify(x.to).includes(email) && /Confirm your email/.test(x.subject));
      assert.ok(m, 'verification email sent'); assert.match(m.html, /Confirm my email/);
      ids[size] = (await pool.query('SELECT b.id FROM businesses b WHERE b.name = $1', [biz])).rows[0].id;
      await p.screenshot({ path: path.join(shots, `${size}-02-registered.png`), fullPage: true });
    });
    await step(`${size}: a duplicate registration is refused`, async () => {
      const q = await (await browser.newContext(opts)).newPage();
      await bot(q.context(), 'pass-token');
      await signUpInBrowser(q, DASH, { name: 'Copy', email, password: PASSWORD, business: `Copy ${size} (test)` }).catch(() => {});
      assert.match(await q.textContent('.error'), /already exists/);
      assert.equal((await pool.query('SELECT count(*)::int AS n FROM businesses WHERE name = $1', [`Copy ${size} (test)`])).rows[0].n, 0);
      await q.context().close();
    });
    await step(`${size}: confirming the email opens Cloudy's guided setup for the new business`, async () => {
      await p.goto(`${DASH}${linkIn(email, /Confirm your email/)}`);
      assert.equal(await p.locator('[data-verify-email-confirm]').count(), 1, 'opening the link only shows the Confirm button');
      await fits(p, 'confirm-email page');
      await go(p, 'button[data-confirm-email]');
      assert.match(p.url(), new RegExp(`/businesses/${ids[size]}/welcome`));
      assert.match(await p.textContent('[data-progress]'), /Step 1 of/);
      assert.ok(await p.locator('[data-onboarding-help] a[data-support-whatsapp]').isVisible(), 'optional WhatsApp help');
      await fits(p, 'first-time onboarding');
      await p.screenshot({ path: path.join(shots, `${size}-03-onboarding.png`), fullPage: true });
    });
    await step(`${size}: the login page (show/hide password, remember my session) and the forgot-password page`, async () => {
      const q = await (await browser.newContext(opts)).newPage();
      await q.goto(`${DASH}/login`);
      await fits(q, 'login');
      assert.equal(await q.getAttribute('#password', 'type'), 'password');
      await q.fill('#password', 'visible-check');
      await q.click('[data-toggle-password="password"]');
      assert.equal(await q.getAttribute('#password', 'type'), 'text', 'Show reveals the password');
      assert.equal((await q.textContent('[data-toggle-password="password"]')).trim(), 'Hide');
      await q.click('[data-toggle-password="password"]');
      assert.equal(await q.getAttribute('#password', 'type'), 'password');
      await q.fill('#password', '');
      assert.ok(await q.isChecked('#remember'), 'remember my session is on by default');
      assert.equal((await q.textContent('[data-login-submit]')).trim(), 'Log In');
      await q.screenshot({ path: path.join(shots, `${size}-04-login.png`), fullPage: true });
      await q.click('[data-forgot-link]');
      await q.waitForURL(/\/forgot-password$/);
      await fits(q, 'forgot password');
      assert.ok(await q.locator('[data-back-to-login]').isVisible());
      await q.screenshot({ path: path.join(shots, `${size}-04b-forgot-password.png`), fullPage: true });
      await q.context().close();
    });
    await step(`${size}: the customer logs out, logs in again and is invited to finish setting up`, async () => {
      await p.goto(`${DASH}/`);
      await logout(p);
      await login(p, email);
      assert.match(p.url(), new RegExp(`/businesses/${ids[size]}`));
      if (!/welcome/.test(p.url())) {
        assert.equal(await p.locator('[data-welcome-card]').count(), 1);
        await go(p, '[data-welcome-card] a.btn');
      }
      assert.match(await p.textContent('[data-progress]'), /Step 1 of 7/);
    });
    await step(`${size}: guided setup steps 1-2 (business, goals), then the customer leaves (abandoned)`, async () => {
      await p.check('input[name=business_type][value=products]');
      await p.selectOption('#industry', 'Beauty and skincare');
      await p.fill('#location', 'Lagos, Nigeria');
      await next(p);
      await p.check('input[name=goals][value=online_sales]');
      await next(p);
      assert.match(p.url(), /step=cloudy/);
      await logout(p);
    });
    await step(`${size}: coming back later resumes at the first unfinished step (Cloudy)`, async () => {
      await login(p, email);
      await p.goto(`${DASH}/businesses/${ids[size]}/welcome`);
      assert.match(await p.textContent('[data-progress]'), /Step 3 of 7/);
      assert.equal(await p.locator('[data-ai-off]').count(), 1, 'Cloudy says plainly that the AI is off in this test');
      await next(p);
    });
    await step(`${size}: meets the six AI agents and sets Cloudy's permission level`, async () => {
      const names = await p.locator('[data-agent] strong').allTextContents();
      assert.equal(names.length, 6, `agents shown: ${names.join(', ')}`);
      await fits(p, 'team');
      await p.check('input[name=level][value=read]');
      await p.screenshot({ path: path.join(shots, `${size}-05-agents.png`), fullPage: true });
      await next(p);
      const { rows: [l] } = await pool.query("SELECT level FROM cloudy_permissions WHERE business_id = $1 AND connector = 'skyfly'", [ids[size]]);
      assert.equal(l.level, 'read');
    });
    await step(`${size}: integration status shows the real (unconnected) state`, async () => {
      assert.equal(await p.getAttribute('[data-check="meta"]', 'data-done'), 'false');
      assert.equal(await p.getAttribute('[data-check="products"]', 'data-done'), 'false');
      await next(p);
    });
    await step(`${size}: selects a plan and reaches the Paystack checkout (TEST mode, test business, nothing charged)`, async () => {
      await fits(p, 'plan');
      await p.screenshot({ path: path.join(shots, `${size}-07-plan.png`), fullPage: true });
      const csp = (await p.request.get(p.url())).headers()['content-security-policy'] ?? '';
      assert.match(csp, /form-action[^;]*https:\/\/checkout\.paystack\.com/, 'the page allows the form to lead to Paystack');
      await Promise.all([p.waitForSelector('[data-standin-paystack]', { timeout: 15000 }).catch(() => {}), p.click('[data-pay="business_pro"]')]);
      assert.equal(await p.locator('[data-standin-paystack]').count(), 1, `Skyfly answered ${JSON.stringify(checkouts.at(-1))}`);
      assert.match(checkouts.at(-1).location, /^https:\/\/checkout\.paystack\.com\/standin-SKY-SUB-/);
      const { rows: [pay] } = await pool.query('SELECT status, mode, plan FROM subscription_payments WHERE business_id = $1 ORDER BY id DESC LIMIT 1', [ids[size]]);
      assert.deepEqual(pay, { status: 'pending', mode: 'test', plan: 'business_pro' });
      const { rows: [b] } = await pool.query('SELECT subscription_status FROM businesses WHERE id = $1', [ids[size]]);
      assert.equal(b.subscription_status, 'trial', 'reaching checkout does not activate a plan');
    });
    await step(`${size}: finishes setup and reaches the dashboard; the "workspace ready" email is sent`, async () => {
      await p.goto(`${DASH}/businesses/${ids[size]}/welcome?step=done`);
      await go(p, '[data-finish]');
      assert.match(p.url(), new RegExp(`/businesses/${ids[size]}\\?welcome=done$`));
      assert.equal(await p.locator('[data-welcome-done]').count(), 1);
      await fits(p, 'dashboard');
      assert.ok(await p.locator('[data-trial-card]').isVisible(), 'the trial status card');
      assert.match(await p.textContent('[data-trial-end]'), /^\d{4}-\d{2}-\d{2} \(end of day, /);
      assert.ok(await p.locator('[data-trial-card] [data-upgrade]').isVisible());
      await p.screenshot({ path: path.join(shots, `${size}-08-dashboard.png`), fullPage: true });
      await p.locator('[data-trial-card]').screenshot({ path: path.join(shots, `${size}-08b-trial-status.png`) });
      assert.ok(mail.some((x) => JSON.stringify(x.to).includes(email) && /is set up on Skyfly/.test(x.subject)));
    });
    await step(`${size}: the session persists in a new tab and after a reload`, async () => {
      const t = await ctx.newPage();
      await t.goto(`${DASH}/businesses/${ids[size]}`);
      assert.doesNotMatch(t.url(), /\/login/);
      await t.reload(); assert.doesNotMatch(t.url(), /\/login/);
      await t.close();
    });
    await step(`${size}: password recovery: forgot → email → new password works, old one does not`, async () => {
      await logout(p);
      await p.goto(`${DASH}/forgot-password`);
      await p.fill('#email', email);
      await go(p, 'form button[type=submit]');
      assert.match(await p.textContent('main'), /If that address has a Skyfly account/);
      // The reset email is sent just after the page has answered (same timing for every address): wait for it.
      for (let i = 0; i < 50 && !mail.some((x) => JSON.stringify(x.to).includes(email) && /Reset your Skyfly password/.test(x.subject)); i += 1) await new Promise((r) => setTimeout(r, 100));
      await p.goto(`${DASH}${linkIn(email, /Reset your Skyfly password/)}`);
      await p.fill('#password', 'a-brand-new-password'); await p.fill('#confirm', 'a-brand-new-password');
      await go(p, 'form button[type=submit]');
      assert.ok(mail.some((x) => JSON.stringify(x.to).includes(email) && /password was changed/.test(x.subject)), 'security notice sent');
      await logout(p).catch(() => {});
      await login(p, email, PASSWORD, { refused: true });
      assert.match(p.url(), /\/login/, 'the old password no longer works');
      await login(p, email, 'a-brand-new-password');
      assert.doesNotMatch(p.url(), /\/login/);
    });
    await ctx.close();
  }

  await step('an expired verification link is refused with a clear message, and a new one can be sent', async () => {
    const ctx = await browser.newContext(devices['Pixel 7']);
    const p = await ctx.newPage(); await bot(ctx, 'pass-token');
    await signUpInBrowser(p, DASH, { name: 'Late', email: 'late@glow.test', password: PASSWORD, business: 'Late Shop (test)' });
    const link = linkIn('late@glow.test', /Confirm your email/);
    await pool.query("UPDATE email_verifications SET expires_at = now() - interval '1 minute' WHERE user_id = (SELECT id FROM users WHERE email = 'late@glow.test')");
    const r = await p.goto(`${DASH}${link}`);
    assert.equal(r.status(), 410); assert.match(await p.textContent('main'), /not valid any more/);
    await p.goto(`${DASH}/verify-email`);
    const before = mail.length;
    await go(p, 'form[action="/verify-email/resend"] button');
    assert.equal(mail.length, before + 1, 'a fresh link is emailed');
    await ctx.close();
  });

  await step('tenant isolation: one customer cannot open another customer\'s business, setup or checkout', async () => {
    const ctx = await browser.newContext(devices['iPhone 13']);
    const p = await ctx.newPage();
    await login(p, 'owner-android@glow.test', 'a-brand-new-password');
    for (const u of [`/businesses/${ids.iphone}`, `/businesses/${ids.iphone}/welcome`, `/businesses/${ids.iphone}/subscription`, `/businesses/${ids.iphone}/orders`]) {
      const r = await p.goto(`${DASH}${u}`);
      assert.equal(r.status(), 404, `${u} → ${r.status()}`);
      assert.doesNotMatch(await p.content(), /Glow Beauty Empire iphone/);
    }
    await ctx.close();
  });

  // Phase 1 rehearsal of the production registration test: registration closed (invitation only), a Super Admin
  // makes a one-time link in the admin screen, one person registers through it with the real checks (bot check,
  // email confirmation), signs in, goes through Cloudy's guided setup and gets their own workspace. The link
  // cannot be used again, a revoked link is refused, the registrant is not a Super Admin, and all is audited.
  await step('one-time test registration link: closed registration, admin link, register, confirm, sign in, Cloudy setup, own workspace; reuse and revoked link refused; audited', async () => {
    const tester = 'link-tester@glow.test';
    const biz = 'Link Test Shop (test)';
    const actx = await browser.newContext({ viewport: { width: 1280, height: 860 } });
    const a = await actx.newPage(); current = a;
    await a.goto(`${DASH}/admin/login`);
    await a.fill('#email', 'founder@skyfly.test'); await a.fill('#password', PASSWORD);
    await go(a, 'form button[type=submit]');
    await a.goto(`${DASH}/admin/settings`);
    await a.selectOption('#client_signup', 'invite_only');
    await go(a, 'form[action="/admin/settings"] button[type=submit]');
    assert.equal((await pool.query("SELECT value FROM platform_settings WHERE key = 'client_signup'")).rows[0].value, 'invite_only');

    const vctx = await browser.newContext(devices['Pixel 7']);
    await bot(vctx, 'pass-token');
    const v = await vctx.newPage(); current = v;
    await v.goto(`${DASH}/signup`);
    assert.equal(await v.getAttribute('[data-signup-closed]', 'data-reason'), 'invite_only', 'registration is closed without a link');
    assert.equal(await v.locator('#email').count(), 0);

    current = a;
    await go(a, 'form[action="/admin/signup-test-link"] button');
    const url = (await a.textContent('[data-new-test-link] code')).trim();
    assert.match(url, /\/signup\?test=[\w-]{20,}$/);
    const token = url.split('test=')[1];
    assert.equal((await pool.query('SELECT count(*)::int AS n FROM signup_test_links WHERE token_hash = $1', [token])).rows[0].n, 0, 'only a hash is stored');
    await a.screenshot({ path: path.join(shots, 'test-link-admin.png'), fullPage: true });

    current = v;
    await v.goto(`${DASH}/signup?test=${token}`);
    assert.match(v.url(), /\/signup$/, 'the token leaves the address bar');
    assert.equal(await v.locator('[data-test-registration]').count(), 1);
    assert.equal(await v.locator('[data-turnstile]').count(), 1, 'the real bot check stays on');
    await fits(v, 'test-link registration');
    await v.screenshot({ path: path.join(shots, 'test-link-signup.png'), fullPage: true });
    // Every account above came from this computer, so the "5 new accounts per network per day" limit is spent
    // (it refused this registration, as it should). The tester is a different person on a different network:
    // the day's count for this address is cleared, the limit itself is unchanged.
    await pool.query("DELETE FROM auth_attempts WHERE kind = 'signup_ip'");
    await signUpInBrowser(v, DASH, { name: 'Link Tester', email: tester, password: PASSWORD, business: biz });
    assert.match(v.url(), /\/verify-email$/);
    const { rows: [u] } = await pool.query('SELECT id, must_verify, is_platform_admin, email_verified_at FROM users WHERE email = $1', [tester]);
    assert.deepEqual([u.must_verify, u.is_platform_admin, u.email_verified_at], [true, false, null]);
    const { rows: [l] } = await pool.query('SELECT used_by, used_at FROM signup_test_links ORDER BY id DESC LIMIT 1');
    assert.equal(Number(l.used_by), Number(u.id)); assert.ok(l.used_at);
    const { rows: [b] } = await pool.query('SELECT b.id, m.role FROM businesses b JOIN business_members m ON m.business_id = b.id WHERE b.name = $1 AND m.user_id = $2', [biz, u.id]);
    assert.ok(b, 'the registrant owns a new workspace'); assert.equal(b.role, 'owner');
    await v.goto(`${DASH}/businesses/${b.id}`);
    assert.match(v.url(), /\/verify-email$/, 'nothing opens before the email is confirmed');

    await v.goto(`${DASH}${linkIn(tester, /Confirm your email/)}`);
    await go(v, 'button[data-confirm-email]');
    await logout(v);
    await login(v, tester);
    assert.match(v.url(), new RegExp(`/businesses/${b.id}`));
    if (!/welcome/.test(v.url())) await go(v, '[data-welcome-card] a.btn');
    assert.match(await v.textContent('[data-progress]'), /Step 1 of 7/);
    await v.check('input[name=business_type][value=products]');
    await v.selectOption('#industry', 'Beauty and skincare');
    await v.fill('#location', 'Abuja, Nigeria');
    await next(v);
    await v.check('input[name=goals][value=online_sales]');
    await next(v);
    assert.match(v.url(), /step=cloudy/);
    await next(v);
    assert.equal((await v.locator('[data-agent] strong').allTextContents()).length, 6, 'Cloudy introduces the six agents');
    await v.check('input[name=level][value=read]');
    await next(v);
    assert.equal((await pool.query("SELECT level FROM cloudy_permissions WHERE business_id = $1 AND connector = 'skyfly'", [b.id])).rows[0].level, 'read');
    await v.goto(`${DASH}/businesses/${b.id}/welcome?step=done`);
    await go(v, '[data-finish]');
    assert.equal(await v.locator('[data-welcome-done]').count(), 1, 'the workspace is ready');
    await v.screenshot({ path: path.join(shots, 'test-link-dashboard.png'), fullPage: true });

    for (const path_ of ['/admin', '/admin/settings']) {
      const r = await v.goto(`${DASH}${path_}`);
      assert.equal(r.status(), 404, `registrant on ${path_} → ${r.status()} (not a Super Admin)`);
    }
    for (const path_ of [`/businesses/${ids.android}`, `/businesses/${ids.desktop}/welcome`]) {
      const r = await v.goto(`${DASH}${path_}`);
      assert.equal(r.status(), 404, `registrant on another customer's ${path_} → ${r.status()}`);
    }

    const again = await browser.newContext(devices['iPhone 13']);
    await bot(again, 'pass-token');
    const q = await again.newPage(); current = q;
    await q.goto(`${DASH}/signup?test=${token}`);
    assert.equal(await q.getAttribute('[data-test-link]', 'data-test-link'), 'invalid', 'a used link is refused');
    assert.equal(await q.locator('#email').count(), 0);

    current = a;
    await a.goto(`${DASH}/admin/settings`);
    await go(a, 'form[action="/admin/signup-test-link"] button');
    const revokedToken = (await a.textContent('[data-new-test-link] code')).trim().split('test=')[1];
    await go(a, '[data-revoke-link]');
    assert.match(await a.textContent('[role=status]'), /revoked/);
    current = q;
    await q.goto(`${DASH}/signup?test=${revokedToken}`);
    assert.equal(await q.getAttribute('[data-test-link]', 'data-test-link'), 'invalid', 'a revoked link is refused');

    const { rows: acts } = await pool.query("SELECT action, details::text AS d FROM audit_log WHERE action LIKE 'signup_test_link.%'");
    for (const want of ['created', 'used', 'refused', 'revoked']) assert.ok(acts.some((x) => x.action === `signup_test_link.${want}`), `audited: ${want}`);
    assert.ok(acts.every((x) => !x.d?.includes(token) && !x.d?.includes(revokedToken)), 'no link in the audit trail');
    assert.equal((await pool.query('SELECT count(*)::int AS n FROM users WHERE email = $1', [tester])).rows[0].n, 1);
    await Promise.all([actx.close(), vctx.close(), again.close()]);
    await openClientSignup(pool);
  });

  // Registration closed: the visitor still finds "Log In" and "Sign Up"; the wording says registration opens soon;
  // the sign-up link leads to a page that explains it and offers sign-in and password recovery; nothing links to
  // the Super Admin sign-in.
  await pool.query("UPDATE platform_settings SET value = '\"invite_only\"' WHERE key = 'client_signup'");
  for (const [size, opts] of [['android', devices['Pixel 7']], ['iphone', devices['iPhone 13']], ['desktop', { viewport: { width: 1280, height: 860 } }]]) {
    await step(`${size}: registration closed — Log In and Sign Up stay visible, "opening soon", closed page offers sign-in and password recovery`, async () => {
      const ctx = await browser.newContext(opts);
      const p = await ctx.newPage(); current = p;
      await p.goto(DASH);
      await fits(p, 'home (closed)');
      await homeNav(p, `${size} home (closed)`);
      assert.equal(await p.textContent('[data-home-signup]'), 'Sign Up — Opening Soon');
      await getStarted(p, `${size} home (closed)`, false);
      assert.equal(await p.getAttribute('[data-home-signup]', 'data-open'), 'no');
      await p.screenshot({ path: path.join(shots, `${size}-closed-home.png`), fullPage: false });

      await go(p, '.home-top [data-home-login]');
      assert.equal(new URL(p.url()).pathname, '/login');
      await fits(p, 'login (closed)');
      assert.ok(await p.locator('[data-signup-soon]').isVisible(), 'the sign-in page has the registration section');
      assert.match(await p.textContent('[data-signup-soon]'), /Don't have an account\?\s*Business registration opens soon\./);
      assert.equal(await p.locator('[data-signup-cta]').count(), 0);
      assert.equal(await p.locator('a[href^="/admin"]').count(), 0);
      await p.screenshot({ path: path.join(shots, `${size}-closed-login.png`), fullPage: true });

      await go(p, '[data-signup-soon] a[href="/signup"]');
      assert.equal(new URL(p.url()).pathname, '/signup');
      await fits(p, 'signup (closed)');
      assert.match(await p.textContent('[data-closed-explained]'), /temporarily closed/);
      assert.equal(await p.locator('#email, #business_name, [data-turnstile]').count(), 0, 'no registration form');
      assert.ok(await p.locator('[data-closed-login]').isVisible());
      assert.ok(await p.locator('[data-closed-forgot]').isVisible());
      assert.equal(await p.locator('a[href^="/admin"]').count(), 0);
      await p.screenshot({ path: path.join(shots, `${size}-closed-signup.png`), fullPage: true });

      await go(p, '[data-closed-forgot]');
      assert.equal(new URL(p.url()).pathname, '/forgot-password');
      assert.ok(await p.locator('#email').isVisible(), 'password recovery stays available');
      await p.goBack(); await p.waitForLoadState('load');
      await go(p, '[data-closed-login]');
      assert.equal(new URL(p.url()).pathname, '/login');
      assert.ok(await p.locator('#password').isVisible());
      await ctx.close();
    });
  }
  await openClientSignup(pool);

  await step('sign-in bot check: after 3 wrong passwords it appears; without it even the right password is refused; ticked, the owner signs in', async () => {
    const email = 'owner-desktop@glow.test';
    const noWidget = await browser.newContext(devices['Pixel 7']); // the real widget cannot load here: no token is sent
    const q = await noWidget.newPage(); current = q;
    for (let i = 0; i < 3; i += 1) await login(q, email, 'wrong-password-123', { refused: true });
    assert.equal(await q.locator('[data-login-challenge]').count(), 1, 'the bot check is asked for');
    assert.equal(await q.locator('.cf-turnstile[data-action="login"]').count(), 1);
    await fits(q, 'sign-in with bot check');
    await q.screenshot({ path: path.join(shots, 'login-challenge.png'), fullPage: true });
    await login(q, email, 'a-brand-new-password', { refused: true });
    assert.match(await q.textContent('[role=alert]'), /complete the security check/);
    await noWidget.close();
    const ctx = await browser.newContext(devices['Pixel 7']);
    await bot(ctx, 'pass-token');
    const p = await ctx.newPage(); current = p;
    const before = mail.length;
    await login(p, email, 'a-brand-new-password');
    assert.doesNotMatch(p.url(), /\/login/, 'the real owner is not locked out');
    assert.ok(mail.slice(before).some((m) => JSON.stringify(m.to).includes(email) && m.subject === 'New sign-in to your Skyfly account'), 'new-browser notice emailed');
    await ctx.close();
  });

  await step('no live charge anywhere: every checkout went to the TEST stand-in, for "(test)" businesses only', async () => {
    assert.equal(paystackInits.length, 3);
    assert.ok(paystackInits.every((b) => b.currency === 'NGN' && /^SKY-SUB-/.test(b.reference)));
    const { rows } = await pool.query("SELECT DISTINCT mode FROM subscription_payments");
    assert.deepEqual(rows.map((r) => r.mode), ['test']);
  });
} finally {
  await browser.close();
  server.kill();
  stand.close();
  await pool.end();
}
console.log(failed ? `${failed} check(s) failed` : 'All journey checks passed');
process.exit(failed ? 1 : 0);
