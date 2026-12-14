// Sign-in health report: says why an account can or cannot sign in, never prints emails, hashes or names.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import request from 'supertest';
import { setup, resetDatabase, csrfToken } from './helpers.js';
import { hashPassword } from '../src/lib/passwords.js';
import { accountHealth, passwordState } from '../src/services/accountHealth.js';

const { pool, app } = setup({ authThrottle: true, authIpLimit: 1000 });
const ids = {};
before(async () => {
  await resetDatabase(pool);
  const { rows: [b] } = await pool.query("INSERT INTO businesses (owner_id, name, slug) VALUES (NULL, 'Shop', 'shop-health') RETURNING id").catch(async () => ({ rows: [] }));
  const add = async (key, email, hash, admin = false, disabled = false) => {
    const { rows: [u] } = await pool.query('INSERT INTO users (email, password_hash, name, is_platform_admin, disabled_at) VALUES ($1, $2, $3, $4, $5) RETURNING id',
      [email, hash, 'Secret Person Name', admin, disabled ? new Date() : null]);
    ids[key] = u.id;
    return u.id;
  };
  const good = await hashPassword('correct-horse-battery');
  await add('ok', 'owner.ok@example.test', good);
  await add('admin', 'boss@example.test', good, true);
  await add('caps', 'Mixed.Case@example.test', good);
  await add('off', 'gone@example.test', good, false, true);
  await add('nohash', 'nohash@example.test', 'disabled');
  await add('locked', 'locked@example.test', good);
  let biz = b?.id;
  if (!biz) biz = (await pool.query("INSERT INTO businesses (owner_id, name, slug) VALUES ($1, 'Shop', 'shop-health') RETURNING id", [ids.ok])).rows[0].id;
  for (const k of ['ok', 'caps', 'off', 'nohash', 'locked']) await pool.query("INSERT INTO business_members (business_id, user_id, role) VALUES ($1, $2, 'owner')", [biz, ids[k]]);
  // Real sign-ins through the app: one success, five wrong passwords (lock), one mistyped email.
  const signIn = async (email, password) => { const a = request.agent(app); const _csrf = await csrfToken(a, '/login'); return a.post('/login').type('form').send({ _csrf, email, password }); };
  assert.equal((await signIn('owner.ok@example.test', 'correct-horse-battery')).status, 302);
  for (let i = 0; i < 5; i += 1) await signIn('locked@example.test', 'wrong-password-123');
  assert.equal((await signIn('locked@example.test', 'correct-horse-battery')).status, 429);
  await signIn('owner.okk@example.test', 'correct-horse-battery');
  assert.equal((await signIn('Mixed.Case@example.test', 'correct-horse-battery')).status, 401, 'a capitalised stored email never matches (shows the defect the report flags)');
});
after(() => pool.end());

test('password states as the sign-in code sees them', () => {
  assert.match(passwordState(null), /MISSING/);
  assert.match(passwordState('disabled'), /DISABLED/);
  assert.match(passwordState('scrypt:abc:def'), /UNREADABLE/);
  assert.match(passwordState('bcrypt$2b$x'), /UNKNOWN/);
  assert.match(passwordState(`scrypt:${'a'.repeat(32)}:${'b'.repeat(128)}`), /^valid/);
});

test('each account gets a verdict with the reason; nothing secret is printed', async () => {
  const lines = await accountHealth(pool);
  const text = lines.join('\n');
  const line = (k) => lines.find((l) => l.includes(`ACCOUNT #${ids[k]} `));
  assert.match(line('ok'), /CAN SIGN IN: yes/);
  assert.match(line('ok'), /business sign-in ok 1/);
  assert.match(line('admin'), /SUPER ADMIN/);
  assert.match(line('caps'), /CAN SIGN IN: NO — .*capitals/);
  assert.match(line('off'), /CAN SIGN IN: NO — account DISABLED/);
  assert.match(line('nohash'), /CAN SIGN IN: NO — password DISABLED/);
  assert.match(line('locked'), /CAN SIGN IN: NO — business sign-in LOCKED \(5 wrong passwords in 15 min; until \d{4}-/);
  assert.match(line('locked'), /locked out 1/);
  assert.match(line('ok'), /owner of #\d+ shop-health/);
  assert.match(text, new RegExp(`near-miss of an existing account's email[^\\n]*1 for account #${ids.ok}`));
  assert.match(text, /HOUR \d\d-\d\d \d\dh UTC/);
  for (const secret of ['owner.ok@', 'boss@', 'Mixed.Case@', 'owner.okk', 'scrypt:', 'Secret Person Name', 'correct-horse']) assert.ok(!text.includes(secret), `printed ${secret}`);
});
