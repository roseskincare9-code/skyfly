# Production email (Resend) and bot protection (Cloudflare Turnstile): owner setup

Both are already built into Skyfly. They switch on by themselves once two keys are on the Render `skyfly`
service. Until both work, **public registration stays closed** (Skyfly's own launch checks send a real test
email and ask Cloudflare to check the Turnstile secret before opening it).

## What they do once on

| Email (from `no-reply@getskyfly.com`) | When |
|---|---|
| Confirm your email | Registration (link works once, 48 hours; "resend" on the page, at most 3 an hour; each new link cancels the earlier ones) |
| Welcome to Skyfly | Once, right after the email address is confirmed |
| Reset your password | "Forgot your password?" (link works once, 60 minutes; same answer for unknown addresses) |
| Your password was changed | After any password change or reset (security notice; other devices signed out) |
| Several failed sign-in attempts | When an account reaches 5 wrong passwords in 15 minutes (sign-in paused 15 minutes); once per pause |
| New sign-in to your Skyfly account | The first time a browser not used before signs in (browser and time; the very first browser of an account is recorded silently) |
| "<Business> is set up on Skyfly" | Once, when the owner finishes the guided setup |
| Plan expiry warnings | 14, 7, 3 days before and on the day (to Super Admins) |
| Payment received (receipt), payment not completed, refund processed, plan ending soon, plan ended | **Built and tested, not connected yet**: these go to the business owners once the Paystack set-up is resumed and you approve connecting them (`src/services/subscriptionEmails.js`) |

All use one Skyfly layout with a plain-text copy, no remote images or tracking. Accounts named
`e2e-…@skyfly.invalid` (Skyfly's own live checks) never receive email.

The bot check (Turnstile) guards **registration**, **forgot password** and, after repeated failures, **sign-in**.
The server checks every token with Cloudflare; a missing, invalid, expired or already-used token is refused and
nothing is created or sent. A token is also refused when Cloudflare says it was issued on another Skyfly form (each
form has its own action: `signup`, `forgot`, `login`) or on another website than getskyfly.com.
Turnstile is usually invisible to real people.

Sign-in: no bot check at first. It is asked for after 3 wrong passwords for an email (or 5 from one network) in 15
minutes; then even the right password needs it, so a bot that guessed a password is still stopped, while the real
owner just ticks the box. After 5 wrong passwords the email is paused for 15 minutes and the account is told by
email. Without Turnstile configured, sign-in works exactly as before. The mobile app's sign-in (no bot check
possible in the app) keeps the same per-email limit. Super Admin sign-in (`/admin/login`) keeps its own limit and
is not changed by this.

Email confirmation is required only for accounts created by public registration while the email sender is on.
Accounts created by invitation, by a Super Admin or before this change are **not** asked to confirm when the
sender is switched on, so nobody already using Skyfly is locked out.

## Rate limits (all already active)

| What | Limit |
|---|---|
| Sign-in, registration, password reset, verification pages (per network) | 20 form posts per 15 minutes |
| Wrong passwords per email | 5 per 15 minutes, then paused 15 minutes (and the account is emailed) |
| New accounts per network | 5 per day |
| Password-reset emails per address | 3 per hour (the page answers the same either way) |
| "Send the confirmation link again" per account | 3 per hour |

## The two keys you supply

1. **RESEND_API_KEY**: resend.com → API Keys → Create → permission **Full access** (a "Sending access" key
   cannot add and verify the domain).
2. **CLOUDFLARE_API_TOKEN**: dash.cloudflare.com → My Profile → API Tokens → Create Custom Token with exactly:
   - Zone · Zone · Read, and Zone · DNS · Edit, for the zone `getskyfly.com`
   - Account · Turnstile · Edit, for the account that owns getskyfly.com

## Where to put them (never in chat, code or screenshots)

**Adding the keys never opens registration.** The approval gate (PR #152) is live: in production, registration opens
only after a Super Admin presses "Open public registration" (below). "Verify deployment" shows it on the line "New
clients setting (database) … public registration approval: not given". Leave "New clients" as it is ("Anyone may sign
up"): Skyfly is self-service. Don't switch it to "By invitation only" for this step.

Save each one as a GitHub repository secret with exactly that name: Settings → Secrets and variables →
Actions → New repository secret. Then:

- (Despite its name, this workflow only sets up email and the bot check: registration stays closed until a Super
  Admin opens it, see below.)
- GitHub → Actions → **"Activate public signup (Resend + Turnstile)"** → Run with an empty confirmation
  first: a **dry run** that checks every permission and prints what is missing. Then run again with
  `activate signup`. It creates the "Skyfly signup" widget, adds only the missing Resend DNS records for
  getskyfly.com on Cloudflare (nothing is changed or deleted), sets the settings on Render and redeploys.

Equivalent alternative: paste the two keys in Render → skyfly → Environment; Skyfly sets itself up at start-up.

What ends up on the Render service (names only; values are never printed): `RESEND_API_KEY` (server only),
`SKYFLY_NOTIFY_PROVIDER` / `SKYFLY_NOTIFY_API_KEY` / `SKYFLY_NOTIFY_FROM` (the sender, server only),
`TURNSTILE_SITE_KEY` (public: it is meant to be in the page) and `TURNSTILE_SECRET_KEY` (server only; used only
for Cloudflare's check). No secret is ever sent to the browser, written to logs or put in Git.

**Public registration stays closed** when the keys are added. In production it opens only when a Super Admin
opens it explicitly: Platform admin → Settings → **"Public registration: CLOSED" → tick "I completed the production
registration test and reviewed the evidence" → "Open public registration"**. That button works only when email
confirmation and the bot check are set up and "New clients" is "Anyone may sign up". "Close public registration"
(or setting "New clients" back to "By invitation only") closes it again. Opening and closing are audited.

### Testing the real registration while it is still closed

Platform admin → Settings → **"Create a one-time test registration link"**. The link (shown once) lets one person
go through the real public registration: the real Turnstile check, the real confirmation email (to a real inbox you
own), sign-in and the guided setup, exactly as a customer will. It works for one account, for 24 hours, and only
once email confirmation and the bot check are set up. Name the business with "(test)" at the end. The table under
the button shows each link as used, revoked, expired or not used yet, with a **Revoke** button for unused links.
The registrant is an ordinary business owner (never a Super Admin). Creation, use, refusals (used, expired, revoked,
unknown), expiry and revocation are written to the audit log; the link itself is never stored or logged. Every
other visitor still sees the registration-closed page.

Resend domain verification can take minutes to hours (DNS). Skyfly re-checks every 5 minutes and turns email
on as soon as Resend reports the domain verified.

## Cost

Resend's free plan currently allows about 3,000 emails/month (100/day); Turnstile is free. Check both at
sign-up; no paid plan is needed to launch.
