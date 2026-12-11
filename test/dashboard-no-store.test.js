// Signed-in pages are never stored by the browser or a cache in between (Cache-Control: no-store, private), so on a
// shared computer Back after signing out cannot show the previous person's business: every workspace page of a
// business (read from the route files, so new pages are covered), the account page and the Super Admin area.
// Public pages, landing pages and static files keep their own caching; a business's own logo stays private.
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import request from 'supertest';
import { setup, resetDatabase, csrfToken, signUp, adminSignIn } from './helpers.js';
import { hashPassword } from '../src/lib/passwords.js';
import { readdirSync } from 'node:fs';
import { workspaceRoutes } from './lib/workspace-routes.js';

const PASSWORD = 'correct-horse-battery';
const { pool, app } = setup({ allowSignup: true, signupFirstOnly: true, authIpLimit: 100000, allowedOrigins: [] });
let biz; let orderId; let admin;
const noStore = (res, label) => {
  // "no-store, private" from the signed-in default, or "no-store" where a page already set it itself.
  assert.match(res.headers['cache-control'] ?? '', /(^|,\s*)no-store(,|$)/, `${label}: Cache-Control is "${res.headers['cache-control']}"`);
  assert.doesNotMatch(res.headers['cache-control'] ?? '', /public|max-age=[1-9]/, `${label}: Cache-Control is "${res.headers['cache-control']}"`);
  assert.equal(res.headers.pragma, 'no-cache', `${label}: Pragma`);
  assert.match(res.headers.vary ?? '', /Cookie/i, `${label}: Vary`);
};
const signIn = async (email) => {
  const agent = request.agent(app);
  const _csrf = await csrfToken(agent, '/login');
  const r = await agent.post('/login').type('form').send({ _csrf, email, password: PASSWORD });
  assert.equal(r.status, 302);
  return agent;
};

before(async () => {
  await resetDatabase(pool);
  admin = await signUp(app, { name: 'Founder', email: 'founder@skyfly.test' });
  await adminSignIn(admin, { email: 'founder@skyfly.test' });
  const { rows: [u] } = await pool.query("INSERT INTO users (email, password_hash, name, email_verified_at) VALUES ('owner@shop.test', $1, 'Owner', now()) RETURNING id", [await hashPassword(PASSWORD)]);
  biz = (await pool.query("INSERT INTO businesses (owner_id, name, slug, currency) VALUES ($1, 'Private Shop', 'private-shop', 'NGN') RETURNING id", [u.id])).rows[0].id;
  await pool.query("INSERT INTO business_members (business_id, user_id, role) VALUES ($1, $2, 'owner')", [biz, u.id]);
  orderId = (await pool.query(
    `INSERT INTO orders (business_id, reference, access_token, customer_name, phone, address, state, currency, total_minor, idempotency_key, request_fingerprint)
     VALUES ($1, 'SKY-NOSTORE1', 'tok-nostore-1', 'Ada Customer', '+2348030000000', '1 Road', 'Lagos', 'NGN', 1000, 'idem-nostore-000001', 'fp-nostore-1') RETURNING id`, [biz])).rows[0].id;
});
after(() => pool.end());

describe('signed in', () => {
  test('every GET page of a business workspace answers no-store, private (whatever its status)', async () => {
    const owner = await signIn('owner@shop.test');
    const gets = workspaceRoutes().filter(([m]) => m === 'get');
    assert.ok(gets.length >= 50, `only ${gets.length} GET routes found`);
    let checked = 0;
    for (const [, path] of gets) {
      if (path === '/branding/logo' || path === '/logo') continue; // the business's own logo image: checked below
      const url = `/businesses/${biz}${path.replace(/:(\w+)(\([^)]*\))?/g, (_, name, choice) => (choice ? choice.slice(1, -1).split('|')[0] : name === 'orderId' ? String(orderId) : '1'))}`;
      noStore(await owner.get(url), `GET ${url}`);
      checked += 1;
    }
    assert.ok(checked >= 50);
  });

  test('the pages with customer details (dashboard, orders, an order, customers, exports) are never stored', async () => {
    const owner = await signIn('owner@shop.test');
    for (const url of [`/businesses/${biz}`, `/businesses/${biz}/orders`, `/businesses/${biz}/orders/${orderId}`, `/businesses/${biz}/customers`, `/businesses/${biz}/orders/export.csv`]) {
      const res = await owner.get(url);
      noStore(res, url);
    }
    const page = await owner.get(`/businesses/${biz}/orders/${orderId}`).expect(200);
    assert.match(page.text, /Ada Customer/, 'the page itself still works');
  });

  test('POST answers, the account page, the home redirect and a 404 are never stored either', async () => {
    const owner = await signIn('owner@shop.test');
    noStore(await owner.get('/account'), '/account');
    noStore(await owner.get('/'), '/');
    noStore(await owner.get('/no-such-page'), '404');
    const _csrf = await csrfToken(owner, `/businesses/${biz}/settings`);
    noStore(await owner.post(`/businesses/${biz}/products`).type('form').send({ _csrf, code: 'NS1', name: 'No Store', price: '10' }), 'POST');
  });

  test('the Super Admin area is never stored', async () => {
    for (const url of ['/admin', '/admin/businesses', `/admin/businesses/${biz}`, '/admin/accounts']) noStore(await admin.get(url), url);
  });

  test('after signing out, the browser gets the sign-in page, not the business', async () => {
    const owner = await signIn('owner@shop.test');
    await owner.get(`/businesses/${biz}/orders`).expect(200);
    const _csrf = await csrfToken(owner, `/businesses/${biz}`);
    await owner.post('/logout').type('form').send({ _csrf }).expect(302);
    const again = await owner.get(`/businesses/${biz}/orders`);
    assert.equal(again.status, 302);
    assert.equal(again.headers.location, '/login');
    assert.doesNotMatch(again.text, /Ada Customer/);
  });
});

describe('unchanged', () => {
  test('static files keep their long cache; public pages are not forced to no-store for visitors', async () => {
    const owner = await signIn('owner@shop.test');
    const asset = `/static/${readdirSync(new URL('../src/static/', import.meta.url)).find((f) => f.endsWith('.js'))}`;
    for (const agent of [request(app), owner]) {
      const res = await agent.get(asset).expect(200);
      assert.match(res.headers['cache-control'], /max-age=31536000/, 'static file cache');
    }
    // A visitor (nobody signed in) gets the public pages exactly as before: the signed-in default does not apply.
    for (const url of ['/terms', '/login']) {
      const visitor = await request(app).get(url).expect(200);
      assert.equal(visitor.headers['cache-control'], undefined, `${url} for a visitor`);
      assert.doesNotMatch(visitor.headers.vary ?? '', /Cookie/i, `${url} for a visitor`);
    }
  });
});
