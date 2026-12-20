import { metaLoginCallbackRoutes } from './routes/metaLogin.js';
import { billingRoutes } from './routes/billing.js';
import { PLANS } from './lib/plans.js';
import { SUPPORT } from './lib/support.js';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import session from 'express-session';
import connectPgSimple from 'connect-pg-simple';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';
import { authRoutes } from './routes/auth.js';
import { businessRoutes } from './routes/businesses.js';
import { publicRoutes } from './routes/public.js';
import { workspaceRoutes } from './routes/workspace.js';
import { paymentCallbackRoutes } from './routes/payments.js';
import { paymentWebhookRoutes, paymentReturnRoutes } from './routes/paymentsPublic.js';
import { telegramWebhookRoutes } from './routes/telegram.js';
import { notifyOwnersPaid } from './services/payments.js';
import { senderReady } from './services/emailVerification.js';
import { adminRoutes, adminLoginRoutes, backupKeyRoutes, backupReportRoute } from './routes/admin.js';
import { csrf } from './lib/csrf.js';
import { accessTrace, traceSessionState, shownBeacon, cspReport } from './lib/accessTrace.js';
import { saveSessionBeforeRedirect } from './lib/sessionRedirect.js';
import { mcpRoutes } from './routes/mcp.js';
import { apiRoutes } from './routes/api.js';
import { readFileSync, readdirSync } from 'node:fs';
import { pageServer, sandboxPreview, pathPages } from './hosting/server.js';
import compression from 'compression';
import { injectSkyfly } from './hosting/inject.js';
import { optimizeHtml } from './hosting/speed.js';
import { imageMeta } from './hosting/images.js';
import { recordPurchase } from './services/pixels.js';
import { createLoadControl } from './services/load.js';
import { setGoogleAccess } from './services/googleSheetsApi.js';
import { formatMoney } from './lib/money.js';
import { lineChart, donut, shortMoney } from './lib/charts.js';
import { STATUS_LABELS, PAYMENT_LABELS, TRANSFER_PAYMENT_LABELS } from './lib/statuses.js';

const srcDir = path.dirname(fileURLToPath(import.meta.url));
const viewsDir = path.join(srcDir, 'views');
const sdkSource = readFileSync(path.join(srcDir, 'sdk', 'skyfly.js'));

const dateFormat = new Intl.DateTimeFormat('en-NG', {
  timeZone: 'Africa/Lagos', day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit',
});

// Which part of Skyfly a request is for. Hosted pages live on their own host(s)
// so their scripts can never read dashboard pages or cookies.
function isDashboardRequest(req, config) {
  const host = req.hostname;
  if (config.pagesHost && host === config.pagesHost) return false;
  if (config.dashboardHost && host === config.dashboardHost) return true;
  if (config.dashboardAliases?.includes(host)) return true;
  if (!config.isProduction && (host === 'localhost' || host === '127.0.0.1')) return true;
  return !config.dashboardHost;
}

