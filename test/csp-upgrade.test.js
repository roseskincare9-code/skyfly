// Production pages tell browsers to upgrade any http request to https; a local plain-http server must not
// (Safari's engine applies the directive even to localhost, which breaks every form post in local tests).
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import request from 'supertest';
import { setup } from './helpers.js';

const prod = setup({ isProduction: true, dashboardHost: 'app.skyfly.test' });
const local = setup({ isProduction: false });
after(() => Promise.all([prod.pool.end(), local.pool.end()]));

test('production keeps upgrade-insecure-requests in the content security policy', async () => {
  const res = await request(prod.app).get('/login').set('X-Forwarded-Proto', 'https').set('Host', 'app.skyfly.test');
  assert.equal(res.status, 200);
  assert.match(res.headers['content-security-policy'], /upgrade-insecure-requests/);
  assert.match(res.headers['content-security-policy'], /form-action 'self'[^;]*https:\/\/checkout\.paystack\.com/);
});

test('a local (non-production) server leaves it out, and keeps the rest of the policy', async () => {
  const res = await request(local.app).get('/login');
  assert.doesNotMatch(res.headers['content-security-policy'], /upgrade-insecure-requests/);
  assert.match(res.headers['content-security-policy'], /form-action 'self'[^;]*https:\/\/checkout\.paystack\.com/);
  assert.match(res.headers['content-security-policy'], /default-src 'self'/);
});
