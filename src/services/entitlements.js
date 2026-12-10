// What a business may use, from its subscription: a free trial uses the "trial" limits, a paid plan its plan's
// limits (Super Admin → Platform settings; blank = no plan-specific limit). Also: Cloudy's daily message
// allowance (every message is a paid AI call on the platform's key, so it is never unlimited), the trial
// summary shown to the owner, and the owner's emails before a free trial ends.
import { platformSettings } from './tenancy.js';
import { sendEmail } from './emailProviders.js';
import { skyflyEmail } from '../lib/emailLayout.js';
import { isE2eEmail } from './setup.js';

export const TRIAL = 'trial';
// Business verification (no documents are collected yet; see docs/business-verification-roadmap.md).
export const VERIFICATION_LABELS = { unverified: 'Not verified', pending: 'Verification pending', verified: 'Verified business', rejected: 'Verification declined' };
// Limits a Super Admin can set per plan and for the free trial.
export const LIMIT_KEYS = ['landing_pages', 'team_members', 'cloudy_messages_per_day'];
// Cloudy messages per business per rolling 24 hours when no limit is set for the trial or plan.
export const CLOUDY_DAILY_DEFAULTS = { trial: 25, paid: 100 };
// Owner emails before a free trial ends (days before the last day; 0 = on the last day). Once each.
export const TRIAL_REMINDER_DAYS = [7, 3, 0];

// The limits that apply to a business: the trial's while it is on a free trial, else its plan's.
export const entitlementKey = (b) => (b?.subscription_status === 'trial' ? TRIAL : b?.plan ?? null);
export function limitFor(settings, b, key) {
  const k = entitlementKey(b);
  const v = k ? settings.planLimits?.[k]?.[key] : null;
  return Number.isInteger(v) && v >= 0 ? v : null;
}

// A business's landing-page limit: its own limit (Super Admin → business page), lowered to the free trial's
// limit while it is on a trial (when one is set). A paid plan's limit is applied to the business's own limit
// when the plan is chosen (routes/admin.js).
export function pageLimit(settings, b) {
  const own = Number(b.max_landing_pages);
  const trial = b.subscription_status === 'trial' ? limitFor(settings, b, 'landing_pages') : null;
  return trial === null ? own : Math.min(own, trial);
}

// Cloudy's allowance (rolling 24 hours), counted from cloudy_usage: one row per message, reserved before the AI
// call (reserveCloudyMessage). Internal (Skyfly's own) businesses have no cap. `db` may be a pool or a client.
async function allowanceWith(db, businessId) {
  const { rows: [b] } = await db.query('SELECT id, plan, subscription_status FROM businesses WHERE id = $1', [businessId]);
  if (!b) return { limit: 0, used: 0, left: 0, trial: false };
  const { rows: [n] } = await db.query(
    "SELECT count(*)::int AS used FROM cloudy_usage WHERE business_id = $1 AND created_at > now() - interval '24 hours'", [businessId]);
  if (b.subscription_status === 'internal') return { limit: null, used: n.used, left: null, trial: false };
  const trial = b.subscription_status === 'trial';
  const limit = limitFor(await platformSettings(db), b, 'cloudy_messages_per_day') ?? (trial ? CLOUDY_DAILY_DEFAULTS.trial : CLOUDY_DAILY_DEFAULTS.paid);
  return { limit, used: n.used, left: Math.max(0, limit - n.used), trial };
}
export async function cloudyAllowance(pool, businessId) {
  const { limit, used, left } = await allowanceWith(pool, businessId);
  return limit === null ? { limit: null, used: null, left: null } : { limit, used, left };
}
export const cloudyLimitMessage = (a) => `Cloudy has answered ${a.limit} messages for this business in the last 24 hours, which is the daily limit${a.trial ? ' during the free trial' : ''}. Try again later, or choose a plan for a higher limit.`;

