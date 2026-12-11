// Password reset: a one-time link, by email (when Skyfly has an email sender) or made by the platform
// owner for a client and passed on personally. Only the link's hash is stored. Using a link sets the
// new password, ends every signed-in session of the account and closes its other open links.
import { createHash, randomBytes } from 'node:crypto';
import { hashPassword } from '../lib/passwords.js';
import { sendEmail } from './emailProviders.js';
import { isE2eEmail } from './setup.js';
import { skyflyEmail } from '../lib/emailLayout.js';
import { revokeMobileSessions } from './mobileAuth.js';

const EMAIL_LINK_MINUTES = 60;
export const ADMIN_LINK_HOURS = 24;
const esc = (v) => String(v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const sha256 = (v) => createHash('sha256').update(v).digest('hex');

export async function createResetLink(pool, userId, { createdBy = null, minutes = EMAIL_LINK_MINUTES } = {}) {
  const token = randomBytes(32).toString('base64url');
  await pool.query(
    'INSERT INTO password_resets (user_id, token_hash, created_by, expires_at) VALUES ($1, $2, $3, now() + make_interval(mins => $4))',
    [userId, sha256(token), createdBy, minutes]);
  return token;
}

// The account a link belongs to, while the link is unused and not expired.
export async function findReset(pool, token) {
  if (!/^[A-Za-z0-9_-]{40,60}$/.test(String(token))) return null;
  const { rows: [r] } = await pool.query(
    `SELECT pr.id, pr.user_id, u.email FROM password_resets pr JOIN users u ON u.id = pr.user_id
      WHERE pr.token_hash = $1 AND pr.used_at IS NULL AND pr.expires_at > now()`, [sha256(token)]);
  return r ?? null;
}

export async function completeReset(pool, token, password) {
  const passwordHash = await hashPassword(password);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows: [r] } = await client.query(
      `UPDATE password_resets SET used_at = now()
        WHERE token_hash = $1 AND used_at IS NULL AND expires_at > now() RETURNING user_id`, [sha256(token)]);
    if (!r) { await client.query('ROLLBACK'); return null; }
    await client.query('UPDATE users SET password_hash = $2 WHERE id = $1', [r.user_id, passwordHash]);
    await client.query('UPDATE password_resets SET used_at = now() WHERE user_id = $1 AND used_at IS NULL', [r.user_id]);
    await client.query("DELETE FROM user_sessions WHERE sess->>'userId' = $1", [String(r.user_id)]);
    await revokeMobileSessions(client, r.user_id, { reason: 'password reset' });
    await client.query('COMMIT');
    return r.user_id;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

// "Forgot password": emails a link when the address has an account and Skyfly's sender is set up.
// The page says the same thing either way, so it never reveals which addresses have accounts.
export async function requestResetEmail(pool, config, email, base) {
  const sender = config.notifyEmail;
  if (!sender || isE2eEmail(email)) return { sent: false, reason: sender ? 'no account' : 'no sender' };
  const { rows: [u] } = await pool.query('SELECT id, name, email FROM users WHERE email = $1 AND disabled_at IS NULL', [email]);
  if (!u) return { sent: false, reason: 'no account' };
  const token = await createResetLink(pool, u.id);
  const link = `${base}/reset-password/${token}`;
  await sendEmail({ provider: sender.provider, apiKey: sender.apiKey, baseOverride: config.emailApiBase || null }, {
    to: u.email, fromEmail: sender.fromEmail, fromName: sender.fromName || 'Skyfly', replyTo: null, headers: {}, idempotencyKey: `password-reset:${sha256(token).slice(0, 32)}`,
    subject: 'Reset your Skyfly password',
    ...skyflyEmail({
      greeting: `Hi ${u.name},`,
      paragraphs: [`Someone asked to reset the password of your Skyfly account. Use the button to choose a new password. It works once, for ${EMAIL_LINK_MINUTES} minutes.`],
      button: { label: 'Choose a new password', url: link },
      after: ["If you didn't ask for this, ignore this email; your password stays the same."],
    }),
  });
  return { sent: true };
}

// Reset emails are sent after the "forgot password" page has answered, so the response time is the same
// whether or not the address has an account (the account lookup, the new link and the email provider's
// answer all happen later). Jobs still running are tracked so tests and a clean shutdown can wait for them.
const pendingResetJobs = new Set();
export function resetEmailInBackground(afterResponse, job) {
  const run = Promise.resolve(afterResponse)
    .then(job)
    .catch((err) => { console.error('Password reset email failed:', err.message); })
    .finally(() => pendingResetJobs.delete(run));
  pendingResetJobs.add(run);
  return run;
}
export const settleResetEmails = () => Promise.allSettled([...pendingResetJobs]);

// "Your password was changed": sent after a reset or a change from the Account page (when Skyfly has an
// email sender), so the owner of the mailbox notices a change they did not make. Never includes the password.
export async function sendPasswordChanged(pool, config, userId, base) {
  const sender = config.notifyEmail;
  if (!sender) return { sent: false, reason: 'no sender' };
  const { rows: [u] } = await pool.query('SELECT id, name, email FROM users WHERE id = $1', [userId]);
  if (!u || isE2eEmail(u.email)) return { sent: false, reason: 'no account' };
  const help = `${base}/forgot-password`;
  await sendEmail({ provider: sender.provider, apiKey: sender.apiKey, baseOverride: config.emailApiBase || null }, {
    to: u.email, fromEmail: sender.fromEmail, fromName: sender.fromName || 'Skyfly', replyTo: null, headers: {},
    idempotencyKey: `password-changed:${u.id}:${Date.now()}`,
    subject: 'Your Skyfly password was changed',
    ...skyflyEmail({
      greeting: `Hi ${u.name},`,
      paragraphs: [`The password of your Skyfly account (${u.email}) was just changed, and your other signed-in devices were signed out.`, 'If this was you, there is nothing else to do.'],
      button: { label: 'This was not me: reset my password', url: help },
      after: ['Then contact Skyfly support. Skyfly will never ask for your password by email.'],
      footer: 'This is a security notice about your Skyfly account. It is sent for every password change.',
    }),
  });
  return { sent: true };
}
