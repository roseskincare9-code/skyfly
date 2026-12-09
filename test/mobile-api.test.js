// The mobile app API (/api/v1): off by default; per-device tokens with rotation and reuse detection; the same
// sign-in rules, role permissions, subscription gate and tenant isolation as the website; no Super Admin power;
// devices listed and signed out remotely; password change/reset and disabled accounts end app sessions.
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import request from 'supertest';
import { setup, resetDatabase, signUp, openClientSignup, csrfToken } from './helpers.js';
import { hashPassword } from '../src/lib/passwords.js';

const PASSWORD = 'correct-horse-battery';
const { pool, config, app } = setup({ mobileApi: true, authIpLimit: 1000 });
const off = setup({ mobileApi: false });
let A; let B; let orderA; let orderB;
const one = async (q, p) => (await pool.query(q, p)).rows[0];
const login = (email, password = PASSWORD, extra = {}) => request(app).post('/api/v1/auth/login').send({ email, password, device_name: 'Test phone', platform: 'android', ...extra });
const as = (t) => ({ get: (u) => request(app).get(u).set('Authorization', `Bearer ${t}`), post: (u, b = {}) => request(app).post(u).set('Authorization', `Bearer ${t}`).send(b), put: (u, b = {}) => request(app).put(u).set('Authorization', `Bearer ${t}`).send(b), del: (u) => request(app).delete(u).set('Authorization', `Bearer ${t}`) });
const order = async (businessId, ref) => (await pool.query(
  `INSERT INTO orders (business_id, reference, access_token, idempotency_key, request_fingerprint, status, customer_name, phone, address, currency, total_minor)
   VALUES ($1, $2, 'tok', $3, 'fp', 'pending', 'Ngozi Customer', '+2348030000000', '12 Allen Avenue, Ikeja', 'NGN', 1500000) RETURNING id`,
  [businessId, ref, `idem-${ref}-0123456789`])).rows[0].id;

before(async () => {
  await resetDatabase(pool);
  await signUp(app, { name: 'Founder', email: 'founder@skyfly.test' });
  await openClientSignup(pool);
  await signUp(app, { name: 'Ada', email: 'ada@glow.test', business: 'Glow Beauty Empire' });
  await signUp(app, { name: 'Ben', email: 'ben@prime.test', business: 'Prime Properties' });
  A = (await one("SELECT id FROM businesses WHERE name = 'Glow Beauty Empire'")).id;
  B = (await one("SELECT id FROM businesses WHERE name = 'Prime Properties'")).id;
  const { rows: [s] } = await pool.query("INSERT INTO users (email, password_hash, name, email_verified_at) VALUES ('staff@glow.test', $1, 'Sade Staff', now()) RETURNING id", [await hashPassword(PASSWORD)]);
  await pool.query("INSERT INTO business_members (business_id, user_id, role) VALUES ($1, $2, 'staff')", [A, s.id]);
  orderA = await order(A, 'GLW-0001'); orderB = await order(B, 'PRM-0001');
});
after(async () => { await pool.end(); await off.pool.end(); });

