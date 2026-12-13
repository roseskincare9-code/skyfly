// Platform owner area: all client businesses, their subscriptions (set by hand after the
// owner confirms payment; there is no payment gateway), setup progress, team invites and
// platform settings. Only users with is_platform_admin may open it.
import express, { Router } from 'express';
import { paymentsOverview, platformGateways } from '../services/payments.js';
import { createHash, timingSafeEqual, randomBytes } from 'node:crypto';
import { hashPassword } from '../lib/passwords.js';
import { sendEmail } from '../services/emailProviders.js';
import { createResetLink, ADMIN_LINK_HOURS } from '../services/passwordReset.js';
import { E2E_EMAIL_LIKE } from '../services/setup.js';
import { setupChecklist } from '../services/onboarding.js';
import { requireAuth, slugify } from '../lib/auth.js';
import { verifyPassword } from '../lib/passwords.js';
import { inventory as credentialInventory, run as runCredentialMigration, rollback as rollbackCredentials, finalize as finalizeCredentials, releaseQuarantined, MODES as CREDENTIAL_MODES } from '../services/credentialMigration.js';
import { adminVerified, safeAdminNext, ADMIN_SESSION_HOURS, adminSessionRef, logAdminView, logAdminListView } from '../lib/adminSession.js';
import { asyncHandler } from '../lib/http.js';
import { tooMany, record, clear } from '../lib/authThrottle.js';
import { PLANS } from '../lib/plans.js';
import { subscriptionAlerts, verifyReference, billingReady, BillingError, payCurrencies } from '../services/billing.js';
import { TRIAL, LIMIT_KEYS, CLOUDY_DAILY_DEFAULTS, VERIFICATION_LABELS } from '../services/entitlements.js';
import { planLimit, belongsElsewhere, ONE_BUSINESS_MESSAGE } from '../services/tenancy.js';
import { CATEGORIES, FREQUENCIES, PAYMENT_STATUSES, PAYMENT_METHODS, listServices, serviceSummary, serviceDomain, paymentProblem, remindInfra, recordBackupRun, backupHealth, totals as infraTotals, monthlyMinor } from '../services/infra.js';
import { signupNeedsSender, signupBlockers } from './auth.js';
import { runLaunchChecks, launchState } from '../services/launchChecks.js';
import { createTestLink, recentTestLinks, revokeTestLink, TEST_LINK_HOURS } from '../services/signupTestLinks.js';
import { audit } from '../lib/audit.js';
import {
  ROLES, ROLE_LABELS, SUBSCRIPTION_STATUSES, SUBSCRIPTION_LABELS, platformSettings, savePlatformSetting,
  setupStatus, subscriptionState, expireSubscriptions,
} from '../services/tenancy.js';
import { inviteOrAdd, readInvite } from './team.js';
import { normalizeSubdomain, subdomainHost, subdomainState } from '../services/subdomains.js';
import { clearOriginCache } from '../lib/origins.js';
import { TABLE_ORDER, exportBackup, uncoveredTables } from '../services/backup.js';
import { normalizeDomain, checkDomain } from '../hosting/domains.js';
import { listDomains, domainSummary, refreshDomain, normalizeRegistrarUrl, DOMAIN_COLUMNS, REMINDER_DAYS } from '../services/platformDomains.js';
import multer from 'multer';
import { requireCsrf } from '../lib/csrf.js';
import { googleStatus, googleAccountEmail, readServiceAccount, useServiceAccount, googleSelfCheck } from '../services/googleSheetsApi.js';
import { storedGoogleKey, saveGoogleKey } from '../services/googleKey.js';
import { recheckGoogleConnections, compareHeldGoogleConnections, addConnection, loadConnection, checkConnection, reconcileWaiting, urlHash, SKYFLY_TAB } from '../services/sheets.js';
import { SPREADSHEET_ID_RE } from '../services/googleSheetsApi.js';
import { revokeMobileSessions } from '../services/mobileAuth.js';

// The Google key file is small (about 2.3 KB); anything much larger is not one.
const keyUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 20000, files: 1, fields: 5 } });

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const TIMEZONES = new Set(Intl.supportedValuesOf('timeZone'));
const CURRENCIES = ['NGN', 'GBP', 'USD', 'EUR'];
const validDate = (s) => DATE_RE.test(s) && !Number.isNaN(Date.parse(`${s}T00:00:00Z`)) && new Date(`${s}T00:00:00Z`).toISOString().startsWith(s);

function addMonths(dateText, months) {
  const [y, m, d] = dateText.split('-').map(Number);
  const target = new Date(Date.UTC(y, m - 1 + months, 1));
  const last = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0)).getUTCDate();
  target.setUTCDate(Math.min(d, last));
  return target.toISOString().slice(0, 10);
}

