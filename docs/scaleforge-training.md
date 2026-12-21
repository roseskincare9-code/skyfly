# ScaleForge Business Hub — training sales (Skill Forge)

**Now (temporary): the three courses are paid on Selar** (see "Selar checkout" below): Skyfly captures the customer's
details as a lead and sends them to the course's Selar checkout. The Paystack checkout described next stays in the code,
closed, until the restricted Paystack key and live approval are done; a course with a Selar link is never sold on it.

Course sales for ScaleForge Business Hub run through Skyfly's own checkout, paid with the Hub's own Paystack
account, and appear only in the Hub's workspace (Training and Orders). Larose Skincare and other businesses never
see them, and the Hub never sees theirs. Isolation is enforced on the server and by database triggers.

## What is installed

At server start, after ensureScaleForgeHub, the three packaged training pages in `landing-pages/install/` are
installed into the Hub (`ai-content-creation-monetisation`, `meta-ads-mastery`, `whatsapp-business-sales-mastery`). That happens only if the page does not already exist. The install never overwrites an existing page,
and it stops if an existing product has a different price.

| Product code | Training | Price |
|---|---|---|
| `meta-ads-mastery` | Facebook & Instagram Ads Mastery | ₦15,000 (on the Meta Ads Mastery Academy page; paid on the owner's link `https://paystack.shop/pay/nuohd66fo4`) |
| `ai-content-creation-monetisation` | AI Content Creation & Monetisation Academy | ₦7,500 (its own page; its own Paystack link still to be set) |
| `whatsapp-business-sales-mastery` | WhatsApp Business & Sales Mastery | ₦7,500 (its own page; its own Paystack link still to be set) |

Public addresses (no separate pages domain): `https://getskyfly.com/p/<code>/` for each, with the trailing slash
(without it, one permanent redirect to it). With `PAGES_BASE_URL` set: `<PAGES_BASE_URL>/<code>/`.

The two ₦7,500 pages were written in the Meta Ads page's design for the owner's review (their copy is a draft).
Every training is paid on a Paystack checkout Skyfly opens for the order (no payment links).
That payment is just as verified, and it never uses another training's link.

- Meta Ads page: version 1 is the owner's original file, and version 2 connects its "Enrol now" buttons to Skyfly's checkout (`manifest.json` → `connect`). The two ₦7,500 pages already contain the checkout, so their versions are the same.
- The page is marked **digital**: the checkout asks for name, phone and email, with no delivery address and no delivery fee.

## Payment flow: pay first, thank-you only after verified payment

1. The customer taps **Enrol now** and enters name, phone and email, then taps **Continue to payment** (no review step).
2. Skyfly saves the order in the Hub as **Payment pending** (an internal record; the customer sees no confirmation),
   opens a Paystack transaction with the order's reference and the training's own price from the database, and sends
   the customer straight to Paystack.
   - Coming back for the same training with the same email and phone number within 24 hours reuses that unpaid
     order (a new Paystack attempt), so there are no duplicate orders. Both must match, because the reply carries
     the order's private link. Skyfly first asks Paystack about the earlier attempts (including ones closed as not
     completed in the last 2 days): if one was paid, the customer goes straight to the thank-you page and nothing
     is charged again.
3. The order becomes **Paid** only when Skyfly verifies the payment server-side, in one of three ways:
   - Paystack's signed webhook (`POST /webhooks/paystack/orders`, HMAC-SHA512);
   - Skyfly's own verify call when the customer returns (`/pay/paystack/return`);
   - the background reconcile job (every minute: attempts still open after 10 minutes; once an hour for a day:
     attempts closed as not completed, in case the customer paid on that Paystack page later).

   If processing a webhook fails, Skyfly forgets that delivery and answers with an error, so Paystack's retry is
   applied.

   The amount, the currency (NGN) and the account mode (test or live) must match. Each payment is applied once.
   Only Paystack sets the payment status of these orders (the owner cannot mark them Paid by hand).
4. What the customer sees after Paystack (`/o/<reference>`):
   - **Paid** → the thank-you page ("Your enrolment is confirmed").
   - Still processing (e.g. bank transfer) → **Confirming your payment…**, which re-checks with Paystack every 5 seconds for a minute.
   - Cancelled, closed, abandoned or declined → **Payment not completed**, with **Try again** (a new Paystack checkout for the same order) and a link back to the course.
   No thank-you page and no access before the verified payment.
