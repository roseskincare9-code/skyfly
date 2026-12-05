# AI Media Buyer: ChatGPT, Claude, actions and the WhatsApp Conversion Audit

Everything lives in each business's existing **AI Media Buyer** (no separate dashboard).

## Who does what

| | Needs | Does |
|---|---|---|
| **ChatGPT** (OpenAI) | `OPENAI_API_KEY` | Performance Analysis (primary), WhatsApp Conversion Audit (primary) |
| **Claude** (Anthropic) | `ANTHROPIC_API_KEY` | Performance Analysis (independently), WhatsApp audit second opinion |
| **Cloudy** assistant (Anthropic) | `ANTHROPIC_API_KEY` | Ask, creative briefs, campaign drafts, creative review |
| **Skyfly** | — | Reads Meta, computes every metric, rule-based checks, monitoring, consolidation, approvals, execution, verification, logs |

ChatGPT and Claude are independent: each works with only its own key. **Compare** sends the identical
request to both, shows both answers, then Skyfly's own consolidation (no third AI call): where they agree
(same kind of action on the same campaign / ad set / ad; the lower confidence is kept), where they point in
opposite directions (shown side by side, never merged), and what only one suggests. Audits, recommendations
and reports are done in the Performance Analysis tab only (Cloudy no longer duplicates them); Cloudy reads
the latest analysis so its answers build on it.

## Settings (Render → skyfly → Environment)

| Name | Default | |
|---|---|---|
| `OPENAI_API_KEY` | — | activates ChatGPT |
| `OPENAI_MODEL` | `gpt-5` | change to upgrade without a release |
| `OPENAI_REASONING_EFFORT` | `medium` | `minimal`, `low`, `medium`, `high` |
| `OPENAI_TIMEOUT_MS` / `ANTHROPIC_TIMEOUT_MS` | `120000` | |
| `OPENAI_DAILY_ANALYSES` | `30` | AI analyses per business per 24 h (a comparison counts as 2) |
| `ANTHROPIC_API_KEY` | — | activates Claude analysis and Cloudy |
| `CLAUDE_ANALYSIS_MODEL` | `CLOUDY_MODEL` or `claude-sonnet-5-5` | Claude's analysis model |

Keys stay on the server: never sent to the browser or stored in the database. Token usage per engine is
recorded per analysis and shown (30 days) in the Performance Analysis tab.

## Data and safety

- Analyses read Meta with GET requests only, for the business's own ad account (checked on the server; an
  account ID from the browser must be one of that business's connected accounts).
- Only aggregated advertising metrics, the business profile, products and order totals are sent. No customer
  names, emails, phone numbers, addresses or message text.
- Prompt injection: campaign names, ad copy, product names and notes are wrapped in `<campaign_data>` as
  untrusted data (a closing tag inside them is neutralised) and both engines are told never to follow
  instructions found there. Nothing an AI writes can execute anything: every change needs an approval.
- Answers must match a strict schema; anything about a campaign / ad set / ad not in the data is removed, and
  figures not found in the data are flagged on screen.
- One analysis per business per minute and a daily cap. Every run (including failures) is kept with its
  reason.

## Actions (ANALYZE → RECOMMEND → REVIEW → APPROVAL → EXECUTION → VERIFICATION → LOG)

