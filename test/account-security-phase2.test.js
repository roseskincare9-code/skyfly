// Phase 2: email and bot protection. Email goes to a local stand-in for Resend and Cloudflare's siteverify is
// simulated here (tokens name what Cloudflare would answer), so this proves Skyfly's side only, not delivery by
// the real services (checked live once the keys are set).
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import request from 'supertest';
import { setup, resetDatabase, csrfToken, signUp, adminSignIn, openClientSignup, confirmEmailLink } from './helpers.js';
import { settleResetEmails } from '../src/services/passwordReset.js';
import { hashPassword } from '../src/lib/passwords.js';
import { subscriptionEmail, notifyOwners, SUBSCRIPTION_EMAILS } from '../src/services/subscriptionEmails.js';
import { sendWelcomeOnce } from '../src/services/accountSecurity.js';
import { skyflyEmail } from '../src/lib/emailLayout.js';

const mail = [];
const mock = createServer((req, res) => {
  let body = ''; req.on('data', (c) => { body += c; });
  req.on('end', () => { mail.push(JSON.parse(body || '{}')); res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ id: `m${mail.length}` })); });
});
await new Promise((r) => mock.listen(0, r));
const realFetch = globalThis.fetch;
let letAll = false;
// Cloudflare's answers, by token: "pass-token" (human, no details), "pass-<action>" (human, that form, this site),
// "other-site" (human, but issued for another website); anything else is refused.
const verifyCalls = [];
globalThis.fetch = async (url, opts) => {
  if (String(url).includes('/turnstile/v0/siteverify')) {
    const t = new URLSearchParams(String(opts.body)).get('response');
    verifyCalls.push(t);
    const ok = letAll || t === 'pass-token' || /^pass-|^other-site$/.test(t ?? '');
    const extra = /^pass-(\w+)$/.test(t ?? '') && t !== 'pass-token' ? { action: t.slice(5), hostname: 'skyfly.test' } : t === 'other-site' ? { action: 'forgot', hostname: 'evil.test' } : {};
    return new Response(JSON.stringify(ok ? { success: true, ...extra } : { success: false, 'error-codes': ['invalid-input-response'] }), { status: 200 });
  }
  return realFetch(url, opts);
};
const turnstile = { siteKey: '1x00000000000000000000AA', secretKey: 'test-secret-not-real' };
const sender = { provider: 'resend', apiKey: 're_test_0123456789abcdef', fromEmail: 'accounts@skyfly.test', fromName: 'Skyfly' };
const { pool, config, app } = setup({
  allowSignup: true, signupFirstOnly: true, publicBaseUrl: 'https://skyfly.test', dashboardHost: 'skyfly.test', dashboardAliases: [],
  emailApiBase: `http://127.0.0.1:${mock.address().port}`, authIpLimit: 1000, authThrottle: true, notifyEmail: sender, turnstile,
});
const PASSWORD = 'correct-horse-battery';
let B; // a business with an owner, a manager and a staff member

before(async () => {
  await resetDatabase(pool);
  letAll = true; config.turnstile = null;
  const admin = await signUp(app, { name: 'Founder', email: 'founder@skyfly.test' });
  await adminSignIn(admin, { email: 'founder@skyfly.test' });
  letAll = false; config.turnstile = turnstile;
  const { rows: [b] } = await pool.query("INSERT INTO businesses (owner_id, name, slug, currency, subscription_status) SELECT id, 'Glow <Beauty>', 'glow', 'NGN', 'trial' FROM users WHERE email = 'founder@skyfly.test' RETURNING id");
  B = b.id;
  for (const [email, role, name] of [['owner@glow.test', 'owner', 'Ada'], ['manager@glow.test', 'manager', 'Mo'], ['staff@glow.test', 'staff', 'Sam'], ['e2e-owner-b@skyfly.invalid', 'owner', 'Live test']]) {
    // Older accounts: never asked to confirm their email (must_verify false, email_verified_at NULL).
    const { rows: [u] } = await pool.query('INSERT INTO users (email, password_hash, name) VALUES ($1, $2, $3) RETURNING id', [email, await hashPassword(PASSWORD), name]);
    await pool.query('INSERT INTO business_members (business_id, user_id, role) VALUES ($1, $2, $3)', [B, u.id, role]);
  }
});
beforeEach(async () => { mail.length = 0; verifyCalls.length = 0; await pool.query('DELETE FROM auth_attempts'); });
after(async () => { mock.close(); await pool.end(); globalThis.fetch = realFetch; });

