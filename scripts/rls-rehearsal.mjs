// RLS stage 1 rehearsal on a RESTORED COPY of a backup (a throwaway database on a CI runner; never production).
// Run after scripts/restore-backup.mjs. Prints only table names, counts and timings: never row contents.
//   ADMIN_URL   superuser connection to the throwaway database (makes the owner role and hands it the tables)
//   OWNER_URL   the same database as that non-superuser owner (like production's login)
import pg from 'pg';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';

const admin = new pg.Client({ connectionString: process.env.ADMIN_URL });
await admin.connect();
let failed = 0;
const check = (name, ok, detail) => { if (!ok) failed += 1; console.log(`${ok ? 'PASS' : 'FAIL'}  ${name} — ${detail}`); };

// 1. A non-superuser, non-BYPASSRLS owner of every table, like production's login.
await admin.query("DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rehearsal_owner') THEN CREATE ROLE rehearsal_owner LOGIN PASSWORD 'rehearsal' NOSUPERUSER NOBYPASSRLS; END IF; END $$");
await admin.query('GRANT ALL ON SCHEMA public TO rehearsal_owner');
for (const kind of [['r', 'TABLE'], ['S', 'SEQUENCE']]) {
  const { rows } = await admin.query("SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND c.relkind = $1", [kind[0]]);
  for (const r of rows) await admin.query(`ALTER ${kind[1]} public.${pg.escapeIdentifier(r.relname)} OWNER TO rehearsal_owner`);
}
const { rows: fns } = await admin.query("SELECT p.oid::regprocedure AS sig FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'public'");
for (const f of fns) await admin.query(`ALTER FUNCTION ${f.sig} OWNER TO rehearsal_owner`);

// The restore script builds the schema with this branch's migrations, so 092 may already be in. Undo it so the
// rehearsal applies it the way production will: as the owner, on a database that already holds the data.
if ((await admin.query("SELECT 1 FROM schema_migrations WHERE name = '092_rls_stage1.sql'")).rowCount) {
  await admin.query(readFileSync('migrations/rollback/092_rls_stage1_down.sql', 'utf8'));
  await admin.query("DELETE FROM schema_migrations WHERE name = '092_rls_stage1.sql'");
  console.log('INFO  092 was applied while the schema was built for the restore; rolled back to rehearse it on the restored data');
}

const owner = new pg.Client({ connectionString: process.env.OWNER_URL });
await owner.connect();
const { rows: [who] } = await owner.query('SELECT current_user AS u, rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user');
check('Rehearsal login is like production (no superuser, no BYPASSRLS)', !who.rolsuper && !who.rolbypassrls, `${who.u}`);

const tables = (await owner.query(
  `SELECT c.table_name FROM information_schema.columns c JOIN information_schema.tables t USING (table_schema, table_name)
    WHERE c.table_schema = 'public' AND t.table_type = 'BASE TABLE' AND c.column_name = 'business_id' AND c.is_nullable = 'NO' ORDER BY 1`)).rows.map((r) => r.table_name);
const counts = async (db) => { const out = {}; for (const t of tables) out[t] = (await db.query(`SELECT count(*)::int AS n FROM ${pg.escapeIdentifier(t)}`)).rows[0].n; return out; };
const QUERIES = {
  'orders list (largest business)': (b) => [`SELECT * FROM orders WHERE business_id = $1 ORDER BY created_at DESC LIMIT 50`, [b]],
  'customers summary (largest business)': (b) => [`SELECT phone, count(*), max(created_at) FROM orders WHERE business_id = $1 GROUP BY phone ORDER BY 3 DESC LIMIT 50`, [b]],
  'orders across all businesses (platform job)': () => [`SELECT business_id, count(*) FROM orders GROUP BY business_id`, []],
};
const time = async (db, [sql, args]) => { let best = Infinity; for (let i = 0; i < 5; i += 1) { const t = process.hrtime.bigint(); await db.query(sql, args); best = Math.min(best, Number(process.hrtime.bigint() - t) / 1e6); } return best; };
const { rows: top } = await owner.query('SELECT business_id, count(*)::int AS n FROM products GROUP BY business_id UNION ALL SELECT business_id, count(*)::int FROM orders GROUP BY business_id ORDER BY n DESC LIMIT 3')
  .then(({ rows }) => ({ rows: [...new Map(rows.map((r) => [r.business_id, r])).values()] }));
