// Reads and validates Skyfly's environment. Fails fast with a clear message
// so a misconfigured deploy never starts half-working.
import { readdirSync, readFileSync } from 'node:fs';
import { parseKey } from './lib/secrets.js';
import { setCredentialDefaults } from './lib/credentials.js';
import { readServiceAccount } from './services/googleSheetsApi.js';

function required(name) {
  const value = process.env[name];
  if (!value) {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return value;
}

function list(name) {
  return (process.env[name] || '').split(',').map((s) => s.trim().replace(/\/+$/, '')).filter(Boolean);
}

// SKYFLY_ENCRYPTION_KEYS_PREVIOUS: older keys (comma-separated, base64), only to read values during a key rotation.
// SKYFLY_LEGACY_CREDENTIALS=off: refuse unbound v1 values (set once the migration is verified; also refused after
//   LEGACY_READ_DEADLINE whatever this says).
// SKYFLY_CREDENTIAL_WRITE=v1: write the old format; only for the first rollout step (rollback safety).
// Paystack key format for ScaleForge Business Hub's payments: 'live' (sk_live_… or restricted rk_live_…), 'test'
// (sk_test_… or rk_test_…), or null for anything else (no key, a public key, a typo).
export function paystackKeyMode(raw) {
  const k = String(raw ?? '').trim();
  if (/^(sk|rk)_live_\S+$/.test(k)) return 'live';
  if (/^(sk|rk)_test_\S+$/.test(k)) return 'test';
  return null;
}

export function credentialOptions(env = process.env) {
  const previousKeys = String(env.SKYFLY_ENCRYPTION_KEYS_PREVIOUS ?? '').split(',').map((v) => v.trim()).filter(Boolean).map((v) => {
    try { return parseKey(v); } catch { throw new Error('SKYFLY_ENCRYPTION_KEYS_PREVIOUS must list 32-byte base64 keys, separated by commas'); }
  });
  const legacy = String(env.SKYFLY_LEGACY_CREDENTIALS ?? 'on').trim().toLowerCase();
  const write = String(env.SKYFLY_CREDENTIAL_WRITE ?? 'v2').trim().toLowerCase();
  return { previousKeys, legacyRead: !['off', 'no', 'false', '0'].includes(legacy), write: write === 'v1' ? 'v1' : 'v2' };
}

export function loadConfig() {
  const env = process.env.NODE_ENV || 'development';
  const isProduction = env === 'production';
  const sessionSecret = required('SESSION_SECRET');
  if (isProduction && sessionSecret.length < 32) {
    throw new Error('SESSION_SECRET must be at least 32 characters in production');
  }
  // On Render, the service's own address is known automatically, so PUBLIC_BASE_URL
  // is only needed when the dashboard moves to a custom domain.
  const renderUrl = process.env.RENDER_EXTERNAL_HOSTNAME ? `https://${process.env.RENDER_EXTERNAL_HOSTNAME}` : '';
  const publicBaseUrl = (process.env.PUBLIC_BASE_URL || renderUrl).replace(/\/+$/, '');
  if (isProduction && !publicBaseUrl) {
    throw new Error('PUBLIC_BASE_URL is required in production (e.g. https://your-service.onrender.com)');
  }

  const pagesBaseUrl = (process.env.PAGES_BASE_URL || '').replace(/\/+$/, '');
  // The platform's own domain once bought (e.g. skyfly.ng). Business subdomains live under it.
  const platformDomain = (process.env.PLATFORM_DOMAIN || '').trim().toLowerCase().replace(/^\.+|\.+$/g, '') || null;
  if (platformDomain && !/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(platformDomain)) throw new Error('PLATFORM_DOMAIN must be a domain name like skyfly.ng');
  const hostOf = (u) => (u ? new URL(u).hostname : null);
  if (pagesBaseUrl && hostOf(pagesBaseUrl) === hostOf(publicBaseUrl)) {
    // Same host would let page scripts read dashboard data. Refuse to start.
    throw new Error('PAGES_BASE_URL must use a different hostname from PUBLIC_BASE_URL');
  }

  setCredentialDefaults(credentialOptions());
  return {
    env,
    isProduction,
    port: Number(process.env.PORT) || 3000,
    databaseUrl: required('DATABASE_URL'),
    databaseSsl: process.env.DATABASE_SSL ? process.env.DATABASE_SSL === 'true' : isProduction,
    sessionSecret,
    // "true": anyone may sign up. "first": only while no account exists (creating the owner).
    allowSignup: ['true', 'first'].includes(process.env.ALLOW_SIGNUP),
    // Local development only: the first account becomes the platform owner. In production nobody becomes
    // a Super Admin by signing up; an existing Super Admin grants it (or scripts/grant-admin.mjs).
    adminBootstrapFirstAccount: !isProduction,
    signupFirstOnly: process.env.ALLOW_SIGNUP === 'first',
    // Public registration needs working email verification in production: without an email sender it stays
    // closed whatever Platform settings say.
    requireEmailForSignup: isProduction,
    // Cloudflare Turnstile (bot check) on registration. In production registration opens only with it set up.
    turnstile: process.env.TURNSTILE_SITE_KEY && process.env.TURNSTILE_SECRET_KEY
      ? { siteKey: process.env.TURNSTILE_SITE_KEY, secretKey: process.env.TURNSTILE_SECRET_KEY } : null,
    requireCaptchaForSignup: isProduction,
    // Production also requires the automatic launch checks to pass (src/services/launchChecks.js).
    requireLaunchChecks: isProduction,
    // Production: public registration opens only after a Super Admin's explicit approval (never just because keys were added).
    requireRegistrationApproval: isProduction,
    turnstileVerifyUrl: isProduction ? null : (process.env.TURNSTILE_VERIFY_URL || null),
    // The mobile app API (/api/v1). Off unless explicitly switched on.
    mobileApi: process.env.MOBILE_API_ENABLED === 'yes',
    // Per-account limits for sign-in, registration and password reset (src/lib/authThrottle.js).
    authThrottle: true,
    // TEMPORARY incident trace (src/lib/accessTrace.js): on in production unless ACCESS_TRACE=off.
    accessTrace: isProduction && process.env.ACCESS_TRACE !== 'off',
    // Sign-in / registration / reset POSTs per IP address per 15 minutes (default 20). Raise it with AUTH_IP_LIMIT
    // if many real customers share one address (mobile networks often do); per-account limits still apply.
    ...(Number(process.env.AUTH_IP_LIMIT) > 0 ? { authIpLimit: Math.min(Number(process.env.AUTH_IP_LIMIT), 1000) } : {}),
    // Owner-only deployments set up the Larose business automatically (AUTO_SETUP_LAROSE=false turns it off).
    autoSetupLarose: process.env.ALLOW_SIGNUP === 'first' && process.env.AUTO_SETUP_LAROSE !== 'false',
    // After publishing, Skyfly opens the page's public address to confirm it is live (LIVE_CHECK=off disables).
    liveCheck: process.env.LIVE_CHECK ? process.env.LIVE_CHECK === 'on' : isProduction,
    // Labelled test-mode demo site (/p/skyfly-demo/): on in production unless DEMO_SITE=off.
    demoSite: process.env.DEMO_SITE ? process.env.DEMO_SITE === 'on' : isProduction,
    // Websites allowed to submit orders from the browser, e.g. https://roseskincare9-code.github.io
    allowedOrigins: list('ALLOWED_ORIGINS'),
    publicBaseUrl,
    // Where Skyfly-hosted landing pages are served, on a different host from the dashboard.
    pagesBaseUrl,
    platformDomain,
    // Shown on Platform admin → System status (e.g. a free Render database's expiry date).
    databaseExpiresAt: process.env.DATABASE_EXPIRES_AT || null,
    // Lets the backup workflow download /admin/backup.json without anyone's password (long random value only).
    backupKey: String(process.env.SKYFLY_BACKUP_KEY || '').trim().length >= 32 ? String(process.env.SKYFLY_BACKUP_KEY).trim() : null,
    pagesHost: hostOf(pagesBaseUrl),
    dashboardHost: hostOf(publicBaseUrl),
    // The Render address keeps serving the dashboard, the API and /p/ pages after PUBLIC_BASE_URL moves
    // to a custom domain (e.g. getskyfly.com), so existing links and embedded pages keep working.
    dashboardAliases: [process.env.RENDER_EXTERNAL_HOSTNAME].filter((h) => h && h !== hostOf(publicBaseUrl)),
    // Set automatically by Render; the CNAME target for custom domains.
    renderHost: process.env.RENDER_EXTERNAL_HOSTNAME || null,
    // Encrypts pixel access tokens at rest. Without it, server-side Purchase events are unavailable.
    encryptionKey: parseKey(process.env.SKYFLY_ENCRYPTION_KEY),
    // Business-bound credential encryption (W6, docs/credential-encryption.md). Values are read here and also
    // registered as the defaults of src/lib/credentials.js by loadConfig below.
    credentials: credentialOptions(),
    // Skyfly's own Meta Pixel ("Skyfly" dataset). Used only on pages of the Skyfly-owned businesses
    // listed here (by slug) that have no Meta pixel of their own; customer businesses never get it.
    // The pixel ID is public. The Conversions API token and test code are optional secrets.
    skyflyPixel: {
      id: process.env.SKYFLY_META_PIXEL_ID ?? '1325736489534601',
      businesses: (process.env.SKYFLY_PIXEL_BUSINESSES ?? 'skyfly-demo').split(',').map((v) => v.trim()).filter(Boolean),
      accessToken: process.env.SKYFLY_META_ACCESS_TOKEN || null,
      testEventCode: process.env.SKYFLY_META_TEST_EVENT_CODE || null,
    },
    // Google Sheets API (service account): its key file's JSON in GOOGLE_SERVICE_ACCOUNT_JSON (server only).
    google: {
      ...(() => {
        // GOOGLE_SERVICE_ACCOUNT_JSON, also when typed with hyphens or other capitals
        // (e.g. "Google-service-account-json" in a Render environment group).
        const norm = (k) => k.toUpperCase().replace(/-/g, '_');
        const name = (process.env.GOOGLE_SERVICE_ACCOUNT_JSON ? 'GOOGLE_SERVICE_ACCOUNT_JSON' : null)
          ?? Object.keys(process.env).find((k) => norm(k) === 'GOOGLE_SERVICE_ACCOUNT_JSON' && process.env[k]) ?? null;
        if (name) {
          const { account, problem } = readServiceAccount(process.env[name]);
          return { serviceAccount: account, setting: name, problem };
        }
        // Or a key file uploaded as a Render "secret file" (mounted in /etc/secrets): the first service account key found.
        // A file whose name mentions Google but holds no usable key is reported, not silently skipped.
        let unusable = null;
        for (const dir of [process.env.SECRET_FILES_DIR || '/etc/secrets']) {
          let files = [];
          try { files = readdirSync(dir); } catch { continue; }
          for (const f of files.sort()) {
            let text = '';
            try { text = readFileSync(`${dir}/${f}`, 'utf8'); } catch { continue; }
            const { account, problem } = readServiceAccount(text);
            if (account) return { serviceAccount: account, setting: `secret file ${f}`, problem: null };
            if (!unusable && /google|service.?account/i.test(f)) unusable = { serviceAccount: null, setting: `secret file ${f}`, problem };
          }
        }
        return unusable ?? { serviceAccount: null, setting: null, problem: 'not set' };
      })(),
      apiBase: process.env.GOOGLE_SHEETS_API_BASE || 'https://sheets.googleapis.com',
      tokenUrl: process.env.GOOGLE_TOKEN_URL || 'https://oauth2.googleapis.com/token',
    },
    metaGraphBase: process.env.META_GRAPH_BASE || 'https://graph.facebook.com/v26.0',
    // Telegram Bot API (each business brings its own bot token; nothing to configure on the server).
    // TELEGRAM_API_BASE is a stand-in address for local tests only; production always uses Telegram itself.
    telegram: { apiBase: isProduction ? 'https://api.telegram.org' : (process.env.TELEGRAM_API_BASE || 'https://api.telegram.org') },
    // Facebook Login for the AI Media Buyer (Skyfly's own Meta app). Without it, owners connect with a System
    // User token. META_LOGIN_CONFIG_ID is optional (a "Facebook Login for Business" configuration).
    metaLogin: process.env.META_APP_ID && process.env.META_APP_SECRET ? {
      appId: String(process.env.META_APP_ID).trim(), appSecret: String(process.env.META_APP_SECRET).trim(),
      configId: process.env.META_LOGIN_CONFIG_ID ? String(process.env.META_LOGIN_CONFIG_ID).trim() : null,
    } : null,
    metaDialogBase: !isProduction && process.env.META_DIALOG_BASE ? process.env.META_DIALOG_BASE : 'https://www.facebook.com',
    // Cloudy, the AI media buyer (Anthropic Messages API). Server-side only; without the key the AI
    // Media Buyer pages still work (profile, Meta connection, live numbers, creatives) and say AI is off.
    cloudy: process.env.ANTHROPIC_API_KEY ? {
      apiKey: process.env.ANTHROPIC_API_KEY,
      model: process.env.CLOUDY_MODEL || 'claude-sonnet-5-5',
      // Claude as the Media Buyer's second analysis engine (same key; its own model setting).
      analysisModel: process.env.CLAUDE_ANALYSIS_MODEL || process.env.CLOUDY_MODEL || 'claude-sonnet-5-5',
      timeoutMs: Number(process.env.ANTHROPIC_TIMEOUT_MS) || 120000,
      apiBase: !isProduction && process.env.ANTHROPIC_API_BASE ? process.env.ANTHROPIC_API_BASE : 'https://api.anthropic.com',
    } : null,
    // ChatGPT, the Media Buyer's performance analyst (OpenAI Responses API). Server-side only. The model is
    // a setting (OPENAI_MODEL) so it can be upgraded without a code change. Without the key the Analysis
    // tab still shows Skyfly's own computed metrics and rule-based signals, and says ChatGPT is off.
    // Buyer research (Cloudy): web search through the same OpenAI key (RESEARCH_WEB_SEARCH=off turns it off; findings
    // are then labelled as unverified), a daily cap per business and a cap on searches per run, to keep costs low.
    research: {
      webSearch: process.env.RESEARCH_WEB_SEARCH !== 'off',
      dailyLimit: Number(process.env.RESEARCH_DAILY_LIMIT) || 6,
      maxToolCalls: Math.min(Number(process.env.RESEARCH_MAX_SEARCHES) || 6, 15),
      timeoutMs: Number(process.env.RESEARCH_TIMEOUT_MS) || 300000,
    },
    analyst: process.env.OPENAI_API_KEY ? {
      apiKey: process.env.OPENAI_API_KEY,
      model: process.env.OPENAI_MODEL || 'gpt-5',
      reasoningEffort: ['minimal', 'low', 'medium', 'high'].includes(process.env.OPENAI_REASONING_EFFORT) ? process.env.OPENAI_REASONING_EFFORT : 'medium',
      apiBase: !isProduction && process.env.OPENAI_API_BASE ? process.env.OPENAI_API_BASE : 'https://api.openai.com',
      timeoutMs: Number(process.env.OPENAI_TIMEOUT_MS) || 120000,
      dailyLimit: Number(process.env.OPENAI_DAILY_ANALYSES) || 30,
    } : null,
    tiktokApiBase: process.env.TIKTOK_API_BASE || 'https://business-api.tiktok.com/open_api/v1.3',
    // Must match the browser event (the SDK sends CompletePayment) so TikTok deduplicates them.
    tiktokPurchaseEvent: process.env.TIKTOK_PURCHASE_EVENT || 'CompletePayment',
    orderRateLimit: Number(process.env.ORDER_RATE_LIMIT) || 20,
    // Orders per business per 10 minutes from public pages (a flood of fake orders on one page can't
    // fill the database for everyone). Far above real demand: 50,000 visitors a day at 2% is ~7 per
    // 10 minutes on average.
    orderBusinessLimit: Number(process.env.ORDER_BUSINESS_LIMIT) || 1000,
    // Database connections of this server instance, and how long a query may run.
    dbPoolMax: Number(process.env.DB_POOL_MAX) || 20,
    dbStatementTimeoutMs: Number(process.env.DB_STATEMENT_TIMEOUT_MS) || 15000,
    // How long public data many visitors ask for is kept in memory (production: 30 s; changes saved in
    // the dashboard clear it at once). 0 = off (tests and local development, unless set).
    publicCacheMs: process.env.PUBLIC_CACHE_MS !== undefined ? Number(process.env.PUBLIC_CACHE_MS) : (isProduction ? 30000 : 0),
    // Fair share of the database for each business's public traffic (see src/lib/fairness.js).
    fairness: {
      readPerBusiness: Number(process.env.FAIR_READ_PER_BUSINESS) || 4,
      readTotal: Number(process.env.FAIR_READ_TOTAL) || 10,
      readQueue: Number(process.env.FAIR_READ_QUEUE) || 200,
      readWaitMs: Number(process.env.FAIR_READ_WAIT_MS) || 5000,
      orderPerBusiness: Number(process.env.FAIR_ORDER_PER_BUSINESS) || 3,
      orderTotal: Number(process.env.FAIR_ORDER_TOTAL) || 6,
      orderQueue: Number(process.env.FAIR_ORDER_QUEUE) || 100,
      orderWaitMs: Number(process.env.FAIR_ORDER_WAIT_MS) || 15000,
    },
    // Online payments (platform credentials, server-side only; each business connects its OWN account).
    // Stripe Connect (OAuth, Standard accounts): STRIPE_SECRET_KEY (sk_test_… / sk_live_…), STRIPE_CONNECT_CLIENT_ID
    // (ca_…), STRIPE_WEBHOOK_SECRET (whsec_… of the platform's Connect webhook endpoint).
    // PayPal partner onboarding: PAYPAL_CLIENT_ID, PAYPAL_CLIENT_SECRET, PAYPAL_PARTNER_MERCHANT_ID, PAYPAL_WEBHOOK_ID,
    // PAYPAL_ENV (sandbox | live), PAYPAL_BN_CODE (partner attribution ID, optional).
    payments: {
      stripe: process.env.STRIPE_SECRET_KEY && process.env.STRIPE_CONNECT_CLIENT_ID ? {
        secretKey: process.env.STRIPE_SECRET_KEY,
        clientId: process.env.STRIPE_CONNECT_CLIENT_ID,
        webhookSecret: process.env.STRIPE_WEBHOOK_SECRET || null,
        mode: String(process.env.STRIPE_SECRET_KEY).startsWith('sk_live_') ? 'live' : 'test',
        apiBase: isProduction ? 'https://api.stripe.com' : (process.env.STRIPE_API_BASE || 'https://api.stripe.com'),
        connectBase: isProduction ? 'https://connect.stripe.com' : (process.env.STRIPE_CONNECT_BASE || 'https://connect.stripe.com'),
      } : null,
      // Skyfly's own plan billing (Business Pro / Agency VIP, NGN): Skyfly's Paystack account.
      // PAYSTACK_SECRET_KEY (sk_test_… / sk_live_…) is used server-side only (API calls, webhook signatures).
      // A LIVE key (sk_live_…) is ignored unless PAYSTACK_LIVE_APPROVED is exactly "yes": saving a live key by
      // mistake can never start charging real money. keyHint (last 4 characters) is all the admin page shows.
      paystack: process.env.PAYSTACK_SECRET_KEY && (!String(process.env.PAYSTACK_SECRET_KEY).startsWith('sk_live_') || process.env.PAYSTACK_LIVE_APPROVED === 'yes') ? {
        secretKey: process.env.PAYSTACK_SECRET_KEY,
        mode: String(process.env.PAYSTACK_SECRET_KEY).startsWith('sk_live_') ? 'live' : 'test',
        keyHint: String(process.env.PAYSTACK_SECRET_KEY).trim().slice(-4),
        apiBase: !isProduction && process.env.PAYSTACK_API_BASE ? process.env.PAYSTACK_API_BASE : 'https://api.paystack.co',
        // NGN only, unless the owner confirms Paystack activated USD collection and settlement for Skyfly's
        // business profile (PAYSTACK_USD_ENABLED=yes). Even then USD is offered only once plans have USD prices.
        currencies: process.env.PAYSTACK_USD_ENABLED === 'yes' ? ['NGN', 'USD'] : ['NGN'],
      } : null,
      paystackLiveBlocked: String(process.env.PAYSTACK_SECRET_KEY ?? '').startsWith('sk_live_') && process.env.PAYSTACK_LIVE_APPROVED !== 'yes',
      // Course sales of ScaleForge Business Hub (NGN), on the Hub's OWN Paystack account (not Skyfly's billing
      // account): SCALEFORGE_PAYSTACK_SECRET_KEY, set through the "Set a Skyfly server key" workflow. It is used only
      // for that one business (found by its creation record, see services/setup.js) and only server-side. As with
      // billing, a live key is ignored unless SCALEFORGE_PAYSTACK_LIVE_APPROVED is exactly "yes"; a test key pays
      // test orders only, so a real customer can never be marked Paid by a test-mode payment.
      // The key may be a secret key (sk_live_/sk_test_) or a Paystack restricted key (rk_live_/rk_test_). A key in any
      // other format is ignored (payments stay closed), so an unknown key can never be taken for a test key.
      paystackOrders: paystackKeyMode(process.env.SCALEFORGE_PAYSTACK_SECRET_KEY) === 'test'
        || (paystackKeyMode(process.env.SCALEFORGE_PAYSTACK_SECRET_KEY) === 'live' && process.env.SCALEFORGE_PAYSTACK_LIVE_APPROVED === 'yes') ? {
        secretKey: String(process.env.SCALEFORGE_PAYSTACK_SECRET_KEY).trim(),
        mode: paystackKeyMode(process.env.SCALEFORGE_PAYSTACK_SECRET_KEY),
        // A restricted key cannot sign webhooks: with one, Skyfly accepts no webhook and relies on its own checks.
        restricted: String(process.env.SCALEFORGE_PAYSTACK_SECRET_KEY).trim().startsWith('rk_'),
        keyHint: String(process.env.SCALEFORGE_PAYSTACK_SECRET_KEY).trim().slice(-4),
        // Optional: the Paystack subaccount (ACCT_…) the Hub's checkouts settle into (its own bank account on the
        // shared Paystack account). Not set: the main account.
        subaccount: /^ACCT_[A-Za-z0-9]+$/.test(String(process.env.SCALEFORGE_PAYSTACK_SUBACCOUNT ?? '').trim()) ? String(process.env.SCALEFORGE_PAYSTACK_SUBACCOUNT).trim() : null,
        apiBase: !isProduction && process.env.PAYSTACK_API_BASE ? process.env.PAYSTACK_API_BASE : 'https://api.paystack.co',
      } : null,
      paypal: process.env.PAYPAL_CLIENT_ID && process.env.PAYPAL_CLIENT_SECRET && process.env.PAYPAL_PARTNER_MERCHANT_ID ? {
        clientId: process.env.PAYPAL_CLIENT_ID,
        clientSecret: process.env.PAYPAL_CLIENT_SECRET,
        partnerMerchantId: process.env.PAYPAL_PARTNER_MERCHANT_ID,
        webhookId: process.env.PAYPAL_WEBHOOK_ID || null,
        bnCode: process.env.PAYPAL_BN_CODE || null,
        mode: process.env.PAYPAL_ENV === 'live' ? 'live' : 'test',
        apiBase: !isProduction && process.env.PAYPAL_API_BASE ? process.env.PAYPAL_API_BASE
          : process.env.PAYPAL_ENV === 'live' ? 'https://api-m.paypal.com' : 'https://api-m.sandbox.paypal.com',
      } : null,
    },
    // Local development only: send emails to a stand-in provider instead of the real one.
    emailApiBase: isProduction ? null : (process.env.EMAIL_API_BASE || null),
    // Skyfly's own sender for order notifications and address verification, used for businesses that
    // have not connected their own email provider (Email → Sending setup). Server-side only.
    notifyEmail: process.env.SKYFLY_NOTIFY_API_KEY && process.env.SKYFLY_NOTIFY_FROM ? {
      provider: process.env.SKYFLY_NOTIFY_PROVIDER || 'resend',
      apiKey: process.env.SKYFLY_NOTIFY_API_KEY,
      fromEmail: process.env.SKYFLY_NOTIFY_FROM,
      fromName: process.env.SKYFLY_NOTIFY_FROM_NAME || 'Skyfly',
    } : null,
  };
}
