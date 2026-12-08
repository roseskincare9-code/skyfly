// One-time test registration links: while public registration is by invitation only, a Super Admin's link lets
// ONE person through the real registration (bot check, email confirmation, guided setup), and only once those
// protections are set up. Email goes to a local stand-in; Cloudflare's siteverify is simulated.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import request from 'supertest';
import { setup, resetDatabase, csrfToken, signUp, adminSignIn } from './helpers.js';

const mail = [];
const mock = createServer((req, res) => {
  let body = ''; req.on('data', (c) => { body += c; });
  req.on('end', () => { mail.push(JSON.parse(body || '{}')); res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ id: `m${mail.length}` })); });
});
await new Promise((r) => mock.listen(0, r));
const realFetch = globalThis.fetch;
let letAll = false;
globalThis.fetch = async (url, opts) => {
  if (String(url).includes('/turnstile/v0/siteverify')) {
    const ok = letAll || new URLSearchParams(String(opts.body)).get('response') === 'pass-token';
    return new Response(JSON.stringify(ok ? { success: true } : { success: false, 'error-codes': ['invalid-input-response'] }), { status: 200 });
  }
  return realFetch(url, opts);
};
const turnstile = { siteKey: '1x00000000000000000000AA', secretKey: 'test-secret-not-real' };
const { pool, config, app } = setup({
  allowSignup: true, signupFirstOnly: true, requireEmailForSignup: true, requireCaptchaForSignup: true, publicBaseUrl: 'https://skyfly.test',
  emailApiBase: `http://127.0.0.1:${mock.address().port}`, authIpLimit: 1000,
  notifyEmail: { provider: 'resend', apiKey: 're_test_0123456789abcdef', fromEmail: 'accounts@skyfly.test', fromName: 'Skyfly' }, turnstile,
});
const PASSWORD = 'correct-horse-battery';
let admin;
before(async () => {
  await resetDatabase(pool);
  letAll = true; config.turnstile = null; config.requireCaptchaForSignup = false;
  admin = await signUp(app, { name: 'Founder', email: 'founder@skyfly.test' });
  await adminSignIn(admin, { email: 'founder@skyfly.test' });
  letAll = false; config.turnstile = turnstile; config.requireCaptchaForSignup = true;
  await pool.query("UPDATE platform_settings SET value = '\"invite_only\"' WHERE key = 'client_signup'"); // registration closed
});
after(async () => { mock.close(); await pool.end(); globalThis.fetch = realFetch; });

const newLink = async () => {
  const _csrf = await csrfToken(admin, '/admin/settings');
  const r = await admin.post('/admin/signup-test-link').type('form').send({ _csrf });
  assert.equal(r.status, 200);
  return r.text.match(/https:\/\/skyfly\.test(\/signup\?test=[A-Za-z0-9_-]{43})/)[1];
};
const register = async (agent, email, extra = {}) => {
  const _csrf = await csrfToken(agent, '/login');
  return agent.post('/signup').type('form').send({ _csrf, name: 'Tess', email, password: PASSWORD, confirm: PASSWORD, business_name: `Tess ${email.split('@')[0]} (test)`, phone: '+234 803 000 0009', accept_terms: 'on', 'cf-turnstile-response': 'pass-token', ...extra });
};

test('by invitation only: the public registration page and form are closed', async () => {
  const agent = request.agent(app);
  assert.equal((await agent.get('/signup')).status, 404);
  assert.equal((await register(agent, 'walkin@x.test')).status, 404);
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM users WHERE email = 'walkin@x.test'")).rows[0].n, 0);
});

test('only a Super Admin can create a link; it is shown once and only its hash is stored', async () => {
  await pool.query("INSERT INTO users (email, password_hash, name, email_verified_at) SELECT 'shop@x.test', password_hash, 'Shop', now() FROM users WHERE email = 'founder@skyfly.test'");
  const owner = request.agent(app);
  let _csrf = await csrfToken(owner, '/login');
  assert.equal((await owner.post('/login').type('form').send({ _csrf, email: 'shop@x.test', password: PASSWORD })).status, 302);
  _csrf = await csrfToken(owner, '/account');
  const r = await owner.post('/admin/signup-test-link').type('form').send({ _csrf });
  assert.notEqual(r.status, 200);
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM signup_test_links')).rows[0].n, 0);
  const link = await newLink();
  const token = link.split('=')[1];
  const { rows } = await pool.query('SELECT token_hash FROM signup_test_links');
  assert.equal(rows.length, 1); assert.notEqual(rows[0].token_hash, token); assert.match(rows[0].token_hash, /^[0-9a-f]{64}$/);
  const page = await admin.get('/admin/settings');
  assert.doesNotMatch(page.text, new RegExp(token), 'not shown again');
  assert.match(page.text, /Not used yet/);
});

