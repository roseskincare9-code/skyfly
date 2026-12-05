# Skyfly platform audit — handover, 5 December 2026

The new development account wrote this audit when it took over the project. Its source of truth is the GitHub repository at `main` = `ca7e1e5` (PR #120).

## 1. What this audit could and could not reach

| Access | Result |
|---|---|
| Read the repository (clone, branches, history) | ✅ Yes |
| GitHub API: pull requests, Actions runs, secrets, push | ⛔ No. The owner's GitHub account is not connected to this Claude session |
| getskyfly.com (live smoke tests) | ⛔ No. This session's network policy refuses the host |
| Render dashboard or API (service `srv-db8dgdhsrm7s73e959qg`) | ⛔ No. No credential, and none was requested |

So in this audit, **"verified"** means one of two things:
- verified by code inspection plus automated tests run in this session against a throwaway PostgreSQL 16; or
- verified by a previous live run recorded in `docs/launch-readiness-2026-12.md` and marked **(prior live)**.

Nothing here was re-checked against production today.

## 2. Repository state

- `main` is at `ca7e1e5` (#120). The last 14 PRs (#107–#120) were squash-merged.
- Every recent branch matches a merged PR, except **`scaleforge-ai-advertiser-page`**. It has 2 commits from 4 Dec: a "ScaleForge AI Advertiser" course page with Meta pixels, never merged.
  - **Owner decision:** merge it or drop it.
- Around 40 older `tmp-*` and `feat/*` branches are probes or superseded work. Keep them for now, and delete them only with approval.
- Open PRs: the API was not available here. Check https://github.com/roseskincare9-code/skyfly/pulls.
- 78 SQL migrations (latest `078_cloudy_director.sql`), 94 unit and integration test files, and 32 GitHub workflows (CI, backups, restore test, live e2e checks, deploy verification).

## 3. Test evidence from this session

| Suite | Result | Notes |
|---|---|---|
| `npm test` (unit + integration, real Postgres 16) | **795 / 795 pass**, 142 s | Matches the last reported count |
| e2e onboarding (admin → invite 2 owners → products → pixel → page → mobile order → isolation) | **11 / 11** | Needed a test fix (see section 5) |
| e2e workspaces | 6 / 6 | |
| e2e checkout | 10 / 10 | |
| e2e abandoned checkouts | 6 / 6 | |
| e2e tracking / pixels | 9 / 9 | |
| e2e hosting | 14 / 14 | |
| e2e landing page | 13 / 13 | |
| e2e sandbox compatibility | ok | Hosted pages are sandboxed: no storage or cookies, and dashboard reads are blocked |
| e2e packaged pages | ✗ inconclusive | A screenshot pixel-diff differs. The likely cause is that this session's Chromium build differs from the pinned Playwright 1.56 build. Re-run in CI before treating it as a bug |

## 4. Master audit matrix

Legend:
- **WV**: working and verified
- **WNL**: working, not live-tested now
- **PART**: partially implemented
- **MISS**: missing
- **BRK**: broken
- **CRED**: requires external credentials
- **APPR**: requires platform approval
- **OWN**: requires an owner decision

### A. Authentication and onboarding

| Feature | Status | Evidence |
|---|---|---|
| Invitation registration | WV (prior live) + WNL | e2e onboarding 11/11; live 28 Nov |
| Public business registration | WNL / **CRED** | The code is complete: Turnstile, honeypot, per-IP daily limit, terms acceptance, duplicate email returns 409. Signup stays **closed** until `RESEND_API_KEY` and `CLOUDFLARE_API_TOKEN` (GitHub secrets) exist and "Activate public signup" is run |
| Email verification | WNL / **CRED** | Code and tests pass. Production has no platform sender (`SKYFLY_NOTIFY_PROVIDER`, `SKYFLY_NOTIFY_API_KEY`, `SKYFLY_NOTIFY_FROM`), so it cannot send |
| Password reset | WNL / **CRED** | Same as above. The page tells the user honestly that email is not available |
| Login and logout | WV | Tests; login throttle (15 min); rate limit of 20 per 15 min per IP on auth pages |
| Session expiry | WV | Postgres session store; 14-day httpOnly cookie, sameSite=lax, secure in production; Super Admin needs a separate, time-limited re-sign-in; disabled accounts are signed out everywhere |
| Bot protection | **CRED** | Turnstile is built; `TURNSTILE_SITE_KEY` and `TURNSTILE_SECRET_KEY` are not set |
| Duplicate registration | WV | 409; race-safe user creation |
| Workspace creation and business switching | WV | e2e workspaces 6/6 |
| Account recovery | **CRED** | Depends on platform email |

### B. Multi-tenant security

| Feature | Status | Evidence |
|---|---|---|
| Cross-business read and write | WV (prior live) + tests | `isolation-sweep.test.js`; live 8 Nov: 501 requests, 0 leaks; re-checked 28 Nov and 5 Dec |
| Staff vs owner/manager functions | WV | Tests; live: staff get 403 on email, Media Buyer, analytics and Cloudy |
| Business-specific integration credentials | WV | Encrypted per business (`SKYFLY_ENCRYPTION_KEY`) |
| AI memory per business | WV | Director test: only this business's data reaches the model |
| API keys and MCP | WV | The business comes from the key and never from the input; execute tools are refused over MCP; revocation works immediately |

### C. Cloudy Command Center

| Feature | Status | Evidence |
|---|---|---|
| Tool registry (15 tools, 6 agents), tool loop, step display | WV | `cloudy-director.test.js` with a stand-in model; one live read-only run (#120) |
| Read, Prepare and Execute levels; only the owner changes them; audit logged | WV | Tests |
| Approvals, tasks, activity log, error logging | WV | Tests |
| Usage and cost tracking | PART | Per-agent usage counts and daily AI limits exist. No currency cost-per-business report was found. Confirm whether one is required |
| Outside MCP connect and revoke | WV | Tests + prior live |

### D–E. Buyer research, Claudia and Media Buyer

| Feature | Status | Evidence |
|---|---|---|
| Buyer research, evidence labels, memory, audience plans | WV tests / WV (prior live, Phases 2–4) | Not re-run, to save AI credits |
| Claudia strategy, versioning, approvals, creative briefs | WV tests / prior live | |
| Paused campaign build in Meta, Pixel/Purchase checks on Meta, monitoring | **CRED + APPR** | `META_APP_ID`, `META_APP_SECRET` and `META_LOGIN_CONFIG_ID` are not set; Meta App Review (ads_management, ads_read) is pending. Drafts work |
| No unauthorized activation or budget raise | WV | Launch needs the exact budget plus "LAUNCH"; budget changes are capped at ±50% and need approval; Cloudy cannot launch |

### F. Customer lifecycle

| Feature | Status | Evidence |
|---|---|---|
| Six journeys, consent, test-order exclusion, draft-until-activate, segments, retention report | WV tests + prior live | Sending needs each business's own Resend key (by design) |

### G. Storefront and sales

| Feature | Status | Evidence |
|---|---|---|
| Products, page import, editor, publish, hosting, mobile | WV | e2e hosting, landing and onboarding (phone viewport) |
| Checkout, COD orders, duplicate prevention, order status, Purchase only on saved orders | WV | e2e checkout 10/10, tracking 9/9; live La Rose 5 Dec |
| Online customer payments (Stripe Connect and PayPal) | **CRED** | Built and tested with stand-ins; `STRIPE_*` and `PAYPAL_*` are not set. Stripe payment links (La Rose UK) work without them |
| Delivery and fulfilment | WNL | Order statuses and history exist; there is no courier integration (none was planned) |

### H. Subscriptions

| Feature | Status | Evidence |
|---|---|---|
| Plans, limits, manual activation by Super Admin | WV | Tests + prior live |
| Paystack checkout, verify, webhook | WNL / **CRED** | Reviewed by code inspection:<br>- the plan activates **only** after Paystack's server-side verification or a webhook whose HMAC-SHA512 signature was checked;<br>- the amount and currency must match;<br>- the row is locked, so a payment applies once;<br>- failed or abandoned payments change nothing;<br>- reconciliation runs every 15 minutes.<br>`PAYSTACK_SECRET_KEY` is not set on Render |
| Renewal | PART | Paying again extends from the current end date, and expiry alerts go out at 14, 7, 3 and 0 days. There is **no automatic recurring charge**, by design: monthly pay-as-you-go |
| Cancellation, upgrade, downgrade | PART / **OWN** | No self-service cancel or prorated change. A new plan applies on the next payment; the Super Admin can change it by hand. Owner to confirm this policy |

### I. Creative

| Feature | Status | Evidence |
|---|---|---|
| Library, AI review, briefs, ad copy | WV tests | |
| AI image or video generation | MISS / **OWN** | Would need a paid provider. Not in scope without approval |
| Organic social publishing, content calendar | MISS | It lives in AIVORA, which is out of scope. Skyfly does not claim it |

### J. Integrations (Built / Connected / Verified)

| Connector | Built | Connected in production | Notes |
|---|---|---|---|
| Meta Ads | ✅ | ⛔ CRED + APPR | Platform app keys and App Review |
| Email (per-business Resend) | ✅ | Per business | Platform sender not set |
| Google Sheets | ✅ | Partial | Apps Script mode works; Google API mode needs `GOOGLE_SERVICE_ACCOUNT_JSON` |
| Payments (Stripe, PayPal) | ✅ | ⛔ CRED | |
| WordPress/WooCommerce, Telegram, WhatsApp Business, FB Pages, Instagram, TikTok, Google Ads, YouTube, Drive, Gmail, Shopify, CRM | ⛔ MISS | — | Listed as "planned" in `director.js`. The WhatsApp module is only a conversion **audit** from Meta data and a CSV, not a messaging connector |

### K. Finance and operations

| Feature | Status | Evidence |
|---|---|---|
| Sales summaries, order totals, revenue, multi-currency (NGN, GBP) | WV tests | |
| Ad profitability (Meta spend vs delivered revenue) | WNL / CRED | Needs Meta |
| Expense tracking | MISS | Not found in code. Confirm whether it is needed for launch |
| Staff roles, approvals, audit log | WV | |

### L. Administration and reliability

| Feature | Status | Evidence |
|---|---|---|
| Super Admin, businesses, users, plans, usage limits | WV | Tests + prior live |
| Daily encrypted backup + isolated restore test | WV (prior live 5 Dec) | Runs `47510806273` and `47529334441` |
| Rate limiting, CSRF, Helmet CSP, sandboxed hosted pages | WV | Tests + e2e compatibility |
| Monitoring and alerts | PART / **CRED** | Alerts show on the dashboard; alert emails need the platform sender. No external uptime monitor found |
| Always-on hosting | **OWN** | Render free tier sleeps; Starter is about $7/month |
| Database plan | Verify | The free DB expiry was 14 Nov. Backups ran on 5 Dec, so it was presumably upgraded. Confirm with Actions → "Database status (read-only)" |
| Terms and Privacy | **OWN** | Drafts; need legal review |

## 5. Failures found and fixes

| # | Finding | Severity | Fix |
|---|---|---|---|
| 1 | The local browser e2e suites are **not run by CI** (`test.yml` runs only `npm test`). `onboarding.e2e.js` had drifted: it did not fill the newer "Confirm password" field, and it did not expect the automatic La Rose setup that runs on the first sign-up | Medium (silent loss of coverage) | Use the shared `signUpInBrowser` helper and set `AUTO_SETUP_LAROSE=false` for the isolated run. Branch `test/local-e2e-refresh` |
| 2 | Same gap | Medium | **Proposed next:** a CI workflow that runs the 9 local e2e suites (local server + throwaway DB, no production contact) on every PR |
| 3 | `packages.e2e.js` pixel-diff | Unknown | Re-run in CI with the pinned browser |

No production code defect was found in this audit.

## 6. Launch blockers (unchanged from 5 Dec; all external)

| # | Blocker | Owner action | Where |
|---|---|---|---|
| 1 | Platform email | Add `RESEND_API_KEY` | GitHub → Settings → Secrets → Actions |
| 2 | Bot check | Add `CLOUDFLARE_API_TOKEN` | Same place |
| 3 | Public signup | After 1 and 2: run Actions → "Activate public signup" and type `activate signup` | GitHub Actions |
| 4 | Subscription payments | Add `PAYSTACK_SECRET_KEY` (test key first, then live) | Render → skyfly → Environment |
| 5 | Always-on service | Approve Render Starter | Render → skyfly → Settings → Instance type |
| 6 | Meta ads | `META_APP_ID`, `META_APP_SECRET`, `META_LOGIN_CONFIG_ID`, plus App Review | Render + Meta developer dashboard |
| 7 | Card payments (optional) | `STRIPE_SECRET_KEY`, `STRIPE_CONNECT_CLIENT_ID`, `STRIPE_WEBHOOK_SECRET` and/or `PAYPAL_CLIENT_ID`, `PAYPAL_CLIENT_SECRET`, `PAYPAL_WEBHOOK_ID`, `PAYPAL_PARTNER_MERCHANT_ID` | Render |
| 8 | Legal | Review the Terms and Privacy drafts | — |

## 7. GO / NO-GO

| Launch type | Verdict | Reason |
|---|---|---|
| Invited businesses, manual subscription activation | **GO (conditional)** | Run the live workflows "Verify deployment" and "Live isolation" against production first. This session could not reach production |
| Public self-registration | **NO-GO** | Blockers 1–3 |
| Online subscription payments | **NO-GO** | Blocker 4 |
| Ad building in Meta | **NO-GO** | Blocker 6 |
