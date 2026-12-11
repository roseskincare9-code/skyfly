// Email confirmation links and automated link scanners. Mail security gateways (Outlook Safe Links,
// Gmail, antivirus) and chat link previews open every link in an email, sometimes several times, before
// the person does. Opening a confirmation link therefore only shows a page with a "Confirm my email"
// button; the one-time link is used only when that button is pressed (a POST with the page's CSRF token).
// Also: links stay single-use and expire, accounts that never needed confirming are not locked out, and
// public registration stays closed while this runs with a production-like configuration.
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import request from 'supertest';
import { setup, resetDatabase, csrfToken, confirmEmailLink, adminSignIn, signUp } from './helpers.js';
import { hashPassword } from '../src/lib/passwords.js';

const PASSWORD = 'correct-horse-battery';
const sender = { provider: 'resend', apiKey: 're_test_0123456789abcdef', fromEmail: 'accounts@skyfly.test', fromName: 'Skyfly' };
const turnstile = { siteKey: '1x00000000000000000000AA', secretKey: 'test-secret-not-real' };
// Production-like: sender and bot check configured, registration needs an explicit Super Admin approval
// (never given here), and nothing reaches a real email provider.
const { pool, config, app } = setup({
  allowSignup: true, signupFirstOnly: true, requireRegistrationApproval: true, publicBaseUrl: 'https://skyfly.test',
  emailApiBase: 'http://127.0.0.1:9', authIpLimit: 1000, allowedOrigins: [],
});
const sha256 = (v) => createHash('sha256').update(v).digest('hex');

let ids = {};
// An account made by public registration (must confirm its email) with a business, and a link for it.
async function newRegistrant(email, business) {
  const { rows: [u] } = await pool.query(
    'INSERT INTO users (email, password_hash, name, must_verify) VALUES ($1, $2, $3, true) RETURNING id', [email, await hashPassword(PASSWORD), business]);
  const { rows: [b] } = await pool.query("INSERT INTO businesses (owner_id, name, slug, currency) VALUES ($1, $2, $3, 'NGN') RETURNING id", [u.id, business, business.toLowerCase().replace(/\W+/g, '-')]);
  await pool.query("INSERT INTO business_members (business_id, user_id, role) VALUES ($1, $2, 'owner')", [b.id, u.id]);
  return { user: u.id, biz: b.id, token: await linkFor(u.id) };
}
async function linkFor(userId, hours = 48) {
  const token = randomBytes(32).toString('base64url');
  await pool.query('UPDATE email_verifications SET used_at = now() WHERE user_id = $1 AND used_at IS NULL', [userId]);
  await pool.query('INSERT INTO email_verifications (user_id, token_hash, expires_at) VALUES ($1, $2, now() + make_interval(hours => $3))', [userId, sha256(token), hours]);
  return token;
}
const linkState = async (token) => (await pool.query('SELECT used_at FROM email_verifications WHERE token_hash = $1', [sha256(token)])).rows[0];
const verifiedAt = async (userId) => (await pool.query('SELECT email_verified_at FROM users WHERE id = $1', [userId])).rows[0].email_verified_at;
const signIn = async (email, password = PASSWORD) => {
  const agent = request.agent(app);
  const _csrf = await csrfToken(agent, '/login');
  const r = await agent.post('/login').type('form').send({ _csrf, email, password });
  return { agent, r };
};

before(async () => {
  await resetDatabase(pool);
  // The Super Admin and an owner who existed before email confirmation was switched on (no sender yet).
  const admin = await signUp(app, { name: 'Founder', email: 'founder@skyfly.test' });
  await adminSignIn(admin, { email: 'founder@skyfly.test' });
  const { rows: [old] } = await pool.query(
    "INSERT INTO users (email, password_hash, name) VALUES ('early@shop.test', $1, 'Early Owner') RETURNING id", [await hashPassword(PASSWORD)]);
  const { rows: [b] } = await pool.query("INSERT INTO businesses (owner_id, name, slug, currency) VALUES ($1, 'Early Shop', 'early-shop', 'NGN') RETURNING id", [old.id]);
  await pool.query("INSERT INTO business_members (business_id, user_id, role) VALUES ($1, $2, 'owner')", [b.id, old.id]);
  ids = { early: old.id, earlyBiz: b.id };
  // Now the sender and bot check are configured, as they will be in production.
  config.notifyEmail = sender; config.turnstile = turnstile;
});
after(async () => { await pool.end(); });

