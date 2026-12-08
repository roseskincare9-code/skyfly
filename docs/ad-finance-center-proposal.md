# Skyfly Ad Finance Center: feasibility and architecture (for approval)

Status: **approved 8 December 2026** (decisions below). **Phase F1 built** (see "F1 as built"); F2–F4 not started.

Scheduling as you set it:
- after the Meta integration workstream;
- before the final mobile app and store release.

It cannot do anything real until a Meta developer app exists (see `docs/meta-integration-report.md`).

## 0. The answer first

**Meta's Marketing API has no supported way to add money to an ad account.**
- Funding a **prepaid** account ("Add funds") is done only by an ad account admin on Meta's own billing page.
- Payment there is by card, bank transfer, USSD or another local method, depending on the country.
- Skyfly cannot deposit money into Meta for you, one account at a time or all at once. No legitimate product can,
  except Meta itself and the resellers Meta contracts with.
- Browser automation of Meta's billing page is not an option: it breaks Meta's terms and your instructions.

What Meta's API **does** allow, and what makes the one-button idea work as far as it honestly can:

| Need | Supported by Meta's API? | How Skyfly would do it |
|---|---|---|
| Read each account's name, ID, currency, status, restriction reason | ✅ (`account_status`, `disable_reason`) | Verified on every connection and before every run |
| Read how the account is paid (prepaid, card, credit line) | ✅ (`is_prepay_account`, `funding_source_details`) | Decides what "fund" can mean for that account |
| Read spend so far | ✅ (`amount_spent`, Insights) | Finance dashboard, forecasts |
| Read a prepaid account's **available funds** | 🟡 Only as display text inside `funding_source_details`, not a documented number | Shown as "Meta reports: …" when present; never computed or guessed |
| **Set an account's spending limit** (hard stop when reached) | ✅ (`spend_cap` on the ad account, `ads_management`) | The real, Meta-enforced "allocation" per account |
| Change campaign / ad set budgets, pause | ✅ | Existing Media Buyer approval flow |
| **Add funds / top up a prepaid account** | ⛔ No documented endpoint | Skyfly prepares the exact amounts and opens each account's Meta payment page; you pay Meta; Skyfly records it as *reported*, and *confirmed* only when Meta's figures show it |
| Move money between accounts or businesses | ⛔ Prepaid balances are locked to each account | Not offered |
| Credit line shared across accounts (monthly invoicing) | 🟡 Exists for businesses Meta approves for invoicing; allocation edges exist on Meta's Extended Credit object | Later phase, only if a business is approved by Meta; no money moves at all, spending is invoiced |

## 1. Architecture: one independent funding center per business

- **Where it lives.** The center is inside each business's AI Media Center at
  `/businesses/:id/media-buyer/finance`. There is no all-businesses pool and no cross-business screen. If you own
  Larose and Skillforge, you open each business separately, exactly as today. (A read-only "all my businesses"
  summary can come later, only if you ask for it. It would read each business through the same membership check
  and would never combine money.)
- **Existing pieces it builds on:**
  - `ad_connections`: several Meta ad accounts per business, each verified against the token at connection
    (migration 057);
  - the encrypted tokens;
  - the Media Buyer approval flow (typed confirmation, authorised limits, paused-by-default);
  - the audit log;
  - Cloudy's permission levels.
- **New tables**, every one carrying `business_id`, with server-side checks on every query:

| Table | Purpose |
|---|---|
| `ad_funding_plans` | One row per ad account: saved amount (in **minor units**, integer, in the account's own currency), mode (`prepaid_pay_on_meta` / `spend_limit` / `excluded`), min/max, updated by/at. Stays until the owner changes it. |
| `ad_funding_templates` | Named saved sets of amounts (e.g. "Normal week", "Sale week"). |
| `ad_funding_runs` | One "Fund Larose ad accounts" click: who requested it, the total, the currency, an idempotency key, the approval (who and when, with the typed confirmation), and the status (`draft` → `approved` → `in_progress` → `completed` / `partially_completed` / `failed`). |
| `ad_funding_run_items` | One row per account in the run: the verified name and ID **as read from Meta at run time**, eligibility result, amount, action, status (`pending` / `awaiting_owner_payment` / `reported_paid` / `confirmed` / `failed` / `skipped`), Meta's response or error, before and after figures. |
| `ad_account_controls` | Isolation flag (agents and automations may not touch the account), reason, set by/at. |

- **Isolation is enforced in three places:**
  1. Routes go through `workspaceAccess()` and a new `finance` permission (owner by default; managers only if the
     owner grants it).
  2. Every query includes `business_id`.
  3. A database rule: a run item's ad account must belong to the run's business, checked by a composite foreign key
     on (`business_id`, `ad_account_id`). This makes cross-business mixing impossible even with a coding error.
  - The existing tenant-schema test would be extended to cover the new tables automatically.

## 2. Interface (inside each business)

**Ad accounts tab.** One row per connected account, showing:
- name and `act_` ID (verified);
- connection status;
- Meta status: Active, Restricted (with Meta's reason), Payment problem (unsettled or grace period), Closed;
- payment type: Prepaid, Card, or Credit line;
- spend today and this month;
- spending limit;
- available funds (only where Meta reports it, labelled as such);
- saved amount;
- last funding date, with its confirmation state;
- actions: Disconnect, Reconnect, Isolate / Release, Pause ads (lists the campaigns and asks for confirmation).

**Saved amounts.** An editable list (Larose One ₦20,000, Larose Two ₦30,000, …) with a live total. It offers:
- equal, custom or percentage split of a total;
- minimum and maximum per account;
- templates.

Amounts are stored per account in that account's currency. Accounts in different currencies are totalled
separately and never converted silently.

**"Fund Larose ad accounts" (one button).** The steps:
1. Skyfly re-reads every account from Meta: name, ID, status and payment type. If the name or ID differs from what
   was saved, that account is blocked, with the message "This account changed on Meta. Check it."
2. Accounts that are restricted, disconnected, isolated or in a payment problem are excluded, with the reason.
3. A review screen shows each account, its amount, its action and its total, and states plainly what will happen:
   - **Prepaid accounts:** "You will pay Meta ₦X on Meta's payment page. Skyfly cannot deposit money."
   - **Card and credit-line accounts:** "Skyfly will raise this account's spending limit by ₦X. Meta charges your
     payment method as you spend."
4. You confirm by typing the business name, plus the total for runs above a threshold you set.
5. Execution:
   - **Spending limits** are changed through the API one account at a time. Each is read back from Meta and marked
     *confirmed* only if Meta's figure matches.
   - **Prepaid accounts** show a checklist. Each line has a button that opens that account's Meta payment page with
     the amount shown. After paying, you can enter Meta's receipt reference. The line shows **Reported paid** until
     Meta's available-funds figure rises by that amount, and only then **Confirmed**. If Meta never exposes a
     figure, it stays "Reported paid (not confirmed by Meta)".
6. The result screen lists every account separately: confirmed, reported, failed (with Meta's message), skipped.
   One failure never hides the others, and a partial run is labelled **Partially completed**, never "success".

**Finance overview** (this business only):
- saved allocation;
- daily budget commitments (the sum of live campaign and ad set budgets);
- actual spend (Insights);
- run history;
- pending and failed actions;
- payment warnings;
- forecast.

## 3. Account safety actions (three, distinct)

| Action | What it does | What it does **not** do |
|---|---|---|
| **Disconnect** | Deletes Skyfly's stored token or connection for that account (existing code) | Does **not** stop ads on Meta. The confirmation says so and offers "Pause ads first". |
| **Pause advertising** | Sets the chosen campaigns, ad sets or ads to PAUSED through the API (`ads_management`), then reads them back | Does not change billing |
| **Isolate** | Skyfly-side lock: Cloudy, the Media Buyer, automations and funding runs refuse any write to the account (checked in the one write path all Meta changes already go through) | Does not change anything on Meta |

Accounts Meta reports as disabled, unsettled, pending risk review or closed are **isolated automatically** and
flagged, and Skyfly never tries to work around a Meta restriction.

## 4. Payment processing design

- **No card or bank details** are stored or handled by Skyfly. Payment to Meta happens on Meta's own page.
- **Skyfly never holds or forwards customers' advertising money.**
  - Collecting money and paying Meta on customers' behalf would make Skyfly a payment intermediary.
  - That would likely need a payments licence (CBN, in Nigeria) and a Meta reseller agreement.
  - **Not recommended**, and not proposed without your decision and legal advice.
- **Idempotency:**
  - a run has a unique key;
  - a second click returns the same run;
  - each item has its own key;
  - a spending-limit change is applied as "set to the target value" (not "add X"), so a retry after a network cut
    cannot double it;
  - before any retry, Skyfly reads the current value from Meta.
- **Reconciliation:**
  - a worker job re-reads Meta for every item that is not final;
  - items stuck in progress are re-checked, never assumed;
  - every Meta response is stored against its item.

## 5. Security, approval and audit

- **Permission:** a new `finance` permission. Owner only by default; managers only by owner grant; staff never;
  Super Admin has no write access to a business's funding.
- **Audit:** the audit log records who requested the run, which accounts, the amounts entered, the approval (who,
  when, the typed confirmation), every Meta request and response, every failure, and every external confirmation.
- **Cloudy and the Media Buyer may:**
  - monitor spend;
  - flag accounts close to their limit or with payment problems;
  - detect inactive or restricted accounts;
  - forecast spend;
  - write business reports;
  - **prepare** a run.
- **They may never approve or execute** a funding run, a spending-limit change, a payment-method change, or a
  significant budget change. These always wait for the owner's typed approval, using the same rule as the existing
  launch approval.

## 6. Failure recovery

| Failure | Handling |
|---|---|
| Network cut during a spending-limit change | Item stays `in_progress`; reconciler reads Meta; marks confirmed or failed; never re-applies blindly |
| Meta refuses (permission, restricted account, limit below spend) | Item `failed` with Meta's message; others continue |
| Duplicate click / two tabs | Same run returned (idempotency key, database unique constraint) |
| Account renamed or moved on Meta between saving and funding | Blocked before execution ("verify again") |
| Owner pays on Meta but Meta shows no figure | "Reported paid (not confirmed by Meta)"; never "successful" |
| Token expired | Account shown "Reconnect needed"; excluded from the run |

## 7. Required permissions and approvals

- **Meta app permissions:** `ads_read` (status, spend, payment type) and `ads_management` (spending limits,
  pausing). Both are already requested in the Meta plan.
  - Using them on customers' own accounts needs **App Review** and **Advanced Access**, which needs business
    verification of the app-owning portfolio.
  - In Development mode, it works at once for **your own** ad accounts.
- **On each ad account:** the connecting person needs the **Manage** (admin) task to change spending limits. Adding
  funds on Meta's page needs an ad account **admin**.
- **Credit-line allocation** (later, optional): only for a business Meta has approved for monthly invoicing. The
  business admin manages it in Meta Business Settings.

## 8. Costs and dependencies

| Item | Cost |
|---|---|
| Meta Marketing API | Free |
| Payment provider | **None needed** for the proposed design (money goes straight from you to Meta) |
| Skyfly hosting | Fits the current Render plan, plus the Starter web plan already recommended. The reconciler runs in the existing worker. |
| Development effort (my estimate) | Phase F1 ~2–3 days; F2 ~3–4 days; F3 ~2 days; F4 ~2 days; plus review and live verification |
| Third-party funding partner (optional, not recommended now) | Fees, contracts, licence questions: only with your approval |

**Dependencies (all owner actions):**
- a Meta app;
- connection of your own ad accounts;
- App Review and Advanced Access for customers' accounts.

## 9. Phases

| Phase | Delivers | Needs Meta? | Verifiable how |
|---|---|---|---|
| **F1 now** | Funding center pages, saved amounts per account, templates, split calculator (equal, custom, %, min/max, daily, weekly, monthly), currency handling, `finance` permission, audit, isolation flag, tenant-isolation tests | No (works on already-connected accounts' saved data) | Automated tests; live on production with a "(test)" business |
| **F2** | Live account status, payment type, spend, restriction flags and auto-isolation; Disconnect, Isolate and Pause with confirmations | Yes: your own account in Development mode | Read-only live check on your own account, then one approved pause of a test campaign |
| **F3** | "Fund … ad accounts" run: spending-limit execution with read-back, the prepaid pay-on-Meta checklist, reconciliation, partial-result reporting | Yes | One approved spending-limit change on your own account (a small value you choose). The prepaid flow is marked **unverified** until you make a real payment on Meta and Meta's figure shows it. |
| **F4** | Cloudy finance intelligence: monitoring, warnings, forecasts, business reports, prepared runs awaiting approval | Yes (for real data) | Grounded on fetched figures only, like the existing analysis |
| Later, optional | Credit-line allocation for businesses Meta approves for invoicing | Meta approval of invoicing | Only with a business that has a credit line |

**Deliverable immediately after your approval:** F1, without waiting for Meta.

**Depends on Meta:** F2–F4 on real accounts. Programmatic deposit of money into prepaid accounts depends on Meta,
and **Meta does not offer it**.

## 10. Testing plan

- **Covered by automated tests:**
  - multiple businesses, each with several accounts (isolation across businesses, agencies and owners);
  - allocation maths in minor units, rounding, min/max, insufficient total;
  - mixed currencies;
  - duplicate clicks, partial execution, simulated network cuts and Meta refusals;
  - audit history.
- **Stand-in Meta** is used for automated tests only, and is **never presented as evidence** that real funding
  works.
- **Real checks**, each recorded in PROJECT-STATUS as verified live or unverified:
  - on your own ad accounts in Development mode: read status, read spend, one approved spending-limit change, one
    approved pause;
  - Meta's sandbox ad accounts: for creating test campaigns only, since sandbox accounts do not spend or bill.

## What I need from you

1. Approve the design: **"Fund" means spending limits through the API, plus Meta's own payment page for prepaid
   accounts.** True one-click deposits are not possible through Meta.
2. Approve phase F1 to start now.
3. Decide whether the `finance` permission can ever be granted to managers.

## Sources

- **Meta, official:**
  - Marketing API Ad Account reference: [developers.facebook.com](https://developers.facebook.com/documentation/ads-commerce/marketing-api/reference/ad-account). Fields `account_status` (1 active, 2 disabled, 3 unsettled, 7 pending risk review, 8 pending settlement, 9 in grace period, 100/101 closing or closed), `is_prepay_account`, `spend_cap`, `funding_source_details`.
  - Extended Credit reference: [developers.facebook.com](https://developers.facebook.com/docs/marketing-api/reference/extended-credit/). Credit allocation configurations, `allocated_amount`, `credit_available`.
  - Help Center, "How to add money to your Meta ad account": [messenger.com help](https://www.messenger.com/help/messenger-app/350519228479855). Funds are added in Payment settings by an ad account admin.
- **Secondary (used for context only):**
  - [adsinfra.io](https://adsinfra.io/guides/meta-ad-account-funds-and-spend-controls): balances locked per account.
  - [grey.co](https://grey.co/blog/pay-for-facebook-ads-in-nigeria) and [legit.ng](https://www.legit.ng/ask-legit/guides/1657871-how-pay-facebook-ads-nigeria-a-comprehensive-guide-payment): Nigerian payment methods (bank transfer, naira cards, USSD).
  - [reap.global](https://reap.global/blog/meta-monthly-invoicing): monthly invoicing.
- **Caveat:** Meta's developer site cannot be opened from this build environment, so these come from search
  results quoting Meta's pages. Re-check the exact field behaviour (especially `spend_cap` updates and
  `funding_source_details`) on the live reference and in Development mode before F3.

## Decisions (8 December 2026)

1. Funding definition accepted: setting a supported Meta spending limit is not a payment; prepaid accounts are paid on
   Meta's own page; Skyfly never claims to have deposited money; statuses reflect verified outcomes only.
2. Phase F1 approved: independent of Meta, no real financial transactions.
3. Owner only for allocations, financial operations and finance access. Managers: read-only, only if the owner allows.

## F1 as built

- `/businesses/:id/media-buyer/finance` (link "Ad Finance Center" on the AI Media Buyer page, for the owner and
  managers with read access). Each business sees only its own accounts and records.
- Tables (migration 086): `ad_finance_allocations` (one per business and ad account: verified name, currency,
  amount in minor units, period once/daily/weekly/monthly, optional minimum and maximum, enforced by the database),
  `ad_finance_templates`, `ad_finance_viewers` (manager read access, removed with the membership).
- Saved amounts: all-or-nothing saves; a page opened before someone else's change cannot overwrite it; totals per
  currency and period (never added across them); usable totals exclude accounts that are restricted, in a payment
  problem, disconnected, need reconnecting, or were renamed / changed currency on Meta since the amount was saved.
- Split calculator: equal or percentage (must total exactly 100%), whole currency units where possible, exact to
  the kobo, saved minimums and maximums respected, too small or too large totals refused, mixed currencies
  refused. Shown first; saved only on "Save these amounts".
- Templates: save current amounts by name, review the changes (skipped accounts with reasons), then apply.
- Access: the owner (a member, never a Super Admin visit) changes everything; managers read only when allowed; staff
  never; another business gets "not found". Every change and every refused attempt is in the audit log and in the
  page's History.
- No outbound request is made by these pages (checked by the tests).
- Not in F1 (next phases): live status from Meta, disconnect / isolate / pause, funding runs, Cloudy's finance work.