describe('switch and sign-in', () => {
  test('the whole API answers 404 unless MOBILE_API_ENABLED=yes', async () => {
    assert.equal((await request(off.app).post('/api/v1/auth/login').send({ email: 'ada@glow.test', password: PASSWORD })).status, 404);
    assert.deepEqual((await request(app).get('/api/v1/')).body, { api: 'skyfly', version: 1 });
  });
  test('wrong password 401 (same message for unknown addresses); right password gives a token pair, nothing secret stored', async () => {
    assert.equal((await login('ada@glow.test', 'wrong-password-x')).status, 401);
    const unknown = await login('nobody@x.test');
    assert.equal(unknown.status, 401); assert.equal(unknown.body.error, 'invalid_credentials');
    const r = await login('ada@glow.test');
    assert.equal(r.status, 200);
    assert.match(r.body.access_token, /^sfa_/); assert.match(r.body.refresh_token, /^sfr_/);
    assert.equal(r.body.expires_in, 900);
    const row = await one('SELECT access_hash, refresh_hash, platform, device_name FROM mobile_sessions WHERE id = $1', [r.body.session_id]);
    assert.equal(row.platform, 'android'); assert.equal(row.device_name, 'Test phone');
    assert.ok(!JSON.stringify(row).includes(r.body.access_token.slice(4)) && row.access_hash.length === 64, 'only hashes are stored');
  });
  test('no token, a bad token or a refresh token used as access token: 401', async () => {
    assert.equal((await request(app).get('/api/v1/me')).status, 401);
    assert.equal((await as('sfa_not-a-real-token-000000000000').get('/api/v1/me')).status, 401);
    const r = await login('ada@glow.test');
    assert.equal((await as(r.body.refresh_token).get('/api/v1/me')).status, 401);
  });
  test('an expired access token is refused; refresh rotates; a reused refresh token ends the device session', async () => {
    const r = await login('ada@glow.test');
    await pool.query("UPDATE mobile_sessions SET access_expires_at = now() - interval '1 second' WHERE id = $1", [r.body.session_id]);
    assert.equal((await as(r.body.access_token).get('/api/v1/me')).status, 401);
    const n = await request(app).post('/api/v1/auth/refresh').send({ refresh_token: r.body.refresh_token });
    assert.equal(n.status, 200); assert.notEqual(n.body.refresh_token, r.body.refresh_token);
    assert.equal((await as(n.body.access_token).get('/api/v1/me')).status, 200);
    const reuse = await request(app).post('/api/v1/auth/refresh').send({ refresh_token: r.body.refresh_token });
    assert.equal(reuse.status, 401); assert.equal(reuse.body.error, 'session_revoked');
    assert.equal((await as(n.body.access_token).get('/api/v1/me')).status, 401, 'the stolen-copy case signs the device out');
  });
  test('an unverified email cannot sign in to the app when Skyfly can send verification emails', async () => {
    // A publicly registered account (must_verify) that has not confirmed its email yet.
    await pool.query("UPDATE users SET email_verified_at = NULL, must_verify = true WHERE email = 'ben@prime.test'");
    config.notifyEmail = { provider: 'resend', apiKey: 're_test_0123456789abcdef', fromEmail: 'a@skyfly.test' };
    try {
      const r = await login('ben@prime.test');
      assert.equal(r.status, 403); assert.equal(r.body.error, 'email_not_verified');
    } finally { delete config.notifyEmail; await pool.query("UPDATE users SET email_verified_at = now(), must_verify = false WHERE email = 'ben@prime.test'"); }
  });
  test('an older account that was never asked to confirm its email is not locked out when the sender is switched on', async () => {
    await pool.query("UPDATE users SET email_verified_at = NULL, must_verify = false WHERE email = 'ben@prime.test'");
    config.notifyEmail = { provider: 'resend', apiKey: 're_test_0123456789abcdef', fromEmail: 'a@skyfly.test' };
    try {
      const r = await login('ben@prime.test');
      assert.equal(r.status, 200, JSON.stringify(r.body));
      assert.equal((await as(r.body.access_token).get('/api/v1/me')).status, 200);
    } finally { delete config.notifyEmail; await pool.query("UPDATE users SET email_verified_at = now() WHERE email = 'ben@prime.test'"); }
  });
});

