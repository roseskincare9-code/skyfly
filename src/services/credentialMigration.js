// Re-encrypts stored integration credentials into the business-bound format (W6, docs/credential-encryption.md),
// and rotates them to the current key. Run from Platform admin → Credentials or scripts/credential-migration.mjs.
//
// Safety rules (all enforced here):
//  * Plaintext exists only in memory, one credential at a time. Nothing here logs, returns, stores or writes a
//    plaintext credential or a key anywhere: results are counts and short reason codes only.
//  * The owner is the business recorded on the credential's own row (server-side). A credential whose ownership
//    is uncertain is QUARANTINED, never assigned: the same ciphertext or the same secret under different
//    businesses, a row whose business no longer exists, or a value that can't be decrypted. Quarantined rows are
//    left exactly as they are.
//  * Each credential is changed in its own transaction: the row is locked (FOR UPDATE SKIP LOCKED, so several
//    runs at once never touch the same row), the new value is sealed, decrypted again and compared, written
//    with a compare-and-swap (only if the stored value is still the one that was read), and read back and
//    decrypted from the database before the transaction commits. Any failure rolls that credential back.
//  * The previous ciphertext is kept in credential_migration.old_value until the migration is finalized, so a
//    rollback can restore it exactly. It is only removed by finalize(), which refuses while v1 values remain or
//    v1 reading is still switched on.
//  * Idempotent and resumable: a value already in the current format is skipped, so a run can be repeated or
//    restarted at any point.
import { createHmac, randomBytes, createHash } from 'node:crypto';
import {
  CREDENTIALS, PLATFORM_CREDENTIALS, openCredential, sealCredential, isCurrent, formatOf, currentKid, knownKids, kidOfStored,
  legacyReadAllowed, writeFormat, LEGACY_READ_DEADLINE, CredentialError,
} from '../lib/credentials.js';

export const MODES = ['inventory', 'dry-run', 'migrate', 'verify', 'rollback', 'finalize'];
const SHARED = new Set(['shared_ciphertext', 'shared_secret']);

const quoteTable = (t) => t.split('.').map((p) => `"${p.replace(/"/g, '""')}"`).join('.');

// Where each credential lives, as accessors over a table row. Platform secrets live inside a JSON value.
function sources() {
  const out = Object.entries(CREDENTIALS).map(([name, spec]) => ({
    name, spec, platform: false, table: spec.table, pk: spec.pk,
    read: (row) => row[spec.column] ?? null,
    setSql: `${spec.column} = $2`, getSql: spec.column,
  }));
  out.push(...Object.entries(PLATFORM_CREDENTIALS).map(([name, spec]) => ({
    name, spec, platform: true, table: spec.table, pk: spec.pk, where: `key = '${spec.record().split(':')[1]}'`,
    read: (row) => row.value?.enc ?? null,
    setSql: "value = jsonb_set(value, '{enc}', to_jsonb($2::text)), updated_at = now()", getSql: "value->>'enc'",
  })));
  return out;
}

async function exists(db, table) {
  const { rows: [r] } = await db.query('SELECT to_regclass($1) IS NOT NULL AS yes', [quoteTable(table)]);
  return r.yes;
}

async function rowsOf(db, src) {
  if (!(await exists(db, src.table))) return [];
  const { rows } = await db.query(`SELECT * FROM ${quoteTable(src.table)}${src.where ? ` WHERE ${src.where}` : ''} ORDER BY ${src.pk}`);
  return rows.filter((r) => src.read(r) !== null && src.read(r) !== undefined);
}

const ownerOf = (src, row) => (src.platform ? 'platform' : row.business_id);
const open = (config, src, row, stored) => openCredential(config, src.spec, row, { stored, businessId: ownerOf(src, row), allowLegacy: true });
const seal = (config, src, row, plaintext) => sealCredential(config, src.spec, row, plaintext, ownerOf(src, row), { format: 'v2' });