describe('link scanners', () => {
  test('opening the link (GET, HEAD, again, from elsewhere, as a prefetch) never uses it; the page has a Confirm button', async () => {
    const r = await newRegistrant('scan@shop.test', 'Scan Shop');
    const path = `/verify-email/${r.token}`;
    const scanners = [
      () => request(app).get(path),
      () => request(app).get(path).set('User-Agent', 'Mozilla/5.0 (compatible; SafeLinks scanner)'),
      () => request(app).head(path),
      () => request(app).get(path).set('Purpose', 'prefetch').set('Sec-Purpose', 'prefetch'),
      () => request(app).get(path).set('User-Agent', 'Slackbot-LinkExpanding 1.0'),
      () => request(app).options(path),
    ];
    for (const [i, open] of scanners.entries()) {
      const res = await open();
      assert.ok([200, 204, 403, 404].includes(res.status), `scanner ${i}: HTTP ${res.status}`);
      assert.equal((await linkState(r.token)).used_at, null, `scanner ${i} did not use the link`);
      assert.equal(await verifiedAt(r.user), null, `scanner ${i} did not confirm the account`);
    }
    const page = await request(app).get(path).expect(200);
    assert.match(page.text, /data-verify-email-confirm/);
    assert.match(page.text, new RegExp(`<form method="post" action="${path}">`));
    assert.match(page.text, /<button type="submit" data-confirm-email>Confirm my email<\/button>/);
    assert.match(page.text, /scan@shop\.test/);
    assert.equal(page.headers['cache-control'], 'no-store');
    assert.equal(page.headers['referrer-policy'], 'no-referrer', 'the link is not passed on to other sites');
    // A scanner that follows the form without the page's CSRF token (or with a made-up one) is refused.
    assert.equal((await request(app).post(path).type('form').send({})).status, 403);
    assert.equal((await request(app).post(path).type('form').send({ _csrf: 'made-up' })).status, 403);
    assert.equal((await linkState(r.token)).used_at, null, 'still unused');
    // The person presses the button: confirmed once.
    const done = await confirmEmailLink(request.agent(app), r.token);
    assert.equal(done.status, 302);
    assert.equal(done.headers.location, '/login', 'opened in another browser: sign in next');
    assert.ok(await verifiedAt(r.user));
    const { rows } = await pool.query("SELECT count(*)::int AS n FROM audit_log WHERE action = 'email.verified' AND user_id = $1", [r.user]);
    assert.equal(rows[0].n, 1);
  });

  test('signed in, the button leads straight on to the owner\'s own guided setup; the dashboard opens', async () => {
    const r = await newRegistrant('owner@glow.test', 'Glow Shop');
    await pool.query('INSERT INTO business_onboarding (business_id) VALUES ($1)', [r.biz]);
    const { agent, r: signed } = await signIn('owner@glow.test');
    assert.equal(signed.status, 302);
    assert.equal((await agent.get(`/businesses/${r.biz}`)).headers.location, '/verify-email', 'not confirmed yet');
    await agent.get(`/verify-email/${r.token}`).expect(200);
    assert.equal((await agent.get(`/businesses/${r.biz}`)).headers.location, '/verify-email', 'opening the link alone confirms nothing');
    const done = await confirmEmailLink(agent, r.token);
    assert.equal(done.headers.location, `/businesses/${r.biz}/welcome`);
    await agent.get(`/businesses/${r.biz}`).expect(200);
  });
});

