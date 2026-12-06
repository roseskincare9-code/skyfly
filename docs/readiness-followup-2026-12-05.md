# Skyfly readiness follow-up — 5 December 2026 (evening)

This follow-up covers the open items of `docs/platform-audit-2026-12-05.md` and the full business flow: connect,
delegate to Cloudy's agents, monitor, approve. Unlike the morning audit, **this session could reach production**.
Each line below says where it was checked:
- **live**: on https://getskyfly.com;
- **CI**: GitHub Actions;
- **local**: a throwaway database in this session.

All live checks used only the restricted live-test accounts (`e2e-…@skyfly.invalid`) and labelled "(test)" businesses. They sent no customer messages, spent no money, and changed nothing in Meta, in any store or in La Rose's sales data.

## 1. What changed today (all merged through PRs, CI green before merge, deployed and verified)

| PR | Change | Evidence |
|----|--------|----------|
| #124 | `/healthz` reports applied migrations; Verify deployment fails when any shipped migration is pending | **live**: "78 applied, latest `079_wordpress_telegram.sql`, 0 pending" (run 47569339658). This closes the earlier "migration 079 inferred, not inspected" caveat |
| #125 | The tenant isolation sweep did not cover `/cloudy`, `/payments`, `/wordpress`, `/telegram`; now it does | **local + CI** 819 / 819. Proven able to catch a leak: removing one business filter made it fail |
| #126 | New CI workflow runs the 9 browser end-to-end suites on every PR and on `main` | **CI** 9 / 9 with the pinned browser. Fixed a sign-in race in the onboarding suite and a too-narrow pattern in the live Cloudy check (see section 3) |
| #129 (6 Dec) | Fix: a changed session is stored before a redirect is sent (sign-in could be lost on a slower database) | **CI** 821 / 821 unit; browser e2e 45 / 45, and 27 / 27 with slow session writes. See section 3a |

## 2. Readiness matrix

| Area | Result | Where and how |
|------|--------|---------------|
| Deployment, health, database, security headers, webhooks refuse unsigned calls | ✅ 24 / 24 | **live**, Verify deployment |
| Migrations | ✅ all 78 applied, 0 pending | **live**, `/healthz` |
| Tenant isolation: two test owners × every section of every other business | ✅ | **live**, onboarding readiness T2–T3: 14 sections each, 9 other businesses × 14 → 404, no foreign data in 13 pages and the orders CSV |
| Tenant isolation: three accounts in three businesses (Larose staff, 3-in-1 staff, new owner) | ✅ 26 / 26 | **live**: 20 pages and 5 writes per pair refused (404/403), names never shown, Super Admin area 404 |
| Tenant isolation: every route of every workspace section, with another business's record IDs | ✅ | **local + CI**, isolation sweep (now including Cloudy, payments, WordPress, Telegram) |
| Staff permissions | ✅ | **live**: staff get orders and customers only (11 sections 403, cannot invite owners); revenue report, email, Media Buyer, Cloudy, WordPress, Telegram refused |
| Invitation registration, removal, sign-in/out, phone layout | ✅ | **live** T1, T5, T7, T8 |
| Sign-in abuse protection | ✅ | **live**: 6th wrong password → 429 for 15 min (business and Super Admin); unknown addresses answer the same |
| **Cloudy (Director)** | ✅ 8 / 8 | **live**: one instruction ran a real read tool (`sales_summary`) on the live AI engine; MCP refuses without a key, offers 21 tools with no execute tools, logs calls, refuses after revoke |
| **AI Media Buyer** | ✅ (Meta itself blocked) | **live**: real AI answer saved for the business; honest "no Meta ad account is connected"; "Connect a Meta ad account first" for drafts and plans; other owners refused; no secrets in pages |
| **AI Researcher (Claudia, Buyer Research)** | ✅ tests; prior live | Not re-run today, to save AI credits. Live runs are recorded in `docs/launch-readiness-2026-12.md` |
| **AI Sales Agent** (journeys, segments, consent) | ✅ 8 / 8 | **live** lifecycle: 5 journeys stay drafts (nothing activated), abandoned-checkout journey needs marketing consent, 7 segments, retention report |
| **AI Operations Agent** (orders, tasks) | ✅ | **live**: owners' orders and phone layout; **CI** checkout, abandoned and tracking suites |
| **AI Financial Agent** (revenue, spend vs revenue) | ✅ revenue; spend needs Meta | **live** `sales_summary` tool; profitability needs a connected Meta account |
| Storefront: import, edit, publish, same address after republish, mobile order | ✅ 9 / 9 suites | **CI** browser e2e: landing page, hosting, checkout, tracking, onboarding, packages, sandbox compatibility |
| Media (Creative Library video on iPhone, isolation, clean-up) | ✅ 4 / 4 | **live** |
| WordPress / WooCommerce, Telegram | ✅ up to connecting | **live** 8 / 8 (refusals, webhook 401, access rules, phone). Real reading, alerts and messages need a real site and bot (owner) |
| Approvals | ✅ | **live**: journeys stay drafts, Meta drafts need approval; **CI**: store changes and customer messages need owner approval |

