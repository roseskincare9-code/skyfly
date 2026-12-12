// Business-bound encryption for integration credentials (W6, docs/credential-encryption.md).
//
// Format v2:  v2.<kid>.<iv>.<tag>.<ciphertext>   (base64url parts; kid = 8 hex characters)
//   * AES-256-GCM with a 96-bit random IV and a 128-bit tag.
//   * The key is derived for ONE business: HKDF-SHA256(master key, info "skyfly/credentials/v2/business/<id>").
//     Each business has its own data key; none is stored anywhere.
//   * The authenticated additional data (AAD) names exactly where the credential belongs:
//       skyfly-credential|v2|<kid>|<table>.<column>|business=<id>|provider=<p>|type=<t>|record=<r>
//     Any change (another business, table, column, provider, type or record, a copied ciphertext, a changed byte or
//     tag, another key) makes decryption fail.
//   * kid identifies the master key (first 8 hex characters of SHA-256 over "skyfly-kid" and the key). Older keys
//     listed in SKYFLY_ENCRYPTION_KEYS_PREVIOUS can still decrypt during a key rotation; new values always use the
//     current SKYFLY_ENCRYPTION_KEY.
//
// The business ID always comes from the server-side record (the row's business_id), never from a request.
// Failures throw CredentialError with a fixed message and a short code. Plaintext, keys and cryptographic details
// never appear in errors or logs.
//
// Format v1 (v1.<iv>.<tag>.<ciphertext>: one key, no AAD) can only be READ, during the migration window
// (SKYFLY_LEGACY_CREDENTIALS, and never after LEGACY_READ_DEADLINE). It is written only during the first rollout
// step, when SKYFLY_CREDENTIAL_WRITE=v1 (docs/credential-encryption.md, "Rollout").
import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes, timingSafeEqual } from 'node:crypto';
import { decrypt as decryptV1, encrypt as encryptV1 } from './secrets.js';

// After this date v1 values are refused even if SKYFLY_LEGACY_CREDENTIALS still allows them (removal condition:
// docs/credential-encryption.md, "Ending v1").
export const LEGACY_READ_DEADLINE = new Date('2027-03-31T23:59:59Z');

export class CredentialError extends Error {
  constructor(code) {
    super('This saved credential can\'t be used. Enter it again to reconnect.');
    this.name = 'CredentialError';
    this.code = code; // unknown_format | unknown_key | no_key | rejected | legacy_refused | bad_context
  }
}

// Every place a credential is stored. pk: the row's primary key. provider: a fixed name, or a function of the row
// (a column that only changes together with the secret). record: the credential record's identifier. Live tables
// carry cred_id (migration 093): a random UUID given to each NEW secret when it is saved and never reused (the
// database refuses revoked IDs), so a replaced or disconnected credential's old ciphertext can't be put back.
const byCred = (r) => (UUID.test(String(r?.cred_id ?? '')) ? `cred:${String(r.cred_id).toLowerCase()}` : null);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const CREDENTIALS = {
  email_api_key: { table: 'email_settings', column: 'api_key_enc', pk: 'business_id', type: 'api_key', provider: (r) => r.provider, record: byCred },
  telegram_bot_token: { table: 'telegram_connections', column: 'token_enc', pk: 'business_id', type: 'bot_token', provider: 'telegram', record: byCred },
  wordpress_login: { table: 'wordpress_connections', column: 'login_enc', pk: 'business_id', type: 'login', provider: 'wordpress', record: byCred },
  wordpress_secret: { table: 'wordpress_connections', column: 'secret_enc', pk: 'business_id', type: 'app_password', provider: 'wordpress', record: byCred },
  stripe_link_signing_secret: { table: 'stripe_link_webhooks', column: 'signing_secret_enc', pk: 'business_id', type: 'webhook_signing_secret', provider: 'stripe', record: byCred },
  meta_ad_token: { table: 'ad_connections', column: 'token_enc', pk: 'id', type: 'access_token', provider: 'meta', record: byCred },
  meta_oauth_token: { table: 'meta_oauth_grants', column: 'token_enc', pk: 'id', type: 'oauth_token', provider: 'meta', record: byCred },
  tracking_access_token: { table: 'tracking_pixels', column: 'access_token_enc', pk: 'id', type: 'conversions_api_token', provider: (r) => r.platform, record: byCred },
  sheet_api_url: { table: 'sheet_connections', column: 'api_url_enc', pk: 'id', type: 'api_url', provider: 'sheets', record: byCred },
  // Retired tables, kept only for history (no code reads or writes them); their copies are bound too, never left
  // unbound. Their rows never change, so the row id is the record.
  legacy_pixel_token: { table: 'pixel_settings', column: 'access_token_enc', pk: 'id', type: 'conversions_api_token', provider: (r) => r.provider, record: (r) => `id:${r.id}`, retired: true },
  legacy_additional_pixel_token: { table: 'additional_pixels', column: 'access_token_enc', pk: 'id', type: 'conversions_api_token', provider: (r) => r.provider, record: (r) => `id:${r.id}`, retired: true },
  legacy_pixel_token_backup_012: { table: 'backup_before_012.pixel_settings', column: 'access_token_enc', pk: 'id', type: 'conversions_api_token', provider: (r) => r.provider, record: (r) => `id:${r.id}`, retired: true },
};
// Platform-owned secrets (no business): bound to "platform" instead of a business ID.
export const PLATFORM_CREDENTIALS = {
  google_service_account: { table: 'platform_settings', column: 'value.enc', pk: 'key', type: 'service_account_json', provider: 'google', record: () => 'setting:google_service_account' },
};

