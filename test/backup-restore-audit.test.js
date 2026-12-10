// Disaster recovery with the Super Admin view log (migrations/089_admin_view_log.sql).
//
// Production already holds Super Admin view entries written before migration 089 (no sign-in reference), and
// may hold views by accounts that are no longer Super Admins. This test rebuilds that situation faithfully:
// the source database is first migrated only up to 088 and given entries exactly as the old code wrote them,
// then upgraded with the remaining migrations (the deploy path), then used by the current app, which adds a
// new-format entry. It then makes a real backup (exportBackup, as /admin/backup.json does), and restores it
// with the real restore script (scripts/restore-backup.mjs: migrations, restore, row-by-row verification)
// into a new, empty database, as the nightly backup check and the restore-test workflow do.
//
// It also proves the restore exception cannot be used anywhere else: a restore mark is refused in a database
// that has businesses, for another transaction, or once its transaction has ended; a session setting does
// nothing; and even during a restore, view entries cannot be changed or deleted.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readdir, readFile, writeFile, mkdtemp, rm } from 'node:fs/promises';
import { readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import request from 'supertest';
import { createPool } from '../src/db.js';
import { createApp } from '../src/app.js';
import { createLoadControl } from '../src/services/load.js';
import { migrate } from '../src/migrate.js';
import { exportBackup, restoreBackup } from '../src/services/backup.js';
import { hashPassword } from '../src/lib/passwords.js';
import { makeConfig, testDatabaseUrl, adminSignIn } from './helpers.js';

const run = promisify(execFile);
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const PASSWORD = 'correct-horse-battery';
const restoreUrl = testDatabaseUrl().replace(/\/[^/]+$/, '/skyfly_restore_test');
const source = createPool(testDatabaseUrl(), false);
const target = createPool(restoreUrl, false);
const config = makeConfig({ allowSignup: true, signupFirstOnly: false, allowedOrigins: [] });
const app = createApp({ pool: source, config, load: createLoadControl({ pool: source, config }) });
const VIEW = 'admin.workspace_opened';
const REFUSED = /admin view log refused/;
const APPEND_ONLY = /append-only/;
let ids; let backup; let dir;

const emptySchema = (db) => db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
const auditRows = async (db) => JSON.parse(JSON.stringify((await db.query('SELECT * FROM audit_log ORDER BY id')).rows));
const viewRows = async (db) => (await db.query('SELECT * FROM audit_log WHERE action = $1 ORDER BY id', [VIEW])).rows;

// Applies only the migrations named before `upTo`, recording them as migrate() does (production at that point).
async function migrateBefore(db, upTo) {
  await db.query('CREATE TABLE IF NOT EXISTS schema_migrations (name TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT now())');
  const files = (await readdir(path.join(ROOT, 'migrations'))).filter((f) => f.endsWith('.sql') && f < upTo).sort();
  for (const f of files) {
    await db.query(await readFile(path.join(ROOT, 'migrations', f), 'utf8'));
    await db.query('INSERT INTO schema_migrations (name) VALUES ($1)', [f]);
  }
}

// Runs fn in one transaction on its own connection; always rolls back unless fn commits.
async function inTransaction(db, fn) {
  const c = await db.connect();
  try { await c.query('BEGIN'); return await fn(c); } finally { await c.query('ROLLBACK').catch(() => {}); c.release(); }
}

before(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'skyfly-restore-'));
  // 1. Production before this release: migrations up to 088, with entries exactly as the old code wrote them.
  await emptySchema(source);
  await migrateBefore(source, '089');
  const hash = await hashPassword(PASSWORD);
  const user = async (email, admin) => (await source.query('INSERT INTO users (email, password_hash, name, email_verified_at, is_platform_admin) VALUES ($1, $2, $3, now(), $4) RETURNING id', [email, hash, email.split('@')[0], admin])).rows[0].id;
  const admin = await user('platform@skyfly.test', true);
  const former = await user('former-admin@skyfly.test', true);
  const owner = await user('ann@shop-a.test', false);
  const ownerB = await user('ben@shop-b.test', false);
  const biz = async (name, slug, ownerId) => (await source.query('INSERT INTO businesses (name, slug, owner_id) VALUES ($1, $2, $3) RETURNING id', [name, slug, ownerId])).rows[0].id;
  const A = await biz('Shop A', 'shop-a', owner);
  const B = await biz('Shop B', 'shop-b', ownerB);
  await source.query("INSERT INTO business_members (business_id, user_id, role) VALUES ($1, $3, 'owner'), ($2, $4, 'owner')", [A, B, owner, ownerB]);
  // The old code: audit(pool, req, { action: 'admin.workspace_opened', businessId }) — details NULL, no reference.
  for (const [b, u] of [[A, admin], [B, admin], [A, former]]) {
    await source.query('INSERT INTO audit_log (business_id, user_id, action, details, ip) VALUES ($1, $2, $3, NULL, $4)', [b, u, VIEW, '203.0.113.7']);
  }
  await source.query("INSERT INTO audit_log (business_id, user_id, action, details) VALUES ($1, $2, 'admin.signed_in', NULL)", [null, admin]);
  // 2. Deploy: the remaining migrations (089 onwards) on top of that data.
  await migrate(source);
  // 3. Later: the former admin loses Super Admin, and a Super Admin views a business through the current app.
  await source.query('UPDATE users SET is_platform_admin = false WHERE id = $1', [former]);
  const agent = request.agent(app);
  await adminSignIn(agent, { email: 'platform@skyfly.test' });
  await agent.get(`/admin/businesses/${B}`).expect(200);
  ids = { admin, former, owner, A, B };
});
after(async () => {
  await source.end(); await target.end();
  if (dir) await rm(dir, { recursive: true, force: true });
});

