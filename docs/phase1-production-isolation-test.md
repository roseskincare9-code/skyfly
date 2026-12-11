# Production isolation test with two ordinary test businesses

Status: **prepared, not run.** Updated 11 Dec 2026 (isolation audit report, `docs/isolation-audit-2026-12-11.md`,
section 6, Option B). The run needs the owner's explicit go-ahead.

The workflow uses **only** the four `SKYFLY_ISO_*` secrets. It uses no Super Admin sign-in, no Render or Resend
key, and no public registration. If any of the four is missing, it does not run.

## Before it can run

1. The owner approves the run.
2. Email (Resend) is **off** in production during the run. With a sender configured, the staff invitation would
   be emailed to a made-up address, so the audit stops at that step and sends nothing. Turnstile stays as it
   is. Registration stays closed.
3. Recommended: the dashboard no-store fix (W1) is deployed first. Without it, the check "Signed-in pages are
   never stored by the browser" fails. That is a real finding, not a fault in the audit.

## What a person does (about 15 minutes)

1. Signed in as Super Admin in a normal browser: Platform admin → Businesses → New, twice:
   "Isolation A (test)" and "Isolation B (test)".
   - Status *Internal*: no billing, no trial emails.
   - An owner invitation to an inbox you control for each, e.g. two "+" addresses of your own mailbox. No
     customer data.
   - With email off, the invitation link is shown on screen. Open each one in a private window and set a long,
     unique password.
   - Both are ordinary owner accounts in separate businesses. Neither is a Super Admin.
2. Save the four sign-in details as **environment secrets** of a protected GitHub environment, never in chat:
   - GitHub → the repository → Settings → Environments → New environment, named exactly `isolation-audit`.
   - Required reviewers: yourself. Deployment branches and tags: "Selected branches", add `main` only.
   - In that environment, add `SKYFLY_ISO_A_EMAIL`, `SKYFLY_ISO_A_PASSWORD`, `SKYFLY_ISO_B_EMAIL` and
     `SKYFLY_ISO_B_PASSWORD` as environment secrets, not as repository secrets.

   Only a job that names this environment can read them, and only the isolation workflow does. Every run waits for
   your approval in GitHub before it starts. No Super Admin sign-in is stored anywhere. Check that no
   `SKYFLY_ADMIN_*` secret exists.
3. Run the workflow "Live isolation audit (two test businesses)" with the address `https://getskyfly.com`.
4. After the run, delete the four secrets (or the whole `isolation-audit` environment) and confirm they are gone. The run has already:
   - replaced the three test passwords (A, B and A's staff member) with random ones nobody knows;
   - checked that the original passwords are refused.

   Optionally, disable the test accounts in Super Admin → Accounts.

## What the audit does

The route list is read from `src/routes/workspace.js` (shared with the local test, `test/lib/workspace-routes.js`):
**231 workspace routes in 21 sections**, plus 54 Super Admin routes. Every swept route has a written access rule.

| Step | Check |
|---|---|
| Setup | A and B sign in with the normal business login; neither can open `/admin` |
| Records | A (and B) create marked test records through the dashboard: business settings, product, landing pages (draft, active, uploaded), Meta and TikTok pixels, email template and automation, customer contact, API key, one order marked test, a second API key with MCP access (both keys revoked at the end), **branding**, **guided setup answers (Welcome)**, **Cloudy task**, **AI Media Buyer business profile**; A invites a **staff member** |
| Signed out | all 231 routes of A: GET → sign-in page, POST refused, nothing of A shown |
| B inside A | all 231 routes, GET and POST, with A's real record IDs → 404, nothing of A shown |
| A inside B | the same, the other way round |
| B with A's IDs | every ID route in B's own workspace with A's IDs (read, update, delete): nothing of A shown or changed |
| Tampering | B's form with `business_id` = A; B's API key on A's page (refused 403); unknown key (401) |
| Searches and exports | 13 search, export, analytics and activity views as B: nothing of A |
| Super Admin | A, B and A's staff: all 54 Super Admin routes → 404 |
| Role escalation | staff cannot make themself owner; "admin" fields and roles are ignored |
| Team permissions | A's staff member: every route outside the staff role (208 requests, including Ad Finance, Branding, Welcome, campaigns, integrations, team) → 403; B → 404; the owner sees the refused Ad Finance attempts in its history |
| Files and links | A's drafts, uploads, previews and order page are not reachable without their secret |
| Unchanged | A's own pages show exactly the same records before and after every attack (Ad Finance history's "Refused" rows excepted: they are the security record of the attempts) |
| One browser | A signs out and B signs in on the same browser: A's pages → 404, B's dashboard shows nothing of A |
| No-store | dashboard, orders, an order, customers and settings answer `Cache-Control: no-store` |
| Mobile API | if `/api/v1` is switched on: each owner sees only its own business; 10 requests with A's IDs as B → 404; both app sessions signed out. If it is off (404), the log says so |
| MCP | an MCP key per business: 5 read tools each show only that business; execute tools with A's IDs refused; unknown key and a key without MCP access → 401 |
| Background jobs | after the workers' next cycle (70 s), 8 of B's pages still show nothing of A |
| Clean-up | the four test API keys (normal and MCP, A and B) are revoked and then refused (401); the three test passwords are replaced with random ones |
| After clean-up | the original passwords are refused on the website and in the app; `/admin` → 404 for A and B |

## Sections and what is planted in A

| Section | Marked record in A | Cross-business protection checked |
|---|---|---|
| Customers and orders | test order (marked test), customer contact | read, update, delete, export, search |
| Products | product | read, update, delete |
| Campaigns (AI Media Buyer) | business profile | all routes, read and write; campaign drafts and items with placeholder IDs |
| Ad accounts | none (no Meta connection is made) | all routes with placeholder IDs |
| Ad Finance | none (amounts need a connected Meta ad account) | all routes; staff refused; owner-only |
| Branding | display name, tagline, colours | read, update, logo |
| Welcome (guided setup) | answers to step 1 | owner-only; staff refused; other business 404 |
| Team | staff member, invitation | role change refused; other business 404 |
| AI conversations (Cloudy) | Cloudy task | all Cloudy routes; conversations with placeholder IDs |
| Integrations | pixels, API key | sheets, WordPress, Telegram, payments with placeholder IDs |

**Not created in production, on purpose:** campaign drafts and Cloudy conversations (they call the AI service,
which costs money), Meta ad accounts and Ad Finance amounts (no Meta change), WordPress, Telegram and Google Sheets
connections (external services). Their routes are still swept with placeholder IDs, and the local test
(`test/isolation-sweep.test.js`) plants every one of these record types in a throwaway database.

## Rehearsal

On 11 Dec 2026 the updated audit was run end to end against a local Skyfly server, in this exact mode:
- throwaway database; two pre-made owner accounts; no email sender; mobile API on;
- every paid or external service pointed at a stand-in that counts calls.

Results:
- **With the no-store fix applied:** all 23 checks passed. 1,401 requests, 1,000 cross-business attempts,
  0 responses showing another business's data, 0 calls to AI, email, Meta, payment or other external services.
- **Without it (`main` before PR #160):** one check fewer passed. The no-store check failed with no `Cache-Control` on the five
  pages, as expected.
- Without the four secrets, the script stops with "NOT RUN" and the workflow skips the step with a warning.

## Evidence the run produces

The workflow log: one PASS or FAIL line per check with counts, a summary (requests, cross-business attempts,
blocked, leaks) and the two test business numbers. No passwords, keys or links are printed.
