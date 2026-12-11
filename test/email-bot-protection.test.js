// Skyfly's own emails use one professional layout (escaped, with a plain-text copy); the "forgot password" page
// is guarded by the bot check (Turnstile) like registration; finishing the guided setup emails the owner once.
// Email goes to a local stand-in for Resend and Turnstile is simulated here: this proves Skyfly's side only,
// not delivery by the real services (that is checked live once the keys are set).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import request from 'supertest';
import { setup, resetDatabase, csrfToken, signUp, adminSignIn, openClientSignup, confirmEmailLink } from './helpers.js';
import { settleResetEmails } from '../src/services/passwordReset.js';
import { skyflyEmail } from '../src/lib/emailLayout.js';

const mail = [];
const mock = createServer((req, res) => {
  let body = ''; req.on('data', (c) => { body += c; });
  req.on('end', () => { mail.push(JSON.parse(body || '{}')); res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ id: `m${mail.length}` })); });
});
await new Promise((r) => mock.listen(0, r));
const realFetch = globalThis.fetch;
let letAll = false; // only while the founder account is created in before()
globalThis.fetch = async (url, opts) => {
  if (String(url).includes('/turnstile/v0/siteverify')) {
    const ok = letAll || new URLSearchParams(String(opts.body)).get('response') === 'pass-token';
    return new Response(JSON.stringify(ok ? { success: true } : { success: false, 'error-codes': ['timeout-or-duplicate'] }), { status: 200 });
  }
  return realFetch(url, opts);
};
const turnstile = { siteKey: '1x00000000000000000000AA', secretKey: 'test-secret-not-real' };
const { pool, config, app } = setup({
  allowSignup: true, signupFirstOnly: true, publicBaseUrl: 'https://skyfly.test', emailApiBase: `http://127.0.0.1:${mock.address().port}`, authIpLimit: 1000,
  notifyEmail: { provider: 'resend', apiKey: 're_test_0123456789abcdef', fromEmail: 'accounts@skyfly.test', fromName: 'Skyfly' }, turnstile,
});
let owner; let A;
before(async () => {
  await resetDatabase(pool);
  letAll = true; config.turnstile = null;
  const admin = await signUp(app, { name: 'Founder', email: 'founder@skyfly.test' });
  await adminSignIn(admin, { email: 'founder@skyfly.test' });
  letAll = false; config.turnstile = turnstile; mail.length = 0;
});
after(async () => { mock.close(); await pool.end(); });

const forgot = async (form) => {
  const agent = request.agent(app);
  const page = await agent.get('/forgot-password');
  const _csrf = page.text.match(/name="_csrf" value="([^"]+)"/)[1];
  const res = await agent.post('/forgot-password').type('form').send({ _csrf, ...form });
  await settleResetEmails(); // the reset email goes out just after the page answers
  return { page, res };
};

test('the layout escapes every value and has a plain-text copy with the link', () => {
  const { html, text } = skyflyEmail({ greeting: 'Hi <b>Eve</b>,', paragraphs: ['A & B'], button: { label: 'Go', url: 'https://x.test/a?b=1&c="2"' } });
  assert.match(html, /Hi &lt;b&gt;Eve&lt;\/b&gt;,/); assert.doesNotMatch(html, /<b>Eve/);
  assert.match(html, /href="https:\/\/x\.test\/a\?b=1&amp;c=&quot;2&quot;"/);
  assert.match(text, /Go: https:\/\/x\.test\/a\?b=1&c="2"/);
  assert.doesNotMatch(html, /<img/, 'no remote images or tracking pixels');
});

test('forgot password: the page shows the bot check; without a valid token nothing is sent', async () => {
  const { page, res } = await forgot({ email: 'founder@skyfly.test' });
  assert.match(page.text, /class="cf-turnstile"[^>]*data-sitekey="1x00000000000000000000AA"/);
  assert.match(page.headers['content-security-policy'], /challenges\.cloudflare\.com/);
  assert.equal(res.status, 400); assert.match(res.text, /security check did not complete/);
  const expired = await forgot({ email: 'founder@skyfly.test', 'cf-turnstile-response': 'expired-token' });
  assert.equal(expired.res.status, 400);
  assert.equal(mail.length, 0);
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM audit_log WHERE action = 'password_reset.blocked'")).rows[0].n, 2);
});

test('forgot password with a valid token: one branded reset email, link inside, same answer for unknown addresses', async () => {
  const { res } = await forgot({ email: 'founder@skyfly.test', 'cf-turnstile-response': 'pass-token' });
  assert.equal(res.status, 200); assert.match(res.text, /If that address has a Skyfly account/);
  assert.equal(mail.length, 1);
  const m = mail.pop();
  assert.equal(m.subject, 'Reset your Skyfly password');
  assert.match(m.html, /Choose a new password/); assert.match(m.html, /by ScaleForge Business Hub/);
  assert.match(m.text, /https:\/\/skyfly\.test\/reset-password\/[A-Za-z0-9_-]+/);
  const unknown = await forgot({ email: 'nobody@nowhere.test', 'cf-turnstile-response': 'pass-token' });
  assert.match(unknown.res.text, /If that address has a Skyfly account/); assert.equal(mail.length, 0);
});

test('registration sends the branded verification email', async () => {
  await openClientSignup(pool);
  owner = request.agent(app);
  const page = await owner.get('/signup');
  const _csrf = page.text.match(/name="_csrf" value="([^"]+)"/)[1];
  const r = await owner.post('/signup').type('form').send({ _csrf, name: 'Ada <Glow>', email: 'ada@glow.test', password: 'correct-horse-battery', confirm: 'correct-horse-battery', business_name: 'Glow Beauty Empire', phone: '+234 803 000 0000', accept_terms: 'on', 'cf-turnstile-response': 'pass-token' });
  assert.equal(r.status, 302);
  A = (await pool.query("SELECT id FROM businesses WHERE name = 'Glow Beauty Empire'")).rows[0].id;
  const m = mail.find((x) => /Confirm your email/.test(x.subject));
  assert.ok(m, 'verification email sent');
  assert.match(m.html, /Hi Ada &lt;Glow&gt;,/); assert.match(m.html, /Confirm my email/);
  const link = m.text.match(/https:\/\/skyfly\.test(\/verify-email\/[A-Za-z0-9_-]+)/)[1];
  assert.equal((await confirmEmailLink(owner, link.slice('/verify-email/'.length))).status, 302);
  mail.length = 0;
});

test('finishing the guided setup emails the owner once, listing only what is really still to do', async () => {
  const _csrf = await csrfToken(owner, `/businesses/${A}/welcome`);
  await owner.post(`/businesses/${A}/welcome/finish`).type('form').send({ _csrf }).expect(302);
  assert.equal(mail.length, 1);
  const m = mail[0];
  assert.equal(m.subject, 'Glow Beauty Empire is set up on Skyfly');
  assert.ok(JSON.stringify(m.to).includes('ada@glow.test'));
  assert.match(m.text, /Add your products and prices/); assert.doesNotMatch(m.text, /optional/);
  assert.match(m.text, /https:\/\/skyfly\.test\/businesses\/\d+/);
  await owner.post(`/businesses/${A}/welcome/finish`).type('form').send({ _csrf }).expect(302);
  assert.equal(mail.length, 1, 'not sent again');
});