describe('businesses, roles and isolation', () => {
  let ada; let ben; let staff; let founder;
  before(async () => {
    ada = (await login('ada@glow.test')).body.access_token;
    ben = (await login('ben@prime.test')).body.access_token;
    staff = (await login('staff@glow.test')).body.access_token;
    founder = (await login('founder@skyfly.test')).body.access_token;
  });
  test('/me lists only the user\'s own businesses, with their branding', async () => {
    const r = await as(ada).get('/api/v1/me');
    assert.deepEqual(r.body.businesses.map((b) => b.name), ['Glow Beauty Empire']);
    assert.equal(r.body.businesses[0].branding.display_name, 'Glow Beauty Empire');
    assert.equal(r.body.businesses[0].branding.initials, 'GB');
    assert.ok(!JSON.stringify(r.body).includes('Prime Properties'));
  });
  test('dashboard: owner sees sales and waiting work; staff sees order counts only', async () => {
    const o = await as(ada).get(`/api/v1/businesses/${A}`);
    assert.equal(o.status, 200); assert.equal(o.body.orders.pending, 1); assert.ok(o.body.sales); assert.ok(o.body.waiting);
    const s = await as(staff).get(`/api/v1/businesses/${A}`);
    assert.equal(s.status, 200); assert.equal(s.body.orders.pending, 1); assert.equal(s.body.sales, undefined); assert.equal(s.body.waiting, undefined);
    assert.deepEqual(s.body.permissions, ['orders']);
  });
  test('another business\'s IDs answer 404 on every route; its data never appears', async () => {
    for (const [method, url] of [['get', `/api/v1/businesses/${B}`], ['get', `/api/v1/businesses/${B}/orders`], ['get', `/api/v1/businesses/${B}/orders/${orderB}`],
      ['post', `/api/v1/businesses/${B}/orders/${orderB}/status`], ['get', `/api/v1/businesses/${B}/integrations`], ['get', `/api/v1/businesses/${B}/cloudy`],
      ['post', `/api/v1/businesses/${B}/cloudy`], ['get', `/api/v1/businesses/${B}/subscription`], ['get', `/api/v1/businesses/${A}/orders/${orderB}`]]) {
      const r = await as(ada)[method](url, { status: 'cancelled', message: 'hi' });
      assert.equal(r.status, 404, `${method} ${url} → ${r.status}`);
      assert.ok(!JSON.stringify(r.body).includes('Prime') && !JSON.stringify(r.body).includes('PRM-0001'));
    }
    assert.equal((await one('SELECT status FROM orders WHERE id = $1', [orderB])).status, 'pending', 'unchanged');
  });
  test('the platform owner gets NO Super Admin access through the app', async () => {
    assert.equal((await as(founder).get(`/api/v1/businesses/${A}`)).status, 404);
    assert.equal((await as(founder).get(`/api/v1/businesses/${A}/orders`)).status, 404);
  });
  test('roles: staff 403 on Cloudy and integrations, allowed on orders', async () => {
    assert.equal((await as(staff).get(`/api/v1/businesses/${A}/cloudy`)).status, 403);
    assert.equal((await as(staff).get(`/api/v1/businesses/${A}/integrations`)).status, 403);
    assert.equal((await as(staff).get(`/api/v1/businesses/${A}/orders`)).status, 200);
  });
  test('orders: list, detail and a status change recorded in the history and audit log', async () => {
    const l = await as(staff).get(`/api/v1/businesses/${A}/orders`);
    assert.deepEqual(l.body.orders.map((o) => o.reference), ['GLW-0001']);
    const d = await as(staff).get(`/api/v1/businesses/${A}/orders/${orderA}`);
    assert.equal(d.body.order.customer_phone, '+2348030000000');
    assert.equal((await as(staff).post(`/api/v1/businesses/${A}/orders/${orderA}/status`, { status: 'flying' })).status, 400);
    const c = await as(staff).post(`/api/v1/businesses/${A}/orders/${orderA}/status`, { status: 'confirmed', note: 'Called the customer' });
    assert.equal(c.status, 200);
    assert.equal((await one('SELECT status FROM orders WHERE id = $1', [orderA])).status, 'confirmed');
    const h = await one('SELECT from_status, to_status, note FROM order_status_history WHERE order_id = $1', [orderA]);
    assert.deepEqual(h, { from_status: 'pending', to_status: 'confirmed', note: 'Called the customer' });
    assert.ok(await one("SELECT 1 FROM audit_log WHERE action = 'order.fulfillment_status_changed' AND business_id = $1 AND details->>'via' = 'app'", [A]));
  });
  test('Cloudy: the same rules as the website (no AI key here → a clear 409, nothing invented)', async () => {
    const g = await as(ada).get(`/api/v1/businesses/${A}/cloudy`);
    assert.equal(g.status, 200); assert.equal(g.body.ai_ready, false); assert.equal(g.body.agents.length, 6);
    const p = await as(ada).post(`/api/v1/businesses/${A}/cloudy`, { message: 'How are sales?' });
    assert.equal(p.status, 409); assert.equal(p.body.error, 'cloudy_error');
  });
  test('integrations: real states; subscription: status and plans, no way to pay in the app', async () => {
    const i = await as(ada).get(`/api/v1/businesses/${A}/integrations`);
    assert.ok(i.body.integrations.some((c) => c.key === 'meta_ads'));
    const s = await as(ada).get(`/api/v1/businesses/${A}/subscription`);
    assert.equal(s.body.status, 'trial'); assert.ok(s.body.plans.length >= 2); assert.match(s.body.manage_url, /\/subscription$/);
  });
  test('an expired plan blocks the business routes (402) except the subscription status', async () => {
    await pool.query("UPDATE businesses SET subscription_status = 'expired' WHERE id = $1", [A]);
    try {
      const r = await as(ada).get(`/api/v1/businesses/${A}/orders`);
      assert.equal(r.status, 402); assert.equal(r.body.error, 'subscription_expired');
      assert.equal((await as(ada).get(`/api/v1/businesses/${A}/subscription`)).status, 200);
    } finally { await pool.query("UPDATE businesses SET subscription_status = 'trial' WHERE id = $1", [A]); }
  });
});

