# Skyfly — project status

Last updated: 2026-12-06 (functionality verification audit). Production commit `82b531c`. Production: https://getskyfly.com (Render service `skyfly`, `srv-db8dgdhsrm7s73e959qg`).
Every line below states what was checked and how. "Verified in production" means it was checked on the live
server, not only in tests or by reading code.

## Deployment recovery (2026-12-05)

| # | Step | Status | Evidence |
|---|------|--------|----------|
| 0 | GitHub access | Done | Repository attached to the session; both branches pushed with no error |
| 0 | Recover both branches | Done | `audit/platform-2026-12-05` and `feat/wordpress-telegram-connectors` matched the recovery bundle; no overlapping files; migration number 079 unused on `main`; test merge clean |
| 1 | Publish audit branch, open PR | Done | PR #121 |
| 2 | Checks and review for PR #121 | Passed | Tests workflow run 47560826457: 795 / 795 passed |
| 3 | Merge PR #121 | Done | Squash-merged as `836dfab`, pinned to the tested commit |
| 4 | Publish connectors branch, open PR | Done | PR #122 (rebased on `836dfab`) |
| 5 | Checks and review for PR #122 | Passed | Tests workflow run 47561219698: 818 / 818 passed; local run 818 / 818; security review of credential storage, webhook authentication, SSRF guard, tenant isolation, staff permissions and approvals |
| 6 | Merge PR #122 | Done | Squash-merged as `88c18ef`, pinned to the tested commit |
| 7 | Deploy through the existing Render service | Done | Render auto-deploy (trigger `new_commit`) of `88c18ef` is **live** (Verify deployment run 47561627838). No new service or repository was created |
| 8 | Production health | Verified in production | Re-checked after the live test's redeploy (Verify deployment run 47562121281): still `88c18ef`, all checks PASS; `GET /healthz` HTTP 200 `status ok` (app up, database connected); database `skyfly-db` available (basic_1gb, Frankfurt); all security checks of the verification script passed |
| 8 | Database migrations | Applied — **confirmed directly** later the same day (see Readiness follow-up) | Render runs `npm run migrate` as the pre-deploy step and puts a deploy live only if it succeeds; `src/migrate.js` stops at the first failed migration. The `88c18ef` deploy went live, and the live WordPress and Telegram pages, which read the new tables, answer HTTP 200, and the minute background job reports its Telegram step (`"telegram":{"planned":0,"sent":0,...}`, last OK 2026-12-05 19:52 UTC), which queries the new tables. The read-only Database status workflow (run 47561852646) cannot list `schema_migrations` because the database refuses outside connections (IP allow list, by design) |
| 9 | WordPress and Telegram, safe live test | Verified in production (8 / 8) | Live Buyer Research workflow, check `connectors`, run 47561890262 — see below |
| 10 | This status file | Done | This file |

### Live connector test (run 47561890262, https://getskyfly.com)

