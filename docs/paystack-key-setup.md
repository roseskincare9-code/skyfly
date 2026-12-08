# Setting the Paystack secret key (test mode)

Skyfly bills its own plans (Business Pro, Agency VIP) through Skyfly's Paystack account. The server needs one
secret: `PAYSTACK_SECRET_KEY`. It is used only on the server (Paystack API calls and webhook signatures). It is
never in the code, the browser, logs, Git, or any AI request.

## Why there is no "paste your key" form inside Skyfly

A web form that can change the payment key is a way to redirect Skyfly's revenue: anyone who ever takes over a
Super Admin session could replace the key with their own Paystack account. The key therefore lives only in the
server's environment, and is changed only through GitHub (protected by your GitHub login and two-factor
authentication). Inside Skyfly, the Super Admin page **Platform admin → Subscriptions** shows the state
read-only: off / TEST / LIVE, and the key's last 4 characters, nothing more.

## Steps (about 3 minutes)

1. Sign in to **Skyfly's own Paystack business** (not Larose Skincare's: if you have both under one Paystack login,
   switch to the Skyfly business at the top left first). **Settings → API Keys & Webhooks**, in **Test mode**.
   Copy the **Test Secret Key** (`sk_test_…`). Not the public key (`pk_…`), and not the live key.
2. GitHub → `roseskincare9-code/skyfly` → **Settings → Secrets and variables → Actions → New repository
   secret**. Name: `PAYSTACK_SECRET_KEY` (exactly). Value: the key. Save. GitHub never shows it again.
3. GitHub → **Actions → "Set a Skyfly server key (from a GitHub secret)" → Run workflow**. Choose
   `PAYSTACK_SECRET_KEY`, type `set`, run.
   The workflow:
   - refuses a live key (`sk_live_…`) and anything that is not a test secret key;
   - checks the key with Paystack using a **read-only** request (it lists at most one past transaction; no
     payment, charge or customer is created);
   - sets that one variable on the Render `skyfly` service (every other setting stays), redeploys, and prints
     only the key's length and status codes.
4. Still in Skyfly's Paystack business (Test mode), set:
   - **Test Webhook URL**: `https://getskyfly.com/webhooks/paystack`
   - **Test Callback URL**: `https://getskyfly.com/billing/paystack/callback`
5. Check Skyfly → Platform admin → Subscriptions: "on (Paystack, TEST mode …)" and `sk_test_…` plus 4 characters.

In test mode, only businesses whose name ends in "(test)" can pay; real businesses are never offered or charged
a test payment.

## Going live later (needs your explicit approval)

A live key alone does **nothing**: Skyfly ignores `sk_live_…` unless the Render setting `PAYSTACK_LIVE_APPROVED`
is exactly `yes`. Going live is a separate, deliberate step: approve it, save the live key and set
`PAYSTACK_LIVE_APPROVED=yes` in Render → skyfly → Environment, set the live webhook and callback URLs in Paystack.

## Fallback (if the workflow cannot run)

Render dashboard → service **skyfly** → **Environment → Add environment variable** → `PAYSTACK_SECRET_KEY` = the
test key → Save (Render redeploys). This skips the workflow's key check and its test-key-only guard, so the
workflow is preferred.

## What Skyfly does NOT need

- **The public key (`pk_…`)**: Skyfly uses Paystack's hosted checkout (the customer is sent to
  `checkout.paystack.com` for the exact amount), so no key is used in the browser. Skyfly never asks for it, and the
  workflow refuses it if pasted by mistake.
- **A separate webhook secret**: Paystack signs every webhook with the secret key (HMAC-SHA512); Skyfly checks it.

## Separation from Larose Skincare

- Skyfly's plan billing uses only `PAYSTACK_SECRET_KEY` on the Skyfly server, for Skyfly plans only (references
  `SKY-SUB-…`, table `subscription_payments`, Super Admin → Subscriptions).
- Larose Skincare's shop payments are the business's own Stripe / PayPal connections (table
  `payment_transactions`, per business); they never use Skyfly's Paystack key, and Skyfly billing never writes
  there (checked by `test/plan-billing-currency.test.js`).
- Use the Skyfly Paystack business for this key so the money settles to Skyfly's bank account, not Larose's.

## Currencies: NGN now, USD later

- **NGN is the only active currency.** Plans cost ₦199,000 (Business Pro) and ₦399,000 (Agency VIP) a month.
- The billing code is currency-ready: each payment is recorded, verified (amount AND currency must match exactly),
  activated and refunded in its own currency, never converted. A refund in another currency is never applied.
- **USD stays off and is not shown** until both of these happen, in this order:
  1. You confirm Paystack has activated USD collection and settlement (domiciliary account) for Skyfly's business.
     Then `PAYSTACK_USD_ENABLED=yes` is set on the Render `skyfly` service (your approval).
  2. USD prices for each plan are decided by you and added to `src/lib/plans.js` in a reviewed change (they are not
     a conversion of the naira prices).
  Until both are true, checkout refuses USD before contacting Paystack. Super Admin → Subscriptions shows
  "Payment currencies: NGN. USD: planned, off".

## Paystack webhook events Skyfly uses

`charge.success` (activate or extend the plan after checking amount and currency), `charge.failed`,
`refund.processed` (a full refund removes the paid period; a partial one is recorded and flagged; a repeated
refund event counts once). Payments without a webhook are re-checked with Paystack every 15 minutes and marked
"not completed" after 24 hours. Renewal is the owner paying again (it extends from the paid-until date, no days
lost), with reminders 14, 7, 3 and 0 days before expiry; automatic card renewal is not built.