describe('devices, push and account', () => {
  test('devices are listed; one can be signed out remotely; another user\'s device cannot', async () => {
    const p1 = (await login('ada@glow.test', PASSWORD, { device_name: 'iPhone' })).body;
    const p2 = (await login('ada@glow.test', PASSWORD, { device_name: 'Pixel' })).body;
    const ben = (await login('ben@prime.test')).body;
    const list = await as(p1.access_token).get('/api/v1/me/devices');
    assert.ok(list.body.devices.some((d) => d.id === p2.session_id && !d.current));
    assert.equal((await as(ben.access_token).del(`/api/v1/me/devices/${p2.session_id}`)).status, 404);
    assert.equal((await as(p1.access_token).del(`/api/v1/me/devices/${p2.session_id}`)).status, 200);
    assert.equal((await as(p2.access_token).get('/api/v1/me')).status, 401);
    assert.equal((await as(p1.access_token).post('/api/v1/auth/logout')).status, 200);
    assert.equal((await as(p1.access_token).get('/api/v1/me')).status, 401);
  });
  test('push token: only Expo tokens; one device per token', async () => {
    const a = (await login('ada@glow.test')).body; const b = (await login('ada@glow.test')).body;
    assert.equal((await as(a.access_token).put('/api/v1/me/push-token', { token: 'https://evil.test' })).status, 400);
    const t = 'ExponentPushToken[abcdefghijklmnop1234]';
    await as(a.access_token).put('/api/v1/me/push-token', { token: t });
    await as(b.access_token).put('/api/v1/me/push-token', { token: t });
    const { rows } = await pool.query('SELECT id FROM mobile_sessions WHERE push_token = $1', [t]);
    assert.deepEqual(rows.map((r) => Number(r.id)), [b.session_id]);
  });
  test('account deletion can be requested from the app (password required)', async () => {
    const a = (await login('ben@prime.test')).body;
    assert.equal((await as(a.access_token).post('/api/v1/me/deletion-request', { password: 'nope-nope-nope' })).status, 403);
    assert.equal((await as(a.access_token).post('/api/v1/me/deletion-request', { password: PASSWORD })).status, 200);
    assert.ok(await one("SELECT 1 FROM account_requests r JOIN users u ON u.id = r.user_id WHERE u.email = 'ben@prime.test' AND r.kind = 'deletion' AND r.status = 'open'"));
  });
  test('changing the password on the website signs every phone out', async () => {
    const a = (await login('staff@glow.test')).body;
    const web = request.agent(app);
    const c = await csrfToken(web, '/login');
    await web.post('/login').type('form').send({ _csrf: c, email: 'staff@glow.test', password: PASSWORD }).expect(302);
    const _csrf = await csrfToken(web, '/account');
    await web.post('/account/password').type('form').send({ _csrf, current: PASSWORD, current_password: PASSWORD, password: 'another-long-password', confirm: 'another-long-password' });
    assert.ok(await one("SELECT 1 FROM users WHERE email = 'staff@glow.test' AND password_hash IS NOT NULL"));
    assert.equal((await as(a.access_token).get('/api/v1/me')).status, 401);
  });
  test('token renewal is not counted against the per-address sign-in limit (many phones can share one address)', async () => {
    const limited = setup({ mobileApi: true, authIpLimit: 2 });
    try {
      const r = await request(limited.app).post('/api/v1/auth/login').send({ email: 'ada@glow.test', password: PASSWORD });
      let t = r.body.refresh_token;
      for (let i = 0; i < 4; i += 1) {
        const n = await request(limited.app).post('/api/v1/auth/refresh').send({ refresh_token: t });
        assert.equal(n.status, 200, `renewal ${i + 1}`); t = n.body.refresh_token;
      }
      await request(limited.app).post('/api/v1/auth/login').send({ email: 'x@x.test', password: 'nope-nope-nope' });
      assert.equal((await request(limited.app).post('/api/v1/auth/login').send({ email: 'x@x.test', password: 'nope-nope-nope' })).status, 429, 'sign-in itself stays limited');
    } finally { await limited.pool.end(); }
  });
  test('malformed JSON gets a clean 400', async () => {
    const r = await request(app).post('/api/v1/auth/login').set('Content-Type', 'application/json').send('{bad');
    assert.equal(r.status, 400); assert.equal(r.body.error, 'invalid_json');
  });
});