Only the restricted live-test accounts and the labelled demo TEST business (#3) were used. Nothing was connected or
saved, no message was sent to anyone, no store, product or order was touched, no AI was used, no money was spent.

| Check | Result |
|-------|--------|
| Integrations page shows the WordPress / WooCommerce and Telegram cards | PASS |
| Cloudy Command Center lists both connectors from their real state (`not_connected`), not as "planned" | PASS |
| WordPress: private address `https://10.0.0.1` refused before any request ("That address is not a public website.") | PASS |
| WordPress: public non-WordPress site (`https://example.com`) reached and refused ("Not found on the site."); nothing saved | PASS |
| Telegram: an invented, well-formed bot token refused by Telegram itself — proves the server reaches api.telegram.org; nothing saved | PASS |
| Telegram webhook: unknown address and missing secret both refused with HTTP 401 | PASS |
| Both pages fit a 390 px phone screen (no sideways scrolling) | PASS |
| Larose staff (orders only) get 403 on both pages; another business owner gets 404 on the demo business's pages | PASS |

## Readiness follow-up (5 Dec 2026, evening)

Full report: `docs/readiness-followup-2026-12-05.md`.

| PR | Change | Status |
|----|--------|--------|
| #124 | `/healthz` reports migrations; Verify deployment fails on any pending one | Merged `93cd959`; **live: 78 applied, latest `079_wordpress_telegram.sql`, 0 pending** |
| #125 | Isolation sweep covers Cloudy, payments, WordPress and Telegram routes | Merged `6d383cc`; live 24 / 24 |
| #126 | Browser end-to-end suites run in CI on every PR; two test-only fixes | Merged `705268c`; CI 9 / 9 e2e and 819 / 819 unit tests |

Live production checks on `6d383cc`:
- onboarding readiness, run 47569855277: tenancy, three-business isolation, staff limits, Cloudy and media all pass. The checks needing email, Meta or owner secrets are blocked; one false failure was a test pattern, now fixed;
- lifecycle, run 47570380485: 8 / 8;
- Cloudy Command Center and MCP, run 47570625164: 8 / 8;
- abuse protection, run 47570819938: 4 / 4.

Verdict: **GO** for invited businesses; **NO-GO** for public sign-up, online subscription payments and Meta ad building until the owner actions.

## Intermittent browser-test failures: investigation and fix (6 Dec 2026)

Full write-up: `docs/readiness-followup-2026-12-05.md`, section 3a.

**Root cause:** an **application defect**. After sign-up or sign-in, the redirect reached the browser before the new session was stored. On a slower database the next request found no session, and the person was signed out. This was the cause of the CI failures in `hosting` and `landing-page`.

**Fix:** PR #129, merged as `115fcdc`. Files:
- `src/lib/sessionRedirect.js` (new) and `src/app.js` (mounts it);
- `test/session-redirect.test.js` (new);
- `test/e2e/hosting.e2e.js` and `test/e2e/landing-page.e2e.js`: page dumps on failure; assertions unchanged.

**Tests:**
- unit tests 821 / 821 (CI run 47661445429);
- browser e2e 45 / 45 (5 CI runs of run 47661447443);
- 27 / 27 with 400 ms session writes (CI run 47661473234, temporary diagnostic PR #128, closed);
- `npm audit` 0 vulnerabilities.

**Deployment:** yes, one deployment, through the normal process (merge → Render auto-deploy). `115fcdc` is **live**:
- Verify deployment 24 / 24 (runs 47663198496, and again after the live check's redeploy);
- healthz 200; 78 migrations applied, 0 pending;
- live connectors check 8 / 8 after the fix (run 47663343844), with four test accounts signing in on production.

## Functionality verification and production readiness audit (6 Dec 2026)

Full report, with every feature's A–H status, evidence and run IDs: `docs/functional-verification-2026-12-06.md`.

**Skyfly is not fully verified.** Everything that could run without outside accounts passed, in CI and on production. Advertising execution in Meta is **not verified**.

| Classification | Features |
|---|---|
| **VERIFIED** | Buyer Research; landing-page builder; storefront and cash-on-delivery checkout; orders; customers and segments; MCP; staff permissions; analytics and reporting; media library; tracking and pixels (browser side, including La Rose's real page); sign-in abuse protection; deployment and health; tenant isolation |
| **PARTIALLY VERIFIED** | Cloudy Command Center (execute tools in CI only); the six agents (Media Buyer's Meta tools blocked); AI Media Buyer and Claudia (full workflow with a stand-in Meta; real Meta blocked); Buyer Quality (real orders with real spend not yet); Audience Intelligence (Meta check blocked); creative briefs; hosting (custom domains not live-tested); lifecycle journeys (sending blocked); onboarding (public sign-up, T9); approvals and audit (Super Admin view); Google Sheets; abandoned checkouts; Super Admin |
| **BLOCKED** | Meta Ads integration and campaign build, launch and changes (Meta app, connection; the read-only check of La Rose's account needs Render one-off jobs); email automation, password reset, public sign-up (email sender); subscription payments (Paystack); WordPress and Telegram end to end (real site and bot); WhatsApp audit and monitoring (Meta) |
| **FAILED** | None open. One low defect found and fixed: a failed Claudia strategy had no "Run it again" button (#131) |
| **NOT IMPLEMENTED** | Nothing in the requested list |

| PR | Change | Status |
|---|---|---|
| #130 | Media Buyer browser suite (14 steps, stand-in Meta that refuses writes) in CI; access check expects the public homepage | Merged `562fd49`; CI 821 / 821, browser 10 / 10; deployed, 24 / 24 |
| #131 | Fix: a failed Claudia strategy offers "Run it again" | Merged `82b531c`; CI 822 / 822, browser 10 / 10; deployed, 24 / 24; live strategy check 5 / 5 used the new button |
| (this PR) | Audit report, this status, live pixel check updated to La Rose's current page | Live pixel check 7 / 7 |

Live production checks on `562fd49` / `82b531c`:
- access 10 / 10;
- abuse 4 / 4;
- onboarding: isolation of three businesses, Cloudy and media all pass; sign-up, T6, T6b, T9, C4, C5 blocked;
- director and MCP 8 / 8;
- research 4 / 4;
- audiences 5 / 5;
- strategy 5 / 5;
- lifecycle 8 / 8;
- connectors 8 / 8;
- hosting A–I;
- import, hosting and tenancy suite all pass;
- La Rose pixels 7 / 7;
- page speed measured;
- OpenAI key accepted.

The Meta read-only check could not run (Render free plan).

**Verdict:**
- **GO** for invited businesses on the verified features.
- **NO-GO** for these, until the owner actions:
  - Meta ad execution;
  - public sign-up, password reset and email;
  - subscription payments.
- **Pilot only** for WordPress and Telegram (connect one real site or bot read-only first).

**Owner actions:**
1. Meta: create the Meta app and set `META_APP_ID` / `META_APP_SECRET` / `META_LOGIN_CONFIG_ID`, plus App Review; or connect La Rose with a System User token. Then run the read-only check (needs Render Starter for one-off jobs, which also stops the service sleeping).
2. Email sender and bot check, then activate sign-up.
3. `PAYSTACK_SECRET_KEY`.
4. A real WooCommerce site and Telegram bot.
5. The `SKYFLY_OWNER_EMAIL` / `SKYFLY_OWNER_PASSWORD` repository secrets, for the platform-owner checks.
6. Optional: `ANTHROPIC_API_KEY`.

Also, the temporary branches `diag/e2e-flake` and `test/hosting-e2e-diagnostics` can be deleted; this session cannot delete branches.

## Video studio, part 1: foundation (6 Dec 2026)

The owner approved the architecture in `docs/video-creative-proposal.md`: a separate Render Background Worker
(Starter, about $7/month), the job queue in the existing PostgreSQL, and the optional AI features off by default.
This part adds, with no outside service and no AI:

- `migrations/080_video_studio.sql`: `video_concepts`, `video_jobs`, `worker_heartbeats`; library items gain an
  approval status (videos Skyfly makes start as drafts), lineage (source video, concept, format), the analysis,
  a poster and a contact sheet, and an `audio` kind (licensed music, owner-recorded voiceover). Composite keys
  make the database refuse any row that mixes two businesses.
- `src/worker.js` (`npm run worker`) and `src/services/videoJobs.js`: claims one job at a time, puts back a job
  cut off by a restart once, writes a heartbeat; daily limits of 30 analyses and 30 renders per business.
- `src/video/analyze.js`: scenes, per-second light / movement / loudness / silence, the strongest moments, a
  poster and a contact sheet. `src/video/render.js`: cuts, 9:16 / 4:5 / 1:1, captions, headline, call to action
  (safe zones), logo, end card, music and voiceover, H.264/AAC MP4. Text is drawn with ASS subtitles (the bundled
  FFmpeg has no drawtext) using the bundled DejaVu Sans Bold (it has ₦).
- Creative Library: upload audio, "Analyse video", the analysis, approve / reject; a notice when the worker is
  not running. The campaign builder uses approved images only.
- Not live until the worker service is created (next step, with the normal approval); until then, queued videos
  wait and the page says so.

## Video studio, part 2: Creative Studio, worker and Media Buyer videos (6 Dec 2026)

Built on part 1 (same approved architecture; optional AI features not built, so they are off).

- **Creative Studio** (`/businesses/:id/media-buyer/studio`, `src/views/media-buyer-studio.ejs`): the business's
  videos with Cloudy's analysis (contact sheet, scenes, strongest moments); **Cloudy's video ideas**
  (`src/video/ideas.js`: hook first, 6-second, story; made by Skyfly's rules from the analysis and the business's
  own profile and products, not AI, and labelled so); the plan editor (up to 8 trimmed moments combined, headline,
  captions, call to action, logo, end card, music, voiceover, original sound, colour, 9:16 / 4:5 / 1:1); per-format
  render status with a progress bar, the reason when a job fails, and **Try again**; preview, download,
  **Approve / Reject** of every finished video; the page refreshes itself while work is waiting.
- **Worker** (`src/worker.js`, `src/services/videoJobs.js`): FFmpeg progress written to the job every 2 s; a running
  job's lock refreshed every 30 s, a job silent for 3 minutes put back once and then failed; leftover temporary
  folders removed at start; temporary copies deleted after every job.
- **Limits** (per business): uploads 40 MB per video, 15 MB audio, 8 MB images; library 500 MB; 30 analyses and
  30 renders a day; at most 6 jobs waiting or running; plans up to 60 s and 8 moments; videos up to 10 minutes;
  FFmpeg time limits (analysis 3 min, render 10 min). **Fair turns**: the worker takes the waiting job of the
  business whose last job started longest ago, so one business cannot hold the worker. Duplicate jobs are refused
  by unique indexes (one waiting/running analysis per video, one render per plan and format).
- **Isolation**: every studio route and query carries the business; the worker re-checks every library item against
  the job's business; composite keys in the database refuse rows mixing two businesses; `/studio/status.json` lists
  only the business's own jobs.
- **Media Buyer**: only **approved** videos (and images) reach campaign plans (`planContext`); "Draft a campaign
  with it" creates a campaign draft around an approved video without AI; the plan page previews the video and
  offers only approved creatives; a draft or rejected video is refused when building. A build uploads the video to
  the business's own ad account (`advideos`, multipart), waits until Meta has processed it, uses its poster as
  cover and creates a `video_data` creative; everything stays PAUSED, and launching still needs the owner's
  separate authorisation of the exact daily budget.
- `/healthz` reports the video worker's last sign of life (no business data). `scripts/provision-video-worker.mjs`
  and the "Video worker (Render)" workflow create `skyfly-video` (dry run unless confirmed). The "Live video studio
  check" workflow runs the whole flow in production in the dedicated demo business **Skyfly Video Demo (test)**
  (owner `e2e-video-owner@skyfly.invalid`, sign-in only during the check) with synthetic videos.
- **Cost**: Render Background Worker, Starter instance (512 MB, 0.5 CPU): $7/month at Render's list price. This
  session could not open render.com to confirm the current price, so the owner should check it in Render's
  billing page. Videos are stored in the existing database (within the 500 MB per-business allowance); no AI or
  other paid service is used.
- Tests: `test/video-studio-flow.test.js` (12), `test/video-studio.test.js` (15), and 4 new video tests in
  `test/media-buyer-builder.test.js`, all with real FFmpeg and a stand-in Meta.

## What is live and what still needs the owner

- **WordPress / WooCommerce connector: deployed and verified in production up to the connection step.** No real
  site is connected yet. Reading products, stock, orders and customers, and applying store changes, can be
  verified in production only once a business connects its own site (owner action: create a WooCommerce REST key
  — Read for reading only, Read/Write to apply approved changes — or a WordPress Application Password, and enter it
  on the WordPress page).
- **Telegram connector: deployed and verified in production up to the connection step.** No real bot is connected
  yet. Linking an alerts chat, alerts and approved customer messages can be verified in production only once a
  business connects its own bot (owner action: create a bot with @BotFather and enter its token on the Telegram
  page; then link the team chat with the one-time code).
- No customer message is ever sent without the owner's approval; store changes are applied only by the owner
  (or, for low-impact order statuses, by Cloudy when the owner set WordPress to "Execute").

## Known issues (not caused by this work)

- The `packages` end-to-end screenshot comparison passes in CI (pinned browser). It fails only with this cloud session's substituted browser build. Not a defect.
- Older open pull requests #83, #76 and #2 were left untouched.

## Next

Per the connector roadmap (docs/connectors.md): WhatsApp → Facebook Pages / Instagram → Shopify → Google Drive →
HubSpot → TikTok → Google Ads → YouTube. Gmail stays deferred. No new connector is started until the owner asks.
