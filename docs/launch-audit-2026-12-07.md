# Skyfly launch audit — 7 December 2026 (before implementation)

Production: https://getskyfly.com, commit `bd8c1fb`. The deploy check passed 24 of 24 checks, with 81 migrations
and none pending. I read the code on `main` and this week's production checks. The settings listed below are
reported by name only; no secret values were read.

Legend: ✅ works and was verified · 🟡 built but incomplete or unverified · ⛔ missing or blocked · 👤 needs the owner.

## Phase 1 — Paystack (Skyfly's own subscription billing)

| Item | State | Detail |
|---|---|---|
| Existing payment architecture | ✅ | Two separate systems. (a) **Skyfly plan billing** through Skyfly's own Paystack account (`src/services/billing.js`, `src/routes/billing.js`, `/webhooks/paystack`, migration 054). (b) **Each business's own customer payments** (Stripe Connect, PayPal, Stripe payment links) in `src/services/payments.js`. They do not share keys or tables. |
| Plans | ✅ | Business Pro ₦199,000/month and Agency VIP ₦399,000/month (`src/lib/plans.js`), shown on the public pricing page. Plan-specific feature limits are not defined; both plans get the same features. |
| Transaction initialisation | ✅ | Owner only. Each payment gets a unique `SKY-SUB-<business>-<random>` reference. The exact amount in NGN is sent to Paystack's hosted checkout, and a pending row is recorded first. |
| Server-side verification | ✅ | The return page never trusts the browser: it calls `GET /transaction/verify/:reference` server-to-server. |
| Webhook signature | ✅ | HMAC-SHA512 of the raw body with the secret key, compared in constant time; anything unsigned gets 401. |
| Activation after success | ✅ | One transaction with a row lock. The plan activates only if the amount and currency match. It applies once: duplicates from the return page, the webhook or reconciliation never extend the plan twice. |
| Failed / abandoned / pending | ✅ | Failed and abandoned payments change nothing. Pending payments are re-checked after 15 minutes and marked abandoned after 24 hours. |
| Duplicate payments | ✅ | Idempotent per reference (tests). Two separate payments for the same business both extend the plan, back to back. |
| **Refunds and reversals** | ⛔ | `refund.processed` is ignored. A refunded payment keeps the plan active, and the status column cannot record "refunded". |
| **Test key in production** | ⛔ risk | With an `sk_test_…` key on the production server, **any real business could "pay" with a Paystack test card and get a real active plan**. Test-mode payments must only activate labelled test businesses. |
| Frontend manipulation | ✅ | Access is decided only by `businesses.subscription_status` and `subscription_expires_on`, set only by `applyPayment()`. An expired business sees only its subscription page; this is enforced in the workspace middleware. |
| Billing status and payment history | ✅ | The subscription page shows the status, paid-until date and the last 24 payments with their outcomes. |
| Renewal | 🟡 | Manual monthly payment; a renewal starts the day after the current paid-until date. Expiry reminders (14/7/3/0 days) go **only to the Super Admin**. The **business owner gets no warning** in the dashboard or by email. No automatic card charging; that would need Paystack subscriptions or authorisations and a decision from you. |
| Reconciliation and reminders job | 🟡 | Runs in the web process's job loop. On Render's free plan the web service sleeps after 15 idle minutes, so jobs only run while it is awake (the "wake-jobs" workflow helps). |
| Keys | 👤 | `PAYSTACK_SECRET_KEY` is not on Render and there is no tool to set it. `set-server-key` does not list it, and nothing checks the key with Paystack. Webhook URL to enter in Paystack: `https://getskyfly.com/webhooks/paystack`. |

## Phase 2 — Onboarding

