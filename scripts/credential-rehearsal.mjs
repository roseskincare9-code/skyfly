// W6 migration rehearsal on a RESTORED COPY of the production database (restore-test.yml, credential_rehearsal=yes),
// never on the production database itself. Prints counts and reason codes only.
//
// The production encryption key is not used and not needed: every stored credential in the copy is first replaced by
// a stand-in value under a throwaway key generated here (identical stored values get identical stand-ins, so copies
// between businesses stay visible). The real rows, businesses, tables, record IDs and volumes are kept, so the
// migration runs on production's actual shape: dry run, a crash part-way, resumption, concurrent runs, verify,
// rollback (exact restore), migrate again, finalize, with the row counts of every table reconciled before and after.
// Ownership questions that need the real secrets (the same secret saved under two businesses with different
// ciphertexts) can only be answered by the read-only dry run in production (docs/credential-encryption.md).
//   DATABASE_URL=<restored copy> node scripts/credential-rehearsal.mjs
import { randomBytes, createHash } from 'node:crypto';
import { createPool } from '../src/db.js';
import { CREDENTIALS, formatOf, setCredentialDefaults } from '../src/lib/credentials.js';
import { encrypt as encryptV1 } from '../src/lib/secrets.js';
import { inventory, run, rollback, finalize } from '../src/services/credentialMigration.js';

const url = process.env.DATABASE_URL ?? '';
if (!url || /render\.com|onrender/.test(url)) { console.error('Refusing: DATABASE_URL must be a restored throwaway copy, not a Render database.'); process.exit(2); }
const pool = createPool(url, false);
setCredentialDefaults({});
const KEY = randomBytes(32); // throwaway, this run only
const config = { encryptionKey: KEY, credentials: { previousKeys: [], legacyRead: true, write: 'v2' } };
const problems = [];
const out = {};
const check = (ok, what) => { if (!ok) problems.push(what); };

const tables = async () => Object.fromEntries((await pool.query(
  "SELECT c.relname AS t, c.reltuples FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND c.relkind = 'r' ORDER BY 1")).rows
  .map((r) => [r.t, null]));
async function rowCounts() {
  const names = Object.keys(await tables()).filter((t) => !['credential_migration', 'credential_revocations', 'schema_migrations'].includes(t));
  const res = {};
  for (const t of names) res[t] = (await pool.query(`SELECT count(*)::int AS n FROM "${t}"`)).rows[0].n;
  return res;
}
const present = async (t) => (await pool.query('SELECT to_regclass($1) IS NOT NULL AS y', [t])).rows[0].y;