const kidOf = (key) => createHash('sha256').update('skyfly-kid').update(key).digest('hex').slice(0, 8);

// Settings shared by every caller (set once by loadConfig; tests set their own). Callers pass either the app
// config or, where only the key is passed around (sheets), the key Buffer itself.
let defaults = { previousKeys: [], legacyRead: true, write: 'v2' };
export function setCredentialDefaults(options = {}) {
  defaults = { previousKeys: options.previousKeys ?? [], legacyRead: options.legacyRead !== false, write: options.write === 'v1' ? 'v1' : 'v2' };
}
const optionsOf = (cfg) => (Buffer.isBuffer(cfg) ? defaults : { ...defaults, ...(cfg?.credentials ?? {}) });
const currentKeyOf = (cfg) => (Buffer.isBuffer(cfg) ? cfg : cfg?.encryptionKey ?? null);

// { currentKid, current, byKid } from the current key (SKYFLY_ENCRYPTION_KEY) and the previous keys
// (SKYFLY_ENCRYPTION_KEYS_PREVIOUS), or null without a key.
function keyring(cfg) {
  const current = currentKeyOf(cfg);
  if (!current) return null;
  const byKid = new Map([[kidOf(current), current]]);
  for (const k of optionsOf(cfg).previousKeys ?? []) if (!byKid.has(kidOf(k))) byKid.set(kidOf(k), k);
  return { currentKid: kidOf(current), current, byKid };
}

const scopeOf = (businessId) => {
  if (businessId === 'platform') return 'platform';
  const id = Number(businessId);
  if (!Number.isSafeInteger(id) || id <= 0) throw new CredentialError('bad_context');
  return `business/${id}`;
};
const dataKey = (master, scope) => Buffer.from(hkdfSync('sha256', master, Buffer.alloc(0), `skyfly/credentials/v2/${scope}`, 32));

function contextOf(spec, row, businessId) {
  const provider = typeof spec.provider === 'function' ? spec.provider(row) : spec.provider;
  const record = spec.record(row);
  if (!provider || !record || /[|\n]/.test(String(provider) + String(record))) throw new CredentialError('bad_context');
  return { scope: scopeOf(businessId), field: `${spec.table}.${spec.column}`, provider: String(provider), type: spec.type, record: String(record) };
}
const aadOf = (kid, c) => Buffer.from(`skyfly-credential|v2|${kid}|${c.field}|${c.scope.replace('/', '=')}|provider=${c.provider}|type=${c.type}|record=${c.record}`, 'utf8');