export function createApp({ pool, config, transformHtml, onPaid, onOrderSaved = () => {}, workers = null, load = null }) {
  setGoogleAccess(config.google);
  // Fair sharing of the database between businesses, caches and measurements for public traffic.
  load ??= createLoadControl({ pool, config });
  // Published hosted pages get the Skyfly SDK + pixel config; previews are served untouched.
  // The rendered HTML of a published page is the same for every visitor: built once per cache period.
  transformHtml ??= async (html, ctx) => {
    const build = async () => optimizeHtml(await injectSkyfly(pool, config, html, { ...ctx, load }), {
      meta: await imageMeta(pool, ctx.versionId), filePath: ctx.filePath, versionId: ctx.versionId,
    });
    return ctx.preview ? build() : load.caches.html.get(`${ctx.page.id}:${ctx.versionId}:${ctx.filePath}`, build);
  };
  // Marking an order Paid sends the server-side Purchase event (if configured). Never blocks the owner.
  // A gateway-confirmed online payment also emails the business's own owners.
  onPaid ??= async (orderId) => {
    await recordPurchase(pool, config, orderId).catch((err) => console.error('Purchase event error:', err.message));
    await notifyOwnersPaid(pool, config, orderId).catch((err) => console.error('Payment email error:', err.message));
  };
  const app = express();
  const PgStore = connectPgSimple(session);
  // gzip for HTML, CSS, JS and JSON (pages, dashboard, SDK, API); images are already compressed.
  app.use(compression());
  // TEMPORARY incident trace: one privacy-safe line per dashboard request (see src/lib/accessTrace.js).
  if (config.accessTrace) app.use(accessTrace(config));

  app.set('view engine', 'ejs');
  app.set('views', viewsDir);
  // Render terminates TLS at its proxy; trust it so secure cookies and client IPs work.
  if (config.isProduction) app.set('trust proxy', 1);

  Object.assign(app.locals, {
    PLANS,
    SUPPORT,
    lineChart, donut, shortMoney,
    STATUS_COLORS: { pending: '#E9A23B', confirmed: '#8B7CF0', processing: '#5B8DEF', dispatched: '#3FB6C9', delivered: '#2FA77A', cancelled: '#E2667A', returned: '#B7A3AC' },
    greeting: () => { const h = Number(new Intl.DateTimeFormat('en-GB', { hour: 'numeric', hour12: false, timeZone: 'Africa/Lagos' }).format(new Date())); return h < 12 ? 'Good morning' : h < 17 ? 'Good afternoon' : 'Good evening'; },
    formatMoney,
    formatDate: (d) => (d ? dateFormat.format(new Date(d)) : ''),
    STATUS_LABELS,
    PAYMENT_LABELS,
    TRANSFER_PAYMENT_LABELS,
  });

  // Migration files shipped with this version (names only), compared on /healthz with what the database applied.
  const shippedMigrations = readdirSync(new URL('../migrations', import.meta.url)).filter((f) => f.endsWith('.sql')).sort();
  app.get('/healthz', async (req, res) => {
    try {
      await pool.query('SELECT 1');
      // Applied migrations (count, latest name, pending count). Reads schema_migrations only; no business data.
      let migrations;
      try {
        const { rows } = await pool.query('SELECT name FROM schema_migrations');
        const applied = new Set(rows.map((r) => r.name));
        const done = shippedMigrations.filter((f) => applied.has(f));
        migrations = { applied: applied.size, latest: done.at(-1) ?? null, pending: shippedMigrations.length - done.length };
      } catch {
        migrations = { applied: 0, latest: null, pending: shippedMigrations.length };
      }
      // The separate video worker's last sign of life (time, commit and job counts only; no business data).
      let videoWorker = null;
      try {
        const { rows: [w] } = await pool.query("SELECT seen_at, info, now() - seen_at < interval '2 minutes' AS alive FROM worker_heartbeats WHERE name = 'video'");
        videoWorker = w ? { alive: w.alive, seenAt: w.seen_at, commit: w.info?.commit ?? null, ffmpeg: w.info?.ffmpeg ?? null, processed: w.info?.processed ?? null, failed: w.info?.failed ?? null } : { alive: false, seenAt: null };
      } catch { /* table not there yet */ }
      // Public registration state, so a deploy check can confirm the "New clients" setting directly (the value and
      // when it was last saved; no account details). The closed /signup page already shows the same thing to anyone.
      let registration = null;
      try {
        const { rows } = await pool.query("SELECT key, value, updated_at FROM platform_settings WHERE key IN ('client_signup', 'public_registration_approved')");
        const row = (k) => rows.find((r) => r.key === k);
        registration = {
          newClients: row('client_signup')?.value === 'open' ? 'open' : 'invite_only',
          newClientsSavedAt: row('client_signup')?.updated_at ?? null,
          approved: Boolean(row('public_registration_approved')?.value?.at),
        };
      } catch { /* settings table not there yet */ }
      // Background jobs' last runs (times and counts only, no business data).
      res.json(workers ? { status: 'ok', migrations, registration, workers, videoWorker } : { status: 'ok', migrations, registration, videoWorker });
    } catch {
      res.status(503).json({ status: 'database_unavailable' });
    }
  });

  // TEMPORARY incident signal: the browser reports what the security policy (CSP) blocked; directive and kind only.
  app.post('/csp-report', express.json({ type: ['application/csp-report', 'application/json', 'application/reports+json'], limit: '16kb' }), cspReport);
  // www.<dashboard domain> (e.g. www.getskyfly.com) goes to the main address.
  if (config.dashboardHost) {
    app.use((req, res, next) => (req.hostname === `www.${config.dashboardHost}` ? res.redirect(301, `${config.publicBaseUrl}${req.originalUrl}`) : next()));
  }
  const pages = pageServer({ pool, config, transformHtml, load });
  app.use((req, res, next) => (isDashboardRequest(req, config) ? next() : pages(req, res, next)));

  // Sandboxed previews and published pages on the dashboard address (before Helmet: they carry their own CSP).
  app.use(sandboxPreview({ pool, config, transformHtml }));
  app.use(pathPages({ pool, transformHtml, load }));

  // Paystack test stand-in (development and tests only, PAYSTACK_API_BASE): its checkout page is a form target too.
  const standIn = !config.isProduction && config.payments?.paystackOrders?.apiBase && !config.payments.paystackOrders.apiBase.startsWith('https://api.paystack.co')
    ? config.payments.paystackOrders.apiBase : null;
  const paystackStandIn = standIn ? [new URL(standIn).origin] : [];
  // Forms may lead only to Skyfly itself and the official payment pages (Pay now / Connect Stripe or PayPal).
  // "upgrade-insecure-requests" stays on in production (HTTPS only); a local plain-http server drops it, because
  // Safari's engine applies it even to localhost and then fails every form post.
  app.use(helmet({
    contentSecurityPolicy: { directives: { ...(config.isProduction ? {} : { 'upgrade-insecure-requests': null }), 'report-uri': ['/csp-report'], 'form-action': ["'self'", 'https://checkout.stripe.com', 'https://connect.stripe.com', 'https://www.paypal.com', 'https://www.sandbox.paypal.com', 'https://checkout.paystack.com', 'https://paystack.shop', 'https://paystack.com', 'https://www.facebook.com', ...paystackStandIn] } },
  }));

  // Dashboard fonts (versioned file names, so they can be cached for a year).
  app.use('/static', express.static(new URL('./static', import.meta.url).pathname, { immutable: true, maxAge: '365d', index: false }));

  // The page SDK, loaded by landing pages on other sites.
  app.get('/sdk/skyfly.js', (req, res) => {
    res.set('Cross-Origin-Resource-Policy', 'cross-origin');
    res.set('Access-Control-Allow-Origin', '*');
    res.set('Cache-Control', 'public, max-age=300');
    res.type('text/javascript').send(sdkSource);
  });

  // Public order API and confirmation page: no admin session involved.
  // Payment webhooks (raw body, signature verified) and the customer's return from Stripe / PayPal.
  app.use(paymentWebhookRoutes({ pool, config, onPaid }));
  app.use(paymentReturnRoutes({ pool, config, onPaid }));
  // Telegram bot updates (secret header per bot; no session or form).
  app.use(telegramWebhookRoutes({ pool, config }));
  app.use(publicRoutes({ pool, config, onOrderSaved, onPaid, load }));
  // MCP server for outside AI clients (business API key with MCP access; no session or form).
  app.use('/mcp', express.json({ limit: '64kb' }), mcpRoutes({ pool, config }));
  // The mobile app's JSON API (bearer tokens, no cookies or CSRF): 404 unless MOBILE_API_ENABLED=yes.
  app.use('/api/v1', apiRoutes({ pool, config }));
  // Backup job results (server's backup key; no session or form).
  app.use(backupReportRoute({ pool, config }));

  app.use(express.urlencoded({ extended: false, limit: '100kb' }));
  app.use(
    session({
      name: 'skyfly.sid',
      store: new PgStore({ pool, tableName: 'user_sessions' }),
      secret: config.sessionSecret,
      resave: false,
      saveUninitialized: false,
      cookie: {
        httpOnly: true,
        sameSite: 'lax',
        secure: config.isProduction,
        maxAge: 1000 * 60 * 60 * 24 * 14,
      },
    }),
  );
  // Redirects wait until a changed session is stored (otherwise a fresh sign-in can be lost; see the file).
  if (config.accessTrace) app.use(traceSessionState);
  app.use(saveSessionBeforeRedirect);
  app.use(csrf);
  // TEMPORARY incident signal: the home and sign-in pages were displayed (see src/lib/accessTrace.js).
  app.get('/beacon/shown', shownBeacon);

  // Signed-in pages (business dashboards, orders and customers, settings, Super Admin) are never stored by the
  // browser or any cache in between: on a shared computer, Back after signing out must not show the previous
  // person's pages. A route may still choose its own caching afterwards (a business's own logo is cached
  // privately). Public pages, landing pages and static files are served before this and keep their caching.
  app.use((req, res, next) => {
    if (req.session.userId) {
      res.set('Cache-Control', 'no-store, private');
      res.set('Pragma', 'no-cache');
      res.vary('Cookie');
    }
    next();
  });

  // A disabled account is signed out everywhere at once (Super Admin → Accounts), even with an old session.
  app.use(async (req, res, next) => {
    if (!req.session.userId) return next();
    try {
      const { rows: [u] } = await pool.query('SELECT disabled_at FROM users WHERE id = $1', [req.session.userId]);
      if (u && !u.disabled_at) return next();
      return req.session.destroy(() => (req.method === 'GET'
        ? res.redirect('/login')
        : res.status(403).render('error', { message: 'This account has been disabled, or no longer exists.' })));
    } catch (err) { next(err); }
  });

  // Who is signed in, and their businesses, for the sidebar and top bar (dashboard pages only).
  app.use(async (req, res, next) => {
    res.locals.currentUser = null;
    res.locals.userBusinesses = [];
    if (!req.session.userId || req.method !== 'GET') return next();
    try {
      const [{ rows: [user] }, { rows: businesses }] = await Promise.all([
        pool.query('SELECT id, name, email, is_platform_admin FROM users WHERE id = $1', [req.session.userId]),
        pool.query(
          `SELECT b.id, b.name FROM business_members m JOIN businesses b ON b.id = m.business_id
            WHERE m.user_id = $1 ORDER BY b.created_at`, [req.session.userId]),
      ]);
      res.locals.currentUser = user ?? null;
      res.locals.userBusinesses = businesses;
      next();
    } catch (err) {
      next(err);
    }
  });

  // With Skyfly's email sender set up, a self-registered account confirms its email before any dashboard
  // page opens (sign-out, the confirmation pages, invitations and password reset stay reachable).
  // Checked on every request: the sender may be switched on after start-up (self-activation).
  {
    const open = /^\/(verify-email(\/.*)?|logout|login|signup|terms|privacy|pricing|billing\/paystack\/callback|forgot-password|reset-password\/.*|invite\/.*|admin\/login|static\/.*|sdk\/.*)$/;
    app.use(async (req, res, next) => {
      if (!senderReady(config) || !req.session.userId || open.test(req.path)) return next();
      try {
        const { rows: [u] } = await pool.query('SELECT email_verified_at, must_verify, is_platform_admin FROM users WHERE id = $1', [req.session.userId]);
        if (!u || u.email_verified_at || !u.must_verify || u.is_platform_admin) return next();
        if (req.method === 'GET') return res.redirect('/verify-email');
        return res.status(403).render('error', { message: 'Confirm your email address first (see the link we sent you).' });
      } catch (err) { next(err); }
    });
  }

  // Slow down password guessing.
  app.use(['/login', '/admin/login', '/admin-invite', '/signup', '/forgot-password', '/reset-password', '/verify-email'], rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: config.authIpLimit ?? 20,
    skip: (req) => req.method !== 'POST',
    handler: (req, res) => { res.locals.traceReason = 'too many attempts from this network (IP limit)'; res.status(429).render('error', { message: 'Too many attempts. Try again in 15 minutes.' }); },
  }));

  app.use(authRoutes({ pool, config }));
  app.use(billingRoutes({ pool, config }));
  app.use(backupKeyRoutes({ pool, config }));
  app.use(adminLoginRoutes({ pool, config }));
  app.use(businessRoutes({ pool }));
  // Stripe / PayPal send the owner back here after authorising (signed-in owner, one-time state).
  app.use(paymentCallbackRoutes({ pool, config }));
  // Meta sends the owner back here after Facebook Login (AI Media Buyer).
  app.use(metaLoginCallbackRoutes({ pool, config }));
  // Anything saved in the dashboard (pixels, products, pages, publishing) is visible to visitors at
  // once: the public caches are cleared after every successful change.
  app.use((req, res, next) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') res.once('finish', () => { if (res.statusCode < 400) load.clearCaches(); });
    next();
  });
  app.use(adminRoutes({ pool, config, load }));
  app.use(workspaceRoutes({ pool, config, onPaid, onOrderSaved }));

  app.use((req, res) => res.status(404).render('error', { message: 'Page not found.' }));

  // Log the error server-side; never leak details to the browser.
  app.use((err, req, res, next) => {
    console.error(err);
    if (res.headersSent) return next(err);
    res.status(500).render('error', { message: 'Something went wrong.' });
  });

  return app;
}
