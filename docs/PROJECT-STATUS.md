# Skyfly — project status

Last updated: 2026-12-10 (PR #153, #154, #155 and #156 merged, deployed and verified live). Production commit: `a6a6144` (merge of PR #156). Production: https://getskyfly.com (Render service `skyfly`, `srv-db8dgdhsrm7s73e959qg`).
Every line below states what was checked and how. "Verified in production" means it was checked on the live
server, not only in tests or by reading code.

## Larose UK page: WhatsApp contact only after a verified payment (PR #184, 22 Dec 2026), MERGED, DEPLOYED AND VERIFIED LIVE

Status: PR #184 merged (merge commit 7bc02c0) with the owner's approval, deployed by Render, and the page update applied in production.

- **Verified live** (23 Dec 2026, Android, iPhone and desktop browsers):
  - `/p/larose-uk/` has 0 WhatsApp links, icons or WhatsApp-labelled buttons (5 links and 4 icons before);
  - both Selar links are unchanged (`https://selar.com/47k7156927` £75, `https://selar.com/8g0tuks17x` £120);
  - the bank transfer choice is present and nothing overflows sideways.
- **Live bank transfer test order LR-G5JMM7C** ("TEST ORDER" name, recorded as a test order):
  - the payment page showed the bank details and £75 with no WhatsApp;
  - "I HAVE PAID" returned to the order page with "Payment confirmation requested", still no WhatsApp.
- **Not tested live:** the Paid state, because that needs the business to mark an order Paid. It was tested locally on a phone and on desktop.
- **Post-payment wording**, per the owner: "Payment confirmed! Thank you for choosing Larose Afrika. Our customer support representative is ready to assist you." and "CLICK HERE TO SPEAK WITH OUR REPRESENTATIVE".
- Test order LR-G5JMM7C can be deleted by the owner.

- **Sales page `/p/larose-uk/`** (shipped one-time update `2026-12-22-whatsapp-after-payment`, applied over the live page; each edited text is on it exactly once):
  - removed: the floating WhatsApp button and bubble, the "Chat With Us on WhatsApp" and "Yes! I Want This — WhatsApp Me" buttons, the footer WhatsApp link, the WhatsApp icon on "Go to Secure Payment", and the bank transfer fallback that sent customers to WhatsApp;
  - the two former WhatsApp buttons now scroll to the packages, in the page's existing gold button style.
- **Unchanged:** £75 and £120 packages, Selar links (byte-for-byte), the bank transfer option and settings, the form, order references, countdown, pixel and SEO.
- **New page setting `contactAfterPayment` (in the page's bank transfer settings; only the Larose UK page has it):**
  - the customer's private order page (`/o/<ref>?t=…`) shows the WhatsApp contact (icon, message, "CLICK HERE TO SPEAK WITH OUR REPRESENTATIVE", UK number 447594801289) **only when the order's payment status is Paid**;
  - nothing before payment: not on unpaid, "I HAVE PAID", Payment failed or refunded orders, and the order API returns no WhatsApp link;
  - "I HAVE PAID" now returns to the order page instead of opening WhatsApp;
  - pages without the setting behave exactly as before.
- **Selar:** Skyfly has no Selar integration, so a Selar order is verified when the business marks it Paid in Skyfly after checking the sale in Selar. A return from Selar is never treated as payment.
- **Known gap:** a Selar customer is not given the link to their order page, because they leave for Selar straight after saving. Options are in the PR for the owner to decide.
- **Tests:**
  - unit 1175/1175;
  - browser `bank-transfer.e2e.js` 21/21 (phone and desktop: sales page has no WhatsApp; Selar redirects exact; bank transfer stays hidden until verified, then shown; Selar order marked Paid shows it);
  - `selar-checkout` and `training-pay-first` browser tests pass.

## Scale Forge courses: Selar checkout, leads and SEO (PR #180, 21 Dec 2026), MERGED, DEPLOYED AND VERIFIED LIVE

Approved by the owner on 21 Dec. Before merging, PR #180 was tested combined with main: unit suite 1169/1169; browser tests
selar-checkout, training-pay-first and training all passed; Larose bank-transfer 17/17. Every launch-2 page change matched the
live pages exactly once. PR #180 merged with a merge commit (`eac03a7`); deployed within about a minute; healthz ok, migration
099_selar_leads.sql applied, 0 pending.

Live check (real browser, Pixel 7 and 1280×900 desktop; every request outside getskyfly.com stopped, so nothing reached Selar or Meta):
- each course's catalog: Selar checkout set, Paystack off. Pages: new titles, canonical address, Course details for search engines, "Pay securely on Selar" wording;
- AI Content ₦7,500 → https://selar.com/jn63dl6949; WhatsApp ₦7,500 → https://selar.com/9e98f15u29; Facebook & Instagram Ads ₦15,000 → https://selar.com/8wb4t1h7av, each exactly, after the lead was saved (HTTP 201). Paystack not contacted;
- the form asks for full name, WhatsApp number and email; consent not pre-ticked; no script errors; no sideways scrolling on mobile;
- https://getskyfly.com/robots.txt (200) names the sitemap; https://getskyfly.com/sitemap.xml lists the three course pages;
- Larose UK page unchanged (Selar links and bank transfer).
Test leads left in production: 3, all named "TEST ORDER Selar Live Check …", marked as tests, not counted.

**Not yet done:** the Scale Forge Meta Pixel is not attached to the pages yet (the owner adds it under Tracking, limited to the
three pages, with PageView, ViewContent, Lead and InitiateCheckout only). The Selar product pages were not opened (selar.com is
not reachable from the test environment). Purchase tracking on Selar has not been investigated. No course images yet.
Review notes: any team member with Orders access can mark a lead paid; the Meta Ads form heading says "Meta Ads Mastery Academy".

## Larose UK page: online payment moved from Stripe to Selar (21 Dec 2026), MERGED, DEPLOYED AND VERIFIED LIVE

Approved by the owner on 21 Dec. PR #181 merged with a merge commit (`4d3748c`); Render deployed it automatically and the
page update was applied at start-up (live within about a minute; healthz ok, 0 pending migrations).
Live check on https://getskyfly.com/p/larose-uk/ (real browser, iPhone 13 and 1280×900 desktop; every request outside
getskyfly.com stopped, so nothing reached Selar, Meta, WhatsApp or the Google Sheet and no payment was made):
- page HTTP 200; label exactly "Online Card & Digital Wallet Payment – Secure Selar Checkout", selected by default; no Stripe, Apple Pay or Google Pay anywhere in the page;
- Package 1: order saved (HTTP 201, £75 GBP), then https://selar.com/47k7156927 exactly; Package 2: order saved (£120 GBP), then https://selar.com/8g0tuks17x exactly; nothing went to Stripe (mobile and desktop);
- UK bank transfer (Package 1): payment page with the exact Citibank details; "I HAVE PAID — CONFIRM MY ORDER" opens WhatsApp 447594801289 with the order number; status "Payment confirmation requested", not paid (mobile and desktop).
Test orders left in production (all named "TEST ORDER Selar Live …", unpaid, can be cancelled): 4 online-payment orders and 2 bank transfer orders.
No payment settings, credentials or webhooks were changed. Not checked: the Selar pages themselves (selar.com is not reachable from the test environment).

### Build record

Branch `claude/larose-uk-selar`. A second one-time page update (`2026-12-21-selar-online-payment` in
`landing-pages/install/larose-uk/manifest.json`), applied at start-up after the bank transfer update, with 7 exact edits
written against the page as it is live today (each checked: found exactly once on https://getskyfly.com/p/larose-uk/ on 21 Dec):

- The "Card, Apple Pay or Google Pay — secure Stripe checkout" choice becomes **Online Card & Digital Wallet Payment – Secure Selar Checkout** (still the default).
- The "Pay Securely" step text now says Selar instead of Stripe / Apple Pay / Google Pay.
- Both Stripe payment links are replaced by the Selar link, which is used exactly as given: the Stripe-only `prefilled_email` / `client_reference_id` parameters are no longer added.
- Code comments mentioning Stripe are updated. The page has no other Stripe, Apple Pay or Google Pay text.
- Unchanged: the UK bank transfer option (Package 1), its payment page, instructions and WhatsApp confirmation; packages; prices; design; form; countdown; WhatsApp button; head/SEO; pixels; Google Sheet backup. The Stripe webhook code, Paystack and every other payment setting are untouched.

The order is still saved in Skyfly first (as before, "cod" method, unpaid), then the customer goes to Selar. Selar does not report
payments back to Skyfly, so an order paid on Selar stays unpaid in Skyfly until the team marks it paid; no Purchase event is sent automatically.

**Selar links (from the owner, 21 Dec):** Package 1 (£75, "1liter & oil") https://selar.com/47k7156927; Package 2 (£120,
"2liter and oil") https://selar.com/8g0tuks17x. Each package goes to its own link, exactly as given.
Tests (local): Selar unit tests 5/5; bank transfer unit tests 8/8; full unit suite 1158/1158; browser test
`test/e2e/bank-transfer.e2e.js` 17/17 on phone and desktop: £75 goes to https://selar.com/47k7156927 and £120 to
https://selar.com/8g0tuks17x exactly, nothing goes to Stripe, and the bank transfer flow works unchanged. selar.com cannot be
reached from the test environment, so the Selar pages themselves were not opened.
`test/e2e/live-larose-uk.e2e.js` (live check, run only after a deploy) now expects the Selar link.

## Larose UK page: Paystack international payment check (20 Dec 2026), READ-ONLY, NOTHING CHANGED

- Skyfly's Render web service has one Paystack key: `SCALEFORGE_PAYSTACK_SECRET_KEY` (a full live secret key, `sk_live_`, not a
  restricted key). `SCALEFORGE_PAYSTACK_LIVE_APPROVED` is not set, so Skyfly ignores the key and Skill Forge checkout is off.
  There is no `PAYSTACK_SECRET_KEY` and no Larose-specific Paystack key. The video worker has no payment settings.
