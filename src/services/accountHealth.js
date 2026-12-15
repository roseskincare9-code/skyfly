// Read-only sign-in health report for the people who run businesses on Skyfly (Super Admins and every
// account that belongs to a business), so a sign-in problem can be diagnosed without database access.
// For each account it says whether sign-in CAN work and, if not, why: disabled, email stored in a form the
// sign-in never matches, no usable password, a temporary lock after wrong passwords (with when it ends),
// email confirmation pending, workspaces and roles, recent sign-in outcomes and open sessions.
// Never printed: passwords, password hashes, full emails (masked like the tenancy map), names, IP addresses,
// what anyone typed. Nothing is changed.
import { E2E_EMAIL_LIKE } from './setup.js';
import { LIMITS, recent } from '../lib/authThrottle.js';
import { maskEmail } from './tenancyReport.js';

const P = 'Account health (read-only):';
const HASH = /^scrypt:[0-9a-f]{32}:[0-9a-f]{128}$/;
const at = (d) => (d ? new Date(d).toISOString().slice(0, 16).replace('T', ' ') : '—');

// What the sign-in code (routes/auth.js, routes/admin.js) does with a stored password value.
export function passwordState(hash) {
  if (hash == null || hash === '') return 'MISSING (sign-in impossible)';
  if (hash === 'disabled') return 'DISABLED (sign-in impossible)';
  if (HASH.test(hash)) return 'valid (scrypt, matches the sign-in code)';
  if (String(hash).startsWith('scrypt:')) return 'UNREADABLE scrypt value (sign-in impossible)';
  return 'UNKNOWN format (sign-in impossible)';
}

// Edit distance, to tell whether failed sign-ins were for a mistyped version of an existing account's email.
function distance(a, b) {
  if (Math.abs(a.length - b.length) > 2) return 3;
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j += 1) d[0][j] = j;
  for (let i = 1; i <= a.length; i += 1) for (let j = 1; j <= b.length; j += 1) {
    d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
  }
  return d[a.length][b.length];
}

