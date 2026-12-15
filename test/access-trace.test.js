// Temporary incident trace: says where a dashboard request stopped (CSRF, IP limit, expired session, redirect),
// without logging cookie values, emails, form fields or IP addresses.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import request from 'supertest';
import { setup, resetDatabase, csrfToken } from './helpers.js';
import { hashPassword } from '../src/lib/passwords.js';
import { routeCategory, deviceCategory } from '../src/lib/accessTrace.js';

const lines = [];
const orig = console.log;
console.log = (...a) => { const s = a.join(' '); if (s.startsWith('Access trace:')) lines.push(s); else orig(...a); };
const { pool, app } = setup({ accessTrace: true, authThrottle: true, authIpLimit: 3 });
const EMAIL = 'trace.owner@example.test';
const PASS = 'correct-horse-battery';
let uid;
before(async () => {
  await resetDatabase(pool);
  uid = (await pool.query('INSERT INTO users (email, password_hash, name) VALUES ($1, $2, $3) RETURNING id', [EMAIL, await hashPassword(PASS), 'Trace Owner'])).rows[0].id;
});
after(async () => { console.log = orig; await pool.end(); });
const settle = () => new Promise((r) => setTimeout(r, 30));
const last = async () => { await settle(); return lines.at(-1); };

test('route and device categories', () => {
  assert.equal(routeCategory('/'), 'home');
  assert.equal(routeCategory('/businesses/2'), 'business:dashboard');
  assert.equal(routeCategory('/businesses/2/orders'), 'business:orders');
  assert.equal(routeCategory('/businesses/2/orders/15'), 'business:orders:item');
  assert.equal(routeCategory('/admin/login'), 'admin-login');
  assert.equal(deviceCategory('Mozilla/5.0 (iPhone; CPU iPhone OS 17_0) AppleWebKit/605 Version/17 Mobile/15E Safari/604'), 'mobile Safari 17 on iOS 17.0');
  assert.equal(deviceCategory('Mozilla/5.0 (iPhone; CPU iPhone OS 15_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/15.6 Mobile/15E148 Safari/604.1 facebookexternalhit/1.1'), 'mobile Safari 15 on iOS 15.7 (automatic fetcher)');
  assert.equal(deviceCategory('Mozilla/5.0 (Windows NT 10.0) Chrome/131 Safari/537'), 'desktop Chrome 131 on Windows');
});

test('sign-in page, CSRF refusal, real sign-in, signed-in dashboard', async () => {
  const a = request.agent(app);
  await a.get('/login').set('User-Agent', 'Mozilla/5.0 (Linux; Android 14) Chrome/131 Mobile Safari/537');
  assert.match(await last(), /^Access trace: GET login on \S+ → 200 in \d+ ms \| cookie no \| session none \| redirect - \| mobile Chrome 131 on Android 14$/);
  await a.post('/login').type('form').send({ _csrf: 'stale-token-from-an-old-page', email: EMAIL, password: PASS });
  assert.match(await last(), /POST login .*→ 403 .*\| cookie yes \| session not signed in \(valid visitor session\) .*\| CSRF refused/);
  const _csrf = await csrfToken(a, '/login');
  await a.post('/login').type('form').send({ _csrf, email: EMAIL, password: PASS });
  assert.match(await last(), new RegExp(`POST login .*→ 302 .*\\| session signed in #${uid} \\(new sign-in\\) \\| redirect home`));
  await a.get('/');
  assert.match(await last(), new RegExp(`GET home .*→ 200 .*\\| cookie yes \\| session signed in #${uid}`));
});

test('expired or unknown session cookie is named as such', async () => {
  const a = request.agent(app);
  const _csrf = await csrfToken(a, '/login');
  await a.post('/login').type('form').send({ _csrf, email: EMAIL, password: PASS });
  await pool.query("DELETE FROM user_sessions WHERE sess->>'userId' = $1", [String(uid)]);
  await a.get('/businesses/1');
  assert.match(await last(), /GET business:dashboard .*→ 302 .*\| cookie yes \| session cookie sent but NO valid session \(expired or unknown\) \| redirect login/);
  await request(app).get('/').set('Cookie', 'skyfly.sid=s%3Anot-a-real-session.abc');
  assert.match(await last(), /cookie yes \| session cookie sent but NO valid session/);
});

test('the per-network limit on sign-in submissions is named', async () => {
  for (let i = 0; i < 5; i += 1) { const a = request.agent(app); const _csrf = await csrfToken(a, '/login'); await a.post('/login').type('form').send({ _csrf, email: 'nobody@example.test', password: 'x' }); }
  assert.match(await last(), /POST login .*→ 429 .*too many attempts from this network \(IP limit\)/);
});

test('nothing private is logged', () => {
  const text = lines.join('\n');
  for (const s of [EMAIL, 'trace.owner', PASS, 'stale-token', 'not-a-real-session', 'nobody@', '127.0.0.1', '::ffff']) assert.ok(!text.includes(s), `logged ${s}`);
  assert.ok(lines.length >= 8);
});

test('home and sign-in pages report that they were displayed', async () => {
  for (const [path, p] of [['/', 'home'], ['/login', 'login'], ['/admin/login', 'admin-login']]) {
    const html = (await request(app).get(path)).text;
    assert.ok(html.includes(`<img src="/beacon/shown?p=${p}"`), `${path} has the display signal`);
  }
  const r = await request(app).get('/beacon/shown?p=login').set('User-Agent', 'Mozilla/5.0 (iPhone) Version/17 Mobile Safari/604');
  assert.equal(r.status, 200);
  assert.equal(r.headers['content-type'], 'image/gif');
  assert.match(r.headers['cache-control'], /no-store/);
  assert.match(await last(), /^Access trace: GET PAGE SHOWN: login on \S+ → 200 .*\| mobile Safari 17$/);
  await request(app).get('/beacon/shown?p=<script>');
  assert.match(await last(), /GET PAGE SHOWN on /);
});
