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
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM audit_log WHERE action = 'signup.via_test_link'")).rows[0].n, 1);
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
