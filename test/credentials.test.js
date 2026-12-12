// W6: business-bound credential encryption (src/lib/credentials.js). Pure cryptographic checks, no database:
// each credential opens only for the business, place (table and column), provider, credential type and record it
// was sealed for, under a known key and format version; everything else fails with a fixed message that carries
// no plaintext and no cryptographic detail. Numbers refer to the W6 test list (docs/credential-encryption.md).
// scripts/credential-mutation-check.mjs runs this file against weakened copies of the module (binding removed)
// and expects it to FAIL there.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import {
  CREDENTIALS, PLATFORM_CREDENTIALS, sealCredential, openCredential, CredentialError, formatOf, isCurrent, currentKid,
  LEGACY_READ_DEADLINE, legacyReadAllowed, writeFormat, setCredentialDefaults,
} from '../src/lib/credentials.js';
import { encrypt as encryptV1 } from '../src/lib/secrets.js';

const KEY = randomBytes(32);
const cfg = (over = {}) => ({ encryptionKey: KEY, credentials: { previousKeys: [], legacyRead: true, write: 'v2', ...over } });
const A = 101; const B = 202;
const TOKEN_A = `123456:AAH-business-A-${randomBytes(6).toString('hex')}`;
const TOKEN_B = `654321:BBH-business-B-${randomBytes(6).toString('hex')}`;
const rowA = { business_id: A, cred_id: randomUUID() };
const rowB = { business_id: B, cred_id: randomUUID() };
const T = CREDENTIALS.telegram_bot_token;

// The failure must be a CredentialError with the fixed message, and must not reveal the secret or crypto details.
function refused(fn, code, secret = null) {
  let err;
  try { fn(); } catch (e) { err = e; }
  assert.ok(err, 'expected the credential to be refused');
  assert.ok(err instanceof CredentialError, `expected CredentialError, got ${err?.name}: ${err?.message}`);
  if (code) assert.equal(err.code, code);
  assert.equal(err.message, 'This saved credential can\'t be used. Enter it again to reconnect.');
  const text = `${err.message}\n${err.stack}\n${JSON.stringify(err)}`;
  if (secret) assert.ok(!text.includes(secret), 'the error text contains the secret');
  assert.ok(!text.includes(KEY.toString('base64')) && !text.includes(KEY.toString('hex')), 'the error text contains the key');
  assert.ok(!/unsupported state|unable to authenticate|bad decrypt|invalid tag|auth tag/i.test(text), 'the error text carries cryptographic details');
  return err;
}

test('1–2: business A and business B each decrypt their own credential', () => {
  const encA = sealCredential(cfg(), T, rowA, TOKEN_A);
  const encB = sealCredential(cfg(), T, rowB, TOKEN_B);
  assert.equal(formatOf(encA), 'v2'); assert.ok(isCurrent(cfg(), encA));
  assert.ok(!encA.includes(TOKEN_A) && !encA.includes(Buffer.from(TOKEN_A).toString('base64url')), 'ciphertext does not contain the token');
  assert.equal(openCredential(cfg(), T, { ...rowA, token_enc: encA }), TOKEN_A);
  assert.equal(openCredential(cfg(), T, { ...rowB, token_enc: encB }), TOKEN_B);
  // Fresh IV each time: the same secret never gives the same ciphertext.
  assert.notEqual(sealCredential(cfg(), T, rowA, TOKEN_A), encA);
});

test('3–4: A cannot decrypt B\'s credential and B cannot decrypt A\'s (in its own row or with its own context)', () => {
  const encA = sealCredential(cfg(), T, rowA, TOKEN_A);
  const encB = sealCredential(cfg(), T, rowB, TOKEN_B);
  refused(() => openCredential(cfg(), T, { ...rowA, token_enc: encB }), 'rejected', TOKEN_B);
  refused(() => openCredential(cfg(), T, { ...rowB, token_enc: encA }), 'rejected', TOKEN_A);
  // A server-side business context that differs from the row's is refused too.
  refused(() => openCredential(cfg(), T, { ...rowA, token_enc: encA }, { businessId: B }), 'rejected', TOKEN_A);
});

test('5: a changed business ID fails (row moved to another business, same record ID)', () => {
  const enc = sealCredential(cfg(), T, rowA, TOKEN_A);
  refused(() => openCredential(cfg(), T, { ...rowA, business_id: B, token_enc: enc }), 'rejected', TOKEN_A);
  refused(() => openCredential(cfg(), T, { ...rowA, business_id: A + 1, token_enc: enc }), 'rejected', TOKEN_A);
  // Not a business at all: refused before any decryption.
  for (const bad of [null, undefined, 0, -1, 'A', '1; DROP', 1.5]) refused(() => openCredential(cfg(), T, { ...rowA, business_id: bad, token_enc: enc }), 'bad_context');
  refused(() => sealCredential(cfg(), T, { ...rowA, business_id: null }, TOKEN_A), 'bad_context');
});

