# Business-bound credential encryption (W6)

Finding W6 of the isolation audit (docs/isolation-audit-2026-12-11.md): integration credentials that businesses save
were encrypted, but the ciphertext was **not bound to the business it belongs to**. This document is the threat model,
the design, the migration, and the operating procedure for the fix.

## Status

| Step | State |
|---|---|
| Implemented | Yes (PR #165, branch `claude/w6-bound-encryption`) |
| Locally tested | Yes: unit, integration and mutation tests (below), full suite; compatibility of 093 with the release before W6 (§11) |
| Migration rehearsed | Yes: synthetic data, and a restored copy of the latest production backup with stand-in secrets (restore-test run 48998586379, passed). See "Rehearsal" |
| Merged | Yes: `615b70b` (13 Dec) |
| Deployed | Yes, phase 1 (rollout step 1: reads v1 and v2, writes v1, migrate refused); live 13 Dec, deploy check run 49161011906 |
| Production credentials migrated | **No**: needs the owner's approval (production plan below) |
| Production security independently verified | **No** |

W6 is fixed in production only once every row in the last three lines is "Yes".

## 1. Inventory: where credentials live and who uses them

Only these credentials are stored in the database. Every other secret (Paystack platform key, Stripe/PayPal platform
keys, Meta app secret, OpenAI key, Skyfly's own pixel token and notification key, backup key) lives only in Render's
environment, never in a database row.

| Credential (registry name) | Table.column | Owner key | Written by | Read by |
|---|---|---|---|---|
| Email provider API key (`email_api_key`) | `email_settings.api_key_enc` | business (PK) | Email → Sending setup (`routes/email.js`) | email automation worker, order notifications worker, test email (`emailAutomation.js`, `orderNotifications.js`) |
| Telegram bot token (`telegram_bot_token`) | `telegram_connections.token_enc` | business (PK) | Integrations → Telegram (`telegram.js connectBot`) | Telegram send worker, re-check, Cloudy/MCP Telegram tools |
| WordPress login and secret (`wordpress_login`, `wordpress_secret`) | `wordpress_connections.login_enc`, `.secret_enc` | business (PK) | Integrations → WordPress (`wordpress.js connectSite`) | Cloudy and MCP store tools, owner-approved store changes, re-check |
| Stripe Payment Links signing secret (`stripe_link_signing_secret`) | `stripe_link_webhooks.signing_secret_enc` | business (PK) | Payments → Stripe links (`stripeLinks.js saveLinkSecret`) | the public webhook `/webhooks/stripe/payment-links/:token` |
| Meta ad account token (`meta_ad_token`) | `ad_connections.token_enc` | row `id`, business | Media Buyer connect, Facebook Login (`metaAds.js`, `metaLogin.js`) | Media Buyer, Cloudy ad tools, monitors and workers (`metaAds.js`) |
| Meta login grant (`meta_oauth_token`, 30 minutes) | `meta_oauth_grants.token_enc` | row `id`, business, user | Facebook Login callback (`metaLogin.js`) | connecting chosen ad accounts |
| Conversions API token (`tracking_access_token`) | `tracking_pixels.access_token_enc` | row `id`, business, platform | Tracking & Pixels (`routes/pixels.js`) | server Purchase events (worker), test events, retries (`pixels.js`) |
| Sheet API URL (`sheet_api_url`) | `sheet_connections.api_url_enc` | row `id`, business | Google Sheets (`sheets.js`, `routes/googleSheets.js`) | sheet sync worker, checks, reconciliation |
| Retired pixel tokens (`legacy_*`) | `pixel_settings`, `additional_pixels`, `backup_before_012.pixel_settings` `.access_token_enc` | row `id`, business | nothing since migration 033 | nothing (backup only); bound by the migration all the same |
| Google service-account key (platform) | `platform_settings['google_service_account'].value.enc` | the platform | Platform admin → Google key | Google Sheets API (all businesses' sheets) |

Per-business **payment providers** store no secrets: `payment_connections` holds only Stripe/PayPal account IDs (OAuth
onboarding); Paystack is used only for Skyfly's own plan billing with the platform key in the environment. A business
connecting its own Paystack account is not built.

Operations per credential:

- create, update, rotate: saving a new secret (the owner pastes it again). Each new secret is a **new credential
  record** (`cred_id`).
- retrieve and decrypt: only server-side, at the moment of use, for the business whose request, job or webhook it is.
  The business comes from the signed-in membership (`req.business`), the API key (MCP, `/api/v1`), the job's own row
  (workers), or the webhook endpoint's row (Stripe links). Never from a value the browser or caller sends.
- revoke and delete: disconnecting deletes the row; replacing a secret replaces the record. Both revoke the old
  `cred_id` (below).
- Super Admin sees only counts, formats and key IDs (Platform admin → Credentials); Cloudy and MCP tools never return
  credentials; error texts never contain them (they are scrubbed where a provider might echo them).

## 2. Root cause and previous design

Format v1: `v1.<iv>.<tag>.<ciphertext>`. AES-256-GCM with one key for every business (`SKYFLY_ENCRYPTION_KEY`) and **no
authenticated data**. A v1 ciphertext decrypts in any row, any table, for any business. So the encryption protected the
values from someone who only *reads* the database, but nothing tied a value to its place.

Attack scenarios this allowed:

1. **Copy between businesses.** Anyone who can write one database row (an SQL injection anywhere, a leaked database
   URL, a mistaken manual query or restore) copies business B's encrypted WooCommerce key, bot token, email key or
   Meta token into business A's row. A's owner, A's Cloudy and A's MCP clients then act with B's credential: read B's
   store and customers, send email as B's domain, post as B's bot, spend from B's ad account.
2. **Move a row.** A bug that changes `business_id` hands the credential to another business.
3. **Wrong row in a query.** A query bug that loads business B's row while serving A decrypts B's secret for A.
4. **Swap places.** A value from one table or column decrypted as another (a login used as a password, an ad token as
   a webhook secret), confusing what a credential is allowed to do.
5. **Reinstate a revoked credential.** An old ciphertext from a backup, a log or an export put back after the owner
   replaced or disconnected it.
6. **Silent key confusion.** No key identifier: after a key change, values failed with crypto errors and could not be
   told apart from tampering.

Out of scope, and documented as such: someone holding `SKYFLY_ENCRYPTION_KEY` itself together with the database can
decrypt everything (see "Key management"); and a database writer can still *delete* or *corrupt* a credential (that
breaks the integration; it never lends it to another business).

## 3. New design (format v2)

```
v2.<kid>.<iv>.<tag>.<ciphertext>          (base64url parts; kid = 8 hex characters)
```

- **Cipher:** AES-256-GCM, random 96-bit IV per value, full 128-bit tag (shorter tags are refused).
- **Per-business key:** `HKDF-SHA256(master key, info = "skyfly/credentials/v2/business/<id>")`, 32 bytes. Each business
  has its own data key; none is stored anywhere. Platform secrets use `".../platform"`.
- **Authenticated data (AAD):**
  `skyfly-credential|v2|<kid>|<table>.<column>|business=<id>|provider=<p>|type=<t>|record=<r>`
  - business: the row's immutable `business_id`, checked against the server-side business of the request or job;
  - table and column: where it is stored;
  - provider: fixed per place (`telegram`, `wordpress`, `stripe`, `meta`, `sheets`, `google`), or the row's own
    `provider`/`platform` column where that only changes together with the secret (email provider, pixel platform;
    changing the email provider requires entering a new key);
  - type: `api_key`, `bot_token`, `login`, `app_password`, `webhook_signing_secret`, `access_token`, `oauth_token`,
    `conversions_api_token`, `api_url`, `service_account_json`;
  - record: `cred:<cred_id>`, the credential record identifier (retired tables: the row `id`);
  - version and key ID.
- **Credential records (migration 093):** every live credential table has `cred_id UUID NOT NULL UNIQUE`. The
  application gives each new secret a new random `cred_id`. When a row's `cred_id` changes or the row is deleted, a
  database trigger records the old ID in `credential_revocations`, and the same trigger **refuses** any insert or
  update that uses a revoked ID. A revoked credential's ciphertext therefore never opens again: in a new record the AAD
  differs, and its old record can't be brought back.
- **Errors:** every failure is a `CredentialError` with one fixed message ("This saved credential can't be used. Enter
  it again to reconnect.") and a short code (`rejected`, `unknown_key`, `unknown_format`, `no_key`, `legacy_refused`,
  `bad_context`). No plaintext, key or OpenSSL detail is ever included.
- **Code:** `src/lib/credentials.js` (the only place that encrypts or decrypts credentials; `src/lib/secrets.js` keeps
  only the v1 primitives it uses), `src/services/credentialMigration.js`, `migrations/093_credential_binding.sql`.

What each scenario now meets:

| Scenario | Result |
|---|---|
| 1. copy between businesses | different business and record in the AAD and a different derived key: refused |
| 2. move a row | business in the AAD and key differs: refused |
| 3. wrong row in a query | every read passes the server-side business ID explicitly: refused |
| 4. swap places | table, column, type, provider in the AAD: refused |
| 5. reinstate a revoked value | new record ID in the AAD; the old record ID is refused by the database |
| 6. key confusion | the kid names the key; an unknown kid fails as `unknown_key`, distinct from tampering |

### Envelope encryption and per-business DEKs: evaluated

| Option | For | Against | Decision |
|---|---|---|---|
| Stored per-business DEKs, wrapped by the master key (envelope) | crypto-shredding one business by deleting its DEK; master rotation re-wraps DEKs only | a new table of wrapped keys that must be backed up and kept in step with every restore; a lost or mismatched DEK row loses that business's credentials; more moving parts in a small system | not now |
| **Derived per-business keys (HKDF) + AAD** | a distinct key per business with nothing stored; restores need only the master key; simple to audit | master rotation re-encrypts every value (a few hundred values: seconds); no per-business shredding (deleting the rows does the same job here) | **chosen** |
| External KMS (AWS KMS, Google Cloud KMS) wrapping the master key | the master key never in application memory | a paid service and a new dependency; per-call latency and cost | not without the owner's approval (no paid services) |

The format carries a version and a key ID, so moving to envelope encryption or a KMS later is another version (v3)
with the same migration machinery.

## 4. Key management

- The master key is `SKYFLY_ENCRYPTION_KEY` (32 random bytes, base64) in Render's environment. It is never in the
  code, the repository, the database, backups or logs. Backups contain only ciphertext.
- **Keep an offline copy** of the key (a password manager entry that only the owner controls). Without it, every
  stored credential is lost after a database restore to a new service; the businesses would have to enter them again.
- Key IDs: Platform admin → Credentials shows the current key's ID and the IDs of the stored values, never the key.
- **Rotation** (e.g. yearly, or at once if the key may have leaked):
  1. Generate a new key: `node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"` on a trusted
     machine.
  2. In Render: set `SKYFLY_ENCRYPTION_KEYS_PREVIOUS` to the current key, then `SKYFLY_ENCRYPTION_KEY` to the new one.
     Deploy. Everything keeps working: old values are read with the previous key.
  3. Platform admin → Credentials → migrate (password). Every value is re-encrypted under the new key; verify shows 0
     failed and "Bound, older key" 0.
  4. Remove `SKYFLY_ENCRYPTION_KEYS_PREVIOUS` from Render and deploy. Update the offline copy.
- **Key-version recovery:** if a value shows an unknown key ID (e.g. a restore of an older backup after a rotation),
  put that older key in `SKYFLY_ENCRYPTION_KEYS_PREVIOUS` (from the offline copy) and run migrate; then remove it.

## 5. Migration (v1 → v2), runner and safety rules

Platform admin → **Credentials** (or `scripts/credential-migration.mjs` against a restored copy). Modes:

- `dry-run`, `verify`: read-only. Dry run counts what migrate would do, and lists, per credential place (category):
  the number of values, their formats, their ownership (owned by an existing business, by no existing business, or
  platform), what migrate would do with them, and how many are shared between businesses; then every record it would
  quarantine (credential, row, business on the row, format, reason). Identifiers and reason codes only, never a value.
  Verify decrypts every v2 value in its own context.
- `migrate` is **refused, changing nothing, while new credentials are still written as v1**
  (`SKYFLY_CREDENTIAL_WRITE=v1`, rollout step 1): that step exists so the release before W6 can still read everything.
  Migrating needs the separate, deliberate step 3.
- `migrate` (password again, logged): for each value that is not v2 under the current key, in its own transaction:
  lock the row (`FOR UPDATE SKIP LOCKED`), decrypt (v1, plain, or an older key), seal v2 for the row's own business and
  record, decrypt the new value and compare, write it with a compare-and-swap (only if the stored value is still the
  one that was read), read it back from the database and decrypt again, then commit. Any failure rolls that one
  credential back and records `failed`; a later run completes it.
- `rollback` (password, logged): puts back each migrated credential's previous ciphertext, exactly, if its secret has
  not changed since; values saved new in v2 (or that were plain) are sealed in v1 (never written back in plain), so
  the release before W6 can read them.
- `finalize` (password, logged): removes the kept previous ciphertexts. Refused while any value is not current, anything
  is quarantined or failed, or v1 reading is still on.

Rules:

- **Ownership:** the owner is the business recorded on the credential's row. **Quarantined, never assigned:** the same
  ciphertext or the same secret under more than one business (`shared_ciphertext`, `shared_secret`), a row whose
  business is gone (`no_business`), a value that can't be decrypted (`undecryptable`, `unknown_key`,
  `unknown_format`), a v2 value that fails its own context. A value under a business that no longer exists still
  counts in the duplicate checks, so a live business holding the same value is quarantined too. Quarantined rows are left exactly as they are. A Super
  Admin may *release* a shared one after checking with the businesses; it is then sealed for the business on its row
  only. An undecryptable one must be entered again by its business.
- **No plaintext anywhere:** plaintext exists only in memory, one credential at a time. Migration records hold status,
  reason codes, the key ID and the previous **ciphertext** (`credential_migration.old_value`, until finalize). The
  duplicate check uses an HMAC under a random key that exists only during the run; nothing derived from a secret is
  stored. No temporary files.
- **Idempotent and resumable:** current values are skipped; runs can be repeated or run at the same time.

## 6. Rollout, rollback and the end of v1

The schema change (093) only adds columns, a table and triggers; the current release (before W6) keeps working on it
(the new columns fill themselves). The only incompatibility is that the release before W6 can't read v2 values. The
rollout keeps a working way back at every step:

| Step | What happens | Way back |
|---|---|---|
| 0. Before deploying | Owner sets `SKYFLY_CREDENTIAL_WRITE=v1` in Render (new saves stay v1) and confirms an offline copy of `SKYFLY_ENCRYPTION_KEY`; a fresh backup is taken | nothing changed |
| 1. Deploy W6 | 093 applied; reads v1 and v2; writes v1; migrate is refused | redeploy the previous release: every value is still v1 |
| 2. Read-only checks | Platform admin → Credentials: dry run and verify, counts reported to the owner | same as 1 |
| 3. Switch writes to v2, migrate | Owner removes `SKYFLY_CREDENTIAL_WRITE`; Super Admin runs migrate; verify; integrations checked | set `SKYFLY_CREDENTIAL_WRITE=v1`, run rollback (exact restore; then 0 v2 values), then the previous release can be redeployed |
| 4. Observe (at least 14 days) | everything v2; quarantined items resolved with their businesses | as step 3 |
| 5. Close v1 | Owner sets `SKYFLY_LEGACY_CREDENTIALS=off`; Super Admin runs finalize | rollback is no longer possible to the release before W6 (by design) |
| 6. Remove v1 code | a follow-up PR deletes v1 reading and writing | n/a |

**Deadline and removal condition for v1:** v1 values are refused by the code after **31 March 2027**, whatever the
settings say. The v1 code is removed in the first release after (a) Platform admin → Credentials shows 0 v1 and 0
plain values and nothing quarantined, (b) finalize has run, and (c) `SKYFLY_LEGACY_CREDENTIALS=off` has run in
production for 14 days without an integration failure; and in any case before the deadline.

**Backups and restores:** backups hold the ciphertexts, the record IDs, the revocations and the migration records
(the backup file itself is encrypted). A restore needs the master key with the stored values' key ID (see "Key-version
recovery"). A restore of a backup from before W6 works with the W6 release (v1 values are read until step 5 and can be
migrated again). The release before W6 can't restore a backup that contains v2 values; run rollback first.

## 7. Where credentials could leak, and why they don't

| Channel | Control |
|---|---|
| Server logs | the credential code never logs; workers log IDs and statuses only; provider error texts are scrubbed of the token (pixels) or never include it (Telegram, WordPress, sheets) |
| Error pages and API errors | `CredentialError` has one fixed message; integration errors are written for the owner without the credential |
| AI conversations (Cloudy, MCP) | tools return data from the integration, never the credential; the business is the session's or API key's |
| GitHub Actions logs | no workflow handles a business credential; the rehearsal replaces them with stand-ins before running and prints counts only |
| Analytics, support dashboards | none receive credentials (no third-party analytics on the dashboard) |
| Super Admin screens | Platform admin → Credentials shows counts, formats, key IDs and reason codes only; business pages show the hint (last 4 characters) the owner already sees |
| Database dumps and backups | ciphertext only, bound to its business and record; the backup file is encrypted again |

## 8. Tests (W6 list)

| # | Requirement | Where |
|---|---|---|
| 1–2 | A and B decrypt their own | `test/credentials.test.js` |
| 3–4 | neither decrypts the other's | `test/credentials.test.js` |
| 5 | changed business ID fails | `test/credentials.test.js` |
| 6 | ciphertext copied between businesses fails | `test/credentials.test.js`, `test/credential-binding.test.js` (14–17) |
| 7–9 | changed provider, type, record ID fail (each on its own) | `test/credentials.test.js` |
| 10–11 | ciphertext and tag tampering fail (every byte) | `test/credentials.test.js` |
| 12 | invalid version fails | `test/credentials.test.js` |
| 13 | missing keys fail safely | `test/credentials.test.js` |
| 14 | workers (email, notifications, Telegram, sheets, pixels) | `test/credential-binding.test.js` |
| 15–16 | MCP and Cloudy | `test/credential-binding.test.js` |
| 17 | webhooks (Stripe Payment Links) | `test/credential-binding.test.js` |
| 18 | Super Admin (counts only, password, platform secret bound) | `test/credential-binding.test.js` |
| 19 | key rotation | both files |
| 20 | revoked credentials not reusable | `test/credential-binding.test.js` |
| 21 | concurrent migration runs | `test/credential-binding.test.js` |
| 22 | recovery of a failed migration, rollback, finalize | `test/credential-binding.test.js` |
| rollout step 1 | read-only dry run covers Meta OAuth grants and the pre-012 backup copies (owned, orphaned, and a copy of the orphan), by category and owner, with the quarantine list and no value; verify and dry run change nothing; migrate refused while writing v1 | `test/credential-binding.test.js` |

**The tests fail when the binding is removed:** `node scripts/credential-mutation-check.mjs --db` removes, in a
temporary copy, each part of the binding in turn (business, record, provider, type, place, all authenticated data, the
full-tag check, the v1 switch, the version check, and the whole binding) and runs the tests against it. Every mutation
is caught.

## 9. Rehearsal

`scripts/credential-rehearsal.mjs`, run by `restore-test.yml` with `credential_rehearsal=yes` on a throwaway
PostgreSQL in the GitHub runner, restored from the latest encrypted production backup. It never connects to the
production database, and it does not use the production encryption key: it first replaces every stored credential with
a stand-in under a throwaway key (identical stored values get identical stand-ins, so copies between businesses are
still seen), then runs dry run, migrate with a simulated crash, three resuming runs at once, verify, rollback (compared
exactly), migrate again and finalize, and reconciles every table's row count. Output: counts only.

Result (run 48998586379, latest production backup): 89 tables, 4,308 rows; 3 stored credentials, all v1 (2 sheet
URLs, the platform Google key); none shared between businesses; dry run 3 to upgrade; a crash left 1 failed and 2
migrated; three resuming runs at once finished it (1 skipped a row another run held); verify 3/3; rollback restored
3/3 exactly; migrate again 3; finalize 3; every table's row count unchanged. Not in backups (counted by the production
dry run): `meta_oauth_grants` (30-minute grants) and `backup_before_012.pixel_settings`.

