// Super Admin follow-ups from the isolation audit (docs/isolation-audit-2026-12-11.md):
// - W9: a business made by a Super Admin shows its real owner (the member with the owner role), or the open owner
//   invitation, never the Super Admin. When the invited owner joins, they become the recorded owner (owner_id).
// - W7: opening a Super Admin list page is recorded once per Super Admin sign-in (who, which page, when). Owners and
//   staff can't open those pages and record nothing.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import request from 'supertest';
import { setup, resetDatabase, signUp, csrfToken, adminSignIn } from './helpers.js';

const { pool, app } = setup({ allowSignup: true, signupFirstOnly: false, allowedOrigins: [] });
const PASSWORD = 'correct-horse-battery';
let admin; let adminId; let owner; let bizId; let inviteLink;

const listViews = () => pool.query("SELECT user_id, business_id, details, ip FROM audit_log WHERE action = 'admin.list_viewed' ORDER BY id").then((r) => r.rows);
const registrationRow = async (agent, id) => {
  const page = await agent.get('/admin').expect(200);
  const m = page.text.match(new RegExp(`data-registration="${id}"[\\s\\S]*?</tr>`));
  assert.ok(m, 'the business is listed under the newest registrations');
  return m[0];
};

before(async () => {
  await resetDatabase(pool);
  admin = await signUp(app, { name: 'Platform', email: 'platform@skyfly.test' });
  adminId = (await pool.query("UPDATE users SET is_platform_admin = true WHERE email = 'platform@skyfly.test' RETURNING id")).rows[0].id;
  owner = await signUp(app, { name: 'Ann', email: 'ann@shop-a.test', business: 'Shop A' });
  await adminSignIn(admin, { email: 'platform@skyfly.test' });
});
after(async () => { await pool.end(); });

test('W9: a business made by a Super Admin lists the invited owner, then the owner who joined, never the Super Admin', async () => {
  const _csrf = await csrfToken(admin, '/admin/businesses/new');
  const created = await admin.post('/admin/businesses').type('form').send({
    _csrf, name: 'Made By Admin (test)', currency: 'NGN', timezone: 'Africa/Lagos', subscription_status: 'internal', owner_email: 'cleo@shop-c.test',
  }).expect(200);
  inviteLink = created.text.match(/\/invite\/([A-Za-z0-9_-]{20,})/)[1];
  bizId = (await pool.query("SELECT id, owner_id FROM businesses WHERE name = 'Made By Admin (test)'")).rows[0].id;
  // Before the owner joins: the Super Admin is the recorded creator only (no membership, no access).
  assert.equal((await pool.query('SELECT owner_id FROM businesses WHERE id = $1', [bizId])).rows[0].owner_id, adminId);
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM business_members WHERE business_id = $1', [bizId])).rows[0].n, 0);
  let row = await registrationRow(admin, bizId);
  assert.match(row, /owner invited: cleo@shop-c\.test/);
  assert.doesNotMatch(row, /platform@skyfly\.test/);

  // The invited owner joins with the link and becomes the recorded owner.
  const cleo = request.agent(app);
  const t = await csrfToken(cleo, `/invite/${inviteLink}`);
  await cleo.post(`/invite/${inviteLink}`).type('form').send({ _csrf: t, name: 'Cleo', password: PASSWORD }).expect(302);
  const { rows: [u] } = await pool.query("SELECT id FROM users WHERE email = 'cleo@shop-c.test'");
  assert.equal((await pool.query('SELECT owner_id FROM businesses WHERE id = $1', [bizId])).rows[0].owner_id, u.id);
  row = await registrationRow(admin, bizId);
  assert.match(row, /cleo@shop-c\.test/);
  assert.doesNotMatch(row, /owner invited|platform@skyfly\.test/);
  await cleo.get(`/businesses/${bizId}`).expect(200);
});

test('W9: a second owner joining later does not replace the recorded owner', async () => {
  const cleo = request.agent(app);
  let t = await csrfToken(cleo, '/login');
  await cleo.post('/login').type('form').send({ _csrf: t, email: 'cleo@shop-c.test', password: PASSWORD }).expect(302);
  t = await csrfToken(cleo, `/businesses/${bizId}/team`);
  const r = await cleo.post(`/businesses/${bizId}/team/invite`).type('form').send({ _csrf: t, email: 'dan@shop-c.test', role: 'owner' }).expect(200);
  const link = r.text.match(/\/invite\/([A-Za-z0-9_-]{20,})/)[1];
  const dan = request.agent(app);
  t = await csrfToken(dan, `/invite/${link}`);
  await dan.post(`/invite/${link}`).type('form').send({ _csrf: t, name: 'Dan', password: PASSWORD }).expect(302);
  const { rows: [b] } = await pool.query('SELECT u.email FROM businesses b JOIN users u ON u.id = b.owner_id WHERE b.id = $1', [bizId]);
  assert.equal(b.email, 'cleo@shop-c.test');
  // A self-service business keeps its own owner.
  const { rows: [a] } = await pool.query("SELECT u.email FROM businesses b JOIN users u ON u.id = b.owner_id WHERE b.name = 'Shop A'");
  assert.equal(a.email, 'ann@shop-a.test');
});

test('W7: each Super Admin list page is recorded once per sign-in, with who, which page and the sign-in reference', async () => {
  await pool.query("DELETE FROM audit_log WHERE action = 'admin.list_viewed'");
  const fresh = request.agent(app);
  let t = await csrfToken(fresh, '/login');
  await fresh.post('/login').type('form').send({ _csrf: t, email: 'platform@skyfly.test', password: PASSWORD }).expect(302);
  await adminSignIn(fresh, { email: 'platform@skyfly.test' });
  for (const p of ['/admin', '/admin/accounts', '/admin/subscriptions', '/admin', '/admin/accounts']) await fresh.get(p).expect(200);
  const rows = await listViews();
  assert.deepEqual(rows.map((r) => r.details.page).sort(), ['/admin', '/admin/accounts', '/admin/subscriptions']);
  const ref = (await pool.query("SELECT details->>'session_ref' AS ref FROM audit_log WHERE action = 'admin.signed_in' ORDER BY id DESC LIMIT 1")).rows[0].ref;
  for (const r of rows) {
    assert.equal(r.user_id, adminId);
    assert.equal(r.business_id, null);
    assert.equal(r.details.session_ref, ref);
    assert.ok(!JSON.stringify(r.details).includes('sid'), 'no session ID is recorded');
  }
});

test('W7: owners and a platform admin without the Super Admin sign-in record nothing and get 404', async () => {
  await pool.query("DELETE FROM audit_log WHERE action = 'admin.list_viewed'");
  for (const p of ['/admin', '/admin/accounts', '/admin/subscriptions']) await owner.get(p).expect(404);
  const plain = request.agent(app);
  const t = await csrfToken(plain, '/login');
  await plain.post('/login').type('form').send({ _csrf: t, email: 'platform@skyfly.test', password: PASSWORD }).expect(302);
  const r = await plain.get('/admin');
  assert.notEqual(r.status, 200, 'the Super Admin area needs the Super Admin sign-in');
  assert.equal((await listViews()).length, 0);
});
