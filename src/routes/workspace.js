import { Router } from 'express';
import { directorRoutes } from './director.js';
import { wordpressRoutes } from './wordpress.js';
import { telegramRoutes } from './telegram.js';
import { paymentSettingsRoutes } from './payments.js';
import { requireAuth } from '../lib/auth.js';
import { asyncHandler } from '../lib/http.js';
import { ordersRoutes } from './orders.js';
import { productRoutes } from './products.js';
import { landingPageRoutes } from './landingPages.js';
import { settingsRoutes } from './settings.js';
import { brandingRoutes, serveLogo } from './branding.js';
import { brandingFor } from '../services/branding.js';
import { apiKeyRoutes } from './apiKeys.js';
import { pixelRoutes } from './pixels.js';
import { conversionTrackingRoutes } from './conversionTracking.js';
import { PERIODS, periodDays, periodSummary, dailySeries, statusBreakdown, topProducts, foreignTotals } from '../services/analytics.js';
import { pageEditorRoutes } from './pageEditor.js';
import { insightRoutes } from './insights.js';
import { googleSheetsRoutes } from './googleSheets.js';
import { SALES_DEFINITIONS, ORDER_STATUSES } from '../lib/statuses.js';
import { audit } from '../lib/audit.js';
import { adminVerified, logAdminView } from '../lib/adminSession.js';
import { workspaceAccess, subscriptionState, expireSubscriptions, platformSettings, can } from '../services/tenancy.js';
import { teamRoutes } from './team.js';
import { mediaBuyerRoutes } from './mediaBuyer.js';
import { adFinanceRoutes } from './adFinance.js';
import { welcomeRoutes } from './welcome.js';
import { trialSummary, cloudyAllowance } from '../services/entitlements.js';
import { welcomeState } from '../services/welcome.js';
import { listConnections } from '../services/metaAds.js';
import { metaLoginReady } from '../services/metaLogin.js';
import { PLANS } from '../lib/plans.js';
import { billingMode, canPayOnline, startCheckout, BillingError, payCurrencies } from '../services/billing.js';
import { checkoutRoutes } from './checkouts.js';
import { trainingRoutes } from './training.js';
import { emailRoutes, emailContactRoutes } from './email.js';

