// Account security around sign-in and registration (Phase 2):
//  - the bot check on sign-in, asked for only after several wrong passwords (for that email or from that network),
//    so real people normally never see it and nobody is locked out by it;
//  - a security email when an account reaches the failed-sign-in limit, and when it is signed in from a new browser;
//  - the "Welcome to Skyfly" email, sent once after the email address is confirmed.
// Emails go only through Skyfly's own sender (config.notifyEmail) and never to the live-test accounts.
import { createHash, randomBytes } from 'node:crypto';
import { sendEmail } from './emailProviders.js';
import { skyflyEmail } from '../lib/emailLayout.js';
import { recent, record, LIMITS } from '../lib/authThrottle.js';
import { isE2eEmail } from './setup.js';

const sha256 = (v) => createHash('sha256').update(String(v)).digest('hex');
// The bot check appears on the sign-in form after this many wrong passwords in 15 minutes.
export const CHALLENGE_AFTER = { email: 3, ip: 5 };
export const DEVICE_COOKIE = 'skyfly_device';

async function send(config, to, idempotencyKey, subject, body) {
  const s = config.notifyEmail;
  if (!s || isE2eEmail(to)) return { sent: false, reason: s ? 'test account' : 'no sender' };
  await sendEmail({ provider: s.provider, apiKey: s.apiKey, baseOverride: config.emailApiBase || null }, {
    to, fromEmail: s.fromEmail, fromName: s.fromName || 'Skyfly', replyTo: null, headers: {}, idempotencyKey, subject, ...body,
  });
  return { sent: true };
}

// ---- Bot check on sign-in, only after repeated failures.
export async function loginChallengeNeeded(pool, config, { email = '', ip = '' } = {}) {
  if (!config.turnstile || !config.authThrottle) return false;
  if (ip && await recent(pool, 'login_failed_ip', ip) >= CHALLENGE_AFTER.ip) return true;
  return Boolean(email) && await recent(pool, 'login_failed', email) >= CHALLENGE_AFTER.email;
}

// A wrong password: counted for the email and for the network. When the email reaches the sign-in limit, the
// account (if there is one) is told once by email. Returns true when that limit has just been reached.
export async function recordLoginFailure(pool, config, { email, ip, base }) {
  if (!config.authThrottle) return false;
  await record(pool, 'login_failed', email);
  if (ip) await record(pool, 'login_failed_ip', ip);
  const reached = await recent(pool, 'login_failed', email) === LIMITS.login_failed.limit;
  if (reached) {
    const { rows: [u] } = await pool.query('SELECT id, name, email FROM users WHERE email = $1 AND disabled_at IS NULL', [email]);
    if (u) {
      const window = Math.floor(Date.now() / (LIMITS.login_failed.minutes * 60000));
      await send(config, u.email, `login-alert:${u.id}:${window}`, 'Several failed sign-in attempts on your Skyfly account', skyflyEmail({
        preview: 'Sign-in to your account is paused for 15 minutes.',
        greeting: `Hi ${u.name},`,
        paragraphs: [`Someone entered a wrong password for your Skyfly account (${u.email}) ${LIMITS.login_failed.limit} times in a row. Sign-in for this account is paused for ${LIMITS.login_failed.minutes} minutes.`,
          'If this was you, wait and try again, or choose a new password. If it was not you, your password is still safe: choose a new, unique password to be sure.'],
        button: { label: 'Choose a new password', url: `${base}/forgot-password` },
        footer: 'This is a security notice about your Skyfly account. Skyfly will never ask for your password by email.',
      })).catch((err) => console.error('Failed-sign-in alert email failed:', err.message));
    }
  }
  return reached;
}