// Encrypts a credential for the row it will be stored in. businessId: the row's business (server-side), or
// 'platform' for a platform credential.
export function sealCredential(config, spec, row, plaintext, businessId = row?.business_id, { format = writeFormat(config) } = {}) {
  const ring = keyring(config);
  if (!ring) throw new CredentialError('no_key');
  const c = contextOf(spec, row, businessId);
  if (typeof plaintext !== 'string' || !plaintext) throw new CredentialError('bad_context');
  if (format === 'v1') return encryptV1(ring.current, plaintext);
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', dataKey(ring.current, c.scope), iv);
  cipher.setAAD(aadOf(ring.currentKid, c));
  const data = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  return ['v2', ring.currentKid, iv.toString('base64url'), cipher.getAuthTag().toString('base64url'), data.toString('base64url')].join('.');
}

export const formatOf = (stored) => {
  const s = String(stored ?? '');
  if (s.startsWith('v2.')) return 'v2';
  if (s.startsWith('v1.')) return 'v1';
  if (s.startsWith('plain:')) return 'plain';
  return s ? 'unknown' : 'empty';
};

export const legacyReadAllowed = (cfg, now = new Date()) => optionsOf(cfg).legacyRead !== false && now <= LEGACY_READ_DEADLINE;
// The format new values are written in: v2, except during the first rollout step (SKYFLY_CREDENTIAL_WRITE=v1, so
// the previous release can still read everything if it has to be restored). Never v1 after the deadline.
export const writeFormat = (cfg, now = new Date()) => (optionsOf(cfg).write === 'v1' && legacyReadAllowed(cfg, now) ? 'v1' : 'v2');

// Decrypts the credential stored in row[spec.column] (or `stored`), checking it belongs to this exact place.
// v1 values are accepted only while legacyReadAllowed(config); they carry no binding (see the migration).
// allowLegacy: only the migration (src/services/credentialMigration.js) passes it, to re-seal v1 values in place.
export function openCredential(config, spec, row, { stored = row?.[spec.column], businessId = row?.business_id, now = new Date(), allowLegacy = false } = {}) {
  const ring = keyring(config);
  if (!ring) throw new CredentialError('no_key');
  const s = String(stored ?? '');
  const parts = s.split('.');
  if (parts[0] === 'v1' && parts.length === 4) {
    if (!allowLegacy && !legacyReadAllowed(config, now)) throw new CredentialError('legacy_refused');
    for (const key of ring.byKid.values()) {
      try { return decryptV1(key, s); } catch { /* try the next key */ }
    }
    throw new CredentialError('rejected');
  }
  if (parts[0] !== 'v2' || parts.length !== 5 || !/^[0-9a-f]{8}$/.test(parts[1])) throw new CredentialError('unknown_format');
  const [, kid, iv, tag, data] = parts;
  const master = ring.byKid.get(kid);
  if (!master) throw new CredentialError('unknown_key');
  const c = contextOf(spec, row, businessId);
  try {
    const ivBuf = Buffer.from(iv, 'base64url'); const tagBuf = Buffer.from(tag, 'base64url');
    if (ivBuf.length !== 12 || tagBuf.length !== 16) throw new Error('size');
    const decipher = createDecipheriv('aes-256-gcm', dataKey(master, c.scope), ivBuf, { authTagLength: 16 });
    decipher.setAAD(aadOf(kid, c));
    decipher.setAuthTag(tagBuf);
    return Buffer.concat([decipher.update(Buffer.from(data, 'base64url')), decipher.final()]).toString('utf8');
  } catch {
    throw new CredentialError('rejected');
  }
}

// True when a stored value is v2 under the current key (nothing to migrate or rotate).
export const isCurrent = (config, stored) => {
  const ring = keyring(config);
  return Boolean(ring) && String(stored ?? '').startsWith(`v2.${ring.currentKid}.`);
};

// Constant-time comparison helper for callers that compare stored ciphertexts (compare-and-swap in the migration).
export const sameText = (a, b) => {
  const x = Buffer.from(String(a ?? '')); const y = Buffer.from(String(b ?? ''));
  return x.length === y.length && timingSafeEqual(x, y);
};

export const currentKid = (config) => keyring(config)?.currentKid ?? null;
// The key IDs this server can read (current first), for status pages. Never the keys themselves.
export const knownKids = (config) => [...(keyring(config)?.byKid.keys() ?? [])];
export const kidOfStored = (stored) => (String(stored ?? '').startsWith('v2.') ? String(stored).split('.')[1] : null);
