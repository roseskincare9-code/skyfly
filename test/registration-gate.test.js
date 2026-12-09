// The registration approval gate under every configuration. Public registration is open only when ALL hold:
// ALLOW_SIGNUP allows it, the email sender and the bot check are configured, "New clients" says "Anyone may sign
// up" and (production) a Super Admin has approved opening it. Saving keys never opens it; ALLOW_SIGNUP=true cannot
// skip the approval. Also: the Platform settings save (all or nothing, audited, approval withdrawn by "invitation
// only") and the read-only registration state on /healthz that the deploy check reports.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import request from 'supertest';
import { setup, resetDatabase, signUp, csrfToken, adminSignIn } from './helpers.js';

const turnstile = { siteKey: '1x00000000000000000000AA', secretKey: 'test-secret-not-real' };
const sender = { provider: 'resend', apiKey: 're_test_0123456789abcdef', fromEmail: 'accounts@skyfly.test', fromName: 'Skyfly' };
const { pool, config, app } = setup({
  allowSignup: true, signupFirstOnly: true, requireEmailForSignup: true, requireCaptchaForSignup: true,
  publicBaseUrl: 'https://skyfly.test', emailApiBase: 'http://127.0.0.1:9', authIpLimit: 1000,
});
let admin;
before(async () => {
  await resetDatabase(pool);
  config.requireEmailForSignup = false; config.requireCaptchaForSignup = false;
  admin = await signUp(app, { name: 'Founder', email: 'founder@skyfly.test' });
  await adminSignIn(admin, { email: 'founder@skyfly.test' });
  config.requireEmailForSignup = true; config.requireCaptchaForSignup = true;
});
after(async () => { await pool.end(); });

const setNewClients = (v) => pool.query('UPDATE platform_settings SET value = $1 WHERE key = $2', [JSON.stringify(v), 'client_signup']);
const setApproved = (yes) => (yes
  ? pool.query("INSERT INTO platform_settings (key, value) VALUES ('public_registration_approved', $1) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value", [JSON.stringify({ at: new Date().toISOString(), by: null })])
  : pool.query("DELETE FROM platform_settings WHERE key = 'public_registration_approved'"));
let n = 0;
const tryRegister = async () => {
  n += 1;
  const email = `walkin-${n}@x.test`;
  const agent = request.agent(app);
  const _csrf = await csrfToken(agent, '/login');
  const r = await agent.post('/signup').type('form').send({ _csrf, name: 'Walk In', email, password: 'correct-horse-battery', confirm: 'correct-horse-battery', business_name: `Walk In ${n}`, phone: '+234 803 000 0001', accept_terms: 'on', 'cf-turnstile-response': 'x' });
  const { rows } = await pool.query('SELECT count(*)::int AS n FROM users WHERE email = $1', [email]);
  return { status: r.status, saved: rows[0].n };
};

test('every combination: open only with ALLOW_SIGNUP, email, bot check, "Anyone may sign up" and (production) approval', async () => {
  const modes = ['off', 'true', 'first'];
  let checked = 0; let opened = 0;
  try {
    for (const mode of modes) for (const email of [false, true]) for (const bot of [false, true])
      for (const newClients of ['open', 'invite_only']) for (const approvalRequired of [false, true]) for (const approved of [false, true]) {
        config.allowSignup = mode !== 'off'; config.signupFirstOnly = mode === 'first';
        config.notifyEmail = email ? sender : null; config.turnstile = bot ? turnstile : null;
        config.requireRegistrationApproval = approvalRequired;
        await setNewClients(newClients); await setApproved(approved);
        const expectOpen = mode !== 'off' && email && bot
          && (approvalRequired ? approved && newClients === 'open' : mode === 'true' || newClients === 'open');
        const label = `ALLOW_SIGNUP=${mode} email=${email} bot=${bot} newClients=${newClients} approvalRequired=${approvalRequired} approved=${approved}`;
        const page = await request(app).get('/signup');
        assert.equal(page.status, expectOpen ? 200 : 404, `/signup: ${label}`);
        // The public home page follows the same rule (never "Create Your Business Account" while closed).
        const home = await request(app).get('/').expect(200);
        assert.match(home.text, new RegExp(`data-home-signup data-open="${expectOpen ? 'yes' : 'no'}"`), `home: ${label}`);
        const login = await request(app).get('/login').expect(200);
        assert.match(login.text, expectOpen ? /data-signup-cta/ : /data-signup-soon/, `login: ${label}`);
        if (expectOpen) { assert.match(page.text, /name="business_name"/); opened += 1; } else {
          const tried = await tryRegister();
          assert.equal(tried.status, 404, `POST /signup: ${label}`);
          assert.equal(tried.saved, 0, `no account: ${label}`);
        }
        checked += 1;
      }
  } finally {
    config.allowSignup = true; config.signupFirstOnly = true; config.notifyEmail = null; config.turnstile = null;
    config.requireRegistrationApproval = false; await setNewClients('invite_only'); await setApproved(false);
  }
  assert.equal(checked, 96);
  assert.equal(opened, 8, 'approval required: 2 open states (ALLOW_SIGNUP true|first + keys + open + approved); not required: 6 (as before)');
});

