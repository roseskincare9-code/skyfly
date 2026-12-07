// The Paystack secret key: a LIVE key never turns on real billing by itself (it needs PAYSTACK_LIVE_APPROVED=yes),
// and the Super Admin page shows only the mode and the key's last 4 characters, never the key.
import { test, describe, after, before } from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig } from '../src/config.js';
import { setup, resetDatabase, signUp, adminSignIn } from './helpers.js';

describe('PAYSTACK_SECRET_KEY on the server', () => {
  const saved = { ...process.env };
  after(() => { process.env = saved; });
  const load = (extra) => {
    process.env = { ...saved, NODE_ENV: 'production', DATABASE_URL: 'postgres://x', SESSION_SECRET: 'x'.repeat(40), RENDER_EXTERNAL_HOSTNAME: 'a.onrender.com', ...extra };
    if (!('PAYSTACK_LIVE_APPROVED' in extra)) delete process.env.PAYSTACK_LIVE_APPROVED;
    return loadConfig().payments;
  };
  test('a test key turns on test mode, with only its last 4 characters kept as a hint', () => {
    const p = load({ PAYSTACK_SECRET_KEY: 'sk_test_abcdef123456wxyz' });
    assert.equal(p.paystack.mode, 'test'); assert.equal(p.paystack.keyHint, 'wxyz'); assert.equal(p.paystackLiveBlocked, false);
  });
  test('a live key is IGNORED (billing stays off) until live billing is explicitly approved', () => {
    let p = load({ PAYSTACK_SECRET_KEY: 'sk_live_abcdef123456wxyz' });
    assert.equal(p.paystack, null); assert.equal(p.paystackLiveBlocked, true);
    p = load({ PAYSTACK_SECRET_KEY: 'sk_live_abcdef123456wxyz', PAYSTACK_LIVE_APPROVED: 'true' });
    assert.equal(p.paystack, null, 'only the exact word "yes" approves');
    p = load({ PAYSTACK_SECRET_KEY: 'sk_live_abcdef123456wxyz', PAYSTACK_LIVE_APPROVED: 'yes' });
    assert.equal(p.paystack.mode, 'live'); assert.equal(p.paystackLiveBlocked, false);
  });
  test('no key: billing off, nothing blocked', () => {
    const p = load({ PAYSTACK_SECRET_KEY: '' });
    assert.equal(p.paystack, null); assert.equal(p.paystackLiveBlocked, false);
  });
});

describe('Super Admin subscriptions page', () => {
  const KEY = 'sk_test_supersecretvalue9876';
  const { pool, config, app } = setup({ payments: { paystack: { secretKey: KEY, mode: 'test', keyHint: '9876', apiBase: 'http://127.0.0.1:9' } } });
  let admin;
  before(async () => { await resetDatabase(pool); admin = await signUp(app, { name: 'Founder', email: 'founder@skyfly.test' }); await adminSignIn(admin, { email: 'founder@skyfly.test' }); });
  after(() => pool.end());
  test('shows the mode, the last 4 characters and the webhook address; never the key', async () => {
    const page = await admin.get('/admin/subscriptions').expect(200);
    assert.match(page.text, /TEST mode/);
    assert.match(page.text, /sk_test_…9876/);
    assert.match(page.text, /\/webhooks\/paystack/);
    assert.ok(!page.text.includes(KEY) && !page.text.includes('supersecretvalue'), 'the key is never in the page');
  });
  test('a blocked live key is explained, and no payment is offered', async () => {
    const was = config.payments.paystack;
    config.payments.paystack = null; config.payments.paystackLiveBlocked = true;
    try {
      const page = await admin.get('/admin/subscriptions').expect(200);
      assert.match(page.text, /live billing has not been approved/);
    } finally { config.payments.paystack = was; config.payments.paystackLiveBlocked = false; }
  });
});
