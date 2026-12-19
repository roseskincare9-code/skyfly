# ScaleForge Business Hub — training sales (Skill Forge)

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
Until a training has its own payment link, its customers pay through a Paystack payment Skyfly opens for the order.
That payment is just as verified, and it never uses another training's link.

- Meta Ads page: version 1 is the owner's original file, and version 2 connects its "Enrol now" buttons to Skyfly's checkout (`manifest.json` → `connect`). The two ₦7,500 pages already contain the checkout, so their versions are the same.
- The page is marked **digital**: the checkout asks for name, phone and email, with no delivery address and no delivery fee.

## Payment flow (verified, never by page visit)

1. The customer fills in the checkout. The order is saved in the Hub as **Payment pending**.
2. Skyfly opens a Paystack transaction with the order's reference and the exact amount, then sends the customer to Paystack.
3. The order becomes **Paid** only when Skyfly verifies the payment server-side, in one of three ways:
   - Paystack's signed webhook (`POST /webhooks/paystack/orders`, HMAC-SHA512);
   - Skyfly's own verify call when the customer returns;
   - the background reconcile job.

   The amount, the currency (NGN) and the account mode (test or live) must match. Each payment is applied once.
4. Once Paid, the customer is enrolled, one access record per training. A refund revokes access, and so does setting a paid order back to unpaid.
5. Meta **Purchase** is sent once, from the server (Conversions API), after the order becomes Paid. The browser sends PageView, ViewContent, InitiateCheckout and AddToCart, never Purchase.

Bank-transfer or cash orders that the owner marks Paid by hand are enrolled the same way.

## Payment links (the owner's own Paystack payment pages)

A training with a **Paystack payment link** (Products → the training → "Paystack payment link"; ScaleForge
Business Hub only) is paid on that page instead of a payment Skyfly opens:

1. The customer fills in Skyfly's checkout (name, phone, email). The order is saved as **Payment pending**, and
   the review asks the customer to use the same email on Paystack.
2. The customer is sent to the link and pays there. A payment page cannot carry Skyfly's order number, and it
   ignores anything added to its address.
3. Skyfly receives the payment in one of three ways:
   - Paystack's signed webhook;
   - the page's redirect back to Skyfly (`/pay/paystack/link-return?reference=…`, checked with Paystack);
   - a check every 10 minutes of the account's successful payments from the last 2 days.
4. The payment is matched to the order only if all of these hold:
   - Training: when Paystack's record shows which link was used, the order must be for that training. Skyfly looks
     for `/pay/<link>` in the record (for example `metadata.referrer`). Paystack does not document this field, so
     confirm it with the first real payment. When the record does not show the link, the order must be for a
     training with a link at exactly this price, and if two such trainings are waiting for the same customer
     (the two ₦7,500 trainings), Skyfly does not guess.
   - Amount and mode: the amount is exact, in NGN, and in the same mode (test or live) as the order.
   - Email: it is the one the customer gave Skyfly, ignoring capital letters.
   - Timing: the order was saved in the 48 hours before the payment.
   - Subaccount, if `SCALEFORGE_PAYSTACK_SUBACCOUNT` is set: Paystack's record carries that subaccount.
     Recommended: then no payment for another business on the same account can ever be counted.

   Each payment pays one order, once. Its Paystack reference becomes the order's transaction reference.
5. Two cases are listed under **Training → Paystack payments to review**, and nobody is enrolled for them until
   the owner adds or marks the order Paid:
   - a payment on a Hub link that fits no order (paid on the link directly, with another email, or a second
     payment for an order already paid);
   - a ₦7,500 payment that could be either training.
6. Every other payment on the same Paystack account (for example Larose Skincare's sales) is ignored. Nothing
   about it is stored, not even the webhook delivery record.

Each payment link must have a **fixed amount** equal to the training's price. A payment of any other amount is
never matched.

## Setting it up (owner)

1. In Paystack, open **Settings → API Keys & Webhooks** and set the webhook URL to `https://getskyfly.com/webhooks/paystack/orders`.
   Paystack keeps **one** webhook URL per account and mode (test and live each have their own). Before you change
   the **live** one, check whether it is already filled in. If it is, another system receives Larose's
   notifications there: leave it as it is. Link payments are then found by the customer's redirect and by the
   10-minute check.
   - For each payment link, open the link's settings in Paystack and set the redirect URL (after payment) to
     `https://getskyfly.com/pay/paystack/link-return`, with no `?` in it.
   - Set a fixed amount equal to the training's price, and turn on "collect phone number" if you want it on the Paystack side.
2. In GitHub, add a repository secret named `SCALEFORGE_PAYSTACK_SECRET_KEY` holding the Paystack secret key (`sk_test_…` first).
   With payment links, this must be the secret key of the account the links belong to.
3. Run the **Set a Skyfly server key** workflow with `SCALEFORGE_PAYSTACK_SECRET_KEY`.
   - With a test key, only test orders (customer name containing "TEST ORDER", or a page in test mode) can pay.
   - With a test key, payment links are not used: every training, Meta Ads included, pays on a Paystack test
     checkout opened by Skyfly, so a test never reaches the live ₦15,000 link and never makes a real charge.
   - Without a key, or with a test key only, real customers are not offered Paystack: an enrolment request is
     saved in the Hub as an unpaid order (no payment, no access), so the pages can be published before payments go live.
4. To take real payments:
   - Save the live key (`sk_live_…`) as the same secret and run the workflow again.
   - Then run the workflow with `SCALEFORGE_PAYSTACK_LIVE_APPROVED`, which sets it to `yes`.
   - Without that approval, a live key is ignored.
5. Recommended: put the training links on a Paystack subaccount for Scale Forge (Paystack → Subaccounts, then set
   it on each payment link). Save its `ACCT_…` code as the GitHub secret `SCALEFORGE_PAYSTACK_SUBACCOUNT` and run the
   workflow with that name.
6. After the deploy, Render's log shows two lines starting `ScaleForge Paystack:`. They give the key mode (never
   the key), the Hub, the subaccount check, the payment links, and the exact webhook and redirect URLs to set.
7. Add the Hub's Meta pixel under **Tracking & Pixels**, with a Conversions API token for server-side Purchase.

Refunds are made in the Paystack dashboard. Paystack's `refund.processed` webhook marks the order Refunded and revokes access.

## Not built yet

- Lesson pages, downloads and completion tracking. The `enrolments` table already holds `access_token`, `progress` and `completed_at` for them.

## Tests

- `test/training-sales.test.js`: payment verification, duplicates, enrolment, refunds, isolation, dashboard (the API checkout).
- `test/training-links.test.js`: payment links. Covers matching by link, amount and email; other payments ignored; one payment per order; the periodic check; payments to review; isolation.
- `test/training-pages.test.js`: the three pages installed as at start-up. Covers addresses (200), content, prices, Enrol buttons, payment link per training, and Larose isolation.
- `test/training-go-live.test.js`: launching before live payments. Covers no key and test key only (pages open,
  unpaid orders only), the test key never using a live payment link, and the live key (Meta Ads link; one
  Skyfly-opened checkout per order for the ₦7,500 trainings).
- `npm run test:e2e:training`: phone browser walkthrough against stand-ins for Paystack and Meta. Set `CHROMIUM_PATH` if Playwright's own browser is not installed.
