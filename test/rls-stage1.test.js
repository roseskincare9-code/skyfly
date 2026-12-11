// Row-level security, stage 1 (migrations/092_rls_stage1.sql, src/lib/tenantContext.js).
// - Every table with a NOT NULL business_id has RLS enabled and FORCED (applies to the table owner too) and the
//   skyfly_tenant policy. A new business-owned table fails here until it gets the policy.
// - With a business context, a query sees, inserts, changes and deletes only that business's rows.
// - Without a context, nothing changes (stage 1 is additive; the full test suite runs with these policies on).
// - The context is transaction-local: a pooled connection never carries it to the next use.
// The test database login is a superuser, which bypasses RLS, so the policy checks run as a probe role that is
// neither superuser nor BYPASSRLS (like the production login, which owns the tables; FORCE covers owners).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { setup, resetDatabase, testDatabaseUrl } from './helpers.js';
import { withBusiness } from '../src/lib/tenantContext.js';

const { pool } = setup({});
let A; let B;

async function asProbe(businessId, fn) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SET LOCAL ROLE skyfly_rls_probe');
    if (businessId != null) await client.query("SELECT set_config('skyfly.business_id', $1, true)", [String(businessId)]);
    return await fn(client);
  } finally {
    await client.query('ROLLBACK').catch(() => {});
    client.release();
  }
}

before(async () => {
  await resetDatabase(pool);
  await pool.query(`DO $$ BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'skyfly_rls_probe') THEN CREATE ROLE skyfly_rls_probe NOLOGIN NOSUPERUSER NOBYPASSRLS; END IF;
    END $$`);
  await pool.query('GRANT USAGE ON SCHEMA public TO skyfly_rls_probe');
  await pool.query('GRANT ALL ON ALL TABLES IN SCHEMA public TO skyfly_rls_probe');
  await pool.query('GRANT ALL ON ALL SEQUENCES IN SCHEMA public TO skyfly_rls_probe');
  const { rows: [u] } = await pool.query("INSERT INTO users (email, password_hash, name) VALUES ('rls-a@shop.test', 'x', 'A') RETURNING id");
  const { rows: [v] } = await pool.query("INSERT INTO users (email, password_hash, name) VALUES ('rls-b@shop.test', 'x', 'B') RETURNING id");
  A = (await pool.query("INSERT INTO businesses (owner_id, name, slug) VALUES ($1, 'RLS A', 'rls-a') RETURNING id", [u.id])).rows[0].id;
  B = (await pool.query("INSERT INTO businesses (owner_id, name, slug) VALUES ($1, 'RLS B', 'rls-b') RETURNING id", [v.id])).rows[0].id;
  for (const [biz, code] of [[A, 'a1'], [A, 'a2'], [B, 'b1']]) {
    await pool.query("INSERT INTO products (business_id, code, name, price_minor) VALUES ($1, $2, $3, 1000)", [biz, code, `Product ${code}`]);
  }
});
after(async () => { await pool.end(); });

test('every table with a NOT NULL business_id has FORCED row-level security and the skyfly_tenant policy', async () => {
  const { rows: owned } = await pool.query(
    `SELECT c.table_name FROM information_schema.columns c JOIN information_schema.tables t USING (table_schema, table_name)
      WHERE c.table_schema = 'public' AND t.table_type = 'BASE TABLE' AND c.column_name = 'business_id' AND c.is_nullable = 'NO' ORDER BY 1`);
  assert.equal(owned.length, 59, 'the 59 business-owned tables of test/tenant-schema.test.js');
  const { rows } = await pool.query(
    `SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity,
            EXISTS (SELECT 1 FROM pg_policies p WHERE p.schemaname = 'public' AND p.tablename = c.relname AND p.policyname = 'skyfly_tenant' AND p.cmd = 'ALL') AS policy
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND c.relname = ANY($1)`, [owned.map((r) => r.table_name)]);
  const bad = rows.filter((r) => !(r.relrowsecurity && r.relforcerowsecurity && r.policy)).map((r) => r.relname);
  assert.deepEqual(bad, [], 'tables without forced RLS and the policy');
  assert.equal(rows.length, 59);
});