test('6: ciphertext copied between businesses fails (also with the record ID copied along)', () => {
  const enc = sealCredential(cfg(), T, rowA, TOKEN_A);
  refused(() => openCredential(cfg(), T, { ...rowB, token_enc: enc }), 'rejected', TOKEN_A);
  refused(() => openCredential(cfg(), T, { business_id: B, cred_id: rowA.cred_id, token_enc: enc }), 'rejected', TOKEN_A);
  // ...and between places: the same business's email key column, WordPress column, etc.
  refused(() => openCredential(cfg(), CREDENTIALS.email_api_key, { ...rowA, provider: 'resend', api_key_enc: enc }), 'rejected', TOKEN_A);
  refused(() => openCredential(cfg(), CREDENTIALS.wordpress_secret, { ...rowA, secret_enc: enc }), 'rejected', TOKEN_A);
  refused(() => openCredential(cfg(), PLATFORM_CREDENTIALS.google_service_account, {}, { stored: enc, businessId: 'platform' }), 'rejected', TOKEN_A);
});

test('7: a changed provider fails', () => {
  const E = CREDENTIALS.email_api_key;
  const enc = sealCredential(cfg(), E, { ...rowA, provider: 'resend' }, 're_secret_key_A_1234567890');
  assert.equal(openCredential(cfg(), E, { ...rowA, provider: 'resend', api_key_enc: enc }), 're_secret_key_A_1234567890');
  refused(() => openCredential(cfg(), E, { ...rowA, provider: 'brevo', api_key_enc: enc }), 'rejected');
  const P = CREDENTIALS.tracking_access_token;
  const tok = sealCredential(cfg(), P, { ...rowA, platform: 'meta' }, 'EAAB-meta-token-xxxxxxxxxxxxxxxx');
  refused(() => openCredential(cfg(), P, { ...rowA, platform: 'tiktok', access_token_enc: tok }), 'rejected');
  refused(() => openCredential(cfg(), P, { ...rowA, platform: null, access_token_enc: tok }), 'bad_context');
});

test('8: a changed credential type fails (WordPress login sealed, opened as the password; ad token as OAuth token)', () => {
  const login = sealCredential(cfg(), CREDENTIALS.wordpress_login, rowA, 'editor');
  refused(() => openCredential(cfg(), CREDENTIALS.wordpress_secret, { ...rowA, secret_enc: login }), 'rejected');
  const ad = sealCredential(cfg(), CREDENTIALS.meta_ad_token, rowA, 'EAAB-ad-token-xxxxxxxxxxxxxxxxxxxx');
  refused(() => openCredential(cfg(), CREDENTIALS.meta_oauth_token, { ...rowA, token_enc: ad }), 'rejected');
});

test('8 (each field on its own): a spec differing ONLY in type, ONLY in table, ONLY in column or ONLY in provider fails', () => {
  const base = { table: 'probe_table', column: 'probe_enc', pk: 'id', type: 'api_key', provider: 'probe', record: (r) => `cred:${r.cred_id}` };
  const enc = sealCredential(cfg(), base, rowA, TOKEN_A);
  assert.equal(openCredential(cfg(), base, { ...rowA, probe_enc: enc }), TOKEN_A);
  for (const change of [{ type: 'bot_token' }, { table: 'other_table' }, { column: 'other_enc' }, { provider: 'other' }]) {
    const spec = { ...base, ...change };
    refused(() => openCredential(cfg(), spec, { ...rowA }, { stored: enc }), 'rejected', TOKEN_A);
  }
});

test('9: a changed credential record ID fails (a replaced credential\'s old ciphertext does not open in the new record)', () => {
  const enc = sealCredential(cfg(), T, rowA, TOKEN_A);
  refused(() => openCredential(cfg(), T, { ...rowA, cred_id: randomUUID(), token_enc: enc }), 'rejected', TOKEN_A);
  refused(() => openCredential(cfg(), T, { ...rowA, cred_id: null, token_enc: enc }), 'bad_context');
  refused(() => openCredential(cfg(), T, { ...rowA, cred_id: 'not-a-uuid', token_enc: enc }), 'bad_context');
  // Retired tables: bound to the row id.
  const L = CREDENTIALS.legacy_pixel_token;
  const old = sealCredential(cfg(), L, { business_id: A, id: 5, provider: 'meta' }, 'EAAB-legacy');
  refused(() => openCredential(cfg(), L, { business_id: A, id: 6, provider: 'meta', access_token_enc: old }), 'rejected');
});

