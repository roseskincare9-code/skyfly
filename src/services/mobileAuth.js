// Sign-in for the Skyfly mobile app. Each phone gets:
//   - an access token (15 minutes) sent as "Authorization: Bearer …" on every API call;
//   - a refresh token (60 days) that is exchanged for a NEW pair each time it is used (rotation).
// Only SHA-256 hashes are stored. Presenting a refresh token that was already rotated means a copy exists
// somewhere else: the whole device session is revoked at once. A password change or reset, disabling the
// account, or "sign out this device" revokes devices too. Super Admin powers never apply through the app.
import { createHash, randomBytes } from 'node:crypto';

export const ACCESS_MINUTES = 15;
export const REFRESH_DAYS = 60;
const sha256 = (v) => createHash('sha256').update(String(v)).digest('hex');
const token = (prefix) => `${prefix}_${randomBytes(32).toString('base64url')}`;
const PLATFORMS = ['ios', 'android'];

export class MobileAuthError extends Error {
  constructor(message, status = 401, code = 'unauthorized') { super(message); this.status = status; this.code = code; }
}

function pair() {
  return { access: token('sfa'), refresh: token('sfr') };
}
const out = (t, sessionId) => ({ access_token: t.access, refresh_token: t.refresh, token_type: 'Bearer', expires_in: ACCESS_MINUTES * 60, session_id: Number(sessionId) });

export async function createMobileSession(pool, { userId, deviceName, platform }) {
  const t = pair();
  const { rows: [s] } = await pool.query(
    `INSERT INTO mobile_sessions (user_id, device_name, platform, access_hash, access_expires_at, refresh_hash, refresh_expires_at)
     VALUES ($1, $2, $3, $4, now() + make_interval(mins => $5), $6, now() + make_interval(days => $7)) RETURNING id`,
    [userId, String(deviceName ?? '').trim().slice(0, 80) || 'Phone', PLATFORMS.includes(platform) ? platform : 'unknown',
      sha256(t.access), ACCESS_MINUTES, sha256(t.refresh), REFRESH_DAYS]);
  return out(t, s.id);
}

// Exchanges a refresh token for a new pair. A reused (already rotated) token revokes the device session.
export async function refreshMobileSession(pool, refreshToken) {
  const h = sha256(refreshToken ?? '');
  const t = pair();
  const { rows: [s] } = await pool.query(
    `UPDATE mobile_sessions m SET access_hash = $2, access_expires_at = now() + make_interval(mins => $3),
            previous_refresh_hash = m.refresh_hash, refresh_hash = $4, refresh_expires_at = now() + make_interval(days => $5), last_used_at = now()
       FROM users u
      WHERE m.refresh_hash = $1 AND m.revoked_at IS NULL AND m.refresh_expires_at > now() AND u.id = m.user_id AND u.disabled_at IS NULL
      RETURNING m.id`,
    [h, sha256(t.access), ACCESS_MINUTES, sha256(t.refresh), REFRESH_DAYS]);
  if (s) return out(t, s.id);
  const { rowCount } = await pool.query(
    "UPDATE mobile_sessions SET revoked_at = now(), revoked_reason = 'refresh token reused' WHERE previous_refresh_hash = $1 AND revoked_at IS NULL", [h]);
  if (rowCount) throw new MobileAuthError('This sign-in was ended for safety (the same sign-in was used from two places). Sign in again.', 401, 'session_revoked');
  throw new MobileAuthError('Your sign-in has expired. Sign in again.', 401, 'refresh_invalid');
}

// The user behind an access token, or null.
export async function mobileUser(pool, accessToken) {
  if (!/^sfa_[A-Za-z0-9_-]{20,}$/.test(String(accessToken ?? ''))) return null;
  const { rows: [r] } = await pool.query(
    `UPDATE mobile_sessions m SET last_used_at = now()
       FROM users u
      WHERE m.access_hash = $1 AND m.revoked_at IS NULL AND m.access_expires_at > now() AND u.id = m.user_id AND u.disabled_at IS NULL
      RETURNING m.id AS session_id, u.id, u.name, u.email, u.email_verified_at, u.must_verify`,
    [sha256(accessToken)]);
  return r ?? null;
}

export async function revokeMobileSessions(db, userId, { except = null, reason = 'signed out' } = {}) {
  const { rowCount } = await db.query(
    'UPDATE mobile_sessions SET revoked_at = now(), revoked_reason = $3 WHERE user_id = $1 AND revoked_at IS NULL AND ($2::bigint IS NULL OR id <> $2)',
    [userId, except, reason]);
  return rowCount;
}

export async function listMobileSessions(pool, userId) {
  const { rows } = await pool.query(
    `SELECT id, device_name, platform, created_at, last_used_at, push_token IS NOT NULL AS push
       FROM mobile_sessions WHERE user_id = $1 AND revoked_at IS NULL AND refresh_expires_at > now() ORDER BY last_used_at DESC`, [userId]);
  return rows;
}

// Expo push tokens only (ExponentPushToken[…] / ExpoPushToken[…]); null clears it.
export const validPushToken = (t) => t === null || /^Expo(nent)?PushToken\[[A-Za-z0-9_-]{10,120}\]$/.test(String(t));