test('migration compatibility: 089 applies on top of existing old-format view entries and leaves them untouched', async () => {
  const views = await viewRows(source);
  assert.equal(views.length, 4, 'three old entries and one new one');
  assert.equal(views.filter((v) => v.details === null).length, 3, 'old entries kept exactly as written (no reference)');
  const fresh = views.find((v) => v.details);
  assert.equal(Number(fresh.user_id), Number(ids.admin));
  assert.match(fresh.details.session_ref, /^[A-Za-z0-9_-]{16}$/);
  const { rows } = await source.query("SELECT name FROM schema_migrations WHERE name LIKE '089%'");
  assert.equal(rows.length, 1);
  const { rows: [m] } = await source.query('SELECT count(*)::int AS n FROM backup_restore_marks');
  assert.equal(m.n, 0);
});

test('without the fix this restore fails: the guard refuses old-format entries outside a restore', async () => {
  // The exact row a restore copies back, written by anything other than a restore.
  await inTransaction(source, async (c) => {
    await assert.rejects(c.query('INSERT INTO audit_log (business_id, user_id, action, details) VALUES ($1, $2, $3, NULL)', [ids.A, ids.admin, VIEW]), REFUSED);
  });
});

test('a real backup with old- and new-format entries restores with the real restore script and verifies', async () => {
  let out = '';
  await exportBackup(source, (chunk) => { out += chunk; });
  backup = JSON.parse(out);
  const file = path.join(dir, 'backup.json');
  await writeFile(file, out);
  await emptySchema(target);
  const { stdout } = await run(process.execPath, [path.join(ROOT, 'scripts', 'restore-backup.mjs'), file], {
    cwd: ROOT, env: { ...process.env, DATABASE_URL: restoreUrl, DATABASE_SSL: 'false' },
  });
  assert.match(stdout, /Verified: the restored database matches the backup file\./);
  assert.match(stdout, /Super Admin view entries restored: 4 \(3 written before sign-in references, kept unchanged\)/);
  assert.match(stdout, /audit_log\s+\d+ in the file,\s+\d+ restored(?!\s+MISMATCH)/);
});

test('audit history is preserved exactly after restoring: every audit row, old and new format', async () => {
  const [a, b] = [await auditRows(source), await auditRows(target)];
  assert.equal(b.length, a.length);
  assert.deepEqual(b, a, 'identical rows (ids, users, businesses, actions, details, IPs and times)');
  const views = await viewRows(target);
  assert.equal(views.filter((v) => v.details === null).length, 3);
  assert.equal(views.filter((v) => v.details?.session_ref).length, 1);
  assert.ok(views.some((v) => Number(v.user_id) === Number(ids.former)), 'the view by the former Super Admin is kept');
  const { rows: [m] } = await target.query('SELECT count(*)::int AS n FROM backup_restore_marks');
  assert.equal(m.n, 0, 'the restore removed its mark');
});

test('after restoring, the restored database refuses unauthorised entries, changes and deletions as before', async () => {
  const insert = (db, user, details) => db.query('INSERT INTO audit_log (business_id, user_id, action, details) VALUES ($1, $2, $3, $4)', [ids.A, user, VIEW, details]);
  await assert.rejects(insert(target, ids.admin, null), REFUSED, 'no reference');
  await assert.rejects(insert(target, ids.owner, JSON.stringify({ session_ref: 'forged-reference-1' })), REFUSED, 'not a Super Admin');
  await assert.rejects(insert(target, ids.former, JSON.stringify({ session_ref: 'forged-reference-2' })), REFUSED, 'no longer a Super Admin');
  await assert.rejects(target.query("UPDATE audit_log SET details = '{\"session_ref\":\"x\"}' WHERE action = $1", [VIEW]), APPEND_ONLY);
  await assert.rejects(target.query("UPDATE audit_log SET ip = '198.51.100.1' WHERE action = $1", [VIEW]), APPEND_ONLY);
  await assert.rejects(target.query('DELETE FROM audit_log WHERE action = $1', [VIEW]), APPEND_ONLY);
  await assert.rejects(target.query('INSERT INTO backup_restore_marks (txid) VALUES (txid_current())'), /already has businesses/);
  const ok = await target.query('INSERT INTO audit_log (business_id, user_id, action, details) VALUES ($1, $2, $3, $4) RETURNING id', [ids.B, ids.admin, VIEW, JSON.stringify({ session_ref: 'a-new-valid-reference' })]);
  assert.equal(ok.rows.length, 1, 'a valid Super Admin entry is still accepted');
});