// Looks at every stored credential (read-only) and decides, for each, what the migration would do with it.
// The duplicate checks need every value at once: they are made with a random key that exists only for this
// call, so the fingerprints mean nothing afterwards and are never stored.
async function analyse(db, config) {
  const runKey = randomBytes(32);
  const items = [];
  const byCipher = new Map(); const bySecret = new Map();
  const note = (map, k, owner) => { if (!map.has(k)) map.set(k, new Set()); map.get(k).add(String(owner)); };
  const { rows: businesses } = await db.query('SELECT id FROM businesses');
  const live = new Set(businesses.map((b) => String(b.id)));
  const { rows: reviewed } = await db.query("SELECT spec, row_key FROM credential_migration WHERE status = 'released'");
  const released = new Set(reviewed.map((r) => `${r.spec}:${r.row_key}`));
  for (const src of sources()) {
    for (const row of await rowsOf(db, src)) {
      const stored = String(src.read(row));
      const ownership = src.platform ? 'platform' : live.has(String(row.business_id)) ? 'owned' : 'no_business';
      const item = { src, rowKey: String(row[src.pk]), owner: ownerOf(src, row), ownership, stored, format: formatOf(stored), action: null, reason: null };
      items.push(item);
      if (isCurrent(config, stored)) {
        try { open(config, src, row, stored); item.action = 'current'; } catch (err) { item.action = 'quarantine'; item.reason = err instanceof CredentialError ? `v2_${err.code}` : 'v2_rejected'; }
        continue;
      }
      if (ownership === 'no_business') {
        // Quarantined; still counted in the duplicate checks, so a live business holding the same value is not
        // migrated without review either.
        item.action = 'quarantine'; item.reason = 'no_business';
        note(byCipher, createHash('sha256').update(stored).digest('hex'), row.business_id);
        try { const p = open(config, src, row, stored); if (p) note(bySecret, createHmac('sha256', runKey).update(p).digest('hex'), row.business_id); } catch { /* unreadable: the ciphertext check still applies */ }
        continue;
      }
      let plaintext;
      try {
        plaintext = item.format === 'plain' ? stored.slice(6) : open(config, src, row, stored);
        if (!plaintext) throw new CredentialError('rejected');
      } catch (err) {
        item.action = 'quarantine';
        item.reason = err instanceof CredentialError ? ({ rejected: 'undecryptable', unknown_key: 'unknown_key', unknown_format: 'unknown_format', bad_context: 'bad_context', no_key: 'no_key' }[err.code] ?? 'undecryptable') : 'undecryptable';
        continue;
      }
      item.action = 'upgrade';
      item.reason = item.format === 'v1' ? 'upgraded_v1' : item.format === 'plain' ? 'sealed_plain' : 'rotated_key';
      item.released = released.has(`${src.name}:${item.rowKey}`);
      if (!src.platform) {
        note(byCipher, createHash('sha256').update(stored).digest('hex'), row.business_id);
        note(bySecret, createHmac('sha256', runKey).update(plaintext).digest('hex'), row.business_id);
        item.cipherKey = createHash('sha256').update(stored).digest('hex');
        item.secretKey = createHmac('sha256', runKey).update(plaintext).digest('hex');
      }
      plaintext = null;
    }
  }
  for (const item of items) {
    if (item.action !== 'upgrade' || item.src.platform || item.released) continue;
    if (byCipher.get(item.cipherKey)?.size > 1) { item.action = 'quarantine'; item.reason = 'shared_ciphertext'; } else if (bySecret.get(item.secretKey)?.size > 1) { item.action = 'quarantine'; item.reason = 'shared_secret'; }
  }
  for (const item of items) { delete item.cipherKey; delete item.secretKey; }
  return items;
}

async function record(db, { spec, rowKey, businessId, status, reason, oldFormat = null, oldValue, newKid = null, reviewedBy }) {
  // oldValue undefined: keep the one already recorded (the oldest ciphertext is the one a rollback restores).
  await db.query(
    `INSERT INTO credential_migration (spec, row_key, business_id, status, reason, old_format, old_value, new_kid, reviewed_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
     ON CONFLICT (spec, row_key) DO UPDATE SET status = EXCLUDED.status, reason = EXCLUDED.reason,
       old_format = CASE WHEN $10 THEN EXCLUDED.old_format ELSE coalesce(credential_migration.old_format, EXCLUDED.old_format) END,
       old_value = CASE WHEN $10 THEN EXCLUDED.old_value ELSE credential_migration.old_value END,
       new_kid = coalesce(EXCLUDED.new_kid, credential_migration.new_kid), reviewed_by = coalesce(EXCLUDED.reviewed_by, credential_migration.reviewed_by),
       attempts = credential_migration.attempts + 1, updated_at = now()`,
    [spec, rowKey, businessId === 'platform' ? null : businessId, status, reason, oldFormat, oldValue ?? null, newKid, reviewedBy ?? null, oldValue !== undefined]);
}

