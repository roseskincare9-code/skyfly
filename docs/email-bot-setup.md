# Production email (Resend) and bot protection (Cloudflare Turnstile): owner setup

Both are already built into Skyfly. They switch on by themselves once two keys are on the Render `skyfly`
service. Until both work, **public registration stays closed** (Skyfly's own launch checks send a real test
email and ask Cloudflare to check the Turnstile secret before opening it).

## What they do once on

| Email (from `no-reply@getskyfly.com`) | When |
|---|---|
| Confirm your email | Registration (link works once, 48 hours; "resend" on the page) |
| Reset your password | "Forgot your password?" (link works once, 60 minutes; same answer for unknown addresses) |
| Your password was changed | After any password change or reset (security notice; other devices signed out) |
| "<Business> is set up on Skyfly" | Once, when the owner finishes the guided setup |
| Plan expiry warnings | 14, 7, 3 days before and on the day (to Super Admins) |

All use one Skyfly layout with a plain-text copy, no remote images or tracking. Accounts named
`e2e-…@skyfly.invalid` (Skyfly's own live checks) never receive email.

The bot check (Turnstile) guards **registration** and **forgot password**. The server checks every token
with Cloudflare; a missing, invalid or expired token is refused with "tick the check again" and nothing is created
or sent. Turnstile is usually invisible to real people. Logins are protected separately by per-address and
per-network attempt limits.

## The two keys you supply

1. **RESEND_API_KEY**: resend.com → API Keys → Create → permission **Full access** (a "Sending access" key
   cannot add and verify the domain).
2. **CLOUDFLARE_API_TOKEN**: dash.cloudflare.com → My Profile → API Tokens → Create Custom Token with exactly:
   - Zone · Zone · Read, and Zone · DNS · Edit, for the zone `getskyfly.com`
   - Account · Turnstile · Edit, for the account that owns getskyfly.com

## Where to put them (never in chat, code or screenshots)

Save each one as a GitHub repository secret with exactly that name: Settings → Secrets and variables →
Actions → New repository secret. Then:

- GitHub → Actions → **"Activate public signup (Resend + Turnstile)"** → Run with an empty confirmation
  first: a **dry run** that checks every permission and prints what is missing. Then run again with
  `activate signup`. It creates the "Skyfly signup" widget, adds only the missing Resend DNS records for
  getskyfly.com on Cloudflare (nothing is changed or deleted), sets the settings on Render and redeploys.

Equivalent alternative: paste the two keys in Render → skyfly → Environment; Skyfly sets itself up at start-up.

Resend domain verification can take minutes to hours (DNS). Skyfly re-checks every 5 minutes and turns email
on as soon as Resend reports the domain verified.

## Cost

Resend's free plan currently allows about 3,000 emails/month (100/day); Turnstile is free. Check both at
sign-up; no paid plan is needed to launch.