5. Once Paid, the customer is enrolled, one access record per training. A refund revokes access.
6. Meta **Purchase** is sent once, from the server (Conversions API), after the order becomes Paid. The browser sends PageView, ViewContent, InitiateCheckout and AddToCart, never Purchase.
7. A second successful payment for an order that is already paid (two Paystack tabs) is listed under
   **Second payments to refund** on the Training screen; the order and enrolment count once.
8. While online payment is not open (no Paystack key), the course pages show "Online enrolment opens soon" and take
   no order; the server refuses unpaid orders on training pages too.

## One Paystack account shared with Larose Skincare (Option A)

ScaleForge Business Hub and Larose Skincare use the same Paystack business account. Skyfly is built so that the
Skill Forge payment system never processes or reads Larose's transactions:

- Every Skill Forge payment is a checkout Skyfly opens through Paystack's API (hosted checkout) for one order, with
  Skyfly's own reference and the product's price from the database. The old payment-link mode (the owner's Paystack
  payment pages, matched afterwards by email) is removed. Payment links stored on products are kept in the data but
  never used, and `/pay/paystack/link-return` only shows a notice.
- Skyfly asks Paystack only about references and payment IDs it recorded itself: it verifies its own references,
  and it asks for the refunds of its own payments by their transaction ID. It never lists the account's
  transactions or refunds.
- **The account's webhook is not changed (Option A).** Larose keeps whatever webhook URL is set in Paystack.
  Skyfly does not need it: payments are confirmed on the customer's return, by the "Confirming your payment" page,
  and by the background check (every minute for open checkouts, hourly for a day for closed ones). Refunds are found
  by the background check (below). If Paystack ever sends Skyfly a webhook for a payment Skyfly did not open, it is
  ignored and nothing about it is stored.
- Payment methods are not restricted: Paystack's checkout shows every method enabled on the account (cards, bank
  transfer, USSD, Apple Pay and others Paystack offers). International cards need international payments enabled in
  Paystack. The amount is always in NGN; the customer's card issuer converts it.
- Optional: `SCALEFORGE_PAYSTACK_SUBACCOUNT` (`ACCT_…`) settles Skill Forge's checkouts to its own Paystack
  subaccount (its own bank account). Not set: the main account.

## Product payment settings (Products screen, ScaleForge Business Hub)

Each product has a **Digital product payments** box:

- **Paystack checkout** on or off. Off: the product's page shows "Online enrolment opens soon" and the server takes
  no order for it.
- **Confirmation message**: shown on the customer's page after the verified payment and in the access email.
- **Private access instructions**: the course link or how to join. Shown on the customer's order page and emailed
  only after the verified payment, while the enrolment is active. Never on a public page or in the catalog. Links
  in it become clickable; everything else is shown as plain text.

New digital products are added the same way (Products → Add product, then put it on a digital page). Nothing is
tied to the three current courses.

## Access email

After the verified payment, the customer receives one email with each product's confirmation message, its
private access instructions and the link to their order page. It is sent once per order, whichever check confirmed
the payment, and never for an unpaid or refunded order. The owner can **Resend access email** from the order page
(for example after adding or changing the access instructions).

## Telegram access links

- Each course has its own **Telegram access link** (Products → Digital product payments), set by the Hub owner only.
  Only Telegram invitation links (`https://t.me/…` or `https://telegram.me/…`) are accepted, by the form and by
  the database. Each course has its own link; a student only ever sees the link for the course they paid for.
- After the verified payment the confirmation page shows **Payment successful**, the course, the amount paid, the
  order reference, the student's name and a **JOIN YOUR TRAINING** button; the access email carries the same button.
  Never on a public page or in the catalog, never before payment, and gone from the order page after a refund.
- To replace a link, change it on the Products screen: order pages show the new link at once; emails already sent
  keep the old one (resend from the order page if needed).
- **Security:** an ordinary Telegram invitation link works for anyone who has it, so a student could pass it on,
  and a refund cannot take back a link already opened. Skyfly does not control who joins Telegram. To control it,
  create the link in Telegram with **Request admin approval** (you approve each join request) or a member limit,
  and replace the link if it is shared.

## Selar checkout (temporary payment provider)

Each course's **Selar checkout link** is set under Products (ScaleForge Business Hub only; only `https://selar.com/…`
addresses are accepted, by the form and by the database). Shipped links (set once at start-up, only while the course
has no link and still has its packaged price; a link the owner changes or removes is never put back):

| Course | Price | Selar checkout |
|---|---|---|
| AI Content Creation & Monetisation Academy | ₦7,500 | https://selar.com/jn63dl6949 |
| WhatsApp Business & Sales Mastery | ₦7,500 | https://selar.com/9e98f15u29 |
| Facebook & Instagram Ads Mastery | ₦15,000 | https://selar.com/8wb4t1h7av |