// Reserves one Cloudy message for this business, atomically: a per-business transaction lock serialises the
// check and the insert, so simultaneous requests can never take more than the allowance. Throws (with the
// caller's own error class, status 429) when the allowance is used up, before any AI call. The caller calls
// release() if the AI call fails, so a failed answer does not use up the allowance.
export const CLOUDY_LOCK_SQL = "SELECT pg_advisory_xact_lock(hashtextextended('cloudy-usage:' || $1::text, 0))";
export async function reserveCloudyMessage(pool, { businessId, userId = null, source }, makeError) {
  const client = await pool.connect();
  let id = null;
  try {
    await client.query('BEGIN');
    await client.query(CLOUDY_LOCK_SQL, [String(businessId)]);
    const a = await allowanceWith(client, businessId);
    if (a.limit !== null && a.left <= 0) {
      await client.query('ROLLBACK');
      throw makeError(cloudyLimitMessage(a), 429);
    }
    ({ rows: [{ id }] } = await client.query('INSERT INTO cloudy_usage (business_id, user_id, source) VALUES ($1, $2, $3) RETURNING id', [businessId, userId, source]));
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
  return { id, release: () => pool.query('DELETE FROM cloudy_usage WHERE id = $1', [id]).then(() => undefined) };
}
// Runs fn() with one reserved Cloudy message; the reservation is released if fn() fails.
export async function withCloudyMessage(pool, opts, makeError, fn) {
  const r = await reserveCloudyMessage(pool, opts, makeError);
  try { return await fn(); } catch (err) { await r.release().catch(() => {}); throw err; }
}

// The owner-facing trial summary: start, last day, days left (in the business's own time zone).
export function trialSummary(b) {
  if (b?.subscription_status !== 'trial' || !b.subscription_expires_on) return null;
  const day = (d) => String(d instanceof Date ? d.toISOString() : d).slice(0, 10);
  const daysLeft = b.local_today ? Math.round((Date.parse(`${day(b.subscription_expires_on)}T00:00:00Z`) - Date.parse(`${day(b.local_today)}T00:00:00Z`)) / 864e5) : null;
  return { startedOn: b.subscription_started_on ? day(b.subscription_started_on) : null, endsOn: day(b.subscription_expires_on), daysLeft, timezone: b.timezone };
}

// Emails each trial business's owners 7 and 3 days before the trial ends and on its last day (once each,
// recorded in trial_reminders; never for test businesses or test accounts). Needs Skyfly's email sender.
export async function remindTrialOwners(pool, config) {
  const s = config.notifyEmail;
  if (!s) return [];
  const { rows } = await pool.query(
    `SELECT b.id, b.name, b.subscription_expires_on::text AS ends_on, b.timezone,
            (b.subscription_expires_on - (now() AT TIME ZONE b.timezone)::date)::int AS days_left
       FROM businesses b
      WHERE b.subscription_status = 'trial' AND b.subscription_expires_on IS NOT NULL AND b.name NOT LIKE '%(test)'
        AND b.subscription_expires_on - (now() AT TIME ZONE b.timezone)::date BETWEEN 0 AND $1`, [Math.max(...TRIAL_REMINDER_DAYS)]);
  const out = [];
  for (const b of rows) {
    const step = [...TRIAL_REMINDER_DAYS].sort((x, y) => x - y).find((d) => b.days_left <= d);
    const { rows: [r] } = await pool.query(
      `INSERT INTO trial_reminders (business_id, threshold, ends_on, status) VALUES ($1, $2, $3, 'sending')
       ON CONFLICT (business_id, threshold, ends_on) DO NOTHING RETURNING id`, [b.id, `${step}d`, b.ends_on]);
    if (!r) continue;
    const { rows: owners } = await pool.query(
      `SELECT u.name, u.email FROM business_members m JOIN users u ON u.id = m.user_id
        WHERE m.business_id = $1 AND m.role = 'owner' AND u.disabled_at IS NULL`, [b.id]);
    const when = b.days_left === 0 ? 'ends today' : `ends in ${b.days_left} days`;
    let status = 'sent'; let detail = null;
    for (const o of owners.filter((x) => !isE2eEmail(x.email))) {
      try {
        await sendEmail({ provider: s.provider, apiKey: s.apiKey, baseOverride: config.emailApiBase || null }, {
          to: o.email, fromEmail: s.fromEmail, fromName: s.fromName || 'Skyfly', replyTo: null, headers: {}, idempotencyKey: `trial-reminder:${r.id}:${o.email}`,
          subject: `Your Skyfly free trial ${when}`,
          ...skyflyEmail({
            preview: `Free access for ${b.name} ${when} (last day ${b.ends_on}).`,
            greeting: `Hi ${o.name},`,
            paragraphs: [`The free trial for ${b.name} ${when}: the last day is ${b.ends_on} (${b.timezone} time).`,
              'To keep using the paid tools after that, choose a plan from the Subscription page. Nothing is deleted when a trial ends: your customers, products, orders, pages and campaign history are kept, and everything is available again as soon as a plan is active.'],
            button: config.publicBaseUrl ? { label: 'Choose a plan', url: `${config.publicBaseUrl}/businesses/${b.id}/subscription` } : undefined,
            after: ['Questions? Contact the Skyfly team on WhatsApp from your dashboard.'],
            footer: `You received this email because you own ${b.name} on Skyfly.`,
          }),
        });
      } catch (err) { status = 'failed'; detail = String(err.message).slice(0, 200); }
    }
    if (!owners.length) { status = 'no_owner'; }
    await pool.query('UPDATE trial_reminders SET status = $2, detail = $3 WHERE id = $1', [r.id, status, detail]);
    out.push({ business: b.id, threshold: `${step}d`, status });
  }
  return out;
}
