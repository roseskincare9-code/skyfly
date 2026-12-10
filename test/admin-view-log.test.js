// Super Admin view logging: the first time in a Super Admin sign-in that a business is viewed (its workspace or its
// page in the Super Admin area) is recorded once, with who, which business, when, a reference of that sign-in (never
// the session ID), where and the IP. Repeated or simultaneous views in the same sign-in add nothing; a new sign-in
// is a new reference. Business owners, staff and a platform admin without the Super Admin sign-in create no such
// entries, cannot influence them, and nobody can rewrite or delete them (database guard).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import request from 'supertest';
import { setup, resetDatabase, signUp, csrfToken, adminSignIn } from './helpers.js';
import { hashPassword } from '../src/lib/passwords.js';

const { pool, app } = setup({ allowSignup: true, signupFirstOnly: false, allowedOrigins: [] });
const PASSWORD = 'correct-horse-battery';
let admin; let ownerA; let ownerB; let staffA; let A; let B; let C; let adminId;

const views = (businessId) => pool.query("SELECT user_id, business_id, details, ip, created_at FROM audit_log WHERE action = 'admin.workspace_opened' AND ($1::bigint IS NULL OR business_id = $1) ORDER BY id", [businessId ?? null]).then((r) => r.rows);
const lastSignInRef = async () => (await pool.query("SELECT details->>'session_ref' AS ref FROM audit_log WHERE action = 'admin.signed_in' ORDER BY id DESC LIMIT 1")).rows[0].ref;
const bizOf = async (email) => (await pool.query('SELECT b.id FROM businesses b JOIN users u ON u.id = b.owner_id WHERE u.email = $1', [email])).rows[0].id;
async function login(email) {
  const agent = request.agent(app);
  const _csrf = await csrfToken(agent, '/login');
  await agent.post('/login').type('form').send({ _csrf, email, password: PASSWORD }).expect(302);
  return agent;
}

before(async () => {
  await resetDatabase(pool);
  admin = await signUp(app, { name: 'Platform', email: 'platform@skyfly.test' });
  adminId = (await pool.query("UPDATE users SET is_platform_admin = true WHERE email = 'platform@skyfly.test' RETURNING id")).rows[0].id;
  ownerA = await signUp(app, { name: 'Ann', email: 'ann@shop-a.test', business: 'Shop A' });
  ownerB = await signUp(app, { name: 'Ben', email: 'ben@shop-b.test', business: 'Shop B' });
  await signUp(app, { name: 'Cal', email: 'cal@shop-c.test', business: 'Shop C' });
  [A, B, C] = [await bizOf('ann@shop-a.test'), await bizOf('ben@shop-b.test'), await bizOf('cal@shop-c.test')];
  const { rows: [s] } = await pool.query("INSERT INTO users (email, password_hash, name, email_verified_at) VALUES ('sam@shop-a.test', $1, 'Sam', now()) RETURNING id", [await hashPassword(PASSWORD)]);
  await pool.query("INSERT INTO business_members (business_id, user_id, role) VALUES ($1, $2, 'staff')", [A, s.id]);
  staffA = await login('sam@shop-a.test');
});
after(async () => { await pool.end(); });

test('business owners, staff and an admin without the Super Admin sign-in record no views, whatever they send', async () => {
  const forged = { session_ref: 'forged', where: 'admin_page', adminUserId: 1, adminVerifiedAt: Date.now() };
  for (const path of ['', '/orders', '/products', '/settings', '/team']) {
    await ownerA.get(`/businesses/${A}${path}`).query(forged).set('X-Session-Ref', 'forged');
    await staffA.get(`/businesses/${A}${path}`).query(forged);
    assert.equal((await ownerB.get(`/businesses/${A}${path}`).query(forged)).status, 404, `B → A${path}`);
  }
  assert.equal((await ownerA.get(`/admin/businesses/${B}`)).status, 404, 'no Super Admin page for an owner');
  const _csrf = await csrfToken(ownerA, `/businesses/${A}`);
  await ownerA.post(`/businesses/${A}/settings`).type('form').send({ _csrf, ...forged });
  // A platform admin who has only the normal sign-in: sent to the Super Admin sign-in, nothing recorded.
  const plain = await login('platform@skyfly.test');
  const r = await plain.get(`/businesses/${A}`);
  assert.equal(r.status, 302); assert.match(r.headers.location, /^\/admin\/login/);
  assert.deepEqual(await views(), []);
});

let firstRef;
test('a Super Admin\'s first view of a business is recorded once per sign-in, with identity, business, time, reference, place and IP', async () => {
  await adminSignIn(admin, { email: 'platform@skyfly.test' });
  firstRef = await lastSignInRef();
  assert.match(firstRef, /^[A-Za-z0-9_-]{16}$/, 'a random reference, written with the sign-in');
  for (const path of ['', '/orders', '/products', '', '/orders']) await admin.get(`/businesses/${A}${path}`).expect(200);
  await admin.get(`/admin/businesses/${A}`).expect(200);
  let rows = await views(A);
  assert.equal(rows.length, 1, 'repeated views in one sign-in are not logged again');
  assert.equal(Number(rows[0].user_id), Number(adminId));
  assert.equal(Number(rows[0].business_id), Number(A));
  assert.equal(rows[0].details.session_ref, firstRef);
  assert.equal(rows[0].details.where, 'workspace');
  assert.equal(rows[0].details.path, `/businesses/${A}`);
  assert.ok(rows[0].created_at instanceof Date);
  assert.ok(rows[0].ip);
  assert.deepEqual(Object.keys(rows[0].details).sort(), ['path', 'session_ref', 'where'], 'only these: never the session ID or cookie');
  const { rows: [sess] } = await pool.query('SELECT sid FROM user_sessions ORDER BY expire DESC LIMIT 1').catch(() => ({ rows: [] }));
  if (sess) assert.ok(!JSON.stringify(rows[0].details).includes(sess.sid), 'the session ID is not stored');
  // The business page in the Super Admin area counts as a view too (first view of B is there).
  await admin.get(`/admin/businesses/${B}`).expect(200);
  await admin.get(`/businesses/${B}`).expect(200);
  rows = await views(B);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].details.where, 'admin_page');
});