From a recommendation, **Prepare this change in Meta** reads the campaign or ad set from Meta (it must belong
to the business's ad account) and creates one action showing: business, ad account, object, current
configuration, proposed configuration, current and proposed budget, expected consequences, AI reasoning and
risks. Supported: **pause** a campaign / ad set, and set its **daily budget** (±50% at most per change; not for
lifetime or campaign-level budgets set elsewhere).

On approval Skyfly claims that one action atomically (it cannot run twice), re-reads the object, and applies
nothing if Meta's state changed since preparation. It then writes the single change, reads the object back,
marks it executed only if Meta shows the change, and logs before / requested / after / outcome in the
action log (Approvals → Action center). Skyfly never activates, publishes, deletes, or changes targeting.
Writing needs the connected token to have `ads_management`.

### Launch retries and Cloudy's record of changes

- If Meta refuses part of a launch (status `launch_failed`), the campaign itself is not activated (it is
  activated last) and no spending limit is granted. The launch panel stays available ("Try the launch
  again") with the same exact-budget + LAUNCH authorisation. A launch interrupted by a restart (stuck in
  `launching` for 10+ minutes) can be launched again the same way.
- Cloudy cannot execute anything from the chat. It is given Skyfly's verified record of what was done in
  Meta (last 5 builds with Meta's status after launch, last 10 approved actions with outcome and error) and
  must answer "what did you do?" from that record only. An ad account whose token Meta no longer accepts
  (or whose Facebook Login access expired) is described as "connected, needs reconnecting".

## WhatsApp Conversion Audit

Tab **WhatsApp Conversion Audit**:

- Meta, for 7, 14 and 30 days (labelled): messaging campaigns' spend, impressions, clicks, conversations
  started, new contacts, customers sending 2+ / 3+ / 5+ messages (5+ shown as "not reported" when Meta omits
  it), blocks, purchases reported to Meta, optimisation goal, destination, audience, placements, ad copy; and
  website campaigns' cost per purchase for comparison.
- Skyfly checks: optimisation goal (conversations vs purchases), conversation depth, pre-filled keyword in the
  ad, price in the ad, cities in the ad vs cities targeted, Advantage+ audience, placement shares, purchases
  not reported to Meta, hand-entered orders. Each is labelled confirmed / likely / observed / not measurable.
- **Lead log** (CSV import, up to 5,000 rows): `lead_id` or `phone` (hashed with the business ID, never
  stored), `first_message_at`, `first_response_at`, `stage` (messaged, responded, engaged, price_sent,
  order_intent, ordered, paid, delivered, repeat, lost), optional `furthest_stage`, `agent`, `follow_ups`,
  `lost_reason`, `campaign`, `order_value`. Other columns (names, messages) are ignored. Gives response
  times, unanswered leads, follow-ups, stage drop-offs, lost reasons, per-agent figures (10+ leads only).
- ChatGPT investigates (Claude can give a second opinion): verdict, diagnosis (confirmed vs hypothesis),
  strategy, a test plan (budget, structure, creatives, opening message, success / stop-loss / scaling) and a
  WhatsApp sales system (opening, qualification, price, objections, COD, follow-ups, recovery, repeat).
- **Prepare a campaign draft from this plan** → Approvals → created in Meta as PAUSED only after approval.

## Monitoring

Off by default; thresholds and interval in the Performance Analysis tab. Rule-based (no AI cost), alerts only.

## Connecting ad accounts with Facebook Login

Owners can connect in two ways:

- **Connect with Facebook**: the official Meta OAuth flow.
- **System User token** pasted in Advertising Settings. This is the **interim method**: it works today for a business's own accounts, before Meta approves Skyfly's app for other businesses. The token comes from a System User in the business's own Business Manager. Skyfly checks it with Meta, stores it encrypted and never shows it again.

Facebook Login is switched on by Skyfly's own Meta app. One-time setup by the Skyfly team:

1. At developers.facebook.com, create an app of type **Business** and add the **Facebook Login for Business** product. In **Valid OAuth Redirect URIs**, add exactly `https://getskyfly.com/meta/oauth/callback`. Optionally, create a login configuration with the permissions below and note its ID.
2. On Render, open the **skyfly** service, then Environment, and set:
   - `META_APP_ID`
   - `META_APP_SECRET`
   - optionally `META_LOGIN_CONFIG_ID`
3. Permissions Skyfly requests:
   - `ads_management`
   - `ads_read`
   - `business_management`
   - `pages_show_list`
   - `pages_read_engagement`

   These five are the minimum. If Meta refuses to create an ad creative for a Page, the token's person or System User needs the **Advertise** task on that Page in Business Settings. Only if Meta still refuses would `pages_manage_ads` need adding.
4. Access levels:
   - **Development mode:** only people with a role on the app can sign in, which is enough to test with your own accounts.
   - **Other businesses' accounts:** Meta requires **Business Verification** and **App Review** with **Advanced Access** for these permissions. Business owners outside your business cannot use the button until Meta approves them.
5. Leave "Require App Secret" off. Skyfly exchanges the code server-side with the secret and does not send an `appsecret_proof`.

How the flow is protected:
- The flow is started by the business owner only, never by a Super Admin visiting.
- The state is single-use, valid for 10 minutes, stored hashed, and bound to that user and business.
- The code is exchanged server-side for a long-lived token, which lasts about 60 days. Settings shows when it expires; reconnecting refreshes it.
- The token stays encrypted.
- Only accounts that Meta lists for that person can be connected, and only to that business.

## Phase 1 additions

- **Ad identity:** per ad account, the owner chooses the Facebook Page, the Instagram account (or none, for Facebook only) and the pixel/dataset. This is in Advertising Settings, under "Choose Page, Instagram, pixel…".
  - Each choice is checked live against what Meta lists for that account.
  - The choice is kept when the account is reconnected.
  - It is re-checked at every build.
  - If a chosen Page or pixel disappears, the build is blocked. Skyfly never silently switches to another one.
- **Objectives:**
  - Sales: optimises for Purchase, InitiateCheckout, AddToCart or ViewContent. Purchase is the default; any other event shows a warning.
  - Leads: Lead.
  - Traffic: landing page views.
  - Awareness: reach.
  - Engagement: post engagement, on the ad.
- **Status in Meta** ("Check status in Meta", read only): local draft → created in Meta (paused) → approved by Meta → active → delivering.
  - The extra states are in review, rejected (with Meta's review feedback) and paused after launch.
  - Every stage after "local draft" is what Meta reports at that moment, never a local record.
- **Analytics:**
  - Cost per landing page view, per add to cart and per initiate checkout.
  - Age/gender, country and region breakdowns.
  - Skyfly's own orders shown separately from Meta-reported numbers.
- **Signals:** audiences or locations that spend 20% or more with no results, landing pages with views but no add-to-cart or checkout, and active ad sets with identical targeting. All are recommendations only, and any change needs approval.

## Buyer quality (Buyer Intelligence, step 1)

Media Buyer → Performance Analysis → **Buyer quality** (`/businesses/:id/media-buyer/buyers`) shows, for a date range,
which campaigns, ad sets and ads brought real buyers: orders, delivered, cancelled/returned, delivery rate, revenue
(delivered orders only, per currency), delivered and repeat customers, spend and **cost per delivered customer**.

- **Tags.** Every ad Skyfly builds carries Meta dynamic URL tags (`URL_TAGS` in `src/services/buyerQuality.js`):
  `utm_campaign={{campaign.id}}`, `utm_term={{adset.id}}`, `utm_content={{ad.id}}`, plus source and placement.
  The hosted-page SDK already saves `utm_*`, the click ID and the landing address on each order.
- **Attribution** uses the strongest evidence only: ad ID → ad set ID → campaign ID or exact campaign name →
  "from Facebook/Instagram, ad unknown" (click ID, source or referrer) → entered manually → no evidence.
  Nothing is guessed; older orders are read from their saved landing address when it has tags.
- **Read only.** The report never writes to orders. Repeat customer = same phone with 2+ delivered orders.
- **Used by the AI** with no extra Meta or AI calls: Performance Analysis (same dates, spend from the data it already
  fetched), Cloudy (last 30 days) and the campaign plan writer (last 60 days) receive a summary without phone
  numbers, names or order references, with instructions to favour delivered customers over cheap clicks or leads.

## Buyer Research (Cloudy, Phase 2)

Media Buyer → **Buyer Research** tab. The owner asks a research question (or picks a preset: buyers, competitors,
complaints, strongest market, acquisition strategy), optionally for one product and markets. Cloudy returns a report:
summary, acquisition strategy (first segment, market priority, ad angles per objection, landing-page fixes, test
plan), buyer groups (needs, motivations, objections, interests, markets), buying-intent signals in three tiers
(high / medium / broad, each with why), product demand (problems, what people look for, questions, considerations,
demand by market), competitors (offering, price, promotions, advertising, praise, complaints, opportunity),
customer complaints, a Meta audience strategy and the list of sources.

- **Sources**: OpenAI web search through the existing `OPENAI_API_KEY` (no other provider); the business's own
  orders in aggregate (places, outcomes, buyer quality; no names, phones or addresses); Meta Targeting Search for
  interest names and audience sizes through the business's own connected ad account (free, read only).
- **Evidence labels** on every finding: Verified (a page found in this run, linked), Your data, Estimate,
  Hypothesis. Enforced in code (`ground()` in `src/services/research.js`): a "verified" finding whose link the
  search did not return becomes a hypothesis and is marked; links the search did not return are removed; email
  addresses and phone numbers are removed. Signals describe groups, never individuals.
- **Memory**: every run is saved in the business (`research_reports`) with date, sources, model and usage.
  "Update this research" runs again with the earlier findings as the starting point (`parent_id`).
- **Research → campaigns**: the owner approves a report; the latest approved research is given to Cloudy (Ask,
  briefs, drafts) and the campaign plan writer. From an approved report: "Create creative briefs" and "Create a
  campaign plan" (a draft for approval; needs a connected ad account). Nothing is launched or spent.
- **Cost control**: low reasoning effort, low search context, at most `RESEARCH_MAX_SEARCHES` (6) searches per run,
  one run at a time and `RESEARCH_DAILY_LIMIT` (6) runs per business per day. `RESEARCH_WEB_SEARCH=off` disables
  web search (findings can then not be verified).
- Live check: the "Live Buyer Research" workflow runs one research on the demo test business.

## Audience Intelligence (Phase 3)

Tab **Audience Intelligence** (`?tab=audiences`, Owner and Manager only). Cloudy builds a Meta audience plan for
one business from its approved Buyer Research (or the latest research, marked "not approved"), its buyer quality
over 90 days (delivered and repeat customers, cost per delivered customer, per ad set when tagged) and, when an
ad account is connected, that account's existing custom/lookalike audiences and past ad-set targeting.

One AI call (OpenAI, strict JSON, no web search). Then code, not the AI, checks the plan:

| Check | Connected ad account | Not connected |
| --- | --- | --- |
| Interests / behaviours / demographics | Searched in Meta: `verified_in_meta` (with Meta ID and size), `partly_in_meta` or `not_found_in_meta` | `needs_meta_connection` |
| Custom audiences / lookalikes | `available_in_account` only if the ID is really in the account; otherwise `to_be_created` | `needs_meta_connection` |
| Reach per test ad set | Meta `delivery_estimate` (read only) | `needs_meta_connection` |
| Lookalike / purchaser-list eligibility | From real counts (Meta needs 100+ people) | Purchaser list from Skyfly's consented delivered customers only |

Evidence labels are enforced: "Your buyers" only when delivered orders came from Meta ads; "Research (verified)"
only when the research has verified findings; otherwise downgraded and the change is shown. Each audience gets a
transparent score (buying intent, buyer evidence, verified research, available in Meta) with its reasons.

- **Update this plan** re-runs it on the same record: version + 1, the earlier 5 versions kept, and the page shows
  what was added, removed and re-ranked. No duplicates.
- **Check again in Meta** re-runs only the Meta checks (no AI). Use it after connecting an ad account.
- **Approve** makes it `approved_audience_plan` for Cloudy (Ask) and the campaign plan writer.
- Limits: one plan working at a time per business; `RESEARCH_DAILY_LIMIT` plans per business per day.
- Meta is only read. No audience is created, no customer list is uploaded, nothing is launched or spent.
  Creating custom audiences or uploading customer lists is a future step that needs the owner's approval.
- Only aggregate data goes to the AI (counts, money, names of the business's own ad sets/audiences): no phone
  numbers, names, addresses or tokens.

## Claudia: campaign strategy (Phase 4)

Roles, with no duplicate agents:

- **Cloudy** coordinates (Ask, briefs, creative review). It sees the approved strategy and sends strategy questions to Claudia.
- **Claudia** is the strategist (tab **Claudia · Strategy**).
- **The Media Buyer** turns an approved strategy into drafts and monitors results.

Claudia runs on Claude when `ANTHROPIC_API_KEY` is set, and otherwise on ChatGPT (`OPENAI_API_KEY`). These are the same engines and keys the Media Buyer already uses; no new service is involved.

1. **Inspection (code, no AI)** covers the following areas, each reported as ok, warning, missing or needs a connection:
   - products and offer
   - daily budget
   - landing pages (product attached, Meta pixel installed)
   - tracking (Purchase event, server-side Purchase, the ad account's pixel)
   - the ad account (connected, token expiry)
   - campaigns and 30-day results (read from Meta only when connected)
   - buyer quality over 90 days (share of orders tied to an ad)
   - approved research and audience plan

   "Inspect my business first" runs it on its own.
2. **Strategy (one AI call, strict JSON)** covers:
   - business understanding
   - objective and conversion event
   - target segments, linked to the approved audience plan
   - 1 to 4 campaigns (role, audiences, budget share, angles, landing page)
   - creative briefs
   - KPIs: cost per delivered customer, delivery rate, repeat purchases
   - test plan, monitoring, risks
3. **Code checks:**
   - Readiness comes from the inspection, never from the AI.
   - Evidence labels are enforced: "your buyers", "checked in Meta" and "research (verified)" each need real support, and any change is shown.
   - Audiences are checked against the approved audience plan.
   - Landing pages are checked against the business's own pages.
   - Budget shares must add up to 100%.
4. **Approve** makes the strategy available to Cloudy and to the campaign plan writer as `approved_campaign_strategy`. **Update** creates version + 1 on the same record and needs a new approval.
5. **From an approved strategy:**
   - **Save the creative briefs** stores Claudia's briefs as a Media Buyer brief (no extra AI call).
   - **Create the campaign plan** uses the existing plan writer and needs a connected account. The plan is built **paused** after the owner approves it, and it launches only with the exact daily budget and `LAUNCH`.

**Audience targeting in builds.**
- Campaign plans now name, for each ad set, the approved audience plan's audiences (`audience_names`) and exclusions (`exclusion_names`).
- Skyfly applies only the options it verified in Meta: interests, behaviours and demographics go into `flexible_spec`, and existing custom audiences into `custom_audiences` / `excluded_custom_audiences`.
- Anything unverified is listed on the plan as "not applied".

**Delivered-customer monitoring.** The analysis and the scheduled monitor add these signals from Skyfly's own orders:
- ad sets or campaigns spending at least 2× the average cost per delivered customer with no delivered customer
- a delivery rate below 60% (at least 5 finished orders)
- winners by cost per delivered customer
- repeat buyers
- too few orders tied to ads

Pauses and budget changes still go through Approvals.
