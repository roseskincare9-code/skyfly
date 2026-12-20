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

// ScaleForge Business Hub's own Paystack key (training orders): only the LIVE secret key; anything else is refused
// before any Render or Paystack call, and the value is never printed.
const runHub = (value) => spawnSync(process.execPath, ['scripts/set-render-secret.mjs'], {
  env: { PATH: process.env.PATH, RENDER_API_KEY: 'rnd_not_real', SECRET_NAME: 'SCALEFORGE_PAYSTACK_SECRET_KEY', SECRET_VALUE: value, HTTPS_PROXY: 'http://127.0.0.1:9' },
  encoding: 'utf8', timeout: 20000,
});

test('ScaleForge Hub Paystack key: a public key, a test key or anything that is not sk_live_ is refused', () => {
  const r = runHub('pk_live_abcdef0123456789');
  assert.equal(r.status, 1);
  assert.match(r.stdout, /REFUSED: SCALEFORGE_PAYSTACK_SECRET_KEY must be the Paystack LIVE secret key.*looks like the public key/);
  const t = runHub('sk_test_abcdef0123456789');
  assert.equal(t.status, 1);
  assert.match(t.stdout, /REFUSED: .*this is a test key/);
  assert.doesNotMatch(t.stdout + t.stderr, /sk_test_abcdef/, 'the value is never printed');
  assert.doesNotMatch(r.stdout + r.stderr, /pk_live_abcdef/, 'the value is never printed');
  assert.equal(runHub('abc').status, 1);
});

test('ScaleForge Hub Paystack key: a live secret key passes the format check (live payments still need SCALEFORGE_PAYSTACK_LIVE_APPROVED)', () => {
  const r = runHub('sk_live_abcdef0123456789');
  assert.doesNotMatch(r.stdout, /REFUSED/);
  assert.doesNotMatch(r.stdout + r.stderr, /sk_live_abcdef/, 'the value is never printed');
});