Flow: the course page → **Enrol now** → full name, WhatsApp phone number, email (an optional, unticked box for
follow-up offers, and a privacy note) → Skyfly saves a **lead** (`page_leads`: course, price, date and time, page,
UTM source / medium / campaign / content / term, Facebook click ID, referrer, marketing consent) → the browser goes at
once to that course's Selar checkout. The Selar address comes from Skyfly's product record (`POST /api/public/leads`
replies with it), never from the browser. If Skyfly cannot be reached, the form offers the Selar link directly, so no
sale is lost. No card or payment details are ever collected by Skyfly.

- **A lead is not a paid customer.** Skyfly creates no order, enrols nobody, sends no access email and never counts a
  purchase for a lead. Selar takes the payment and gives the course access (the owner configures Selar's own
  after-payment redirect and delivery).
- **Training → Leads**: name, WhatsApp number (tap to chat), email, course, date captured, "Sent to Selar" time and
  status: *Lead: sent to Selar, payment not confirmed* / *Paid: confirmed on Selar* / *Checked on Selar: not paid*.
  After checking a payment in the Selar dashboard, the team taps **Mark as paid** (optional note, e.g. the Selar order
  reference); who and when are recorded and audited (`lead.status`), and **Undo** puts it back. Marking paid changes
  only the label: no order, enrolment or Purchase event. Leads never appear under Enrolments, paid orders or revenue.
  **Export leads (CSV)** (audited, `leads.exported`).
- The same customer submitting again for the same course within 30 minutes updates their lead (one lead).
- Skyfly's own checkout refuses an order for a course that has a Selar link (`PAID_ON_SELAR`), so a course is never
  sold twice in two places.
- Tracking (the pixels set under Pixels for these pages): PageView and ViewContent on the page, **Lead** once per lead
  (event ID `lead_<id>`, value and NGN), **InitiateCheckout** as the customer is sent to Selar. **No Purchase**: Skyfly
  cannot see Selar payments, and a click is not a payment.
- Isolation: leads are saved only for the page's own business and products (the page must be registered for the
  website sending them; database triggers refuse a lead pointing at another business's page or product). Larose and
  other businesses never see the Hub's leads.

Search engines: each course page has its own title, meta description, `index, follow`, Open Graph tags and course
details (schema.org `Course`, NGN price) — update `launch-2`. Skyfly adds a canonical address
(`<Skyfly address>/p/<slug>/`) to training pages that have none, serves `/robots.txt` (crawling allowed; order pages
excluded) and `/sitemap.xml` (the published training pages).

## Course pages: updates shipped with Skyfly

Packaged pages are installed once; later changes shipped with Skyfly (manifest `update`) are applied at start-up
only to the Hub's own page and only while its published version is still the packaged one (byte-for-byte, or every
replaced text found exactly once). A page the owner has changed is never overwritten. Each update is a new page
version (see the page's versions), published after the usual server checks, and applied once.
Update `launch-1`: each page's original colours and fonts (AI Content: vermilion; WhatsApp Business: deep green;
Facebook & Instagram Ads: ultramarine), "How the training is delivered", FAQ, and the price on the Enrol buttons.
Update `launch-2`: Selar wording (how to pay, when access comes, "Pay securely on Selar") and the search-engine
details above. `update` may be a list; each is applied once, in order.

## Students export

Training → Enrolments → **Export students (CSV)**: training, student, email, WhatsApp phone, access status, dates,
order reference, amount paid and whether the access email was sent (this business only; no access links).

## Refunds

- **From Skyfly:** order page → **Refund…** (business owner only). Skyfly asks Paystack to refund that payment in
  full. The order shows "Refund requested" until Paystack processes it, then **Refunded**, and access is removed.
  A second request for the same order is refused.
- **From the Paystack dashboard:** the background check asks Paystack about the refunds of each of the Hub's own
  payments (recent payments every 6 hours, older ones daily for 120 days, a payment with a refund in progress every
  10 minutes) and applies them the same way.
- Partial refunds are recorded; the order becomes Refunded once the full amount is refunded.

## Setting it up (owner)

1. **Do not change the account's secret key, legacy key or webhook** (Paystack → Settings → API Keys & Webhooks).
   The account is shared with Larose Skincare and its webhook stays as it is (Option A above). No payment links or
   redirect URLs are needed.
