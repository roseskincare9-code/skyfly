// The home page signs in directly (plain HTML form, no scripts) and the browser's CSP reports are recorded safely.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import request from 'supertest';
import { setup, resetDatabase } from './helpers.js';
import { hashPassword } from '../src/lib/passwords.js';

const lines = [];
const orig = console.log;
console.log = (...a) => { const s = a.join(' '); if (s.startsWith('Access trace:')) lines.push(s); else orig(...a); };
const { pool, app } = setup({ accessTrace: true });
const EMAIL = 'home.owner@example.test';
const PASS = 'correct-horse-battery';
let uid; let biz;
before(async () => {
  await resetDatabase(pool);
  uid = (await pool.query('INSERT INTO users (email, password_hash, name) VALUES ($1, $2, $3) RETURNING id', [EMAIL, await hashPassword(PASS), 'Home Owner'])).rows[0].id;
  biz = (await pool.query("INSERT INTO businesses (owner_id, name, slug) VALUES ($1, 'Home Shop', 'home-shop') RETURNING id", [uid])).rows[0].id;
  await pool.query("INSERT INTO business_members (business_id, user_id, role) VALUES ($1, $2, 'owner')", [biz, uid]);
});
after(async () => { console.log = orig; await pool.end(); });

test('signed-out home page carries a working sign-in form with no scripts', async () => {
  const agent = request.agent(app);
  const home = await agent.get('/');
  assert.equal(home.status, 200);
  const form = home.text.match(/<form class="card home-signin" method="post" action="\/login"[\s\S]*?<\/form>/)?.[0];
  assert.ok(form, 'sign-in form on the home page');
  for (const f of ['name="email"', 'name="password"', 'name="_csrf"', 'type="submit"', 'href="/forgot-password"']) assert.ok(form.includes(f), f);
  assert.ok(!/<script/i.test(home.text), 'no scripts on the home page');
  const _csrf = form.match(/name="_csrf" value="([^"]+)"/)[1];
  const r = await agent.post('/login').type('form').send({ _csrf, email: EMAIL, password: PASS, remember: '1' });
  assert.equal(r.status, 302);
  assert.equal(r.headers.location, '/');
  const next = await agent.get('/');
  assert.equal(next.status, 302, 'signed in: the home page goes on to the business');
  assert.equal(next.headers.location, `/businesses/${biz}`);
  assert.equal((await agent.get(`/businesses/${biz}`)).status, 200);
});

test('wrong password from the home form gives the normal answer', async () => {
  const agent = request.agent(app);
  const _csrf = (await agent.get('/')).text.match(/name="_csrf" value="([^"]+)"/)[1];
  const r = await agent.post('/login').type('form').send({ _csrf, email: EMAIL, password: 'not-the-password' });
  assert.equal(r.status, 401);
  assert.match(r.text, /Invalid email or password/);
});

test('CSP reports are recorded as directive and kind only', async () => {
  const csp = (await request(app).get('/login')).headers['content-security-policy'];
  assert.match(csp, /report-uri \/csp-report/);
  const r = await request(app).post('/csp-report').set('Content-Type', 'application/csp-report').set('User-Agent', 'Mozilla/5.0 (iPhone) Version/17 Mobile Safari/604')
    .send(JSON.stringify({ 'csp-report': { 'document-uri': 'https://getskyfly.com/login?email=secret@example.test', 'effective-directive': 'script-src-elem', 'blocked-uri': 'https://evil.example/x.js?token=abc' } }));
  assert.equal(r.status, 204);
  await new Promise((res) => setTimeout(res, 20));
  const line = lines.find((l) => l.includes('CSP VIOLATION'));
  assert.equal(line, 'Access trace: CSP VIOLATION on login | directive script-src-elem | blocked another site | mobile Safari 17');
  assert.ok(!lines.join('\n').match(/secret@|evil\.example|token=/));
});