try {
  // 0. The copy: migration 093 applied by restore-backup.mjs; every credential row has a record ID.
  const before = await rowCounts();
  out.tables = Object.keys(before).length;
  out.rows_total = Object.values(before).reduce((a, b) => a + b, 0);
  const liveSpecs = Object.entries(CREDENTIALS).filter(([, s]) => !s.retired);
  for (const [, s] of liveSpecs) {
    if (!(await present(s.table))) continue;
    const { rows: [r] } = await pool.query(`SELECT count(*)::int AS n, count(cred_id)::int AS with_id, count(DISTINCT cred_id)::int AS distinct_ids FROM ${s.table}`);
    check(r.n === r.with_id && r.n === r.distinct_ids, `${s.table}: record IDs missing or repeated`);
  }

  // 1. Production's stored formats (counts only), and copies of one stored value under different businesses.
  const formats = {}; const owners = new Map(); const rowsOf = new Map(); const orphans = [];
  const liveBusinesses = new Set((await pool.query('SELECT id FROM businesses')).rows.map((b) => String(b.id)));
  for (const [name, s] of Object.entries(CREDENTIALS)) {
    if (!(await present(s.table))) continue;
    const { rows } = await pool.query(`SELECT business_id, ${s.column} AS v FROM ${s.table} WHERE ${s.column} IS NOT NULL`);
    for (const r of rows) {
      const f = formatOf(r.v); formats[f] = (formats[f] ?? 0) + 1;
      const h = createHash('sha256').update(String(r.v)).digest('hex');
      if (!owners.has(h)) owners.set(h, new Set()); owners.get(h).add(String(r.business_id));
      rowsOf.set(h, (rowsOf.get(h) ?? 0) + 1);
      if (!liveBusinesses.has(String(r.business_id))) orphans.push(h);
    }
    out[`stored_${name}`] = rows.length;
  }
  const g = (await pool.query("SELECT value->>'enc' AS v FROM platform_settings WHERE key = 'google_service_account'")).rows[0];
  if (g?.v) formats[formatOf(g.v)] = (formats[formatOf(g.v)] ?? 0) + 1;
  out.production_formats = formats;
  out.stored_values_shared_between_businesses = [...owners.values()].filter((s) => s.size > 1).length;

  // 2. Stand-ins: each distinct stored value → a v1 value of a random stand-in under the throwaway key (plain values
  //    → a plain stand-in). Nothing from production's credentials survives in the copy after this step.
  const standIn = new Map();
  const replace = (v) => {
    const h = createHash('sha256').update(String(v)).digest('hex');
    if (!standIn.has(h)) {
      const fake = `stand-in-${randomBytes(12).toString('hex')}`;
      standIn.set(h, formatOf(v) === 'plain' ? `plain:https://sheetdb.io/api/v1/${fake}` : encryptV1(KEY, fake));
    }
    return standIn.get(h);
  };
  let replaced = 0;
  for (const [, s] of Object.entries(CREDENTIALS)) {
    if (!(await present(s.table))) continue;
    const { rows } = await pool.query(`SELECT ${s.pk} AS k, ${s.column} AS v FROM ${s.table} WHERE ${s.column} IS NOT NULL`);
    for (const r of rows) { await pool.query(`UPDATE ${s.table} SET ${s.column} = $2 WHERE ${s.pk} = $1`, [r.k, replace(r.v)]); replaced += 1; }
  }
  if (g?.v) { await pool.query("UPDATE platform_settings SET value = jsonb_set(value, '{enc}', to_jsonb($1::text)) WHERE key = 'google_service_account'", [replace(g.v)]); replaced += 1; }
  out.stand_ins = replaced;
  check(replaced > 0, 'the copy holds no stored credentials: nothing was rehearsed');
  // Rows holding a value that also appears under another business, and rows whose business no longer exists: the
  // migration must quarantine exactly these.
  const sharedHashes = new Set([...owners.entries()].filter(([, set]) => set.size > 1).map(([h]) => h));
  const shared = [...sharedHashes].reduce((a, h) => a + rowsOf.get(h), 0) + orphans.filter((h) => !sharedHashes.has(h)).length;
  out.rows_without_existing_business = orphans.length;
  out.rows_expected_in_quarantine = shared;

  const snapshot = async () => {
    const all = [];
    for (const [, s] of Object.entries(CREDENTIALS)) {
      if (!(await present(s.table))) continue;
      const { rows } = await pool.query(`SELECT ${s.pk}::text AS k, ${s.column} AS v FROM ${s.table} WHERE ${s.column} IS NOT NULL ORDER BY 1`);
      // A plain value is never put back as plain (rollback seals it in v1): only its format is compared.
      all.push(...rows.map((r) => `${s.table}.${s.column}:${r.k}:${formatOf(r.v) === 'plain' ? 'plain' : createHash('sha256').update(r.v).digest('hex')}`));
    }
    return all.sort().join('\n');
  };
  const plainBefore = (await snapshot()).split('\n').filter((l) => l.endsWith(':plain')).length;
  const standInSnapshot = await snapshot();

  // 3. Dry run: nothing changes.
  const inv0 = await inventory(pool, config);
  const dry = await run(pool, config, { mode: 'dry-run' });
  out.dry_run = dry.counts;
  // The same detail the production dry run shows (identifiers and reason codes only).
  out.dry_run_detail = {
    ownership: dry.ownership, formats: dry.formats, reasons: dry.reasons,
    places: dry.places.filter((p) => p.total).map((p) => ({ name: p.name, total: p.total, formats: p.formats, ownership: p.ownership, actions: p.actions, shared: p.shared })),
    places_empty: dry.places.filter((p) => p.present && !p.total).map((p) => p.name),
    places_not_present: dry.places.filter((p) => !p.present).map((p) => p.name),
    quarantine: dry.quarantine.map((q) => ({ spec: q.spec, row: q.row_key, business: q.business_id, reason: q.reason })),
  };
  check(dry.places.reduce((a, p) => a + p.total, 0) === dry.counts.values, 'the dry run categories do not add up');
  check((await inventory(pool, config)).totals.v1 === inv0.totals.v1, 'dry run changed something');
  // Rollout step 1 (new values still written as v1): migrate is refused and changes nothing.
  const step1 = await run(pool, { ...config, credentials: { ...config.credentials, write: 'v1' } }, { mode: 'migrate' });
  out.migrate_while_writing_v1 = step1.blockers ?? 'NOT REFUSED';
  check(step1.done === false && (await snapshot()) === standInSnapshot, 'migrate was not refused while writing v1');

  // 4. A crash part-way (the 2nd credential fails), then 3 runs at once to finish.
  let n = 0;
  const crashed = await run(pool, config, { mode: 'migrate', hooks: { beforeWrite: () => { n += 1; if (n === 2) throw new Error('simulated crash'); } } });
  out.crashed_run = crashed.counts;
  const resumed = await Promise.all([1, 2, 3].map(() => run(pool, config, { mode: 'migrate' })));
  out.resumed_runs = resumed.map((r) => r.counts);
  const inv1 = await inventory(pool, config);
  out.after_migrate = inv1.totals;
  check(inv1.totals.v1 + inv1.totals.plain === inv1.quarantined.filter((q) => q.status === 'quarantined').length, 'values left unmigrated that are not quarantined');
  check(inv1.quarantined.filter((q) => q.status === 'failed').length === 0, 'failed records left after resuming');
  check(inv1.quarantined.length === shared, `quarantined ${inv1.quarantined.length}, expected ${shared} (stored values shared between businesses, or without an existing business)`);
  const twice = (await pool.query("SELECT count(*)::int AS n FROM credential_migration WHERE status = 'migrated' AND attempts > 2")).rows[0].n;
  check(twice === 0, 'a credential was processed more than once after the crash');
  const verify = await run(pool, config, { mode: 'verify' });
  out.verify = verify.counts;
  check(verify.counts.failed === 0, 'verify found values that do not open');

  // 5. Rollback: the exact previous values come back; then migrate again.
  const back = await rollback(pool, config);
  out.rollback = back.counts;
  check(back.counts.failed === 0, 'rollback failures');
  const rolledBack = (await snapshot()).split('\n');
  const expected = standInSnapshot.split('\n').filter((l) => !l.endsWith(':plain'));
  check(expected.every((l) => rolledBack.includes(l)), 'rollback did not restore every previous value exactly');
  check(back.counts.resealed_v1 === plainBefore, 'plain values were not sealed (v1) on rollback');
  const again = await run(pool, config, { mode: 'migrate' });
  out.migrate_again = again.counts;
  check(again.counts.failed === 0, 'second migration failures');

  // 6. Finalize: refused while v1 reading is on, and (if anything is quarantined) while quarantined values remain.
  const blocked = await finalize(pool, config);
  check(!blocked.done && blocked.blockers.includes('legacy_read_on'), 'finalize was not refused with v1 reading on');
  const fin = await finalize(pool, { ...config, credentials: { ...config.credentials, legacyRead: false } });
  out.finalize = fin.done ? fin.counts : { done: false, blockers: fin.blockers };
  if (!shared) check(fin.done, 'finalize refused with nothing quarantined');

  // 7. Reconcile every table's row count: the migration adds no row and removes no row anywhere.
  const after = await rowCounts();
  const diff = Object.keys(before).filter((t) => before[t] !== after[t]);
  out.row_count_differences = diff.length;
  check(diff.length === 0, `row counts changed: ${diff.join(', ')}`);
  console.log(JSON.stringify(out, null, 2));
  if (problems.length) { console.error(`REHEARSAL FAILED: ${problems.join('; ')}`); process.exitCode = 1; } else console.log('REHEARSAL PASSED');
} finally {
  await pool.end();
}
