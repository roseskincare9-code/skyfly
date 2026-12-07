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

1. Paystack dashboard → **Settings → API Keys & Webhooks**, in **Test mode**. Copy the **Test Secret Key**
   (`sk_test_…`). Not the public key (`pk_…`), and not the live key.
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
4. Still in Paystack (Test mode), set:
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
