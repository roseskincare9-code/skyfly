// Business branding: every business has its own identity from the start (name, initials, a readable colour);
// owners/managers change name, profile line, colours and logo; the logo's real type is checked (SVG and
// disguised files refused); members see it, staff cannot edit, other businesses never see or fetch it.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import request from 'supertest';
import { setup, resetDatabase, signUp, openClientSignup, csrfToken } from './helpers.js';
import { hashPassword } from '../src/lib/passwords.js';
import { brandingFor, contrastWithWhite, PALETTE } from '../src/services/branding.js';

const { pool, app } = setup({});
let owner; let other; let staff; let A; let B;
const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da63f8ffff3f0005fe02fea7d6a4c40000000049454e44ae426082', 'hex');
const SVG = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"></svg>');
const one = async (q, p) => (await pool.query(q, p)).rows[0];
const post = async (agent, path, form) => { const _csrf = await csrfToken(agent, `/businesses/${A}/branding`); return agent.post(path).type('form').send({ _csrf, ...form }); };
const upload = async (agent, buf, name) => { const _csrf = await csrfToken(agent, `/businesses/${A}/branding`); return agent.post(`/businesses/${A}/branding/logo`).field('_csrf', _csrf).attach('logo', buf, name); };

before(async () => {
  await resetDatabase(pool);
  await signUp(app, { name: 'Founder', email: 'founder@skyfly.test' });
  await openClientSignup(pool);
  owner = await signUp(app, { name: 'Ada', email: 'ada@glow.test', business: 'Glow Beauty Empire' });
  other = await signUp(app, { name: 'Ben', email: 'ben@prime.test', business: 'Prime Properties' });
  A = (await one("SELECT id FROM businesses WHERE name = 'Glow Beauty Empire'")).id;
  B = (await one("SELECT id FROM businesses WHERE name = 'Prime Properties'")).id;
  const { rows: [s] } = await pool.query("INSERT INTO users (email, password_hash, name, email_verified_at) VALUES ('staff@glow.test', $1, 'Staff', now()) RETURNING id", [await hashPassword('correct-horse-battery')]);
  await pool.query("INSERT INTO business_members (business_id, user_id, role) VALUES ($1, $2, 'staff')", [A, s.id]);
  staff = request.agent(app);
  const c = await csrfToken(staff, '/login');
  await staff.post('/login').type('form').send({ _csrf: c, email: 'staff@glow.test', password: 'correct-horse-battery' }).expect(302);
});
after(() => pool.end());

test('a new business already has its own identity: name, initials and a readable colour', async () => {
  const b = await brandingFor(pool, A);
  assert.equal(b.display_name, 'Glow Beauty Empire'); assert.equal(b.initials, 'GB'); assert.equal(b.has_logo, false);
  assert.ok(PALETTE.every((c) => contrastWithWhite(c) >= 4.5));
  const page = await owner.get(`/businesses/${A}`).expect(200);
  assert.match(page.text, /data-biz-initials[^>]*>GB</); assert.match(page.text, /data-biz-name>Glow Beauty Empire/);
});

test('owner saves name, profile line and colours; unreadable or invalid colours are refused', async () => {
  let r = await post(owner, `/businesses/${A}/branding`, { display_name: 'Glow', primary_color: '#fafafa', accent_color: '#000000' });
  assert.equal(r.status, 400); assert.match(r.text, /too light/);
  r = await post(owner, `/businesses/${A}/branding`, { display_name: 'Glow', primary_color: 'red;}', accent_color: '#000000' });
  assert.equal(r.status, 400);
  r = await post(owner, `/businesses/${A}/branding`, { display_name: 'Glow Beauty Empire Lagos', tagline: 'Natural skincare <b>made</b> in Lagos', primary_color: '#0F766E', accent_color: '#b45309' });
  assert.equal(r.status, 302);
  const b = await brandingFor(pool, A);
  assert.deepEqual([b.display_name, b.tagline, b.primary_color, b.accent_color, b.initials], ['Glow Beauty Empire Lagos', 'Natural skincare <b>made</b> in Lagos', '#0f766e', '#b45309', 'GB']);
  const page = await owner.get(`/businesses/${A}`).expect(200);
  assert.match(page.text, /Glow Beauty Empire Lagos/);
  assert.match(page.text, /Natural skincare &lt;b&gt;made&lt;\/b&gt; in Lagos/, 'escaped');
});

test('logo: SVG and disguised files are refused; a real PNG is stored and shown', async () => {
  let r = await upload(owner, SVG, 'logo.svg');
  assert.equal(r.status, 400); assert.match(r.text, /PNG, JPEG or WebP/);
  r = await upload(owner, Buffer.concat([Buffer.from('<html>'), PNG]), 'logo.png');
  assert.equal(r.status, 400);
  r = await upload(owner, Buffer.alloc(301 * 1024, 1), 'big.png');
  assert.equal(r.status, 400); assert.match(r.text, /300 KB/);
  r = await upload(owner, PNG, 'logo.png');
  assert.equal(r.status, 302);
  const img = await owner.get(`/businesses/${A}/branding/logo`).expect(200);
  assert.equal(img.headers['content-type'], 'image/png'); assert.equal(img.headers['x-content-type-options'], 'nosniff');
  assert.ok(Buffer.from(img.body).equals(PNG));
  assert.match((await owner.get(`/businesses/${A}`)).text, /data-biz-logo/);
});

test('staff see the logo but cannot open or change branding; another business can neither see nor change it', async () => {
  assert.equal((await staff.get(`/businesses/${A}/branding/logo`)).status, 200);
  assert.equal((await staff.get(`/businesses/${A}/branding`)).status, 403);
  assert.equal((await other.get(`/businesses/${A}/branding/logo`)).status, 404);
  assert.equal((await other.get(`/businesses/${A}/branding`)).status, 404);
  const c = await csrfToken(other, `/businesses/${B}/branding`);
  assert.equal((await other.post(`/businesses/${A}/branding`).type('form').send({ _csrf: c, display_name: 'Hacked' })).status, 404);
  assert.equal((await brandingFor(pool, A)).display_name, 'Glow Beauty Empire Lagos');
  const mine = await other.get(`/businesses/${B}`).expect(200);
  assert.doesNotMatch(mine.text, /Glow Beauty/); assert.match(mine.text, /data-biz-name>Prime Properties/);
});

test('removing the logo returns to the initials badge; changes are audited', async () => {
  assert.equal((await post(owner, `/businesses/${A}/branding/logo/remove`, {})).status, 302);
  assert.equal((await owner.get(`/businesses/${A}/branding/logo`)).status, 404);
  assert.equal(Number((await one("SELECT count(*) AS n FROM audit_log WHERE business_id = $1 AND action LIKE 'branding.%'", [A])).n), 3);
});
