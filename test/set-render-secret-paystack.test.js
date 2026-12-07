// The "Set a Skyfly server key" script accepts only a Paystack TEST secret key: a live key (sk_live_…) or a
// public key (pk_…) is refused before anything is sent anywhere (no Render or Paystack call is made).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';

const run = (value) => spawnSync(process.execPath, ['scripts/set-render-secret.mjs'], {
  env: { PATH: process.env.PATH, RENDER_API_KEY: 'rnd_not_real', SECRET_NAME: 'PAYSTACK_SECRET_KEY', SECRET_VALUE: value, HTTPS_PROXY: 'http://127.0.0.1:9' },
  encoding: 'utf8', timeout: 20000,
});

test('a Paystack LIVE secret key is refused; nothing is changed', () => {
  const r = run('sk_live_abcdef0123456789');
  assert.equal(r.status, 1);
  assert.match(r.stdout, /REFUSED: this is a Paystack LIVE secret key/);
  assert.doesNotMatch(r.stdout + r.stderr, /sk_live_abcdef/, 'the value is never printed');
});

test('a Paystack public key, or anything that is not sk_test_…, is refused', () => {
  const r = run('pk_test_abcdef0123456789');
  assert.equal(r.status, 1);
  assert.match(r.stdout, /must be the Paystack TEST secret key.*looks like the public key/);
  assert.equal(run('abc').status, 1);
});