test('with business A\'s context, B\'s rows cannot be read, even when the query asks for them', async () => {
  await asProbe(A, async (c) => {
    const all = await c.query('SELECT business_id, code FROM products ORDER BY code');
    assert.deepEqual(all.rows.map((r) => r.code), ['a1', 'a2']);
    assert.equal((await c.query('SELECT count(*)::int AS n FROM products WHERE business_id = $1', [B])).rows[0].n, 0);
    assert.equal((await c.query('SELECT count(*)::int AS n FROM business_members WHERE business_id = $1', [B])).rows[0].n, 0);
  });
});

test('with business A\'s context, B\'s rows cannot be inserted, changed or deleted', async () => {
  await asProbe(A, async (c) => {
    await assert.rejects(c.query("INSERT INTO products (business_id, code, name, price_minor) VALUES ($1, 'x9', 'Sneaky', 1)", [B]), /row-level security/);
  });
  await asProbe(A, async (c) => {
    assert.equal((await c.query("UPDATE products SET name = 'Changed' WHERE business_id = $1", [B])).rowCount, 0);
    assert.equal((await c.query('DELETE FROM products WHERE business_id = $1', [B])).rowCount, 0);
    // Moving one of A's rows to B is refused too.
    await assert.rejects(c.query("UPDATE products SET business_id = $1 WHERE code = 'a1'", [B]), /row-level security/);
  });
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM products WHERE business_id = $1 AND name = 'Product b1'", [B])).rows[0].n, 1, 'B unchanged');
  // A's own rows can be changed with A's context.
  await asProbe(A, async (c) => {
    assert.equal((await c.query("UPDATE products SET name = 'Renamed' WHERE code = 'a2'")).rowCount, 1);
  });
});

test('without a context nothing changes (stage 1 is additive): both businesses are visible as before', async () => {
  await asProbe(null, async (c) => {
    assert.deepEqual((await c.query('SELECT code FROM products ORDER BY code')).rows.map((r) => r.code), ['a1', 'a2', 'b1']);
  });
});

test('withBusiness: the context holds inside, is gone afterwards on the same pooled connection, and rolls back on error', async () => {
  const single = new pg.Pool({ connectionString: testDatabaseUrl(), max: 1 });
  try {
    const inside = await withBusiness(single, A, async (c) => (await c.query("SELECT current_setting('skyfly.business_id', true) AS v")).rows[0].v);
    assert.equal(inside, String(A));
    const after1 = (await single.query("SELECT coalesce(current_setting('skyfly.business_id', true), '') AS v")).rows[0].v;
    assert.equal(after1, '', 'the next use of the same connection has no business context');
    await assert.rejects(withBusiness(single, A, async (c) => {
      await c.query("INSERT INTO products (business_id, code, name, price_minor) VALUES ($1, 'a3', 'Rolled back', 1)", [A]);
      throw new Error('boom');
    }), /boom/);
    assert.equal((await single.query("SELECT count(*)::int AS n FROM products WHERE code = 'a3'")).rows[0].n, 0);
    assert.equal((await single.query("SELECT coalesce(current_setting('skyfly.business_id', true), '') AS v")).rows[0].v, '');
    await assert.rejects(withBusiness(single, null, async () => {}), /business ID is required/);
    await assert.rejects(withBusiness(single, 'x', async () => {}), /business ID is required/);
  } finally {
    await single.end();
  }
});

test('withBusiness under a role like production\'s (no superuser, no BYPASSRLS): only that business\'s rows', async () => {
  const rows = await withBusiness(pool, B, async (c) => {
    await c.query('SET LOCAL ROLE skyfly_rls_probe');
    return (await c.query('SELECT code FROM products ORDER BY code')).rows.map((r) => r.code);
  });
  assert.deepEqual(rows, ['b1']);
});
