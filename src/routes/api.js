// /api/v1: the JSON API used by the Skyfly mobile app. Additive: the website is unchanged, and the whole API
// answers 404 unless MOBILE_API_ENABLED=yes. It reuses Skyfly's own services and the SAME access rules as the
// website:
//   - sign-in with email and password (same attempt limits, disabled accounts refused, email must be verified
//     when Skyfly can send verification emails); per-device tokens (see services/mobileAuth.js);
//   - every business route goes through workspaceAccess() WITHOUT Super Admin access (the app never has
//     platform-admin powers), the role permissions (can()), and the subscription gate (402 when expired/locked);
//   - another business's IDs answer 404, exactly like the website.
// The app shows plan status but never sells a plan (payment stays on the website).
import express, { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { verifyPassword } from '../lib/passwords.js';
import { tooMany, record, clear } from '../lib/authThrottle.js';
import { audit } from '../lib/audit.js';
import { PLANS } from '../lib/plans.js';
import { STATUS_VALUES, STATUS_LABELS, SALES_DEFINITIONS } from '../lib/statuses.js';
import { workspaceAccess, subscriptionState, can } from '../services/tenancy.js';
import { needsVerification } from '../services/emailVerification.js';
import { connectorStatuses, pendingWork, direct, AGENTS } from '../services/director.js';
import { CloudyError, cloudyReady } from '../services/cloudy.js';
import { cancelIneligible } from '../services/emailAutomation.js';
import { brandingFor, logoOf } from '../services/branding.js';
import {
  MobileAuthError, createMobileSession, refreshMobileSession, mobileUser, revokeMobileSessions, listMobileSessions, validPushToken,
} from '../services/mobileAuth.js';

export const API_VERSION = 1;
const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const fail = (res, status, error, message) => res.status(status).json({ error, message });
// audit() reads req.session.userId; API requests carry the user on req.user instead.
const who = (req) => ({ ...req, session: { userId: req.user?.id ?? null }, ip: req.ip, get: (h) => req.get(h) });

export function apiRoutes({ pool, config }) {
  const router = Router();
  router.use((req, res, next) => (config.mobileApi ? next() : fail(res, 404, 'not_found', 'Not found.')));
  router.use((req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });
  router.use(express.json({ limit: '32kb' }));
  router.use('/auth', rateLimit({
    // Token renewal is not limited per address: refresh tokens are 256-bit random values (not guessable), and many
    // phones behind one mobile-network address renew every 15 minutes.
    windowMs: 15 * 60 * 1000, limit: config.authIpLimit ?? 20, skip: (req) => req.method !== 'POST' || req.path === '/refresh',
    handler: (req, res) => fail(res, 429, 'rate_limited', 'Too many attempts. Try again in 15 minutes.'),
  }));

  router.get('/', (req, res) => res.json({ api: 'skyfly', version: API_VERSION }));

  // ---- Sign-in
  router.post('/auth/login', wrap(async (req, res) => {
    const email = String(req.body?.email ?? '').trim().toLowerCase();
    const password = String(req.body?.password ?? '');
    if (config.authThrottle && await tooMany(pool, 'login_failed', email)) {
      await audit(pool, { session: {}, ip: req.ip }, { action: 'login.throttled', details: { email, via: 'app' } });
      return fail(res, 429, 'rate_limited', 'Too many failed sign-in attempts for this email. Wait 15 minutes, or reset your password on the website.');
    }
    const { rows: [u] } = await pool.query('SELECT id, name, email, password_hash, disabled_at, email_verified_at, must_verify FROM users WHERE email = $1', [email]);
    if (!u || !(await verifyPassword(password, u.password_hash))) {
      if (config.authThrottle) await record(pool, 'login_failed', email);
      await audit(pool, { session: {}, ip: req.ip }, { action: 'login.failed', details: { email, via: 'app' } });
      return fail(res, 401, 'invalid_credentials', 'Invalid email or password.');
    }
    if (config.authThrottle) await clear(pool, 'login_failed', email);
    if (u.disabled_at) return fail(res, 403, 'account_disabled', 'This account has been disabled. Contact Skyfly support.');
    if (needsVerification(config, u)) return fail(res, 403, 'email_not_verified', 'Confirm your email address first (see the link we sent you), then sign in.');
    const tokens = await createMobileSession(pool, { userId: u.id, deviceName: req.body?.device_name, platform: req.body?.platform });
    await audit(pool, { session: { userId: u.id }, ip: req.ip }, { action: 'login.succeeded', details: { via: 'app', device: tokens.session_id } });
    res.json({ ...tokens, user: { id: Number(u.id), name: u.name, email: u.email } });
  }));

  router.post('/auth/refresh', wrap(async (req, res) => {
    try { res.json(await refreshMobileSession(pool, req.body?.refresh_token)); }
    catch (err) { if (err instanceof MobileAuthError) return fail(res, err.status, err.code, err.message); throw err; }
  }));

  // ---- Everything below needs an access token.
  const authed = wrap(async (req, res, next) => {
    const m = /^Bearer\s+(\S+)$/.exec(req.get('authorization') ?? '');
    const user = m ? await mobileUser(pool, m[1]) : null;
    if (!user) return fail(res, 401, 'unauthorized', 'Sign in again.');
    if (needsVerification(config, user)) return fail(res, 403, 'email_not_verified', 'Confirm your email address first.');
    req.user = user;
    next();
  });

  router.post('/auth/logout', authed, wrap(async (req, res) => {
    await pool.query("UPDATE mobile_sessions SET revoked_at = now(), revoked_reason = 'signed out' WHERE id = $1", [req.user.session_id]);
    res.json({ ok: true });
  }));

  router.get('/me', authed, wrap(async (req, res) => {
    const { rows } = await pool.query(
      `SELECT b.id, b.name, b.currency, m.role, b.subscription_status, b.subscription_expires_on::text AS expires_on
         FROM business_members m JOIN businesses b ON b.id = m.business_id WHERE m.user_id = $1 ORDER BY b.name`, [req.user.id]);
    const businesses = await Promise.all(rows.map(async (b) => ({ ...b, id: Number(b.id), branding: await brandingFor(pool, b.id) })));
    res.json({ user: { id: Number(req.user.id), name: req.user.name, email: req.user.email }, businesses });
  }));

  router.get('/me/devices', authed, wrap(async (req, res) => {
    const devices = (await listMobileSessions(pool, req.user.id)).map((d) => ({ ...d, id: Number(d.id), current: Number(d.id) === Number(req.user.session_id) }));
    res.json({ devices });
  }));
  router.delete('/me/devices/:id', authed, wrap(async (req, res) => {
    const { rowCount } = await pool.query(
      "UPDATE mobile_sessions SET revoked_at = now(), revoked_reason = 'signed out remotely' WHERE id = $1 AND user_id = $2 AND revoked_at IS NULL",
      [/^\d+$/.test(req.params.id) ? req.params.id : 0, req.user.id]);
    if (!rowCount) return fail(res, 404, 'not_found', 'Device not found.');
    await audit(pool, who(req), { action: 'app.device_signed_out', details: { device: Number(req.params.id) } });
    res.json({ ok: true });
  }));

  router.put('/me/push-token', authed, wrap(async (req, res) => {
    const t = req.body?.token ?? null;
    if (!validPushToken(t)) return fail(res, 400, 'invalid_push_token', 'Not an Expo push token.');
    // A push token belongs to one device: it is removed from any other session first.
    if (t) await pool.query('UPDATE mobile_sessions SET push_token = NULL WHERE push_token = $1 AND id <> $2', [t, req.user.session_id]);
    await pool.query('UPDATE mobile_sessions SET push_token = $2 WHERE id = $1', [req.user.session_id, t]);
    res.json({ ok: true });
  }));

  // Account deletion, started from the app (required by both stores): the same request as on the website.
  router.post('/me/deletion-request', authed, wrap(async (req, res) => {
    const { rows: [u] } = await pool.query('SELECT password_hash FROM users WHERE id = $1', [req.user.id]);
    if (!(await verifyPassword(String(req.body?.password ?? ''), u.password_hash))) return fail(res, 403, 'invalid_password', 'Your password was not correct.');
    const { rows: [open] } = await pool.query("SELECT 1 FROM account_requests WHERE user_id = $1 AND kind = 'deletion' AND status = 'open'", [req.user.id]);
    if (!open) {
      await pool.query("INSERT INTO account_requests (user_id, kind, note) VALUES ($1, 'deletion', $2)", [req.user.id, String(req.body?.note ?? '').trim().slice(0, 500) || 'Requested in the mobile app']);
      await audit(pool, who(req), { action: 'account.deletion_requested', details: { via: 'app' } });
    }
    res.json({ ok: true, message: 'Your request to delete your account was sent to the Skyfly team. They will confirm by email.' });
  }));

  // ---- One business: membership, role and subscription, exactly as on the website (never Super Admin).
  const biz = Router({ mergeParams: true });
  router.use('/businesses/:businessId', authed, biz);
  biz.use(wrap(async (req, res, next) => {
    if (!/^\d+$/.test(req.params.businessId)) return fail(res, 404, 'not_found', 'Business not found.');
    const access = await workspaceAccess(pool, req.user.id, req.params.businessId, { allowAdmin: false });
    if (!access) return fail(res, 404, 'not_found', 'Business not found.');
    req.business = access.business; req.role = access.role;
    const sub = subscriptionState(access.business);
    req.subscription = sub;
    if (!sub.open && !(req.method === 'GET' && req.path === '/subscription')) {
      return fail(res, 402, `subscription_${sub.reason}`, sub.reason === 'locked'
        ? 'This account is paused by the Skyfly team. Contact them to continue.'
        : 'Your Skyfly plan has ended. Renew it on the website (Subscription page) to continue.');
    }
    next();
  }));
  const need = (permission) => (req, res, next) => (can(req.role, permission) ? next()
    : fail(res, 403, 'forbidden', 'Your role in this business does not include this section. Ask the business owner.'));

  biz.get('/', wrap(async (req, res) => {
    const b = req.business; const id = b.id;
    const { rows: byStatus } = await pool.query(
      `SELECT status, count(*)::int AS count, coalesce(sum(total_minor) FILTER (WHERE currency = $2), 0)::bigint AS total
         FROM orders WHERE business_id = $1 AND NOT is_test GROUP BY status`, [id, b.currency]);
    const { rows: [today] } = await pool.query(
      `SELECT count(*)::int AS orders FROM orders WHERE business_id = $1 AND NOT is_test AND (created_at AT TIME ZONE $2)::date = (now() AT TIME ZONE $2)::date`, [id, b.timezone]);
    const sum = (set) => byStatus.filter((r) => set.includes(r.status));
    const showMoney = can(req.role, 'marketing');
    res.json({
      business: { id: Number(id), name: b.name, currency: b.currency, timezone: b.timezone, role: req.role, branding: await brandingFor(pool, id) },
      subscription: { status: b.subscription_status, expires_on: b.subscription_expires_on ? String(b.subscription_expires_on instanceof Date ? b.subscription_expires_on.toISOString().slice(0, 10) : b.subscription_expires_on).slice(0, 10) : null },
      orders: {
        today: today.orders,
        by_status: Object.fromEntries(byStatus.map((r) => [r.status, r.count])),
        pending: sum(['pending']).reduce((n, r) => n + r.count, 0),
        confirmed: sum(SALES_DEFINITIONS.confirmed).reduce((n, r) => n + r.count, 0),
        delivered: sum(SALES_DEFINITIONS.delivered).reduce((n, r) => n + r.count, 0),
      },
      ...(showMoney ? { sales: { currency: b.currency, confirmed_minor: Number(sum(SALES_DEFINITIONS.confirmed).reduce((n, r) => n + Number(r.total), 0)), delivered_minor: Number(sum(SALES_DEFINITIONS.delivered).reduce((n, r) => n + Number(r.total), 0)) } } : {}),
      ...(can(req.role, 'marketing') ? { waiting: await pendingWork(pool, id) } : {}),
      permissions: ['orders', 'catalog', 'marketing', 'integrations', 'settings', 'team', 'payments'].filter((p) => can(req.role, p)),
    });
  }));

  // The business's logo for the app header (members only, like the website).
  biz.get('/logo', wrap(async (req, res) => {
    const l = await logoOf(pool, req.business.id);
    if (!l) return fail(res, 404, 'not_found', 'No logo.');
    res.set({ 'Content-Type': l.logo_mime, 'Cache-Control': 'private, max-age=86400', 'X-Content-Type-Options': 'nosniff' });
    res.send(l.logo);
  }));

  // Orders (same permission as the website's Orders section).
  const ORDER_FIELDS = 'o.id, o.reference, o.status, o.payment_status, o.customer_name, o.phone AS customer_phone, o.state AS customer_state, o.total_minor, o.currency, o.created_at';
  biz.get('/orders', need('orders'), wrap(async (req, res) => {
    const status = STATUS_VALUES.includes(req.query.status) ? req.query.status : null;
    const before = /^\d+$/.test(String(req.query.before ?? '')) ? Number(req.query.before) : null;
    const limit = Math.min(Math.max(Number(req.query.limit) || 30, 1), 100);
    const { rows } = await pool.query(
      `SELECT ${ORDER_FIELDS} FROM orders o WHERE o.business_id = $1 AND NOT o.is_test
          AND ($2::text IS NULL OR o.status = $2) AND ($3::bigint IS NULL OR o.id < $3) ORDER BY o.id DESC LIMIT $4`,
      [req.business.id, status, before, limit]);
    res.json({ orders: rows.map((o) => ({ ...o, id: Number(o.id), total_minor: Number(o.total_minor) })), next_before: rows.length === limit ? Number(rows.at(-1).id) : null, statuses: STATUS_LABELS });
  }));
  const loadOrder = async (req) => {
    if (!/^\d+$/.test(req.params.orderId)) return null;
    const { rows: [o] } = await pool.query(`SELECT ${ORDER_FIELDS}, o.address AS customer_address, o.customer_notes, o.payment_method FROM orders o WHERE o.id = $1 AND o.business_id = $2`, [req.params.orderId, req.business.id]);
    return o ?? null;
  };
  biz.get('/orders/:orderId', need('orders'), wrap(async (req, res) => {
    const o = await loadOrder(req);
    if (!o) return fail(res, 404, 'not_found', 'Order not found.');
    const [{ rows: items }, { rows: history }] = await Promise.all([
      pool.query('SELECT product_name, quantity, unit_price_minor, line_total_minor FROM order_items WHERE order_id = $1 ORDER BY id', [o.id]),
      pool.query(`SELECT h.kind, h.from_status, h.to_status, h.note, h.created_at, u.name AS by FROM order_status_history h LEFT JOIN users u ON u.id = h.changed_by WHERE h.order_id = $1 ORDER BY h.created_at DESC, h.id DESC`, [o.id]),
    ]);
    res.json({ order: { ...o, id: Number(o.id), total_minor: Number(o.total_minor) }, items, history, statuses: STATUS_LABELS });
  }));
  // Fulfilment status only (payment status of online payments comes only from the gateway; not offered in the app).
  biz.post('/orders/:orderId/status', need('orders'), wrap(async (req, res) => {
    const o = await loadOrder(req);
    if (!o) return fail(res, 404, 'not_found', 'Order not found.');
    const value = String(req.body?.status ?? '');
    if (!STATUS_VALUES.includes(value)) return fail(res, 400, 'invalid_status', 'Unknown status.');
    const note = String(req.body?.note ?? '').trim().slice(0, 1000) || null;
    if (value !== o.status || note) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query('UPDATE orders SET status = $1, updated_at = now() WHERE id = $2 AND business_id = $3', [value, o.id, req.business.id]);
        await client.query("INSERT INTO order_status_history (order_id, from_status, to_status, note, changed_by, kind) VALUES ($1, $2, $3, $4, $5, 'fulfillment')", [o.id, o.status, value, note, req.user.id]);
        await client.query('COMMIT');
      } catch (err) { await client.query('ROLLBACK'); throw err; } finally { client.release(); }
      await audit(pool, who(req), { action: 'order.fulfillment_status_changed', businessId: req.business.id, entityType: 'order', entityId: o.reference, details: { from: o.status, to: value, via: 'app' } });
      await cancelIneligible(pool, { orderId: o.id });
    }
    res.json({ ok: true, status: value });
  }));

  // Integrations: the real state of each connection (connecting is done on the website, in a secure browser).
  biz.get('/integrations', need('integrations'), wrap(async (req, res) => {
    const list = await connectorStatuses(pool, req.business.id, config);
    res.json({ integrations: list.map((c) => ({ key: c.key, name: c.name, status: c.status, detail: c.detail ?? null, level: c.level ?? null })) });
  }));

  // Cloudy: the same Command Center as the website (same tools, levels, approvals and activity log).
  biz.get('/cloudy', need('marketing'), wrap(async (req, res) => {
    const { rows: messages } = await pool.query("SELECT role, content, created_at FROM ad_messages WHERE business_id = $1 AND topic = 'director' ORDER BY id DESC LIMIT 30", [req.business.id]);
    const { rows: levels } = await pool.query('SELECT connector, level FROM cloudy_permissions WHERE business_id = $1', [req.business.id]);
    res.json({ ai_ready: cloudyReady(config), agents: Object.values(AGENTS).map((a) => ({ name: a.name, role: a.role })), levels, messages: messages.reverse() });
  }));
  biz.post('/cloudy', need('marketing'), wrap(async (req, res) => {
    try {
      const { steps } = await direct(pool, config, { businessId: req.business.id, userId: req.user.id, message: req.body?.message });
      res.json({ steps });
    } catch (err) {
      if (err instanceof CloudyError) return fail(res, err.status >= 500 ? 502 : err.status, 'cloudy_error', err.message);
      throw err;
    }
  }));

  // Plan status only. Buying or renewing a plan happens on the website.
  biz.get('/subscription', wrap(async (req, res) => {
    const b = req.business;
    res.json({ status: b.subscription_status, open: req.subscription.open, plan: b.plan ?? null, expires_on: b.subscription_expires_on ? String(b.subscription_expires_on instanceof Date ? b.subscription_expires_on.toISOString().slice(0, 10) : b.subscription_expires_on).slice(0, 10) : null,
      plans: Object.entries(PLANS).map(([key, p]) => ({ key, label: p.label, price_minor: p.priceMinor, currency: p.currency })),
      manage_url: `${config.publicBaseUrl ?? ''}/businesses/${b.id}/subscription` });
  }));

  router.use((req, res) => fail(res, 404, 'not_found', 'Not found.'));
  // eslint-disable-next-line no-unused-vars
  router.use((err, req, res, next) => {
    if (err?.type === 'entity.parse.failed') return fail(res, 400, 'invalid_json', 'The request body is not valid JSON.');
    console.error('API error:', err.message);
    return fail(res, 500, 'server_error', 'Something went wrong. Try again.');
  });
  return router;
}