- docs/scaleforge-training.md says Skill Forge and Larose share one Paystack business account. Using that key to read the
  account's settings would be using the Skill Forge key for Larose, which the owner has not authorised, so no Paystack API
  call was made.
- Paystack's website could not be reached from the work environment, so its published currency rules were not read.
- The Larose pages (Skyfly UK page and the owner's GitHub Pages copy) contain no Paystack code. The UK page still uses the
  Stripe payment links; nothing was changed.
- Result: international payments, UK Visa and Mastercard, and GBP, USD and NGN checkout on the Larose account are all
  UNCONFIRMED. The owner needs to check them in the Paystack dashboard (Settings → Preferences/Payments; Compliance), or
  authorise read-only API checks.

## Skill Forge Paystack key type and Larose Nigeria checkout (20 Dec 2026), READ-ONLY, NOTHING CHANGED

- Key: the "Set a Skyfly server key" workflow (run 50638613726, 20 Dec 2026 14:38 UTC, started from main `b301fed` by the
  repository owner's GitHub account) set `SCALEFORGE_PAYSTACK_SECRET_KEY` on the skyfly web service from the GitHub secret
  of the same name (48 characters; Paystack accepted it with a check that reads no transaction; Render variables 15 → 16;
  live commit redeployed). The installed value is a full live SECRET key (`sk_live_…`), not the restricted key
  (`rk_live_…`) the 19 Dec change was written for. The workflow accepts either kind, so it did not stop it.
  `SCALEFORGE_PAYSTACK_LIVE_APPROVED` is not set, so Skyfly ignores the key: Skill Forge checkout is off.
  Which Paystack account the key belongs to was not checked (that would use the key). The key was not changed.
- Larose Nigeria: the public checkout data for `larosenigeria` and `larose-skincare` (NGN) shows no online payment option
  (`online: null`, `paystack: null`); the hosted `larose-skincare` page mentions Payment on Delivery and no Stripe,
  Paystack, PayPal or bank transfer. The server refuses Stripe/PayPal without a connected gateway, Paystack outside the
  ScaleForge Hub, and bank transfer on pages without transfer settings, so these pages take Payment on Delivery only.

## Larose UK page: UK bank transfer as an EXTRA way to pay for Package 1 (£75) (16 Dec 2026, revised 20 Dec), DEPLOYED AND VERIFIED LIVE

PR #178 merged with a merge commit (`1843970`, 20 Dec 2026 18:13 UTC) after owner approval; Render deployed it. Status:
built, tested, merged, deployed, verified live.

- Before merging: the live page matched all 8 update edits exactly once. After deploy: `/healthz` ok, migrations 95
  applied (latest `097_bank_transfer.sql`), 0 pending; the one-time page update applied (payment choice on the page).
- Live check (phone, Chromium; every request leaving getskyfly.com stopped: Stripe, WhatsApp, Meta, Google Sheet, fonts;
  no payment or transfer): 7/7 passed: page HTTP 200 with the Stripe `PAY` object byte-for-byte identical to before the
  deploy (both links); choice hidden for Package 2, shown for Package 1 with card selected; a TEST ORDER for Package 1 by
  bank transfer was created (HTTP 201) and the browser went straight to its payment page (£75, Awaiting payment, exact
  bank details and reference with Copy buttons, no form fields, the instruction and one button); the button opened
  `wa.me/447594801289` with the order number, name, product, £75 and status; afterwards the order showed "Payment
  confirmation requested", not paid; Larose Nigeria catalogs (`larosenigeria`, `larose-skincare`) still offer no online
  payment (Payment on Delivery only).
- Two TEST ORDERs remain in business #2 (both named "TEST ORDER Live UK Check", Package 1, bank transfer, not paid,
  excluded from sales figures): the first run's script lost the order number after the button press (a script error,
  not a site error), so the check was run once more. Not checked live: the owner's dashboard view (needs a sign-in to
  the Larose business) and the card path end to end (it would create another order; its code and links are unchanged).
- Paystack credentials, webhooks and Skill Forge payment activation were not touched; the full `sk_live_` key stays as
  it is until the owner approves replacing it with the restricted key.

- Before: the live page `getskyfly.com/p/larose-uk/` had no bank details; both packages went to Stripe payment links.
- 20 Dec revision (owner: bank transfer must be an additional option, not a replacement for Stripe): both Stripe links
  (£75 `bJe14mfCKcSl7xHbsc2cg02`, £120 `28E6oG2PY6tXg4d3ZK2cg03`) stay on the page byte-for-byte. When Package 1 is chosen
  the form shows "How would you like to pay?": "Card, Apple Pay or Google Pay — secure Stripe checkout" (selected by
  default) or "UK bank transfer". Card: saved in Skyfly, then the Package 1 Stripe link, exactly as before. Package 2
  shows no choice and goes to its Stripe link as before. The update id is `2026-12-20-package-1-bank-transfer-option`
  (the 16 Dec version, which removed the Package 1 Stripe link, was never deployed).
- 20 Dec redesign (owner: one button, no re-typing, WhatsApp hand-over). Bank transfer chosen: the order is saved in
  Skyfly (`payment_method = bank_transfer`, "Awaiting payment") and the customer goes straight to the order's private
  payment page: order number, product (and free gift), £75, the Payoneer GBP receiving details (Citibank, LAROSE
  SKINCARE LLC, sort code, account number, IBAN, BIC, bank address) and the payment reference (= order number), each
  with a Copy button; only methods marked available (GBP local transfer); one short instruction and ONE button,
  "I HAVE PAID — CONFIRM MY ORDER". No form fields (the old name / order number / amount / reference / receipt form,
  its `payment_submissions` table and the long "How to pay" are removed; none of it was ever deployed).
