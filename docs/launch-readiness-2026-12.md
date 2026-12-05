# Skyfly launch readiness — 5 December 2026

The pilot business is La Rose (business #2). Owner-only steps ran on the labelled demo test business (#3), because the automated accounts may only be staff in La Rose.

Nothing in this test spent advertising money, sent a customer message, made a payment or uploaded customer data to Meta.

## Verdict

The product is ready for businesses that are **invited** by the Super Admin. It is not yet ready for **public self-registration** or **online subscription payments**, because some keys are missing in production. Nothing in the code blocks those. See "What still prevents onboarding".

## Completion matrix

| Area | Status | Tested | Notes |
|---|---|---|---|
| Customer lifecycle (welcome, education, abandoned checkout, post-purchase, replenishment, win-back) | ✅ Complete (new, PR #115/#117) | 30 automated tests; live 5 Dec | Journeys are created as drafts. Nothing sends until the owner clicks Activate. Marketing emails go only to consenting customers. Test orders and test checkouts are never emailed. |
| Customer segmentation and retention/revenue reporting | ✅ Complete (new) | Automated tests; live 5 Dec | Segments: VIP, repeat, new, awaiting delivery, one-time, at risk, lapsed. The report shows repeat rate, new vs returning revenue by month, recovered checkouts and email-assisted orders. Owners and managers see revenue; staff do not. |
| Cloudy orchestration and specialist agents (Claudia, Media Buyer, analyst) | ✅ Complete | Live (Phase 4, onboarding 28 Nov) | Claudia runs on ChatGPT. Claude is used automatically if an Anthropic key is added (optional). |
| Business profile, products, offers, goals, AI memory | ✅ Complete | Automated tests; live | AI memory is the Cloudy conversation history, plus the approved research, audience plan and strategy. |
| Storefront and landing-page builder, hosting | ✅ Complete | Live 5 Dec (La Rose page) | getskyfly.com/p/larose-skincare/: HTTP 200, all images load, fits a phone. |
| Orders (cash on delivery), checkout, abandoned checkouts | ✅ Complete | Live 5 Dec (La Rose) | Order saved and priced correctly; persists; no duplicates on retry; honest error when offline; pixels fire once; Purchase only for saved orders. |
| Online customer payments (Stripe Connect, PayPal) | 🟡 Built, not configured | Automated tests with stand-ins only | Platform keys are not set. La Rose UK uses Stripe payment links, which do not need them. |
| Creative generation | ✅ For ads | Automated tests | Creative library, AI image review, briefs and ad copy. No AI image generation; that would need a paid service. |
| Content publishing | ⛔ Ads: blocked by Meta keys. Organic social: not in Skyfly | — | Organic social publishing lives in AIVORA, which is out of scope. |
| Email integration | ✅ Per business / ⛔ Platform | Automated; live pages | Each business sends with its own Resend key. Skyfly's own sender is not configured. |
| Meta (ads, audiences, login) | ⛔ Not configured | Automated tests; live drafts only | META_APP_ID, META_APP_SECRET and META_LOGIN_CONFIG_ID are not set, and Meta App Review is pending (deferred task). Strategy, research, audiences and drafts work; nothing can be built in Meta. |
| Registration and onboarding | ⛔ Public signup closed / ✅ By invitation | Live 28 Nov | Signup opens by itself when the platform email and the bot check both pass. Invitation-based onboarding passed live. |
| Subscriptions, billing, usage limits | ✅ Plans, limits and manual activation / ⛔ Online payment | Automated tests (stand-in Paystack); live pages 5 Dec | PAYSTACK_SECRET_KEY is not set. The Super Admin can set trial or active subscriptions by hand. |
| Platform administration and team permissions | ✅ Complete | Live 28 Nov and 5 Dec | Roles enforced: staff get 403 on email, Media Buyer and analytics. The Super Admin uses a separate sign-in. |
| Tenant isolation | ✅ Complete | Live 8 Nov (501 requests, 0 leaks), 28 Nov, 5 Dec | Every live cross-business attempt returned 403 or 404. |
| Backups and recovery | ✅ Complete | Live 5 Dec | Today's encrypted daily backup succeeded. An isolated restore of the stored backup succeeded today. |
| Monitoring and alerts | 🟡 Partial | Live | Alerts show on the dashboard. Alert emails need the platform email sender. |

## Live end-to-end results (5 December)

- **La Rose order journey:** all checks passed (run 47531191967).
  - The October test expected a retired package and six pixels. It now follows the current page (PR #116). La Rose has 10 pixels now, and each fires Purchase exactly once.
  - Six labelled TEST ORDERs were placed in La Rose: LR-WFEK4G8, LR-84DSHRK, LR-J9HRG8B, LR-MBNC2YJ, LR-3WKPD3A and LR-BRHWJ2V. Test orders are excluded from sales, emails and Meta.
- **Lifecycle, reporting, subscription, team and roles:** 8/8 passed (run 47532967351).
  - Five journeys were prepared as drafts in the demo business; no automation was activated.
  - La Rose staff see segments but not revenue; email and Media Buyer return 403.
  - Other businesses get 403 or 404.
- **Backups:** the daily backup succeeded (run 47510806273) and the isolated restore succeeded (run 47529334441).
- **Automated suite:** 787/787 tests pass.
- **Not re-run, to save AI credits:** Buyer Research, audiences and Claudia strategy. They were verified live in Phases 2–4.

## What still prevents onboarding (external, needs the owner)

1. **Public registration and platform email.** Missing GitHub secrets: `CLOUDFLARE_API_TOKEN` and `RESEND_API_KEY`. Then run Actions → "Activate public signup" with `activate signup`.
   - This also enables password reset and alert emails.
2. **Online subscription payments.** `PAYSTACK_SECRET_KEY` is missing on Render. Until then, subscriptions are activated by hand.
3. **Always-on web service.** The free Render tier sleeps. Render Starter costs about $7/month and needs approval.

These limit features, but do not block onboarding:

- Meta app keys and Meta App Review: needed for building ads.
- Stripe or PayPal keys: for online customer payments.
- Anthropic key (optional).
- Google Sheets service account.
- Legal review of the Terms and Privacy drafts.
- Ownership mapping for businesses #1–#5.

## Production settings snapshot (names only; values never read)

| Setting | Status |
|---|---|
| Encryption | ready |
| OpenAI | ready |
| Main address | ready |
| Platform email (SKYFLY_NOTIFY_*) | not set |
| Turnstile | not set |
| Anthropic | not set |
| Meta app | not set |
| Paystack | not set |
| Stripe | not set |
| PayPal | not set |
| Google Sheets | not set |

Check again any time: Actions → "Live Buyer Research" → check `lifecycle`.
