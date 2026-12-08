// Unit tests for the app's API client (no phone needed):  npm test
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SkyflyApi, ApiError, money, type Tokens, type TokenStore } from './api.ts';

const memory = (initial: Tokens | null = null): TokenStore & { value: Tokens | null } => {
  const s = { value: initial, async get() { return s.value; }, async set(t: Tokens | null) { s.value = t; } };
  return s;
};
const tokens = (n: number): Tokens => ({ access_token: `sfa_${n}`, refresh_token: `sfr_${n}`, expires_in: 900, session_id: 1 });
const reply = (status: number, body: unknown) => ({ status, json: async () => body });

test('sign-in stores the tokens, never the password, and sends the device', async () => {
  const store = memory(); const calls: any[] = [];
  const api = new SkyflyApi('https://x.test', store, async (url, init) => { calls.push({ url, ...init }); return reply(200, { ...tokens(1), user: { id: 1, name: 'Ada', email: 'a@x.test' } }); });
  const user = await api.signIn(' a@x.test ', 'pw-123456789', { name: 'Pixel', platform: 'android' });
  assert.equal(user.name, 'Ada');
  assert.deepEqual(store.value, tokens(1));
  assert.ok(!JSON.stringify(store.value).includes('pw-123456789'));
  assert.equal(calls[0].url, 'https://x.test/api/v1/auth/login');
  assert.deepEqual(JSON.parse(calls[0].body), { email: 'a@x.test', password: 'pw-123456789', device_name: 'Pixel', platform: 'android' });
});

test('a failed sign-in throws the server message and stores nothing', async () => {
  const store = memory();
  const api = new SkyflyApi('https://x.test', store, async () => reply(403, { error: 'email_not_verified', message: 'Confirm your email address first.' }));
  await assert.rejects(api.signIn('a@x.test', 'x', { name: 'P', platform: 'ios' }), (e: ApiError) => e.code === 'email_not_verified' && /Confirm/.test(e.message));
  assert.equal(store.value, null);
});

test('an expired access token is renewed ONCE for concurrent calls, then the calls are retried', async () => {
  const store = memory(tokens(1)); let refreshes = 0;
  const api = new SkyflyApi('https://x.test', store, async (url, init) => {
    if (url.endsWith('/auth/refresh')) { refreshes += 1; return reply(200, tokens(2)); }
    return init?.headers?.Authorization === 'Bearer sfa_2' ? reply(200, { ok: url }) : reply(401, { error: 'unauthorized' });
  });
  const [a, b] = await Promise.all([api.request<any>('/me'), api.request<any>('/me/devices')]);
  assert.equal(refreshes, 1);
  assert.match(a.ok, /\/me$/); assert.match(b.ok, /\/me\/devices$/);
  assert.deepEqual(store.value, tokens(2));
});

test('when renewal is refused the user is signed out and the tokens are wiped', async () => {
  const store = memory(tokens(1)); let signedOut = 0;
  const api = new SkyflyApi('https://x.test', store, async (url) => (url.endsWith('/auth/refresh') ? reply(401, { error: 'session_revoked' }) : reply(401, {})), () => { signedOut += 1; });
  await assert.rejects(api.request('/me'), (e: ApiError) => e.status === 401);
  assert.equal(signedOut, 1); assert.equal(store.value, null);
});

test('server errors keep their code (e.g. 402 when the plan has ended, 404 for another business)', async () => {
  const api = new SkyflyApi('https://x.test', memory(tokens(1)), async () => reply(402, { error: 'subscription_expired', message: 'Your Skyfly plan has ended.' }));
  await assert.rejects(api.dashboard(7), (e: ApiError) => e.status === 402 && e.code === 'subscription_expired');
});

test('money formatting in the business currency', () => {
  assert.match(money(1500000, 'NGN'), /15,000\.00/);
});
