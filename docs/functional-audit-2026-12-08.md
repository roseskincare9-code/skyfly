# Skyfly functionality audit, areas A–W (8 December 2026)

This audit classifies whether each feature actually works, not whether its page exists. It combines:
- the live production runs of 5–7 December, with their GitHub Actions run IDs, recorded in
  `docs/functional-verification-2026-12-06.md` and `docs/PROJECT-STATUS.md`;
- today's new tests and fixes.

A result obtained against a **stand-in** (a local imitation of Meta, Resend, Paystack, Telegram or WooCommerce) proves
Skyfly's own side only. It is **never** counted here as proof that the outside integration works.

**Classifications:**
- **Fully functional**: works end to end, verified on production, or with real providers where any are involved.
- **Partially functional**: the core works; one part is unverified or missing.
- **Awaiting authorization**: built and tested, but needs an outside account, key or approval to run for real.
- **Not implemented**
- **Failing**

| | Area | Classification | Evidence | What remains |
|---|---|---|---|---|
| A | Cloudy AI Director | **Fully functional** (read and prepare levels) | Live: an instruction ran `sales_summary` on the real AI (OpenAI). Staff 403, other owner 404. Execute-level tools are refused until the owner grants Execute (CI). | Execute-level writes were verified in CI only, so production records were not changed. Claude (Anthropic) has no key; OpenAI is used. |
| B | AI Media Buyer | **Partially functional** | Live: real AI onboarding conversation and analysis prompts, Claudia strategy (3 campaigns, 4 briefs), honest "no Meta account" on every Meta-dependent action. | Everything that reads or writes Meta ad data waits for a connected ad account (see G, H). |
| C | Research Agent (Buyer Research) | **Fully functional** | Live: a grounded run returned 107 sources and 26 verified findings; only approved research reaches the Media Buyer (CI). | — |
| D | Sales Agent | **Partially functional** | Live: lifecycle report and 7 customer segments. Customer journeys stay drafts until the owner activates them. | Sending to customers needs the email sender (Resend) or a Telegram bot, plus the owner's decision to activate. |
| E | Operations Agent | **Fully functional** | Live: order status and pending work read correctly; tasks are created and closed (CI and live). | Store write-back (WooCommerce) depends on P. |
| F | Financial Agent | **Fully functional** | Live: `sales_summary` and the revenue report; staff cannot see revenue. | — |
| G | Advertising campaign creation | **Awaiting authorization** | CI (stand-in Meta): builds are created PAUSED; launch needs typed confirmation and an authorised daily limit; a refused write is shown as failed. Live: "Connect a Meta ad account first". | A Meta app, App Review, and the owner connecting an ad account (Phase 7 report). |
| H | Advertising performance analytics | **Awaiting authorization** | CI (stand-in Meta): insights, analysis grounded on the fetched data, alerts. | Real Meta data. |
| I | Audience intelligence | **Partially functional** | Live: an audience plan built (10 audiences, 4 test ad sets, evidence labelled, marked "Meta NOT connected"). | Interest and audience-size checks in Meta. |
| J | Creative Studio and Video Studio | **Fully functional** (inside Skyfly) | Live: video render worker 12/12 (`skyfly-video`); creative library with iPhone playback; isolation 404. | Sending creatives to Meta depends on G. |
| K | Landing-page builder | **Fully functional** | Live: import an AI-made page or page address, publish, edit, republish, unpublish; checkout connected automatically. | — |
| L | Storefront and checkout | **Partially functional** | Live: cash on delivery end to end; one order per double submit; Skyfly prices only; upsell; WhatsApp hand-off. | A business's own online card payments need Skyfly's Stripe Connect / PayPal platform credentials (not set). |
| M | Customer management | **Fully functional** | Live: segments and retention report; staff restrictions. | — |
| N | Sales intelligence (Buyer Quality) | **Partially functional** | CI: cost per delivered customer, delivered vs cancelled, flagged waste. Live: delivered and cancelled counts from real orders. | Cost figures need Meta spend (G/H). |
| O | Business reporting | **Fully functional** | Live: dashboard, revenue report, analytics; currency separation (CI). | — |
| P | WordPress / WooCommerce | **Awaiting authorization** | Live: safety checks (private addresses and non-WordPress sites refused, nothing saved), staff 403, other owner 404. CI (stand-in): read, prepare, approve, apply. | A real store and its WooCommerce key, from the owner. |
| Q | Telegram | **Awaiting authorization** | Live: Telegram itself rejects a made-up token; the webhook without its secret gets 401. CI (stand-in): alerts and message approval. | A real bot (@BotFather) and a linked team chat. |
| R | Google Sheets and other integrations | **Partially functional** | CI: sheet sync, Apps Script method, recovery. Email automations are built (CI). | The built-in Sheets method needs `GOOGLE_SERVICE_ACCOUNT_JSON`; the live spreadsheet row check needs the owner's sign-in. Email automations need the email sender. |
| S | Team permissions | **Fully functional** | Live: staff open 5 permitted sections and get 403 on 11 others; cannot invite owners. Today: the same rules enforced by the mobile API (19 tests). | — |
| T | Business switching | **Partially functional** (by design) | One account belongs to **one business only** (database rule, migration 052). Switching works for Super Admin support access (audited). | An agency (Agency VIP) cannot manage several brands from one login today. That is a product decision: changing the rule needs your approval. The app and API already support several businesses per account. |
| U | Subscription enforcement | **Fully functional** | Live: an expired business sees only its subscription page. CI: test-mode payments never activate real businesses; refunds shorten the period. **Today: a Paystack live key is ignored until live billing is approved (`PAYSTACK_LIVE_APPROVED=yes`).** | The live Paystack test payment is planned for tomorrow. |
| V | Notifications | **Partially functional** | In-app: expiry banners for the owner, pending-order badge, Super Admin expiry alerts. Today: branded verification, reset, security and "workspace ready" emails (built and tested with a stand-in). | No email is sent in production until Resend is configured. Phone push: the app registers its token and the server stores it, but **sending push messages is not implemented yet** (next mobile step). |
| W | Mobile responsiveness | **Fully functional** for the customer journey | Today: the full registration → onboarding → checkout → dashboard journey on Pixel 7, iPhone 13 and desktop sizes, with no sideways scrolling (`test/e2e/journey.e2e.js`). Earlier: phone checkout, landing pages, Media Buyer. | The phone-size test runs Chromium; Safari's engine (WebKit) is supported by the test (`E2E_ENGINE=webkit`) but not run here, because WebKit is not installed in this environment. |