describe('single use and expiry', () => {
  test('a link works once: after the button, both the page and the button refuse it', async () => {
    const r = await newRegistrant('once@shop.test', 'Once Shop');
    const agent = request.agent(app);
    const page = await agent.get(`/verify-email/${r.token}`).expect(200);
    const _csrf = page.text.match(/name="_csrf" value="([^"]+)"/)[1];
    await agent.post(`/verify-email/${r.token}`).type('form').send({ _csrf }).expect(302);
    const first = await verifiedAt(r.user);
    assert.equal((await agent.post(`/verify-email/${r.token}`).type('form').send({ _csrf })).status, 410, 'pressing again');
    assert.equal((await request(app).get(`/verify-email/${r.token}`)).status, 410, 'opening again');
    assert.equal((await confirmEmailLink(request.agent(app), r.token)).status, 410);
    assert.equal((await verifiedAt(r.user)).getTime(), first.getTime(), 'confirmed once');
  });

  test('two presses at the same moment: only one uses the link', async () => {
    const r = await newRegistrant('race@shop.test', 'Race Shop');
    const a = request.agent(app); const b = request.agent(app);
    const ta = (await a.get(`/verify-email/${r.token}`)).text.match(/name="_csrf" value="([^"]+)"/)[1];
    const tb = (await b.get(`/verify-email/${r.token}`)).text.match(/name="_csrf" value="([^"]+)"/)[1];
    const res = await Promise.all([a.post(`/verify-email/${r.token}`).type('form').send({ _csrf: ta }), b.post(`/verify-email/${r.token}`).type('form').send({ _csrf: tb })]);
    assert.deepEqual(res.map((x) => x.status).sort(), [302, 410]);
  });

  test('an expired link is refused by the page and by the button; a made-up or malformed link too', async () => {
    const r = await newRegistrant('late@shop.test', 'Late Shop');
    const agent = request.agent(app);
    const page = await agent.get(`/verify-email/${r.token}`).expect(200);
    const _csrf = page.text.match(/name="_csrf" value="([^"]+)"/)[1];
    await pool.query("UPDATE email_verifications SET expires_at = now() - interval '1 second' WHERE token_hash = $1", [sha256(r.token)]);
    // The page was opened while the link was valid; it expires before the button is pressed.
    const late = await agent.post(`/verify-email/${r.token}`).type('form').send({ _csrf });
    assert.equal(late.status, 410); assert.match(late.text, /not valid any more/);
    assert.equal((await request(app).get(`/verify-email/${r.token}`)).status, 410);
    assert.equal(await verifiedAt(r.user), null);
    for (const fake of ['x'.repeat(43), randomBytes(32).toString('base64url'), 'short', "x'%20OR%201=1--".padEnd(45, 'x')]) {
      assert.equal((await request(app).get(`/verify-email/${fake}`)).status, 410, fake);
      assert.equal((await confirmEmailLink(request.agent(app), fake)).status, 410, fake);
    }
  });

  test('sending a new link stops the earlier one, even if the earlier page is still open', async () => {
    const r = await newRegistrant('again@shop.test', 'Again Shop');
    const agent = request.agent(app);
    const page = await agent.get(`/verify-email/${r.token}`).expect(200);
    const _csrf = page.text.match(/name="_csrf" value="([^"]+)"/)[1];
    const fresh = await linkFor(r.user);
    assert.equal((await agent.post(`/verify-email/${r.token}`).type('form').send({ _csrf })).status, 410);
    assert.equal((await confirmEmailLink(request.agent(app), fresh)).status, 302);
  });
});

describe('nobody is locked out', () => {
  test('an owner from before email confirmation, and the Super Admin, sign in and work as before', async () => {
    const { agent, r } = await signIn('early@shop.test');
    assert.equal(r.status, 302);
    assert.doesNotMatch(r.headers.location, /verify-email/);
    await agent.get(`/businesses/${ids.earlyBiz}`).expect(200);
    const admin = request.agent(app);
    await adminSignIn(admin, { email: 'founder@skyfly.test' });
    await admin.get('/admin').expect(200);
  });

  test('an account that registered and has not confirmed can still sign in, ask for a new link and confirm', async () => {
    const r = await newRegistrant('pending@shop.test', 'Pending Shop');
    const { agent, r: signed } = await signIn('pending@shop.test');
    assert.equal(signed.status, 302);
    await agent.get('/verify-email').expect(200);
    assert.equal((await confirmEmailLink(agent, r.token)).status, 302);
    await agent.get(`/businesses/${r.biz}`).expect(200);
  });
});

describe('registration stays closed', () => {
  test('with sender and bot check configured but no approval: /signup is closed and a sign-up is refused', async () => {
    assert.equal((await request(app).get('/signup')).status, 404);
    const agent = request.agent(app);
    const _csrf = await csrfToken(agent, '/login');
    const r = await agent.post('/signup').type('form').send({ _csrf, name: 'Walk In', email: 'walkin@x.test', password: PASSWORD, confirm: PASSWORD, business_name: 'Walk In', accept_terms: 'on', 'cf-turnstile-response': 'x' });
    assert.notEqual(r.status, 302);
    assert.equal((await pool.query("SELECT count(*)::int AS n FROM users WHERE email = 'walkin@x.test'")).rows[0].n, 0);
    const { rows } = await pool.query("SELECT key FROM platform_settings WHERE key = 'public_registration_approved'");
    assert.equal(rows.length, 0, 'nothing here approved registration');
  });
});
