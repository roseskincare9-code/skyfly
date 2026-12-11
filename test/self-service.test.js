// Self-service registration, login and free introductory access (product direction of 9 Dec 2026):
// anyone may register without Super Admin help once public registration is opened, but the production
// approval gate (PR #152) still decides whether it is open; a "remember my session" choice; email
// confirmation then Cloudy's guided setup; a configurable free trial with clear dates, owner reminders,
// trial limits and a Cloudy daily cap; nothing deleted at expiry; the Super Admin sees new registrations.
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import request from 'supertest';
import { setup, resetDatabase, csrfToken, adminSignIn, confirmEmailLink } from './helpers.js';
import { settleResetEmails } from '../src/services/passwordReset.js';
import { hashPassword } from '../src/lib/passwords.js';
import { REMEMBER_DAYS } from '../src/routes/auth.js';
import { cloudyAllowance, reserveCloudyMessage, remindTrialOwners, CLOUDY_DAILY_DEFAULTS, limitFor, pageLimit } from '../src/services/entitlements.js';
import { platformSettings, DEFAULT_TRIAL_DAYS } from '../src/services/tenancy.js';
import { ask } from '../src/services/cloudy.js';
import { readFileSync } from 'node:fs';

const PASSWORD = 'correct-horse-battery';
const sender = { provider: 'resend', apiKey: 're_test_0123456789abcdef', fromEmail: 'accounts@skyfly.test', fromName: 'Skyfly' };
// Production-like: the first account is never made Super Admin, registration needs a sender and approval.
const { pool, config, app } = setup({ adminBootstrapFirstAccount: false, allowSignup: true, signupFirstOnly: true, requireEmailForSignup: true,
  requireRegistrationApproval: true, notifyEmail: sender, allowedOrigins: [] });
const mailed = [];
const realFetch = globalThis.fetch;

const setting = (key, v) => pool.query('INSERT INTO platform_settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value', [key, JSON.stringify(v)]);
const approve = () => setting('public_registration_approved', { at: new Date().toISOString(), by: null });
const withdraw = () => setting('public_registration_approved', null);
const count = async (sql, params = []) => (await pool.query(sql, params)).rows[0].n;