| Step | State | Detail |
|---|---|---|
| 1 Registration | 🟡 built / ⛔ closed in production | Built: name, email, password (10+ characters), business name, phone, Terms acceptance, honeypot, per-IP limit, Turnstile bot check. **Production shows "Business registration opens soon"**: signup stays closed until the platform email sender and bot check pass their own launch checks. |
| 2 Login and authentication | ✅ | Login throttling (6th wrong attempt blocked for 15 minutes; live run 47729363354); separate Super Admin sign-in; sessions; account page; password change. |
| Email verification and password recovery | ⛔ in production | Built and tested, but they need Skyfly's email sender (`SKYFLY_NOTIFY_*` or `RESEND_API_KEY`), which is **not configured**. Password reset emails cannot be sent today. |
| 3 Business profile | 🟡 | The business is created at sign-up (name, phone). Category, location, offer and similar live in the **Media Buyer's advertising profile**, not in a first-run flow. |
| 4 Industry and business type | 🟡 | Industry is a free-text field in the Media Buyer profile. There is no business-type choice (products, services, both). |
| 5 Goals and challenges | 🟡 / ⛔ | Advertising goal only. Challenges are not asked anywhere. |
| 6 Cloudy-led onboarding | 🟡 | A real AI onboarding conversation exists (`src/services/mbOnboarding.js`, ChatGPT; `OPENAI_API_KEY` is set). It lives in AI Media Buyer → Overview, and a new owner is not taken there. |
| 7 Workspace creation | ✅ | Created at sign-up, with a trial of the platform's trial days (default 7). Tenant isolation verified live many times. |
| 8 Agent introduction and activation | ⛔ | The agents exist (Cloudy, Media Buyer, Researcher, Sales, Operations, Finance) with permission levels in Cloudy Command Center. A new owner is never introduced to them. |
| 9 Integration guidance | 🟡 | The Integrations page (now including Meta) and a Tracking pixel step on Overview. There is no guided checklist for a new owner. |
| 10 Plan selection and payment | 🟡 | The subscription page works, but the owner is not led there. Online payment depends on the Paystack key. |
| 11 Completion and dashboard | 🟡 | After sign-up the owner lands on the dashboard with no guided path and no completion state. |
| Mobile | 🟡 | Layouts are responsive; browser tests cover phone checkout and pages. There is no phone test of sign-up, onboarding or subscription. |

## Phase 3 — Meta (separate workstream; nothing here depends on Paystack or onboarding)

| Item | State | What remains |
|---|---|---|
| Meta developer app | ⛔ 👤 | No app exists. Create a Business-type app, owned by the portfolio that will own Skyfly. |
| OAuth / Facebook Login for Business | 🟡 built, off | Code and 19 stand-in tests are done. Needs `META_APP_ID`, `META_APP_SECRET` and optionally `META_LOGIN_CONFIG_ID` on Render, plus the redirect `https://getskyfly.com/meta/oauth/callback` registered in the app. |
| Marketing API permissions | 🟡 | Scopes requested: `ads_management`, `ads_read`, `business_management`, `pages_show_list`, `pages_read_engagement`. Standard access works for app role holders while in Development mode. |
| Business verification | 👤 | Needed for the **app-owning** portfolio before Advanced Access. Client businesses do not need it. |
| App Review / Advanced Access | 👤 | Needed before businesses whose people have no role on the app can connect. It requires a screencast of the live flow, so the app must exist first. |
| Ad account and Page connection | ✅ code / 🟡 live | Account picker, Page, Instagram and pixel selection, health checks. A System User token works today without Skyfly's app. |
| Token storage and renewal | ✅ code | AES-encrypted. The long-lived token (~60 days) is flagged 7 days before expiry; reconnection is one click. There is no automatic refresh, because Meta has no refresh token for user tokens. System User tokens do not expire. |
| Campaign creation and reporting | ✅ code / ⛔ live | Paused drafts, the owner's exact-budget launch, pause, budget actions, insights and the analyst, all tested against a stand-in Meta. Never run against a real account. |
| Testable before Meta approval | — | Everything above, against the stand-in Graph API (CI). Once the app exists: your own ad account in Development mode. Or now: a System User token from your own portfolio. |

## Phase 4 — Platform-wide blockers

