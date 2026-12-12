# Multi-tenant business isolation and production security audit: preparation (11 Dec 2026)

Status: **prepared, not run in production.** The review covers `main` at `fcf51f8`, which is the code live on
getskyfly.com. Nothing was changed in production. No test businesses were created in production. No secrets,
settings, Resend, Turnstile, AIVORA, billing or advertising settings were touched. Nothing was merged or
deployed. All testing below ran locally, against throwaway databases that were deleted afterwards.

**Bottom line:** I found no route, query, background job or integration that exposes one business's data to
another. Isolation today depends on the application code (every query is limited to the signed-in member's
business), backed by strong database guards. It is **tested, but not yet production-verified**, because the
live two-business audit has not been run. The weaknesses found are listed in section 2. The most relevant one:
signed-in dashboard pages are not marked "do not store", which matters on shared computers.

## Update, later on 11 Dec 2026: what has been done since this report

| Item | Status |
|---|---|
| W1 browser storage | **Fixed and deployed** (PR #160, live at `fc87748`). Every signed-in page answers `Cache-Control: no-store, private`, `Pragma: no-cache`, `Vary: Cookie`. Tested locally (6 tests, plus a real-browser Back check). Not yet checked signed in on production: the isolation audit does that. |
| W2 row-level security | **Stage 1 prepared, not merged** (PR #163): forced policies on all 59 business-owned tables, enforced whenever a business context is set. Rehearsed on a restored copy of the production backup. It is a production migration, so it needs separate approval. See `docs/rls-roadmap.md`. |
| W3 audit workflow credentials | **Fixed** (PR #161, merged). Only the four `SKYFLY_ISO_*` secrets are used, held in the protected GitHub environment `isolation-audit` (`main` only, a required reviewer). No Super Admin, Render or Resend credential. |
| W4 missing audit checks | **Fixed** (PR #161). Added checks: same browser, no-store, mobile API, MCP, background workers, test API/MCP keys revoked, original passwords refused. Local rehearsal: **23/23 checks passed**, 1,401 requests, 1,000 cross-business attempts, 0 leaks, 0 external calls. |
| W5 staff invitation emailed | **Mitigated** (PR #161). If an email sender is configured, the audit stops before inviting anyone, so no email is sent. Run the audit with email still off. |
| W6 encrypted tokens not bound to their business | **Not accepted as a risk (owner, 12 Dec 2026). Fix built and tested, not yet merged or deployed.** Credentials are sealed for their business, place, provider, type and record; existing values are re-encrypted by a staged, reversible migration that needs the owner's approval. See `docs/credential-encryption.md`. |
| W7 Super Admin list pages not logged | **Fixed and deployed** (PR #162). |
| W8 `prepare_ad_change` ownership | **Correction: already in place.** `readOwned()` in `src/services/actions.js` refuses, at prepare time, a campaign or ad set outside the business's own ad account (tested in `test/media-buyer-*.test.js`). My entry below was wrong. |
| W9 admin-created business shows the Super Admin as owner | **Fixed and deployed** (PR #162). The real owner is shown, and becomes `owner_id` when they join. |

The rehearsal figures in section 1 (16 checks) are for the audit as it was before PR #161.

---

## 1. Existing isolation coverage (Phase 1)

### How isolation works

- **Workspace access.** Every `/businesses/:id/…` request goes through `workspaceAccess()`
  (`src/services/tenancy.js`). It loads the business only if the signed-in user is a member
  (`business_members`). The business always comes from that membership, never from the form or URL body.
  A business the user doesn't belong to answers **404**, not 403, so other businesses' IDs aren't revealed.
- **Roles.** Owner, manager and staff each get a fixed set of sections (`can()`). Sections outside the role
  answer 403.
- **Record access.** Every record route first loads the record with `WHERE id = $1 AND business_id = $2`, then
  acts on it.
  - I scanned all SQL in `src/` and found 199 statements on business-owned tables that don't mention
    `business_id`. I checked each one in context.
  - Every one either acts on a record already loaded with the business check, works through a secret token
    (order page, unsubscribe, invitation, webhook), or is a platform job that processes each record with that
    record's own business.

### What was reviewed

| # | Area | Finding |
|---|---|---|
| 1 | Database ownership | All 90 tables are classified: 59 business-owned (`business_id NOT NULL` + foreign key), 8 children of a business-owned row, 23 platform. `test/tenant-schema.test.js` fails if a new table isn't classified. |
| 1 | Database guards | Triggers refuse links between two businesses' records (migration 038, payment transactions). Composite foreign keys tie child records to the same business (e.g. Telegram messages → chats, email steps, sheet connections). One account belongs to one business (`skyfly_one_business`). |
| 2 | Workspace middleware | Membership check, Super Admin needs its separate sign-in, subscription lock, role gates. Correct. |
| 3 | Business-owned queries | Consistent "load with business, then act" pattern. No unscoped read found. |
| 4 | API routes (`/api/public`, page APIs) | API keys are stored as SHA-256 hashes and bound to one business. Another business's key on a page → 403; an unknown key → 401. |
| 5 | Mobile API (`/api/v1`) | Uses the same `workspaceAccess()` with Super Admin access off, and the same roles and subscription lock. Another business's IDs → 404. `test/mobile-api.test.js` covers it. In production it is off unless `MOBILE_API_ENABLED=yes`. |
| 6 | Cloudy and its tools | `callTool()` takes the business from the session (or the API key), never from what the AI sends. Each tool's queries filter by that business. Execute-level tools refuse MCP clients. Every call is logged in `cloudy_activity`. Tests: `cloudy-director`, `cloudy-workforce` ("nothing from another business reaches the model"). |
| 7 | MCP keys | `POST /mcp` needs an API key created with "Allow MCP access". The business comes from the key. There is a per-business rate limit and a subscription check. Only read and prepare tools are offered. |
| 8 | Advertising (Meta, TikTok) | Connections, OAuth state and grants are business-owned. The Meta sign-in callback re-checks membership. A prepared ad change uses only the business's own selected ad account and token, and needs the owner's approval. |
| 9 | Payments | Webhooks are checked by signature (Paystack HMAC, Stripe, PayPal). Stripe payment-link webhooks have one secret per business. `markPaid` refuses a payment whose amount, currency or **connected account** doesn't match the order's business. Order pages need the order's secret token (constant-time comparison). |
| 10 | Team permissions | Invitations: one live link per business and email, 14 days, single use, only for the invited email. Roles can't be raised by the member; "admin" fields are ignored. |
| 11 | Files and documents | Uploaded page files are stored by content hash (`page_blobs`). There is no route that serves a blob by hash: files are served only through a published page, or a signed preview or sandbox link for one version. Drafts → 404. |
| 12 | Webhooks | Telegram: per-business path plus a hashed secret. Payments: as row 9. Meta sign-in: OAuth state bound to the user and business. |
| 13 | Background jobs | Sheets copy, email automations, order notifications, Telegram sending, pixel events and video jobs each select records across businesses, but always use **that record's own business** settings and credentials (joins on `business_id`, composite keys). |
| 14 | Super Admin access | See Phase 4 below. |
| 15 | Sessions and caching | `httpOnly`, `sameSite=lax`, `secure` in production; CSRF tokens on every form; helmet with `no-referrer`. Signing out and signing in as another business in the same browser shows only the new business (tested). **Weakness:** see W1. |

### Evidence (run today, locally)

- **Isolation test suites:** 91/91 passed. These cover the isolation sweep, tenancy, the table classification,
  mobile API, Cloudy and its tools, Super Admin, Super Admin view logging and invitations. The sweep sends all
  **231 workspace routes in 21 sections**, GET and POST, as another business and with another business's IDs.
- **Full suite** (on the PR #158 branch earlier today): 1023/1023 passed.
- **Rehearsal of the production audit script**, run exactly as it would run in production (two existing
  ordinary owner accounts, no email sender, no bot check):
  - **all 16 checks passed**: 1,316 requests, 971 cross-business attempts, **0 responses showing another
    business's data**;
  - neither test account became a Super Admin, and both remained owners of separate businesses;
  - after the clean-up step, the original passwords were **refused** (HTTP 401).
- **External calls during the rehearsal:** the AI, email, Meta, TikTok, Telegram, Google Sheets, Stripe and
  Paystack addresses pointed to a local stand-in that counted calls. It recorded **0 calls**: no paid AI
  calls, no emails, no advertising or payment calls.

### Correction to my earlier report

I said the order-notification address link (`/notify/verify/…`) might have the link-scanner problem fixed in
PR #158. It doesn't: it already shows a page and only its button confirms.

---

## 2. Remaining weaknesses

| ID | Severity | Weakness | Proposed fix |
|---|---|---|---|
| W1 | **Medium** | Signed-in dashboard pages (dashboard, **orders list with customer names and phones**, settings and others) have no `Cache-Control` header. Only some pages (e.g. `/account`, the mobile API) send `no-store`. On a shared computer, the browser can show a previous user's pages with Back after sign-out, and an intermediate cache could keep a copy. I confirmed this on a local server. This doesn't let one business read another's data through Skyfly, but it does expose data on shared devices. | One middleware: `Cache-Control: no-store, private` (+ `Vary: Cookie`) on every response for a signed-in session, with a test. Small PR. |
| W2 | Medium (structural) | No database row-level security. A future query that forgets `business_id` would not be stopped by the database. Today the route sweep and classification tests catch this for routes, but not for every possible query. | RLS as a second layer (Phase 2 below). |
| W3 | Medium (process) | The audit workflow (`e2e-live-isolation.yml`) still supports **Super Admin credentials** (`SKYFLY_ADMIN_EMAIL` / `_PASSWORD`) and a public-registration fallback. It also reads the **production Resend key from Render** with `RENDER_API_KEY`. These conflict with your rules (no Super Admin credentials in GitHub Secrets; least privilege). | Remove the Super Admin and public-registration modes and the step that reads the Resend key. The workflow then runs only with the four `SKYFLY_ISO_*` secrets. |
| W4 | Low (coverage) | The production audit doesn't yet check: the mobile API, MCP, a switch between the two accounts in the same browser, cache headers, or that the original passwords stop working. These are all covered locally. | Add these steps to the audit script (section 6). |
| W5 | Low (sequencing) | If an email sender is active, the staff invitation is emailed instead of shown on the page. The script's staff step then fails (seen in the rehearsal), and Skyfly sends a real email to an `@skyfly.invalid` address, which bounces. | Run the audit while email stays off (today's state), or first change the script to use a staff inbox you control. |
| W6 | Low | Encrypted third-party tokens (AES-256-GCM) aren't bound to their business row. Someone with direct **write access to the database** could copy one business's encrypted token to another. | **Being fixed** (12 Dec): business, place, provider, type and record bound as authenticated data, per-business keys, staged migration. See `docs/credential-encryption.md`. |
| W7 | Info | Super Admin list pages (businesses, registrations, infrastructure) aren't logged as views. Opening one business is logged. I checked: these list pages show **no customer data** (no customer names, phones or emails). | Optional: log list-page views too. |
| W8 | Info (**corrected: already checked**, see the update above) | `prepare_ad_change` doesn't check, when preparing, that the Meta object ID belongs to the business's ad account. Carrying out the change uses only that business's own token and ad account, and needs owner approval. | Optional: check ownership when preparing. |
| W9 | Info (display) | A business created by a Super Admin keeps the Super Admin's account as `owner_id`. This gives **no access** (access is by membership only), but the Super Admin's registrations list shows the Super Admin's email as "owner". | Set `owner_id` when the owner accepts the invitation. |

---

## 3. Database security and row-level security (Phase 2): assessment, not implemented

**Current protection:**
- application-level limits on every query;
- `NOT NULL` `business_id` plus foreign keys on all 59 business-owned tables;
- triggers that refuse links between businesses, and composite foreign keys;
- one business per account;
- an append-only Super Admin view log;
- the classification test, which forces a decision on every new table.

**Weakness:** the database doesn't limit reads. One login role is used for everything, and it most likely owns
the tables (the usual Render set-up; to be confirmed with the read-only database status check).

**Proposed RLS architecture:**
1. **Request context.** One helper runs each request's queries in a transaction that first runs
   `set_config('skyfly.business_id', <id>, true)`. The setting is transaction-local, so a pooled connection
   can't carry it to the next request. The business is set from the membership check, a webhook's verified
   record, or a public page's slug or token.
2. **Policies.** On each of the 59 business-owned tables:
   `ENABLE` + `FORCE ROW LEVEL SECURITY`, then
   `USING (business_id = current_setting('skyfly.business_id', true)::bigint) WITH CHECK (same)`.
   The 8 child tables use `EXISTS` on their parent, or get a `business_id` column (the existing triggers already
   guarantee it matches).
3. **Roles.**
   - `skyfly_app`: not the table owner and without `BYPASSRLS`; used by web requests.
   - `skyfly_platform`: for jobs that rightly work across businesses (subscription expiry, emails, Sheets,
     Super Admin pages). The policy allows it only with an explicit, audited `skyfly.platform = on` setting.
   - The owner role: only for migrations and backups.
4. **No context → no rows.** The policy fails closed: a query that sets no business sees nothing.

**Compatibility risks:**
- **Code change size.** About 984 `pool.query` calls in 89 files, and 28 places with explicit transactions, must
  run inside the context helper.
- **Background jobs and Super Admin pages** would silently see nothing (no emails sent, empty pages) if they miss
  the platform role, instead of failing loudly.
- **Render Postgres.** Creating extra roles must be confirmed on the current plan. The fallback is `SET ROLE`
  inside one login.
- **Performance.** `EXISTS` policies on large child tables (order items, events) need `EXPLAIN ANALYZE` checks.
- **Public pages and webhooks** must set the context from their verified lookup.
- **Backups and restores** must keep running as the owner role. The restore safeguard (migration 089) is
  unaffected.

**Migration and rollback strategy:**
1. Add the helper and roles while all policies are still permissive, in shadow mode: log any query that would
   be refused.
2. Fix the code paths found that way.
3. Turn tables over in small groups, most sensitive first: orders and customers, then ad finance, AI
   conversations, encrypted integrations.

Each group is one migration with a tested reverse (`DISABLE ROW LEVEL SECURITY` and `DROP POLICY`). Rollback
needs no data change, and switching the app back to the previous role is a settings change. Each step goes to
production only with your approval and after a backup and restore check.

**Required testing:**
- the existing isolation sweep, tenancy, mobile API, AI-tool and MCP tests unchanged with RLS on;
- generated tests per table: with business A's context, B's rows can't be read, inserted, updated or deleted;
- a query with no context returns nothing;
- the app role has no `BYPASSRLS` and doesn't own tables;
- platform jobs still reach all businesses, and that access is audited;
- `EXPLAIN ANALYZE` before and after;
- the browser journey and the live audit re-run after each step.

**Size:** a multi-PR project, as in `docs/rls-roadmap.md`. I recommend running the live two-business audit
first, then fixing W1, then starting RLS.

---

## 4. Super Admin (Phase 4)

| Requirement | Status |
|---|---|
| Separate sign-in | ✅ `/admin/login` (password asked again, valid 8 hours on that device). A normal sign-in counts as an ordinary account. |
| Business owners can't open Super Admin routes | ✅ All 54 Super Admin routes answer 404 to owners and staff, GET and POST: 162 requests in the rehearsal, plus the local sweep. |
| Administrative business views are audited | ✅ Opening a client's workspace or its Super Admin page is logged once per Super Admin sign-in and business (`admin_view_log`, append-only, guarded against rewrites; migration 089). List pages: see W7. |
| Administrative changes are audited | ✅ I checked all 41 Super Admin POST routes. Each change writes to the audit log directly or through its helper (subscription save, invitation, test link, Google connection). The remaining routes are read-only checks (domain checks, sign-out). |
| Secret payment credentials never exposed | ✅ Payment pages state that only account identifiers are stored. Third-party tokens are encrypted (AES-256-GCM, key only in the server settings). Platform keys (Paystack etc.) live in Render and are reported by name only. No Super Admin page shows a secret. |

Super Admin view logging can't be checked by the automated audit without Super Admin credentials, which you
don't want stored. It is a **manual step** for you (section 6, step 7).

---

## 5. Test safety (Phase 5): how the audit meets each rule

| Rule | How |
|---|---|
| Only two authorised test businesses | The script signs in only with the two `SKYFLY_ISO_*` accounts. A third login is a staff member that A invites inside A. |
| Clearly marked synthetic records | Names include a run tag and "(test)". The single order is marked test. Products, pages and contacts carry the run tag. |
| No real customer data | Only made-up values (run-tag names, `@skyfly.invalid` addresses, a made-up phone number). |
| No paid AI calls | No Cloudy chat, campaign draft or research is created (rehearsal: **0 AI calls**). Cloudy and Media Buyer routes are only swept with the other business's IDs, which are refused before any AI call. |
| No real emails or WhatsApp | With the email sender off (today), nothing is sent (rehearsal: 0 email calls). Nothing sends WhatsApp. See W5 if email is switched on first. |
| No Meta or budget changes | No Meta connection is made; Meta and Ad Finance routes are swept with placeholder IDs (rehearsal: 0 Meta calls). |
| No payment transactions | No payment connection; the test order is cash on delivery and marked test (rehearsal: 0 Stripe or Paystack calls). |
| Existing businesses preserved | The script touches only A and B. A's records are compared before and after every attack. A backup is taken before the run (section 7). |
| Clean-up | Section 7. |

---

## 6. Production audit prerequisites, accounts, secrets and execution steps

### Prerequisites

1. **Your decision on how the two test accounts are made** (needs your approval). I recommend Option B.
   - **Option B (recommended):** you, signed in as Super Admin in a normal browser, open Platform admin →
     Businesses → New, twice: "Isolation A (test)" and "Isolation B (test)".
     - Choose the status *Internal* (no billing, no trial emails), and give each an owner invitation to an
       inbox you control (e.g. two "+" addresses of your own mailbox).
     - With email off, the invitation link is shown on screen. Open each in a private window and set a long,
       unique password.
     - This needs **no** Resend, no Turnstile and no change to registration. Both are ordinary owner accounts
       in separate businesses.
   - **Option A (the original plan):** two one-time test registration links. This also tests registration
     live, but needs Turnstile (and Resend for email confirmation) to be active first, which you haven't
     approved.
2. **A small PR updating the audit** (needs your approval; test and workflow files only):
   - remove the Super Admin and public-registration modes and the step that reads the Resend key (W3);
   - add these checks: mobile API (if enabled) with the other business's IDs → 404; MCP with B's key returns
     only B's data and A's IDs return nothing; the two accounts in the same browser one after the other;
     `Cache-Control` report (W1); the original passwords refused after rotation (W4);
   - change nothing else.

   Merging it redeploys the same app code (Render deploys on every merge), so it needs your approval like any
   merge.
3. **Optional but recommended:** the W1 fix (a separate small PR) before the audit, so the audit can confirm it
   live.
4. Email (Resend) stays **off** during the run, or W5 is fixed first. Turnstile stays as it is. Registration
   stays closed.

### Required accounts and secrets

| What | Where | Notes |
|---|---|---|
| `SKYFLY_ISO_A_EMAIL`, `SKYFLY_ISO_A_PASSWORD`, `SKYFLY_ISO_B_EMAIL`, `SKYFLY_ISO_B_PASSWORD` | GitHub → Settings → Secrets and variables → Actions, entered by **you** | Ordinary owner accounts only. Never typed into chat. Used only by "Live isolation audit (two test businesses)". |
| **No** `SKYFLY_ADMIN_*` secrets | — | Please confirm in the same GitHub page that no `SKYFLY_ADMIN_EMAIL` / `SKYFLY_ADMIN_PASSWORD` secret exists. This session can't list secret names (GitHub refuses that path through the proxy). |
| No Resend or Render key for this workflow | — | Removed by the PR in prerequisite 2. |

### Temporary credential safeguards

- Passwords are generated by you (a password manager), unique and used nowhere else.
- The workflow prints no secrets: GitHub masks them, and the script prints only PASS/FAIL lines, counts and
  business numbers. No screenshots or artifacts are uploaded.
- Only the isolation workflow reads the `SKYFLY_ISO_*` secrets. I checked all workflows today: only
  `e2e-live-isolation.yml` refers to them (and it is also the only one that refers to `SKYFLY_ADMIN_*`, which
  the PR in prerequisite 2 removes). I'll repeat the check just before the run.
- At the end of the run, the script replaces all three test passwords (A, B, A's staff member) with random ones
  nobody knows, and then checks that the original passwords are refused.
- You then delete the four secrets and confirm on the GitHub Secrets page that they're gone. This session can't
  list secret names, so that confirmation has to come from you. I won't start the workflow again just to check.
- Neither account is ever given Super Admin rights. The script checks this at the start and the end and fails
  otherwise.

### Proposed execution steps (each only after your go-ahead)

1. **Read-only before the run:**
   - production check (`verify-deploy`): deployed commit, migrations, registration closed;
   - a backup (`backup.yml`) as the "before" baseline, with record counts per table.
2. **You** create the two test businesses and accounts (Option B), then add the four secrets.
3. **I** start "Live isolation audit (two test businesses)" against `https://getskyfly.com`, about 10–15
   minutes.
4. **I** report each check: PASS/FAIL, request counts, cross-business attempts, leaks (must be 0).
5. **If any check fails:** I stop and report the exact failure. No fix or rollback without your approval.
6. **Read-only after the run:**
   - another backup, compared with the baseline: only the two test businesses and their records, plus audit
     log rows, may differ;
   - a production check confirming no errors in the service log.
7. **You (manual, 2 minutes):** sign in to Super Admin and open Business A. Confirm the "Super Admin views" card
   records the visit, and that A's dashboard shows A's test records only.
8. **You** delete the four secrets. **I** update `docs/PROJECT-STATUS.md` in a docs-only PR. Isolation is then
   described as "production-verified (two-business audit, run N)".

---

## 7. Rollback and clean-up strategy

- **Nothing to roll back in code or settings.** The audit changes no settings, runs no migration and deploys
  nothing.
- **Accounts:** the passwords are rotated by the script. Afterwards, optionally, Super Admin → Accounts →
  disable the three test accounts (A, B, A's staff).
- **Test records:** kept by default, because they are labelled "(test)" and excluded from sales figures. If you
  want them removed, the safe way is:
  - lock both test businesses in Super Admin;
  - or, with separate approval, delete only those two businesses after a fresh backup.

  A business deletion cascades only to that business's own rows, and the before/after backup comparison proves
  nothing else changed.
- **If the audit finds a leak:**
  - stop;
  - change the two test passwords at once (the run normally does this);
  - report the route and the evidence (without customer data);
  - propose a fix PR.

  No production change is made without your approval.
- **Secrets:** deleted by you right after the run, whatever the result.