// Re-seals one credential, inside its own transaction. Returns an outcome code.
async function upgradeOne(pool, config, item, hooks) {
  const { src } = item;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows: [row] } = await client.query(
      `SELECT * FROM ${quoteTable(src.table)} WHERE ${src.pk} = $1${src.where ? ` AND ${src.where}` : ''} FOR UPDATE SKIP LOCKED`, [item.rowKey]);
    if (!row) { await client.query('ROLLBACK'); return 'busy'; } // another run holds it, or it was removed
    const stored = src.read(row);
    if (stored === null || stored === undefined) { await client.query('ROLLBACK'); return 'gone'; }
    if (isCurrent(config, stored)) { await client.query('ROLLBACK'); return 'current'; }
    if (String(stored) !== item.stored) { await client.query('ROLLBACK'); return 'changed'; } // replaced since the analysis
    if (!src.platform && String(row.business_id) !== String(item.owner)) { await client.query('ROLLBACK'); return 'changed'; }
    let plaintext = item.format === 'plain' ? String(stored).slice(6) : open(config, src, row, stored);
    const next = seal(config, src, row, plaintext);
    if (open(config, src, row, next) !== plaintext) throw new Error('verify_failed');
    await hooks?.beforeWrite?.(item);
    const { rowCount } = await client.query(
      `UPDATE ${quoteTable(src.table)} SET ${src.setSql} WHERE ${src.pk} = $1${src.where ? ` AND ${src.where}` : ''} AND ${src.getSql} = $3`,
      [item.rowKey, next, String(stored)]);
    if (rowCount !== 1) { await client.query('ROLLBACK'); return 'changed'; }
    const { rows: [back] } = await client.query(
      `SELECT * FROM ${quoteTable(src.table)} WHERE ${src.pk} = $1${src.where ? ` AND ${src.where}` : ''}`, [item.rowKey]);
    if (open(config, src, back, src.read(back)) !== plaintext) throw new Error('verify_failed');
    plaintext = null;
    await hooks?.afterWrite?.(item);
    await record(client, {
      spec: src.name, rowKey: item.rowKey, businessId: item.owner, status: 'migrated', reason: item.reason, oldFormat: item.format,
      // A plain value is never kept anywhere; v1 and older-key ciphertext is kept until finalize.
      oldValue: item.format === 'plain' ? null : String(stored), newKid: currentKid(config),
      ...(await hasOldValue(client, src.name, item.rowKey) ? { oldValue: undefined } : {}),
    });
    await client.query('COMMIT');
    return 'migrated';
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    await record(pool, { spec: src.name, rowKey: item.rowKey, businessId: item.owner, status: 'failed', reason: err instanceof CredentialError ? err.code : 'write_failed', oldFormat: item.format, oldValue: undefined });
    return 'failed';
  } finally {
    client.release();
  }
}

async function hasOldValue(db, spec, rowKey) {
  const { rows: [r] } = await db.query("SELECT old_value IS NOT NULL AS yes FROM credential_migration WHERE spec = $1 AND row_key = $2 AND status IN ('migrated', 'rolled_back')", [spec, rowKey]);
  return Boolean(r?.yes);
}

const tally = (list, key) => list.reduce((acc, x) => { acc[x[key]] = (acc[x[key]] ?? 0) + 1; return acc; }, {});

// The dry run's detail, for the person deciding whether to migrate: per credential place, how many values, in
// which format, whose they are (owned by a business that exists, by no existing business, or platform), and what
// the migration would do; plus each record it would quarantine. Identifiers and reason codes only, never a value.
async function describe(db, items) {
  const places = [];
  for (const src of sources()) {
    const mine = items.filter((i) => i.src.name === src.name);
    places.push({
      name: src.name, table: src.table, column: src.spec.column, present: await exists(db, src.table),
      retired: Boolean(src.spec.retired), platform: src.platform, total: mine.length,
      formats: tally(mine, 'format'), ownership: tally(mine, 'ownership'), actions: tally(mine, 'action'),
      shared: mine.filter((i) => SHARED.has(i.reason)).length,
    });
  }
  const quarantine = items.filter((i) => i.action === 'quarantine')
    .map((i) => ({ spec: i.src.name, table: i.src.table, row_key: i.rowKey, business_id: i.src.platform || i.owner == null ? null : String(i.owner), ownership: i.ownership, format: i.format, reason: i.reason }));
  return { places, quarantine };
}