What only production can show: whether two *different* ciphertexts hold the *same* secret under different businesses,
and whether every stored v1 value decrypts with the production key. Both are answered by the read-only dry run and
verify in step 2 of the rollout.

## 10. Production verification (after each step)

1. Platform admin → Credentials: totals as expected; after migrate, "Unbound (v1)" 0, "Bound, older key" 0,
   quarantined only as listed; verify: 0 failed.
2. Each connected integration of each business with one works: email test send, Telegram re-check, WordPress
   re-check, a Stripe Payment Links test event, a Media Buyer overview, a pixel test event, a sheet check.
3. The audit log holds `credentials.migration_run` entries with counts only.
4. Deploy check (`verify-deploy.yml`): healthz 200, no 5xx, migrations 0 pending.

## 11. Deployment preparation (rollout steps 0–2)

Only steps 0–2 are prepared here. Steps 3–6 (switching writes to v2, migrate, closing v1) each need the owner's
separate approval.

**Migration 093 is additive and compatible with the release before W6.** It adds a `cred_id` column (filled by its
own default) to the 8 live credential tables, the tables `credential_revocations` and `credential_migration`, and a
trigger that only refuses re-using a *revoked* `cred_id` and records deletions. It changes, moves or deletes no
existing column or value; no credential column is touched. Proof: the release before W6 (`70b1275`) was tested on a
schema that includes 093 (see "Compatibility test" below).