2. Create a Paystack **restricted live key** for Skyfly (recommended; `rk_live_…`), so Skyfly never holds the
   account's full secret key, which Larose Skincare uses. Give it only these permissions (Skyfly makes no other call):
   - Transactions: **initialize** (open a checkout) and **verify / fetch** one transaction (by Skyfly's reference).
   - Refunds: **create** (owner refunds from Skyfly) and **list / fetch** (refund status of Skyfly's payments).
     Without "create", refunds are made in the Paystack dashboard only; Skyfly still finds them.
   - Nothing else: no transaction listing, customers, transfers, subaccounts, settings or webhooks.
   Creating a restricted key does not change the account's secret key or webhook (confirm on the Paystack screen
   before saving). A full live secret key (`sk_live_…`) also works.
3. In GitHub, add a repository secret named `SCALEFORGE_PAYSTACK_SECRET_KEY` holding that key. Enter it only in
   GitHub's encrypted secrets form, never in chat, code or a document. `PAYSTACK_SECRET_KEY` and
   `PAYSTACK_LIVE_APPROVED` (Skyfly's own billing) are different settings and are not touched. Test keys are used
   only in development and test environments, never on the production service. Then run the **Set a Skyfly server
   key** workflow with `SCALEFORGE_PAYSTACK_SECRET_KEY`:
   - It refuses anything that is not `rk_live_…` or `sk_live_…`.
   - It checks the key by asking Paystack to verify a made-up reference ("not found" means the key works and has the
     verify permission); no transaction is read.
   - It redeploys the commit that is already live, so no merged-but-unapproved code goes out.
   - Until step 4, the live key is ignored: real customers are not offered Paystack, and the course pages show
     "Online enrolment opens soon" and take no order at all (no unpaid order, no confirmation, no access).
   - With a restricted key, no webhook is accepted (Paystack does not sign with it); payments are confirmed by
     Skyfly's return check and background check, as under Option A.
4. To take real payments, after the readiness checks, run the workflow with `SCALEFORGE_PAYSTACK_LIVE_APPROVED`.
   It sets that setting to `yes` and redeploys the live commit.
5. Optional: to settle Skill Forge's money to its own bank account, create a Paystack subaccount for Scale Forge
   (Paystack → Subaccounts), save its `ACCT_…` code as the GitHub secret `SCALEFORGE_PAYSTACK_SUBACCOUNT` and run the
   workflow with that name. Each checkout then settles to it.
6. After the deploy, Render's log shows a line starting `ScaleForge Paystack:`. It gives the key mode (never
   the key), the Hub and the settlement subaccount.
7. Add the Hub's Meta pixel under **Tracking & Pixels**, with a Conversions API token for server-side Purchase.

See **Refunds** above.

## Not built yet

- Lesson pages, downloads and completion tracking. The `enrolments` table already holds `access_token`, `progress` and `completed_at` for them.

## Tests

- `test/selar-leads.test.js`: Selar links (set once, Hub only, Selar addresses only), the lead endpoint (validation,
  bots, other websites, other businesses' products, no order / enrolment / purchase), repeat submissions, Leads in
  Training (mark paid, undo, audit, export, Larose sees none), page wording and SEO, robots.txt and sitemap, update
  `launch-2` applied once and never over an owner's change.
- `npm run test:e2e:selar`: the same on an Android phone and a desktop for all three courses (Selar stand-in: the real
  Selar is never contacted), with screenshots.
- `test/training-sales.test.js`: payment verification, duplicates, enrolment, refunds, isolation, dashboard (the API checkout).
- `test/training-pages.test.js`: the three pages installed as at start-up. Covers addresses (200), content, prices, Enrol buttons, the Skyfly-opened checkout per training, and Larose isolation.
- `test/training-pay-first.test.js`: the payment-first journey in Paystack test mode: each training's checkout and
  amount, paid → thank-you, cancelled / declined / processing states, Try again, no duplicate orders, a payment never
  taken twice, second payments flagged, no order while payments are closed.
- `npm run test:e2e:pay-first`: the same journey in a phone browser (test mode, Paystack stand-in), with screenshots.
- `test/training-go-live.test.js`: launching before live payments. Covers no key and test key only (pages open,
  no orders), the test key never using a payment link, and the live key (one Skyfly-opened checkout per order for
  every training, Meta Ads included; an old stored link never used; the optional settlement subaccount).
- `test/digital-payments-phase2.test.js`: product payment settings (Hub only, Larose cannot set them), Paystack off
  per product, access never public or before payment, shown and emailed once after it, escaping, refunds from Skyfly
  and from the Paystack dashboard, Skyfly asking Paystack only about its own payments, unrelated webhooks ignored.
- `npm run test:e2e:training`: phone browser walkthrough against stand-ins for Paystack and Meta. Set `CHROMIUM_PATH` if Playwright's own browser is not installed.
