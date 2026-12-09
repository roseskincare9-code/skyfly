// Public navigation: the home page always offers "Log In" and "Sign Up", the wording follows the REAL registration
// state, a closed /signup page explains itself and offers sign-in and password recovery, recovery stays reachable,
// and no public customer page points at the Super Admin sign-in. Registration must stay closed while the email
// sender or bot check is missing, and configuring them must not open it by itself.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import request from 'supertest';
import { setup, resetDatabase, signUp, csrfToken } from './helpers.js';

const turnstile = { siteKey: '1x00000000000000000000AA', secretKey: 'test-secret-not-real' };
const sender = { provider: 'resend', apiKey: 're_test_0123456789abcdef', fromEmail: 'accounts@skyfly.test', fromName: 'Skyfly' };
const { pool, config, app } = setup({
  allowSignup: true, signupFirstOnly: true, requireEmailForSignup: true, requireCaptchaForSignup: true,
  publicBaseUrl: 'https://skyfly.test', emailApiBase: 'http://127.0.0.1:9', authIpLimit: 1000,
  notifyEmail: null, turnstile: null, requireRegistrationApproval: false,
});

// Each state is a full description, so one test cannot leak into the next.
const states = {
  keysMissing: { notifyEmail: null, turnstile: null, requireRegistrationApproval: false, clientSignup: 'open' },
  emailOnly: { notifyEmail: sender, turnstile: null, requireRegistrationApproval: false, clientSignup: 'open' },
  turnstileOnly: { notifyEmail: null, turnstile, requireRegistrationApproval: false, clientSignup: 'open' },
  // Production rule: keys configured, but nobody has approved opening registration.
  keysButNotApproved: { notifyEmail: sender, turnstile, requireRegistrationApproval: true, clientSignup: 'open' },
  keysButInviteOnly: { notifyEmail: sender, turnstile, requireRegistrationApproval: false, clientSignup: 'invite_only' },
  open: { notifyEmail: sender, turnstile, requireRegistrationApproval: false, clientSignup: 'open' },
};
const use = async (name) => {
  const s = states[name];
  config.notifyEmail = s.notifyEmail; config.turnstile = s.turnstile; config.requireRegistrationApproval = s.requireRegistrationApproval;
  await pool.query('UPDATE platform_settings SET value = $1 WHERE key = $2', [JSON.stringify(s.clientSignup), 'client_signup']);
  await pool.query("DELETE FROM platform_settings WHERE key = 'public_registration_approved'");
};

before(async () => {
  await resetDatabase(pool);
  // The founding account exists, so the "first account" exception no longer applies.
  config.requireEmailForSignup = false; config.requireCaptchaForSignup = false;
  await signUp(app, { name: 'Founder', email: 'founder@skyfly.test' });
  config.requireEmailForSignup = true; config.requireCaptchaForSignup = true;
});
after(async () => { await pool.end(); });

const navOf = (html) => (html.match(/<nav aria-label="Account">([\s\S]*?)<\/nav>/) || [])[1] || '';
const assertNav = (html) => {
  const nav = navOf(html);
  assert.match(nav, /<a [^>]*href="\/login"[^>]*>Log In<\/a>/, 'nav has Log In → /login');
  assert.match(nav, /<a [^>]*href="\/signup"[^>]*>Sign Up<\/a>/, 'nav has Sign Up → /signup');
};
const tryRegister = async (email) => {
  const agent = request.agent(app);
  const _csrf = await csrfToken(agent, '/login');
  const r = await agent.post('/signup').type('form').send({ _csrf, name: 'Walk In', email, password: 'correct-horse-battery', confirm: 'correct-horse-battery', business_name: 'Walk In Shop', phone: '+234 803 000 0001', accept_terms: 'on', 'cf-turnstile-response': 'x' });
  const { rows } = await pool.query('SELECT count(*)::int AS n FROM users WHERE email = $1', [email]);
  return { status: r.status, saved: rows[0].n };
};