test('the link never opens registration while the bot check or email confirmation is not set up', async () => {
  const link = await newLink();
  config.turnstile = null;
  try {
    const r = await request.agent(app).get(link);
    assert.equal(r.status, 404); assert.match(r.text, /data-test-link="not_ready"/);
  } finally { config.turnstile = turnstile; }
});

test('with the link: the real registration (bot check required, email confirmation) for ONE account', async () => {
  const link = await newLink();
  const tess = request.agent(app);
  const open = await tess.get(link);
  assert.equal(open.status, 303); assert.equal(open.headers.location, '/signup', 'the secret leaves the address bar');
  const page = await tess.get('/signup');
  assert.equal(page.status, 200);
  assert.match(page.text, /data-test-registration/); assert.match(page.text, /class="cf-turnstile"/);
  assert.equal((await register(tess, 'tess@x.test', { 'cf-turnstile-response': 'bot' })).status, 400, 'the bot check still applies');
  const r = await register(tess, 'tess@x.test');
  assert.equal(r.status, 302); assert.equal(r.headers.location, '/verify-email');
  const { rows: [u] } = await pool.query("SELECT id, must_verify, email_verified_at FROM users WHERE email = 'tess@x.test'");
  assert.deepEqual([u.must_verify, u.email_verified_at], [true, null]);
  assert.ok(mail.some((m) => JSON.stringify(m.to).includes('tess@x.test') && /Confirm your email/.test(m.subject)));
  const { rows: [l] } = await pool.query('SELECT used_at, used_by FROM signup_test_links WHERE used_by = $1', [u.id]);
  assert.ok(l.used_at);
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM audit_log WHERE action = 'signup_test_link.used' AND user_id = $1", [u.id])).rows[0].n, 1);
  // An ordinary owner of their own new business: never a Super Admin.
  assert.equal((await pool.query('SELECT is_platform_admin FROM users WHERE id = $1', [u.id])).rows[0].is_platform_admin, false);
  assert.equal((await tess.get('/admin')).status === 200, false, 'no Super Admin area');
  // Used: another person with the same link, or the same browser again, is refused.
  const other = request.agent(app);
  const again = await other.get(link);
  assert.equal(again.status, 404); assert.match(again.text, /data-test-link="invalid"/);
  const out = await csrfToken(tess, '/verify-email');
  await tess.post('/logout').type('form').send({ _csrf: out });
  assert.equal((await tess.get('/signup')).status, 404);
});

test('an expired link is refused; a duplicate email does not use the link up', async () => {
  const link = await newLink();
  const agent = request.agent(app);
  assert.equal((await agent.get(link)).status, 303);
  const dup = await register(agent, 'tess@x.test');
  assert.equal(dup.status, 409);
  const ok = await register(agent, 'tess2@x.test');
  assert.equal(ok.status, 302, 'the link still worked after the duplicate was refused');
  const expired = await newLink();
  await pool.query("UPDATE signup_test_links SET expires_at = now() - interval '1 minute' WHERE used_at IS NULL");
  const r = await request.agent(app).get(expired);
  assert.equal(r.status, 404); assert.match(r.text, /data-test-link="invalid"/);
  assert.equal((await request.agent(app).get('/signup?test=made-up')).status, 404);
});