const signIn = async (agent, email, password = PASSWORD, extra = {}) => {
  const _csrf = await csrfToken(agent, '/login');
  return agent.post('/login').type('form').send({ _csrf, email, password, ...extra });
};
const forgot = async (token) => {
  const agent = request.agent(app);
  const _csrf = await csrfToken(agent, '/forgot-password');
  const res = await agent.post('/forgot-password').type('form').send({ _csrf, email: 'owner@glow.test', 'cf-turnstile-response': token });
  await settleResetEmails(); // the reset email goes out just after the page answers
  return res;
};

// ---------------- Part B: Turnstile ----------------
test('Turnstile: a token issued for another form or another website is refused; the right one works', async () => {
  assert.equal((await forgot('pass-signup')).status, 400, 'a sign-up token on the forgot-password form');
  assert.equal((await forgot('other-site')).status, 400, 'a token from another website');
  assert.equal(mail.length, 0, 'nothing sent');
  assert.equal((await forgot('pass-forgot')).status, 200);
  assert.equal(mail.length, 1); assert.equal(mail[0].subject, 'Reset your Skyfly password');
  const codes = (await pool.query("SELECT details->'codes' AS c FROM audit_log WHERE action = 'password_reset.blocked' ORDER BY id DESC LIMIT 2")).rows.map((r) => r.c[0]);
  assert.deepEqual(codes.sort(), ['action-mismatch', 'hostname-mismatch']);
});

test('sign-in: no bot check at first; after 3 wrong passwords the form asks for it and the server requires it', async () => {
  const agent = request.agent(app);
  const first = await agent.get('/login');
  assert.doesNotMatch(first.text, /cf-turnstile/, 'real people normally never see it');
  for (let i = 1; i <= 2; i += 1) assert.doesNotMatch((await signIn(agent, 'owner@glow.test', 'wrong-password-1')).text, /data-login-challenge/);
  const third = await signIn(agent, 'owner@glow.test', 'wrong-password-1');
  assert.equal(third.status, 401);
  assert.match(third.text, /class="cf-turnstile"[^>]*data-action="login"/);
  assert.match(third.headers['content-security-policy'], /challenges\.cloudflare\.com/);
  // The right password alone is not enough now (a bot that guessed it is stopped)…
  const noToken = await signIn(agent, 'owner@glow.test');
  assert.equal(noToken.status, 400); assert.match(noToken.text, /complete the security check/);
  assert.equal((await agent.get('/account')).status, 302, 'not signed in');
  // …a token from another form is refused, the right one signs the real owner in: nobody is locked out.
  assert.equal((await signIn(agent, 'owner@glow.test', PASSWORD, { 'cf-turnstile-response': 'pass-signup' })).status, 400);
  const ok = await signIn(agent, 'owner@glow.test', PASSWORD, { 'cf-turnstile-response': 'pass-login' });
  assert.equal(ok.status, 302);
  assert.equal((await agent.get('/account')).status, 200, 'signed in');
});

test('sign-in from a network with many failures (any emails) shows the bot check straight away', async () => {
  const agent = request.agent(app);
  for (let i = 0; i < 5; i += 1) await signIn(agent, `nobody${i}@nowhere.test`, 'x-wrong-password');
  assert.match((await agent.get('/login')).text, /data-login-challenge/);
});

test('without Turnstile configured, sign-in works exactly as before (no challenge, per-email limit only)', async () => {
  config.turnstile = null;
  try {
    const agent = request.agent(app);
    for (let i = 0; i < 4; i += 1) assert.equal((await signIn(agent, 'manager@glow.test', 'nope-wrong-1')).status, 401);
    assert.equal((await signIn(agent, 'manager@glow.test')).status, 302);
    assert.equal(verifyCalls.length, 0);
  } finally { config.turnstile = turnstile; }
});

test('rate limit: the 5th wrong password pauses the account and emails it once; unknown emails get no email', async () => {
  const agent = request.agent(app);
  for (let i = 0; i < 5; i += 1) await signIn(agent, 'staff@glow.test', 'bad-password-x', { 'cf-turnstile-response': 'pass-login' });
  const paused = await signIn(agent, 'staff@glow.test', PASSWORD, { 'cf-turnstile-response': 'pass-login' });
  assert.equal(paused.status, 429);
  const alerts = mail.filter((m) => /failed sign-in attempts/.test(m.subject));
  assert.equal(alerts.length, 1);
  assert.ok(JSON.stringify(alerts[0].to).includes('staff@glow.test'));
  assert.match(alerts[0].text, /paused for 15 minutes/); assert.doesNotMatch(alerts[0].text, /bad-password/);
  mail.length = 0;
  for (let i = 0; i < 6; i += 1) await signIn(agent, 'ghost@nowhere.test', 'bad-password-x', { 'cf-turnstile-response': 'pass-login' });
  assert.equal(mail.length, 0, 'no email reveals or reaches an address without an account');
});

