# Proposal: a permanent free "Starter" plan

Status: **proposal only, not built.** Prepared 10 Dec 2026 at the owner's request. Nothing here changes prices,
Paystack, billing or production settings. Needs the owner's decision before any implementation PR.

## Why
The 90-day free introductory access lets a business try everything. A permanent Starter plan would let small
businesses keep a basic workspace after the trial instead of being paused, so they keep using Skyfly (and their
data stays active) until they are ready to pay. The risk is cost: every AI call and email is paid by Skyfly.

## How it would fit what exists
- A new subscription status `starter` (never expires), next to `trial`, `active`, `expired`, `locked`.
- At the end of the free trial, a business moves to `starter` instead of `expired` (when Starter is switched on).
  Paused (expired) remains the behaviour while Starter is off. Upgrading to a paid plan works as today.
- Limits come from the same place as the trial's: a "Starter" row in Platform settings (`limitFor`, `pageLimit`,
  the Cloudy allowance in `services/entitlements.js`), so a Super Admin can change them without a release.
- Data is never deleted: moving between trial, Starter, paid and paused only changes what can be used.

## Feature availability (recommended starting point)

| Area | Free trial (90 days) | **Starter (free, permanent)** | Paid plans |
| --- | --- | --- | --- |
| Orders, customers, products, order tracking | Yes | **Yes** | Yes |
| Landing pages (Skyfly-hosted) | Plan default | **1** | Plan limit |
| Checkout and Payment on Delivery | Yes | **Yes** | Yes |
| Online payments (owner's own Paystack/Stripe/PayPal) | Yes | **Yes** (owner pays gateway fees) | Yes |
| Team members (including owner) | Trial limit | **1 (owner only)** | Plan limit |
| Meta Pixel / tracking IDs | Yes | **Yes (1 pixel)** | Yes |
| Google Sheets copy of orders | Yes | **Yes** | Yes |
| Telegram order alerts | Yes | **Yes** | Yes |
| Email automations to customers (owner's own email key) | Yes | **No** (upgrade) | Yes |
| Cloudy chat / guided setup / Command Center | 25 messages / 24 h | **5 messages / 24 h, max 60 / month** | 100 / 24 h |
| ChatGPT/Claude performance analyses | 30 / day | **No** (upgrade) | 30 / day |
| Buyer research, strategy, audience plans | 6 / day | **No** (upgrade) | 6 / day |
| Video analysis and rendering | 30 / day | **No** (upgrade) | 30 / day |
| Campaign building / ad changes through Skyfly | Yes (with approval) | **No** (upgrade) | Yes |
| WordPress / WooCommerce connection | Yes | **No** (upgrade) | Yes |
| Mobile app access (when released) | Yes | **Yes** | Yes |
| Support | WhatsApp onboarding | **Self-service + WhatsApp (best effort)** | Priority |

## Restrictions
- One Starter business per owner account, as today (one business per account).
- Starter businesses inactive for 12 months (no sign-in, no orders): the owner is emailed, then the workspace is
  paused (never deleted) until they sign in again. Needs the owner's approval as a policy.
- Fair use: Skyfly can pause AI features for a Starter business that tries to get around the limits.
- A platform-wide safety limit: a daily AI budget for all Starter businesses together (for example US$20/day);
  when reached, Starter AI pauses until the next day and paid plans are unaffected.
- The wording never promises unlimited anything; limits are shown in the app ("3 of 5 left today").

## Estimated third-party operating cost

These are **estimates for planning**, based on the configured model (OpenAI `gpt-5`, since `OPENAI_MODEL` is not
set in production) and list prices at the time of writing (about US$1.25 per million input tokens and US$10 per
million output tokens). **Check current prices before deciding;** they change.

| Item | Assumption | Cost per Starter business per month |
| --- | --- | --- |
| Cloudy message | about 8,000 input tokens (business data and history) + 2,000–3,000 output tokens, including reasoning, ≈ US$0.03–0.05 each | Typical (1 message/day): **≈ US$1–1.50**. Maximum (60/month cap): **≈ US$3** |
| Transactional email (confirmation, reset, trial reminders) | Resend free tier 3,000/month, then about US$20/month for 50,000 | ≈ **US$0.00–0.01** |
| Hosting and database (Render) | Shared web service and database; Starter adds rows and small files, not new services | ≈ **US$0.02–0.10** (marginal) |
| Bot check (Cloudflare Turnstile) | Free | US$0 |
| Video, research, analyses | Off on Starter | US$0 |

**Indicative totals**

| Starter businesses | Typical AI use | Worst case (all at the monthly cap) |
| --- | --- | --- |
| 100 | ≈ US$100–150 / month | ≈ US$300 / month |
| 1,000 | ≈ US$1,000–1,500 / month | ≈ US$3,000 / month |

The platform-wide daily AI budget caps the worst case regardless of numbers. Cheaper options to consider: a smaller
model for Starter Cloudy (for example a "mini" model at a fraction of the cost), or Starter without Cloudy chat
after the guided setup is finished.

Fixed costs that exist anyway (Render plans, domain, Resend once over the free tier) are not included.

## Choices for the owner
1. Switch Starter on at all, or keep "trial → paused until a plan is chosen" (today's rule).
2. The Starter Cloudy allowance: 5/day and 60/month (recommended), lower, or none after setup.
3. Which features are free (table above).
4. The platform-wide daily AI budget for Starter (for example US$20/day).
5. The inactivity rule (12 months, then paused).

## What building it would involve (separate PR, after approval)
- Migration: `starter` status; Starter row in plan limits; monthly Cloudy counter (the per-business usage table and
  lock from PR #156 already make this atomic).
- One feature-check helper used by each paid-only service, returning a clear "available on paid plans" message.
- Trial end: move to `starter` when it is switched on; owner email explaining what stays free.
- Pricing and home pages show Starter next to the paid plans; Paystack and prices unchanged.
- Tests: every paid-only feature refuses on Starter and works on paid plans; limits are atomic under concurrency;
  data is kept through trial → Starter → paid → paused; tenant isolation unchanged.
