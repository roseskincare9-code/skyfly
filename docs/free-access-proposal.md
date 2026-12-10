# Free registration and introductory access: proposal (not implemented)

Status: **proposal for the owner's decision.** Nothing here changes prices, plans, subscription rules, Paystack,
billing or payment settings. The self-service PR only states, on the public pages, what is true today.

## What is true today (from the code)

| Area | Today |
|---|---|
| Registration | Free. No payment details are asked for. One form: name, business name, email, phone, password, terms, Turnstile, email confirmation (`/signup`, `src/routes/auth.js`). |
| New business | Created at registration as a **trial** for the "Trial days" in Platform settings (default **7**; **0** = locked until a Super Admin switches it on) (`createBusiness`, `src/services/tenancy.js`). |
| After the trial | The workspace closes (`subscriptionState` → expired; the app answers 402) except the Subscription page. Data is kept. |
| Plans | Business Pro ₦199,000 / month, Agency VIP ₦399,000 / month (`src/lib/plans.js`); per-plan limits for landing pages and team members (Platform settings). |
| AI cost caps (per business, per day) | ChatGPT analyses and WhatsApp audits 30 (`OPENAI_DAILY_ANALYSES`); buyer research, strategy and audience plans 6 (`RESEARCH_DAILY_LIMIT`); video analysis 30 and render 30 (`videoJobs.js`). |
| **Gap** | **Cloudy's chat and the Command Center have no per-business daily cap.** Each message is a paid AI call on the platform's key. This must be capped before any long-lived free access. |

So "free" today means: free to register, and a 7-day free trial of everything. The public pages now say exactly
that, reading the trial length from Platform settings (`src/views/partials/free-start.ejs`).

## Proposal: a lasting free "Starter" access

Goal: people can join, set up with Cloudy and see value without paying, while services that cost money stay capped.

| | Starter (free, proposed) | Business Pro / Agency VIP (unchanged) |
|---|---|---|
| Registration, email confirmation, Cloudy guided setup | Included | Included |
| Private workspace, orders, customers, products | Included | Included |
| Landing pages | 1 | Plan limit |
| Team members | Owner only | Plan limit |
| Tracking pixels, Google Sheets copy | Included (no platform cost) | Included |
| Email follow-ups to customers (Resend cost) | Small monthly cap, e.g. 100 | Plan/standard |
| Cloudy chat / Command Center (AI cost) | e.g. 10 messages a day | e.g. 100 a day (new cap for all plans) |
| ChatGPT analyses, WhatsApp audit | e.g. 2 a day | 30 a day (as today) |
| Research, strategy, audience plans | e.g. 1 a day | 6 a day (as today) |
| Video studio (compute + storage) | Off, or e.g. 2 a day and 50 MB | As today |
| Meta ad changes, store write-backs | As today (owner approval) | As today |

The wording must never promise unlimited AI. Limits are shown in the app before they are reached ("3 of 10 left today").

### How it would be built (needs approval; separate PR)
1. A new subscription status `starter` (never expires) alongside `trial`, with its own entitlements; or "Trial days"
   followed by an automatic move to `starter` instead of `expired`. Owner's choice.
2. One entitlement helper used by every AI and cost service (the existing per-business daily caps become per-plan),
   plus a **new Cloudy chat cap for every plan** (closes the gap above).
3. Platform settings: Starter on/off and its limits (Super Admin), audited like the other settings.
4. Pricing and home pages show Starter next to the paid plans; nothing about Paystack changes.
5. Tests: every capped service refuses at the limit for Starter and keeps today's limits for paid plans.

### Cost exposure to decide on
- AI (OpenAI / Anthropic on the platform's keys): the largest variable cost; bounded by the caps above × number of
  free businesses. Recommended: also a platform-wide daily AI budget that pauses free AI use when reached.
- Email (Resend): free tier 3,000 emails/month, then paid; transactional email (confirmation, reset) must never be
  capped, so marketing follow-ups are the ones to limit.
- Hosting (Render), video storage: modest; video is the one to keep off or small for Starter.
- Turnstile: free.

## Referral attribution (optional, separate from sign-in)
An optional "How did you hear about Skyfly?" on the registration form (found it myself / recommended / referred by
a customer / helped by the Skyfly team) and an optional `?ref=` code kept with the new business. Stored as data
only; never used for sign-in, access or permissions. Needs a small migration; not built yet.

## Built in the self-service registration PR (9 Dec 2026)
The free introductory access is the existing trial, made configurable (0–365 days, Super Admin), with its own limits
("Free trial" row in Platform settings), a dashboard card with its dates, owner reminder emails, and a Cloudy daily
cap for every plan (default 25 messages / 24 h on a trial, 100 on a plan), counted atomically (`cloudy_usage`). The
default trial is 90 days. The "Starter" tier (free forever) is **not** built: see `docs/starter-plan-proposal.md`.

### External services that can create third-party charges
| Service | What triggers a charge | Limit in Skyfly |
| --- | --- | --- |
| OpenAI / Anthropic (platform keys) | Cloudy chat, guided setup, Command Center, analyses, research, strategy, audiences, creative review | Cloudy cap (new) and existing daily caps per business |
| Resend (email) | Confirmation, password reset, trial reminders, order notifications, owners' own customer emails (their own key) | Free tier 3,000/month; trial reminders at most 3 per trial |
| Render (hosting, database, video worker) | More businesses, storage, video rendering | Video daily limits (30 analyses, 30 renders) |
| Cloudflare Turnstile | None (free) | — |
| Paystack | Fees only on real payments (live billing is not on) | Not changed |
| Meta / Google Sheets / Telegram / WordPress | Owners connect their own accounts; Skyfly does not pay for them | — |