**Nothing is migrated by the deployment.** `npm run migrate` applies 093 only. Nothing calls the credential migration on
start-up or on a schedule; it runs only when a Super Admin runs it (password needed), and while
`SKYFLY_CREDENTIAL_WRITE=v1` is set, migrate is refused and changes nothing (tested).

**Render configuration of the `skyfly` service before the merge (owner, in the Render dashboard):**

| Setting | Required value | Why |
|---|---|---|
| `SKYFLY_ENCRYPTION_KEY` | unchanged (already set) | the same key reads every stored v1 value and derives the v2 keys |
| `SKYFLY_CREDENTIAL_WRITE` | **`v1`** (new setting) | new saves stay in the old format, so the previous release can always be redeployed; migrate is refused |
| `SKYFLY_LEGACY_CREDENTIALS` | **not set** (default: on) | v1 values must keep being read |
| `SKYFLY_ENCRYPTION_KEYS_PREVIOUS` | **not set** | no key rotation in this rollout |
| Pre-deploy command | `npm run migrate` (unchanged) | applies 093 |

The deploy check (`verify-deploy.yml`) reports whether each of these names is set (never a value). Platform admin →
Credentials shows "New credentials are written as: v1" once W6 is live.

**Offline copy of `SKYFLY_ENCRYPTION_KEY` (owner):** before the merge, the owner copies the value from Render into a
password manager or other secure offline store under their own control, labelled with the date. Never into chat, email,
GitHub, documentation or screenshots. Without this key no stored credential and no v2 value can be decrypted (businesses
would have to enter them all again), and a restore from backup can't read them. After deployment, the owner notes next
to the copy the "Current key ID" shown on Platform admin → Credentials: a later restore can check that the copy is the
right key without revealing it.

