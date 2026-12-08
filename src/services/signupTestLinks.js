// One-time test registration links (see migration 088). The link only lets one person reach the normal public
// registration while it is by invitation only; every protection still applies (bot check, email confirmation,
// rate limits) and the link never works while those are not set up.
import { createHash, randomBytes } from 'node:crypto';

export const TEST_LINK_HOURS = 24;
const sha256 = (v) => createHash('sha256').update(String(v)).digest('hex');
const valid = (t) => /^[A-Za-z0-9_-]{43}$/.test(String(t ?? ''));

export async function createTestLink(pool, adminId) {
  const token = randomBytes(32).toString('base64url');
  await pool.query("INSERT INTO signup_test_links (token_hash, created_by, expires_at) VALUES ($1, $2, now() + make_interval(hours => $3))",
    [sha256(token), adminId, TEST_LINK_HOURS]);
  return token;
}

// The hash of a usable (unused, unexpired) link, or null.
export async function usableTestLink(pool, token) {
  if (!valid(token)) return null;
  const { rows: [r] } = await pool.query('SELECT token_hash FROM signup_test_links WHERE token_hash = $1 AND used_at IS NULL AND expires_at > now()', [sha256(token)]);
  return r?.token_hash ?? null;
}
export async function stillUsable(pool, hash) {
  if (!hash) return false;
  const { rows: [r] } = await pool.query('SELECT 1 FROM signup_test_links WHERE token_hash = $1 AND used_at IS NULL AND expires_at > now()', [hash]);
  return Boolean(r);
}
// Claims the link for one registration (atomic: two registrations at once cannot both use it).
export async function claimTestLink(db, hash) {
  const { rowCount } = await db.query('UPDATE signup_test_links SET used_at = now() WHERE token_hash = $1 AND used_at IS NULL AND expires_at > now()', [hash]);
  return rowCount === 1;
}
export async function releaseTestLink(db, hash) {
  await db.query('UPDATE signup_test_links SET used_at = NULL, used_by = NULL WHERE token_hash = $1 AND used_by IS NULL', [hash]);
}
export async function recordTestLinkUser(db, hash, userId) {
  await db.query('UPDATE signup_test_links SET used_by = $2 WHERE token_hash = $1', [hash, userId]);
}
export async function recentTestLinks(pool) {
  const { rows } = await pool.query(
    `SELECT l.created_at, l.expires_at, l.used_at, u.email AS used_by_email, c.email AS created_by_email
       FROM signup_test_links l LEFT JOIN users u ON u.id = l.used_by LEFT JOIN users c ON c.id = l.created_by
      ORDER BY l.id DESC LIMIT 10`);
  return rows;
}