// One read-only snapshot of every table, streamed as the backup file, and logged.
async function sendBackup(pool, req, res, { via }) {
  const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
  res.set('Content-Type', 'application/json; charset=utf-8');
  res.set('Content-Disposition', `attachment; filename="skyfly-backup-${stamp}.json"`);
  res.set('Cache-Control', 'no-store');
  // One read-only snapshot, so every table is from the same moment.
  const client = await pool.connect();
  try {
    await client.query('BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const counts = await exportBackup(client, (chunk) => res.write(chunk));
    await client.query('COMMIT');
    await audit(pool, req, { action: 'admin.backup_downloaded', details: { rows: Object.values(counts).reduce((a, b) => a + b, 0), via } });
  } finally {
    client.release();
  }
  res.end();
}

// Mounted before the sign-in check: the backup download with the server's backup key, for the backup
// workflow. Only this one read-only download; a missing key goes on to the normal sign-in check.
export function backupKeyRoutes({ pool, config }) {
  const router = Router();
  router.get('/admin/backup.json', asyncHandler(async (req, res, next) => {
    const sent = /^Bearer (.+)$/.exec(req.get('authorization') || '')?.[1];
    if (!sent || !config.backupKey) return next();
    const digest = (v) => createHash('sha256').update(v).digest();
    if (!timingSafeEqual(digest(sent), digest(config.backupKey))) {
      await audit(pool, req, { action: 'admin.backup_key_refused' });
      return res.status(401).json({ error: 'Wrong backup key.' });
    }
    await sendBackup(pool, req, res, { via: 'backup key' });
  }));
  return router;
}

// Backup and restore-test results from the GitHub Actions jobs, authorised by the server's backup key (no
// session, no form: mounted before sessions and CSRF). Records times, sizes, checksums and counts only.
export function backupReportRoute({ pool, config }) {
  const router = Router();
  router.post('/admin/backup-report', express.json({ limit: '8kb' }), asyncHandler(async (req, res) => {
    const sent = /^Bearer (.+)$/.exec(req.get('authorization') || '')?.[1];
    const digest = (v) => createHash('sha256').update(v).digest();
    if (!sent || !config.backupKey || !timingSafeEqual(digest(sent), digest(config.backupKey))) return res.status(404).json({ error: 'Not found.' });
    const b = req.body ?? {};
    const int = (v) => (v === undefined || v === null || v === '' ? null : Number.isSafeInteger(Number(v)) && Number(v) >= 0 ? Number(v) : NaN);
    const row = {
      kind: ['backup', 'restore_test'].includes(b.kind) ? b.kind : null,
      status: ['success', 'failed'].includes(b.status) ? b.status : null,
      run_id: /^\d{1,20}$/.test(String(b.run_id ?? '')) ? String(b.run_id) : null,
      run_url: /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/actions\/runs\/\d+$/.test(String(b.run_url ?? '')) ? b.run_url : null,
      size_bytes: int(b.size_bytes), tables: int(b.tables), total_rows: int(b.total_rows),
      sha256: /^[0-9a-f]{64}$/.test(String(b.sha256 ?? '')) ? b.sha256 : null,
      detail: String(b.detail ?? '').replace(/[\r\n]+/g, ' ').slice(0, 300) || null,
    };
    if (!row.kind || !row.status || [row.size_bytes, row.tables, row.total_rows].some(Number.isNaN)) return res.status(400).json({ error: 'Invalid report.' });
    const saved = await recordBackupRun(pool, config, row);
    await audit(pool, req, { action: `backup.${row.kind}_${row.status}`, entityType: 'backup_run', entityId: saved.id, details: { run_id: row.run_id, size_bytes: row.size_bytes, tables: row.tables, total_rows: row.total_rows } });
    res.status(201).json({ id: saved.id, notified: saved.notified ?? null });
  }));
  return router;
}

// Super Admin sign-in and sign-out, mounted before the normal sign-in check so /admin/login opens
// without a session.
export function adminLoginRoutes({ pool, config = {} }) {
  const router = Router();
  // Super Admin sign-in: email and password again, every ADMIN_SESSION_HOURS, even when already signed
  // in. Only accounts marked as platform admin in the database can pass; anyone else gets the same
  // "invalid" answer, and a signed-in business owner gets "not found".
  const isAdmin = async (userId) => Boolean(userId && (await pool.query('SELECT is_platform_admin FROM users WHERE id = $1', [userId])).rows[0]?.is_platform_admin);
  const loginPage = (res, { status = 200, error = null, next = '/admin', email = '' } = {}) => {
    res.set('Cache-Control', 'no-store');
    res.status(status).render('admin/login', { error, next: safeAdminNext(next), email, hours: ADMIN_SESSION_HOURS, notice: res.locals.adminNotice ?? null });
  };
  router.get('/admin/login', asyncHandler(async (req, res) => {
    if (req.session.userId && !(await isAdmin(req.session.userId))) return res.status(404).render('error', { message: 'Page not found.' });
    if (req.query.created === '1') res.locals.adminNotice = 'Your Super Admin account was created. Sign in with it below.';
    loginPage(res, { next: req.query.next });
  }));
  router.post('/admin/login', asyncHandler(async (req, res, next) => {
    const email = String(req.body.email || '').trim().toLowerCase();
    const password = String(req.body.password || '');
    if (req.session.userId && !(await isAdmin(req.session.userId))) return res.status(404).render('error', { message: 'Page not found.' });
    if (config.authThrottle && await tooMany(pool, 'admin_login_failed', email)) {
      await audit(pool, req, { action: 'admin.sign_in_throttled', details: { email } });
      return loginPage(res, { status: 429, error: 'Too many failed attempts for this email. Wait 15 minutes and try again.', next: req.body.next, email });
    }
    const { rows: [u] } = await pool.query('SELECT id, password_hash, is_platform_admin, disabled_at FROM users WHERE email = $1', [email]);
    const ok = u && (await verifyPassword(password, u.password_hash)) && u.is_platform_admin && !u.disabled_at
      && (!req.session.userId || req.session.userId === u.id);
    if (!ok) {
      if (config.authThrottle) await record(pool, 'admin_login_failed', email);
      await audit(pool, req, { action: 'admin.sign_in_failed', details: { email } });
      return loginPage(res, { status: 401, error: 'Invalid email or password, or this account is not a Skyfly administrator.', next: req.body.next, email });
    }
    if (config.authThrottle) await clear(pool, 'admin_login_failed', email);
    const to = safeAdminNext(req.body.next);
    req.session.regenerate((err) => {
      if (err) return next(err);
      Object.assign(req.session, { userId: u.id, adminUserId: u.id, adminVerifiedAt: Date.now() });
      audit(pool, req, { action: 'admin.signed_in', details: { session_ref: adminSessionRef(req) } }).then(() => res.redirect(to), next);
    });
  }));
  // Accepting a Super Admin invitation: creates a NEW admin-only account (it belongs to no business).
  const findAdminInvite = async (token) => {
    if (!/^[A-Za-z0-9_-]{40,60}$/.test(String(token))) return null;
    const { rows: [i] } = await pool.query(
      'SELECT id, email FROM admin_invites WHERE token_hash = $1 AND accepted_at IS NULL AND revoked_at IS NULL AND expires_at > now()',
      [createHash('sha256').update(String(token)).digest('hex')]);
    return i ?? null;
  };
  const invitePage = (res, { invite, token, error = null, status = 200 }) => res.status(status).render('admin/invite-accept', { invite, token, error });
  router.get('/admin-invite/:token', asyncHandler(async (req, res) => {
    const invite = await findAdminInvite(req.params.token);
    if (!invite) return res.status(410).render('error', { message: 'This Super Admin invitation is not valid any more (it works once, for 48 hours). Ask a Super Admin for a new one.' });
    if (req.session.userId) return res.status(409).render('error', { message: 'You are signed in to Skyfly. Sign out first, then open this invitation link again.' });
    res.set('Cache-Control', 'no-store');
    invitePage(res, { invite, token: req.params.token });
  }));
  router.post('/admin-invite/:token', asyncHandler(async (req, res) => {
    const invite = await findAdminInvite(req.params.token);
    if (!invite) return res.status(410).render('error', { message: 'This Super Admin invitation is not valid any more (it works once, for 48 hours). Ask a Super Admin for a new one.' });
    if (req.session.userId) return res.status(409).render('error', { message: 'You are signed in to Skyfly. Sign out first, then open this invitation link again.' });
    const name = String(req.body.name || '').trim().slice(0, 200);
    const password = String(req.body.password || '');
    if (!name || password.length < 12) return invitePage(res, { invite, token: req.params.token, error: 'Enter your name and a password of at least 12 characters.', status: 400 });
    if (password !== String(req.body.confirm || '')) return invitePage(res, { invite, token: req.params.token, error: 'The two passwords are not the same.', status: 400 });
    const client = await pool.connect();
    let userId = null;
    try {
      await client.query('BEGIN');
      const { rows: [claim] } = await client.query(
        'UPDATE admin_invites SET accepted_at = now() WHERE id = $1 AND accepted_at IS NULL AND revoked_at IS NULL AND expires_at > now() RETURNING id', [invite.id]);
      if (!claim) { await client.query('ROLLBACK'); return res.status(410).render('error', { message: 'This invitation was just used.' }); }
      const { rows: [u] } = await client.query(
        `INSERT INTO users (email, password_hash, name, is_platform_admin, email_verified_at) VALUES ($1, $2, $3, true, now())
         ON CONFLICT (email) DO NOTHING RETURNING id`, [invite.email, await hashPassword(password), name]);
      if (!u) { await client.query('ROLLBACK'); return res.status(409).render('error', { message: 'That email already has a Skyfly account. Ask a Super Admin to give that account access instead.' }); }
      userId = u.id;
      await client.query('UPDATE admin_invites SET accepted_user_id = $2 WHERE id = $1', [invite.id, userId]);
      await client.query('COMMIT');
    } catch (err) { await client.query('ROLLBACK').catch(() => {}); throw err; } finally { client.release(); }
    await audit(pool, { session: { userId }, ip: req.ip }, { action: 'admin.access_granted', entityType: 'user', entityId: userId, details: { email: invite.email, via: 'invitation' } });
    res.redirect('/admin/login?created=1');
  }));

  // Leaves the Super Admin area on this device (the normal sign-in stays).
  router.post('/admin/logout', (req, res) => {
    delete req.session.adminUserId;
    delete req.session.adminVerifiedAt;
    delete req.session.adminVisits;
    delete req.session.adminSessionRef;
    res.redirect('/');
  });

  return router;
}

// Longest free trial a Super Admin can set for self sign-ups (Platform settings).
export const MAX_TRIAL_DAYS = 365;

export function adminRoutes({ pool, config, load = null }) {
  const router = Router();
  const isAdmin = async (userId) => Boolean(userId && (await pool.query('SELECT is_platform_admin FROM users WHERE id = $1', [userId])).rows[0]?.is_platform_admin);
  router.use('/admin', asyncHandler(async (req, res, next) => {
    if (!req.session.userId) return res.redirect(`/admin/login?next=${encodeURIComponent(req.originalUrl)}`);
    if (!(await isAdmin(req.session.userId))) return res.status(404).render('error', { message: 'Page not found.' });
    if (!adminVerified(req)) {
      if (req.method !== 'GET') return res.status(403).render('error', { message: 'Your Super Admin sign-in has ended. Sign in to Super Admin again.' });
      return res.redirect(`/admin/login?next=${encodeURIComponent(req.originalUrl)}`);
    }
    res.locals.adminArea = true;
    next();
  }));

  const loadBusiness = async (id) => {
    if (!/^\d+$/.test(String(id))) return null;
    const { rows: [b] } = await pool.query(
      `SELECT b.*, (now() AT TIME ZONE b.timezone)::date::text AS local_today FROM businesses b WHERE b.id = $1`, [id]);
    return b ?? null;
  };

  // Super Admin list pages (businesses, registrations, subscriptions, payments, accounts, Super Admins, system): the
  // first view in a sign-in is recorded. Opening one business is recorded separately (logAdminView).
  const LIST_PAGES = ['/admin', '/admin/payments', '/admin/subscriptions', '/admin/accounts', '/admin/admins', '/admin/system', '/admin/capacity', '/admin/infrastructure', '/admin/domains', '/admin/credentials'];
  router.get(LIST_PAGES, asyncHandler(async (req, res, next) => {
    await logAdminListView(pool, req, req.path);
    next();
  }));
  router.get('/admin', asyncHandler(async (req, res) => {
    await expireSubscriptions(pool);
    const { rows } = await pool.query(
      `SELECT b.id, b.name, b.slug, b.currency, b.timezone, b.created_at, b.subscription_status, b.subscription_price_minor, b.plan,
              b.subscription_currency, b.subscription_started_on, b.subscription_expires_on,
              (now() AT TIME ZONE b.timezone)::date::text AS local_today,
              (SELECT string_agg(u.email, ', ' ORDER BY u.email) FROM business_members m JOIN users u ON u.id = m.user_id
                WHERE m.business_id = b.id AND m.role = 'owner') AS owners,
              (SELECT count(*)::int FROM business_members m WHERE m.business_id = b.id) AS member_count,
              (SELECT count(*)::int FROM business_invites i WHERE i.business_id = b.id AND i.accepted_at IS NULL AND i.revoked_at IS NULL AND i.expires_at > now()) AS open_invites,
              (SELECT count(*)::int FROM products p WHERE p.business_id = b.id) AS product_count,
              (SELECT count(*)::int FROM landing_pages lp WHERE lp.business_id = b.id) AS page_count,
              (SELECT count(*)::int FROM orders o WHERE o.business_id = b.id AND NOT o.is_test) AS order_count,
              (SELECT max(o.created_at) FROM orders o WHERE o.business_id = b.id AND NOT o.is_test) AS last_order_at,
              EXISTS (SELECT 1 FROM email_settings e WHERE e.business_id = b.id AND e.api_key_enc IS NOT NULL AND e.from_email IS NOT NULL) AS email_ready
         FROM businesses b ORDER BY b.created_at`);
    const businesses = rows.map((b) => ({ ...b, sub: subscriptionState(b), setup: setupStatus(b) }));
    const counts = businesses.reduce((acc, b) => { acc[b.sub.status] = (acc[b.sub.status] || 0) + 1; return acc; }, {});
    const inAWeek = (b) => new Date(Date.parse(`${b.local_today}T00:00:00Z`) + 7 * 864e5).toISOString().slice(0, 10);
    const soon = businesses.filter((b) => b.sub.open && b.subscription_expires_on && b.subscription_expires_on <= inAWeek(b));
    const domainAlerts = (await listDomains(pool)).map((d) => ({ domain: d.domain, ...domainSummary(d) })).filter((d) => d.level !== 'ok');
    // Platform-wide figures (real orders only; test orders excluded).
    const { rows: [platform] } = await pool.query(
      `SELECT (SELECT count(*)::int FROM users WHERE email NOT LIKE $1) AS accounts,
              (SELECT count(*)::int FROM users WHERE is_platform_admin) AS admins,
              (SELECT count(*)::int FROM users WHERE disabled_at IS NOT NULL) AS disabled,
              (SELECT count(*)::int FROM businesses WHERE created_at > now() - interval '30 days') AS new_businesses_30d,
              (SELECT count(*)::int FROM orders WHERE NOT is_test AND created_at > now() - interval '30 days') AS orders_30d,
              (SELECT coalesce(sum(total_minor), 0)::bigint FROM orders WHERE NOT is_test AND currency = 'NGN' AND created_at > now() - interval '30 days') AS order_value_30d`, [E2E_EMAIL_LIKE]);
    const plans = businesses.reduce((acc, b) => { acc[b.plan ?? 'none'] = (acc[b.plan ?? 'none'] || 0) + 1; return acc; }, {});
    // Subscription revenue: monthly value of open client subscriptions (internal accounts excluded), and overdue ones.
    const paying = businesses.filter((b) => b.sub.open && b.subscription_status !== 'internal' && b.subscription_price_minor != null);
    const mrr = paying.reduce((acc, b) => { acc[b.subscription_currency || 'NGN'] = (acc[b.subscription_currency || 'NGN'] || 0) + Number(b.subscription_price_minor); return acc; }, {});
    const overdue = businesses.filter((b) => b.subscription_status === 'expired' || (b.subscription_status !== 'internal' && !b.sub.open));
    // Infrastructure alerts and the age of the newest backup (taken through /admin/backup.json).
    const registry = await registryDates();
    const infraAlerts = (await listServices(pool)).map((x) => ({ name: x.name, ...serviceSummary(x, new Date(), { registryExpiresOn: registry[serviceDomain(x)] }) })).filter((x) => x.level !== 'ok');
    // Newest successful backup: reported by the backup job; else the newest download through /admin/backup.json.
    const backups = await backupHealth(pool);
    const { rows: [lastDownload] } = await pool.query("SELECT max(created_at) AS at FROM audit_log WHERE action = 'admin.backup_downloaded'");
    const lastBackupAt = backups.lastOk?.created_at ?? lastDownload?.at ?? null;
    const backupAgeHours = lastBackupAt ? Math.round((Date.now() - new Date(lastBackupAt)) / 36e5) : null;
    const backupAlerts = backups.lastOk ? backups.alerts : backups.alerts.filter((a) => !a.startsWith('No successful backup'));
    const subAlerts = await subscriptionAlerts(pool);
    // Newest registrations (self-service and created by a Super Admin): last 30 days, newest first.
    const { rows: registrations } = await pool.query(
      `SELECT b.id, b.name, b.created_at, b.subscription_status, b.subscription_started_on, b.subscription_expires_on, b.verification_status,
              (now() AT TIME ZONE b.timezone)::date::text AS local_today, b.timezone,
              u.email AS owner_email, u.email_verified_at, u.must_verify, u.disabled_at,
              (SELECT i.email FROM business_invites i WHERE i.business_id = b.id AND i.role = 'owner' AND i.accepted_at IS NULL
                  AND i.revoked_at IS NULL AND i.expires_at > now() ORDER BY i.id DESC LIMIT 1) AS invited_owner,
              EXISTS (SELECT 1 FROM audit_log a WHERE a.business_id = b.id AND a.action = 'business.created' AND a.details->>'via' = 'signup') AS self_service
         FROM businesses b
         -- The owner shown is a member with the owner role (a business made by a Super Admin records that Super Admin
         -- as its creator in owner_id until the invited owner joins; that gives no access and is not shown as owner).
         LEFT JOIN LATERAL (SELECT u.* FROM business_members m JOIN users u ON u.id = m.user_id
                             WHERE m.business_id = b.id AND m.role = 'owner' ORDER BY m.created_at LIMIT 1) u ON true
        WHERE b.created_at > now() - interval '30 days'
        ORDER BY b.created_at DESC LIMIT 50`);
    res.render('admin/index', { registrations: registrations.map((r) => ({ ...r, sub: subscriptionState(r) })), VERIFICATION_LABELS, subAlerts, businesses, counts, plans, platform, mrr, overdue, infraAlerts, backupAlerts, lastBackupAt, backupAgeHours, soon, domainAlerts, SUBSCRIPTION_LABELS, notice: req.query.done === 'created' ? 'Client business created.' : null });
  }));

  router.get('/admin/businesses/new', (req, res) => {
    res.render('admin/new-business', { error: null, values: { currency: 'NGN', timezone: 'Africa/Lagos', subscription_status: 'active', role: 'owner' }, CURRENCIES, SUBSCRIPTION_LABELS, link: null });
  });

  function readSubscription(body, { requireAll = false } = {}) {
    const errors = [];
    const status = SUBSCRIPTION_STATUSES.includes(body.subscription_status) ? body.subscription_status : null;
    if (!status) errors.push('Choose a subscription status.');
    const priceText = String(body.price ?? '').replace(/[,\s₦£$€]/g, '');
    const price = priceText === '' ? null : Number(priceText);
    if (price !== null && (!Number.isFinite(price) || price < 0 || price > 1e9)) errors.push('Enter the monthly price as a number.');
    const currency = CURRENCIES.includes(body.subscription_currency) ? body.subscription_currency : 'NGN';
    const started = String(body.started_on ?? '').trim();
    const expires = String(body.expires_on ?? '').trim();
    if (started && !validDate(started)) errors.push('Start date must be a valid date.');
    if (expires && !validDate(expires)) errors.push('Expiry date must be a valid date.');
    if (started && expires && expires < started) errors.push('The expiry date is before the start date.');
    if (requireAll && ['trial', 'active'].includes(status) && !expires) errors.push('Set an expiry date for a client subscription.');
    const notes = String(body.notes ?? '').trim().slice(0, 1000) || null;
    // Plan: Business Pro or Agency VIP (or none). An empty price takes the plan's monthly price.
    const plan = body.plan === undefined ? undefined : (PLANS[body.plan] ? body.plan : null);
    if (body.plan && !PLANS[body.plan]) errors.push('Choose a plan from the list.');
    let priceMinor = price === null ? null : Math.round(price * 100);
    let cur = currency;
    if (plan && priceMinor === null) { priceMinor = PLANS[plan].priceMinor; cur = PLANS[plan].currency; }
    return { status, plan, priceMinor, currency: cur, started: started || null, expires: expires || null, notes, errors };
  }

  router.post('/admin/businesses', asyncHandler(async (req, res) => {
    const values = req.body;
    const name = String(values.name ?? '').trim().slice(0, 100);
    const currency = CURRENCIES.includes(values.currency) ? values.currency : null;
    const timezone = TIMEZONES.has(values.timezone) ? values.timezone : null;
    const sub = readSubscription(values, { requireAll: true });
    const invite = readInvite({ email: values.owner_email, role: 'owner' });
    const errors = [...(name ? [] : ['Enter the business name.']), ...(currency ? [] : ['Choose a currency.']), ...(timezone ? [] : ['Choose a valid time zone.']), ...sub.errors, ...invite.errors];
    const again = (error, status = 400) => res.status(status).render('admin/new-business', { error, values, CURRENCIES, SUBSCRIPTION_LABELS, link: null });
    if (errors.length) return again(errors.join(' '));
    // The owner's email must not already run another business (an account belongs to one business only).
    if (await belongsElsewhere(pool, invite.email, 0)) return again(ONE_BUSINESS_MESSAGE, 409);
    const slug = slugify(name);
    const { rows: [b] } = await pool.query(
      `INSERT INTO businesses (owner_id, name, slug, currency, timezone, subscription_status, subscription_price_minor, subscription_currency,
                               subscription_started_on, subscription_expires_on, subscription_notes, subscription_updated_at)
       VALUES ($1, $2, $3 || CASE WHEN EXISTS (SELECT 1 FROM businesses WHERE slug = $3) THEN '-' || substr(md5(random()::text), 1, 6) ELSE '' END,
               $4, $5, $6, $7, $8, $9, $10, $11, now()) RETURNING id`,
      [req.session.userId, name, slug || 'business', currency, timezone, sub.status, sub.priceMinor, sub.currency, sub.started, sub.expires, sub.notes]);
    if (sub.plan) await pool.query('UPDATE businesses SET plan = $2 WHERE id = $1', [b.id, sub.plan]);
    await audit(pool, req, { action: 'admin.business_created', businessId: b.id, details: { name, status: sub.status, expires: sub.expires, price: sub.priceMinor } });
    const result = await inviteOrAdd(pool, req, config, { businessId: b.id, email: invite.email, role: 'owner' });
    if (result.link || result.emailed || result.error) {
      return res.render('admin/new-business', { error: result.error ?? null, values: {}, CURRENCIES, SUBSCRIPTION_LABELS, link: result.link ?? null, emailed: Boolean(result.emailed), created: { id: b.id, name, email: invite.email } });
    }
    res.redirect('/admin?done=created');
  }));

  async function renderBusiness(req, res, b, { error = null, notice = null, link = null, status = 200 } = {}) {
    const [{ rows: members }, { rows: invites }, { rows: history }, { rows: views }] = await Promise.all([
      pool.query(`SELECT u.id, u.name, u.email, u.disabled_at, m.role FROM business_members m JOIN users u ON u.id = m.user_id WHERE m.business_id = $1 ORDER BY m.role = 'owner' DESC, u.email`, [b.id]),
      pool.query(`SELECT id, email, role, expires_at FROM business_invites WHERE business_id = $1 AND accepted_at IS NULL AND revoked_at IS NULL AND expires_at > now() ORDER BY id DESC`, [b.id]),
      pool.query(`SELECT a.action, a.details, a.created_at, u.email AS by_email FROM audit_log a LEFT JOIN users u ON u.id = a.user_id
                   WHERE a.business_id = $1 AND (a.action LIKE 'subscription.%' OR a.action LIKE 'admin.%') AND a.action <> 'admin.workspace_opened' ORDER BY a.id DESC LIMIT 30`, [b.id]),
      // Super Admin views of this business (one per sign-in), shown on their own.
      pool.query(`SELECT a.created_at, a.details->>'where' AS where_viewed, a.details->>'session_ref' AS session_ref, u.email AS by_email FROM audit_log a
                  LEFT JOIN users u ON u.id = a.user_id WHERE a.business_id = $1 AND a.action = 'admin.workspace_opened' ORDER BY a.id DESC LIMIT 20`, [b.id]),
    ]);
    const checklist = await setupChecklist(pool, b);
    const { rows: [pagesUsed] } = await pool.query("SELECT count(*)::int AS n FROM landing_pages WHERE business_id = $1 AND status <> 'archived'", [b.id]);
    res.set('Cache-Control', 'no-store');
    res.status(status).render('admin/business', { views,
      checklist, b, pagesUsed: pagesUsed.n, sub: subscriptionState(b), members, invites, history, error, notice, link, ROLES, ROLE_LABELS, CURRENCIES, SUBSCRIPTION_LABELS,
      subdomain: { platformDomain: config.platformDomain, host: subdomainHost(b, config), status: b.subdomain_status, checkedAt: b.subdomain_checked_at,
        state: (await subdomainState(b, config)).message },
      renewDefault: addMonths(b.subscription_expires_on && b.subscription_expires_on > b.local_today ? b.subscription_expires_on : b.local_today, 1),
    });
  }

  router.get('/admin/businesses/:id', asyncHandler(async (req, res) => {
    const b = await loadBusiness(req.params.id);
    if (!b) return res.status(404).render('error', { message: 'Business not found.' });
    await logAdminView(pool, req, b.id, 'admin_page');
    const notice = { subdomain: 'Subdomain saved.', checked: 'DNS checked.', saved: 'Subscription saved.', renewed: 'Renewed. Client access is restored.', locked: 'Locked. The client sees the renewal screen; all data is kept.', unlocked: 'Unlocked.' }[req.query.done] ?? null;
    await renderBusiness(req, res, b, { notice });
  }));

  async function saveSubscription(req, b, sub, action) {
    await pool.query(
      `UPDATE businesses SET subscription_status = $2, subscription_price_minor = $3, subscription_currency = $4, subscription_started_on = $5,
              subscription_expires_on = $6, subscription_notes = $7, subscription_updated_at = now() WHERE id = $1`,
      [b.id, sub.status, sub.priceMinor, sub.currency, sub.started, sub.expires, sub.notes]);
    if (sub.plan !== undefined) {
      await pool.query('UPDATE businesses SET plan = $2 WHERE id = $1', [b.id, sub.plan]);
      // A newly chosen plan brings its landing page limit (the per-business limit can still be changed after).
      const pages = planLimit(await platformSettings(pool), sub.plan, 'landing_pages');
      if (sub.plan && sub.plan !== b.plan && pages !== null) await pool.query('UPDATE businesses SET max_landing_pages = $2 WHERE id = $1', [b.id, pages]);
    }
    await audit(pool, req, {
      action, businessId: b.id, entityType: 'business', entityId: b.id,
      details: {
        before: { status: b.subscription_status, expires: b.subscription_expires_on, price: b.subscription_price_minor, plan: b.plan },
        after: { status: sub.status, expires: sub.expires, price: sub.priceMinor, ...(sub.plan !== undefined ? { plan: sub.plan } : {}) }, reference: sub.notes ?? undefined,
      },
    });
  }

  router.post('/admin/businesses/:id/subscription', asyncHandler(async (req, res) => {
    const b = await loadBusiness(req.params.id);
    if (!b) return res.status(404).render('error', { message: 'Business not found.' });
    const sub = readSubscription(req.body, { requireAll: true });
    if (!sub.errors.length && ['trial', 'active'].includes(sub.status) && sub.expires < b.local_today) {
      sub.errors.push(`The expiry date ${sub.expires} has already passed in ${b.timezone} (today is ${b.local_today}). Choose a later date, or set the status to Expired.`);
    }
    if (sub.errors.length) return renderBusiness(req, res, b, { error: sub.errors.join(' '), status: 400 });
    await saveSubscription(req, b, sub, 'subscription.updated');
    res.redirect(`/admin/businesses/${b.id}?done=saved`);
  }));

  // Renewal after the owner has confirmed payment: new expiry (default: one month after
  // the current expiry, or after today if it has passed), status Active.
  router.post('/admin/businesses/:id/renew', asyncHandler(async (req, res) => {
    const b = await loadBusiness(req.params.id);
    if (!b) return res.status(404).render('error', { message: 'Business not found.' });
    const expires = String(req.body.expires_on ?? '').trim();
    if (!validDate(expires) || expires < b.local_today) return renderBusiness(req, res, b, { error: 'Choose a new expiry date that is today or later.', status: 400 });
    const reference = String(req.body.reference ?? '').trim().slice(0, 300);
    await saveSubscription(req, b, {
      status: 'active', priceMinor: b.subscription_price_minor, currency: b.subscription_currency,
      started: b.subscription_started_on ?? b.local_today, expires,
      notes: reference ? [b.subscription_notes, `${b.local_today}: renewed to ${expires} (${reference})`].filter(Boolean).join('\n').slice(-1000) : b.subscription_notes,
    }, 'subscription.renewed');
    res.redirect(`/admin/businesses/${b.id}?done=renewed`);
  }));

  router.post('/admin/businesses/:id/lock', asyncHandler(async (req, res) => {
    const b = await loadBusiness(req.params.id);
    if (!b) return res.status(404).render('error', { message: 'Business not found.' });
    await saveSubscription(req, b, { status: 'locked', priceMinor: b.subscription_price_minor, currency: b.subscription_currency, started: b.subscription_started_on, expires: b.subscription_expires_on, notes: b.subscription_notes }, 'subscription.locked');
    res.redirect(`/admin/businesses/${b.id}?done=locked`);
  }));

  router.post('/admin/businesses/:id/unlock', asyncHandler(async (req, res) => {
    const b = await loadBusiness(req.params.id);
    if (!b) return res.status(404).render('error', { message: 'Business not found.' });
    if (b.subscription_expires_on && b.subscription_expires_on < b.local_today) {
      return renderBusiness(req, res, b, { error: 'The expiry date has passed. Use "Renew" with a new expiry date instead.', status: 400 });
    }
    await saveSubscription(req, b, { status: 'active', priceMinor: b.subscription_price_minor, currency: b.subscription_currency, started: b.subscription_started_on, expires: b.subscription_expires_on, notes: b.subscription_notes }, 'subscription.unlocked');
    res.redirect(`/admin/businesses/${b.id}?done=unlocked`);
  }));

  router.post('/admin/businesses/:id/invite', asyncHandler(async (req, res) => {
    const b = await loadBusiness(req.params.id);
    if (!b) return res.status(404).render('error', { message: 'Business not found.' });
    const f = readInvite(req.body);
    if (f.errors.length) return renderBusiness(req, res, b, { error: f.errors.join(' '), status: 400 });
    const result = await inviteOrAdd(pool, req, config, { businessId: b.id, email: f.email, role: f.role });
    if (result.alreadyMember) return renderBusiness(req, res, b, { error: `${f.email} is already in this business as ${ROLE_LABELS[result.alreadyMember]}. Change their role under Team.`, status: 409 });
    if (result.error) return renderBusiness(req, res, b, { error: result.error, status: result.conflict ? 409 : 502 });
    if (result.emailed) return renderBusiness(req, res, b, { notice: `Invitation emailed to ${f.email} (valid 14 days). Only the person with that mailbox can accept it.` });
    return renderBusiness(req, res, b, { notice: `Invite created for ${f.email}. Send them this link (valid 14 days, shown once):`, link: result.link });
  }));

  // Resend (a fresh link; the old one stops working) or revoke an open invitation of this business.
  router.post('/admin/businesses/:id/invites/:inviteId/:action(resend|revoke)', asyncHandler(async (req, res) => {
    const b = await loadBusiness(req.params.id);
    if (!b) return res.status(404).render('error', { message: 'Business not found.' });
    const { rows: [i] } = await pool.query(
      'SELECT id, email, role FROM business_invites WHERE id = $1 AND business_id = $2 AND accepted_at IS NULL AND revoked_at IS NULL', [req.params.inviteId, b.id]);
    if (!i) return renderBusiness(req, res, b, { error: 'That invitation is no longer open.', status: 404 });
    if (req.params.action === 'revoke') {
      await pool.query('UPDATE business_invites SET revoked_at = now() WHERE id = $1', [i.id]);
      await audit(pool, req, { action: 'team.invite_revoked', businessId: b.id, details: { email: i.email } });
      return renderBusiness(req, res, b, { notice: `The invitation for ${i.email} was revoked; its link no longer works.` });
    }
    const result = await inviteOrAdd(pool, req, config, { businessId: b.id, email: i.email, role: i.role });
    if (result.error) return renderBusiness(req, res, b, { error: result.error, status: result.conflict ? 409 : 502 });
    if (result.alreadyMember) return renderBusiness(req, res, b, { error: `${i.email} has already joined.`, status: 409 });
    if (result.emailed) return renderBusiness(req, res, b, { notice: `A new invitation was emailed to ${i.email}; the previous link no longer works.` });
    return renderBusiness(req, res, b, { notice: `New invitation link for ${i.email} (valid 14 days, shown once; the previous link no longer works):`, link: result.link });
  }));

  // A one-time password reset link for a member of this business, to pass on personally (e.g. when
  // Skyfly has no email sender). Shown once; works for 24 hours; logged.
  // Ownership correction: after a business's new owner has accepted their invitation, a Super Admin can
  // remove another member (e.g. a shared founder account) from that business. Needs the Super Admin's
  // password; never removes the last owner; logged. Business data is untouched.
  router.post('/admin/businesses/:id/members/:userId/remove', asyncHandler(async (req, res) => {
    const b = await loadBusiness(req.params.id);
    if (!b) return res.status(404).render('error', { message: 'Business not found.' });
    if (!(await confirmPassword(req))) return renderBusiness(req, res, b, { error: 'Your password was not correct.', status: 403 });
    const uid = /^\d+$/.test(req.params.userId) ? req.params.userId : '0';
    const { rows: [m] } = await pool.query(
      'SELECT m.role, u.email FROM business_members m JOIN users u ON u.id = m.user_id WHERE m.business_id = $1 AND m.user_id = $2', [b.id, uid]);
    if (!m) return renderBusiness(req, res, b, { error: 'That person is not a member of this business.', status: 404 });
    const { rows: [o] } = await pool.query("SELECT count(*)::int AS n FROM business_members WHERE business_id = $1 AND role = 'owner'", [b.id]);
    if (m.role === 'owner' && o.n < 2) return renderBusiness(req, res, b, { error: 'This is the business\'s only owner. Invite the new owner first; once they have accepted, remove this account.', status: 400 });
    await pool.query('DELETE FROM business_members WHERE business_id = $1 AND user_id = $2', [b.id, uid]);
    await audit(pool, req, { action: 'admin.member_removed', businessId: b.id, entityType: 'user', entityId: uid, details: { email: m.email, role: m.role } });
    return renderBusiness(req, res, b, { notice: `${m.email} was removed from ${b.name}. Their account and the business's records are unchanged.` });
  }));
  router.post('/admin/businesses/:id/members/:userId/reset-link', asyncHandler(async (req, res) => {
    const b = await loadBusiness(req.params.id);
    if (!b) return res.status(404).render('error', { message: 'Business not found.' });
    const { rows: [m] } = await pool.query(
      'SELECT u.id, u.email FROM business_members bm JOIN users u ON u.id = bm.user_id WHERE bm.business_id = $1 AND u.id = $2 AND u.email NOT LIKE $3',
      [b.id, /^\d+$/.test(req.params.userId) ? req.params.userId : 0, E2E_EMAIL_LIKE]);
    if (!m) return renderBusiness(req, res, b, { error: 'That person is not a member of this business.', status: 404 });
    const token = await createResetLink(pool, m.id, { createdBy: req.session.userId, minutes: ADMIN_LINK_HOURS * 60 });
    await audit(pool, req, { action: 'admin.password_reset_link', businessId: b.id, entityType: 'user', entityId: m.id });
    const base = config.publicBaseUrl || `${req.protocol}://${req.get('host')}`;
    return renderBusiness(req, res, b, { notice: `Password reset link for ${m.email}. Send it to them personally (works once, for ${ADMIN_LINK_HOURS} hours, shown once):`, link: `${base}/reset-password/${token}` });
  }));

  // Client contact details (onboarding). Optional; checked for length and format only.
  router.post('/admin/businesses/:id/details', asyncHandler(async (req, res) => {
    const b = await loadBusiness(req.params.id);
    if (!b) return res.status(404).render('error', { message: 'Business not found.' });
    const val = (k, max) => String(req.body[k] ?? '').trim().slice(0, max) || null;
    const d = { name: val('name', 120), contact_name: val('contact_name', 120), contact_phone: val('contact_phone', 40), contact_email: val('contact_email', 200)?.toLowerCase() ?? null, website: val('website', 300) };
    const errors = [];
    if (!d.name) errors.push('Enter the business name.');
    if (d.contact_email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(d.contact_email)) errors.push('Enter a valid contact email.');
    if (d.contact_phone && d.contact_phone.replace(/\D/g, '').length < 7) errors.push('Enter a valid contact phone number.');
    if (d.website && !/^https?:\/\/[^\s]+\.[^\s]+$/i.test(d.website)) errors.push('Enter the website as a full address, e.g. https://example.com.');
    if (errors.length) return renderBusiness(req, res, { ...b, ...d }, { error: errors.join(' '), status: 400 });
    await pool.query('UPDATE businesses SET name = $2, contact_name = $3, contact_phone = $4, contact_email = $5, website = $6 WHERE id = $1',
      [b.id, d.name, d.contact_name, d.contact_phone, d.contact_email, d.website]);
    await audit(pool, req, { action: 'admin.business_details', businessId: b.id, entityType: 'business', entityId: b.id });
    return renderBusiness(req, res, { ...b, ...d }, { notice: 'Business details saved.' });
  }));

  // Landing page limit (default 4). Lowering it below what the business already has is refused, so no
  // page is ever removed or hidden by changing it.
  router.post('/admin/businesses/:id/page-limit', asyncHandler(async (req, res) => {
    const b = await loadBusiness(req.params.id);
    if (!b) return res.status(404).render('error', { message: 'Business not found.' });
    const limit = Number(req.body.max_landing_pages);
    const { rows: [{ used }] } = await pool.query("SELECT count(*)::int AS used FROM landing_pages WHERE business_id = $1 AND status <> 'archived'", [b.id]);
    if (!Number.isInteger(limit) || limit < 1 || limit > 1000) return renderBusiness(req, res, b, { error: 'Enter a landing page limit from 1 to 1000.', status: 400 });
    if (limit < used) return renderBusiness(req, res, b, { error: `${b.name} already has ${used} landing pages (not archived). Choose ${used} or more, or archive pages first.`, status: 400 });
    await pool.query('UPDATE businesses SET max_landing_pages = $2 WHERE id = $1', [b.id, limit]);
    await audit(pool, req, { action: 'admin.page_limit_changed', businessId: b.id, entityType: 'business', entityId: b.id, details: { from: b.max_landing_pages, to: limit } });
    return renderBusiness(req, res, { ...b, max_landing_pages: limit }, { notice: `Landing page limit set to ${limit}.` });
  }));

  // Business subdomain on the platform domain (reserved now, live only once the domain is set up).
  router.post('/admin/businesses/:id/subdomain', asyncHandler(async (req, res) => {
    const b = await loadBusiness(req.params.id);
    if (!b) return res.status(404).render('error', { message: 'Business not found.' });
    const { value, error } = normalizeSubdomain(req.body.subdomain, config);
    if (error) return renderBusiness(req, res, b, { error, status: 400 });
    try {
      await pool.query('UPDATE businesses SET subdomain = $2, subdomain_status = NULL, subdomain_checked_at = NULL WHERE id = $1', [b.id, value]);
    } catch (err) {
      if (err.code === '23505') return renderBusiness(req, res, b, { error: 'Another business already uses that subdomain.', status: 409 });
      throw err;
    }
    clearOriginCache();
    await audit(pool, req, { action: 'admin.subdomain_changed', businessId: b.id, details: { from: b.subdomain, to: value } });
    res.redirect(`/admin/businesses/${b.id}?done=subdomain`);
  }));

  router.post('/admin/businesses/:id/subdomain/check', asyncHandler(async (req, res) => {
    const b = await loadBusiness(req.params.id);
    if (!b) return res.status(404).render('error', { message: 'Business not found.' });
    const result = await subdomainState(b, config, { check: true });
    await pool.query('UPDATE businesses SET subdomain_status = $2, subdomain_checked_at = now() WHERE id = $1', [b.id, `${result.state}: ${result.message}`]);
    res.redirect(`/admin/businesses/${b.id}?done=checked`);
  }));

  // System status: what the database holds, and a full backup download (the free Render
  // database has no automatic backups).
  // Payments across the platform: which businesses connected Stripe / PayPal, outcomes and volume by
  // currency. Account identifiers only: merchants' credentials are never stored, so none can be shown.
  router.get('/admin/payments', asyncHandler(async (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.render('admin/payments', { ...(await paymentsOverview(pool)), platform: platformGateways(config), modes: { stripe: config.payments?.stripe?.mode ?? null, paypal: config.payments?.paypal?.mode ?? null } });
  }));

  // Skyfly's own plan subscriptions: expiry alerts (14/7/3/0 days), every business's plan, and plan payments.
  router.get('/admin/subscriptions', asyncHandler(async (req, res) => {
    res.set('Cache-Control', 'no-store');
    await expireSubscriptions(pool);
    const [alerts, { rows: businesses }, { rows: payments }] = await Promise.all([
      subscriptionAlerts(pool),
      pool.query(`SELECT b.id, b.name, b.plan, b.subscription_status, b.subscription_price_minor, b.subscription_currency,
                         b.subscription_started_on::text AS started, b.subscription_expires_on::text AS expires,
                         (b.subscription_expires_on - (now() AT TIME ZONE b.timezone)::date) AS days_left
                    FROM businesses b ORDER BY b.subscription_expires_on NULLS LAST, b.id`),
      pool.query(`SELECT p.*, p.period_start::text AS period_start, p.period_end::text AS period_end, b.name AS business
                    FROM subscription_payments p JOIN businesses b ON b.id = p.business_id ORDER BY p.id DESC LIMIT 100`),
    ]);
    res.render('admin/subscriptions', { alerts, businesses, payments, SUBSCRIPTION_LABELS, billingOn: billingReady(config), mode: config.payments?.paystack?.mode ?? null, keyHint: config.payments?.paystack?.keyHint ?? null, offeredCurrencies: payCurrencies(config), usdSwitch: Boolean(config.payments?.paystack?.currencies?.includes('USD')), liveBlocked: Boolean(config.payments?.paystackLiveBlocked), siteBase: config.publicBaseUrl ?? '', notice: typeof req.query.checked === 'string' ? `Checked at Paystack: ${req.query.checked}` : null, error: null });
  }));
  // Asks Paystack again about one payment (the same server-to-server check as the return page).
  router.post('/admin/subscriptions/payments/:reference/check', asyncHandler(async (req, res) => {
    let outcome;
    try { ({ outcome } = await verifyReference(pool, config, req.params.reference, 'Paystack verification (Super Admin check)')); }
    catch (err) { if (!(err instanceof BillingError)) throw err; outcome = err.message; }
    await audit(pool, req, { action: 'admin.subscription_payment_checked', details: { reference: req.params.reference, outcome } });
    res.redirect(`/admin/subscriptions?checked=${encodeURIComponent(outcome)}`);
  }));

  router.get('/admin/system', asyncHandler(async (req, res) => {
    const counts = [];
    for (const t of TABLE_ORDER) counts.push([t, (await pool.query(`SELECT count(*)::int AS n FROM ${t}`)).rows[0].n]);
    const [{ rows: [db] }, { rows: migrations }, { rows: last }] = await Promise.all([
      pool.query("SELECT pg_size_pretty(pg_database_size(current_database())) AS size, version() AS version"),
      pool.query('SELECT name, applied_at FROM schema_migrations ORDER BY name'),
      pool.query("SELECT a.created_at, u.email FROM audit_log a LEFT JOIN users u ON u.id = a.user_id WHERE a.action = 'admin.backup_downloaded' ORDER BY a.id DESC LIMIT 1"),
    ]);
    res.set('Cache-Control', 'no-store');
    // The database's plan expiry, from the infrastructure record (empty once it is on a paid plan).
    const { rows: [dbPlan] } = await pool.query("SELECT min(expires_on) AS expires_on FROM infra_services WHERE category = 'database' AND archived_at IS NULL");
    res.render('admin/system', { counts, db, migrations, lastBackup: last[0] ?? null, uncovered: await uncoveredTables(pool), dbExpiresAt: dbPlan?.expires_on ?? null, backups: await backupHealth(pool) });
  }));

  router.get('/admin/backup.json', asyncHandler(async (req, res) => sendBackup(pool, req, res, { via: 'signed in' })));

  // Capacity: how close the shared platform is to its limits, and which businesses use it most.
  router.get('/admin/capacity.json', asyncHandler(async (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json(await capacity(Number(req.query.minutes) || 15));
  }));
  // ---- Credentials (W6, docs/credential-encryption.md): counts, formats and key IDs only. Never a credential,
  // a ciphertext or a key. Changing runs (migrate, rollback, finalize, release) need the password again and are logged.
  const credentialPage = async (req, res, { result = null, error = null, status = 200 } = {}) => {
    res.set('Cache-Control', 'no-store');
    res.status(status).render('admin/credentials', { inv: await credentialInventory(pool, config), result, error, MODES: CREDENTIAL_MODES });
  };
  router.get('/admin/credentials', asyncHandler((req, res) => credentialPage(req, res)));
  router.post('/admin/credentials/run', asyncHandler(async (req, res) => {
    const mode = String(req.body.mode ?? '');
    if (!CREDENTIAL_MODES.includes(mode) || mode === 'inventory') return credentialPage(req, res, { error: 'Choose what to run.', status: 400 });
    if (!config.encryptionKey) return credentialPage(req, res, { error: 'SKYFLY_ENCRYPTION_KEY is not set on the server.', status: 409 });
    const changes = ['migrate', 'rollback', 'finalize'].includes(mode);
    if (changes && !(await confirmPassword(req))) return credentialPage(req, res, { error: 'Your password was not correct.', status: 403 });
    const result = mode === 'rollback' ? await rollbackCredentials(pool, config)
      : mode === 'finalize' ? await finalizeCredentials(pool, config)
        : await runCredentialMigration(pool, config, { mode, reviewedBy: req.session.userId });
    await audit(pool, req, { action: 'credentials.migration_run', details: { mode, counts: result.counts ?? null, reasons: result.reasons ?? null, blockers: result.blockers ?? null, ownership: result.ownership ?? null, quarantine: result.quarantine?.map((q) => ({ spec: q.spec, row: q.row_key, business: q.business_id, reason: q.reason })) ?? null } });
    return credentialPage(req, res, { result });
  }));
  router.post('/admin/credentials/release/:id', asyncHandler(async (req, res) => {
    if (!(await confirmPassword(req))) return credentialPage(req, res, { error: 'Your password was not correct.', status: 403 });
    const r = /^\d+$/.test(req.params.id) ? await releaseQuarantined(pool, req.params.id, req.session.userId) : null;
    if (!r) return credentialPage(req, res, { error: 'Only a credential quarantined because it appears under more than one business can be released.', status: 400 });
    await audit(pool, req, { action: 'credentials.quarantine_released', businessId: r.business_id, details: { spec: r.spec, rowKey: r.row_key, reason: r.reason } });
    return credentialPage(req, res, { result: { mode: 'release', counts: { released: 1 } } });
  }));
  router.get('/admin/capacity', asyncHandler(async (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.render('admin/capacity', { c: await capacity(Number(req.query.minutes) || 15) });
  }));
  async function capacity(minutes) {
    const window = [5, 15, 60].includes(minutes) ? minutes : 15;
    const report = load ? load.metrics.report(window) : null;
    const status = load ? load.status() : null;
    const [{ rows: [db] }, { rows: queues }, { rows: names }, { rows: usage }] = await Promise.all([
      pool.query(`SELECT current_setting('max_connections')::int AS max_connections,
                         (SELECT count(*)::int FROM pg_stat_activity WHERE datname = current_database()) AS connections,
                         pg_database_size(current_database()) AS bytes`),
      pool.query(`SELECT 'Google Sheet copies waiting' AS label, count(*)::int AS n, min(created_at) AS oldest FROM orders WHERE sheet_sync_status IN ('pending', 'failed') AND NOT is_test
                  UNION ALL SELECT 'Emails queued', count(*)::int, min(scheduled_for) FROM email_messages WHERE status = 'queued' AND scheduled_for <= now()`),
      pool.query('SELECT id::text, name FROM businesses'),
      pool.query(`SELECT b.id::text, b.name, b.max_landing_pages,
                         (SELECT count(*)::int FROM landing_pages lp WHERE lp.business_id = b.id AND lp.status <> 'archived') AS pages,
                         (SELECT count(*)::int FROM orders o WHERE o.business_id = b.id AND o.created_at > now() - interval '24 hours' AND NOT o.is_test) AS orders_24h,
                         (SELECT count(*)::int FROM products p WHERE p.business_id = b.id) AS products
                    FROM businesses b ORDER BY orders_24h DESC, b.name`),
    ]);
    const nameOf = new Map(names.map((n) => [n.id, n.name]));
    const rows = (report?.rows ?? []).map((r) => ({ ...r, name: nameOf.get(r.business) ?? (r.business === 'unknown' ? 'Unknown page' : r.business) }));
    // Plain verdicts with the measured reason.
    const advice = [];
    const poolMax = config.dbPoolMax ?? 10;
    if (report) {
      if (report.pool.waitingAvg > 0.5 || report.pool.timeouts > 0) advice.push({ level: 'act', text: `Requests waited for a database connection (average ${report.pool.waitingAvg} waiting, ${report.pool.timeouts} timed out). Upgrade the database plan and raise DB_POOL_MAX, or add caching.` });
      else if (report.pool.busyMax >= poolMax) advice.push({ level: 'watch', text: `All ${poolMax} database connections were in use at least once in the last ${window} minutes. Watch this; act if requests start waiting.` });
      if (report.cpuPercent > 70) advice.push({ level: 'act', text: `The server used ${report.cpuPercent}% of its CPU. Upgrade the web instance (more CPU) or add a second instance.` });
      if (report.eventLoopP99Ms > 250) advice.push({ level: 'act', text: `Requests waited up to ${report.eventLoopP99Ms} ms for the server's CPU. Upgrade the web instance or add a second instance.` });
      if (report.memoryMb > 400) advice.push({ level: 'watch', text: `The server uses ${report.memoryMb} MB of memory (Render's smallest instances have 512 MB).` });
      const busy = rows.filter((r) => r.busy > 0);
      if (busy.length) advice.push({ level: 'watch', text: `"Busy, try again" answers were given to: ${[...new Set(busy.map((r) => r.name))].join(', ')}. That business reached its fair share; other businesses were protected. If this happens often for real visitors, the platform needs more capacity.` });
      const slow = rows.filter((r) => r.requests >= 20 && typeof r.p95 === 'number' && r.p95 >= (r.kind === 'order' ? 2500 : 1000));
      if (slow.length) advice.push({ level: 'act', text: `Slow answers (95th percentile): ${slow.map((r) => `${r.name} ${r.kind} ${r.p95} ms`).join('; ')}.` });
    }
    if (db.connections > db.max_connections * 0.8) advice.push({ level: 'act', text: `The database has ${db.connections} of ${db.max_connections} connections open. Upgrade the database plan before adding web instances.` });
    for (const q of queues) {
      if (q.n > 0 && q.oldest && Date.now() - new Date(q.oldest).getTime() > 60 * 60 * 1000) advice.push({ level: 'watch', text: `${q.label}: ${q.n}, the oldest since ${new Date(q.oldest).toISOString().slice(0, 16).replace('T', ' ')} UTC.` });
    }
    if (!advice.length) advice.push({ level: 'ok', text: `No limit was reached in the last ${window} minutes.` });
    return { window, report: report && { ...report, rows }, status, db: { ...db, sizeMb: Math.round(db.bytes / 1048576) }, queues, usage, advice };
  }


  // ---- Skyfly's own domains (e.g. getskyfly.com): expiry, renewal, reminders and the connection to this server.
  // "Verified" facts come from the domain registry; the rest is what the owner typed in. No payment
  // details or registrar passwords are stored.
  const DOMAIN_NOTICES = { added: 'Domain added and the registry checked. The results are below.', saved: 'Saved.', checked: 'Registry checked again.' };
  const domainsPage = async (req, res, { error = null, status = 200, connection = null } = {}) => {
    const domains = (await listDomains(pool)).map((d) => ({ ...d, summary: domainSummary(d) }));
    const { rows: reminders } = await pool.query(
      `SELECT r.days_before, r.expires_on, r.status, r.detail, r.created_at, d.domain FROM platform_domain_reminders r
         JOIN platform_domains d ON d.id = r.domain_id ORDER BY r.id DESC LIMIT 20`);
    res.set('Cache-Control', 'no-store');
    res.status(status).render('admin/domains', {
      domains, reminders, error, connection, notice: DOMAIN_NOTICES[req.query.done] ?? null, reminderDays: REMINDER_DAYS,
      dashboardUrl: config.publicBaseUrl, aliases: config.dashboardAliases ?? [], emailReady: Boolean(config.notifyEmail?.apiKey && config.notifyEmail?.fromEmail),
    });
  };
  const loadDomain = async (id) => (await pool.query(`SELECT ${DOMAIN_COLUMNS} FROM platform_domains WHERE id = $1`, [id])).rows[0] ?? null;

  router.get('/admin/domains', asyncHandler((req, res) => domainsPage(req, res)));

  router.post('/admin/domains', asyncHandler(async (req, res) => {
    const domain = normalizeDomain(req.body.domain);
    if (!domain) return domainsPage(req, res, { error: 'Enter a domain name like getskyfly.com.', status: 400 });
    const { rows: [row] } = await pool.query('INSERT INTO platform_domains (domain) VALUES ($1) ON CONFLICT (domain) DO NOTHING RETURNING id', [domain]);
    if (!row) return domainsPage(req, res, { error: `${domain} is already listed.`, status: 409 });
    await refreshDomain(pool, row.id);
    await audit(pool, req, { action: 'admin.domain_added', entityType: 'platform_domain', entityId: row.id, details: { domain } });
    res.redirect('/admin/domains?done=added');
  }));

  router.post('/admin/domains/:id', asyncHandler(async (req, res) => {
    const d = await loadDomain(req.params.id);
    if (!d) return res.status(404).render('error', { message: 'Domain not found.' });
    const url = normalizeRegistrarUrl(req.body.registrar_url);
    if (url.error) return domainsPage(req, res, { error: url.error, status: 400 });
    const expires = String(req.body.manual_expires_on ?? '').trim();
    if (expires && !validDate(expires)) return domainsPage(req, res, { error: 'The expiry date must be a valid date.', status: 400 });
    const confirmed = String(req.body.manual_auto_renew_confirmed_on ?? '').trim();
    if (confirmed && !validDate(confirmed)) return domainsPage(req, res, { error: 'The "last checked" date must be a valid date.', status: 400 });
    const autoRenew = { on: true, off: false }[req.body.manual_auto_renew] ?? null;
    await pool.query(
      `UPDATE platform_domains SET registrar_name = $2, registrar_url = $3, manual_expires_on = $4, manual_auto_renew = $5,
              manual_auto_renew_confirmed_on = $6, notes = $7, updated_at = now() WHERE id = $1`,
      [d.id, String(req.body.registrar_name ?? '').trim().slice(0, 100) || null, url.value, expires || null, autoRenew,
        confirmed || null, String(req.body.notes ?? '').trim().slice(0, 1000) || null]);
    await audit(pool, req, { action: 'admin.domain_updated', entityType: 'platform_domain', entityId: d.id, details: { domain: d.domain, autoRenew } });
    res.redirect('/admin/domains?done=saved');
  }));

  router.post('/admin/domains/:id/check', asyncHandler(async (req, res) => {
    const d = await loadDomain(req.params.id);
    if (!d) return res.status(404).render('error', { message: 'Domain not found.' });
    await refreshDomain(pool, d.id);
    res.redirect('/admin/domains?done=checked');
  }));

  // Is the domain connected to this server? DNS → HTTPS → this Skyfly answers. Checked, never assumed.
  router.post('/admin/domains/:id/connection', asyncHandler(async (req, res) => {
    const d = await loadDomain(req.params.id);
    if (!d) return res.status(404).render('error', { message: 'Domain not found.' });
    const target = config.renderHost || config.dashboardHost;
    const steps = [];
    const dnsResult = await checkDomain(d.domain, target);
    steps.push({ ok: dnsResult.ok, text: `DNS: ${dnsResult.message}` });
    let https = false;
    try {
      const r = await fetch(`https://${d.domain}/healthz`, { redirect: 'manual', signal: AbortSignal.timeout(15000) });
      const body = await r.json().catch(() => null);
      https = r.status === 200 && body?.status === 'ok';
      steps.push({ ok: https, text: https ? `HTTPS: https://${d.domain}/healthz answered securely from Skyfly.` : `HTTPS: https://${d.domain}/healthz answered HTTP ${r.status}, not Skyfly's health check.` });
    } catch (err) {
      const cause = String(err?.cause?.code || err?.cause?.message || err?.message || '');
      steps.push({ ok: false, text: `HTTPS: no secure answer (${/CERT|SSL|TLS|certificate/i.test(cause) ? 'no valid certificate yet' : cause.slice(0, 80) || 'timeout'}). The domain must be added in Render → skyfly → Settings → Custom Domains.` });
    }
    const main = config.dashboardHost === d.domain;
    steps.push({ ok: main, text: main ? `Skyfly uses https://${d.domain} as its main address (PUBLIC_BASE_URL).` : `Skyfly's main address is still ${config.publicBaseUrl}. Set PUBLIC_BASE_URL=https://${d.domain} in Render only after DNS and HTTPS pass.` });
    domainsPage(req, res, { connection: { domain: d.domain, steps, at: new Date() } });
  }));

  // ---- Super Admins: who may sign in to this area. Granting or removing needs the acting Super Admin's
  // password again; the last Super Admin cannot be removed, and nobody removes themselves.
  const ADMIN_NOTICES = { granted: 'Super Admin access granted.', revoked: 'Super Admin access removed.', invite_revoked: 'Invitation cancelled; its link no longer works.' };
  const adminsPage = async (req, res, { error = null, status = 200, notice = null, link = null } = {}) => {
    const { rows: admins } = await pool.query('SELECT id, name, email, created_at, disabled_at FROM users WHERE is_platform_admin ORDER BY id');
    const { rows: invites } = await pool.query(
      `SELECT i.id, i.email, i.expires_at, u.email AS by_email FROM admin_invites i LEFT JOIN users u ON u.id = i.created_by
        WHERE i.accepted_at IS NULL AND i.revoked_at IS NULL AND i.expires_at > now() ORDER BY i.id DESC`);
    res.set('Cache-Control', 'no-store');
    res.status(status).render('admin/admins', { admins, invites, link, me: req.session.userId, error, notice: notice ?? ADMIN_NOTICES[req.query.done] ?? null });
  };
  const confirmPassword = async (req) => {
    const { rows: [me] } = await pool.query('SELECT password_hash FROM users WHERE id = $1', [req.session.userId]);
    return Boolean(me && (await verifyPassword(String(req.body.password || ''), me.password_hash)));
  };
  // ---- Infrastructure: the platform's own services, renewals and spending (entered by a Super Admin).
  // The registry's verified expiry date for each platform domain (read automatically every 12 hours).
  async function registryDates() {
    const out = {};
    for (const d of await listDomains(pool)) { const sum = domainSummary(d); if (sum.source === 'verified') out[d.domain] = sum.expiresOn; }
    return out;
  }
  // A payment problem alerts the Super Admins at once, not at the next scheduled run.
  const alertNow = () => remindInfra(pool, config).catch(() => null);
  const readService = (b) => {
    const errors = [];
    const name = String(b.name ?? '').trim().slice(0, 120);
    const provider = String(b.provider ?? '').trim().slice(0, 80);
    if (!name) errors.push('Name the service.');
    if (!provider) errors.push('Name the provider.');
    const priceText = String(b.price ?? '').replace(/[,\s₦$€£]/g, '');
    const price = priceText === '' ? null : Number(priceText);
    if (price !== null && (!Number.isFinite(price) || price < 0 || price > 1e9)) errors.push('Enter the price as a number.');
    const date = (k) => { const v = String(b[k] ?? '').trim(); if (v && !validDate(v)) errors.push(`${k.replace(/_/g, ' ')} must be a date.`); return v || null; };
    const url = String(b.manage_url ?? '').trim();
    if (url && !/^https:\/\/[^\s]+$/.test(url)) errors.push('The management link must start with https://');
    // Never store credentials here: refuse values that look like keys or passwords in the notes.
    const notes = String(b.notes ?? '').trim().slice(0, 1000);
    if (/\b(re_[A-Za-z0-9_]{10,}|sk_[A-Za-z0-9]{10,}|rnd_[A-Za-z0-9]{10,}|password\s*[:=])/i.test(notes)) errors.push('Do not put API keys or passwords in the notes. Keep them in Render → Environment or a password manager.');
    return {
      errors,
      v: {
        name, provider, category: CATEGORIES[b.category] ? b.category : 'other', plan: String(b.plan ?? '').trim().slice(0, 80) || null,
        price_minor: price === null ? null : Math.round(price * 100), currency: /^[A-Z]{3}$/.test(String(b.currency ?? '')) ? b.currency : 'USD',
        billing_frequency: FREQUENCIES[b.billing_frequency] ? b.billing_frequency : 'monthly', last_paid_on: date('last_paid_on'), next_payment_on: date('next_payment_on'), expires_on: date('expires_on'),
        auto_renew: b.auto_renew === 'yes' ? true : b.auto_renew === 'no' ? false : null, manage_url: url || null,
        payment_status: PAYMENT_STATUSES[b.payment_status] ? b.payment_status : 'unknown',
        payment_method_status: PAYMENT_METHODS[b.payment_method_status] ? b.payment_method_status : 'unknown', invoice_ref: String(b.invoice_ref ?? '').trim().slice(0, 120) || null, notes: notes || null,
      },
    };
  };
  const infraPage = async (req, res, { error = null, status = 200, values = null } = {}) => {
    const registry = await registryDates();
    const services = (await listServices(pool)).map((x) => ({ ...x, summary: serviceSummary(x, new Date(), { registryExpiresOn: registry[serviceDomain(x)] }), monthly: monthlyMinor(x) }));
    const { rows: renewals } = await pool.query(
      `SELECT r.*, s.name, u.email AS by_email FROM infra_service_renewals r JOIN infra_services s ON s.id = r.service_id
         LEFT JOIN users u ON u.id = r.created_by ORDER BY r.id DESC LIMIT 20`);
    const archived = await listServices(pool, { archived: true });
    const { rows: reminders } = await pool.query(
      'SELECT r.threshold, r.due_on, r.status, r.detail, r.created_at, s.name FROM infra_service_reminders r JOIN infra_services s ON s.id = r.service_id ORDER BY r.id DESC LIMIT 20');
    const domains = (await listDomains(pool)).map((d) => ({ domain: d.domain, ...domainSummary(d) }));
    res.status(status).render('admin/infrastructure', {
      services, archived, reminders, renewals, domains, totals: infraTotals(services), CATEGORIES, FREQUENCIES, PAYMENT_STATUSES, PAYMENT_METHODS, error, values,
      editId: /^\d+$/.test(String(req.query.edit ?? '')) ? Number(req.query.edit) : null,
      renewId: /^\d+$/.test(String(req.query.renew ?? '')) ? Number(req.query.renew) : null,
      notice: { saved: 'Saved.', archived: 'Archived (kept for the record).', restored: 'Restored.', renewed: 'Renewal recorded.', renewed_unconfirmed: 'Renewal recorded. The registry does not show the new expiry date yet, so it is marked "not confirmed by the registry" until it does (checked every 12 hours).' }[req.query.done] ?? null,
    });
  };
  router.get('/admin/infrastructure', asyncHandler((req, res) => infraPage(req, res)));
  router.post('/admin/infrastructure', asyncHandler(async (req, res) => {
    const { errors, v } = readService(req.body);
    if (errors.length) return infraPage(req, res, { error: errors.join(' '), status: 400, values: req.body });
    const { rows: [row] } = await pool.query(
      `INSERT INTO infra_services (name, provider, category, plan, price_minor, currency, billing_frequency, last_paid_on, next_payment_on, expires_on, auto_renew, manage_url, payment_status, invoice_ref, notes, created_by, updated_by, payment_method_status)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $16, $17) RETURNING id`,
      [v.name, v.provider, v.category, v.plan, v.price_minor, v.currency, v.billing_frequency, v.last_paid_on, v.next_payment_on, v.expires_on, v.auto_renew, v.manage_url, v.payment_status, v.invoice_ref, v.notes, req.session.userId, v.payment_method_status]);
    await audit(pool, req, { action: 'admin.infra_added', entityType: 'infra_service', entityId: row.id, details: { name: v.name, provider: v.provider, price: v.price_minor, currency: v.currency } });
    if (paymentProblem(v)) await alertNow();
    res.redirect('/admin/infrastructure?done=saved');
  }));
  router.post('/admin/infrastructure/:id', asyncHandler(async (req, res) => {
    if (!/^\d+$/.test(req.params.id)) return res.status(404).render('error', { message: 'Service not found.' });
    const { errors, v } = readService(req.body);
    if (errors.length) return infraPage(req, res, { error: errors.join(' '), status: 400, values: req.body });
    const { rows: [before] } = await pool.query('SELECT payment_status, payment_method_status, next_payment_on, price_minor FROM infra_services WHERE id = $1', [req.params.id]);
    if (!before) return res.status(404).render('error', { message: 'Service not found.' });
    await pool.query(
      `UPDATE infra_services SET name = $2, provider = $3, category = $4, plan = $5, price_minor = $6, currency = $7, billing_frequency = $8, last_paid_on = $9,
              next_payment_on = $10, expires_on = $11, auto_renew = $12, manage_url = $13, payment_status = $14, invoice_ref = $15, notes = $16, updated_by = $17,
              payment_method_status = $18, updated_at = now() WHERE id = $1`,
      [req.params.id, v.name, v.provider, v.category, v.plan, v.price_minor, v.currency, v.billing_frequency, v.last_paid_on, v.next_payment_on, v.expires_on, v.auto_renew, v.manage_url, v.payment_status, v.invoice_ref, v.notes, req.session.userId, v.payment_method_status]);
    await audit(pool, req, { action: 'admin.infra_updated', entityType: 'infra_service', entityId: req.params.id, details: { before, after: { payment_status: v.payment_status, payment_method_status: v.payment_method_status, next_payment_on: v.next_payment_on, price: v.price_minor } } });
    if (paymentProblem(v) && !paymentProblem(before)) await alertNow();
    res.redirect('/admin/infrastructure?done=saved');
  }));
  // Record a successful renewal or payment, with its evidence (invoice or receipt reference). It moves the
  // renewal date on. For a domain, the registry is compared and the renewal is never shown as confirmed
  // until the registry's own expiry date reaches the new date.
  router.post('/admin/infrastructure/:id/renewal', asyncHandler(async (req, res) => {
    if (!/^\d+$/.test(req.params.id)) return res.status(404).render('error', { message: 'Service not found.' });
    const { rows: [s] } = await pool.query('SELECT * FROM infra_services WHERE id = $1 AND archived_at IS NULL', [req.params.id]);
    if (!s) return res.status(404).render('error', { message: 'Service not found.' });
    const renewedOn = String(req.body.renewed_on ?? '').trim();
    const newDate = String(req.body.new_date ?? '').trim();
    const evidence = String(req.body.evidence ?? '').trim().slice(0, 200);
    const amountText = String(req.body.amount ?? '').replace(/[,\s₦$€£]/g, '');
    const amount = amountText === '' ? null : Number(amountText);
    const errors = [];
    if (!validDate(renewedOn)) errors.push('Enter the date of the payment or renewal.');
    else if (renewedOn > new Date().toISOString().slice(0, 10)) errors.push('The payment date cannot be in the future.');
    if (!validDate(newDate)) errors.push('Enter the next renewal or expiry date.');
    else if (validDate(renewedOn) && newDate <= renewedOn) errors.push('The next date must be after the payment date.');
    if (evidence.length < 3) errors.push('Enter the evidence: the invoice, receipt or order number from the provider.');
    if (amount !== null && (!Number.isFinite(amount) || amount < 0 || amount > 1e9)) errors.push('Enter the amount as a number.');
    if (errors.length) return infraPage({ ...req, query: { renew: req.params.id } }, res, { error: errors.join(' '), status: 400 });
    const usesExpiry = Boolean(s.expires_on) || s.category === 'domain';
    const previous = usesExpiry ? s.expires_on : s.next_payment_on;
    const registry = (await registryDates())[serviceDomain(s)] ?? null;
    await pool.query(
      `INSERT INTO infra_service_renewals (service_id, renewed_on, previous_date, new_date, amount_minor, currency, evidence, registry_expires_on, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [s.id, renewedOn, previous, newDate, amount === null ? null : Math.round(amount * 100), s.currency, evidence, registry, req.session.userId]);
    await pool.query(
      `UPDATE infra_services SET last_paid_on = $2, ${usesExpiry ? 'expires_on' : 'next_payment_on'} = $3, payment_status = 'paid', invoice_ref = $4,
              payment_method_status = CASE WHEN payment_method_status IN ('failed', 'expired', 'missing') THEN 'on_file' ELSE payment_method_status END,
              updated_by = $5, updated_at = now() WHERE id = $1`,
      [s.id, renewedOn, newDate, evidence, req.session.userId]);
    const confirmed = serviceDomain(s) ? Boolean(registry && registry >= newDate) : null;
    await audit(pool, req, { action: 'admin.infra_renewal_recorded', entityType: 'infra_service', entityId: s.id, details: { name: s.name, renewed_on: renewedOn, previous_date: previous, new_date: newDate, amount: amount === null ? null : Math.round(amount * 100), registry_expires_on: registry, registry_confirmed: confirmed } });
    res.redirect(`/admin/infrastructure?done=${confirmed === false ? 'renewed_unconfirmed' : 'renewed'}`);
  }));
  router.post('/admin/infrastructure/:id/:action(archive|restore)', asyncHandler(async (req, res) => {
    if (!/^\d+$/.test(req.params.id)) return res.status(404).render('error', { message: 'Service not found.' });
    await pool.query(`UPDATE infra_services SET archived_at = ${req.params.action === 'archive' ? 'now()' : 'NULL'}, updated_at = now() WHERE id = $1`, [req.params.id]);
    await audit(pool, req, { action: `admin.infra_${req.params.action}d`, entityType: 'infra_service', entityId: req.params.id });
    res.redirect(`/admin/infrastructure?done=${req.params.action}d`);
  }));

  // ---- Account requests (data export / deletion) sent by users from their Account page.
  router.post('/admin/account-requests/:id/:action(done|declined)', asyncHandler(async (req, res) => {
    if (!(await confirmPassword(req))) return accountsPage(req, res, { error: 'Your password was not correct.', status: 403 });
    if (!/^\d+$/.test(req.params.id)) return accountsPage(req, res, { error: 'Request not found.', status: 404 });
    const response = String(req.body.response ?? '').trim().slice(0, 500) || null;
    const { rowCount } = await pool.query("UPDATE account_requests SET status = $2, response = $3, handled_by = $4, handled_at = now() WHERE id = $1 AND status = 'open'",
      [req.params.id, req.params.action, response, req.session.userId]);
    if (!rowCount) return accountsPage(req, res, { error: 'That request is not open.', status: 400 });
    await audit(pool, req, { action: `admin.account_request_${req.params.action}`, entityType: 'account_request', entityId: req.params.id, details: { response } });
    res.redirect('/admin/accounts?done=request');
  }));

  // ---- Accounts: find any account; disable it (signs it out everywhere, blocks sign-in) or reactivate it.
  // Needs the acting Super Admin's password; recorded in the audit log. Business data is never touched.
  const ACCOUNT_NOTICES = { request: 'Request updated.', disabled: 'Account disabled. It is signed out everywhere and cannot sign in.', enabled: 'Account reactivated. The person can sign in again.' };
  const accountsPage = async (req, res, { error = null, status = 200 } = {}) => {
    const q = String(req.query.q ?? req.body?.q ?? '').trim().slice(0, 200);
    const { rows: accounts } = await pool.query(
      `SELECT u.id, u.name, u.email, u.is_platform_admin, u.created_at, u.disabled_at, u.disabled_reason, u.terms_accepted_at, u.terms_version,
              d.email AS disabled_by_email,
              (SELECT string_agg(b.name || ' (' || m.role || ')', ', ' ORDER BY b.name) FROM business_members m JOIN businesses b ON b.id = m.business_id WHERE m.user_id = u.id) AS businesses
         FROM users u LEFT JOIN users d ON d.id = u.disabled_by
        WHERE u.email NOT LIKE $1 AND ($2 = '' OR u.email ILIKE '%' || $2 || '%' OR u.name ILIKE '%' || $2 || '%')
        ORDER BY u.disabled_at IS NULL, u.created_at DESC LIMIT 100`, [E2E_EMAIL_LIKE, q]);
    const { rows: requests } = await pool.query(
      `SELECT r.id, r.kind, r.note, r.created_at, u.id AS user_id, u.email, u.name,
              (SELECT string_agg(b.name || ' (' || m.role || ')', ', ' ORDER BY b.name) FROM business_members m JOIN businesses b ON b.id = m.business_id WHERE m.user_id = u.id) AS businesses
         FROM account_requests r JOIN users u ON u.id = r.user_id WHERE r.status = 'open' ORDER BY r.id`);
    res.status(status).render('admin/accounts', { accounts, requests, q, me: req.session.userId, error, notice: ACCOUNT_NOTICES[req.query.done] ?? null });
  };
  router.get('/admin/accounts', asyncHandler((req, res) => accountsPage(req, res)));
  router.post('/admin/accounts/:userId/disable', asyncHandler(async (req, res) => {
    if (!(await confirmPassword(req))) return accountsPage(req, res, { error: 'Your password was not correct.', status: 403 });
    const id = /^\d+$/.test(req.params.userId) ? Number(req.params.userId) : 0;
    if (id === Number(req.session.userId)) return accountsPage(req, res, { error: 'You cannot disable your own account.', status: 400 });
    const reason = String(req.body.reason ?? '').trim().slice(0, 300);
    if (!reason) return accountsPage(req, res, { error: 'Give a short reason (kept in the audit log and shown to other Super Admins).', status: 400 });
    // A Super Admin can be disabled only while another active Super Admin remains.
    const { rowCount } = await pool.query(
      `UPDATE users SET disabled_at = now(), disabled_reason = $2, disabled_by = $3
        WHERE id = $1 AND disabled_at IS NULL AND email NOT LIKE $4
          AND (NOT is_platform_admin OR (SELECT count(*) FROM users WHERE is_platform_admin AND disabled_at IS NULL AND id <> $1) > 0)`,
      [id, reason, req.session.userId, E2E_EMAIL_LIKE]);
    if (!rowCount) return accountsPage(req, res, { error: 'That account was not found, is already disabled, or is the last active Super Admin.', status: 400 });
    await pool.query("DELETE FROM user_sessions WHERE sess->>'userId' = $1", [String(id)]);
    await revokeMobileSessions(pool, id, { reason: 'account disabled' });
    await audit(pool, req, { action: 'admin.account_disabled', entityType: 'user', entityId: id, details: { reason } });
    res.redirect('/admin/accounts?done=disabled');
  }));
  router.post('/admin/accounts/:userId/enable', asyncHandler(async (req, res) => {
    if (!(await confirmPassword(req))) return accountsPage(req, res, { error: 'Your password was not correct.', status: 403 });
    const id = /^\d+$/.test(req.params.userId) ? Number(req.params.userId) : 0;
    const { rowCount } = await pool.query('UPDATE users SET disabled_at = NULL, disabled_reason = NULL, disabled_by = NULL WHERE id = $1 AND disabled_at IS NOT NULL', [id]);
    if (!rowCount) return accountsPage(req, res, { error: 'That account was not found or is not disabled.', status: 400 });
    await audit(pool, req, { action: 'admin.account_reactivated', entityType: 'user', entityId: id });
    res.redirect('/admin/accounts?done=enabled');
  }));

  router.get('/admin/admins', asyncHandler((req, res) => adminsPage(req, res)));
  router.post('/admin/admins', asyncHandler(async (req, res) => {
    if (!(await confirmPassword(req))) return adminsPage(req, res, { error: 'Your password was not correct.', status: 403 });
    const email = String(req.body.email || '').trim().toLowerCase();
    const { rows: [u] } = await pool.query('SELECT id, is_platform_admin FROM users WHERE email = $1 AND email NOT LIKE $2', [email, E2E_EMAIL_LIKE]);
    if (!u) return adminsPage(req, res, { error: 'No Skyfly account uses that email. The person must have an account first.', status: 404 });
    if (!u.is_platform_admin) {
      await pool.query('UPDATE users SET is_platform_admin = true WHERE id = $1', [u.id]);
      await audit(pool, req, { action: 'admin.access_granted', entityType: 'user', entityId: u.id, details: { email } });
    }
    res.redirect('/admin/admins?done=granted');
  }));
  // A NEW, admin-only account (no business), by a one-time link: a separate Super Admin identity.
  router.post('/admin/admins/invite', asyncHandler(async (req, res) => {
    if (!(await confirmPassword(req))) return adminsPage(req, res, { error: 'Your password was not correct.', status: 403 });
    const email = String(req.body.email || '').trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 200) return adminsPage(req, res, { error: 'Enter a valid email address.', status: 400 });
    const { rows: [existing] } = await pool.query('SELECT id FROM users WHERE email = $1', [email]);
    if (existing) return adminsPage(req, res, { error: 'That email already has a Skyfly account. Use "Give an existing account Super Admin access" instead.', status: 409 });
    await pool.query('UPDATE admin_invites SET revoked_at = now() WHERE lower(email) = $1 AND accepted_at IS NULL AND revoked_at IS NULL', [email]);
    const token = randomBytes(32).toString('base64url');
    const { rows: [inv] } = await pool.query(
      "INSERT INTO admin_invites (email, token_hash, created_by, expires_at) VALUES ($1, $2, $3, now() + interval '48 hours') RETURNING id",
      [email, createHash('sha256').update(token).digest('hex'), req.session.userId]);
    const base = config.publicBaseUrl || `${req.protocol}://${req.get('host')}`;
    const link = `${base}/admin-invite/${token}`;
    await audit(pool, req, { action: 'admin.invite_created', entityType: 'admin_invite', entityId: inv.id, details: { email } });
    if (config.notifyEmail) {
      const sender = config.notifyEmail;
      try {
        await sendEmail({ provider: sender.provider, apiKey: sender.apiKey, baseOverride: config.emailApiBase || null }, {
          to: email, fromEmail: sender.fromEmail, fromName: sender.fromName || 'Skyfly', replyTo: null, headers: {}, idempotencyKey: `admin-invite:${inv.id}`,
          subject: 'Your Skyfly Super Admin account',
          text: `You were invited to administer the Skyfly platform. Create your Super Admin account (the link works once, for 48 hours):\n\n${link}\n\nIf you did not expect this, ignore this email.`,
          html: `<p>You were invited to administer the Skyfly platform.</p><p><a href="${link}">Create your Super Admin account</a> (the link works once, for 48 hours).</p><p>If you did not expect this, ignore this email.</p>`,
        });
        return adminsPage(req, res, { notice: `Invitation emailed to ${email} (valid 48 hours).` });
      } catch (err) {
        return adminsPage(req, res, { notice: `The email could not be sent (${String(err.message).slice(0, 80)}). Send this link to ${email} personally (works once, 48 hours, shown once):`, link });
      }
    }
    return adminsPage(req, res, { notice: `Super Admin invitation for ${email}. Send this link to them personally (works once, 48 hours, shown once):`, link });
  }));
  router.post('/admin/admins/invites/:inviteId/revoke', asyncHandler(async (req, res) => {
    if (!/^\d+$/.test(req.params.inviteId)) return adminsPage(req, res, { error: 'Invitation not found.', status: 404 });
    await pool.query('UPDATE admin_invites SET revoked_at = now() WHERE id = $1 AND accepted_at IS NULL AND revoked_at IS NULL', [req.params.inviteId]);
    await audit(pool, req, { action: 'admin.invite_revoked', entityType: 'admin_invite', entityId: req.params.inviteId });
    res.redirect('/admin/admins?done=invite_revoked');
  }));
  router.post('/admin/admins/:userId/revoke', asyncHandler(async (req, res) => {
    if (!(await confirmPassword(req))) return adminsPage(req, res, { error: 'Your password was not correct.', status: 403 });
    const id = Number(req.params.userId);
    if (!Number.isInteger(id) || id === req.session.userId) return adminsPage(req, res, { error: 'You cannot remove your own Super Admin access.', status: 400 });
    const { rows: [many] } = await pool.query('SELECT count(DISTINCT business_id)::int AS n FROM business_members WHERE user_id = $1', [id]);
    if (many.n > 1) return adminsPage(req, res, { error: `That account still belongs to ${many.n} businesses. Only a Super Admin may belong to several: hand them over to their own owners first (business page → Invite, then "Remove from this business").`, status: 400 });
    const { rowCount } = await pool.query(
      'UPDATE users SET is_platform_admin = false WHERE id = $1 AND is_platform_admin AND (SELECT count(*) FROM users WHERE is_platform_admin) > 1', [id]);
    if (!rowCount) return adminsPage(req, res, { error: 'That account is not a Super Admin, or it is the last one.', status: 400 });
    await audit(pool, req, { action: 'admin.access_revoked', entityType: 'user', entityId: id });
    res.redirect('/admin/admins?done=revoked');
  }));

  // Platform settings page: one renderer for every outcome, so the page always shows the same parts (approval,
  // launch checks, test links) and, under "New clients", the value the database holds now and the last save.
  const settingsPage = async (res, { status = 200, notice = null, error = null, newTestLink = null } = {}) => {
    const { rows: [saved] } = await pool.query(`SELECT a.created_at, a.details->>'clientSignup' AS client_signup, u.email
      FROM audit_log a LEFT JOIN users u ON u.id = a.user_id WHERE a.action = 'admin.settings_updated' ORDER BY a.id DESC LIMIT 1`);
    res.set('Cache-Control', 'no-store');
    return res.status(status).render('admin/settings', { settings: await platformSettings(pool), notice, error, signupNeedsSender: signupNeedsSender(config),
      signupBlockers: signupBlockers(config), launch: launchState(), testLinks: await recentTestLinks(pool), newTestLink,
      approvalRequired: Boolean(config.requireRegistrationApproval), lastSave: saved ?? null, MAX_TRIAL_DAYS, TRIAL, CLOUDY_DAILY_DEFAULTS });
  };
  router.get('/admin/settings', asyncHandler(async (req, res) => {
    const notices = { revoked: 'Test registration link revoked.', not_revoked: 'That link could not be revoked (already used, expired or revoked).', reg_opened: 'Public registration is open.', reg_closed: 'Public registration is closed.' };
    const error = req.query.done === 'reg_refused' ? `Public registration was not opened. ${String(req.query.why ?? '').slice(0, 300)}` : null;
    return settingsPage(res, { error, notice: error ? null : req.query.done ? notices[req.query.done] ?? 'Saved.' : null });
  }));

  // One-time test registration link (see services/signupTestLinks.js). Shown once, never stored in clear.
  router.post('/admin/signup-test-link', asyncHandler(async (req, res) => {
    const token = await createTestLink(pool, req);
    return settingsPage(res, { newTestLink: { url: `${config.publicBaseUrl || ''}/signup?test=${token}`, hours: TEST_LINK_HOURS } });
  }));
  router.post('/admin/signup-test-link/:id/revoke', asyncHandler(async (req, res) => {
    const id = Number(req.params.id);
    const done = Number.isInteger(id) && id > 0 && await revokeTestLink(pool, id, req);
    res.redirect(`/admin/settings?done=${done ? 'revoked' : 'not_revoked'}`);
  }));
  // Opening public registration is a separate, deliberate step (production): only when email confirmation and
  // the bot check work, with "New clients" set to open, and with the owner confirming the production test.
  router.post('/admin/registration', asyncHandler(async (req, res) => {
    if (req.body.action === 'close') {
      await savePlatformSetting(pool, 'public_registration_approved', null);
      await audit(pool, req, { action: 'admin.public_registration_closed' });
      return res.redirect('/admin/settings?done=reg_closed');
    }
    const st = await platformSettings(pool);
    const problem = signupBlockers(config).length ? `Set up first: ${signupBlockers(config).join('; ')}.`
      : st.clientSignup !== 'open' ? 'Set "New clients" to "Anyone may sign up" and save first.'
      : req.body.confirm !== 'yes' ? 'Tick the box to confirm the production registration test was completed and reviewed.' : null;
    if (problem) return res.redirect(`/admin/settings?done=reg_refused&why=${encodeURIComponent(problem)}`);
    await savePlatformSetting(pool, 'public_registration_approved', { at: new Date().toISOString(), by: req.session.userId });
    await audit(pool, req, { action: 'admin.public_registration_opened' });
    res.redirect('/admin/settings?done=reg_opened');
  }));
  router.post('/admin/launch-checks', asyncHandler(async (req, res) => {
    await runLaunchChecks(pool, config);
    await audit(pool, req, { action: 'admin.launch_checks_run' });
    res.redirect('/admin/settings?done=1');
  }));
  router.post('/admin/settings', asyncHandler(async (req, res) => {
    const trialDays = Number(req.body.trial_days);
    if (!Number.isInteger(trialDays) || trialDays < 0 || trialDays > MAX_TRIAL_DAYS) {
      return settingsPage(res, { status: 400, error: `Trial days must be a whole number from 0 to ${MAX_TRIAL_DAYS}. Nothing was saved.` });
    }
    const signup = req.body.client_signup === 'open' ? 'open' : 'invite_only';
    if (signup === 'open' && signupBlockers(config).length) {
      return settingsPage(res, { status: 400, error: `Public registration stays closed until Skyfly can send verification emails and check for bots. Missing on Render: ${signupBlockers(config).join('; ')}. Nothing was saved.` });
    }
    // Plan entitlements: blank = no plan-specific limit. Everything is checked before anything is saved.
    const limits = {};
    // The free trial has its own limits ("trial"), used while a business is on its free trial.
    for (const plan of [TRIAL, ...Object.keys(PLANS)]) {
      limits[plan] = {};
      for (const key of LIMIT_KEYS) {
        const raw = String(req.body[`limit_${plan}_${key}`] ?? '').trim();
        if (raw === '') continue;
        const n = Number(raw);
        if (!Number.isInteger(n) || n < 0 || n > 1000) {
          return settingsPage(res, { status: 400, error: 'Plan limits must be whole numbers from 0 to 1000 (or blank). Nothing was saved.' });
        }
        limits[plan][key] = n;
      }
    }
    // All or nothing, with the audit entry in the same transaction.
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const wasApproved = (await platformSettings(client)).registrationApproved;
      await savePlatformSetting(client, 'client_signup', signup);
      // Back to invitation only also withdraws any approval to open registration (it must be given again).
      if (signup === 'invite_only' && wasApproved) {
        await savePlatformSetting(client, 'public_registration_approved', null);
        await audit(client, req, { action: 'admin.public_registration_closed' });
      }
      await savePlatformSetting(client, 'trial_days', trialDays);
      await savePlatformSetting(client, 'renewal_instructions', String(req.body.renewal_instructions ?? '').trim().slice(0, 2000));
      await savePlatformSetting(client, 'plan_limits', limits);
      await audit(client, req, { action: 'admin.settings_updated', details: { clientSignup: signup, trialDays, planLimits: limits } });
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
    res.redirect('/admin/settings?done=1');
  }));

  // ---- Google key: the platform's service account for Google Sheets (uploaded as the downloaded file).
  const GOOGLE_NOTICES = { uploaded: 'Key file saved (encrypted) and checked. The results are below.', checked: 'Checked again.', sheet: 'Laroseorders saved for Larose (read-only, not the default). The results are below.' };
  const googlePage = async (req, res, { error = null, status = 200 } = {}) => {
    const stored = await storedGoogleKey(pool, config.encryptionKey).catch(() => null);
    res.set('Cache-Control', 'no-store');
    res.status(status).render('admin/google', {
      status: googleStatus, email: googleAccountEmail(), stored, error, notice: GOOGLE_NOTICES[req.query.done] ?? null, canStore: Boolean(config.encryptionKey),
      setup: req.session.googleSetup ?? null,
    });
  };
  router.get('/admin/google', asyncHandler((req, res) => googlePage(req, res)));

  router.post('/admin/google', (req, res, next) => keyUpload.single('file')(req, res, (err) => {
    if (err) { req.uploadError = 'The file could not be read. Choose the .json key file Google downloaded (about 2 KB).'; req.body = req.body || {}; }
    requireCsrf(req, res, next);
  }), asyncHandler(async (req, res) => {
    if (req.uploadError) return googlePage(req, res, { error: req.uploadError, status: 400 });
    if (!config.encryptionKey) return googlePage(req, res, { error: 'SKYFLY_ENCRYPTION_KEY is not set on the server, so the key cannot be stored safely.', status: 400 });
    // The downloaded file, or its contents pasted (for phones where choosing a file is awkward).
    const text = req.file?.buffer?.toString('utf8') || String(req.body.key_text ?? '').slice(0, 20000);
    if (!text.trim()) return googlePage(req, res, { error: 'Choose the .json key file Google downloaded when you created the key, or paste its whole contents.', status: 400 });
    const sheetLink = String(req.body.larose_sheet ?? '').trim();
    const sheetId = sheetLink ? (sheetLink.match(SPREADSHEET_ID_RE)?.[1] ?? (/^[A-Za-z0-9_-]{30,100}$/.test(sheetLink) ? sheetLink : null)) : null;
    if (sheetLink && !sheetId) return googlePage(req, res, { error: 'The Laroseorders link must be a Google Sheets link (https://docs.google.com/spreadsheets/d/…) or its ID.', status: 400 });
    const { account, problem } = readServiceAccount(text);
    if (!account) return googlePage(req, res, { error: `This file cannot be used: ${problem}.`, status: 400 });
    await saveGoogleKey(pool, config.encryptionKey, text);
    const r = await useServiceAccount(account, 'key file uploaded in Platform admin');
    console.log(`Google Sheets API: key file uploaded in Platform admin; service account of project ${r.project}; sign-in ${r.auth}; Sheets API ${r.sheetsApi}`);
    // Spreadsheets saved before the key worked are checked now (read-only; waiting orders stay held).
    if (r.auth === 'ok') await recheckGoogleConnections(pool, config.encryptionKey);
    await audit(pool, req, { action: 'admin.google_key_uploaded', details: { project: r.project, email: account.client_email, auth: r.auth, sheetsApi: r.sheetsApi } });
    // Optional, same step: connect Laroseorders to Larose (read-only check, NOT the default, so nothing
    // is copied) and compare the waiting orders with it by order ID. Nothing is written or sent.
    if (sheetId && r.auth === 'ok') req.session.googleSetup = await connectLarose(req, sheetId);
    res.redirect('/admin/google?done=uploaded');
  }));

  async function connectLarose(req, sheetId) {
    const { rows: [b] } = await pool.query("SELECT id FROM businesses WHERE slug = 'larose-nigeria'");
    if (!b) return { error: 'The Larose business was not found.' };
    const apiUrl = `gsheets:${sheetId}`;
    let { rows: [c] } = await pool.query('SELECT id FROM sheet_connections WHERE business_id = $1 AND api_url_hash = $2', [b.id, urlHash(apiUrl)]);
    if (!c) {
      const id = await addConnection(pool, config.encryptionKey, b.id, {
        name: 'Laroseorders', apiUrl, tab: SKYFLY_TAB, spreadsheetUrl: `https://docs.google.com/spreadsheets/d/${sheetId}/edit`, makeDefault: false });
      c = { id };
      await audit(pool, req, { action: 'google_sheets.connected', businessId: b.id, entityType: 'sheet_connection', entityId: id, details: { name: 'Laroseorders', default: false } });
    }
    const conn = await loadConnection(pool, config.encryptionKey, b.id, c.id);
    const { status, detail } = await checkConnection(pool, conn);
    if (status !== 'ok') return { connectionId: c.id, check: status, detail };
    try {
      const cmp = await reconcileWaiting(pool, conn);
      return { connectionId: c.id, check: status, detail, waiting: cmp.waiting, present: cmp.present.length, missing: cmp.missing.length, tests: cmp.tests, title: cmp.title, isDefault: cmp.isDefault };
    } catch (err) {
      return { connectionId: c.id, check: status, detail, error: `Comparison failed: ${err.message}` };
    }
  }

  // The Laroseorders link alone, with the key already saved (read-only, not the default).
  router.post('/admin/google/larose-sheet', asyncHandler(async (req, res) => {
    const link = String(req.body.larose_sheet ?? '').trim();
    const sheetId = link.match(SPREADSHEET_ID_RE)?.[1] ?? (/^[A-Za-z0-9_-]{30,100}$/.test(link) ? link : null);
    if (!sheetId) return googlePage(req, res, { error: 'Paste the Laroseorders link (https://docs.google.com/spreadsheets/d/…) or its ID.', status: 400 });
    if (!googleStatus.configured) return googlePage(req, res, { error: 'Upload the key file first.', status: 400 });
    req.session.googleSetup = await connectLarose(req, sheetId);
    res.redirect('/admin/google?done=sheet');
  }));

  router.post('/admin/google/check', asyncHandler(async (req, res) => {
    if (googleStatus.configured) {
      Object.assign(googleStatus, await googleSelfCheck());
      console.log(`Google Sheets API: checked again; sign-in ${googleStatus.auth}; Sheets API ${googleStatus.sheetsApi}`);
      if (googleStatus.auth === 'ok') {
        await recheckGoogleConnections(pool, config.encryptionKey);
        await compareHeldGoogleConnections(pool, config.encryptionKey);
      }
    }
    res.redirect('/admin/google?done=checked');
  }));

  return router;
}