// Everything under /businesses/:businessId is only visible to that business's members
// (and to the platform owner, for setup and support). Checked on every request, together
// with the subscription: an expired or locked client sees the renewal screen instead.
export function workspaceRoutes({ pool, config, onPaid = null, onOrderSaved = () => {} }) {
  const router = Router();
  router.use(requireAuth);

  const scoped = Router({ mergeParams: true });
  scoped.use(asyncHandler(async (req, res, next) => {
    if (!/^\d+$/.test(req.params.businessId)) return res.status(404).render('error', { message: 'Business not found.' });
    const access = await workspaceAccess(pool, req.session.userId, req.params.businessId, { allowAdmin: true });
    if (!access) return res.status(404).render('error', { message: 'Business not found.' });
    // A Super Admin who is not a member of this business opens it only with a Super Admin sign-in.
    if (access.viaAdmin && !adminVerified(req)) {
      if (req.method !== 'GET') return res.status(403).render('error', { message: 'Sign in to Super Admin again to change a client\'s workspace.' });
      return res.redirect(`/admin/login?next=${encodeURIComponent(req.originalUrl)}`);
    }
    const b = access.business;
    // Remember the member's own workspace (never a Super Admin's visit to a client's).
    if (!access.viaAdmin) await pool.query('UPDATE users SET last_business_id = $2 WHERE id = $1 AND last_business_id IS DISTINCT FROM $2', [req.session.userId, b.id]);
    req.business = b;
    req.role = access.role;
    res.locals.business = b;
    res.locals.role = access.role;
    res.locals.can = (permission) => can(access.role, permission);
    res.locals.viaAdmin = access.viaAdmin;
    res.locals.base = `/businesses/${b.id}`;
    res.locals.branding = await brandingFor(pool, b.id);
    res.locals.payCurrencies = payCurrencies(config);
    const sub = subscriptionState(b);
    res.locals.subscription = sub;
    // The owner is warned on every page during the last 7 days of a trial or paid period (and Skyfly says
    // plainly when it has ended), so a plan never stops without notice.
    if (sub.open && ['trial', 'active'].includes(b.subscription_status) && b.subscription_expires_on && b.local_today) {
      const day = (d) => Date.parse(`${String(d instanceof Date ? d.toISOString().slice(0, 10) : d).slice(0, 10)}T00:00:00Z`);
      const daysLeft = Math.round((day(b.subscription_expires_on) - day(b.local_today)) / 864e5);
      if (daysLeft >= 0 && daysLeft <= 7) res.locals.subNotice = { status: b.subscription_status, daysLeft };
    }
    if (sub.becameExpired) await expireSubscriptions(pool);
    // Support access is logged once per Super Admin sign-in and business (lib/adminSession.js).
    if (access.viaAdmin) await logAdminView(pool, req, b.id, 'workspace');
    // An expired (not Super-Admin-locked) business can still open its subscription page and pay to renew.
    const renewing = sub.reason === 'expired' && /^\/subscription(\/checkout)?\/?$/.test(req.path);
    if (!sub.open && !renewing && !(access.isPlatformAdmin && adminVerified(req))) {
      const settings = await platformSettings(pool);
      return res.status(402).render('account-locked', { sub, renewalInstructions: settings.renewalInstructions, active: 'subscription' });
    }
    if (req.method === 'GET') {
      const { rows: [p] } = await pool.query("SELECT count(*)::int AS n FROM orders WHERE business_id = $1 AND status = 'pending' AND NOT is_test", [b.id]);
      res.locals.pendingCount = p.n;
      // The Training section is shown to businesses that sell training (a digital landing page).
      const { rows: [t] } = await pool.query('SELECT EXISTS (SELECT 1 FROM landing_pages WHERE business_id = $1 AND digital) AS yes', [b.id]);
      res.locals.hasTraining = t.yes;
    }
    next();
  }));
  const need = (permission) => (req, res, next) => (can(req.role, permission)
    ? next() : res.status(403).render('error', { message: 'Your role in this business does not include this section. Ask the business owner.' }));

  scoped.get('/', asyncHandler(async (req, res) => {
    const businessId = req.business.id;
    const [byStatus, money, today, byPage, recent] = await Promise.all([
      pool.query(
        // Amounts in the business's own currency only (other currencies are shown on their own below).
        'SELECT status, count(*)::int AS count, coalesce(sum(total_minor) FILTER (WHERE currency = $2), 0)::bigint AS total FROM orders WHERE business_id = $1 AND NOT is_test GROUP BY status',
        [businessId, req.business.currency],
      ),
      pool.query(
        `SELECT
           coalesce(sum(total_minor) FILTER (WHERE payment_status = 'paid'), 0)::bigint AS paid,
           count(*) FILTER (WHERE payment_status = 'paid')::int AS paid_count,
           coalesce(sum(total_minor) FILTER (WHERE payment_status IN ('unpaid', 'pending', 'failed') AND status = ANY($2::text[])), 0)::bigint AS to_collect,
           coalesce(sum(total_minor) FILTER (WHERE payment_status = 'refunded'), 0)::bigint AS refunded
         FROM orders WHERE business_id = $1 AND NOT is_test AND currency = $3`,
        [businessId, SALES_DEFINITIONS.confirmed, req.business.currency],
      ),
      pool.query(
        `SELECT count(*)::int AS count, coalesce(sum(total_minor) FILTER (WHERE currency = $2), 0)::bigint AS total FROM orders
          WHERE business_id = $1 AND NOT is_test AND created_at >= date_trunc('day', now() AT TIME ZONE 'Africa/Lagos') AT TIME ZONE 'Africa/Lagos'`,
        [businessId, req.business.currency],
      ),
      pool.query(
        // Each page's paid amount in that page's own currency.
        `SELECT lp.id, lp.name, count(o.id)::int AS orders, coalesce(lp.currency, $2) AS currency,
                coalesce(sum(o.total_minor) FILTER (WHERE o.payment_status = 'paid' AND o.currency = coalesce(lp.currency, $2)), 0)::bigint AS paid
           FROM landing_pages lp LEFT JOIN orders o ON o.landing_page_id = lp.id AND NOT o.is_test
          WHERE lp.business_id = $1 GROUP BY lp.id ORDER BY orders DESC, lp.name LIMIT 10`,
        [businessId, req.business.currency],
      ),
      pool.query(
        `SELECT id, reference, customer_name, phone, status, payment_status, total_minor, currency, created_at, is_test
           FROM orders WHERE business_id = $1 ORDER BY created_at DESC LIMIT 8`,
        [businessId],
      ),
    ]);
    const counts = Object.fromEntries(ORDER_STATUSES.map((s) => [s.value, { count: 0, total: 0 }]));
    for (const r of byStatus.rows) counts[r.status] = { count: r.count, total: r.total };
    const sum = (statuses, key) => statuses.reduce((acc, s) => acc + counts[s][key], 0);

    const days = periodDays(req.query.days);
    const [summary, series, statusCounts, top, foreign] = await Promise.all([
      periodSummary(pool, businessId, days), dailySeries(pool, businessId, days),
      statusBreakdown(pool, businessId, days), topProducts(pool, businessId, days), foreignTotals(pool, businessId),
    ]);
    const { rows: [sheet] } = await pool.query(
      "SELECT count(*) FILTER (WHERE sheet_sync_status = 'failed')::int AS failed FROM orders WHERE business_id = $1", [businessId]);
    // Onboarding step "Connect your Meta Pixel": shown to those who manage integrations until the
    // business has a tracking ID or the step is skipped.
    const { rows: [tracking] } = await pool.query('SELECT count(*)::int AS n FROM tracking_pixels WHERE business_id = $1', [businessId]);
    const pixelStep = can(req.role, 'integrations') && tracking.n === 0 && !req.business.tracking_setup_skipped_at;
    // Guided setup: new businesses (created by sign-up) see it until the owner finishes it.
    const w = req.role === 'owner' && !res.locals.viaAdmin ? await welcomeState(pool, businessId) : null;
    const welcomeCard = w && !w.completed_at ? { done: (w.steps_done ?? []).length } : null;
    res.render('overview', {
      trial: trialSummary(req.business), cloudyToday: can(req.role, 'marketing') ? await cloudyAllowance(pool, businessId) : null,
      pixelStep, welcomeCard, welcomeDone: req.query.welcome === 'done',
      days, summary, series, statusCounts, top, PERIODS,
      sheetFailed: sheet.failed,
      counts,
      totalOrders: Object.values(counts).reduce((a, c) => a + c.count, 0),
      sales: {
        confirmed: sum(SALES_DEFINITIONS.confirmed, 'total'),
        confirmedCount: sum(SALES_DEFINITIONS.confirmed, 'count'),
        pipeline: sum(SALES_DEFINITIONS.pipeline, 'total'),
        ...money.rows[0],
      },
      today: today.rows[0],
      byPage: byPage.rows,
      foreign,
      recent: recent.rows,
    });
  }));

  scoped.get('/activity', need('settings'), asyncHandler(async (req, res) => {
    const { rows } = await pool.query(
      `SELECT a.*, u.name AS user_name FROM audit_log a LEFT JOIN users u ON u.id = a.user_id
        WHERE a.business_id = $1 ORDER BY a.created_at DESC, a.id DESC LIMIT 200`,
      [req.business.id],
    );
    res.render('activity', { entries: rows, active: 'settings' });
  }));

  scoped.use('/orders', need('orders'), ordersRoutes({ pool, config, onPaid, onOrderSaved }));
  // Abandoned checkouts: separate from orders (never counted as sales).
  scoped.use('/checkouts', need('orders'), checkoutRoutes({ pool, config }));
  // Training: course sales and enrolments (revenue figures need the Analytics permission, as on Analytics).
  scoped.use('/training', need('orders'), trainingRoutes({ pool }));
  scoped.use('/google-sheets', need('integrations'), googleSheetsRoutes({ pool, config, onOrderSaved }));
  // Old address of the Google Sheets screen.
  scoped.get(['/sheet-backup', '/sheet-backup/*'], (req, res) => {
    const q = req.originalUrl.indexOf('?');
    res.redirect(301, `${res.locals.base}/google-sheets${q >= 0 ? req.originalUrl.slice(q) : ''}`);
  });
  scoped.use('/products', need('catalog'), productRoutes({ pool }));
  scoped.use('/customers', need('orders'));
  scoped.use('/analytics', need('catalog'));
  scoped.use(insightRoutes({ pool }));
  scoped.use('/landing-pages', need('catalog'), pageEditorRoutes({ pool, config }));
  scoped.use('/landing-pages', need('catalog'), landingPageRoutes({ pool, config }));
  // The business's own logo: any member (it is shown in the sidebar); editing needs "settings".
  scoped.get('/branding/logo', asyncHandler((req, res) => serveLogo(pool, req, res)));
  scoped.use('/branding', need('settings'), brandingRoutes({ pool }));
  scoped.use('/settings', need('settings'), settingsRoutes({ pool, config }));
  scoped.use('/payments', need('payments'), paymentSettingsRoutes({ pool, config }));
  scoped.use('/api-keys', need('integrations'), apiKeyRoutes({ pool }));
  scoped.use('/pixels', need('integrations'), pixelRoutes({ pool, config }));
  scoped.use('/conversion-tracking', need('integrations'), conversionTrackingRoutes({ pool, config }));
  scoped.use('/wordpress', need('integrations'), wordpressRoutes({ pool, config }));
  scoped.use('/telegram', need('integrations'), telegramRoutes({ pool, config }));
  scoped.use('/team', need('team'), teamRoutes({ pool, config }));
  scoped.use('/email', need('marketing'), emailRoutes({ pool, config }));
  // The Ad Finance Center has its own, stricter rule (the owner; managers only read, if the owner allows).
  scoped.use('/media-buyer/finance', adFinanceRoutes({ pool }));
  scoped.use('/media-buyer', need('marketing'), mediaBuyerRoutes({ pool, config }));
  scoped.use('/cloudy', need('marketing'), directorRoutes({ pool, config }));
  scoped.use('/welcome', welcomeRoutes({ pool, config }));
  scoped.use('/email-contacts', need('marketing'), emailContactRoutes({ pool }));
  scoped.get('/subscription', asyncHandler(async (req, res) => {
    // This business's own payments only.
    const { rows: payments } = await pool.query(
      `SELECT reference, plan, amount_minor, currency, mode, status, period_start::text, period_end::text, failure_reason, paid_at, created_at
         FROM subscription_payments WHERE business_id = $1 ORDER BY id DESC LIMIT 24`, [req.business.id]);
    res.set('Cache-Control', 'no-store');
    res.render('subscription', {
      active: 'subscription', payments, billingOn: canPayOnline(config, req.business), billingTest: billingMode(config) === 'test', isOwner: req.role === 'owner',
      outcome: typeof req.query.payment === 'string' ? req.query.payment : null, error: null,
    });
  }));
  // Owner only: starts Paystack's checkout for Business Pro or Agency VIP (new plan or renewal).
  scoped.post('/subscription/checkout', asyncHandler(async (req, res) => {
    if (req.role !== 'owner') return res.status(403).render('error', { message: 'Only the business owner can pay for the subscription.' });
    const { rows: [u] } = await pool.query('SELECT email FROM users WHERE id = $1', [req.session.userId]);
    try {
      const { url } = await startCheckout(pool, config, {
        businessId: req.business.id, plan: String(req.body.plan ?? ''), currency: String(req.body.currency ?? 'NGN'), userId: req.session.userId, email: u.email,
        baseUrl: config.publicBaseUrl || `${req.protocol}://${req.get('host')}`,
      });
      await audit(pool, req, { action: 'subscription.checkout_started', businessId: req.business.id, details: { plan: String(req.body.plan), currency: String(req.body.currency ?? 'NGN').slice(0, 3) } });
      return res.redirect(303, url);
    } catch (err) {
      if (!(err instanceof BillingError)) throw err;
      const { rows: payments } = await pool.query(
        `SELECT reference, plan, amount_minor, currency, mode, status, period_start::text, period_end::text, failure_reason, paid_at, created_at
           FROM subscription_payments WHERE business_id = $1 ORDER BY id DESC LIMIT 24`, [req.business.id]);
      return res.status(err.status).render('subscription', { active: 'subscription', payments, billingOn: canPayOnline(config, req.business), billingTest: billingMode(config) === 'test', isOwner: true, outcome: null, error: err.message });
    }
  }));
  // Integrations also lists the Meta Ads Manager connection (it lives in AI Media Buyer → Advertising Settings),
  // with its real state: connected account, needs reconnection, or not connected, and whether Facebook Login is
  // switched on on this server. Names and status only; tokens never leave the database.
  scoped.get('/integrations', need('integrations'), asyncHandler(async (req, res) => {
    const accounts = await listConnections(pool, req.business.id);
    const sel = accounts.find((a) => a.selected) ?? accounts[0] ?? null;
    const expired = sel?.token_expires_at && new Date(sel.token_expires_at) <= new Date();
    const meta = {
      state: !sel ? 'not_connected' : sel.status !== 'verified' || expired ? 'reconnect' : 'connected',
      account: sel ? { id: sel.ad_account_id, name: sel.ad_account_name ?? null, via: sel.connected_via ?? null } : null,
      more: Math.max(0, accounts.length - 1),
      loginReady: metaLoginReady(config),
      canOpen: can(req.role, 'marketing'),
    };
    res.render('integrations', { active: 'integrations', meta, isOwner: req.role === 'owner' });
  }));

  router.use('/businesses/:businessId', scoped);
  // Readable address by business name, e.g. /b/larose-nigeria/google-sheets → /businesses/<id>/google-sheets.
  // Only for businesses this account can open; anything else is "not found".
  router.get(['/b/:slug', '/b/:slug/*'], asyncHandler(async (req, res) => {
    const { rows: [b] } = await pool.query('SELECT id FROM businesses WHERE slug = $1', [String(req.params.slug)]);
    if (!b || !(await workspaceAccess(pool, req.session.userId, b.id, { allowAdmin: adminVerified(req) }))) return res.status(404).render('error', { message: 'Business not found.' });
    const rest = req.params[0] ? `/${req.params[0]}` : '';
    const q = req.originalUrl.indexOf('?');
    res.redirect(302, `/businesses/${b.id}${rest}${q >= 0 ? req.originalUrl.slice(q) : ''}`);
  }));
  return router;
}