// Migrate is refused while new credentials are still written in the old format (SKYFLY_CREDENTIAL_WRITE=v1, the
// first rollout step): that step exists so that the release before W6 can still read everything, and a migration
// would defeat it. Switching to v2 writing is a separate, deliberate step (docs/credential-encryption.md, "Rollout").
export function migrateBlockers(config) {
  return writeFormat(config) === 'v1' ? ['write_format_v1'] : [];
}

// Counts only: per credential place, how many values are in each format, and the migration's records.
export async function inventory(pool, config) {
  const places = [];
  for (const src of sources()) {
    const present = await exists(pool, src.table);
    const rows = present ? await rowsOf(pool, src) : [];
    const formats = { current: 0, v2_older_key: 0, v1: 0, plain: 0, unknown: 0 };
    const kids = {};
    for (const row of rows) {
      const stored = src.read(row);
      const f = formatOf(stored);
      if (isCurrent(config, stored)) formats.current += 1;
      else if (f === 'v2') formats.v2_older_key += 1;
      else formats[f === 'empty' ? 'unknown' : f] = (formats[f === 'empty' ? 'unknown' : f] ?? 0) + 1;
      const kid = kidOfStored(stored); if (kid) kids[kid] = (kids[kid] ?? 0) + 1;
    }
    places.push({ name: src.name, table: src.table, column: src.platform ? src.spec.column : src.spec.column, present, total: rows.length, formats, kids, retired: Boolean(src.spec.retired), platform: src.platform });
  }
  const { rows: states } = await pool.query('SELECT spec, status, reason, count(*)::int AS n FROM credential_migration GROUP BY 1, 2, 3 ORDER BY 1, 2, 3');
  const { rows: quarantined } = await pool.query(
    `SELECT m.id, m.spec, m.row_key, m.business_id, b.name AS business_name, m.reason, m.status, m.updated_at
       FROM credential_migration m LEFT JOIN businesses b ON b.id = m.business_id
      WHERE m.status IN ('quarantined', 'failed') ORDER BY m.id`);
  const sum = (k) => places.reduce((a, p) => a + (p.formats[k] ?? 0), 0);
  return {
    places, states, quarantined,
    totals: { values: places.reduce((a, p) => a + p.total, 0), current: sum('current'), v1: sum('v1'), v2_older_key: sum('v2_older_key'), plain: sum('plain'), unknown: sum('unknown') },
    keys: { current: currentKid(config), readable: knownKids(config) },
    legacy: { readAllowed: legacyReadAllowed(config), deadline: LEGACY_READ_DEADLINE.toISOString(), writeFormat: writeFormat(config) },
  };
}

// dry-run: what migrate would do (no writes). migrate: re-seal every value that is not current; quarantine the
// uncertain ones. verify: decrypt every current value in its own context (read-only).
export async function run(pool, config, { mode = 'dry-run', reviewedBy = null, hooks = null } = {}) {
  if (!config?.encryptionKey && !Buffer.isBuffer(config)) throw new CredentialError('no_key');
  if (mode === 'migrate' && migrateBlockers(config).length) return { mode, done: false, blockers: migrateBlockers(config) };
  if (mode === 'verify') {
    const items = await analyse(pool, config);
    const current = items.filter((i) => i.action === 'current').length;
    const badCurrent = items.filter((i) => i.action === 'quarantine' && String(i.reason).startsWith('v2_')).length;
    return { mode, counts: { values: items.length, verified: current, failed: badCurrent, not_current: items.length - current - badCurrent } };
  }
  const items = await analyse(pool, config);
  const plan = { values: items.length, current: 0, upgrade: 0, quarantine: 0 };
  for (const i of items) plan[i.action] += 1;
  const reasons = tally(items.filter((i) => i.action !== 'current'), 'reason');
  if (mode === 'dry-run') {
    return { mode, counts: plan, reasons, ownership: tally(items, 'ownership'), formats: tally(items, 'format'), ...(await describe(pool, items)), migrate_blockers: migrateBlockers(config) };
  }
  if (mode !== 'migrate') throw new Error(`Unknown mode ${mode}`);
  const outcome = { migrated: 0, current: 0, quarantined: 0, failed: 0, busy: 0, changed: 0, gone: 0 };
  for (const item of items) {
    if (item.action === 'current') { outcome.current += 1; continue; }
    if (item.action === 'quarantine') {
      // Recorded once, untouched. A reviewed (released) record stays released.
      const { rows: [prev] } = await pool.query('SELECT status FROM credential_migration WHERE spec = $1 AND row_key = $2', [item.src.name, item.rowKey]);
      if (prev?.status !== 'released') await record(pool, { spec: item.src.name, rowKey: item.rowKey, businessId: item.owner, status: 'quarantined', reason: item.reason, oldFormat: item.format, oldValue: undefined });
      outcome.quarantined += 1;
      continue;
    }
    outcome[await upgradeOne(pool, config, item, hooks)] += 1;
  }
  return { mode, counts: outcome, reasons, reviewedBy };
}