test('10–11: ciphertext tampering and authentication-tag tampering fail', () => {
  const enc = sealCredential(cfg(), T, rowA, TOKEN_A);
  const [v, kid, iv, tag, data] = enc.split('.');
  const flip = (b64, i = 0) => { const b = Buffer.from(b64, 'base64url'); b[i % b.length] ^= 0x01; return b.toString('base64url'); };
  for (let i = 0; i < Buffer.from(data, 'base64url').length; i += 1) {
    refused(() => openCredential(cfg(), T, { ...rowA, token_enc: [v, kid, iv, tag, flip(data, i)].join('.') }), 'rejected', TOKEN_A);
  }
  for (let i = 0; i < 16; i += 1) refused(() => openCredential(cfg(), T, { ...rowA, token_enc: [v, kid, iv, flip(tag, i), data].join('.') }), 'rejected', TOKEN_A);
  refused(() => openCredential(cfg(), T, { ...rowA, token_enc: [v, kid, flip(iv), tag, data].join('.') }), 'rejected', TOKEN_A);
  // Truncated tag (GCM would otherwise accept shorter tags), truncated data, appended data.
  refused(() => openCredential(cfg(), T, { ...rowA, token_enc: [v, kid, iv, Buffer.from(tag, 'base64url').subarray(0, 4).toString('base64url'), data].join('.') }), 'rejected');
  refused(() => openCredential(cfg(), T, { ...rowA, token_enc: [v, kid, iv, tag, Buffer.from(data, 'base64url').subarray(1).toString('base64url')].join('.') }), 'rejected');
  refused(() => openCredential(cfg(), T, { ...rowA, token_enc: [v, kid, iv, tag, `${data}AA`].join('.') }), 'rejected');
});

test('12: an invalid or unknown version fails', () => {
  const enc = sealCredential(cfg(), T, rowA, TOKEN_A);
  const parts = enc.split('.');
  for (const bad of [`v3.${parts.slice(1).join('.')}`, `V2.${parts.slice(1).join('.')}`, parts.slice(1).join('.'), `v2.${parts.slice(2).join('.')}`,
    `${enc}.extra`, `v2.XYZ12345.${parts.slice(2).join('.')}`, '', 'plain:https://sheetdb.io/api/v1/abc', 'v1.only-two', 'null']) {
    refused(() => openCredential(cfg(), T, { ...rowA, token_enc: bad }), null, TOKEN_A);
  }
  refused(() => openCredential(cfg(), T, { ...rowA, token_enc: `v3.${parts.slice(1).join('.')}` }), 'unknown_format');
});

test('13: missing keys fail safely (no key; a value under a key this server does not have)', () => {
  const enc = sealCredential(cfg(), T, rowA, TOKEN_A);
  refused(() => openCredential({ encryptionKey: null }, T, { ...rowA, token_enc: enc }), 'no_key', TOKEN_A);
  refused(() => sealCredential({ encryptionKey: null }, T, rowA, TOKEN_A), 'no_key', TOKEN_A);
  refused(() => openCredential({ encryptionKey: randomBytes(32) }, T, { ...rowA, token_enc: enc }), 'unknown_key', TOKEN_A);
  // A forged kid that matches the current key's slot but a different key: refused.
  const other = { encryptionKey: randomBytes(32) };
  const foreign = sealCredential(other, T, rowA, TOKEN_A);
  refused(() => openCredential(cfg(), T, { ...rowA, token_enc: foreign.replace(/^v2\.[0-9a-f]{8}\./, `v2.${currentKid(cfg())}.`) }), 'rejected', TOKEN_A);
  // Empty secrets are never sealed.
  refused(() => sealCredential(cfg(), T, rowA, ''), 'bad_context');
});

