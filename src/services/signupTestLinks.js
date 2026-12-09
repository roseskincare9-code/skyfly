// One-time test registration links (see migration 088). The link only lets one person reach the normal public
// registration while it is by invitation only; every protection still applies (bot check, email confirmation,
// rate limits), the account is a normal business owner (never a Super Admin), and the link never works while
// email confirmation or the bot check are not set up. Creation, use, refusal, expiry and revocation are audited.
import { createHash, randomBytes } from 'node:crypto';
import { audit } from '../lib/audit.js';

export const TEST_LINK_HOURS = 24;
const sha256 = (v) => createHash('sha256').update(String(v)).digest('hex');
const valid = (t) => /^[A-Za-z0-9_-]{43}$/.test(String(t ?? ''));
const USABLE = 'used_at IS NULL AND revoked_at IS NULL AND expires_at > now()';

export async function createTestLink(pool, req) {
  const token = randomBytes(32).toString('base64url');
  const { rows: [l] } = await pool.query("INSERT INTO signup_test_links (token_hash, created_by, expires_at) VALUES ($1, $2, now() + make_interval(hours => $3)) RETURNING id",
    [sha256(token), req.session.userId, TEST_LINK_HOURS]);
  await audit(pool, req, { action: 'signup_test_link.created', entityType: 'signup_test_link', entityId: l.id, details: { hours: TEST_LINK_HOURS } });
  return token;
}

// The hash of a usable link, or null (with the reason audited: unknown, used, revoked or expired).
export async function usableTestLink(pool, token, req) {
  if (!valid(token)) { await audit(pool, req, { action: 'signup_test_link.refused', details: { reason: 'unknown' } }); return null; }
  const { rows: [r] } = await pool.query(`SELECT id, token_hash, (${USABLE}) AS usable, used_at IS NOT NULL AS used, revoked_at IS NOT NULL AS revoked FROM signup_test_links WHERE token_hash = $1`, [sha256(token)]);
  if (r?.usable) return r.token_hash;
  const reason = !r ? 'unknown' : r.used ? 'used' : r.revoked ? 'revoked' : 'expired';
  await audit(pool, req, { action: 'signup_test_link.refused', entityType: 'signup_test_link', entityId: r?.id ?? null, details: { reason } });
  return null;
}
export async function stillUsable(pool, hash) {
  if (!hash) return false;
  const { rows: [r] } = await pool.query(`SELECT 1 FROM signup_test_links WHERE token_hash = $1 AND ${USABLE}`, [hash]);
  return Boolean(r);
}
// Claims the link for one registration (atomic: two registrations at once cannot both use it).
export async function claimTestLink(db, hash) {
  const { rowCount } = await db.query(`UPDATE signup_test_links SET used_at = now() WHERE token_hash = $1 AND ${USABLE}`, [hash]);
  return rowCount === 1;
}
export async function releaseTestLink(db, hash) {
  await db.query('UPDATE signup_test_links SET used_at = NULL WHERE token_hash = $1 AND used_by IS NULL', [hash]);
}
export async function recordTestLinkUser(db, hash, userId, req) {
  const { rows: [l] } = await db.query('UPDATE signup_test_links SET used_by = $2 WHERE token_hash = $1 RETURNING id', [hash, userId]);
  await audit(db, req, { action: 'signup_test_link.used', entityType: 'signup_test_link', entityId: l?.id ?? null });
}
// A Super Admin revokes a link that has not been used (and has not expired). Returns true when revoked.
export async function revokeTestLink(pool, id, req) {
  const { rows: [l] } = await pool.query(`UPDATE signup_test_links SET revoked_at = now(), revoked_by = $2 WHERE id = $1 AND ${USABLE} RETURNING id`, [id, req.session.userId]);
  if (l) await audit(pool, req, { action: 'signup_test_link.revoked', entityType: 'signup_test_link', entityId: l.id });
  return Boolean(l);
}
// Writes each unused link's expiry to the audit log once (run by the minute job).
export async function logExpiredTestLinks(pool) {
  const { rows } = await pool.query(
    `UPDATE signup_test_links SET expiry_logged_at = now()
      WHERE expiry_logged_at IS NULL AND used_at IS NULL AND revoked_at IS NULL AND expires_at <= now() RETURNING id`);
  for (const l of rows) await audit(pool, null, { action: 'signup_test_link.expired', entityType: 'signup_test_link', entityId: l.id });
  return rows.length;
}
export async function recentTestLinks(pool) {
  const { rows } = await pool.query(
    `SELECT l.id, l.created_at, l.expires_at, l.used_at, l.revoked_at, u.email AS used_by_email, c.email AS created_by_email, (${USABLE.replace(/(used_at|revoked_at|expires_at)/g, 'l.$1')}) AS usable
       FROM signup_test_links l LEFT JOIN users u ON u.id = l.used_by LEFT JOIN users c ON c.id = l.created_by
      ORDER BY l.id DESC LIMIT 10`);
  return rows;
}