## Defects and weaknesses found in this round

| # | Finding | Severity | Status |
|---|---|---|---|
| 1 | A `sk_live_` Paystack key saved by mistake would have switched on **live** billing automatically. | High | **Fixed** (PR #141): needs `PAYSTACK_LIVE_APPROVED=yes`. Deployed and verified (24/24). |
| 2 | "Forgot password" had no bot check: anyone could make Skyfly email any address repeatedly (per-address and per-IP limits only). | Medium | **Fixed** (PR #142): Turnstile on forgot-password, audited refusals. Deployed and verified. |
| 3 | Skyfly's own emails were bare HTML with no layout, and no plain-text alternative designed. | Low | **Fixed** (PR #142). |
| 4 | Sign-in, registration and reset share a limit of 20 submissions per IP address per 15 minutes. Mobile networks in Nigeria commonly put many customers behind one shared address (carrier NAT), so at launch real customers could be refused together. | Medium (at launch) | **Mitigated**: the limit can now be raised with `AUTH_IP_LIMIT` without a code change. **Your decision**: suggested 60 at launch. Per-account limits, Turnstile and verification still apply. |
| 5 | Agencies cannot run several brands from one login (one business per account). | Product gap | Open: needs your decision (see T). |
| 6 | Phone push notifications are not sent yet. | Gap | Open: next mobile step (needs the Expo project, then APNs and FCM credentials). |
| 7 | The web service is on Render's free plan: it sleeps after 15 minutes, so the first visit is slow, webhooks are retried, and background jobs pause. | Medium (at launch) | Open: needs your approval of Render Starter (about $7/month). |

No cross-business data exposure was found. Every isolation test is unchanged and passing, and the new API has its own
isolation tests.