## 3. Findings

| # | Finding | Severity | Status |
|---|---------|----------|--------|
| 1 | The isolation sweep's fixed route list missed `/cloudy`, `/payments` (both older) and `/wordpress`, `/telegram` | Medium (coverage gap; no leak found) | **Fixed**, #125 |
| 2 | Browser e2e suites never ran in CI | Medium | **Fixed**, #126 |
| 3 | Onboarding e2e: re-login waited for `load` on an already-loaded page, then raced the session (failed on the CI runner) | Low (test only) | **Fixed**, #126 |
| 4 | Live Cloudy check C7 reported Cloudy's honest "No Meta ad account is connected" as a failure (pattern too narrow) | Low (test only) | **Fixed**, #126 |
| 5 | `packages` e2e pixel difference | — | **Not a defect**: it passes in CI with the pinned browser; the difference came from this session's browser build |
| 7 | **Sign-in could be lost after sign-up or sign-in on a slower database** (found 6 Dec while investigating intermittent CI browser failures) | **High (application defect)** | **Fixed**, #129. See section 3a |
| 6 | The live isolation audit (`live-isolation.e2e.js`) has the same fixed route list (also no `/media-buyer`) and runs its full sweep only with Super Admin test secrets or open registration, neither of which production has | Low | **Open**: extend it when one of those exists. The live isolation checks above cover the new pages |

One application defect was found (finding 7) and fixed.

## 3a. Investigation of the intermittent browser-test failures (6 Dec 2026)

**Symptom.** PR #127 (docs only) had its browser e2e job fail in 3 of 3 runs, at two places:
- `hosting` (twice): the import form was missing straight after sign-up;
- `landing-page` (once): the business was missing on the dashboard.

Both tests pass locally.

**Root cause: an application defect in session handling.** express-session 1.19.0 sends the response headers (`302`, `Location`, `Set-Cookie`) *before* it writes a changed session to the store. Chromium follows a redirect as soon as the headers arrive, so after sign-up or sign-in the next request could reach Skyfly before the session row existed:
1. Skyfly found no session.
2. The CSRF middleware started a fresh signed-out session.
3. Its cookie replaced the new one, so the person was signed out.

The slower the database write, the more likely this is (CI runner disk, or production's database reached over the network).

**Proof.**
- With the session-store write delayed by 400 ms, both suites fail at exactly the CI lines. The browser is on `/login`.
- A raw-HTTP regression test that follows the redirect on the headers, like a browser, fails without the fix ("HTTP 302 → /login").

**What it was not.**
- Not CPU or browser slowness: 6 local runs on one contended core passed.
- Not the startup tasks: same order in passing and failing runs.
- Not the docs: #127's merge commit differs from `main` only by two Markdown files.
- Not test timing alone: 24 CI repeats without the delay passed, which is consistent with a race that depends on database write speed.

**Fix (#129).**
- `src/lib/sessionRedirect.js` (mounted in `src/app.js`): when the session changed or was replaced during a request, `res.redirect` waits for the store to save it. Unchanged sessions redirect as before.
- New `test/session-redirect.test.js`.
- The `hosting` and `landing-page` e2e suites print each open page's address, title and text when a step fails. No assertion was weakened.

**Evidence after the fix:**
- unit tests 821 / 821;
- `npm audit` 0 vulnerabilities;
- CI browser e2e 5 runs × 9 suites = 45 / 45;
- CI with 400 ms session writes 3 × 9 = 27 / 27;
- locally with the delay, all suites pass except `packages`, whose screenshot comparison differs only with this session's browser build (it passes in CI).

## 4. Still blocked by owner actions (unchanged)

- **Public sign-up, password reset, account recovery**: platform email and bot check (`RESEND_API_KEY`, `CLOUDFLARE_API_TOKEN`, then "Activate public signup"). Live checks T6, T6b and the two sign-up checks report this.
- **Meta ads (Media Buyer building, spend, profitability)**: `META_APP_ID`, `META_APP_SECRET`, `META_LOGIN_CONFIG_ID` and App Review (live C4, C5).
- **Subscription payments**: `PAYSTACK_SECRET_KEY`. **Creating businesses and the renewal check (T9)**: the platform owner's sign-in secrets for the "Live workspace test".
- **WordPress and Telegram end to end**: connect a real site (read-only key first) and a real bot. See `docs/PROJECT-STATUS.md`.
- **Always-on hosting**: the Render web service is on the free plan (sleeps after 15 idle minutes; awake 93 of 168 hours last week). Starter is about $7/month.

## 5. Verdict

| Launch type | Verdict |
|---|---|
| Invited businesses, manual subscription activation, Cloudy (read and prepare), storefront and COD checkout | **GO**: every check that could run on production passed |
| Public self-registration, online subscription payments, Meta ad building | **NO-GO** until the owner actions in section 4 |