| Area | State | Detail |
|---|---|---|
| Email sender (verification, reset, alerts) | ⛔ 👤 | Needs `RESEND_API_KEY` (Resend account plus DNS records for getskyfly.com), then "Activate public signup". |
| Bot check | ⛔ 👤 | Needs `CLOUDFLARE_API_TOKEN` (creates the Turnstile widget). |
| Always-on web service | ⛔ 👤 $ | The web service is on Render's **free plan**: it sleeps after 15 minutes. The first visitor waits about 30–60 s, Paystack webhooks can arrive while it sleeps (Paystack retries), and background jobs pause. Starter is about $7/month and needs your approval. The video worker is already on Starter. |
| Database and migrations | ✅ | 81 applied, none pending; point-in-time recovery available; daily encrypted backup and isolated restore verified 5 Dec. The plan is basic_1gb (1 GB disk). |
| Production security | ✅ / 🟡 | Content Security Policy, CSRF, login throttling, encrypted secrets, signed webhooks, Super Admin separation. 🟡 Terms and Privacy are drafts awaiting legal review. |
| Tenant isolation | ✅ | Live checks 6–7 Dec: every cross-business request refused (404/403). |
| Agent functionality | ✅ / 🟡 | Cloudy, Claudia, Media Buyer and the analyst were verified live (OpenAI). Anything touching Meta waits for a connection. |
| Integration reliability | 🟡 | WordPress and Telegram are verified up to the connection step only. Google Sheets needs `GOOGLE_SERVICE_ACCOUNT_JSON` for the built-in sheet method. |
| Subscription enforcement | ✅ / ⛔ | Enforced, but see the test-key risk above. The owner gets no expiry warning. |
| Error handling | ✅ | Typed errors give honest pages; payment and Meta failures are shown with the provider's message. |
| Mobile | 🟡 | See Phase 2: no phone test of sign-up, onboarding or billing. |
| Automated and end-to-end tests | ✅ | 855 unit and integration tests and CI browser tests, plus live checks (deploy, isolation, Media Buyer, video, Meta path). Missing: phone-sized sign-up, onboarding and billing journey. |

## What needs the owner (in order of impact)

1. **Paystack test secret key:** in GitHub → Settings → Secrets and variables → Actions, add `PAYSTACK_SECRET_KEY` = `sk_test_…`. In the Paystack dashboard (Test mode) → Settings → API Keys & Webhooks, set the Webhook URL `https://getskyfly.com/webhooks/paystack`. Do **not** send keys in chat.
2. **Email:** create a Resend account and add `RESEND_API_KEY`. Add `CLOUDFLARE_API_TOKEN` (Zone DNS edit plus Turnstile) for the DNS records and the bot check.
3. **Approve Render Starter** for the web service (about $7/month) before real customers: always on, so webhooks and jobs run reliably.
4. **Meta:** decide which portfolio owns Skyfly's Meta app, create it, then add the app ID and secret.
5. **Legal review** of the Terms and Privacy Policy.
6. Later: the Paystack **live** key, only with your explicit approval.

## Implementation plan (safe phases)

- **A — Billing hardening:**
  - test-mode payments activate only labelled test businesses;
  - refunds and reversals are recorded and shorten the paid period;
  - the owner sees expiry warnings across the dashboard;
  - `PAYSTACK_SECRET_KEY` can be set through the existing key workflow, after Paystack itself checks it;
  - tests with a stand-in Paystack.
- **B — Guided onboarding** (`/businesses/:id/welcome`), phone-first:
  1. business type, industry and location;
  2. goals and challenges;
  3. Cloudy conversation (the existing AI onboarding, embedded);
  4. meet the agents, and choose how much Cloudy may do;
  5. integrations checklist with real status;
  6. plan choice and payment;
  7. completion, then the dashboard.
  Answers are stored once and reused by the Media Buyer, which never asks them again. Covered by tests and a phone and desktop browser test.
- **C — Live verification:** deploy, the 24-check deploy test, live isolation, and a live onboarding run in a labelled test business. Once the test key is saved: a live Paystack test-mode payment in a test business only.