**The first production operation is read-only:** Platform admin → Credentials → Dry run, then Verify (no password,
nothing written; each run is in the audit log with counts only). The dry run reports, for every credential place
including `meta_oauth_grants` (Meta OAuth grants) and `backup_before_012.pixel_settings` (the pre-012 backup copies):
the number of values, their formats, their ownership (existing business, no existing business, platform), what migrate
would do, how many are shared between businesses, and each record that would be quarantined (credential, row,
business, format, reason). No value, ciphertext or key is shown.

**Compatibility test (13 Dec):** the full test suite of the release before W6 (`70b1275`), run on a schema with 093
applied: 1031 of 1033 passed. The 2 that failed are the schema-inventory checks ("every data table is in the backup",
"every table is classified"), and both only report the two new tables `credential_migration` and
`credential_revocations` as unknown to the old release. No behaviour of the old release changed. Consequence if the
previous release is ever redeployed: its backups leave out those two tables (in steps 0–2 they hold no credential
data; the stored credentials themselves stay in their own tables and are backed up as before).

**Rehearsal of the new dry run (13 Dec, local synthetic copy):** 73 values including a Meta OAuth grant and three
pre-012 backup copies (one owned, one whose business no longer exists, one under another business holding the
orphan's same ciphertext): dry run 69 to upgrade and 4 to quarantine (3 shared copies, 1 without a business); the
categories, ownership and plan added up; migrate refused while writing v1; then the full rehearsal (crash, resume,
verify, exact rollback, migrate again) passed with every table's row count unchanged.

**Rehearsal on the latest production backup with the new dry run (13 Dec, restore-test run 49077145534, backup run
49000490024 of 12 Dec 16:55 UTC):** 89 tables, 4,315 rows; 3 stored credentials, all v1. Dry run: `sheet_api_url` 2
(owned by an existing business, would upgrade), `google_service_account` 1 (platform, would upgrade); every other place
present and empty, including `backup_before_012.pixel_settings`; `meta_oauth_grants` empty in the backup (30-minute
grants); 0 shared, 0 without a business, 0 would be quarantined. Migrate while writing v1: refused. Crash, concurrent
resume, verify 3/3, exact rollback 3/3, migrate again, finalize: passed; row counts unchanged. Production can differ
from this backup by what was saved since; the production dry run is the authoritative count.