test('the Super Admin cannot approve while email, bot check or "Anyone may sign up" is missing, nor without confirming', async () => {
  config.requireRegistrationApproval = true;
  try {
    const attempt = async (body) => {
      const _csrf = await csrfToken(admin, '/admin/settings');
      return (await admin.post('/admin/registration').type('form').send({ _csrf, action: 'open', ...body })).headers.location;
    };
    await setNewClients('open');
    config.notifyEmail = null; config.turnstile = turnstile;
    assert.match(await attempt({ confirm: 'yes' }), /reg_refused/, 'no email sender');
    config.notifyEmail = sender; config.turnstile = null;
    assert.match(await attempt({ confirm: 'yes' }), /reg_refused/, 'no bot check');
    config.turnstile = turnstile;
    await setNewClients('invite_only');
    assert.match(await attempt({ confirm: 'yes' }), /reg_refused/, 'New clients is invitation only');
    await setNewClients('open');
    assert.match(await attempt({}), /reg_refused/, 'not confirmed');
    assert.equal((await pool.query("SELECT count(*)::int AS n FROM platform_settings WHERE key = 'public_registration_approved' AND value ? 'at'")).rows[0].n, 0);
    assert.equal(await attempt({ confirm: 'yes' }), '/admin/settings?done=reg_opened');
    assert.equal((await request(app).get('/signup')).status, 200);
  } finally {
    config.requireRegistrationApproval = false; config.notifyEmail = null; config.turnstile = null;
  }
});

test('"By invitation only" saved in Platform settings withdraws the approval; both are audited; healthz and the page show the value', async () => {
  config.requireRegistrationApproval = true; config.notifyEmail = sender; config.turnstile = turnstile;
  try {
    await setNewClients('open'); await setApproved(true);
    assert.equal((await request(app).get('/signup')).status, 200);
    const before = (await pool.query('SELECT max(id) AS id FROM audit_log')).rows[0].id;
    const _csrf = await csrfToken(admin, '/admin/settings');
    const r = await admin.post('/admin/settings').type('form').send({ _csrf, client_signup: 'invite_only', trial_days: '7', renewal_instructions: '' });
    assert.equal(r.headers.location, '/admin/settings?done=1');
    assert.equal((await request(app).get('/signup')).status, 404);
    const acts = (await pool.query('SELECT action, details FROM audit_log WHERE id > $1 ORDER BY id', [before])).rows;
    assert.deepEqual(acts.map((a) => a.action), ['admin.public_registration_closed', 'admin.settings_updated']);
    assert.equal(acts[1].details.clientSignup, 'invite_only');
    const st = (await pool.query("SELECT value FROM platform_settings WHERE key = 'public_registration_approved'")).rows[0];
    assert.ok(!st?.value?.at, 'approval withdrawn');
    // Re-opening "Anyone may sign up" does not bring the approval back.
    const _csrf2 = await csrfToken(admin, '/admin/settings');
    await admin.post('/admin/settings').type('form').send({ _csrf: _csrf2, client_signup: 'open', trial_days: '7' }).expect(302);
    assert.equal((await request(app).get('/signup')).status, 404, 'approval must be given again');

    const health = (await request(app).get('/healthz').expect(200)).body;
    assert.equal(health.registration.newClients, 'open');
    assert.equal(health.registration.approved, false);
    assert.ok(health.registration.newClientsSavedAt);
    assert.doesNotMatch(JSON.stringify(health), /founder@skyfly\.test/, 'no account details');
    const page = await admin.get('/admin/settings?done=1').expect(200);
    assert.match(page.text, /data-new-clients-now data-value="open"[\s\S]*Anyone may sign up[\s\S]*Last saved [^<]* by founder@skyfly\.test/);
    assert.match(page.text, /role="status">Saved\.</);
  } finally {
    config.requireRegistrationApproval = false; config.notifyEmail = null; config.turnstile = null;
    await setNewClients('invite_only'); await setApproved(false);
  }
});

test('the production state today (no keys, "open" saved): choosing "By invitation only" saves, is audited and is visible', async () => {
  config.requireRegistrationApproval = true; config.notifyEmail = null; config.turnstile = null;
  try {
    await setNewClients('open');
    const form = await admin.get('/admin/settings').expect(200);
    // "Anyone may sign up" is shown selected but disabled while the keys are missing; the other option still saves.
    assert.match(form.text, /<option value="open" selected disabled>/);
    const _csrf = await csrfToken(admin, '/admin/settings');
    const r = await admin.post('/admin/settings').type('form').send({ _csrf, client_signup: 'invite_only', trial_days: '7', renewal_instructions: '' });
    assert.equal(r.status, 302);
    assert.equal((await pool.query("SELECT value FROM platform_settings WHERE key = 'client_signup'")).rows[0].value, 'invite_only');
    assert.equal((await request(app).get('/healthz')).body.registration.newClients, 'invite_only');
    assert.match((await request(app).get('/signup')).text, /data-reason="invite_only"/);
  } finally { config.requireRegistrationApproval = false; }
});

test('an invalid value saves nothing at all (no half-saved settings) and says so', async () => {
  await setNewClients('open');
  const before = (await pool.query("SELECT count(*)::int AS n FROM audit_log WHERE action = 'admin.settings_updated'")).rows[0].n;
  const _csrf = await csrfToken(admin, '/admin/settings');
  const r = await admin.post('/admin/settings').type('form').send({ _csrf, client_signup: 'invite_only', trial_days: '9', renewal_instructions: 'changed', limit_business_pro_landing_pages: 'lots' });
  assert.equal(r.status, 400);
  assert.match(r.text, /Nothing was saved/);
  assert.match(r.text, /data-registration-approval|data-new-clients-now/, 'the full page, not a reduced one');
  assert.equal((await pool.query("SELECT value FROM platform_settings WHERE key = 'client_signup'")).rows[0].value, 'open');
  assert.notEqual((await pool.query("SELECT value FROM platform_settings WHERE key = 'trial_days'")).rows[0]?.value, 9);
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM audit_log WHERE action = 'admin.settings_updated'")).rows[0].n, before);
  await setNewClients('invite_only');
});