test('a Super Admin can revoke an unused link; it then stops working; used links cannot be revoked', async () => {
  const link = await newLink();
  const { rows: [l] } = await pool.query('SELECT id FROM signup_test_links ORDER BY id DESC LIMIT 1');
  let _csrf = await csrfToken(admin, '/admin/settings');
  const r = await admin.post(`/admin/signup-test-link/${l.id}/revoke`).type('form').send({ _csrf });
  assert.equal(r.headers.location, '/admin/settings?done=revoked');
  const refused = await request.agent(app).get(link);
  assert.equal(refused.status, 404); assert.match(refused.text, /data-test-link="invalid"/);
  const { rows: [used] } = await pool.query('SELECT id FROM signup_test_links WHERE used_by IS NOT NULL LIMIT 1');
  _csrf = await csrfToken(admin, '/admin/settings');
  assert.equal((await admin.post(`/admin/signup-test-link/${used.id}/revoke`).type('form').send({ _csrf })).headers.location, '/admin/settings?done=not_revoked');
  // A business owner cannot revoke.
  const { rows: [l2] } = await pool.query("INSERT INTO signup_test_links (token_hash, expires_at) VALUES (repeat('a', 64), now() + interval '1 hour') RETURNING id");
  const owner = request.agent(app);
  _csrf = await csrfToken(owner, '/login');
  await owner.post('/login').type('form').send({ _csrf, email: 'shop@x.test', password: PASSWORD });
  _csrf = await csrfToken(owner, '/account');
  await owner.post(`/admin/signup-test-link/${l2.id}/revoke`).type('form').send({ _csrf });
  assert.equal((await pool.query('SELECT revoked_at FROM signup_test_links WHERE id = $1', [l2.id])).rows[0].revoked_at, null);
});

test('audit log: creation, use, refusals (used / expired / revoked / unknown), expiry and revocation are recorded', async () => {
  const { logExpiredTestLinks } = await import('../src/services/signupTestLinks.js');
  await pool.query("UPDATE signup_test_links SET expires_at = now() - interval '1 minute' WHERE used_at IS NULL AND revoked_at IS NULL");
  const n = await logExpiredTestLinks(pool);
  assert.ok(n >= 1);
  assert.equal(await logExpiredTestLinks(pool), 0, 'each expiry logged once');
  const { rows } = await pool.query("SELECT action, details->>'reason' AS reason FROM audit_log WHERE action LIKE 'signup_test_link.%'");
  const seen = new Set(rows.map((r) => (r.reason ? `${r.action}:${r.reason}` : r.action)));
  for (const a of ['signup_test_link.created', 'signup_test_link.used', 'signup_test_link.revoked', 'signup_test_link.expired',
    'signup_test_link.refused:used', 'signup_test_link.refused:expired', 'signup_test_link.refused:revoked', 'signup_test_link.refused:unknown']) assert.ok(seen.has(a), a);
  const token = (await pool.query("SELECT details::text AS d FROM audit_log WHERE action LIKE 'signup_test_link.%'")).rows.map((r) => r.d ?? '').join(' ');
  assert.doesNotMatch(token, /[A-Za-z0-9_-]{43}/, 'no link secret in the audit log');
});

test('production: adding the keys never opens registration; a Super Admin opens it explicitly, and can close it', async () => {
  config.requireRegistrationApproval = true;
  try {
    await pool.query("UPDATE platform_settings SET value = '\"open\"' WHERE key = 'client_signup'");
    const visitor = request.agent(app);
    const closed = await visitor.get('/signup');
    assert.equal(closed.status, 404, 'keys set and "Anyone may sign up", but not opened by a Super Admin');
    assert.match(closed.text, /data-reason="setup"/);
    let _csrf = await csrfToken(admin, '/admin/settings');
    let r = await admin.post('/admin/registration').type('form').send({ _csrf, action: 'open' });
    assert.match(r.headers.location, /reg_refused/, 'the confirmation box is required');
    assert.equal((await visitor.get('/signup')).status, 404);
    config.turnstile = null;
    _csrf = await csrfToken(admin, '/admin/settings');
    r = await admin.post('/admin/registration').type('form').send({ _csrf, action: 'open', confirm: 'yes' });
    assert.match(r.headers.location, /reg_refused/, 'never without the bot check');
    config.turnstile = turnstile;
    _csrf = await csrfToken(admin, '/admin/settings');
    r = await admin.post('/admin/registration').type('form').send({ _csrf, action: 'open', confirm: 'yes' });
    assert.equal(r.headers.location, '/admin/settings?done=reg_opened');
    assert.equal((await visitor.get('/signup')).status, 200);
    _csrf = await csrfToken(admin, '/admin/settings');
    await admin.post('/admin/registration').type('form').send({ _csrf, action: 'close' });
    assert.equal((await visitor.get('/signup')).status, 404);
    const acts = (await pool.query("SELECT action FROM audit_log WHERE action LIKE 'admin.public_registration_%' ORDER BY id")).rows.map((x) => x.action);
    assert.deepEqual(acts, ['admin.public_registration_opened', 'admin.public_registration_closed']);
  } finally {
    config.requireRegistrationApproval = false; config.turnstile = turnstile;
    await pool.query("UPDATE platform_settings SET value = '\"invite_only\"' WHERE key = 'client_signup'");
  }
});