export async function accountHealth(pool, { hours = 72 } = {}) {
  const lines = [];
  const { rows: accounts } = await pool.query(
    `SELECT u.id, u.email, u.password_hash, u.is_platform_admin AS admin, u.disabled_at, u.must_verify, u.email_verified_at,
            u.email = lower(btrim(u.email)) AS email_normal,
            (SELECT count(*)::int FROM users d WHERE lower(btrim(d.email)) = lower(btrim(u.email))) AS same_email,
            coalesce((SELECT json_agg(json_build_object('id', b.id, 'slug', b.slug, 'role', m.role, 'status', b.subscription_status) ORDER BY b.id)
                        FROM business_members m JOIN businesses b ON b.id = m.business_id WHERE m.user_id = u.id), '[]') AS workspaces
       FROM users u
      WHERE u.email NOT LIKE $1 AND (u.is_platform_admin OR EXISTS (SELECT 1 FROM business_members m WHERE m.user_id = u.id))
      ORDER BY u.id`, [E2E_EMAIL_LIKE]);
  const { rows: events } = await pool.query(
    `SELECT action, user_id, lower(btrim(details->>'email')) AS email, created_at FROM audit_log
      WHERE created_at > now() - make_interval(hours => $1)
        AND action IN ('login.succeeded', 'login.failed', 'login.throttled', 'login.blocked', 'login.refused_disabled',
                       'admin.signed_in', 'admin.sign_in_failed', 'admin.sign_in_throttled')`, [hours]);
  const { rows: sessions } = await pool.query(
    `SELECT sess->>'userId' AS uid, sess->>'adminUserId' AS admin_uid, expire FROM user_sessions WHERE expire > now()`);
  lines.push(`${P} BEGIN ${accounts.length} accounts that run a business or the platform; sign-in events in the last ${hours} h: ${events.length}`);
  const keyOf = (a) => String(a.email).trim().toLowerCase();
  for (const a of accounts) {
    const key = keyOf(a);
    const mine = events.filter((e) => e.user_id === a.id || e.email === key || e.email === a.email);
    const count = (action) => mine.filter((e) => e.action === action);
    const last = (action) => at(count(action).map((e) => e.created_at).sort((x, y) => y - x)[0]);
    const lockBiz = await recent(pool, 'login_failed', key);
    const lockAdm = await recent(pool, 'admin_login_failed', key);
    const { rows: [ends] } = await pool.query(
      `SELECT max(created_at) + make_interval(mins => $1) AS until FROM auth_attempts WHERE kind = 'login_failed' AND created_at > now() - make_interval(mins => $1)
          AND key_hash = encode(sha256(convert_to('login_failed:' || $2, 'UTF8')), 'hex')`, [LIMITS.login_failed.minutes, key]);
    const own = sessions.filter((s) => s.uid === String(a.id));
    const conflict = sessions.filter((s) => s.admin_uid === String(a.id) && s.uid !== String(a.id)).length;
    const blockers = [];
    if (a.disabled_at) blockers.push('account DISABLED');
    if (!a.email_normal) blockers.push('email stored with capitals/spaces: the sign-in (which lower-cases what is typed) can NEVER find it');
    if (a.same_email > 1) blockers.push(`${a.same_email} accounts share this email in different letter case`);
    if (!HASH.test(a.password_hash ?? '')) blockers.push(`password ${passwordState(a.password_hash)}`);
    if (lockBiz >= LIMITS.login_failed.limit) blockers.push(`business sign-in LOCKED (${lockBiz} wrong passwords in ${LIMITS.login_failed.minutes} min; until ${at(ends?.until)} UTC)`);
    if (lockAdm >= LIMITS.admin_login_failed.limit) blockers.push(`Super Admin sign-in LOCKED (${lockAdm} wrong passwords in ${LIMITS.admin_login_failed.minutes} min)`);
    const ws = a.workspaces.map((w) => `${w.role} of #${w.id} ${w.slug} (${w.status})`).join(', ') || 'none';
    lines.push(`${P} ACCOUNT #${a.id} ${maskEmail(a.email)} | ${a.admin ? 'SUPER ADMIN' : 'business user'} | workspaces: ${ws}`
      + ` | status ${a.disabled_at ? `DISABLED since ${at(a.disabled_at)}` : 'active'} | email ${a.email_normal ? 'stored lower-case (ok)' : 'NOT lower-case'}`
      + ` | password ${passwordState(a.password_hash)} | email confirmation ${a.email_verified_at ? 'done' : a.must_verify ? 'PENDING (needed only when the email sender is on)' : 'not required'}`
      + ` | wrong passwords now: business ${lockBiz}/${LIMITS.login_failed.limit}, Super Admin ${lockAdm}/${LIMITS.admin_login_failed.limit}`
      + ` | last ${hours} h: business sign-in ok ${count('login.succeeded').length} (last ${last('login.succeeded')}), wrong password ${count('login.failed').length} (last ${last('login.failed')}), locked out ${count('login.throttled').length} (last ${last('login.throttled')}), refused as disabled ${count('login.refused_disabled').length}`
      + `; Super Admin sign-in ok ${count('admin.signed_in').length} (last ${last('admin.signed_in')}), failed ${count('admin.sign_in_failed').length} (last ${last('admin.sign_in_failed')}), locked out ${count('admin.sign_in_throttled').length}`
      + ` | open sessions ${own.length}${own.length ? ` (newest expires ${at(own.map((s) => new Date(s.expire)).sort((x, y) => y - x)[0])})` : ''}${conflict ? `, ${conflict} Super Admin session(s) held by another account` : ''}`
      + ` | CAN SIGN IN: ${blockers.length ? `NO — ${blockers.join('; ')}` : 'yes, with the right password'}`);
  }
  // Failed sign-ins for emails with no account: typed differently from an existing account's email?
  const known = new Set(accounts.map(keyOf));
  const { rows: allUsers } = await pool.query('SELECT lower(btrim(email)) AS e FROM users');
  const exists = new Set(allUsers.map((u) => u.e));
  const unknown = events.filter((e) => ['login.failed', 'admin.sign_in_failed', 'login.throttled', 'admin.sign_in_throttled'].includes(e.action) && e.email && !exists.has(e.email));
  const near = {};
  for (const e of unknown) {
    const match = accounts.find((a) => distance(e.email, keyOf(a)) <= 2 || e.email.replace(/\./g, '') === keyOf(a).replace(/\./g, ''));
    if (match) near[match.id] = (near[match.id] ?? 0) + 1;
  }
  lines.push(`${P} failed sign-ins in the last ${hours} h for emails with NO account: ${unknown.length}; of these, a near-miss of an existing account's email (typo, missing/extra letter or dot): ${Object.entries(near).map(([id, n]) => `${n} for account #${id}`).join(', ') || 'none'}`);
  // Hour by hour (UTC), all sign-in outcomes for these accounts, to match against when the owner tried.
  const byHour = {};
  for (const e of events) {
    if (!(accounts.some((a) => a.id === e.user_id) || known.has(e.email) || (e.email && unknown.includes(e)))) continue;
    const h = new Date(e.created_at).toISOString().slice(5, 13).replace('T', ' ') + 'h';
    byHour[h] ??= {}; byHour[h][e.action] = (byHour[h][e.action] ?? 0) + 1;
  }
  for (const [h, c] of Object.entries(byHour).sort()) lines.push(`${P} HOUR ${h} UTC ${Object.entries(c).map(([k, v]) => `${k} ${v}`).join(', ')}`);
  lines.push(`${P} END`);
  return lines;
}

export async function logAccountHealth(pool, log = console) {
  for (const l of await accountHealth(pool)) log.log(l);
}