- The button records the request on the same order (payment status `pending`, shown as "Payment confirmation
  requested", first-request time and press count; pressing again creates nothing new), then redirects to
  `wa.me/447594801289` with the order number, name, product, amount and status. It never marks the order paid. The
  page's Content-Security-Policy allows the WhatsApp redirect for this page only.
- Statuses for bank transfer orders: Awaiting payment (unpaid), Payment confirmation requested (pending), Payment
  verified (paid), Payment failed (failed), Refunded.
- Dashboard: banner and filter `?transfer=requested`; on the order: customer, address, product, amount, order number,
  payment method and status, request time; owners and managers (`verify_payments`) mark **Payment verified** (only after
  ticking "I have checked the account and the money has arrived") or **Payment failed**. Staff can only view.
- The page change ships as a one-time update in `landing-pages/install/larose-uk/manifest.json` (`updates`), applied at
  start-up to the published page only if its text still matches what was installed (an owner's later edits are never
  overwritten), checked by Skyfly's usual page checks, recorded in the audit log. Migration 097 (`097_bank_transfer.sql`) is additive and keeps every existing payment method, `paystack` included.
- Tests (20 Dec, after the redesign): `test/larose-uk-bank-transfer.test.js` 8/8; full suite 1143/1143;
  `test/e2e/bank-transfer.e2e.js` 17/17 (phone and desktop: choice only for Package 1, card default → £75 Stripe link;
  bank transfer → payment page with exact details, no fields, Copy; the button → WhatsApp (stopped before leaving) with
  the order details, order "Payment confirmation requested" not paid, second press no new order; Package 2 → £120
  Stripe link; owner marks one Payment failed and one Payment verified).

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

### Production verification (6 Dec 2026): video editing works in production

- **Deploy**: PR #134 merged as `03e2477`; Render web service `skyfly` live on `03e2477`; "Verify deployment" run
  47700260616: 24 checks PASS, migrations up to `081_video_studio_progress.sql`, 0 pending.
- **Worker**: "Video worker (Render)" dry run 47700127594 (plan shown, nothing created), then run 47700318481
  created Background Worker **`skyfly-video`** (`srv-dcasm3ivcj2c73b4onag`, Starter, Frankfurt, `npm run worker`),
  deploy **live** on `03e2477`. The database address was copied from the web service and never printed; the web
  service and the database were not changed.
- **Live video studio check**, run **47700411497** on https://getskyfly.com, in the dedicated demo business
  "Skyfly Video Demo (test)" (business #78, no Meta ad account), with a synthetic 10 s video (two coloured scenes
  and a tone) and a synthetic logo. **12 of 12 PASS**:
  1. Upload → video #7 and logo #8, stored in the demo business only.
  2. Cloudy analyses on the production worker in 7 s: 2 scenes, strongest moments 0.5–4.5 s and 5.0–9.0 s,
     poster and contact sheet.
  3. Cloudy's three video ideas created from the analysis (Story, 6-second, Hook first).
  4. Creative Studio edit (two trimmed moments combined, captions, headline, call to action, logo) rendered in
     **9:16 and 1:1 in 29 s**, progress seen 0 → 12 → 19 → 23 → 47 → 60 → 84 %.
  5. **Exported MP4s downloaded, reopened and checked**: H.264 + AAC; 9:16 1080×1920, 8.00 s, 1.6 MB; 1:1
     1080×1080, 8.00 s, 1.0 MB; caption band differs from the source frame (difference 15.2), so the captions
     were drawn.
  6. Finished videos start as drafts, and a draft is refused for a campaign.
  7. Isolation: another test business's owner was refused (HTTP 404/400) on all 15 requests for the demo
     business's videos, plans, jobs and approvals.
  8. Owner previews and **approves** the 9:16 video; the 1:1 stays a draft.
  9. **Media Buyer receives the approved video**: campaign draft #1 created with video #9. Building is refused
     (HTTP 409) because the demo business has no ad account, so nothing was sent to Meta, launched or spent.
  10. `/healthz`: video worker alive, commit `03e2477`, FFmpeg bundled, 2 jobs processed, 0 failed.
  The run's artifact `video-evidence` (exported MP4s, frames, screenshots, `evidence.json`) is kept for 30 days.
- Demonstrated workflow: upload → Cloudy analyses → Creative Studio edits → export → owner approves → Media Buyer
  receives the creative → campaign draft created. Launching and any spend still need the owner's separate
  authorisation of the exact daily budget; that was not done.
- **Not yet verified in production**: uploading a video to a real Meta ad account (`advideos`) and creating a
  video ad there. It is covered by tests with a stand-in Meta only, because no business has connected an ad account
  for this check and no spend was authorised.
- **Cost**: the worker exists from 6 Dec 2026 and is billed by Render at the Starter price ($7/month list). Check
  the exact amount in Render's billing page; this session cannot reach render.com.

## Launch phases A–B: Paystack billing and guided onboarding (7 Dec 2026)

The audit before implementation is in `docs/launch-audit-2026-12-07.md`. Paystack plan billing **already
existed**: hosted checkout, server-side verification, a signed webhook, applied once, with amount and currency
checks. It was hardened, not rebuilt. Meta stays a separate workstream (see the next section); nothing here
depends on it.

| Item | Built | Tested locally | Merged | Deployed | Verified live |
|---|---|---|---|---|---|
| Test-mode guard (an `sk_test_` key activates only "(test)" businesses) | ✅ | ✅ 3 tests | PR #138 | `657dff7` | 🟡 Deploy check only. Exercising it needs the Paystack test key |
| Refunds and reversals (`refund.processed`; a verify result of `reversed`) | ✅ migration 082 | ✅ 3 tests | PR #138 | ✅ migration 082 applied | 🟡 Needs the Paystack test key |
| Owner expiry warning (last 7 days, every page) | ✅ | ✅ test + browser screenshot | PR #138 | ✅ | 🟡 No production business is within 7 days of expiry to show it |
| `PAYSTACK_SECRET_KEY` through "Set a Skyfly server key" (Paystack-checked; live and public keys refused) | ✅ | ✅ 2 tests | PR #138 | n/a | ✅ Run 47937032902 reported **MISSING**: no GitHub secret yet, nothing changed |
| Guided onboarding `/welcome`: business, goals, Cloudy, AI team, tools, plan, finish | ✅ migration 083 | ✅ 10 tests; phone and desktop browser 16/16 | PR #139 | `210fb94` | ✅ **Run 47936533349: 10/10 PASS** on a phone-sized screen |
| Sign-up → setup → dashboard | ✅ | ✅ browser (iPhone 13 and desktop) | PR #139 | ✅ | ⛔ Public registration is still closed in production (no email sender or bot check). Live check starts at the setup |

**Live evidence:**
- Deploys: run 47934559540 (Phase A) and run 47936429200 (Phase B), 24/24 checks PASS each; 82 migrations, latest `083_business_onboarding.sql`, none pending.
- **Live onboarding**, run 47936533349, in demo business #78:
  - steps 1–2 saved, and validation kept the typed answers;
  - **Cloudy (OpenAI) replied for real** to one synthetic message: "Got it — demo glow serum for 12500 naira to women 25–40 in Lagos and Abuja, with pay on delivery. To finish setup: 1) What's your daily advertising budget…";
  - 6 agents introduced, with Cloudy set to "prepare";
  - the checklist showed real states;
  - no payment was offered;
  - the dashboard confirmed completion;
  - the Media Buyer profile held the saved category and location;
  - another business's owner got 404 on all 6 requests;
  - every step fitted the phone screen with no sideways scrolling.
- **Tenant isolation** after both deploys: run 47937131879 (target La Rose #2), 11/11 PASS.
- CI on both PRs: the full suite (874 tests) and all 11 browser suites, including the new `welcome` suite.

**Still needed from the owner, in order:**
1. **Paystack test key.**
   - GitHub → Settings → Secrets and variables → Actions → New repository secret `PAYSTACK_SECRET_KEY` = the **test** secret key (`sk_test_…`).
   - In the Paystack dashboard (Test mode), set the webhook URL `https://getskyfly.com/webhooks/paystack`.
   - Then run Actions → "Set a Skyfly server key" with `PAYSTACK_SECRET_KEY` / `set`.
   - After that, a live test-mode payment can be verified in a "(test)" business with Paystack's test card. Live keys stay refused until you approve live billing.
2. **Email sender and bot check** (`RESEND_API_KEY`, `CLOUDFLARE_API_TOKEN`): opens public registration, email verification and password reset.
3. **Render Starter for the web service** (about $7/month, approval needed): always on for webhooks, jobs and first visits.
4. Meta: see the next section.
5. Legal review of the Terms and Privacy Policy.

## Meta Ads Manager connection: investigation (7 Dec 2026)

The owner found no Meta / Facebook Ads Manager entry on the Integrations page. Cloudy said to connect it in
"Media Buyer → Settings". Findings from the production code (`5290ebd`) and production checks:

| # | Question | Finding | Evidence |
|---|---|---|---|
| 1 | Does a working Meta OAuth connection exist? | **Built, but switched off in production.** Facebook Login is implemented in `src/services/metaLogin.js` and `src/routes/metaLogin.js`. It cannot run because Skyfly's Meta app does not exist on the server. | Code; 19 stand-in-Meta tests in `test/media-buyer-facebook-login.test.js` |
| 2 | Is the connection reachable in the dashboard? | **Only in AI Media Buyer → Advertising Settings.** Integrations did not list it and said "No ad-account login is ever needed". **Fixed (PR #136):** Integrations now lists **Meta Ads Manager** first, with its real state, and links to the connection section. | Live check run 47729153485, steps 2–3 |
| 3 | Does Media Buyer → Settings have a Meta button? | **Yes, but disabled.** The tab is "Advertising Settings". Its "Connect with Facebook" button is disabled, with the message "Facebook Login is not switched on for Skyfly yet (the server needs META_APP_ID, META_APP_SECRET from Skyfly's Meta app)". The System User token form is present and working. | Live run 47729153485, step 3 (screenshot in artifact `meta-evidence`) |
| 4 | Are the Meta App ID and App Secret configured on Render? | **No.** `META_APP_ID` and `META_APP_SECRET` are not set on the `skyfly` service. They are also not saved as GitHub secrets, so Meta was never asked to check them. `META_LOGIN_CONFIG_ID` is not set either. `SKYFLY_ENCRYPTION_KEY` and `PUBLIC_BASE_URL` are present. | Deploy check run 47701275251 (names only); "Configure Skyfly" check run 47727630324 (`MISS META_APP_ID`, `MISS META_APP_SECRET`) |
| 5 | Are callbacks and permissions correct? | **In code, yes.** The callback is `https://getskyfly.com/meta/oauth/callback`, with a one-time hashed state tied to user and business (10 minutes). The code is exchanged server-side with the secret for a long-lived token. Scopes: `ads_management`, `ads_read`, `business_management`, `pages_show_list`, `pages_read_engagement` (or a Login-for-Business `config_id`). In production the callback refuses forged and stateless returns (HTTP 400). Not yet configured in a Meta app: no app exists. | Tests; live run 47729153485, steps 4–5 |
| 6 | Can an owner authorise Skyfly and choose an ad account? | **Not in production today.** Starting Facebook Login answers HTTP 409 "Facebook Login is not set up on the server yet (missing META_APP_ID, META_APP_SECRET)". The flow (consent → account picker across portfolios → connect) passes against a stand-in Meta only. | Live run 47729153485, step 4; tests |
| 7 | Can Cloudy read real campaign data after authorising? | **Code path built and tested against a stand-in Meta only.** It reads spend, results, CPA, ROAS and today's totals for the selected account (`test/media-buyer.test.js`: live numbers, Cloudy answers from this business's data, account switching). It is **not verified with a real ad account**: no business is known to be connected, because production row counts cannot be read from outside Render. | Tests; db-status run 47727909217 (counts not reachable) |

**What was fixed (PR #136, deployed as `5290ebd`):**
- The Meta Ads Manager entry on Integrations, showing:
  - Connected, Needs reconnection or Not connected;
  - the account and how it was connected;
  - whether Facebook sign-in is available on the server.
- The `#meta-connection` anchor on Advertising Settings.
- Cloudy now uses the real menu path and only mentions "Connect with Facebook" when it works; otherwise it points to the System User token. This covers Command Center → Connections, Cloudy's context and tool refusals.
- The new "Live Meta connection check" workflow.

**Verification:**
- Full suite 855/855; CI test and e2e passed.
- Deploy check run 47729071539: 24 checks PASS.
- **Live Meta connection check run 47729153485: 7/7 PASS** (demo business #78, no Meta account, nothing sent to Meta).
- **Live Media Buyer isolation** run 47729739390 (target: La Rose, business #2): all PASS. Three other businesses' owners got 404 on every page and action; a Staff member of La Rose got 403. Run 47729436948 failed only because the placeholder account ID `123456789` I chose is part of the example text `act_1234567890` on every settings page; it was not a leak.
- No ad was created, changed, launched or paid for.

**What remains before a working end-to-end Meta connection can be demonstrated (owner actions):**
1. In Meta for Developers, create Skyfly's app (type Business). Add **Facebook Login for Business** (or Facebook Login) and set:
   - Valid OAuth Redirect URI: `https://getskyfly.com/meta/oauth/callback`;
   - App domains: `getskyfly.com`;
   - Privacy Policy URL: `https://getskyfly.com/privacy`;
   - Terms URL: `https://getskyfly.com/terms`.
2. Save `META_APP_ID` and `META_APP_SECRET` as GitHub repository secrets, plus `META_LOGIN_CONFIG_ID` if using a Login-for-Business configuration. Then run "Configure Skyfly" with mode **check** (Meta confirms the pair; nothing changes), then **apply** (sets them on Render; one redeploy).
3. While the app is in Development mode, only people with a role on the app (admins, developers, testers) can sign in. That is enough for La Rose's owner to connect La Rose's own ad account. Other businesses need **App Review** for `ads_management`, `ads_read`, `business_management`, `pages_show_list` and `pages_read_engagement`, plus Business Verification.
4. Alternatively, connect La Rose today with a System User token on Advertising Settings. This needs no review of Skyfly's app. The token is generated for a system user in La Rose's own Business Manager that has access to the ad account; Meta requires an app in that Business Manager for this, which can be La Rose's own.
5. After either step, re-run "Live Meta connection check": it then verifies the start up to Meta's dialog. Then run the read-only "Media Buyer validation" against the connected account to prove Cloudy reads real campaign data. That validation previously could not run because it uses a Render one-off job, which the free web plan does not offer. Whether it can run from the paid video worker has not been tried.

## Public launch preparation, mobile app and stores (7–8 Dec 2026)

Status words: **built** (code written) · **tested** (automated tests pass) · **merged** (on `main`) ·
**deployed** (live on Render) · **verified live** (checked on https://getskyfly.com by a workflow).

| Phase | Work | Built | Tested | Merged | Deployed | Verified live |
|---|---|---|---|---|---|---|
| 1 Paystack configuration | Live key ignored until `PAYSTACK_LIVE_APPROVED=yes`; admin shows mode and last 4 characters only; owner steps in `docs/paystack-key-setup.md` (key set only through the existing GitHub-secret workflow; no in-app key form, see doc for why) | ✅ | ✅ 5 new tests + billing suites | ✅ PR #141 `65ed0d1` | ✅ | ✅ deploy check 24/24. **Key itself not set yet** (owner) |
| 2 Email and bot protection | Branded email layout (verification, reset, password changed), "workspace ready" email, Turnstile on forgot-password; setup in `docs/email-bot-setup.md` | ✅ | ✅ 5 new tests (stand-in Resend, simulated Turnstile) | ✅ PR #142 `cf6582d` | ✅ | ✅ deploy check 24/24. **No real email sent / no real Turnstile yet**: needs `RESEND_API_KEY` + `CLOUDFLARE_API_TOKEN` (owner) |
| 3 Registration journey | `test/e2e/journey.e2e.js`: register → bot check → verification email → verify → log in → onboarding (abandon and resume) → six agents → permission → integrations → plan → Paystack checkout (test mode) → dashboard; invalid email, duplicate, failed bot check, expired link, password recovery, session persistence, isolation; Pixel 7, iPhone 13, desktop; CI in Chromium **and WebKit** | ✅ | ✅ all checks on Pixel 7, iPhone 13 and desktop (Chromium, local); full suite 909 tests (2 inventory tests updated for the new page and table); first WebKit run in CI found the CSP `upgrade-insecure-requests` directive breaking local http in Safari's engine: now production-only, with a test | ✅ PR #143 `863bdc7` | ✅ `22aaca6` (deploy check 24/24, migrations 084–085 applied) | **Not yet live**: public sign-up stays closed until the email and bot keys are set; then run it against production in a "(test)" business |
| 4 Functionality audit A–W | `docs/functional-audit-2026-12-08.md`: classification of every area, 7 findings (3 fixed, 1 mitigated, 3 need decisions) | ✅ | — | ✅ PR #143 `863bdc7` | ✅ `22aaca6` (deploy check 24/24, migrations 084–085 applied) | Based on the live runs of 5–7 Dec plus today's tests |
| 5 Mobile API + branding | `/api/v1` (off unless `MOBILE_API_ENABLED=yes`): per-device rotating tokens, reuse detection, same roles/isolation/plan gate, no Super Admin; business branding (name, profile line, colours with contrast check, logo with real type check) on web and app | ✅ | ✅ 20 API + 5 branding tests | ✅ PR #143 `863bdc7` | ✅ `22aaca6` (deploy check 24/24, migrations 084–085 applied) | **Off in production** until you approve `MOBILE_API_ENABLED=yes` |
| 5 Mobile app | `mobile/`: Expo SDK 58, native screens (sign-in, dashboard, orders + status, Cloudy, account: businesses, tools, plan, devices, deletion), push registration, Skyfly icons, EAS profiles | ✅ | ✅ typecheck, 6 unit tests, config, Android + iOS bundle; CI `mobile-ci.yml` | ✅ PR #144 `22aaca6` | n/a | **Not run on a device yet** (needs Expo account; store accounts for TestFlight / Play internal) |
| 6 Store preparation | `docs/store-readiness.md` (identity, accounts, signing, tracks, listing drafts, privacy declarations, review prep) and `docs/mobile-white-label.md` (branded apps under each customer's own accounts) | ✅ docs | — | ✅ PR #144 `22aaca6` | ✅ docs | Nothing submitted, no paid account opened |
| 7 Meta | `docs/meta-integration-report.md` | ✅ docs | — | ✅ PR #144 `22aaca6` | ✅ docs | ⛔ No Meta app exists; nothing verified against real Meta |
| Ad Finance Center | Proposal `docs/ad-finance-center-proposal.md` **approved 8 Dec** (funding = spending limits + Meta's own payment page; owner only; managers read-only by grant). **F1 built**: per-business saved amounts per ad account (minor units, own currency, period, min/max), split calculator (equal / percentage, exact, limits respected), templates with review before applying, manager read access, history from the audit log, status per account from the stored Meta connection (restricted, payment problem, disconnected, renamed or currency changed → excluded). Migration 086. **No Meta call, no money movement.** | ✅ | ✅ 11 new tests (permission and isolation mutation-checked); full suite 927/927 on merged main; phone and desktop screenshots | ✅ PR #146 `7fb2f8d` | ✅ `c0e18d6` (migration 086 applied) | ✅ run 48059938157 (see below; saving, split and templates only on the no-account path) |
| Plan billing currency (Paystack, NGN only) | Prices per currency (NGN priced; USD code-ready but switched off unless `PAYSTACK_USD_ENABLED=yes`, which is not set); a checkout in a currency not offered is refused before Paystack is called; currency recorded per payment; refund currency mismatch refused; `refund.processed` deduplicated; Skyfly's own Paystack business, separate from Larose (Larose shop payments use Stripe/PayPal only and were not touched) | ✅ | ✅ 5 new tests; full suite 927/927 | ✅ PR #147 `4ba5497` | ✅ `c0e18d6` | ✅ run 48059938157: NGN only, USD checkout refused, billing off |

## Ad Finance Center F1 and NGN plan billing: merge, deploy and live verification (8 Dec 2026)

Approved by the owner on 8 Dec. Documentation of what was merged, deployed and checked on https://getskyfly.com.
No functional code, payment setting, credential or production customer data was changed by this verification.

| PR | Content | Merge commit | CI |
|---|---|---|---|
| #146 | Ad Finance Center F1 (migration 086) | `7fb2f8d` | PR checks passed; main's browser run failed once on a WebKit test-timing flake (fixed by #149, not a product defect) |
| #147 | Paystack plan billing currency: NGN only, USD off | `4ba5497` | Tests and Browser end-to-end passed on main |
| #149 | Journey browser test waits for the page a click leads to (test only; no check removed or loosened) | `5431bb7` | Tests and Browser end-to-end (Chromium and WebKit) passed on main |
| #148 | Live check workflow "Live Ad Finance and billing check", with a final step proving the live-test sign-in is closed | `c0e18d6` | Browser end-to-end passed |

**Deployment:** production runs `c0e18d6` (Render auto-deploy, then the live check's own restart of the same commit).
Verify deployment, after the live check (run 48063985217): **24/24 PASS, 0 FAIL**; `GET /healthz` HTTP 200;
85 migrations applied, latest `086_ad_finance.sql`, 0 pending.

### Live check (run 48059938157, https://getskyfly.com): all passed

Only the restricted live-test accounts and the labelled TEST businesses were used ("skyfly-import-test" #4,
"skyfly-demo" #3); the only request touching a real business was a Larose Staff test account being refused.

| Check | Result |
|---|---|
| Test businesses found: import-test #4 (owner B, plus the manager account), demo #3 (owner A) | PASS |
| Owner sees the "Ad Finance Center" link in the AI Media Buyer and opens the page as owner on a phone (no sideways scrolling; "Skyfly records only" notice shown) | PASS (0 connected ad accounts) |
| Without a connected ad account: an amount for a made-up account is not saved; split for it refused (404); template with nothing saved refused (400) | PASS |
| Manager: refused (403) before the owner grants access; with the grant, read-only (no inputs); changing amounts or access refused (403); refusals recorded in the finance history; refused again (403) after the owner removes the grant | PASS |
| Isolation: each test owner gets 404 for the other business's finance page and changes; each opens their own | PASS |
| Larose Skincare Staff member refused Larose's finance page (403) | PASS |
| Pricing: ₦199,000 / ₦399,000 only, no USD anywhere; page says online payment is off; subscription page offers no USD and no pay button | PASS |
| A USD checkout is refused (HTTP 503, billing off) and nothing is sent to Paystack | PASS |
| Live-test sign-in: setting cleared; after the server's 20-minute window, this run's password refused (HTTP 401) on all 7 live-test accounts | PASS (7/7) |

Evidence: the run log; screenshots and `evidence.json` in the run's `finance-evidence` artifact (kept 30 days).

**After the check:**
- **Restricted test sign-in: OFF.** Verified by the 7/7 refusals above.
- **Billing: still OFF.** `PAYSTACK_SECRET_KEY`, `PAYSTACK_LIVE_APPROVED` and `PAYSTACK_USD_ENABLED` are all not set (names only, Verify deployment run 48063985217); the pricing page says online plan payment is not on.
- **No money moved and no Meta changes.** No payment, refund or charge was started (the only checkout request asked for USD and was refused; with no Paystack key on the server, Paystack cannot be reached). The Ad Finance Center makes no Meta call; no Meta account was connected, disconnected or changed; no campaign or ad spend was touched. The only records written were in the test business: the manager's read access (granted, then removed) and the matching history entries.

**Limitation.** The production TEST businesses have no connected Meta ad account, so saving an amount, the split calculator and templates were verified live only on the "no account" path (refusals). The full flows (save, split, template review and apply, exclusions, history) are covered by the 11 automated tests and a local dry run of the same live check with a connected test account (8/8). They can be verified live once a test business connects a Meta ad account.

**Next owner action (prepared, not started):** set Skyfly's Paystack TEST secret key through the "Set a Skyfly server key" workflow (`docs/paystack-key-setup.md`). Live billing and USD stay off.

## Phase 2: email infrastructure and bot protection (8 Dec 2026), in progress

**Agreed development sequence (owner decision, 8 Dec 2026).** The work below is used in this order:

- **Phase 1: public registration and onboarding test (current priority).** PR #151 and PR #152, the one-time
  registration link, email verification, sign-in, Cloudy-led onboarding, business workspace creation, tenant
  isolation and the security checks. Public registration stays invitation-only until the test passes and the owner
  explicitly approves opening it.
- **Phase 2: email and bot protection.** Starts only after Phase 1 has passed and begins with an audit of what is
  complete, what remains and which production credentials are missing: Resend set-up and sender-domain
  verification, delivery tests, verification and reset checks, Turnstile, bot protection on registration and
  sign-in, rate limits and spam protection, production verification. Configuring email or bot protection never
  opens public registration.
- Nothing is merged, deployed, changed in production or activated without the owner's approval.
- **Dependency to be decided by the owner:** the one-time link works only when real email confirmation and the
  real bot check are on (owner requirement), so the live Phase 1 test needs the Resend and Cloudflare credentials
  (Phase 2 items 1 and 4) configured first. Until then Phase 1 is verified in CI with local stand-ins only.

Paystack is on hold (owner arranging Skyfly's own Paystack business): no Paystack or Meta change in this phase.
Much was already built in the launch phases (Resend sender, verification, reset, password-changed notice, Turnstile
on registration and forgot-password, rate limits). This phase adds what was missing.

Status words: **built** · **tested** · **merged** · **deployed** · **verified live**.

| Part | Work | Built | Tested | Merged | Deployed | Verified live |
|---|---|---|---|---|---|---|
| A1 Email verification | Required only for accounts created by public registration while the sender is on (`users.must_verify`, migration 087). Invited, admin-made and older accounts are not locked out when the sender is switched on. Resend limited to 3/hour; each new link cancels the earlier ones | ✅ | ✅ | — | — | ⛔ needs `RESEND_API_KEY` |
| A2 Password reset | Existing flow; reset link single-use, 60 min; password-changed notice | ✅ (earlier) | ✅ end to end | ✅ earlier | ✅ | ⛔ needs `RESEND_API_KEY` |
| A3 Welcome emails | "Welcome to Skyfly" once after confirming; "workspace ready" after setup (existing) | ✅ | ✅ | — | — | ⛔ |
| A4 Security notifications | Password changed (existing); failed-sign-in pause (once per pause); new-browser sign-in (first browser recorded silently; only a hash of a random cookie stored, table `user_devices`) | ✅ | ✅ | — | — | ⛔ |
| A5 Subscription and payment emails | Receipt, payment not completed, refund, plan ending, plan ended, to owners only, in the payment's currency. **Built and tested, not connected to billing** (connected with the Paystack set-up, after approval) | ✅ | ✅ | — | — | n/a until connected |
| A6 Templates | One responsive Skyfly layout: viewport, phone spacing, hidden preview line, details table, plain-text copy, no images or tracking | ✅ | ✅ + phone/desktop renders | — | — | ⛔ |
| B1/B3 Registration and reset protection | Turnstile (existing), now also checked for the form (action) and site (hostname) | ✅ | ✅ | — | — | ⛔ needs `CLOUDFLARE_API_TOKEN` |
| B2 Sign-in protection | Turnstile asked for after 3 wrong passwords per email or 5 per network in 15 min; then required even with the right password. No change without Turnstile configured | ✅ | ✅ + browser (Chromium and WebKit) | — | — | ⛔ |
| B4 Server-side verification | Every token checked with Cloudflare; fails closed; action and hostname checked | ✅ | ✅ (mutation-checked) | — | — | ⛔ |
| B5 Rate limits | Per network 20 posts/15 min; per email 5 wrong passwords/15 min; 5 accounts/network/day; 3 reset emails/address/hour; 3 confirmation links/account/hour | ✅ | ✅ | — | — | ⛔ |
| Stage 3 test registration (PR #152) | While registration is closed, a Super Admin's one-time link (24 h, one account, server-side single use, hash stored, revocable while unused) opens the real registration for one person; real Turnstile and email confirmation stay on; the registrant is never a Super Admin; creation, use, refusals, expiry and revocation audited | ✅ | ✅ 8 tests (reuse, readiness, revocation and approval gate mutation-checked) + browser journey step (admin link → register → confirm → sign in → Cloudy setup → own workspace; not a Super Admin; no access to other customers; used and revoked links refused; audit) | — | — | ⛔ needs the keys |
| Registration approval gate (PR #152) | Production: adding the keys never opens registration; a Super Admin opens it explicitly (confirmation box; only with email and bot check working and "New clients" open) and can close it; both audited | ✅ | ✅ | — | — | — |
| Email logs | Provider error texts are stored and logged with addresses, links and tokens masked | ✅ | ✅ | — | — | — |
| Existing businesses | Not sent through onboarding again (no prompt, no redirect) | ✅ (already) | ✅ new test | n/a | ✅ | — |
| B6 Credentials | Secret keys only in Render environment, set through GitHub secrets and the existing workflow; never in pages, logs or Git (test checks the pages) | ✅ | ✅ | — | — | — |

**Phase 1 isolation coverage (PR #152, owner approval 1 and 2, 8 Dec 2026): built and tested, not merged.**

- The local isolation test (`test/isolation-sweep.test.js`) now reads every workspace section from
  `src/routes/workspace.js` (shared list: `test/lib/workspace-routes.js`): **231 routes in 21 sections**, including
  **Ad Finance, Branding and Welcome**, which were not swept before. It fails when a section cannot be read, a route
  has no written access rule, a route file is neither swept nor classified, or a section uses a route kind or
  sub-router the sweep does not read. New checks: signed out (every route → sign-in, nothing shown or changed) and
  A's staff member (208 requests outside the staff role → 403, nothing changed). Mutation-checked (each makes a test
  fail): Welcome open to every role; Ad Finance template looked up without the business; Branding without its role
  check; an unclassified route file; an unreadable section; a section without an access rule.
- Production isolation audit prepared for **Option A, two one-time test links** (`docs/phase1-production-isolation-test.md`,
  workflow "Live isolation audit (two test businesses)"): signs in as two business owners registered by a person
  through the links (no Super Admin account, no Super Admin sign-in stored); plants marked records including
  branding, guided-setup answers, a Cloudy task and the AI Media Buyer profile; sweeps all 231 routes; replaces the
  three test passwords at the end. Rehearsed against a local server: 16/16 checks, 971 cross-business attempts,
  0 leaks. **Not run in production** (waits for Resend and Turnstile to be approved and active).
- With the sign-in bot check on, the production abuse check and the Ad Finance live check's final sign-in check
  were adjusted so they neither fail falsely nor pass without proof (a bot-check answer is never counted as a
  refused password). Checked locally with and without Turnstile.

**Tests:** 18 new tests in `test/account-security-phase2.test.js` and 8 in `test/signup-test-link.test.js`
(PR #152). Mutation checks: removing the sign-in check, the action check, the verification gate, single use, the
readiness check, the approval gate or revocation each makes a test fail. Full suite in CI ("Tests" workflow, run
manually on the PR branches): PR #151 **946/946** (run 48122587698), PR #152 **954/954** (run 48122593809). Browser
journey (CI check `e2e`, Chromium and WebKit) with a new sign-in bot-check step: all checks passed on both PRs (runs
48119749466 and 48119755309), plus all 11 browser suites. **Status (10 Dec): PR #152 merged, deployed and verified
live** (see "PR #152 merged and deployed" below). Email sending (Resend) and the bot check (Turnstile) are still
**not activated** in production.

**Not changed:** Paystack and Meta code; Super Admin sign-in (`/admin/login`, own limit); the mobile app sign-in
(same per-email limit, no bot check possible in the app).

**Consolidation (9 Dec 2026, after PR #151 was merged and deployed as `c0a7fc7`):** PR #152 retargeted to `main`
(main merged in with a merge commit). Gate hardened in #152 itself, so #152 is safe even if deployed alone:
- The approval check comes before the `ALLOW_SIGNUP` mode (`true` could skip it), and under approval "New clients"
  must also be "Anyone may sign up". Tested under all 96 combinations of `ALLOW_SIGNUP` (off/true/first), email
  sender, bot check, "New clients", approval required and approval given (`test/registration-gate.test.js`).
- The Super Admin cannot approve without the email sender, the bot check, "Anyone may sign up" and the confirmation
  box; "By invitation only" withdraws the approval (audited) and re-opening needs a new approval.
- Platform settings save is now all or nothing: before, an invalid plan limit showed an error AFTER "New clients",
  trial days and renewal text had already been saved (with no audit entry). Error pages now show the full page.
- "New clients" investigation: with production's exact code and state (keys missing, "open" saved), choosing
  "By invitation only" and pressing Save works in a real browser ("Saved.", database `invite_only`). No code path
  resets it (migrations apply once; nothing at start-up writes it). Production still holds `open`, so the save did
  not reach the server (most likely an expired sign-in, the business settings page instead of
  /admin/settings, or the page left before "Saved."). To make the outcome provable: the settings page now shows the
  value saved in the database and the last save (time, by whom), and `/healthz` reports `registration.newClients`,
  when it was last saved and whether approval is given (no account details), which "Verify deployment" prints.

**Owner set-up needed before anything can be verified live** (see `docs/email-bot-setup.md`): `RESEND_API_KEY`
and `CLOUDFLARE_API_TOKEN` as GitHub secrets, then the "Activate public signup (Resend + Turnstile)" workflow. Keep
"New clients" on "By invitation only" until the live checks pass. Public registration is **not** opened by this work.

### Public sign-up and log-in navigation (8 Dec 2026), stacked on PR #152

Cause of "no Sign Up link": the home page and sign-in page hid sign-up while registration was closed (no email
sender or bot check in production yet), and the home page called it "Sign in". Changed (navigation and wording
only; no auth rule changed):
- Home header always shows **Log In** (`/login`) and **Sign Up** (`/signup`), on phones and desktop. The main button
  says **"Sign Up — Opening Soon"** while registration is closed and **"Create Your Business Account"** only when it
  is really open. The home page now uses the same rule as `/signup` itself (`registrationOpen`): before, it ignored
  the production approval gate and would have said "Create Your Business Account" as soon as keys were saved.
- `/login` always has a registration section: "New to Skyfly? Business registration opens soon." while closed.
- The closed `/signup` page says registration is temporarily closed and offers **Log In** and **Forgot your
  password?**; it never shows the form. Password recovery is unchanged and reachable.
- No public page links to `/admin` (tested). Fixed a home-page layout clash on desktop (the dashboard's `.hero`
  style squeezed the heading, text and buttons into columns).

- Combined review of #151–#153 (9 Dec 2026) found one gap in the approval gate: with `ALLOW_SIGNUP=true` instead
  of `first`, the registration rule returned "open" as soon as the keys were set, skipping the approval and "New
  clients". Production uses `first` (render.yaml), so it was not reachable there. Fixed in PR #152 itself during the
  consolidation (see above), so #152 is safe on its own; #153 merged the updated #152 (one conflict in
  `src/routes/auth.js`, resolved by keeping #153's single shared rule with #152's stricter condition).

Tests: `test/auth-navigation.test.js` (11) and three closed-state browser steps in the journey (Pixel 7, iPhone 13,
desktop: visible, inside the screen, no overlap, links followed). In #153 the 96-combination gate test also checks
that the home page and the sign-in page follow the same rule. **Status (10 Dec): merged, deployed and verified
live** (merge `69b3830`; see "Production deployments of PR #153 and #154"). Registration stays closed.

**Merge plan (owner approval needed for each step):** PR #151 was merged (`c0a7fc7`) and Render deployed it
automatically. Next #152 (now based on `main`), then #153 (retarget to `main` after #152), each with a merge commit
(not squash). Render deploys `main` automatically, so each merge is also a deploy. Do not add the Resend or
Turnstile keys until #152 is live: before #152, the keys alone would open registration (New clients still says
"open" in production).

### Self-service start and free-access proposal (9 Dec 2026), stacked on PR #153

- Home page: a "Two ways to get started" section. **Create Your Business — It's Free** (self-service; button
  "Create Your Free Business Account" when registration is open, "Free Registration — Opening Soon" while closed,
  both to the one `/signup`) and **Prefer personal assistance?** (the existing WhatsApp link and number).
  Before, while registration was closed (as in production), the home page's only route in was WhatsApp.
- What "free" means is taken from Platform settings (trial days) in one shared snippet used on the home, pricing
  and sign-up pages: free to create, no payment details, an N-day free trial (or "switched on by the team" with 0).
  No price, plan, subscription, Paystack or billing change.
- `docs/free-access-proposal.md`: today's access model, a proposed free "Starter" access with caps on every service
  that costs money, the one uncapped AI cost found (Cloudy chat / Command Center), and optional referral attribution.
- Tests: `test/get-started.test.js` (5) and browser checks of the section on Android, iPhone and desktop, open
  and closed (visible, no overlap, side by side on desktop, stacked on phones, right button and link).
  **Status (10 Dec): merged, deployed and verified live** (merge `c792cb1`; see "Production deployments of PR #153
  and #154"). Registration stays closed.

### Production deployments of PR #153 and #154 (10 Dec 2026)

Both merged with "Create a merge commit" after owner approval, one at a time, each pinned to its tested commit.
Render deployed each automatically. Production was checked with the read-only "Verify deployment" workflow, against
the Render address and against getskyfly.com.

| PR | Merge commit | Tested commit and checks | Render deploy | Production verification |
|---|---|---|---|---|
| #153 (public navigation: Log In and Sign Up always shown, wording follows the real registration state) | `69b3830` | `de4d80a`: test and e2e passed; merge result identical to the tested tree | live 15:21 UTC | runs 48579769368 (Render) and 48579941386 (getskyfly.com): all checks passed |
| #154 (home page: two ways to get started, honest "free" wording) | `c792cb1` | `14a3958`: test 977/977 and e2e passed (runs 48579342253, 48579349015); merge result identical to the tested tree | live 15:38 UTC | runs 48583209122 (Render) and 48583525394 (getskyfly.com): all checks passed |

**Verified in production** after each deploy: homepage `/` HTTP 200 on getskyfly.com; login page HTTP 200;
`/healthz` HTTP 200 with the database connected; database `skyfly-db` available; pricing page HTTP 200
(Business Pro ₦199,000, Agency VIP ₦399,000; online plan payment still off); `/admin` signed out goes to the
separate Super Admin sign-in; public registration **closed** ("Business registration opens soon"; registration
approval not given); no HTTP 5xx and no app errors in the latest Render logs; background jobs running;
migrations unchanged (87 applied, latest 088, none pending); HSTS, CSP and secure session cookie present.
Not verified live (no read-only workflow fetches them; this session cannot reach the site): the wording of the
new navigation links and of the home page sections, and that business owners are refused Super Admin pages
(both covered by the automated and browser tests).

### Production deployments of PR #155 and #156 (10 Dec 2026)

Both merged with "Create a merge commit" after owner approval, one at a time, each pinned to its approved, tested
commit (the merge result was identical to the tested tree). Render deployed each automatically. Production was
checked with read-only workflows only; nothing was rolled back and no setting or customer record was changed.

| PR | Merge commit | Final tested commit and checks | Render deploy (live) | Production verification |
|---|---|---|---|---|
| #155: Super Admin view auditing (migration 089) and backup-restore safeguard (restore-only transaction mark) | `09295e2` | `25e3604`: test 993/993 (run 48591852813), e2e passed (run 48591671814); locally 993/993 and browser journey passed | 17:34:14 UTC | Verify deployment runs 48606177702 (Render) and 48606523812 (getskyfly.com): all checks passed |
| #156: self-service registration and login, 90-day introductory access, atomic Cloudy usage limits (migrations 090, 091) | `a6a6144` | `41e516e`: test 1012/1012 (run 48607042193), e2e passed (run 48607048699), restore test on the production backup passed (run 48607054651, reporting off); locally 1012/1012 and browser journey passed | 18:13:07 UTC | Verify deployment runs 48613943091 (Render) and 48614193271 (getskyfly.com): all checks passed |

**Verified in production after each deploy (read-only checks):**
- Deployed commit equals the merge commit (`09295e2`, then `a6a6144`); the previous deploy was deactivated.
- Migrations: after #155, **88 applied, latest 089, 0 pending**; after #156, **90 applied, latest
  `091_cloudy_usage_and_trial_default.sql`, 0 pending**.
- `GET /healthz` HTTP 200 with the database connected; `skyfly-db` available (basic_1gb, Frankfurt); point-in-time
  recovery available ("Database status" run 48606529319).
- Homepage `/` HTTP 200 on getskyfly.com; login page HTTP 200 (the new "Log in to Skyfly" page); `/admin` signed
  out goes to the separate Super Admin sign-in (`/admin/login`).
- Public registration **closed** ("Business registration opens soon"); public registration approval **not given**.
- No HTTP 5xx in the latest 100 requests and no recent app errors in the Render logs; background jobs (email
  automations and subscriptions, Google Sheet copies) ran OK.
- Security smoke checks: HSTS, CSP, HttpOnly + Secure session cookie; forged Stripe, PayPal and Paystack webhook
  deliveries refused; unknown API keys and orders from other websites refused. Plan prices unchanged (Business Pro
  ₦199,000, Agency VIP ₦399,000); online plan payment still off; Larose checkout still Payment on Delivery only.

**Backup and restoration evidence (production backups, restored into throwaway databases):**

| Run | What | Result |
|---|---|---|
| 48606534392 | On-demand backup after #155 (code `09295e2`) | 1941/1941 audit rows, all 298 orders identical, "Verified"; encryption round trip OK |
| 48606842978 | Isolated restore test of that backup (code `09295e2`) | migration 089 applied, "Verified" |
| 48613216906 | Backup just before merging #156 (baseline) | "Verified"; round trip OK |
| 48614198537 | Backup just after the #156 deploy | "Verified"; all 298 orders identical; round trip OK |
| 48614407010 | Isolated restore test of that backup (code `a6a6144`) | migrations 090 and 091 applied, "Verified" |

Each backup and restore test recorded its result on the Super Admin dashboard (System status), as the nightly
backup does. The production backups contained no Super Admin view entries yet, so the older-entry restore path is
proven by `test/backup-restore-audit.test.js` (a database at migration 088 with old-format entries, upgraded, backed
up and restored with the real restore script).

**Existing data preserved** (row counts per table, backup before the #156 merge vs. after its deploy): businesses
14 → 14, orders 298 → 298 (all identical: reference, business, total, status, payment), order items 395 → 395,
users 32 → 32, products 25 → 25, landing pages 44 → 44, business members 7 → 7, and every other existing table
unchanged, except: audit_log +2 (the two backup downloads are logged), backup_runs +1 (the backup report),
platform_settings +1 (migration 091 stored `trial_days` = 90; no value was stored before, so production used the
built-in 7). New tables `cloudy_usage` and `trial_reminders` were added, empty.

**What changed for existing businesses:** Cloudy daily limits now apply (25 messages per 24 hours on a trial, 100 on
a paid plan, internal businesses unlimited; configurable in Platform settings). Existing trial dates are unchanged;
new businesses will get 90 days once registration opens. Trial reminder emails are built but send nothing until an
email sender is activated.

**Not yet verified through live signed-in sessions** (covered by automated and browser tests only; no production
sign-in was used): the Super Admin "Super Admin views" card and a real view being recorded; the Super Admin
"New registrations" card and business verification status; the business dashboard trial card and Cloudy allowance;
the Cloudy daily limit being reached in production; the "Remember my session" login option; that business owners
are refused Super Admin pages; the wording of the new public navigation and home page sections (pages load, but no
read-only workflow fetches their text).

**Still inactive or outstanding (unchanged by these deployments):**
- Public registration remains **closed** (approval not given).
- Resend (email sending) and Cloudflare Turnstile (bot check) remain **not activated**.
- The live two-business production isolation audit has **not been run**; isolation is tested, not yet
  production-verified.
- Payment, billing and subscription settings and AIVORA were not changed.

### Email fixes: forgot-password timing and confirmation links vs. link scanners (11 Dec 2026), PR open, not merged

Status: **built and tested; not merged, not deployed.** Resend is still not activated, so neither email is sent in
production yet; these changes make both flows safe before it is.

- **Forgot password:** the page now answers first. The account lookup, the new reset link and the call to the
  email provider run after the response has gone, so the answer (status, headers, page) and its timing are the
  same for an existing and an unknown address. The per-address limit (3 an hour) is still counted for every
  address before answering. The `password_reset.requested` audit entry is still written (after the answer).
- **Email confirmation:** opening the link only shows a "Confirm my email" page (HTTP 200, `Cache-Control:
  no-store`). The one-time link is used only when the person presses the button (a POST with the page's CSRF
  token). Email security scanners and link previews (GET, HEAD, prefetch, repeated opens) no longer use it up.
  Links stay single-use (also under two simultaneous presses), expire after 48 hours, and a used, expired,
  replaced or made-up link is refused by both the page and the button (HTTP 410).
- Accounts that never needed confirming (created before the sender, by invitation or by a Super Admin) are
  unaffected; registration stays closed (tested with a production-like configuration).
- Possible follow-up, not changed here: the order-notification address confirmation link (`notify-verify`)
  may have the same scanner issue.

### Super Admin view logging and RLS roadmap (9 Dec 2026), stacked on PR #154

- Correction to the isolation report of 9 Dec: Super Admin workspace views were already logged
  (`admin.workspace_opened`, once per sign-in and business, kept in the session only). Now: one shared helper
  (`logAdminView`, `src/lib/adminSession.js`) for the workspace and the business page in the Super Admin area; each
  entry has the Super Admin (user_id), the business, the time, a random reference of that Super Admin sign-in (also
  written to its `admin.signed_in` entry; never the session ID), where, the path and the IP. Duplicates are refused
  by a unique index, so simultaneous first views give one entry (`migrations/089_admin_view_log.sql`).
- Database guard: these entries can only be written for a Super Admin with a reference, and cannot be rewritten or
  deleted (deleting the account clears the user; deleting the business removes its entries, as for all audit rows).
- The business page in the Super Admin area lists "Super Admin views" separately from the subscription history.
- Tests: `test/admin-view-log.test.js` (7): owners, staff, another business and a platform admin without the Super
  Admin sign-in record nothing and cannot influence entries; one entry per sign-in; simultaneous views; new sign-in;
  database guard; account and business deletion; no application code updates or deletes audit entries.
- `docs/rls-roadmap.md`: row-level security plan, compatibility risks and tests (planned, not started; does not
  block the production verification).
- **Restore fix (10 Dec 2026), found in the merge review:** the guard refused, during a restore, any view entry
  written before 089 (no sign-in reference; the current production code writes one each time a Super Admin opens
  a client workspace) and any view by an account that is no longer a Super Admin. A backup holding either would
  have failed to restore, including in the nightly backup check and the "Backup restore test" workflow. (The
  9 Dec production backup holds no view entries yet, so it was not affected today.) Now a restore
  writes a mark for its own transaction (`backup_restore_marks`); with it, and only then, view entries are copied
  back exactly as they were. The database refuses a mark in a database that has businesses, for another
  transaction, or after its transaction; updates and deletions stay refused even during a restore. No request
  handler can write a mark (only `restoreBackup`, after its empty-database check).
  Tests: `test/backup-restore-audit.test.js` (9): a database at migration 088 with old-format entries, upgraded,
  backed up and restored with the real `scripts/restore-backup.mjs` (all rows identical); forged marks; rights
  after restoring; changes and deletions during a restore; failed restore leaves nothing. Mutation checks: each of
  the six safeguards removed in turn makes at least one test fail.
  Real backup: "Backup restore test (isolated)" run 48591400897 on `a049c2e`, reporting to production switched
  off: production backup run 48329470239 (9 Dec, 16.2 MB) restored into a throwaway database with migrations up
  to 089; audit_log 1935 of 1935 rows, all 295 orders identical, "Verified: the restored database matches the
  backup file". Nothing was written to production.
  **Status (10 Dec): merged, deployed and verified live** (merge `09295e2`, migration 089 applied; see "Production
  deployments of PR #155 and #156").

### PR #152 merged and deployed (9 Dec 2026)
- Merged with a merge commit (`a7d9c8f`), auto-deployed by Render (live at 19:30 UTC). Read-only verification on
  getskyfly.com: `/healthz` 200, migration 088 applied, "New clients" = "Anyone may sign up", public registration
  approval **not given**, `/signup` closed ("Business registration opens soon"). **Merged, deployed, verified live.**

### Self-service registration, login and free introductory access (9 Dec 2026), stacked on PR #155
Product direction: any business owner, anywhere, registers and logs in without Super Admin help once public
registration is opened. The production approval gate from #152 is kept: nothing here opens registration.
- Login: email, password with Show/Hide, "Remember my session on this device (30 days)" (unticked: the cookie ends
  with the browser), Log In, Forgot Password?, "Don't have an account? Create an account." (only when registration is
  open; otherwise "Business registration opens soon"). Script served from `/static/auth.js` (no inline scripts).
- Registration asks only for full name, business name, email, password, confirm password and agreement to the Terms
  and Privacy Policy. The phone number is no longer asked for (an old form that still sends one is checked). No NIN,
  ID, documents, invitation code, approval or WhatsApp. The browser's time zone sets the business's time zone (any
  country; unknown names fall back to Africa/Lagos). Email confirmation unchanged; the confirmation link now opens
  Cloudy's guided setup of the owner's own business.
- Free introductory access (existing trial, extended): length set by a Super Admin (0–365 days; set to 90 or 60 in
  Platform settings, not hard-coded), its own limits for landing pages, team size and Cloudy messages (blank = plan's
  usual), a dashboard card with start date, last free day, days left, Cloudy messages left and an upgrade link; owner
  emails 7 and 3 days before the last day and on it (once each, `trial_reminders`). After the last day the existing
  rule applies (paid tools stop, subscription page stays open); nothing is deleted.
- Cloudy daily cap (closes the gap in `docs/free-access-proposal.md`): every Cloudy message (chat, guided setup,
  Command Center) counts; default 25 per 24 hours on a trial, 100 on a plan, configurable; refused before any AI call;
  internal businesses uncapped. Shown as "N of M left".
- Super Admin: "New registrations (last 30 days)" on the overview (registered date, trial dates, account status,
  subscription, verification); the business page shows registration, trial dates and verification.
- Verification prepared only: `businesses.verification_status` (default `unverified`); `docs/business-verification-roadmap.md`.
- WhatsApp help ("Need help setting up your business? Speak with our onboarding team") on registration and in the
  guided setup; optional.
- Tests: `test/self-service.test.js` (16), updated wording tests, browser journey (Pixel 7, iPhone 13, desktop) with
  login, forgot password, registration, onboarding and trial card checks. Screenshots: `docs/screenshots/self-service/`.
  **Status (10 Dec): merged, deployed and verified live** (merge `a6a6144`, migrations 090 and 091 applied; see
  "Production deployments of PR #155 and #156"). Public registration stays closed in production.
- Refinements approved 10 Dec 2026 (same PR):
  - Default free introductory access is **90 days** for new registrations (`DEFAULT_TRIAL_DAYS`; migration 091
    changes the stored value only if it is still the seeded 7, and records the change in the platform setting
    `trial_days_default_changed`; if no value is stored, it stores 90). Configurable in Platform settings;
    existing trials keep their dates.
  - **Atomic Cloudy accounting**: each message reserves a row in `cloudy_usage` under a per-business transaction lock
    before the AI call, so simultaneous requests cannot exceed the allowance; a failed AI call releases its row.
    Concurrency tests (30 parallel reservations, limit 5 → exactly 5; 12 parallel Cloudy questions, allowance 3 →
    exactly 3 AI calls) and mutation checks (no lock, no release, no default change: each fails the tests).
  - `docs/starter-plan-proposal.md`: permanent free Starter plan (features, limits, restrictions, estimated costs).
    Proposal only.
- Corrective update 10 Dec 2026 (same PR): takes in the corrected PR #155 (restore-only transaction mark, see
  above) with a merge commit. Home page "How it works" no longer mentions a phone number: registration asks for
  name, business name, email address and password only; `test/get-started.test.js` now checks the exact set of form
  fields and the home page wording.

### Security, isolation and email fixes (11 Dec 2026): merged and deployed; production audit not yet run

| PR | What | State |
|---|---|---|
| #160 | Signed-in pages never stored by the browser (`no-store, private`, `Pragma: no-cache`, `Vary: Cookie`); read-only live check workflow `e2e-live-no-store.yml` | **Merged, deployed** (`fc87748`), deploy check passed. The signed-in live check couldn't run: the `SKYFLY_OWNER_*` secrets no longer exist. The isolation audit checks it signed in. |
| #158 | Forgot-password answers before any account lookup; email-confirmation links need a button press (link scanners can't use them) | **Merged, deployed** (`aa56f25`), deploy check passed |
| #161 | Isolation audit: only the four `SKYFLY_ISO_*` secrets, in the protected environment `isolation-audit`. New checks: same browser, no-store, mobile API, MCP, workers, key revocation, original passwords refused | **Merged, deployed** (with #162, `aef59d3`). Local rehearsal: 23/23, 0 leaks, 0 external calls. Not run in production |
| #162 | Super Admin list-page views logged (W7); the real owner shown and recorded for businesses made by a Super Admin (W9) | **Merged, deployed** (`aef59d3`), deploy check passed (run 48885493305) |
| #159 | Isolation report, updated with all of the above, the W6 decision and the W8 correction | Docs only; merged with this record. The W6 decision (accepted for launch) was **reversed by the owner on 12 Dec**: see the W6 section below |
| #163 | Row-level security stage 1: forced policies on all 59 business-owned tables, enforced when a business context is set | **Open; needs separate approval** (production migration). Rehearsed on a restored copy of the production backup: all checks passed |

- Every emailed link (confirm email, reset password, invitations, order-notification confirmation, unsubscribe)
  only opens a page. Only a button (POST) acts, so email scanners can't use a link up. Checked in code.
- **Production isolation is not yet production-verified.** The live two-business audit needs:
  - two test businesses created by the owner;
  - the four secrets in the `isolation-audit` environment;
  - the owner's go-ahead (`docs/phase1-production-isolation-test.md`).
- **Payments:** Skyfly's plans are billed only with Skyfly's own `PAYSTACK_SECRET_KEY` (not set; live keys are
  blocked unless approved). Businesses can connect their own **Stripe and PayPal**: the money goes straight to them,
  and Skyfly stores only account IDs. Not set up on the platform yet.
  **A business connecting its own Paystack account is not built.**

### W6: business-bound credential encryption (12–13 Dec 2026): built, tested, deployment prepared; not merged, not deployed

The owner did not accept W6 as a launch risk. Stored integration credentials are now sealed for their own business,
place, provider, type and credential record (AES-256-GCM, per-business derived keys, authenticated data, key IDs,
revoked records refused by the database). Design, threat model, rollout and procedures: `docs/credential-encryption.md`.

| Step | State |
|---|---|
| Implemented | Yes: PR #165 (branch `claude/w6-bound-encryption`), CI 1059/1059 |
| Locally tested | Yes: `test/credentials.test.js` (15), `test/credential-binding.test.js` (12), mutation check (every one of 10 mutations caught), full suite. Deployment preparation (13 Dec): migrate refused while `SKYFLY_CREDENTIAL_WRITE=v1`; dry run reports each category (incl. Meta OAuth grants and the pre-012 backup copies), ownership and every would-be-quarantined record; the release before W6 (`70b1275`) passes its own suite on a schema with 093 except the 2 schema-inventory checks that name the 2 new tables |
| Migration rehearsed | Synthetic data: passed. Restored copy of the latest production backup (stand-in secrets, production key not used): **passed** (restore-test run 48998586379: 3 stored credentials, all v1, none shared; crash, concurrent resume, verify, exact rollback, finalize; row counts unchanged) |
| Merged / deployed | **No**: deployment prepared (docs/credential-encryption.md §11); waiting for the owner's confirmation, the Render setting `SKYFLY_CREDENTIAL_WRITE=v1` and the offline key copy |
| Rollout step 0 (13 Dec) | Done. Fresh backup (run 49097745637, restore-verified). `SKYFLY_CREDENTIAL_WRITE=v1` set on `srv-db8dgdhsrm7s73e959qg` by the "Set a Skyfly server key" workflow (run 49098665775): that one variable only; the 13 other variables' values unchanged (fingerprint check, no value printed), `SKYFLY_ENCRYPTION_KEY` unchanged; `SKYFLY_LEGACY_CREDENTIALS` and `SKYFLY_ENCRYPTION_KEYS_PREVIOUS` not set; the live commit `70b1275` redeployed. Deploy check run 49098802764: all four settings as required, healthz 200, 0 server errors, 0 migrations pending |
| Production credentials migrated | **No**: needs the owner's approval; the plan is in the PR and the doc |
| Production security independently verified | **No** |

## What is live and what still needs the owner

- **Self-service registration, login, 90-day introductory access, Cloudy daily limits and Super Admin view
  auditing: deployed and verified in production (10 Dec) with read-only checks.** Public registration stays closed
  until the owner approves it and Resend and Turnstile are activated. Signed-in screens and the live two-business
  isolation audit are still to be verified (see "Production deployments of PR #155 and #156").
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

## Privacy remediation: order data in public run logs (14 Dec 2026)

The repository is public, so GitHub Actions run logs are public. Deployment checks printed lines from the
production application logs, and some of those lines held order references, amounts and product names.

**Exposed runs deleted (owner-approved, 14 Dec).** A scan of 888 run logs found 176 affected runs (20 with order
references, amounts and product names; 156 with order references). No phone numbers or email addresses were
found in them. All 176 were checked against the scan and deleted; 0 failed. Every run, its log, jobs, job logs,
check runs and artifacts now return 404 through the authenticated API, and the run and job pages return 404
anonymously (checked from a GitHub runner, run 49329948006, with a control page still at 200). The run IDs and
counts are kept in a private record outside the repository; it holds no order information. Source code and Git
history were not changed.

**Permanent fix (PR, not merged, not deployed).**

| Step | State |
|---|---|
| Built | Application logs: the sheet evidence report, Sheets copy lines, test-order summary and tenancy report log counts, statuses, internal IDs and timestamps only; error text is reduced to a fixed category or redacted. A process-wide filter (`src/lib/logSafety.js`) redacts order references, amounts, emails and phone numbers from every server and worker log line. Deployment check (`scripts/verify-deploy.mjs`): reports counts, HTTP status codes and timestamps from the Render logs, never a log line; the order-search input was removed. Sheet report, probe-sheet and database status workflows: counts only. The 34 workflows that touch production run Node with the same redaction filter (`::add-mask::` commands pass unchanged). |
| Tested | `test/log-privacy.test.js`: real orders through the start-up path, and both scripts against a stand-in Render API full of order data; fails on the previous code with "order reference found". Full suite: see the PR. |
| Merged / deployed | **No**: waiting for the owner's approval. |
| Known limits | Render's own log store still holds the older lines until they age out; the checks no longer print them. Live end-to-end tests print their own TEST ORDERs' product names from the public catalogue; references and amounts are redacted. Business names, page addresses and masked account emails remain in the tenancy map in Render's logs (not printed publicly). |

## Next

Per the connector roadmap (docs/connectors.md): WhatsApp → Facebook Pages / Instagram → Shopify → Google Drive →
HubSpot → TikTok → Google Ads → YouTube. Gmail stays deferred. No new connector is started until the owner asks.