for (const name of ['keysMissing', 'emailOnly', 'turnstileOnly', 'keysButNotApproved', 'keysButInviteOnly']) {
  test(`closed (${name}): home keeps Log In and Sign Up, says "Opening Soon", and /signup is the closed page`, async () => {
    await use(name);
    const home = await request(app).get('/').expect(200);
    assertNav(home.text);
    assert.match(home.text, /data-home-signup data-open="no"[^>]*>Sign Up — Opening Soon</);
    assert.doesNotMatch(home.text, /Create Your (Free )?Business Account/, 'never promise registration that is closed');

    const login = await request(app).get('/login').expect(200);
    assert.match(login.text, /data-signup-soon[^>]*>Don't have an account\? Business registration opens soon\.[\s\S]*href="\/signup"/);
    assert.doesNotMatch(login.text, /data-signup-cta|Create an account/);

    const closed = await request(app).get('/signup').expect(404);
    assert.match(closed.text, /data-closed-explained[^>]*>[\s\S]*temporarily closed/);
    assert.match(closed.text, /data-closed-actions[\s\S]*href="\/login"[^>]*data-closed-login[^>]*>Log In<[\s\S]*href="\/forgot-password"[^>]*data-closed-forgot/);
    assert.doesNotMatch(closed.text, /name="business_name"|name="password"/, 'no registration form');
    assert.doesNotMatch(closed.text, /cf-turnstile/);

    const tried = await tryRegister(`walkin-${name.toLowerCase()}@x.test`);
    assert.equal(tried.status, 404, 'posting the form directly is refused too');
    assert.equal(tried.saved, 0);
  });
}

test('open (keys configured and opening allowed): the wording switches to "Create Your Free Business Account"', async () => {
  await use('open');
  const home = await request(app).get('/').expect(200);
  assertNav(home.text);
  assert.match(home.text, /data-home-signup data-open="yes"[^>]*>Create Your Free Business Account</);
  assert.doesNotMatch(home.text, /Opening Soon/);
  const login = await request(app).get('/login').expect(200);
  assert.match(login.text, /data-signup-cta[^>]*>Don't have an account\? <a href="\/signup"[^>]*><strong>Create an account\.<\/strong><\/a>/);
  assert.doesNotMatch(login.text, /data-signup-soon/);
  const form = await request(app).get('/signup').expect(200);
  assert.match(form.text, /name="business_name"/);
  assert.match(form.text, /class="cf-turnstile"/, 'the bot check stays on the open form');
});

test('production approval gate: configuring keys alone never opens registration; approval does', async () => {
  await use('keysButNotApproved');
  assert.equal((await request(app).get('/signup')).status, 404);
  await pool.query("INSERT INTO platform_settings (key, value) VALUES ('public_registration_approved', $1) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value",
    [JSON.stringify({ at: new Date().toISOString(), by: null })]);
  assert.equal((await request(app).get('/signup')).status, 200);
  assert.match((await request(app).get('/').expect(200)).text, /data-open="yes"/);
  await use('keysButNotApproved');
});

test('production approval gate cannot be skipped with ALLOW_SIGNUP=true (not "first")', async () => {
  await use('keysButNotApproved');
  config.signupFirstOnly = false;
  try {
    assert.equal((await request(app).get('/signup')).status, 404);
    assert.match((await request(app).get('/').expect(200)).text, /data-open="no"/);
    const tried = await tryRegister('walkin-allowsignup-true@x.test');
    assert.equal(tried.status, 404);
    assert.equal(tried.saved, 0);
  } finally { config.signupFirstOnly = true; }
});

test('the navigation links lead to the real pages (sign-in form; registration or its closed page)', async () => {
  for (const name of ['keysMissing', 'open']) {
    await use(name);
    const nav = navOf((await request(app).get('/').expect(200)).text);
    const hrefs = [...nav.matchAll(/href="([^"]+)"/g)].map((m) => m[1]);
    assert.deepEqual(hrefs, ['/pricing', '/login', '/signup']);
    const login = await request(app).get('/login').expect(200);
    assert.match(login.text, /<form[^>]*action="\/login"/);
    const signup = await request(app).get('/signup');
    if (name === 'open') { assert.equal(signup.status, 200); assert.match(signup.text, /name="business_name"/); }
    else { assert.equal(signup.status, 404); assert.match(signup.text, /data-closed-explained/); }
  }
});

test('password recovery stays reachable while registration is closed', async () => {
  for (const name of ['keysMissing', 'keysButNotApproved']) {
    await use(name);
    assert.match((await request(app).get('/login').expect(200)).text, /href="\/forgot-password"/);
    assert.equal((await request(app).get('/forgot-password')).status, 200);
    const bad = await request(app).get('/reset-password/not-a-real-token');
    assert.equal(bad.status, 404, 'an unknown reset link is refused, as before');
    assert.match(bad.text, /href="\/forgot-password"/);
  }
});

test('no public customer page links to the Super Admin sign-in or admin pages', async () => {
  for (const name of ['keysMissing', 'open']) {
    await use(name);
    for (const path of ['/', '/login', '/signup', '/forgot-password', '/reset-password/not-a-real-token', '/pricing', '/terms', '/privacy']) {
      const r = await request(app).get(path);
      assert.ok([200, 404].includes(r.status), `${path} → ${r.status}`);
      assert.doesNotMatch(r.text, /href="\/admin/, `${path} (${name}) must not link to /admin`);
    }
  }
});
