# Skyfly: functionality verification and production readiness audit (6 December 2026)

**Production commit after the audit:** `82b531c` (PR #131); the audit ran on `562fd49` (PR #130). Render service `skyfly` (`srv-db8dgdhsrm7s73e959qg`), https://getskyfly.com.

**Deployment checks:**
- `562fd49`: Verify deployment run 47684273362, 24 / 24 checks pass; `/healthz` 200; 78 migrations applied, latest `079_wordpress_telegram.sql`, 0 pending.
- `82b531c`: Verify deployment run 47685565545, 24 / 24; 0 pending migrations.

**Bottom line:** Skyfly is **not fully verified**. Everything that can run without outside accounts or credentials passed, in CI and on production. Four parts depend on outside accounts and remain **BLOCKED**:
- Meta advertising execution;
- email (public sign-up, password reset and email automations);
- subscription payments;
- real WordPress and Telegram accounts.

Two stale live checks were found and corrected:
- the access check;
- La Rose's pixel check, which looked for a button the page no longer has.

One low-severity application defect was found and fixed (#131): a failed Claudia strategy had no "Run it again" button.

## How things were checked

Every live check used only the restricted live-test accounts (`e2e-…@skyfly.invalid`) and businesses labelled "(test)".
- Test orders went only to the test businesses, never to La Rose's sales data.
- No customer message was sent, and no automation was activated.
- No money was spent or charged, nothing was changed in Meta, and nothing was uploaded to Meta.
- Gmail stays deferred.
- AIVORA was not touched. One read-only key-status check listed a key on the AIVORA service and changed nothing.

| Where | What it means |
|---|---|
| **live** | Checked on https://getskyfly.com by a GitHub Actions workflow (run ID given) |
| **CI** | GitHub Actions on a throwaway database: unit and integration tests (821) and 10 browser suites |
| **stand-in** | The test ran Skyfly for real but replaced Meta, OpenAI, Anthropic, WooCommerce or Telegram with a local server that records requests. This proves Skyfly's side of the workflow, not the outside service |

The status columns A–H follow the owner's definitions:
- A: Implemented;
- B: Merged;
- C: Deployed;
- D: Page/UI verified;
- E: Functional workflow verified;
- F: Integration verified (the real outside service);
- G: Security verified;
- H: Production verified.

Symbols: ✅ yes · ◐ partly · ⛔ blocked by an outside account or credential · — not applicable.

## 1. Feature inventory and verification matrix

Every feature below is in `main` at `562fd49` and deployed, so A, B and C are ✅ for all rows.

The inventory covers:
- 26 route files, 50 services and 79 migration files;
- 99 unit/integration test files;
- 10 local and 27 live browser suites.

| # | Feature (code) | D | E | F | G | H | Classification | Evidence / what remains |
|---|---|---|---|---|---|---|---|---|
| 1 | **Cloudy AI Command Center** (`director.js`, `services/director.js`; 25 tools in read / prepare / execute levels; tasks; per-connector permissions; activity log) | ✅ | ✅ | ✅ OpenAI | ✅ | ✅ | **PARTIALLY VERIFIED** | **live** 47679733476: one instruction ran `sales_summary` on the live AI engine; staff 403, other owner 404. **CI**: execute tools refused until the owner sets Execute; then they work and are logged. *Remains:* execute-level tools (`update_order_status`, `complete_task`, `apply_store_order_status`, `notify_team_telegram`) were not run on production, because that changes records |
| 2 | **Six agents** (Cloudy, Financial, Operations, Sales, Researcher, Media Buyer) | ✅ | ✅ | ◐ | ✅ | ◐ | **PARTIALLY VERIFIED** | **CI** `cloudy-workforce`: one instruction runs all six agents through 11 tool steps. Meta not connected → `ad_performance` refused and reported honestly. High-impact work only prepared (no store write, customer message left for approval). Another business's data never reaches the AI. **live**: Finance (`sales_summary`), Researcher (research run), Sales (lifecycle) and Operations (orders) work. *Remains:* the Media Buyer's Meta tools (`ad_performance`, `ad_profitability`, `prepare_ad_change`) need a connected Meta account (blocked, row 18) |
| 3 | **AI Media Buyer and Claudia** (`mediaBuyer.js`, 54 routes; `analyst`, `cloudy`, `strategist`, `builder`, `actions`, `mbOnboarding`) | ✅ | ✅ stand-in | ⛔ Meta | ✅ | ◐ | **PARTIALLY VERIFIED; Meta execution BLOCKED** | See section 2. **CI** browser suite `media-buyer` (14 steps, new in #130) and 10 HTTP-level Media Buyer test files. **live** C1–C3, C6–C12: real AI answer; honest "no Meta account"; drafts and plans refused without Meta. Claudia: live 47685637882 (5 / 5) |
| 4 | **Buyer Research Intelligence** (`research.js`) | ✅ | ✅ | ✅ web search + AI | ✅ | ✅ | **VERIFIED** | **live** 47679934319: a research run finished grounded: 107 sources; 26 verified findings, 7 estimates, 0 hypotheses; 4 competitors. **CI**: only APPROVED research is used by the Media Buyer (browser suite step 8) |
| 5 | **Buyer Quality Intelligence** (`buyerQuality.js`, Buyers page) | ✅ | ✅ | ◐ | ✅ | ◐ | **PARTIALLY VERIFIED** | **CI** browser suite: 3 delivered / 2 cancelled, cost per delivered customer NGN 20,000 (NGN 6,000 for the winning campaign), "no delivered customers yet" for the campaign that only spent, flagged in the analysis. Orders are only read; no customer details reach the AI. *Remains:* the same page with La Rose's real orders and real Meta spend (needs a connected Meta account) |
| 6 | **Meta Audience Intelligence** (`audiences.js`) | ✅ | ✅ | ⛔ Meta | ✅ | ◐ | **PARTIALLY VERIFIED** | **live** 47680294862: a plan built (10 audiences, 4 test ad sets, evidence labelled), correctly marked "Meta NOT connected"; other owner 404. *Remains:* checking interests and audience sizes in Meta needs a connected account |
| 7 | **Campaign creation and management** (plan → build PAUSED → launch with an authorised daily limit; approved changes) | ✅ | ✅ stand-in | ⛔ Meta | ✅ | ◐ | **BLOCKED (real Meta)** | **CI** `media-buyer-builder`: build creates everything PAUSED; launch needs typed confirmation and an authorised limit. **CI** browser suite: a prepared change writes nothing before approval; a refused write is shown as `failed`, never as done. **live** C9, C10: "Connect a Meta ad account first". *Remains:* any build, launch or change in a real ad account (Meta app + App Review + owner authorisation) |
| 8 | **Creative briefs and creative management** (Creative Library, AI review, briefs) | ✅ | ✅ | ◐ | ✅ | ◐ | **PARTIALLY VERIFIED** | **live** M1–M4: iPhone video byte ranges, real-browser playback, other owner 404, clean-up. **CI**: brief generation (stand-in AI). *Remains:* brief generation and AI creative review were not run on production in this audit (to save AI credits); covered by earlier live runs in `docs/launch-readiness-2026-12.md` |
| 9 | **Landing-page builder** (`landingPages.js`, `pageEditor.js`, packages, universal import) | ✅ | ✅ | — | ✅ | ✅ | **VERIFIED** | **CI** `landing-page`, `packages`, `sandbox-compat`. **live** 47681829641 I, I2, K: import an AI-made page and a page by web address, publish (checkout connected automatically), edit, republish at the same address, unpublish |
| 10 | **Website and hosting tools** (Skyfly-hosted pages, images, speed; subdomains, platform domains) | ✅ | ✅ | ◐ | ✅ | ◐ | **PARTIALLY VERIFIED** | **live** 47681738247 A–I: sandboxed page, WebP images, gzip. **live** perf 47683465655: hosted page 0.6 s desktop, 3.2 s on a throttled phone. *Remains:* business custom domains and subdomain DNS were not tested live (needs `CLOUDFLARE_API_TOKEN` and a domain) |
| 11 | **Storefront and checkout** (cash on delivery, upsell, WhatsApp hand-off, idempotency) | ✅ | ✅ | — | ✅ | ✅ | **VERIFIED** (cash on delivery) | **live** hosting and import: Skyfly prices only; honest error on a failed save; one order per double submit; upsell priced by Skyfly; WhatsApp after the save; another business's product refused (400). Online card payments: row 25 |
| 12 | **Orders and order management** | ✅ | ✅ | — | ✅ | ✅ | **VERIFIED** | **live**: test orders appear exactly once in the right business, with options, delivery and total; other businesses' orders 404. **CI** `checkout`, `tracking`, `orders` tests |
| 13 | **Customer management and segmentation** | ✅ | ✅ | — | ✅ | ✅ | **VERIFIED** | **live** 47681337516: 7 segments and the retention report; staff see segments but not revenue |
| 14 | **Customer lifecycle automation** (journeys) | ✅ | ✅ | ⛔ email | ✅ | ◐ | **PARTIALLY VERIFIED** | **live**: 5 journeys stay drafts (nothing activated); the abandoned-checkout journey needs marketing consent. *Remains:* sending, which needs a platform email sender and an owner decision to activate |
| 15 | **Email automation** (`email.js`, `emailAutomation`, providers) | ✅ | ✅ | ⛔ | ✅ | ⛔ | **BLOCKED** | **CI** `email-automation`, `workspaces` suite (an automation is built). *Remains:* no email sender is configured on production (`SKYFLY_NOTIFY_*` / `RESEND_API_KEY`); no email was sent |
| 16 | **WordPress / WooCommerce** | ✅ | ✅ stand-in | ⛔ | ✅ | ◐ | **BLOCKED** | **live** 47681536089 (8 / 8): private addresses refused, non-WordPress site refused, nothing saved, staff 403, other owner 404, phone layout. **CI**: read, prepare, approve, apply. *Remains:* a real site (owner creates a WooCommerce key) |
| 17 | **Telegram** | ✅ | ✅ stand-in | ◐ | ✅ | ◐ | **BLOCKED** | **live** 47681536089: a made-up token is refused by Telegram itself (the server reaches Telegram); webhook without its secret 401. *Remains:* a real bot (owner, @BotFather) and a linked team chat |
| 18 | **Meta Ads integration** (System User token, Facebook Login, reads, actions) | ✅ | ✅ stand-in | ⛔ | ✅ | ⛔ | **BLOCKED** | Facebook Login is off: no `META_APP_ID` / `META_APP_SECRET` on the server (live C4, C5; key check 47679068614). The read-only check of La Rose's real ad account (validation run 47679150956) **could not run**: it needs a Render one-off job, and the free plan does not offer jobs. Whether La Rose's account is connected was therefore not verified |
| 19 | **MCP server and external AI access** (`mcp.js`, API keys) | ✅ | ✅ | ✅ | ✅ | ✅ | **VERIFIED** | **live** 47679733476: no key → 401; a temporary key with MCP access: 21 tools, no execute tools, a read tool works, calls logged; revoked key → 401 |
| 20 | **Business onboarding and workspace management** | ✅ | ✅ | ⛔ email | ✅ | ◐ | **PARTIALLY VERIFIED** | **live** 47679274499 / 47681829641 T1–T5, T7, T8: invitation registration, sign-in and sign-out, removal, phone layout. *Remains:* public sign-up (closed until email and bot check are set up); creating businesses and renewal on production (T9 needs the platform owner's sign-in secrets) |
| 21 | **Staff accounts and permissions** | ✅ | ✅ | — | ✅ | ✅ | **VERIFIED** | **live**: staff open 5 permitted sections, 11 others 403, cannot invite owners; refused from Media Buyer, Cloudy, WordPress, Telegram, revenue report and email |
| 22 | **Approvals and audit logs** | ✅ | ✅ | ◐ | ✅ | ◐ | **PARTIALLY VERIFIED** | **CI** browser suite: an approved recommendation records the decision and writes nothing to Meta; prepared changes need approval. **live**: journeys stay drafts; Cloudy activity log records MCP calls. *Remains:* the Super Admin audit view on production (needs the owner's sign-in) |
| 23 | **Analytics and reporting** (dashboard, revenue report, analytics, Cloudy reports) | ✅ | ✅ | — | ✅ | ✅ | **VERIFIED** | **live**: owner sections open; staff refused revenue and analytics; `sales_summary` on the live engine. **CI**: figures and currency separation |
| 24 | **Media library and asset management** | ✅ | ✅ | — | ✅ | ✅ | **VERIFIED** | **live** M1–M4 |
| 25 | **Payment and subscription infrastructure** (Paystack subscriptions; per-business Stripe/PayPal; payment-link callbacks) | ✅ | ✅ stand-in | ⛔ | ✅ | ◐ | **BLOCKED** | **live**: pricing and subscription pages 200; unsigned payment webhooks refused (deploy check). **CI** `payments`, `plan-billing`, `stripe-payment-links`. *Remains:* `PAYSTACK_SECRET_KEY`; no real charge was attempted (not allowed in this audit) |
| 26a | **Tracking and pixels** (Meta, TikTok, X; Skyfly pixel; server-side events) | ✅ | ✅ | ◐ | ✅ | ✅ | **VERIFIED (browser side)** | **live** 47681829641 L1–L7, C1–C4: IDs added from the dashboard appear once on the live page, switching one off removes only it, other owners 404, La Rose's 10 pixels unchanged. **live** 47684948530 on La Rose's real page (7 / 7): every one of its 10 pixels fires PageView, InitiateCheckout, Lead and Purchase once, with the saved total and event ID; no Purchase for a failed save; no duplicate on refresh. Hits intercepted, nothing sent to Meta, no order created. Server-side Purchase events: *not re-run* (live integrations check needs the owner's sign-in) |
| 26b | **Google Sheets sync and Apps Script** | ✅ | ✅ | ◐ | ✅ | ◐ | **PARTIALLY VERIFIED** | **CI** (5 test files). *Remains:* the live spreadsheet row check (owner's sign-in) |
| 26c | **Abandoned checkouts** | ✅ | ✅ | — | ✅ | ◐ | **PARTIALLY VERIFIED** | **CI** browser suite `abandoned`. *Remains:* not re-run on production in this audit |
| 26d | **Sign-in abuse protection, Terms and Privacy** | ✅ | ✅ | — | ✅ | ✅ | **VERIFIED** | **live** 47679232132: 6th wrong password → 429 for 15 min (business and Super Admin); unknown addresses answer the same |
| 26e | **Password reset and account recovery** | ✅ | ✅ | ⛔ | ✅ | ◐ | **BLOCKED** | **live** access 47684420681: the page honestly says reset by email is not available; invalid links 404 / 410. Needs an email sender |
| 26f | **Super Admin** (businesses, subscriptions, platform settings, backups) | ✅ | ✅ | — | ✅ | ◐ | **PARTIALLY VERIFIED** | **live**: unknown accounts get 404 for `/admin`; sign-in rate-limited. Daily encrypted database backup succeeds (latest run 47638292237, 6 Dec); isolated restore test passed (47529334441, 5 Dec). *Remains:* Super Admin pages on production (owner's sign-in) |
| 26g | **WhatsApp Conversion Audit, monitoring alerts** (Media Buyer) | ✅ | ✅ stand-in | ⛔ Meta | ✅ | ⛔ | **BLOCKED** | **CI** `media-buyer-analyst`, `media-buyer-multi-ai`. Need Meta data |
| 26h | **Deployment, health, security headers, migrations** | ✅ | ✅ | — | ✅ | ✅ | **VERIFIED** | **live** 47684273362: 24 / 24 |
| 26i | **Tenant isolation** (every route) | — | ✅ | — | ✅ | ✅ | **VERIFIED** | See section 4 |

Not implemented: nothing in the requested list is missing from the code.

## 2. Media Buyer deep verification (Phase 3)

The new browser suite `test/e2e/media-buyer.e2e.js` (PR #130, runs in CI on every PR) drives:
- a real Skyfly server;
- a stand-in Meta Graph API, which **refuses every write**;
- a stand-in OpenAI server that records every prompt.

The test data are two labelled test businesses, one staff member, products, a profile, one approved and one unapproved research report, and five orders tagged to the test campaigns (three delivered, two cancelled).

| # | Point | Result | How |
|---|---|---|---|
| 1 | Business identity | ✅ | Cloudy's prompt has the business name, profile and products. The analysis prompt identifies the business by its profile (offer, prices) and products, not by name |
| 2 | Products and offers | ✅ | Both prompts contain the product and offer; another business's product never does |
| 3 | Ad accounts | ✅ stand-in · ⛔ real | Wrong token: Meta's refusal is shown and nothing is saved. Valid token: account connected, token stored encrypted, never in the page |
| 4 | Pixels and events | ✅ stand-in · ⛔ real | The connection records the account's Page and pixel |
| 5 | Campaigns and performance | ✅ stand-in · ⛔ real | Analysis lists this account's campaigns from Meta's figures |
| 6 | Spend analysis | ✅ stand-in | Cost per delivered customer, spend per campaign |
| 7 | Delivered vs cancelled orders | ✅ | 3 delivered, 2 cancelled, per campaign; orders unchanged |
| 8 | Uses Buyer Quality Intelligence | ✅ | `buyer_quality` with the delivered counts is in both prompts |
| 9 | Uses approved research and audience plans | ✅ | The approved research is in Cloudy's prompt; the unapproved one is not. Audience plans: **CI** `audience-intelligence`, `claudia-strategy` |
| 10 | Strategies | ✅ live | Claudia 47685637882: 3 campaigns, 4 briefs, readiness and evidence labels; "not ready" because Meta is not connected |
| 11 | Campaign structures and creative briefs | ✅ stand-in | **CI** `media-buyer-builder`, `claudia-strategy`. Real builds blocked |
| 12 | Missing Meta connection | ✅ CI + live | The page says so; no Analyze button; Buyers page "No Meta ad account is connected"; the AI is told "no advertising data is available"; drafts and plans refused (live C3, C7, C9, C10) |
| 13 | Estimated vs verified results | ✅ | Research and strategy label evidence (verified / estimate / hypothesis, live); the analysis is grounded against the fetched data (CI `media-buyer-analyst`: invented figures and campaigns are dropped) |
| 14 | Spend without customers | ✅ | "Waste campaign spent 42,000 NGN with no delivered customer" flagged; the Buyers table shows "no delivered customers yet" |
| 15 | Permissions and approvals | ✅ | Staff 403, other owner 404 (CI and live). A recommendation approval writes nothing to Meta |
| 16 | Cannot launch or spend without authorisation | ✅ stand-in | Nothing is written before approval. Builds are PAUSED; launch needs typed confirmation and an authorised daily limit (CI). When Meta refused the approved write, the item showed `failed` with Meta's reason, not success |

**What is NOT verified:** any read from, or write to, a **real** Meta ad account. This includes:
- La Rose's account 1748876806431046, Page 102496176129132 and pixel 1395209215400304;
- reading real campaigns and spend;
- building a PAUSED campaign;
- launching;
- applying a pause or budget change.

These need the Meta app (`META_APP_ID`, `META_APP_SECRET`, `META_LOGIN_CONFIG_ID`, App Review) or a System User token connected by the owner, and, for the read-only check, a Render plan with one-off jobs. **Advertising execution is not verified.**

## 3. Six agents and orchestration (Phase 4)

**Independently:**
- Financial: live `sales_summary`.
- Researcher: live research run.
- Sales: live lifecycle.
- Operations: live orders and import.
- Media Buyer: live AI answers and honest refusals; the Meta part is blocked.
- Cloudy: live Command Center and MCP.

**Through Cloudy (CI `cloudy-workforce`, `cloudy-director`):**
- One instruction runs all six agents, covering the 25-tool catalogue.
- A refused step is reported, not hidden.
- Execute tools are refused until the owner sets Execute; "Off" blocks even read tools.
- Store changes and customer messages wait for approval; only the team note was sent.
- Another business's Cloudy cannot see this business's store, bot or prepared work.
- No customer contact details reach the AI.

## 4. Security and isolation (Phase 6)

| Check | Result |
|---|---|
| Three accounts in three businesses (La Rose staff, 3-in-1 staff, new owner), live 47679274499 | ✅: each lands in its own business. For every pair: 20 pages and 5 writes refused (404/403), the other business's name never shown, Super Admin area 404 |
| Two owners × every section of 9 other businesses, live 47681829641 T2–T3 | ✅: 14 sections each → 404; 13 pages and the orders CSV show no foreign data or secrets |
| Every route of every workspace section with another business's IDs | ✅ CI isolation sweep (now including Cloudy, payments, WordPress, Telegram; #125) |
| Media Buyer, Cloudy, WordPress, Telegram: staff and other owners | ✅ live (403 / 404), and CI browser suite |
| Secrets | ✅ live C12: no token or key in any Media Buyer page; CI: the Meta token is stored encrypted and never shown |
| Sign-in abuse | ✅ live 4 / 4 |

## 5. Connector matrix (Phase 5)

| Connector | Implemented | Deployed | Connection available | Real account connected | Authentication | Read | Write | Error handling | Revocation | Permissions |
|---|---|---|---|---|---|---|---|---|---|---|
| Skyfly (internal) | ✅ | ✅ | ✅ | ✅ | ✅ session | ✅ live | ✅ live (test orders) | ✅ | — | ✅ |
| OpenAI (ChatGPT) | ✅ | ✅ | ✅ | ✅ key accepted, `gpt-5` (47679110559) | ✅ | ✅ live | — | ✅ CI (bad key, quota, timeout, malformed) | — | — |
| Anthropic (Claude) | ✅ | ✅ | ⛔ no key | ✗ | CI only | CI | — | CI | — | — |
| Meta Ads | ✅ | ✅ | ◐ token form only; Facebook Login off | ✗ not verified | CI (stand-in) | CI | CI (refused write shown honestly) | ✅ CI | ✅ CI (disconnect) | ✅ |
| WordPress / WooCommerce | ✅ | ✅ | ✅ | ✗ | live refusals | CI | CI | ✅ live | CI | ✅ live |
| Telegram | ✅ | ✅ | ✅ | ✗ | live (Telegram refused a bad token) | CI | CI | ✅ live | CI | ✅ live |
| MCP (external AI clients) | ✅ | ✅ | ✅ | ✅ temporary test key | ✅ live | ✅ live | none offered (no execute tools) | ✅ live | ✅ live | ✅ live |
| Email providers | ✅ | ✅ | ⛔ no sender | ✗ | CI | — | CI | CI | — | ✅ |
| Google Sheets | ✅ | ✅ | ✅ | La Rose's sheet (earlier live runs) | — | not re-run | not re-run | CI | — | ✅ |
| Paystack / Stripe / PayPal | ✅ | ✅ | ⛔ Paystack key | ✗ | CI | — | — | ✅ unsigned webhooks refused live | — | ✅ |
| Cloudflare (bot check, DNS) | ✅ | ✅ | ⛔ token | ✗ | — | — | — | ✅ honest "not configured" | — | — |

## 6. Live production results in this audit

| Check | Run | Result |
|---|---|---|
| Deployment verification (`562fd49`) | 47684273362 | 24 / 24 |
| Access and entry points | 47684420681 | 10 / 10 (after the stale check was fixed in #130; first run 47679192802 failed on it) |
| Sign-in abuse protection | 47679232132 | 4 / 4 |
| Onboarding readiness (tenancy, three-business isolation, Cloudy, media) | 47679274499 | All runnable checks pass; T6, T6b, T9, C4, C5 blocked; the two sign-up checks fail because registration is closed (no email sender) |
| Cloudy Command Center and MCP | 47679733476 | 8 / 8 |
| Buyer Research | 47679934319 | 4 / 4 |
| Audience Intelligence | 47680294862 | 5 / 5 |
| Claudia strategy | 47685637882 (on `82b531c`) | 5 / 5. The strategy interrupted earlier (47680545567, during #130's deploy; 47684381849 found no way to rerun it) was rerun with the new "Run it again" button: version 3, readiness "not ready" (no Meta), 3 campaigns, 4 briefs, evidence labelled (6 own data, 1 estimate, 3 hypotheses); other owner 404 |
| Lifecycle | 47681337516 | 8 / 8 |
| WordPress and Telegram | 47681536089 | 8 / 8 |
| Hosting (demo page) | 47681738247 | A–I pass; J, K blocked (owner sign-in) |
| Import, hosting with sign-in, tenancy, tracking (suite "all") | 47681829641 | All pass, including the J and K hosting checks; T6, T6b, T9 blocked |
| La Rose pixel check | 47684948530 | 7 / 7 (with the updated check; the first two runs 47683396898 and 47684362331 were started with the wrong address, and 47684379569 failed on the missing "Order Power Glow" button) |
| Page speed | 47683465655 | Measured (see row 10) |
| OpenAI key and engine | 47679110559 | pass: key accepted, one request answered in 1.7 s |
| Meta / AI key status | 47679068614 | OpenAI set and accepted; Anthropic and the Meta app keys not set |
| Media Buyer read-only check of La Rose's real ad account | 47679150956 | **could not run**: Render free plan has no one-off jobs |

CI for PR #130:
- unit tests 821 / 821 (run 47680232846);
- browser suites 10 / 10, including the new Media Buyer suite (run 47679844366).

## 7. Findings and fixes (Phase 7)

| # | Finding | Kind | Status |
|---|---|---|---|
| 1 | The access check expected `/` to redirect to sign-in. `/` has been the public homepage since #67, so the check failed on production | Stale test | **Fixed** in #130; live 10 / 10 |
| 2 | The live pixel check was started with the custom domain, but it accepts only the Render address. It refused to start | Audit script (this session) | Re-run with the Render address |
| 2b | The live pixel check clicked "Order Power Glow". La Rose's page has had no such button since its 21–23 Nov package update, so the check timed out. All pixels still fired | Stale test | **Fixed** in this documentation PR (opens the form with the page's "Order Now" button); live 7 / 7 (47684948530) |
| 3 | The live strategy check ran while #130's deploy restarted the server. The run stayed "running"; Skyfly marks such runs failed after 15 minutes ("the server restarted. Run it again") | Audit timing (this session) | Re-run after the fix below |
| 7 | **A failed Claudia strategy had no way to run it again on its page.** The Update button was shown only for completed strategies. The owner had to start a new strategy from the tab and lost the version history. Found because of finding 3 | **Application defect, low** | **Fixed**, #131: the page shows "Run it again", which reruns the same strategy and keeps earlier versions. New regression test fails without the fix. CI 822 / 822 and browser suites pass; deployed as `82b531c` |
| 4 | Media Buyer had no browser-level workflow test (HTTP-level only) | Coverage gap | **Fixed** in #130 |
| 5 | The analysis prompt identifies the business by profile and products, not by name | Observation | No change (not a defect; Cloudy's prompt includes the name) |
| 6 | The read-only check of a real Meta account needs Render one-off jobs, which the free plan lacks | Limitation | Owner decision (row 18) |

Changes merged in this audit:
- **#130**: test-only;
- **#131**: application fix for finding 7;
- **the documentation PR**: this report, the status file and the pixel-check update.

## 8. Owner actions to finish verification

1. **Meta:** create Skyfly's Meta app and set `META_APP_ID`, `META_APP_SECRET`, `META_LOGIN_CONFIG_ID` on Render; submit App Review. Or, as a first step, connect La Rose's ad account with a System User token on the Media Buyer settings page. Then run the read-only check:
   - move the Render service to a plan with one-off jobs (Starter, about $7/month, which also stops the service sleeping);
   - or confirm in the dashboard that the account, Page and pixel appear.
2. **Email:** set `SKYFLY_NOTIFY_*` / `RESEND_API_KEY` and the bot check (`CLOUDFLARE_API_TOKEN`, Turnstile keys), then activate public sign-up. This unblocks:
   - public sign-up;
   - password reset;
   - email automations;
   - journey sending.
3. **Payments:** `PAYSTACK_SECRET_KEY`.
4. **WordPress and Telegram:** connect a real site (read-only key first) and a real bot.
5. **Platform owner checks:** add the `SKYFLY_OWNER_EMAIL` / `SKYFLY_OWNER_PASSWORD` repository secrets. These unlock:
   - T9 (business creation and renewal);
   - the integrations check (Sheets row, server-side Purchase);
   - the Super Admin pages.
6. **Optional:** an `ANTHROPIC_API_KEY` for Claude as a second analysis engine.

## 9. Readiness assessment

| Use | Verdict |
|---|---|
| Invited businesses using: storefront and cash-on-delivery checkout, orders, customers, landing pages and hosting, pixels, Cloudy (read and prepare), Buyer Research, Audience and strategy planning, MCP | **GO**: verified end to end, on production where possible |
| AI Media Buyer as an advisor on a business's own data (research, buyer quality, planning) | **GO with a clear label**: works and is honest when Meta is not connected |
| AI Media Buyer reading, building, launching or changing real Meta campaigns | **NO-GO: not verified** (blocked by the Meta app and connection) |
| Public self-registration, password reset, email automations | **NO-GO** until an email sender is configured |
| Online subscription payments | **NO-GO** until Paystack is configured |
| WordPress / WooCommerce and Telegram for a business | **Pilot only**, after connecting one real site / bot read-only first and verifying |

Skyfly is **not fully verified**. It is verified for invited businesses on the features marked VERIFIED above. Meta advertising execution, email, payments and the two new connectors remain blocked by outside accounts and credentials, not by known defects.
