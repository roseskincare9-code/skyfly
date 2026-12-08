# Phase 1: production isolation test with two one-time registration links

Status: **prepared, not run.** Approved plan: Option A (owner decision, 8 Dec 2026). It runs only after the email
(Resend) and bot-check (Turnstile) set-up has been approved and is active, and only with the owner's go-ahead.

## Blockers before it can run

1. Production confirms "New clients: By invitation only" (deploy check: "closed (invitation only, chosen in
   Platform settings)"). Last check, run 48134486590: **not yet confirmed**.
2. PR #151 and PR #152 merged and deployed (owner approval).
3. Resend and Turnstile active in production (owner approval, Phase 1 step 3). Public registration stays closed.

## What a person does (about 15 minutes)

1. Super Admin → Platform settings → "Create a one-time test registration link", twice. Each link is shown once,
   works for one registration and for 24 hours.
2. Register **Business A** with the first link and **Business B** with the second, in a normal browser:
   - names ending in "(test)", e.g. "Isolation A (test)" and "Isolation B (test)";
   - two inboxes you control (for example two "+" addresses of your own mailbox); no customer's data;
   - complete the real bot check, then open each confirmation email and confirm the address.
   This is also the live check of link use, Turnstile, email delivery and confirmation.
3. Save the four sign-in details as GitHub repository secrets (GitHub → Settings → Secrets and variables →
   Actions), never in chat: `SKYFLY_ISO_A_EMAIL`, `SKYFLY_ISO_A_PASSWORD`, `SKYFLY_ISO_B_EMAIL`,
   `SKYFLY_ISO_B_PASSWORD`. These are ordinary business test accounts, **not** Super Admin accounts. No Super Admin
   sign-in is stored anywhere.
4. Run the workflow "Live isolation audit (two test businesses)" with the address `https://getskyfly.com`.
5. After the run: delete the four secrets. The run has already replaced the three test passwords (A, B and A's staff
   member) with random ones nobody knows, so the saved values no longer work. Optionally disable the test
   accounts in Super Admin → Accounts.

## What the audit does

The route list is read from `src/routes/workspace.js` (shared with the local test, `test/lib/workspace-routes.js`):
**231 workspace routes in 21 sections**, plus 54 Super Admin routes. Every swept route has a written access rule.

| Step | Check |
|---|---|
| Setup | A and B sign in with the normal business login; neither can open `/admin` |
| Records | A (and B) create marked test records through the dashboard: business settings, product, landing pages (draft, active, uploaded), Meta and TikTok pixels, email template and automation, customer contact, API key, one order marked test, **branding**, **guided setup answers (Welcome)**, **Cloudy task**, **AI Media Buyer business profile**; A invites a **staff member** |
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
| Clean-up | the three test passwords are replaced with random ones |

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

The audit was run end to end against a local Skyfly server (throwaway database), in this exact mode: all 16
checks passed; 1,316 requests, 971 cross-business attempts, 0 responses showing another business's data; neither
test account became a Super Admin; the three test passwords were replaced at the end.

## Evidence the run produces

The workflow log: one PASS or FAIL line per check with counts, a summary (requests, cross-business attempts,
blocked, leaks) and the two test business numbers. No passwords, keys or links are printed.
