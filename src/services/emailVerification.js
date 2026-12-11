// Email verification for self-registered accounts: a one-time link (only its hash is stored, valid 48
// hours) sent with Skyfly's email sender. Required only for accounts created by public registration while
// that sender was set up (users.must_verify); accounts made by invitation, by a Super Admin or earlier are
// never locked out when the sender is switched on.
import { createHash, randomBytes } from 'node:crypto';
import { sendEmail } from './emailProviders.js';
import { skyflyEmail } from '../lib/emailLayout.js';

const HOURS = 48;
const sha256 = (v) => createHash('sha256').update(v).digest('hex');

export const senderReady = (config) => Boolean(config.notifyEmail?.apiKey && config.notifyEmail?.fromEmail);
export const needsVerification = (config, user) => senderReady(config) && Boolean(user) && user.must_verify === true && !user.email_verified_at;

export async function markVerified(db, userId) {
  await db.query('UPDATE users SET email_verified_at = coalesce(email_verified_at, now()) WHERE id = $1', [userId]);
}

// Sends a fresh link (earlier unused links stop working).
export async function sendVerification(pool, config, user, base) {
  const sender = config.notifyEmail;
  const token = randomBytes(32).toString('base64url');
  await pool.query('UPDATE email_verifications SET used_at = now() WHERE user_id = $1 AND used_at IS NULL', [user.id]);
  await pool.query("INSERT INTO email_verifications (user_id, token_hash, expires_at) VALUES ($1, $2, now() + make_interval(hours => $3))", [user.id, sha256(token), HOURS]);
  const link = `${base}/verify-email/${token}`;
  await sendEmail({ provider: sender.provider, apiKey: sender.apiKey, baseOverride: config.emailApiBase || null }, {
    to: user.email, fromEmail: sender.fromEmail, fromName: sender.fromName || 'Skyfly', replyTo: null, headers: {},
    idempotencyKey: `verify-email:${sha256(token).slice(0, 32)}`,
    subject: 'Confirm your email for Skyfly',
    ...skyflyEmail({
      greeting: `Hi ${user.name},`,
      paragraphs: [`Welcome to Skyfly. Confirm your email address to open your dashboard: use the button below, then press Confirm my email on the page that opens. The link works once, for ${HOURS} hours.`],
      button: { label: 'Confirm my email', url: link },
      after: ["If you didn't create a Skyfly account, ignore this email: nothing will happen."],
    }),
  });
}

// Looks a link up without using it (for the page that asks the person to confirm). Returns the account's
// email address while the link is unused and not expired, or null.
export async function findVerification(pool, token) {
  if (!/^[A-Za-z0-9_-]{40,60}$/.test(String(token ?? ''))) return null;
  const { rows: [r] } = await pool.query(
    `SELECT v.user_id, u.email FROM email_verifications v JOIN users u ON u.id = v.user_id
      WHERE v.token_hash = $1 AND v.used_at IS NULL AND v.expires_at > now()`, [sha256(token)]);
  return r ?? null;
}

// Uses a link: the account is verified. Returns the user ID, or null for an unknown/used/expired link.
export async function useVerification(pool, token) {
  if (!/^[A-Za-z0-9_-]{40,60}$/.test(String(token ?? ''))) return null;
  const { rows: [r] } = await pool.query(
    `UPDATE email_verifications SET used_at = now() WHERE token_hash = $1 AND used_at IS NULL AND expires_at > now() RETURNING user_id`, [sha256(token)]);
  if (!r) return null;
  await markVerified(pool, r.user_id);
  return r.user_id;
}