// A Super Admin confirms, after checking, that a quarantined credential shared between businesses really belongs
// to the business on its row. The next migrate run then re-seals it for that business only. Undecryptable values
// can't be released: the business enters the credential again.
export async function releaseQuarantined(pool, id, adminUserId) {
  const { rows: [r] } = await pool.query(
    `UPDATE credential_migration SET status = 'released', reviewed_by = $2, updated_at = now()
      WHERE id = $1 AND status = 'quarantined' AND reason = ANY($3) RETURNING spec, row_key, business_id, reason`, [id, adminUserId, [...SHARED]]);
  return r ?? null;
}

// Puts back the previous ciphertext of every migrated credential whose secret has not changed since, so the
// release before W6 can read them again (docs/credential-encryption.md, "Rollback"). Values that were saved new
// in v2 (not migrated) and values that were plain are re-sealed in v1 (encrypted, never plain), for the same
// reason. Run only when going back to a release before W6; then set SKYFLY_CREDENTIAL_WRITE=v1 first.
export async function rollback(pool, config) {
  const out = { restored: 0, resealed_v1: 0, skipped_changed: 0, failed: 0, untouched: 0 };
  const { rows: records } = await pool.query("SELECT * FROM credential_migration WHERE status = 'migrated'");
  const bySpec = new Map(records.map((r) => [`${r.spec}:${r.row_key}`, r]));
  for (const src of sources()) {
    for (const row of await rowsOf(pool, src)) {
      const stored = String(src.read(row));
      if (formatOf(stored) !== 'v2') { out.untouched += 1; continue; }
      const rowKey = String(row[src.pk]);
      const rec = bySpec.get(`${src.name}:${rowKey}`);
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const { rows: [locked] } = await client.query(
          `SELECT * FROM ${quoteTable(src.table)} WHERE ${src.pk} = $1${src.where ? ` AND ${src.where}` : ''} FOR UPDATE`, [rowKey]);
        if (!locked || String(src.read(locked)) !== stored) { await client.query('ROLLBACK'); out.skipped_changed += 1; continue; }
        let plaintext = open(config, src, locked, stored);
        let next;
        if (rec?.old_value && open(config, src, locked, rec.old_value) === plaintext) next = rec.old_value;
        else next = sealCredential(config, src.spec, locked, plaintext, ownerOf(src, locked), { format: 'v1' });
        if (open(config, src, locked, next) !== plaintext) throw new Error('verify_failed');
        plaintext = null;
        await client.query(
          `UPDATE ${quoteTable(src.table)} SET ${src.setSql} WHERE ${src.pk} = $1${src.where ? ` AND ${src.where}` : ''} AND ${src.getSql} = $3`, [rowKey, next, stored]);
        if (rec) await client.query("UPDATE credential_migration SET status = 'rolled_back', updated_at = now() WHERE id = $1", [rec.id]);
        await client.query('COMMIT');
        if (next === rec?.old_value) out.restored += 1; else out.resealed_v1 += 1;
      } catch {
        await client.query('ROLLBACK').catch(() => {});
        out.failed += 1;
      } finally {
        client.release();
      }
    }
  }
  return { mode: 'rollback', counts: out };
}

// Ends the rollback window: removes the kept previous ciphertexts. Refused while any value is not current, while
// anything is quarantined or failed, or while v1 reading is still switched on (SKYFLY_LEGACY_CREDENTIALS).
export async function finalize(pool, config) {
  const inv = await inventory(pool, config);
  const blockers = [];
  if (inv.totals.v1 || inv.totals.plain || inv.totals.v2_older_key || inv.totals.unknown) blockers.push('values_not_current');
  if (inv.quarantined.length) blockers.push('quarantined_or_failed');
  if (legacyReadAllowed(config)) blockers.push('legacy_read_on');
  if (blockers.length) return { mode: 'finalize', done: false, blockers };
  const { rowCount } = await pool.query("UPDATE credential_migration SET status = 'finalized', old_value = NULL, updated_at = now() WHERE status IN ('migrated', 'released')");
  return { mode: 'finalize', done: true, counts: { finalized: rowCount } };
}