test('forged restore marks are refused: live database, another transaction, a finished transaction, a session setting', async () => {
  // A database with businesses (like production) never accepts a mark, even for the current transaction.
  await inTransaction(source, async (c) => {
    await assert.rejects(c.query('INSERT INTO backup_restore_marks (txid) VALUES (txid_current())'), /already has businesses/);
  });
  // In an empty database: a mark for any other transaction is refused.
  await emptySchema(target); await migrate(target);
  await inTransaction(target, async (c) => {
    await assert.rejects(c.query('INSERT INTO backup_restore_marks (txid) VALUES (txid_current() + 1)'), /only valid for the transaction that writes it/);
  });
  await inTransaction(target, async (c) => {
    await assert.rejects(c.query('INSERT INTO backup_restore_marks (txid) VALUES (NULL)'), /only valid for the transaction/);
  });
  // A mark left by an earlier, committed transaction gives a later one nothing.
  await target.query('INSERT INTO backup_restore_marks (txid) VALUES (txid_current())');
  const { rows: [u] } = await target.query("INSERT INTO users (email, password_hash, name) VALUES ('x@skyfly.test', 'x', 'X') RETURNING id");
  const { rows: [b] } = await target.query("INSERT INTO businesses (name, slug, owner_id) VALUES ('X', 'x', $1) RETURNING id", [u.id]);
  await assert.rejects(target.query('INSERT INTO audit_log (business_id, user_id, action) VALUES ($1, $2, $3)', [b.id, u.id, VIEW]), REFUSED);
  await assert.rejects(target.query('UPDATE backup_restore_marks SET txid = txid_current()'), /cannot be changed/);
  // A session setting (or any other client-side switch) is not a restore mark.
  await inTransaction(source, async (c) => {
    await c.query("SET LOCAL skyfly.restoring = 'on'");
    await assert.rejects(c.query('INSERT INTO audit_log (business_id, user_id, action) VALUES ($1, $2, $3)', [ids.A, ids.admin, VIEW]), REFUSED);
  });
});

test('even during a restore, view entries cannot be changed or deleted', async () => {
  await emptySchema(target); await migrate(target);
  await inTransaction(target, async (c) => {
    await c.query('INSERT INTO backup_restore_marks (txid) VALUES (txid_current())');
    const { rows: [u] } = await c.query("INSERT INTO users (email, password_hash, name) VALUES ('y@skyfly.test', 'x', 'Y') RETURNING id");
    const { rows: [b] } = await c.query("INSERT INTO businesses (name, slug, owner_id) VALUES ('Y', 'y', $1) RETURNING id", [u.id]);
    await c.query('INSERT INTO audit_log (business_id, user_id, action) VALUES ($1, $2, $3)', [b.id, u.id, VIEW]);
    await c.query('SAVEPOINT s');
    await assert.rejects(c.query("UPDATE audit_log SET details = '{}' WHERE action = $1", [VIEW]), APPEND_ONLY);
    await c.query('ROLLBACK TO SAVEPOINT s');
    await assert.rejects(c.query('DELETE FROM audit_log WHERE action = $1', [VIEW]), APPEND_ONLY);
  });
});

test('restoring never touches a database with businesses, and a failed restore leaves no mark', async () => {
  await assert.rejects(restoreBackup(source, backup), /already has businesses/);
  const { rows: [m] } = await source.query('SELECT count(*)::int AS n FROM backup_restore_marks');
  assert.equal(m.n, 0);
  // A restore that fails half-way rolls back everything, its mark included.
  await emptySchema(target); await migrate(target);
  const broken = JSON.parse(JSON.stringify(backup));
  const t = broken.tables.business_members;
  t.rows.push([...t.rows[0]]); // duplicate primary key
  await assert.rejects(restoreBackup(target, broken));
  const { rows: [n] } = await target.query('SELECT (SELECT count(*) FROM businesses)::int AS b, (SELECT count(*) FROM backup_restore_marks)::int AS m');
  assert.deepEqual(n, { b: 0, m: 0 });
});

test('only the restore code writes restore marks; no request handler can', () => {
  const walk = (d) => readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]));
  const users = walk(path.join(ROOT, 'src')).filter((f) => f.endsWith('.js') && /backup_restore_marks/.test(readFileSync(f, 'utf8')));
  assert.deepEqual(users.map((f) => path.relative(ROOT, f)), ['src/services/backup.js']);
  const src = readFileSync(path.join(ROOT, 'src', 'services', 'backup.js'), 'utf8');
  const fn = src.slice(src.indexOf('export async function restoreBackup'));
  assert.ok(fn.indexOf('already has businesses') < fn.indexOf('INSERT INTO backup_restore_marks'), 'the mark is written only after the empty-database check');
});