check('Businesses to check with a context', top.length > 0, `${top.length} (the largest by orders or products)`);
const big = top[0]?.business_id ?? 1;

const before = await counts(owner);
const timesBefore = {};
for (const [k, q] of Object.entries(QUERIES)) timesBefore[k] = await time(owner, q(big));

// 2. Apply the pending migration(s) of this branch as the owner (like Render's pre-deploy step).
const mig = spawnSync('node', ['src/migrate.js'], { env: { ...process.env, DATABASE_URL: process.env.OWNER_URL, SESSION_SECRET: 'rehearsal' }, encoding: 'utf8' });
console.log(mig.stdout.trim().split('\n').filter((l) => /092|up to date/.test(l)).join('\n'));
const applied = mig.status === 0 && /Applied migration 092_rls_stage1\.sql/.test(mig.stdout);
check('Migration 092 applies as the table owner', applied, applied ? 'applied' : `exit ${mig.status}: ${(mig.stderr || mig.stdout || '').trim().split('\n').pop()}`);
const { rows: [rls] } = await owner.query("SELECT count(*) FILTER (WHERE relrowsecurity AND relforcerowsecurity)::int AS n FROM pg_class WHERE relnamespace = 'public'::regnamespace");
check('Forced RLS on every business-owned table', rls.n === tables.length, `${rls.n} of ${tables.length}`);

// 3. No context: exactly the same rows as before.
const after = await counts(owner);
const diff = tables.filter((t) => before[t] !== after[t]);
check('Without a business context nothing changes (row counts per table)', diff.length === 0, diff.length ? `differs: ${diff.join(', ')}` : `${tables.length} tables, ${Object.values(after).reduce((a, b) => a + b, 0)} rows, identical`);

// 4. With a business context: that business's rows only, for the three largest businesses.
for (const { business_id: b } of top) {
  await owner.query('BEGIN');
  await owner.query("SELECT set_config('skyfly.business_id', $1, true)", [String(b)]);
  const bad = [];
  for (const t of tables) {
    const seen = (await owner.query(`SELECT count(*)::int AS n, count(*) FILTER (WHERE business_id <> $1)::int AS other FROM ${pg.escapeIdentifier(t)}`, [b])).rows[0];
    const own = (await admin.query(`SELECT count(*)::int AS n FROM ${pg.escapeIdentifier(t)} WHERE business_id = $1`, [b])).rows[0].n;
    if (seen.other !== 0 || seen.n !== own) bad.push(`${t} (${seen.n}/${own}, other ${seen.other})`);
  }
  await owner.query('ROLLBACK');
  check(`Business #${b}'s context: only its own rows in all ${tables.length} tables`, bad.length === 0, bad.length ? bad.join('; ') : 'exact');
}

// 5. Speed: no-context queries before vs after (best of 5).
for (const [k, q] of Object.entries(QUERIES)) {
  const t = await time(owner, q(big));
  check(`Speed: ${k}`, t <= Math.max(timesBefore[k] * 1.5, timesBefore[k] + 5), `${timesBefore[k].toFixed(2)} ms before, ${t.toFixed(2)} ms after`);
}

// 6. Rollback, then apply again.
await owner.query(readFileSync('migrations/rollback/092_rls_stage1_down.sql', 'utf8'));
const { rows: [rb] } = await owner.query("SELECT (SELECT count(*) FROM pg_class WHERE relnamespace = 'public'::regnamespace AND (relrowsecurity OR relforcerowsecurity))::int AS t, (SELECT count(*) FROM pg_policies WHERE policyname = 'skyfly_tenant')::int AS p");
const afterRollback = await counts(owner);
check('Rollback removes every policy and changes no data', rb.t === 0 && rb.p === 0 && tables.every((t) => afterRollback[t] === before[t]), `${rb.t} tables with RLS, ${rb.p} policies, row counts identical`);
await owner.query(readFileSync('migrations/092_rls_stage1.sql', 'utf8'));
const { rows: [re] } = await owner.query("SELECT count(*)::int AS p FROM pg_policies WHERE policyname = 'skyfly_tenant'");
check('Applying again after a rollback works', re.p === tables.length, `${re.p} policies`);

await owner.end(); await admin.end();
console.log(failed ? `\n${failed} check(s) failed` : '\nAll RLS rehearsal checks passed');
process.exit(failed ? 1 : 0);
