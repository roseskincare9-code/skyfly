# ScaleForge Business Hub — training sales (Skill Forge)

Course sales for ScaleForge Business Hub run through Skyfly's own checkout, paid with the Hub's own Paystack
account, and appear only in the Hub's workspace (Training and Orders). Larose Skincare and other businesses never
see them, and the Hub never sees theirs. Isolation is enforced on the server and by database triggers.

## What is installed

At server start, after ensureScaleForgeHub, the packaged page `landing-pages/install/meta-ads-mastery` is installed
into the Hub. That happens only if the page does not already exist. The install never overwrites an existing page,
and it stops if an existing product has a different price.

| Product code | Training | Price |
|---|---|---|
| `meta-ads-mastery` | Facebook & Instagram Ads Mastery | ₦15,000 (on the Meta Ads Mastery Academy page) |
| `ai-content-creation-monetisation` | AI Content Creation & Monetisation Academy | ₦7,500 (product only; no page yet) |
| `whatsapp-business-sales-mastery` | WhatsApp Business & Sales Mastery | ₦7,500 (product only; no page yet) |

- Page version 1 is the original file. Version 2 connects its "Enrol now" buttons to Skyfly's checkout (`manifest.json` → `connect`).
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

## Setting it up (owner)

1. In Paystack, open **Settings → API Keys & Webhooks** and set the webhook URL to `https://getskyfly.com/webhooks/paystack/orders`.
2. In GitHub, add a repository secret named `SCALEFORGE_PAYSTACK_SECRET_KEY` holding the Paystack secret key (`sk_test_…` first).
3. Run the **Set a Skyfly server key** workflow with `SCALEFORGE_PAYSTACK_SECRET_KEY`.
   - With a test key, only test orders (customer name containing "TEST ORDER", or a page in test mode) can pay.
4. To take real payments:
   - Save the live key (`sk_live_…`) as the same secret and run the workflow again.
   - Then run the workflow with `SCALEFORGE_PAYSTACK_LIVE_APPROVED`, which sets it to `yes`.
   - Without that approval, a live key is ignored.
5. Add the Hub's Meta pixel under **Tracking & Pixels**, with a Conversions API token for server-side Purchase.

Refunds are made in the Paystack dashboard. Paystack's `refund.processed` webhook marks the order Refunded and revokes access.

## Not built yet

- Lesson pages, downloads and completion tracking. The `enrolments` table already holds `access_token`, `progress` and `completed_at` for them.
- Sales pages for the two ₦7,500 trainings. They are products in the Hub and show in Training, but they have no page yet.

## Tests

- `test/training-sales.test.js`: payment verification, duplicates, enrolment, refunds, isolation, dashboard.
- `npm run test:e2e:training`: phone browser walkthrough against stand-ins for Paystack and Meta. Set `CHROMIUM_PATH` if Playwright's own browser is not installed.