// ---- New-browser notice. Each browser gets a random cookie; only its hash is stored per account. The first
// browser an account is seen on is recorded silently (no email for accounts that existed before this feature).
const cookieOf = (req) => (/(?:^|;\s*)skyfly_device=([A-Za-z0-9_-]{43})(?:;|$)/.exec(req.headers.cookie ?? '') ?? [])[1] ?? null;
const browserLabel = (ua) => {
  const s = String(ua ?? '');
  const b = /Edg\//.test(s) ? 'Edge' : /OPR\//.test(s) ? 'Opera' : /Firefox\//.test(s) ? 'Firefox' : /Chrome\//.test(s) ? 'Chrome' : /Safari\//.test(s) ? 'Safari' : 'a web browser';
  const os = /iPhone|iPad/.test(s) ? 'iPhone or iPad' : /Android/.test(s) ? 'Android' : /Mac OS X/.test(s) ? 'Mac' : /Windows/.test(s) ? 'Windows' : /Linux/.test(s) ? 'Linux' : '';
  return os ? `${b} on ${os}` : b;
};

export async function noteSignIn(pool, config, req, res, user, base) {
  let token = cookieOf(req);
  if (!token) {
    token = randomBytes(32).toString('base64url');
    res.cookie(DEVICE_COOKIE, token, { httpOnly: true, sameSite: 'lax', secure: Boolean(config.isProduction), maxAge: 400 * 86400000, path: '/' });
  }
  const label = browserLabel(req.get('user-agent'));
  const { rows: [{ known }] } = await pool.query('SELECT count(*)::int AS known FROM user_devices WHERE user_id = $1', [user.id]);
  const { rowCount: isNew } = await pool.query(
    `INSERT INTO user_devices (user_id, device_hash, label) VALUES ($1, $2, $3)
     ON CONFLICT (user_id, device_hash) DO NOTHING`, [user.id, sha256(token), label]);
  if (!isNew) { await pool.query('UPDATE user_devices SET last_seen_at = now() WHERE user_id = $1 AND device_hash = $2', [user.id, sha256(token)]); return { newDevice: false }; }
  if (!known) return { newDevice: false, first: true };
  const when = new Date().toISOString().replace('T', ' ').slice(0, 16);
  await send(config, user.email, `new-sign-in:${user.id}:${sha256(token).slice(0, 24)}`, 'New sign-in to your Skyfly account', skyflyEmail({
    preview: `${label}, ${when} UTC`,
    greeting: `Hi ${user.name},`,
    paragraphs: ['Your Skyfly account was just signed in to from a browser it had not used before.'],
    details: [['Account', user.email], ['Browser', label], ['Time', `${when} UTC`]],
    after: ['If this was you, there is nothing to do. If it was not, choose a new password now: this signs every other device out.'],
    button: { label: 'This was not me: reset my password', url: `${base}/forgot-password` },
    footer: 'This is a security notice about your Skyfly account. It is sent the first time each browser signs in.',
  })).catch((err) => console.error('New sign-in email failed:', err.message));
  return { newDevice: true };
}

// ---- Welcome email, once, after the address is confirmed.
export async function sendWelcomeOnce(pool, config, userId, base) {
  if (!config.notifyEmail) return { sent: false, reason: 'no sender' };
  const { rows: [u] } = await pool.query(
    'UPDATE users SET welcome_sent_at = now() WHERE id = $1 AND welcome_sent_at IS NULL RETURNING id, name, email', [userId]);
  if (!u) return { sent: false, reason: 'already sent' };
  return send(config, u.email, `welcome:${u.id}`, 'Welcome to Skyfly', skyflyEmail({
    preview: 'Your email is confirmed. Here is how to get started.',
    greeting: `Hi ${u.name},`,
    paragraphs: ['Your email is confirmed and your Skyfly workspace is ready.',
      'Start with the guided setup: tell Cloudy about your business, meet your six AI team members, and choose how much they may do on their own. Nothing is published, sent or paid without your approval.'],
    button: { label: 'Open my dashboard', url: `${base}/` },
    after: ['Questions? Contact the Skyfly team from your dashboard.'],
    footer: 'You received this email because you created a Skyfly account.',
  })).catch((err) => { console.error('Welcome email failed:', err.message); return { sent: false, reason: 'send failed' }; });
}