test('19: key rotation: values sealed under the previous key still open while it is listed, never after; new values use the new key', () => {
  const oldKey = randomBytes(32); const newKey = randomBytes(32);
  const before = { encryptionKey: oldKey, credentials: { previousKeys: [] } };
  const during = { encryptionKey: newKey, credentials: { previousKeys: [oldKey] } };
  const after = { encryptionKey: newKey, credentials: { previousKeys: [] } };
  const enc = sealCredential(before, T, rowA, TOKEN_A);
  assert.equal(openCredential(during, T, { ...rowA, token_enc: enc }), TOKEN_A);
  assert.ok(!isCurrent(during, enc), 'an old-key value is reported for re-encryption');
  const fresh = sealCredential(during, T, rowA, TOKEN_A);
  assert.ok(isCurrent(during, fresh)); assert.equal(fresh.split('.')[1], currentKid(after));
  assert.equal(openCredential(after, T, { ...rowA, token_enc: fresh }), TOKEN_A);
  refused(() => openCredential(after, T, { ...rowA, token_enc: enc }), 'unknown_key', TOKEN_A);
  // Binding still applies under the previous key.
  refused(() => openCredential(during, T, { ...rowB, token_enc: enc }), 'rejected', TOKEN_A);
});

test('legacy v1 values: readable only during the migration window, refused when switched off or after the deadline; written only on request', () => {
  const v1 = encryptV1(KEY, TOKEN_A);
  assert.equal(openCredential(cfg(), T, { ...rowA, token_enc: v1 }), TOKEN_A);
  refused(() => openCredential(cfg({ legacyRead: false }), T, { ...rowA, token_enc: v1 }), 'legacy_refused', TOKEN_A);
  const late = new Date(LEGACY_READ_DEADLINE.getTime() + 1000);
  refused(() => openCredential(cfg(), T, { ...rowA, token_enc: v1 }, { now: late }), 'legacy_refused', TOKEN_A);
  assert.equal(legacyReadAllowed(cfg(), late), false);
  // The migration's own reader is the only exception (it re-seals the value in place).
  assert.equal(openCredential(cfg({ legacyRead: false }), T, { ...rowA, token_enc: v1 }, { allowLegacy: true }), TOKEN_A);
  // A v1 value under an unknown key is refused.
  refused(() => openCredential(cfg(), T, { ...rowA, token_enc: encryptV1(randomBytes(32), TOKEN_A) }), 'rejected', TOKEN_A);
  // Write format: v2 by default; v1 only when asked (rollout step 1) and never after the deadline.
  assert.equal(writeFormat(cfg()), 'v2');
  assert.equal(writeFormat(cfg({ write: 'v1' })), 'v1');
  assert.equal(formatOf(sealCredential(cfg({ write: 'v1' }), T, rowA, TOKEN_A)), 'v1');
  assert.equal(writeFormat(cfg({ write: 'v1' }), late), 'v2');
  assert.equal(writeFormat(cfg({ write: 'v1', legacyRead: false })), 'v2');
});

test('callers that pass only the key use the registered defaults (previous keys, legacy switch)', () => {
  const oldKey = randomBytes(32); const newKey = randomBytes(32);
  const enc = sealCredential(oldKey, CREDENTIALS.sheet_api_url, rowA, 'https://sheetdb.io/api/v1/abc');
  try {
    setCredentialDefaults({ previousKeys: [oldKey], legacyRead: false });
    assert.equal(openCredential(newKey, CREDENTIALS.sheet_api_url, { ...rowA, api_url_enc: enc }), 'https://sheetdb.io/api/v1/abc');
    refused(() => openCredential(newKey, T, { ...rowA, token_enc: encryptV1(newKey, TOKEN_A) }), 'legacy_refused');
    setCredentialDefaults({});
    refused(() => openCredential(newKey, CREDENTIALS.sheet_api_url, { ...rowA, api_url_enc: enc }), 'unknown_key');
  } finally { setCredentialDefaults({}); }
});

test('every credential place is registered with a fixed type and provider, and the registry is consistent', () => {
  const places = new Set();
  for (const [name, s] of Object.entries({ ...CREDENTIALS, ...PLATFORM_CREDENTIALS })) {
    assert.ok(s.table && s.column && s.type && s.provider && s.record && s.pk, name);
    const key = `${s.table}.${s.column}`;
    assert.ok(!places.has(key), `${key} registered twice`); places.add(key);
  }
  for (const t of ['email_settings.api_key_enc', 'telegram_connections.token_enc', 'wordpress_connections.login_enc', 'wordpress_connections.secret_enc',
    'stripe_link_webhooks.signing_secret_enc', 'ad_connections.token_enc', 'meta_oauth_grants.token_enc', 'tracking_pixels.access_token_enc',
    'sheet_connections.api_url_enc', 'pixel_settings.access_token_enc', 'additional_pixels.access_token_enc', 'platform_settings.value.enc']) assert.ok(places.has(t), t);
});