test('simultaneous first views still give one entry (the database refuses the duplicate)', async () => {
  await Promise.all(Array.from({ length: 6 }, (_, i) => admin.get(`/businesses/${C}${i % 2 ? '/orders' : ''}`)));
  assert.equal((await views(C)).length, 1);
});

test('a new Super Admin sign-in is a new reference: the next view is recorded again; the page lists the views', async () => {
  await adminSignIn(admin, { email: 'platform@skyfly.test' });
  const ref2 = await lastSignInRef();
  assert.notEqual(ref2, firstRef);
  await admin.get(`/businesses/${A}`).expect(200);
  const rows = await views(A);
  assert.equal(rows.length, 2);
  assert.deepEqual(rows.map((r) => r.details.session_ref), [firstRef, ref2]);
  const page = await admin.get(`/admin/businesses/${A}`).expect(200);
  assert.equal((page.text.match(/data-admin-view>/g) || []).length, 2);
  assert.match(page.text, /data-admin-views[\s\S]*platform@skyfly\.test[\s\S]*Workspace/);
  assert.doesNotMatch(page.text.split('data-admin-views')[0], /admin\.workspace_opened/, 'not mixed into the subscription history');
  // Leaving the Super Admin area ends support access: nothing more is viewed or logged.
  const _csrf = await csrfToken(admin, '/admin');
  await admin.post('/admin/logout').type('form').send({ _csrf }).expect(302);
  assert.equal((await admin.get(`/businesses/${A}`)).status, 302);
  assert.equal((await views(A)).length, 2);
});

test('the database accepts view entries only for a Super Admin with a reference, and never lets them be changed or deleted', async () => {
  const insert = (userId, details) => pool.query("INSERT INTO audit_log (business_id, user_id, action, details) VALUES ($1, $2, 'admin.workspace_opened', $3)", [A, userId, details]);
  const annId = (await pool.query("SELECT id FROM users WHERE email = 'ann@shop-a.test'")).rows[0].id;
  await assert.rejects(insert(annId, { session_ref: 'x'.repeat(16) }), /only a Super Admin/, 'a business owner');
  await assert.rejects(insert(adminId, { where: 'workspace' }), /only a Super Admin/, 'without a reference');
  await assert.rejects(pool.query("INSERT INTO audit_log (business_id, user_id, action, details) VALUES (NULL, $1, 'admin.workspace_opened', '{\"session_ref\":\"abc\"}')", [adminId]), /only a Super Admin/);
  await assert.rejects(pool.query("UPDATE audit_log SET details = '{\"session_ref\":\"rewritten\"}' WHERE action = 'admin.workspace_opened'"), /append-only/);
  await assert.rejects(pool.query("UPDATE audit_log SET created_at = now() - interval '1 year' WHERE action = 'admin.workspace_opened'"), /append-only/);
  await assert.rejects(pool.query("UPDATE audit_log SET action = 'other' WHERE action = 'admin.workspace_opened'"), /append-only/);
  await assert.rejects(pool.query("UPDATE audit_log SET action = 'admin.workspace_opened' WHERE id = (SELECT max(id) FROM audit_log WHERE action <> 'admin.workspace_opened')"), /append-only/, 'no disguising another entry as a view');
  await assert.rejects(pool.query("DELETE FROM audit_log WHERE action = 'admin.workspace_opened'"), /append-only/);
  assert.equal((await views(A)).length, 2, 'unchanged');
  // Other audit entries are unaffected.
  await pool.query("UPDATE audit_log SET details = details WHERE action = 'admin.signed_in'");
});

test('deleting an account or a business still works (the entries follow the normal rules)', async () => {
  // A second Super Admin views C, then the account is deleted: the entry stays, without the user.
  const { rows: [u] } = await pool.query("INSERT INTO users (email, password_hash, name, is_platform_admin, email_verified_at) VALUES ('temp-admin@skyfly.test', $1, 'Temp', true, now()) RETURNING id", [await hashPassword(PASSWORD)]);
  const temp = await login('temp-admin@skyfly.test');
  await adminSignIn(temp, { email: 'temp-admin@skyfly.test' });
  await temp.get(`/businesses/${C}`).expect(200);
  assert.equal((await views(C)).length, 2);
  await pool.query('DELETE FROM users WHERE id = $1', [u.id]);
  const rows = await views(C);
  assert.equal(rows.length, 2);
  assert.equal(rows[1].user_id, null);
  // Deleting the business removes its own entries with it.
  await pool.query('DELETE FROM businesses WHERE id = $1', [C]);
  assert.equal((await views(C)).length, 0);
});

test('no application code updates or deletes audit entries', () => {
  const dir = new URL('../src/', import.meta.url);
  const walk = (d) => readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(new URL(`${e.name}/`, d)) : e.name.endsWith('.js') ? [new URL(e.name, d)] : []));
  const offenders = walk(dir).filter((f) => /(UPDATE|DELETE\s+FROM)\s+audit_log/i.test(readFileSync(f, 'utf8')));
  assert.deepEqual(offenders.map(String), []);
});