async function register(fields) {
  const agent = request.agent(app);
  const page = await agent.get('/signup');
  if (page.status !== 200) return { agent, res: page };
  const _csrf = page.text.match(/name="_csrf" value="([^"]+)"/)[1];
  const res = await agent.post('/signup').type('form').send({ _csrf, password: PASSWORD, confirm: PASSWORD, accept_terms: 'on', ...fields });
  return { agent, res, page };
}
const tokenFor = (email) => {
  const m = [...mailed].reverse().find((x) => x.to.includes(email) && /verify-email\//.test(x.text));
  return m.text.match(/\/verify-email\/([A-Za-z0-9_-]+)/)[1];
};

before(async () => {
  await resetDatabase(pool);
  globalThis.fetch = async (url, opts) => {
    if (String(url).startsWith('https://api.resend.com/')) { mailed.push(JSON.parse(opts.body)); return new Response('{"id":"m"}', { status: 200 }); }
    return realFetch(url, opts);
  };
  await pool.query("INSERT INTO users (email, password_hash, name, is_platform_admin, email_verified_at) VALUES ('admin@skyfly.test', $1, 'Admin', true, now())", [await hashPassword(PASSWORD)]);
  await setting('client_signup', 'open');
  // trial_days is NOT set here: 90 comes from the default (migration 091), as in production.
});
after(async () => { globalThis.fetch = realFetch; await pool.end(); });

describe('login page', () => {
  test('email, password with show/hide, remember my session, Log In, Forgot Password, and the create-account line', async () => {
    await approve();
    const html = (await request(app).get('/login').expect(200)).text;
    assert.match(html, /<label for="email">Email address<\/label>\s*<input id="email" name="email" type="email"/);
    assert.match(html, /<input id="password" name="password" type="password"[^>]*>\s*<button type="button" class="pw-toggle" data-toggle-password="password"[^>]*>Show<\/button>/);
    assert.match(html, /name="remember" type="checkbox" value="1" checked[\s\S]*Remember my session on this device \(30 days\)/);
    assert.match(html, /<button type="submit" data-login-submit>Log In<\/button>/);
    assert.match(html, /href="\/forgot-password"[^>]*>Forgot Password\?<\/a>/);
    assert.match(html, /Don't have an account\? <a href="\/signup" data-create-account><strong>Create an account\.<\/strong><\/a>/);
    assert.match(html, /<script src="\/static\/auth\.js" defer><\/script>/, 'served script (no inline scripts)');
    await request(app).get('/static/auth.js').expect(200).expect('Content-Type', /javascript/);
    // Closed (approval withdrawn): no create-account link, honest wording.
    await withdraw();
    const closed = (await request(app).get('/login').expect(200)).text;
    assert.doesNotMatch(closed, /Create an account|data-create-account/);
    assert.match(closed, /Don't have an account\? Business registration opens soon\./);
  });

  test('"remember my session" keeps the sign-in for 30 days; without it the cookie ends with the browser', async () => {
    await pool.query("INSERT INTO users (email, password_hash, name, email_verified_at) VALUES ('remember@x.test', $1, 'Rem', now())", [await hashPassword(PASSWORD)]);
    const login = async (remember) => {
      const agent = request.agent(app);
      const _csrf = await csrfToken(agent, '/login');
      const res = await agent.post('/login').type('form').send({ _csrf, email: 'remember@x.test', password: PASSWORD, ...(remember ? { remember: '1' } : {}) });
      assert.equal(res.status, 302);
      return res.headers['set-cookie'].find((c) => c.startsWith('skyfly.sid='));
    };
    const kept = await login(true);
    const expires = Date.parse(kept.match(/Expires=([^;]+)/)[1]);
    assert.ok(Math.abs(expires - (Date.now() + REMEMBER_DAYS * 864e5)) < 120e3, `about ${REMEMBER_DAYS} days: ${kept}`);
    assert.match(kept, /HttpOnly/); assert.match(kept, /SameSite=Lax/);
    const browserOnly = await login(false);
    assert.doesNotMatch(browserOnly, /Expires=|Max-Age=/, 'a browser-session cookie');
    const { rows: [a] } = await pool.query("SELECT details FROM audit_log WHERE action = 'login.succeeded' ORDER BY id DESC LIMIT 1");
    assert.equal(a.details.remember, false);
  });

  test('an ended session (logged out elsewhere or expired) is sent back to log in', async () => {
    const agent = request.agent(app);
    const _csrf = await csrfToken(agent, '/login');
    await agent.post('/login').type('form').send({ _csrf, email: 'remember@x.test', password: PASSWORD, remember: '1' }).expect(302);
    await agent.get('/account').expect(200);
    await pool.query("DELETE FROM user_sessions WHERE sess->>'userId' = (SELECT id::text FROM users WHERE email = 'remember@x.test')");
    assert.equal((await agent.get('/account')).headers.location, '/login');
  });
});

describe('self-service registration through the production approval gate', () => {
  test('not approved: the page is closed and a direct POST creates nothing (no bypass)', async () => {
    await withdraw();
    assert.equal((await request(app).get('/signup')).status, 404);
    // A form posted straight to /signup with a valid CSRF token from another page.
    const agent = request.agent(app);
    const _csrf = await csrfToken(agent, '/login');
    const res = await agent.post('/signup').type('form').send({ _csrf, name: 'Walk In', business_name: 'Walk In Shop', email: 'walkin@x.test', password: PASSWORD, confirm: PASSWORD, accept_terms: 'on' });
    assert.equal(res.status, 404);
    assert.equal(await count("SELECT count(*)::int AS n FROM users WHERE email = 'walkin@x.test'"), 0);
    assert.equal(await count("SELECT count(*)::int AS n FROM businesses WHERE name = 'Walk In Shop'"), 0);
  });

  test('approved: six fields only; the owner gets a private trial business in their own time zone, confirms email, then Cloudy setup', async () => {
    await approve();
    const { agent, res, page } = await register({ name: 'Amara Okafor', business_name: 'Amara Bakes', email: 'amara@bakes.test', timezone: 'Europe/London' });
    for (const f of ['name', 'business_name', 'email', 'password', 'confirm', 'accept_terms']) assert.match(page.text, new RegExp(`name="${f}"`), f);
    for (const f of ['phone', 'nin', 'id_document', 'invite', 'whatsapp']) assert.doesNotMatch(page.text, new RegExp(`name="${f}"`), f);
    assert.match(page.text, /data-onboarding-help[^>]*>Need help setting up your business\? <a [^>]*data-support-whatsapp>Speak with our onboarding team/);
    assert.match(page.text, /data-detect-timezone/);
    assert.match(page.text, /data-signup-free[\s\S]*90-day free trial/);
    assert.equal(res.status, 302);
    assert.equal(res.headers.location, '/verify-email');
    const { rows: [u] } = await pool.query("SELECT id, is_platform_admin, must_verify, email_verified_at, terms_version FROM users WHERE email = 'amara@bakes.test'");
    assert.equal(u.is_platform_admin, false);
    assert.equal(u.must_verify, true);
    assert.equal(u.email_verified_at, null);
    assert.ok(u.terms_version);
    const { rows: [b] } = await pool.query(
      "SELECT b.*, (now() AT TIME ZONE b.timezone)::date::text AS today FROM businesses b WHERE owner_id = $1", [u.id]);
    assert.equal(b.name, 'Amara Bakes');
    assert.equal(b.timezone, 'Europe/London');
    assert.equal(b.subscription_status, 'trial');
    assert.equal(b.subscription_started_on, b.today);
    const { rows: [{ end }] } = await pool.query("SELECT ($1::date + 90)::text AS end", [b.today]);
    assert.equal(b.subscription_expires_on, end, '90 days from the setting, not hard-coded');
    assert.equal(b.verification_status, 'unverified');
    const { rows: members } = await pool.query('SELECT user_id, role FROM business_members WHERE business_id = $1', [b.id]);
    assert.deepEqual(members.map((m) => [m.user_id, m.role]), [[u.id, 'owner']]);
    // Before confirming: no dashboard.
    assert.equal((await agent.get(`/businesses/${b.id}`)).headers.location, '/verify-email');
    // The confirmation link leads straight to the guided setup with Cloudy.
    const to = (await confirmEmailLink(agent, tokenFor('amara@bakes.test'))).headers.location;
    assert.equal(to, `/businesses/${b.id}/welcome`);
    const welcome = await agent.get(to).expect(200);
    assert.match(welcome.text, /data-welcome/);
    assert.match(welcome.text, /data-onboarding-help[\s\S]*Speak with our onboarding team/);
    // Only their own business; no Super Admin.
    await agent.get('/admin').expect(404);
  });

  test('an unknown or forged time zone falls back to the default; the business is still created', async () => {
    const { res } = await register({ name: 'Tz Test', business_name: 'Tz Shop', email: 'tz@x.test', timezone: "Mars/Olympus'; DROP TABLE users;--" });
    assert.equal(res.status, 302);
    const { rows: [b] } = await pool.query("SELECT timezone FROM businesses WHERE name = 'Tz Shop'");
    assert.equal(b.timezone, 'Africa/Lagos');
  });

  test('registration from any country: names, emails and time zones outside Nigeria', async () => {
    for (const [name, email, tz] of [['Søren Ålund', 'soren@butik.dk', 'Europe/Copenhagen'], ['María José', 'mj@tienda.mx', 'America/Mexico_City'], ['田中 花子', 'hanako@shop.jp', 'Asia/Tokyo']]) {
      const { res } = await register({ name, business_name: `${name} Store`, email, timezone: tz });
      assert.equal(res.status, 302, email);
      const { rows: [b] } = await pool.query('SELECT b.timezone FROM businesses b JOIN users u ON u.id = b.owner_id WHERE u.email = $1', [email]);
      assert.equal(b.timezone, tz);
    }
  });
});

describe('free introductory access', () => {
  let owner; let biz;
  before(async () => {
    const { agent } = await register({ name: 'Trial Owner', business_name: 'Trial Shop', email: 'trial@shop.test', timezone: 'Africa/Lagos' });
    assert.equal((await confirmEmailLink(agent, tokenFor('trial@shop.test'))).status, 302);
    owner = agent;
    biz = (await pool.query("SELECT * FROM businesses WHERE name = 'Trial Shop'")).rows[0];
  });

  test('the dashboard shows the trial start, last free day, days left and an upgrade link; the subscription page says "Last free day"', async () => {
    const html = (await owner.get(`/businesses/${biz.id}`).expect(200)).text;
    assert.match(html, new RegExp(`data-trial-card data-trial-ends="${biz.subscription_expires_on}" data-days-left="90"`));
    assert.match(html, new RegExp(`data-trial-start>${biz.subscription_started_on}<`));
    assert.match(html, new RegExp(`data-trial-end>${biz.subscription_expires_on} \\(end of day, Africa/Lagos\\)<`));
    assert.match(html, /data-upgrade>View plans and upgrade</);
    assert.match(html, /nothing is deleted/);
    assert.match(html, new RegExp(`data-cloudy-left>${CLOUDY_DAILY_DEFAULTS.trial} of ${CLOUDY_DAILY_DEFAULTS.trial} messages left`));
    const sub = (await owner.get(`/businesses/${biz.id}/subscription`).expect(200)).text;
    assert.match(sub, /<dt>Last free day<\/dt><dd data-paid-until>/);
    assert.match(sub, /data-sub-status="trial">Free trial</);
  });

  test('default free access is 90 days for new registrations (no Super Admin save needed); the migration keeps a value a Super Admin chose; existing trials keep their dates', async () => {
    assert.equal(DEFAULT_TRIAL_DAYS, 90);
    assert.equal((await platformSettings(pool)).trialDays, 90);
    const { rows: [note] } = await pool.query("SELECT value FROM platform_settings WHERE key = 'trial_days_default_changed'");
    assert.deepEqual([note.value.from, note.value.to, note.value.via], [7, 90, 'migration 091'], 'the change from 7 is recorded');
    const sql = readFileSync(new URL('../migrations/091_cloudy_usage_and_trial_default.sql', import.meta.url), 'utf8');
    // A business registered earlier with a 7-day trial keeps its dates when the default changes.
    const { rows: [old] } = await pool.query("INSERT INTO businesses (owner_id, name, slug, subscription_status, subscription_started_on, subscription_expires_on) SELECT id, 'Old Trial', 'old-trial', 'trial', current_date - 2, current_date + 5 FROM users WHERE email = 'trial@shop.test' RETURNING id, subscription_expires_on");
    await setting('trial_days', 7);
    await pool.query(sql); // as on an installation still at the old seeded 7
    assert.equal((await platformSettings(pool)).trialDays, 90);
    assert.equal((await pool.query('SELECT subscription_expires_on FROM businesses WHERE id = $1', [old.id])).rows[0].subscription_expires_on, old.subscription_expires_on);
    await setting('trial_days', 30);
    await pool.query(sql); // a value chosen by a Super Admin is never overwritten
    assert.equal((await platformSettings(pool)).trialDays, 30);
    await setting('trial_days', 90);
  });

  test('a Super Admin sets the introductory period (e.g. 60, 365); out-of-range values are refused; each save is audited', async () => {
    const admin = request.agent(app);
    await adminSignIn(admin, { email: 'admin@skyfly.test', password: PASSWORD });
    const save = async (trial_days, extra = {}) => {
      const _csrf = await csrfToken(admin, '/admin/settings');
      return admin.post('/admin/settings').type('form').send({ _csrf, client_signup: 'open', trial_days: String(trial_days), ...extra });
    };
    const form = (await admin.get('/admin/settings').expect(200)).text;
    assert.match(form, /name="trial_days" type="number" min="0" max="365"/);
    assert.match(form, /data-limits-for="trial"/);
    assert.match(form, /name="limit_trial_cloudy_messages_per_day"/);
    assert.equal((await save(60)).status, 302);
    assert.equal((await platformSettings(pool)).trialDays, 60);
    assert.equal((await save(366)).status, 400);
    assert.equal((await save(-1)).status, 400);
    assert.equal((await platformSettings(pool)).trialDays, 60, 'nothing saved on an error');
    assert.equal((await save(90, { limit_trial_team_members: '1', limit_trial_landing_pages: '1', limit_trial_cloudy_messages_per_day: '2' })).status, 302);
    const s = await platformSettings(pool);
    assert.equal(s.trialDays, 90);
    assert.deepEqual(s.planLimits.trial, { landing_pages: 1, team_members: 1, cloudy_messages_per_day: 2 });
    const { rows: [a] } = await pool.query("SELECT details FROM audit_log WHERE action = 'admin.settings_updated' ORDER BY id DESC LIMIT 1");
    assert.equal(a.details.trialDays, 90);
    assert.equal(a.details.planLimits.trial.cloudy_messages_per_day, 2);
    // The existing trial keeps its dates.
    assert.equal((await pool.query('SELECT subscription_expires_on FROM businesses WHERE id = $1', [biz.id])).rows[0].subscription_expires_on, biz.subscription_expires_on);
  });

  test('trial limits apply during the trial only (team size, landing pages); a paid plan uses its own limits', async () => {
    const s = await platformSettings(pool);
    assert.equal(limitFor(s, { subscription_status: 'trial', plan: 'business_pro' }, 'team_members'), 1);
    assert.equal(limitFor(s, { subscription_status: 'active', plan: 'business_pro' }, 'team_members'), null);
    assert.equal(pageLimit(s, { subscription_status: 'trial', max_landing_pages: 5 }), 1);
    assert.equal(pageLimit(s, { subscription_status: 'active', max_landing_pages: 5 }), 5);
    const _csrf = await csrfToken(owner, `/businesses/${biz.id}/team`);
    const invite = await owner.post(`/businesses/${biz.id}/team/invite`).type('form').send({ _csrf, email: 'helper@shop.test', role: 'staff' });
    assert.equal(invite.status, 403);
    assert.match(invite.text, /up to 1 team member/);
    await pool.query("INSERT INTO landing_pages (business_id, name, slug, status) VALUES ($1, 'First', 'trial-first', 'active')", [biz.id]);
    const _c2 = await csrfToken(owner, `/businesses/${biz.id}/landing-pages`);
    const page = await owner.post(`/businesses/${biz.id}/landing-pages`).type('form').send({ _csrf: _c2, name: 'Second', slug: 'trial-second' });
    assert.equal(page.status, 302);
    assert.match(decodeURIComponent(page.headers.location), /up to 1 landing page/);
    assert.equal(await count("SELECT count(*)::int AS n FROM landing_pages WHERE slug = 'trial-second'"), 0);
  });

  test('Cloudy has a transparent daily cap (never unlimited): refused at the limit before any AI call; internal businesses are not capped', async () => {
    // Two messages already used today (the trial limit set above is 2).
    await pool.query("INSERT INTO cloudy_usage (business_id, source) VALUES ($1, 'ask'), ($1, 'onboarding')", [biz.id]);
    const a = await cloudyAllowance(pool, biz.id);
    assert.deepEqual(a, { limit: 2, used: 2, left: 0 });
    await assert.rejects(reserveCloudyMessage(pool, { businessId: biz.id, source: 'ask' }, (m, st) => Object.assign(new Error(m), { status: st })), (e) => e.status === 429 && /daily limit during the free trial/.test(e.message));
    // Through the guided setup and the Command Center: no AI call is made (the AI key is a stand-in that would fail).
    config.analyst = { apiKey: 'sk-test-not-real', model: 'x' };
    let aiCalls = 0;
    const before = globalThis.fetch;
    globalThis.fetch = async (url, opts) => { if (/openai|anthropic/.test(String(url))) aiCalls += 1; return before(url, opts); };
    try {
      const _csrf = await csrfToken(owner, `/businesses/${biz.id}/welcome?step=cloudy`);
      const w = await owner.post(`/businesses/${biz.id}/welcome/cloudy/message`).type('form').send({ _csrf, message: 'We sell bread' });
      assert.equal(w.status, 429);
      assert.match(w.text, /daily limit during the free trial|the daily limit/);
      const d = await owner.post(`/businesses/${biz.id}/cloudy/ask`).type('form').send({ _csrf, message: 'Plan my week' });
      assert.equal(d.status, 429, 'the Command Center is capped too');
      assert.match(d.text, /daily limit/);
      assert.equal(aiCalls, 0, 'no paid AI call past the limit');
    } finally { globalThis.fetch = before; delete config.analyst; }
    const html = (await owner.get(`/businesses/${biz.id}`).expect(200)).text;
    assert.match(html, /data-cloudy-left>0 of 2 messages left/);
    const { rows: [internal] } = await pool.query("INSERT INTO businesses (owner_id, name, slug, subscription_status) SELECT id, 'Skyfly Own', 'skyfly-own', 'internal' FROM users WHERE email = 'admin@skyfly.test' RETURNING id");
    assert.deepEqual(await cloudyAllowance(pool, internal.id), { limit: null, used: null, left: null });
  });

  test('atomic accounting: 30 simultaneous reservations against a limit of 5 give exactly 5; the rest are refused', async () => {
    const { rows: [b] } = await pool.query("INSERT INTO businesses (owner_id, name, slug, subscription_status, subscription_expires_on) SELECT id, 'Race Shop', 'race-shop', 'trial', current_date + 30 FROM users WHERE email = 'trial@shop.test' RETURNING id");
    await setting('plan_limits', { ...(await platformSettings(pool)).planLimits, trial: { cloudy_messages_per_day: 5 } });
    const mk = (m, st) => Object.assign(new Error(m), { status: st });
    const results = await Promise.allSettled(Array.from({ length: 30 }, () => reserveCloudyMessage(pool, { businessId: b.id, source: 'ask' }, mk)));
    assert.equal(results.filter((r) => r.status === 'fulfilled').length, 5, 'exactly the allowance');
    assert.ok(results.filter((r) => r.status === 'rejected').every((r) => r.reason.status === 429), 'the rest are refused with 429');
    assert.equal(await count('SELECT count(*)::int AS n FROM cloudy_usage WHERE business_id = $1', [b.id]), 5);
    // Another business is not affected by this one's usage.
    const { rows: [other] } = await pool.query("INSERT INTO businesses (owner_id, name, slug, subscription_status, subscription_expires_on) SELECT id, 'Other Race', 'other-race', 'trial', current_date + 30 FROM users WHERE email = 'trial@shop.test' RETURNING id");
    assert.equal((await cloudyAllowance(pool, other.id)).left, 5);
    // A released reservation (the AI call failed) gives the message back.
    const got = results.find((r) => r.status === 'fulfilled').value;
    await got.release();
    assert.equal((await cloudyAllowance(pool, b.id)).left, 1);
    // Usage older than 24 hours no longer counts.
    await pool.query("UPDATE cloudy_usage SET created_at = now() - interval '25 hours' WHERE business_id = $1", [b.id]);
    assert.equal((await cloudyAllowance(pool, b.id)).left, 5);
  });

  test('atomic accounting through Cloudy itself: 12 simultaneous questions with an allowance of 3 make exactly 3 AI calls; failed AI calls do not use the allowance', async () => {
    const { rows: [b] } = await pool.query("INSERT INTO businesses (owner_id, name, slug, subscription_status, subscription_expires_on) SELECT id, 'Ask Race', 'ask-race', 'trial', current_date + 30 FROM users WHERE email = 'trial@shop.test' RETURNING id");
    await setting('plan_limits', { ...(await platformSettings(pool)).planLimits, trial: { cloudy_messages_per_day: 3 } });
    config.analyst = { apiKey: 'sk-test-not-real', model: 'gpt-4.1-mini', apiBase: 'http://ai.test' };
    let aiCalls = 0; let fail = false;
    const prev = globalThis.fetch;
    globalThis.fetch = async (url, opts) => {
      if (String(url).startsWith('http://ai.test/')) {
        aiCalls += 1;
        await new Promise((r) => setTimeout(r, 50)); // a slow answer widens the race
        if (fail) return new Response('{"error":{"message":"boom"}}', { status: 500 });
        return new Response(JSON.stringify({ output_text: 'Here is your answer.' }), { status: 200 });
      }
      return prev(url, opts);
    };
    try {
      const results = await Promise.allSettled(Array.from({ length: 12 }, (_, i) => ask(pool, config, { businessId: b.id, userId: null, question: `Question ${i}` })));
      assert.equal(results.filter((r) => r.status === 'fulfilled').length, 3);
      assert.equal(aiCalls, 3, 'never more paid AI calls than the allowance');
      assert.ok(results.filter((r) => r.status === 'rejected').every((r) => r.reason.status === 429));
      assert.equal(await count('SELECT count(*)::int AS n FROM cloudy_usage WHERE business_id = $1', [b.id]), 3);
      // A failing AI call releases its reservation.
      await pool.query('DELETE FROM cloudy_usage WHERE business_id = $1', [b.id]);
      fail = true;
      await assert.rejects(ask(pool, config, { businessId: b.id, userId: null, question: 'Will fail' }), /could not answer/);
      assert.equal(await count('SELECT count(*)::int AS n FROM cloudy_usage WHERE business_id = $1', [b.id]), 0, 'a failed answer is not counted');
    } finally { globalThis.fetch = prev; delete config.analyst; }
  });

  test('owners are emailed 7 and 3 days before the last day and on it, once each; test businesses never', async () => {
    await pool.query("UPDATE businesses SET subscription_expires_on = (now() AT TIME ZONE timezone)::date + 3 WHERE id = $1", [biz.id]);
    await pool.query("INSERT INTO businesses (owner_id, name, slug, subscription_status, subscription_expires_on) SELECT id, 'Demo (test)', 'demo-test', 'trial', current_date + 3 FROM users WHERE email = 'trial@shop.test'");
    mailed.length = 0;
    const first = await remindTrialOwners(pool, config);
    assert.ok(first.some((r) => r.business === biz.id && r.threshold === '3d' && r.status === 'sent'));
    const mine = mailed.filter((m) => m.to.includes('trial@shop.test'));
    assert.equal(mine.length, 1);
    assert.match(mine[0].subject, /free trial ends in 3 days/);
    assert.match(mine[0].text, /Nothing is deleted when a trial ends/);
    assert.ok(!mailed.some((m) => /Demo \(test\)/.test(m.text)));
    await remindTrialOwners(pool, config);
    assert.equal(mailed.filter((m) => m.to.includes('trial@shop.test')).length, 1, 'once per threshold');
  });

  test('after the last free day the workspace pauses (subscription page still open); nothing is deleted', async () => {
    await pool.query("INSERT INTO products (business_id, code, name, price_minor) VALUES ($1, 'brd', 'Bread', 150000)", [biz.id]);
    const before = await count('SELECT count(*)::int AS n FROM products WHERE business_id = $1', [biz.id]);
    await pool.query("UPDATE businesses SET subscription_expires_on = (now() AT TIME ZONE timezone)::date - 1 WHERE id = $1", [biz.id]);
    const locked = await owner.get(`/businesses/${biz.id}/products`);
    assert.equal(locked.status, 402);
    assert.match(locked.text, /Nothing has been deleted/);
    await owner.get(`/businesses/${biz.id}/subscription`).expect(200);
    assert.equal((await pool.query('SELECT subscription_status FROM businesses WHERE id = $1', [biz.id])).rows[0].subscription_status, 'expired');
    assert.equal(await count('SELECT count(*)::int AS n FROM products WHERE business_id = $1', [biz.id]), before);
    assert.equal(await count('SELECT count(*)::int AS n FROM businesses WHERE id = $1', [biz.id]), 1);
  });
});

describe('Super Admin visibility and separation', () => {
  test('new registrations: business, owner, registered date, trial dates, account, subscription and verification status', async () => {
    const admin = request.agent(app);
    await adminSignIn(admin, { email: 'admin@skyfly.test', password: PASSWORD });
    const html = (await admin.get('/admin').expect(200)).text;
    const card = html.match(/<div class="card" data-registrations>([\s\S]*?)<\/table>/)[1];
    const { rows: [b] } = await pool.query("SELECT id, subscription_started_on, subscription_expires_on FROM businesses WHERE name = 'Amara Bakes'");
    const row = card.match(new RegExp(`data-registration="${b.id}">([\\s\\S]*?)</tr>`))[1];
    assert.match(row, /Amara Bakes[\s\S]*amara@bakes\.test · self-service/);
    assert.match(row, /data-registered>/);
    assert.match(row, new RegExp(`data-trial-dates>${b.subscription_started_on} → ${b.subscription_expires_on}<`));
    assert.match(row, /data-account-status>Email confirmed</);
    assert.match(row, /data-sub-status>Trial</);
    assert.match(row, /data-verification="unverified">Not verified</);
    const page = (await admin.get(`/admin/businesses/${b.id}`).expect(200)).text;
    assert.match(page, /data-verification="unverified">Not verified/);
  });

  test('business owners never see other businesses or Super Admin pages, and cannot mark themselves verified', async () => {
    const agent = request.agent(app);
    const _csrf = await csrfToken(agent, '/login');
    await agent.post('/login').type('form').send({ _csrf, email: 'amara@bakes.test', password: PASSWORD }).expect(302);
    const { rows: [mine] } = await pool.query("SELECT id FROM businesses WHERE name = 'Amara Bakes'");
    const { rows: [other] } = await pool.query("SELECT id FROM businesses WHERE name = 'Tz Shop'");
    await agent.get(`/businesses/${mine.id}`).expect(200);
    for (const path of ['', '/orders', '/products', '/settings', '/subscription', '/welcome']) assert.equal((await agent.get(`/businesses/${other.id}${path}`)).status, 404, path);
    for (const path of ['/admin', '/admin/settings', `/admin/businesses/${mine.id}`, '/admin/login']) assert.equal((await agent.get(path)).status, 404, path);
    // No route sets the verification status; the settings form ignores a forged field.
    const _c = await csrfToken(agent, `/businesses/${mine.id}/settings`);
    await agent.post(`/businesses/${mine.id}/settings`).type('form').send({ _csrf: _c, name: 'Amara Bakes', verification_status: 'verified' });
    assert.equal((await pool.query('SELECT verification_status FROM businesses WHERE id = $1', [mine.id])).rows[0].verification_status, 'unverified');
    await assert.rejects(pool.query("UPDATE businesses SET verification_status = 'gold' WHERE id = $1", [mine.id]), /verification_status/);
  });
});

describe('password recovery', () => {
  test('request → secure email → one-time, hashed, time-limited link → new password works, old one does not', async () => {
    mailed.length = 0;
    const agent = request.agent(app);
    const _csrf = await csrfToken(agent, '/forgot-password');
    const sent = await agent.post('/forgot-password').type('form').send({ _csrf, email: 'amara@bakes.test' }).expect(200);
    await settleResetEmails();
    assert.match(sent.text, /a link to choose a new password is on its way/);
    assert.match(sent.text, /data-back-to-login/);
    const token = mailed.at(-1).text.match(/\/reset-password\/([A-Za-z0-9_-]+)/)[1];
    const { rows: stored } = await pool.query("SELECT pr.token_hash, pr.expires_at - pr.created_at AS life FROM password_resets pr JOIN users u ON u.id = pr.user_id WHERE u.email = 'amara@bakes.test'");
    assert.equal(stored.length, 1);
    assert.notEqual(stored[0].token_hash, token, 'only a hash is stored');
    assert.equal(stored[0].life.hours ?? 0, 1, '60 minutes');
    const form = await agent.get(`/reset-password/${token}`).expect(200);
    assert.match(form.text, /data-toggle-password="password"/);
    const _c = form.text.match(/name="_csrf" value="([^"]+)"/)[1];
    const NEW = 'a-brand-new-password-42';
    const done = await agent.post(`/reset-password/${token}`).type('form').send({ _csrf: _c, password: NEW, confirm: NEW }).expect(200);
    assert.match(done.text, /Log in with the new password/);
    assert.equal((await agent.get(`/reset-password/${token}`)).status, 404, 'single use');
    const fresh = request.agent(app);
    const _l = await csrfToken(fresh, '/login');
    assert.equal((await fresh.post('/login').type('form').send({ _csrf: _l, email: 'amara@bakes.test', password: PASSWORD })).status, 401);
    assert.equal((await fresh.post('/login').type('form').send({ _csrf: _l, email: 'amara@bakes.test', password: NEW })).status, 302);
    // An expired link does not work.
    await pool.query("UPDATE password_resets SET used_at = NULL, expires_at = now() - interval '1 minute'");
    assert.equal((await request(app).get(`/reset-password/${token}`)).status, 404);
  });
});