test('security notice: a sign-in from a new browser is emailed; the first browser and repeat sign-ins are not', async () => {
  await pool.query("DELETE FROM user_devices WHERE user_id = (SELECT id FROM users WHERE email = 'manager@glow.test')");
  const laptop = request.agent(app);
  assert.equal((await signIn(laptop, 'manager@glow.test')).status, 302);
  assert.equal(mail.length, 0, 'the first browser an account is seen on is recorded silently');
  const out = await csrfToken(laptop, '/account');
  await laptop.post('/logout').type('form').send({ _csrf: out });
  assert.equal((await signIn(laptop, 'manager@glow.test')).status, 302);
  assert.equal(mail.length, 0, 'the same browser again');
  const phone = request.agent(app);
  assert.equal((await phone.get('/login').set('User-Agent', 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0) Version/17.0 Mobile Safari/604.1')).status, 200);
  const _csrf = (await phone.get('/login').set('User-Agent', 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0) Version/17.0 Mobile Safari/604.1')).text.match(/name="_csrf" value="([^"]+)"/)[1];
  await phone.post('/login').set('User-Agent', 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0) Version/17.0 Mobile Safari/604.1').type('form').send({ _csrf, email: 'manager@glow.test', password: PASSWORD }).expect(302);
  assert.equal(mail.length, 1);
  assert.equal(mail[0].subject, 'New sign-in to your Skyfly account');
  assert.match(mail[0].text, /Browser: Safari on iPhone or iPad/);
  const { rows } = await pool.query("SELECT device_hash FROM user_devices WHERE user_id = (SELECT id FROM users WHERE email = 'manager@glow.test')");
  assert.equal(rows.length, 2); assert.ok(rows.every((r) => /^[0-9a-f]{64}$/.test(r.device_hash)), 'only hashes are stored');
});

test('secrets: no page shows the Turnstile secret or the email key', async () => {
  const agent = request.agent(app);
  for (let i = 0; i < 3; i += 1) await signIn(agent, 'owner@glow.test', 'wrong-again-1');
  for (const path of ['/login', '/forgot-password', '/signup']) {
    const t = (await agent.get(path)).text;
    assert.doesNotMatch(t, /test-secret-not-real|re_test_0123456789abcdef/, path);
  }
});

// ---------------- Part C: verification ----------------
test('older accounts never asked to confirm their email are not locked out when the sender is on', async () => {
  const agent = request.agent(app);
  assert.equal((await signIn(agent, 'owner@glow.test', PASSWORD, { 'cf-turnstile-response': 'pass-login' })).status, 302);
  const dash = await agent.get(`/businesses/${B}`);
  assert.equal(dash.status, 200, `went to ${dash.headers.location}`);
});

let newcomer; let newBiz;
test('a new public registration must confirm its email: restricted pages are refused until then', async () => {
  await openClientSignup(pool);
  newcomer = request.agent(app);
  const _csrf = await csrfToken(newcomer, '/signup');
  const r = await newcomer.post('/signup').type('form').send({ _csrf, name: 'Nia', email: 'nia@new.test', password: PASSWORD, confirm: PASSWORD, business_name: 'Nia Naturals', phone: '+234 803 000 0001', accept_terms: 'on', 'cf-turnstile-response': 'pass-signup' });
  assert.equal(r.status, 302); assert.equal(r.headers.location, '/verify-email');
  const { rows: [u] } = await pool.query("SELECT must_verify, email_verified_at FROM users WHERE email = 'nia@new.test'");
  assert.deepEqual([u.must_verify, u.email_verified_at], [true, null]);
  newBiz = (await pool.query("SELECT id FROM businesses WHERE name = 'Nia Naturals'")).rows[0].id;
  assert.equal((await newcomer.get(`/businesses/${newBiz}`)).headers.location, '/verify-email');
  const tok = await csrfToken(newcomer, '/verify-email');
  const post = await newcomer.post(`/businesses/${newBiz}/orders`).type('form').send({ _csrf: tok });
  assert.equal(post.status, 403); assert.match(post.text, /Confirm your email address first/);
  assert.equal((await newcomer.get(`/businesses/${B}`)).headers.location, '/verify-email', 'and of course not another business');
});

test('a bot submission (no or failed check) creates no account and sends nothing', async () => {
  const agent = request.agent(app);
  const _csrf = await csrfToken(agent, '/signup');
  for (const token of [undefined, 'bot-token', 'pass-forgot']) {
    const r = await agent.post('/signup').type('form').send({ _csrf, name: 'Bot', email: 'bot@spam.test', password: PASSWORD, confirm: PASSWORD, business_name: 'Spam', phone: '+234 803 000 0002', accept_terms: 'on', ...(token ? { 'cf-turnstile-response': token } : {}) });
    assert.equal(r.status, 400);
  }
  const honeypot = await agent.post('/signup').type('form').send({ _csrf, name: 'Bot', email: 'bot@spam.test', password: PASSWORD, confirm: PASSWORD, business_name: 'Spam', phone: '+234 803 000 0002', accept_terms: 'on', website: 'http://spam.test', 'cf-turnstile-response': 'pass-signup' });
  assert.equal(honeypot.status, 400);
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM users WHERE email = 'bot@spam.test'")).rows[0].n, 0);
  assert.equal(mail.length, 0);
});

test('"send the link again" is limited to 3 an hour; each new link cancels the earlier ones', async () => {
  const links = [];
  for (let i = 0; i < 3; i += 1) {
    const tok = await csrfToken(newcomer, '/verify-email');
    const r = await newcomer.post('/verify-email/resend').type('form').send({ _csrf: tok });
    assert.equal(r.status, 302);
    links.push(mail.at(-1).text.match(/https:\/\/skyfly\.test(\/verify-email\/[A-Za-z0-9_-]+)/)[1]);
  }
  const tok4 = await csrfToken(newcomer, '/verify-email');
  const fourth = await newcomer.post('/verify-email/resend').type('form').send({ _csrf: tok4 });
  assert.equal(fourth.status, 429); assert.equal(mail.length, 3);
  assert.equal((await newcomer.get(links[0])).status, 410, 'an earlier link stopped working');
  newcomer.links = links;
});

test('an expired link is refused; the current one verifies once, then is refused (reuse); welcome email once', async () => {
  const last = newcomer.links.at(-1);
  await pool.query("UPDATE email_verifications SET expires_at = now() - interval '1 minute' WHERE used_at IS NULL");
  assert.equal((await newcomer.get(last)).status, 410, 'expired: the page refuses it');
  assert.equal((await confirmEmailLink(newcomer, last.slice('/verify-email/'.length))).status, 410, 'expired: the button refuses it too');
  await pool.query("UPDATE email_verifications SET expires_at = now() + interval '1 hour' WHERE used_at IS NULL");
  mail.length = 0;
  const ok = await confirmEmailLink(newcomer, last.slice('/verify-email/'.length));
  assert.equal(ok.status, 302);
  assert.equal((await newcomer.get(last)).status, 410, 'reused');
  assert.equal((await confirmEmailLink(newcomer, last.slice('/verify-email/'.length))).status, 410, 'reused (button)');
  assert.equal((await newcomer.get(`/businesses/${newBiz}`)).status, 200, 'the dashboard opens');
  const welcome = mail.filter((m) => m.subject === 'Welcome to Skyfly');
  assert.equal(welcome.length, 1);
  assert.match(welcome[0].text, /Open my dashboard: https:\/\/skyfly\.test\//);
  const uid = (await pool.query("SELECT id FROM users WHERE email = 'nia@new.test'")).rows[0].id;
  assert.deepEqual(await sendWelcomeOnce(pool, config, uid, 'https://skyfly.test'), { sent: false, reason: 'already sent' });
});

test('password recovery works end to end and the password-changed notice is sent', async () => {
  const agent = request.agent(app);
  let _csrf = await csrfToken(agent, '/forgot-password');
  await agent.post('/forgot-password').type('form').send({ _csrf, email: 'nia@new.test', 'cf-turnstile-response': 'pass-forgot' }).expect(200);
  await settleResetEmails();
  const link = mail.at(-1).text.match(/https:\/\/skyfly\.test(\/reset-password\/[A-Za-z0-9_-]+)/)[1];
  _csrf = await csrfToken(agent, link);
  await agent.post(link).type('form').send({ _csrf, password: 'a-brand-new-password', confirm: 'a-brand-new-password' }).expect(200);
  assert.ok(mail.some((m) => /password was changed/.test(m.subject)));
  assert.equal((await agent.get(link)).status, 404, 'the reset link works once');
  assert.equal((await signIn(request.agent(app), 'nia@new.test')).status, 401, 'old password refused');
  assert.equal((await signIn(request.agent(app), 'nia@new.test', 'a-brand-new-password')).status, 302);
});

// ---------------- Part A: templates and subscription emails ----------------
test('the layout is responsive, has a hidden preview line and a details table with a plain-text copy', () => {
  const { html, text } = skyflyEmail({ preview: 'Preview <line>', greeting: 'Hi', details: [['Amount', '₦199,000'], ['Empty', null]] });
  assert.match(html, /<meta name="viewport" content="width=device-width,initial-scale=1">/);
  assert.match(html, /@media only screen and \(max-width:600px\)/);
  assert.match(html, /display:none[^>]*>Preview &lt;line&gt;</);
  assert.match(html, />Amount<\/td><td[^>]*>₦199,000</); assert.doesNotMatch(html, />Empty</);
  assert.match(text, /Amount: ₦199,000/); assert.doesNotMatch(html, /<img/);
});

test('subscription and payment emails: every kind renders in the payment currency, escaped, with a link', () => {
  const d = { name: 'Ada', business: 'Glow <Beauty>', plan: 'business_pro', amountMinor: 19900000, currency: 'NGN', reference: 'SKY-SUB-1', periodStart: '2026-12-09', periodEnd: '2027-01-08', paidUntil: '2027-01-08', daysLeft: 3, reason: 'Declined by bank', url: 'https://skyfly.test/businesses/1/subscription' };
  for (const kind of SUBSCRIPTION_EMAILS) {
    const m = subscriptionEmail(kind, d);
    assert.ok(m.subject && m.html && m.text, kind);
    assert.match(m.html, /Glow &lt;Beauty&gt;/, kind); assert.doesNotMatch(m.html, /Glow <Beauty>/, kind);
    assert.match(m.text, /https:\/\/skyfly\.test\/businesses\/1\/subscription/, kind);
    assert.doesNotMatch(m.text, /USD|\$/, kind);
  }
  assert.match(subscriptionEmail('payment_received', d).text, /Amount: ₦199,000/);
  assert.match(subscriptionEmail('plan_expiring', { ...d, daysLeft: 0 }).subject, /ends today/);
  assert.throws(() => subscriptionEmail('charge_card', d));
});

test('subscription emails go only to the business owners (not managers, staff or live-test accounts), once per key', async () => {
  const r = await notifyOwners(pool, config, { businessId: B, kind: 'payment_received', key: 'SKY-SUB-1', data: { plan: 'business_pro', amountMinor: 19900000, currency: 'NGN', reference: 'SKY-SUB-1', periodStart: '2026-12-09', periodEnd: '2027-01-08' } });
  assert.equal(r.sent, 1);
  assert.equal(mail.length, 1);
  assert.ok(JSON.stringify(mail[0].to).includes('owner@glow.test'));
  assert.equal(mail[0].subject, 'Payment received: Business Pro for Glow <Beauty>');
  const saved = config.notifyEmail; config.notifyEmail = null;
  try { assert.deepEqual(await notifyOwners(pool, config, { businessId: B, kind: 'payment_failed', key: 'x', data: {} }), { sent: 0, reason: 'no sender' }); } finally { config.notifyEmail = saved; }
});

test('email errors never keep the recipient address, a link or a token (logs and delivery records)', async () => {
  const { SendError, redact } = await import('../src/services/emailProviders.js');
  const e = new SendError('Resend refused the email (HTTP 422: Invalid `to` field: ada@glow.test; link https://skyfly.test/verify-email/AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-abc)');
  assert.doesNotMatch(e.message, /ada@glow\.test|skyfly\.test\/verify|AbCdEfGhIjKlMnOp/);
  assert.match(e.message, /HTTP 422: Invalid `to` field: <email>; link <link>/);
  assert.equal(redact('re_live_0123456789abcdefghijklmnopqrstuv'), '<token>');
});

test('existing businesses are not sent through onboarding again (no prompt, no redirect)', async () => {
  const agent = request.agent(app);
  assert.equal((await signIn(agent, 'manager@glow.test')).status, 302);
  const dash = await agent.get(`/businesses/${B}`);
  assert.equal(dash.status, 200);
  assert.doesNotMatch(dash.text, /data-welcome-card/);
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM business_onboarding WHERE business_id = $1', [B])).rows[0].n, 0);
});
