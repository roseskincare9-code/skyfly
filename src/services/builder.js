// Campaign plans and builds for the AI Media Buyer.
//
//   1. PLAN: an analysis engine (ChatGPT, or Claude if ChatGPT is off) writes a complete campaign plan for THIS
//      business from its profile, products, pages, creative library, connection health and results. Skyfly
//      validates it locally (objective vs pixel, destination, budgets, creatives, text lengths).
//   2. BUILD (after the owner approves the plan): campaign → ad sets → images → creatives → ads, created in the
//      business's own ad account, ALL PAUSED (nothing can spend). Each step records Meta's ID; a retry resumes
//      from the first unfinished step, and a step whose outcome is unknown (timeout, server error) is first
//      reconciled by its unique tag, so nothing is created twice. Every created object is read back from Meta.
//   3. LAUNCH (separate, explicit authorisation of the exact daily budget): ads, ad sets, then the campaign are
//      set to ACTIVE; Meta's resulting delivery status is read back and shown as Meta reports it (for example
//      PENDING_REVIEW). The authorised amount becomes the business's approved daily spending limit.
import { buildAccess, connectionHealth, connectionFor, performance, resolveIdentity, MetaError } from './metaAds.js';
import { AnalystError, SECURITY_RULES, ENGINES, runEngines, wrapData, selectedAccount, latestAnalysis } from './analyst.js';
import { URL_TAGS, buyerQuality, buyerQualityForAI, daysAgo } from './buyerQuality.js';
import { approvedResearch } from './research.js';
import { approvedAudiencePlan } from './audiences.js';
import { approvedStrategy } from './strategist.js';

export class BuildError extends Error {
  constructor(message, status = 400) { super(message); this.status = status; }
}

// ---------- Plan schema (strict) and instructions
const str = { type: 'string' }; const int = { type: 'integer' }; const bool = { type: 'boolean' };
const obj = (props) => ({ type: 'object', additionalProperties: false, required: Object.keys(props), properties: props });
const arr = (items) => ({ type: 'array', items });
// Objectives Skyfly builds, and the pixel events an ad set can optimise for (Meta's custom_event_type names:
// PURCHASE = Purchase, INITIATED_CHECKOUT = InitiateCheckout, ADD_TO_CART = AddToCart, CONTENT_VIEW = ViewContent).
export const OBJECTIVES = ['OUTCOME_SALES', 'OUTCOME_LEADS', 'OUTCOME_TRAFFIC', 'OUTCOME_AWARENESS', 'OUTCOME_ENGAGEMENT'];
export const EVENTS = ['PURCHASE', 'INITIATED_CHECKOUT', 'ADD_TO_CART', 'CONTENT_VIEW', 'LEAD', 'NONE'];
export const EVENTS_FOR = { OUTCOME_SALES: ['PURCHASE', 'INITIATED_CHECKOUT', 'ADD_TO_CART', 'CONTENT_VIEW'], OUTCOME_LEADS: ['LEAD'], OUTCOME_TRAFFIC: ['NONE'], OUTCOME_AWARENESS: ['NONE'], OUTCOME_ENGAGEMENT: ['NONE'] };
export const EVENT_LABEL = { PURCHASE: 'Purchase', INITIATED_CHECKOUT: 'InitiateCheckout', ADD_TO_CART: 'AddToCart', CONTENT_VIEW: 'ViewContent', LEAD: 'Lead', NONE: 'none' };
export const CTAS = ['SHOP_NOW', 'ORDER_NOW', 'BUY_NOW', 'LEARN_MORE', 'SIGN_UP', 'CONTACT_US', 'GET_OFFER'];
export const PLAN_SCHEMA = obj({
  name: str, objective: { type: 'string', enum: OBJECTIVES }, conversion_event: { type: 'string', enum: EVENTS },
  rationale: str, why_this_structure: str, destination_url: str, duration_days: int, testing_strategy: str, optimization_strategy: str,
  ad_sets: arr(obj({
    name: str, audience_hypothesis: str, daily_budget: { type: 'number' }, country: str, cities: arr(str), age_min: int, age_max: int,
    gender: { type: 'string', enum: ['all', 'women', 'men'] }, advantage_audience: bool, audience_names: arr(str), exclusion_names: arr(str),
    ads: arr(obj({ name: str, angle: str, creative_id: str, creative_brief: str, primary_text: str, headline: str, description: str, call_to_action: { type: 'string', enum: CTAS } })),
  })),
});
export const PLAN_INSTRUCTIONS = `You are the media buyer inside Skyfly, building ONE Meta campaign plan for ONE business from the data provided.
- Base every choice on this business's data: products and prices, target markets, customer, goals, budget, landing pages, creative library, connection health (pixels, Page, Instagram) and past results (if any). Do not reuse a generic template; explain in rationale and why_this_structure why this structure fits THIS business.
- Objective: website sales first. OUTCOME_SALES needs the chosen pixel (connection.pixel); optimise for PURCHASE. Use INITIATED_CHECKOUT, ADD_TO_CART or CONTENT_VIEW only when past results show too few purchases for Meta to learn (roughly under 50 a week) and say why in rationale. Without a pixel: OUTCOME_TRAFFIC with conversion_event NONE (and say tracking must be fixed). OUTCOME_LEADS with LEAD only for lead businesses with a pixel. OUTCOME_AWARENESS (reach) or OUTCOME_ENGAGEMENT (post engagement) only when the owner asks for them; both use conversion_event NONE.
- Budget: each ad set's daily_budget must be at least account.min_daily_budget_per_ad_set (Meta's minimum) when given; if the business's budget cannot cover that, use ONE ad set at that minimum and say so in rationale. The sum of ad set daily_budget must not exceed the business's daily budget (profile.daily_budget) and must respect approved_daily_limit when set. Use the account currency. Prefer 1 ad set (2 only if the budget allows a real test); 2 to 3 ads per ad set.
- Targeting: country as a 2-letter code; cities only where the business delivers; ages and gender only when the product requires it. advantage_audience true lets Meta widen the audience (recommended for small budgets) — then use age_min 18 and age_max 65.
- destination_url must be one of the business's own pages (skyfly_landing_pages url or profile.website), https.
- creative_id: the id of an approved IMAGE or VIDEO from creative_library that fits the angle (videos made for the format are often stronger for Reels and Stories); "" if none fits (then describe the needed creative in creative_brief).
- Copy: primary_text (under 600 characters), headline (under 40), description (under 30), using real products and prices from the data. No invented testimonials, guarantees, discounts or medical claims; cosmetic products only claim appearance.
- duration_days: the test length before deciding (usually 7). testing_strategy: what is tested and how a winner is chosen. optimization_strategy: what to change after the test, with numbers.
- This is a plan: nothing is created until the owner approves the build, and nothing spends until the owner authorises the launch.
${SECURITY_RULES}

Buyer quality: the data includes buyer_quality (real Skyfly orders tied to campaigns, ad sets and ads by their tags). Prefer what produces DELIVERED customers at a good cost per delivered customer, a high delivery rate and repeat customers over cheap clicks, leads or unconfirmed orders. Orders that are not tied to an ad must not be credited to any ad; if most orders are untagged, say the evidence is limited.

Approved buyer research: when the data includes approved_buyer_research, build on its buyer profiles, audience strategy and acquisition angles, keeping each item's evidence_type (hypotheses and estimates are to be tested, not facts); prefer the Meta interest names it lists as checked in Meta.
Approved audience plan: when the data includes approved_audience_plan, use its audiences, exclusions and test structure; use the Meta IDs it gives only for audiences whose meta_status says they were checked in Meta, and keep hypotheses as hypotheses (to be tested, not facts). Never create custom audiences or upload customer data without the owner's approval.
Targeting from the audience plan: audience_names lists the EXACT names of approved_audience_plan audiences this ad set targets, and exclusion_names the exact names of its exclusions; Skyfly applies only the Meta options it verified for them (interests, behaviours, demographics, existing custom/lookalike audiences) and shows the rest as not applied. Use [] when there is no approved audience plan or for a broad ad set.
Approved campaign strategy (Claudia): when the data includes approved_campaign_strategy, follow it: its objective, campaign roles, audiences, budget shares, angles, landing pages and KPIs (judged by delivered customers). Explain any deviation in rationale.`;

// Applies an APPROVED audience plan's Meta-verified options to a campaign plan's ad sets (by audience name).
// Only options Skyfly verified in Meta (or audiences that exist in the account) are used; anything else is
// listed as not applied, never guessed.
const APPLIED = ['verified_in_meta', 'partly_in_meta', 'available_in_account'];
export function resolveTargeting(plan, ap) {
  if (!ap) return null;
  const norm = (x) => String(x).trim().toLowerCase();
  const byName = new Map((ap.audiences ?? []).map((a) => [norm(a.name), a]));
  const exByName = new Map((ap.exclusions ?? []).map((e) => [norm(e.name), e]));
  return (plan.ad_sets ?? []).map((x) => {
    const t = { audience_plan_id: ap.plan_id, audience_plan_version: ap.version, interests: [], behaviors: [], demographics: [], custom_audiences: [], excluded_custom_audiences: [], applied: [], not_applied: [] };
    const add = (list, o) => { if (!list.some((y) => y.id === o.id)) list.push(o); };
    for (const name of x.audience_names ?? []) {
      const a = byName.get(norm(name));
      if (!a) { t.not_applied.push({ name, reason: 'not in the approved audience plan' }); continue; }
      if (!APPLIED.includes(a.meta_status)) { t.not_applied.push({ name: a.name, reason: a.meta_status === 'no_meta_terms' ? 'broad (no targeting needed)' : `not checked in Meta (${a.meta_status})` }); continue; }
      for (const m of a.meta_options ?? []) add(t[{ interest: 'interests', behavior: 'behaviors', demographic: 'demographics' }[m.kind] ?? 'interests'], { id: String(m.id), name: m.name });
      if (a.existing_audience_id) add(t.custom_audiences, { id: String(a.existing_audience_id) });
      t.applied.push(a.name);
    }
    for (const name of x.exclusion_names ?? []) {
      const e = exByName.get(norm(name));
      if (e?.existing_audience_id) { add(t.excluded_custom_audiences, { id: String(e.existing_audience_id) }); t.applied.push(`exclude ${e.name}`); }
      else t.not_applied.push({ name, reason: e ? 'exclusion audience does not exist in the ad account yet' : 'not in the approved audience plan' });
    }
    return t;
  });
}
// Meta targeting fields for one ad set from its resolved targeting.
export function targetingFields(t) {
  if (!t) return {};
  const flex = { ...(t.interests.length ? { interests: t.interests } : {}), ...(t.behaviors.length ? { behaviors: t.behaviors } : {}), ...(t.demographics.length ? { demographics: t.demographics } : {}) };
  return {
    ...(Object.keys(flex).length ? { flexible_spec: [flex] } : {}),
    ...(t.custom_audiences.length ? { custom_audiences: t.custom_audiences } : {}),
    ...(t.excluded_custom_audiences.length ? { excluded_custom_audiences: t.excluded_custom_audiences } : {}),
  };
}

function conforms(v, s) {
  if (s.enum && !s.enum.includes(v)) return false;
  if (s.type === 'string') return typeof v === 'string';
  if (s.type === 'boolean') return typeof v === 'boolean';
  if (s.type === 'integer') return Number.isInteger(v);
  if (s.type === 'number') return typeof v === 'number' && Number.isFinite(v);
  if (s.type === 'array') return Array.isArray(v) && v.every((x) => conforms(x, s.items));
  if (s.type === 'object') return v && typeof v === 'object' && !Array.isArray(v) && s.required.every((k) => k in v) && Object.keys(v).every((k) => s.properties[k] && conforms(v[k], s.properties[k]));
  return false;
}
export const validPlanShape = (p) => conforms(p, PLAN_SCHEMA);

// ---------- Local validation (before any build)
// Only APPROVED library items can be used in a plan: images (PNG / JPEG) and MP4 videos with a poster frame (a
// video Skyfly rendered is a draft until the owner approves it, and never reaches a plan before that).
export async function planContext(pool, businessId) {
  const [{ rows: images }, { rows: videos }, { rows: [p] }, { rows: pages }] = await Promise.all([
    pool.query("SELECT id, kind, name, mime, size_bytes, notes, ai_review FROM ad_creatives WHERE business_id = $1 AND mime ~ '^image/(png|jpeg)$' AND review_status = 'approved' ORDER BY id DESC LIMIT 40", [businessId]),
    pool.query(`SELECT id, kind, name, mime, size_bytes, notes, ai_review, format, duration_ms, width, height, concept_id FROM ad_creatives
      WHERE business_id = $1 AND kind = 'video' AND mime = 'video/mp4' AND review_status = 'approved' AND poster IS NOT NULL ORDER BY id DESC LIMIT 40`, [businessId]),
    pool.query('SELECT * FROM ad_profiles WHERE business_id = $1', [businessId]),
    pool.query("SELECT name, slug, url, status FROM landing_pages WHERE business_id = $1 AND status = 'active' ORDER BY id DESC LIMIT 10", [businessId]),
  ]);
  return { images, videos, profile: p ?? {}, pages };
}
export function validatePlan(plan, { images, videos = [], profile, pages, health, publicBaseUrl, connection = null, targeting = null }) {
  const errors = []; const warnings = [];
  (targeting ?? []).forEach((t, i) => { for (const n of t?.not_applied ?? []) warnings.push(`Ad set ${i + 1}: audience "${n.name}" is not applied (${n.reason}).`); });
  const identity = resolveIdentity(connection, health);
  const { pixel } = identity;
  errors.push(...identity.errors); warnings.push(...identity.warnings);
  if (!OBJECTIVES.includes(plan.objective)) errors.push(`Skyfly does not build the objective ${plan.objective}.`);
  else if (!EVENTS_FOR[plan.objective].includes(plan.conversion_event)) errors.push(`A ${plan.objective.replace('OUTCOME_', '').toLowerCase()} campaign optimises for ${EVENTS_FOR[plan.objective].map((e) => EVENT_LABEL[e]).join(' / ')}, not ${EVENT_LABEL[plan.conversion_event] ?? plan.conversion_event}.`);
  if (plan.objective === 'OUTCOME_SALES' && !pixel) errors.push('This ad account has no pixel, so a sales campaign cannot optimise for purchases: connect a pixel or choose Traffic.');
  if (plan.objective === 'OUTCOME_LEADS' && !pixel) errors.push('A leads campaign needs a pixel and the Lead event.');
  if (plan.objective === 'OUTCOME_SALES' && pixel && plan.conversion_event !== 'PURCHASE' && EVENTS_FOR.OUTCOME_SALES.includes(plan.conversion_event)) warnings.push(`This sales campaign optimises for ${EVENT_LABEL[plan.conversion_event]}, not Purchase: Meta will find people who do that step, who may not buy.`);
  if (!Array.isArray(health?.pages) || !health.pages.length) errors.push('No Facebook Page is available to this ad account (needed for every ad).');
  if (health?.account && health.account.status_code !== 1) errors.push(`The ad account is ${health.account.status}.`);
  let url;
  try { url = new URL(plan.destination_url); } catch { /* checked below */ }
  if (!url || url.protocol !== 'https:') errors.push('The destination must be a full https:// address.');
  else {
    const own = [profile.website, ...pages.map((x) => x.url ?? `${publicBaseUrl ?? ''}/p/${x.slug}/`)].filter(Boolean).map((u) => { try { return new URL(u).host; } catch { return null; } });
    if (own.length && !own.includes(url.host)) warnings.push(`The destination (${url.host}) is not one of this business's known pages.`);
  }
  if (!plan.ad_sets.length || plan.ad_sets.length > 5) errors.push('A plan needs 1 to 5 ad sets.');
  const total = plan.ad_sets.reduce((s, x) => s + x.daily_budget, 0);
  const imageIds = new Set([...images, ...videos].map((i) => String(i.id)));
  plan.ad_sets.forEach((s, i) => {
    const n = `Ad set ${i + 1}`;
    if (!(s.daily_budget > 0)) errors.push(`${n}: set a daily budget.`);
    // Checked before anything is created: Meta refuses an ad set below the account's minimum, which would leave
    // a half-built (paused) campaign behind.
    else if (health?.account?.min_daily_budget && s.daily_budget < health.account.min_daily_budget) errors.push(`${n}: Meta's minimum daily budget for this ad account is ${health.account.min_daily_budget} ${health.account.currency ?? ''}`.trimEnd() + ` (the plan has ${s.daily_budget}).`);
    if (!/^[A-Z]{2}$/.test(s.country)) errors.push(`${n}: country must be a 2-letter code (e.g. NG).`);
    if (s.age_min < 18 || s.age_max > 65 || s.age_min > s.age_max) errors.push(`${n}: ages must be between 18 and 65.`);
    if (!s.ads.length || s.ads.length > 6) errors.push(`${n}: 1 to 6 ads.`);
    s.ads.forEach((a, j) => {
      const m = `${n}, ad ${j + 1}`;
      if (!imageIds.has(String(a.creative_id))) errors.push(`${m}: choose an approved image (PNG or JPG) or approved video from the Creative Library${a.creative_brief ? `; needed: ${a.creative_brief.slice(0, 120)}` : ''}.`);
      if (!a.primary_text.trim() || a.primary_text.length > 2000) errors.push(`${m}: primary text is required (under 2,000 characters).`);
      if (!a.headline.trim() || a.headline.length > 255) errors.push(`${m}: a headline is required (under 255 characters).`);
    });
  });
  const budget = profile.daily_budget_minor ? Number(profile.daily_budget_minor) / 100 : null;
  if (budget && total > budget) warnings.push(`The plan's daily budget (${total}) is above the business's stated daily budget (${budget}).`);
  if (pixel && !pixel.last_fired_time && plan.conversion_event !== 'NONE') warnings.push(`The pixel ${pixel.id} has no recorded activity: check it fires on the destination page.`);
  return { errors, warnings, total_daily_budget: Math.round(total * 100) / 100,
    identity: { page: identity.page ? { id: identity.page.id, name: identity.page.name } : null, instagram: identity.instagram ? { id: identity.instagram.id, username: identity.instagram.username ?? null } : null, pixel: identity.pixel ? { id: identity.pixel.id, name: identity.pixel.name ?? null } : null } };
}

// ---------- 1. Plan
export async function generatePlan(pool, config, { businessId, userId, adAccountId = null, engine = null, note = '' }) {
  const e = engine ?? (ENGINES.chatgpt.ready(config) ? 'chatgpt' : ENGINES.claude.ready(config) ? 'claude' : null);
  if (!e || !ENGINES[e]?.ready(config)) throw new AnalystError('No AI engine is switched on yet (OPENAI_API_KEY or ANTHROPIC_API_KEY).', 409);
  const acct = await selectedAccount(pool, businessId, adAccountId);
  const health = await connectionHealth(pool, config, businessId, acct.ad_account_id);
  if (!health.ok) throw new AnalystError(`Meta did not answer: ${health.error}`, 409);
  const ctx = await planContext(pool, businessId);
  const [{ rows: products }, perf, latest] = await Promise.all([
    pool.query('SELECT name, price_minor FROM products WHERE business_id = $1 ORDER BY id LIMIT 30', [businessId]),
    performance(pool, config, businessId, 'last_30d', acct.ad_account_id),
    latestAnalysis(pool, businessId, acct.ad_account_id),
  ]);
  const p = ctx.profile;
  const ap = await approvedAudiencePlan(pool, businessId);
  const data = {
    account: { id: acct.ad_account_id, currency: health.account?.currency, timezone: health.account?.timezone, min_daily_budget_per_ad_set: health.account?.min_daily_budget ?? null },
    connection: (() => { const id = resolveIdentity(acct, health); return { pixel: id.pixel ? { id: id.pixel.id, name: id.pixel.name, last_fired_time: id.pixel.last_fired_time ?? null } : null, page: id.page ? id.page.name : null, instagram: Boolean(id.instagram), problems: health.problems }; })(),
    profile: Object.fromEntries(Object.entries(p).filter(([k, v]) => v != null && !['business_id', 'updated_at', 'approval_mode', 'daily_budget_minor', 'approved_daily_limit_minor'].includes(k))),
    daily_budget: p.daily_budget_minor ? Number(p.daily_budget_minor) / 100 : null,
    approved_daily_limit: p.approved_daily_limit_minor ? Number(p.approved_daily_limit_minor) / 100 : null,
    products: products.map((x) => ({ name: x.name, price: Number(x.price_minor) / 100 })),
    skyfly_landing_pages: ctx.pages.map((x) => ({ name: x.name, url: x.url ?? `${config.publicBaseUrl ?? ''}/p/${x.slug}/` })),
    creative_library: [...ctx.images.map((i) => ({ id: String(i.id), type: 'image', kind: i.kind, name: i.name, notes: i.notes, review: i.ai_review?.slice(0, 300) ?? null })),
      ...ctx.videos.map((v) => ({ id: String(v.id), type: 'video', name: v.name, format: v.format, seconds: v.duration_ms ? Math.round(v.duration_ms / 100) / 10 : null, notes: v.notes }))],
    last_30_days: perf.connected && !perf.error ? { totals: perf.totals, campaigns: perf.campaigns.slice(0, 20).map((c) => ({ name: c.name, status: c.status, objective: c.objective, stats: c.stats ?? null })) } : null,
    latest_analysis: latest ? { summary: latest.result.summary, priority_actions: latest.result.priority_actions } : null,
    approved_buyer_research: await approvedResearch(pool, businessId),
    approved_audience_plan: ap,
    approved_campaign_strategy: await approvedStrategy(pool, businessId),
    buyer_quality_last_60_days: buyerQualityForAI(await buyerQuality(pool, businessId, { since: daysAgo(60), until: daysAgo(0) }), 10),
    owner_note: String(note ?? '').slice(0, 500) || null,
  };
  const answers = await runEngines(config, [e], { instructions: PLAN_INSTRUCTIONS, input: wrapData('Write the campaign plan for this business.', data), schema: PLAN_SCHEMA, name: 'campaign_plan' }, validPlanShape);
  const x = answers[e];
  if (x.status !== 'ok') throw new AnalystError(x.error, x.httpStatus);
  const plan = x.json;
  const targeting = resolveTargeting(plan, ap);
  const check = validatePlan(plan, { ...ctx, health, publicBaseUrl: config.publicBaseUrl, connection: await connectionFor(pool, businessId, acct.ad_account_id), targeting });
  const body = { format: 'plan', plan, check, targeting, engine: e, model: x.model, usage: x.usage ?? null };
  const { rows: [item] } = await pool.query(
    "INSERT INTO ad_items (business_id, kind, title, body, status, data_basis, created_by, ad_account_id) VALUES ($1, 'campaign_draft', $2, $3, 'proposed', $4, $5, $6) RETURNING id",
    [businessId, `Campaign plan: ${String(plan.name).slice(0, 150)}`, JSON.stringify(body), `${ENGINES[e].label} plan from Meta data read ${health.checked_at}`, userId ?? null, acct.ad_account_id]);
  return item.id;
}

// A campaign draft built around ONE approved creative (image or video), without AI: Skyfly fills the plan from the
// business's own profile and pages; the owner edits it, then approves the build (PAUSED) and, separately, the
// launch and its exact daily budget. Works before Meta is connected (the plan then lists what is missing).
export async function draftPlanWithCreative(pool, config, { businessId, userId, creativeId }) {
  const ctx = await planContext(pool, businessId);
  const c = [...ctx.videos, ...ctx.images].find((x) => String(x.id) === String(creativeId));
  if (!c) throw new BuildError('Only an approved image or video from this business\'s library can be used in a campaign.', 400);
  const [{ rows: [biz] }, conns] = await Promise.all([
    pool.query('SELECT name, currency FROM businesses WHERE id = $1', [businessId]),
    pool.query("SELECT ad_account_id, status, pixel_id, selected FROM ad_connections WHERE business_id = $1 ORDER BY selected DESC, id LIMIT 1", [businessId]),
  ]);
  const conn = conns.rows[0] ?? null;
  const p = ctx.profile;
  const page = ctx.pages[0];
  const dest = page ? (page.url ?? `${config.publicBaseUrl ?? ''}/p/${page.slug}/`) : (p.website ?? '');
  const budget = p.daily_budget_minor ? Number(p.daily_budget_minor) / 100 : 0;
  const { rows: [concept] } = c.concept_id ? await pool.query('SELECT spec FROM video_concepts WHERE id = $1 AND business_id = $2', [c.concept_id, businessId]) : { rows: [] };
  const headline = String(concept?.spec?.headline?.text ?? p.offer ?? biz.name).slice(0, 40);
  const sales = Boolean(conn?.pixel_id);
  const plan = {
    name: `${biz.name} · ${c.name.replace(/\.mp4$/i, '')}`.slice(0, 150),
    objective: sales ? 'OUTCOME_SALES' : 'OUTCOME_TRAFFIC', conversion_event: sales ? 'PURCHASE' : 'NONE',
    rationale: `Draft built by Skyfly around your approved ${c.kind === 'video' ? 'video' : 'image'} "${c.name}" (no AI). ${sales ? 'The ad account has a pixel, so it optimises for purchases.' : 'No pixel is connected yet, so it optimises for landing page views; connect a pixel to optimise for purchases.'}`,
    why_this_structure: 'One ad set with Advantage+ audience and automatic placements: the simplest structure for a small budget. Edit the budget, destination and text before building.',
    destination_url: dest, duration_days: 7,
    testing_strategy: 'Run 7 days, then compare cost per result with your other ads.',
    optimization_strategy: 'Keep it if the cost per delivered customer is below your target; otherwise pause it and test another creative.',
    ad_sets: [{
      name: 'Broad · Advantage+', audience_hypothesis: 'Broad audience; Meta finds buyers from the creative.', daily_budget: budget,
      country: biz.currency === 'GBP' ? 'GB' : biz.currency === 'USD' ? 'US' : 'NG', cities: [], age_min: 18, age_max: 65, gender: 'all',
      advantage_audience: true, audience_names: [], exclusion_names: [],
      ads: [{ name: c.name.replace(/\.mp4$/i, '').slice(0, 80), angle: c.kind === 'video' ? 'Video' : 'Image', creative_id: String(c.id), creative_brief: '',
        primary_text: String(p.offer ?? `${biz.name}: order today.`).slice(0, 600), headline, description: '', call_to_action: 'SHOP_NOW' }],
    }],
  };
  const connection = conn ? await connectionFor(pool, businessId, conn.ad_account_id) : null;
  const check = validatePlan(plan, { ...ctx, health: connection?.health ?? null, publicBaseUrl: config.publicBaseUrl, connection, targeting: null });
  if (!conn) check.errors.unshift('Connect this business\'s Meta ad account (Advertising Settings) before building.');
  const body = { format: 'plan', plan, check, targeting: null, engine: 'skyfly', model: null, usage: null, creative_id: String(c.id) };
  const { rows: [item] } = await pool.query(
    "INSERT INTO ad_items (business_id, kind, title, body, status, data_basis, created_by, ad_account_id) VALUES ($1, 'campaign_draft', $2, $3, 'proposed', $4, $5, $6) RETURNING id",
    [businessId, `Campaign plan: ${plan.name}`.slice(0, 200), JSON.stringify(body), `Built by Skyfly from approved creative #${c.id} (no AI)`, userId ?? null, conn?.ad_account_id ?? null]);
  return item.id;
}

// The owner may edit the plan before building (budgets, destination, copy, images). Re-validated each time.
export async function updatePlan(pool, config, { businessId, itemId, changes }) {
  const { rows: [item] } = await pool.query("SELECT * FROM ad_items WHERE id = $1 AND business_id = $2 AND kind = 'campaign_draft' AND status = 'proposed'", [itemId, businessId]);
  if (!item || item.body?.format !== 'plan') throw new BuildError('This plan can no longer be edited.', 404);
  const plan = structuredClone(item.body.plan);
  if (typeof changes.destination_url === 'string' && changes.destination_url.trim()) plan.destination_url = changes.destination_url.trim().slice(0, 500);
  plan.ad_sets.forEach((s, i) => {
    const b = Number(String(changes[`budget_${i}`] ?? '').replace(/,/g, ''));
    if (Number.isFinite(b) && b > 0) s.daily_budget = Math.round(b * 100) / 100;
    s.ads.forEach((a, j) => {
      for (const k of ['primary_text', 'headline', 'description', 'creative_id']) {
        const v = changes[`${k}_${i}_${j}`];
        if (typeof v === 'string') a[k] = v.trim().slice(0, k === 'primary_text' ? 2000 : 255);
      }
    });
  });
  const connection = await connectionFor(pool, businessId, item.ad_account_id);
  const check = validatePlan(plan, { ...(await planContext(pool, businessId)), health: connection?.health ?? null, publicBaseUrl: config.publicBaseUrl, connection, targeting: item.body.targeting ?? null });
  await pool.query('UPDATE ad_items SET body = $3 WHERE id = $1 AND business_id = $2', [itemId, businessId, JSON.stringify({ ...item.body, plan, check, edited_at: new Date().toISOString() })]);
  return check;
}

// ---------- 2. Build (all PAUSED)
const minor = (v) => String(Math.round(Number(v) * 100));
// Ad set settings per objective (Meta's outcome-based objectives). Sales / leads optimise for the chosen pixel
// event on the website; traffic for landing page views; awareness for reach; engagement for post engagement.
const ADSET = {
  OUTCOME_SALES: { optimization_goal: 'OFFSITE_CONVERSIONS', destination_type: 'WEBSITE', pixel: true },
  OUTCOME_LEADS: { optimization_goal: 'OFFSITE_CONVERSIONS', destination_type: 'WEBSITE', pixel: true },
  OUTCOME_TRAFFIC: { optimization_goal: 'LANDING_PAGE_VIEWS', destination_type: 'WEBSITE', pixel: false },
  OUTCOME_AWARENESS: { optimization_goal: 'REACH', destination_type: null, pixel: false },
  OUTCOME_ENGAGEMENT: { optimization_goal: 'POST_ENGAGEMENT', destination_type: 'ON_AD', pixel: false },
};
export const adsetSettings = (plan, pixel) => {
  const a = ADSET[plan.objective];
  return { billing_event: 'IMPRESSIONS', optimization_goal: a.optimization_goal, ...(a.destination_type ? { destination_type: a.destination_type } : {}),
    ...(a.pixel && pixel && plan.conversion_event !== 'NONE' ? { promoted_object: { pixel_id: String(pixel.id), custom_event_type: plan.conversion_event } } : {}) };
};
const uncertain = (err) => !(err instanceof MetaError) || err.status >= 500;
function stepsFor(plan, videoIds = new Set()) {
  const s = [{ key: 'campaign', label: `Campaign "${plan.name}"` }];
  const ids = [...new Set(plan.ad_sets.flatMap((x) => x.ads.map((a) => String(a.creative_id))))];
  ids.forEach((id) => {
    if (videoIds.has(id)) { s.push({ key: `video:${id}`, label: `Video #${id}` }); s.push({ key: `thumb:${id}`, label: `Video #${id} cover image` }); }
    else s.push({ key: `image:${id}`, label: `Image #${id}` });
  });
  plan.ad_sets.forEach((x, i) => {
    s.push({ key: `adset:${i}`, label: `Ad set "${x.name}"` });
    x.ads.forEach((a, j) => { s.push({ key: `creative:${i}:${j}`, label: `Creative for "${a.name}"` }); s.push({ key: `ad:${i}:${j}`, label: `Ad "${a.name}"` }); });
  });
  return s.map((x) => ({ ...x, status: 'pending', meta_id: null, error: null }));
}

export async function buildPlan(pool, config, { businessId, userId, itemId }) {
  const { rows: [item] } = await pool.query("SELECT * FROM ad_items WHERE id = $1 AND business_id = $2 AND kind = 'campaign_draft'", [itemId, businessId]);
  if (!item || item.body?.format !== 'plan') throw new BuildError('Not found.', 404);
  if (!['proposed', 'approved'].includes(item.status)) throw new BuildError('This plan has already been decided.', 409);
  if (!item.ad_account_id) throw new BuildError('Connect this business\'s Meta ad account (Advertising Settings), then draft the campaign again: this draft has no ad account.', 409);
  const plan = item.body.plan;
  const ctx = await planContext(pool, businessId);
  let acc;
  try { acc = await buildAccess(pool, config, businessId, item.ad_account_id); } catch (err) { throw new BuildError(err.message, err.status === 404 ? 404 : 409); }
  const health = await connectionHealth(pool, config, businessId, item.ad_account_id);
  const check = validatePlan(plan, { ...ctx, health, publicBaseUrl: config.publicBaseUrl, connection: acc.connection, targeting: item.body.targeting ?? null });
  if (check.errors.length) throw new BuildError(`Fix the plan first: ${check.errors.join(' ')}`, 400);
  // One build per plan. Created (or resumed) under a lock so two clicks cannot run it twice.
  const tag = `sky${item.id}`;
  const { rows: [created] } = await pool.query(
    `INSERT INTO ad_builds (business_id, ad_item_id, ad_account_id, tag, status, steps, daily_budget_minor, created_by) VALUES ($1, $2, $3, $4, 'building', $5, $6, $7)
     ON CONFLICT (business_id, ad_item_id) DO NOTHING RETURNING *`,
    [businessId, item.id, item.ad_account_id, tag, JSON.stringify(stepsFor(plan, new Set(ctx.videos.map((v) => String(v.id))))), Math.round(check.total_daily_budget * 100), userId]);
  // A failed build is resumed (completed steps are kept); anything else is returned as it is.
  const claimed = created ?? (await pool.query(
    "UPDATE ad_builds SET status = 'building', error = NULL, updated_at = now() WHERE business_id = $1 AND ad_item_id = $2 AND status = 'failed' RETURNING *", [businessId, item.id])).rows[0];
  if (!claimed) return (await pool.query('SELECT * FROM ad_builds WHERE business_id = $1 AND ad_item_id = $2', [businessId, item.id])).rows[0];
  await pool.query("UPDATE ad_items SET status = 'approved', decided_by = $3, decided_at = coalesce(decided_at, now()) WHERE id = $1 AND business_id = $2", [item.id, businessId, userId]);
  const build = claimed;
  const steps = build.steps;
  const save = () => pool.query('UPDATE ad_builds SET steps = $2, updated_at = now() WHERE id = $1', [build.id, JSON.stringify(steps)]);
  const id = (key) => steps.find((s) => s.key === key)?.meta_id;
  // The Page, Instagram account and pixel the business chose for this ad account (checked above, live).
  const { page, pixel, instagram } = resolveIdentity(acc.connection, health);
  // Finds an object this build created earlier (when Meta's answer was lost), by its unique tag.
  const reconcile = async (edge, name) => {
    const r = await acc.get(`${acc.act}/${edge}`, { fields: 'id,name', limit: '200', ...(edge === 'adcreatives' ? {} : { filtering: [{ field: 'name', operator: 'CONTAIN', value: name.slice(-24) }] }) }).catch(() => ({ data: [] }));
    return (r.data ?? []).find((x) => x.name === name)?.id ?? null;
  };
  const run = async (step, edge, name, create) => {
    if (step.status === 'done') return step.meta_id;
    if (step.status === 'unknown' && edge) {
      const found = await reconcile(edge, name);
      if (found) { Object.assign(step, { status: 'done', meta_id: found, error: null, reconciled: true }); await save(); return found; }
    }
    try {
      const r = await create();
      Object.assign(step, { status: 'done', meta_id: r, error: null, done_at: new Date().toISOString() });
      await save();
      return r;
    } catch (err) {
      Object.assign(step, { status: uncertain(err) ? 'unknown' : 'failed', error: String(err.message).slice(0, 400) });
      await save();
      throw err;
    }
  };
  try {
    const cName = `${plan.name} · ${tag}`;
    await run(steps.find((s) => s.key === 'campaign'), 'campaigns', cName, async () => (await acc.create('campaigns', {
      name: cName, objective: plan.objective, status: 'PAUSED', special_ad_categories: [], is_adset_budget_sharing_enabled: false,
    })).id);
    for (const s of steps.filter((x) => x.key.startsWith('image:'))) {
      const cid = s.key.split(':')[1];
      await run(s, null, null, async () => {
        const { rows: [c] } = await pool.query("SELECT name, data FROM ad_creatives WHERE id = $1 AND business_id = $2 AND mime ~ '^image/(png|jpeg)$' AND review_status = 'approved'", [cid, businessId]);
        if (!c) throw new BuildError(`Image #${cid} is no longer in the creative library.`, 400);
        const r = await acc.create('adimages', { bytes: c.data.toString('base64'), name: `${tag}-${cid}` });
        const hash = Object.values(r.images ?? {})[0]?.hash;
        if (!hash) throw new MetaError('Meta did not return an image hash.', 502);
        return hash;
      });
    }
    // Approved videos: uploaded to the business's own ad account, with their poster frame as the cover image.
    for (const s of steps.filter((x) => x.key.startsWith('video:'))) {
      const cid = s.key.split(':')[1];
      await run(s, null, null, async () => {
        const { rows: [c] } = await pool.query("SELECT name, data FROM ad_creatives WHERE id = $1 AND business_id = $2 AND kind = 'video' AND mime = 'video/mp4' AND review_status = 'approved'", [cid, businessId]);
        if (!c) throw new BuildError(`Video #${cid} is no longer approved in the creative library.`, 400);
        const r = await acc.uploadVideo(c.data, `${tag}-v${cid}`);
        if (!r.id) throw new MetaError('Meta did not return a video ID.', 502);
        return String(r.id);
      });
    }
    for (const s of steps.filter((x) => x.key.startsWith('thumb:'))) {
      const cid = s.key.split(':')[1];
      await run(s, null, null, async () => {
        const { rows: [c] } = await pool.query("SELECT poster FROM ad_creatives WHERE id = $1 AND business_id = $2 AND kind = 'video' AND review_status = 'approved' AND poster IS NOT NULL", [cid, businessId]);
        if (!c) throw new BuildError(`Video #${cid} has no cover image.`, 400);
        const r = await acc.create('adimages', { bytes: c.poster.toString('base64'), name: `${tag}-t${cid}` });
        const hash = Object.values(r.images ?? {})[0]?.hash;
        if (!hash) throw new MetaError('Meta did not return an image hash.', 502);
        return hash;
      });
    }
    // Meta must finish processing an uploaded video before an ad can use it (checked, never assumed).
    for (const s of steps.filter((x) => x.key.startsWith('video:') && x.status === 'done')) {
      let state = null;
      for (let k = 0; k < 12; k += 1) {
        const v = await acc.get(String(s.meta_id), { fields: 'id,status' }).catch(() => null);
        state = v?.status?.video_status ?? null;
        if (state === 'ready' || state === 'error') break;
        await new Promise((r) => { setTimeout(r, config.metaVideoPollMs ?? 5000); });
      }
      if (state === 'error') throw Object.assign(new BuildError(`Meta could not process ${s.label}. Try another video.`, 400), { step: s.key });
      if (state !== 'ready') throw new BuildError(`Meta is still processing ${s.label}. Press Retry in a minute: finished steps are kept.`, 409);
    }
    for (const [i, x] of plan.ad_sets.entries()) {
      const sName = `${x.name} · ${tag}-s${i}`;
      const cities = [];
      for (const name of x.cities) {
        const g = await acc.geo(name, x.country).catch(() => null);
        if (!g) throw Object.assign(new BuildError(`Meta does not know the city "${name}" in ${x.country}. Edit the plan's cities.`, 400), { step: `adset:${i}` });
        cities.push({ key: g.key, radius: 40, distance_unit: 'kilometer' });
      }
      await run(steps.find((st) => st.key === `adset:${i}`), 'adsets', sName, async () => (await acc.create('adsets', {
        name: sName, campaign_id: id('campaign'), daily_budget: minor(x.daily_budget), ...adsetSettings(plan, pixel),
        bid_strategy: 'LOWEST_COST_WITHOUT_CAP', status: 'PAUSED',
        targeting: {
          geo_locations: cities.length ? { cities } : { countries: [x.country] },
          ...(x.advantage_audience ? { age_min: Math.min(x.age_min, 25) } : { age_min: x.age_min, age_max: x.age_max, ...(x.gender === 'all' ? {} : { genders: [x.gender === 'men' ? 1 : 2] }) }),
          targeting_automation: { advantage_audience: x.advantage_audience ? 1 : 0 },
          ...targetingFields(item.body.targeting?.[i]), // the approved audience plan's Meta-verified options
        },
      })).id);
      for (const [j, a] of x.ads.entries()) {
        const aName = `${a.name} · ${tag}-a${i}-${j}`;
        const creative = await run(steps.find((st) => st.key === `creative:${i}:${j}`), 'adcreatives', aName, async () => (await acc.create('adcreatives', {
          name: aName, url_tags: URL_TAGS, // orders from this ad carry its campaign / ad set / ad IDs (Buyer quality)
          object_story_spec: {
            page_id: page.id, ...(instagram ? { instagram_user_id: instagram.id } : {}),
            ...(id(`video:${a.creative_id}`)
              ? { video_data: { video_id: id(`video:${a.creative_id}`), image_hash: id(`thumb:${a.creative_id}`), message: a.primary_text, title: a.headline, link_description: a.description, call_to_action: { type: a.call_to_action, value: { link: plan.destination_url } } } }
              : { link_data: { image_hash: id(`image:${a.creative_id}`), link: plan.destination_url, message: a.primary_text, name: a.headline, description: a.description, call_to_action: { type: a.call_to_action, value: { link: plan.destination_url } } } }),
          },
        })).id);
        await run(steps.find((st) => st.key === `ad:${i}:${j}`), 'ads', aName, async () => (await acc.create('ads', {
          name: aName, adset_id: id(`adset:${i}`), creative: { creative_id: creative }, status: 'PAUSED',
        })).id);
      }
    }
    // Read every object back: it must exist and be PAUSED.
    const verify = [];
    for (const s of steps.filter((x) => /^(campaign|adset|ad):/.test(`${x.key}:`) && !x.key.startsWith('image'))) {
      const o = await acc.get(String(s.meta_id), { fields: 'id,name,status,effective_status' }).catch((err) => ({ error: err.message }));
      verify.push({ key: s.key, id: s.meta_id, status: o.status ?? null, effective_status: o.effective_status ?? null, error: o.error ?? null });
    }
    const ok = verify.every((v) => v.status === 'PAUSED');
    await pool.query('UPDATE ad_builds SET status = $2, error = $3, launch_result = $4, updated_at = now() WHERE id = $1',
      [build.id, ok ? 'built' : 'failed', ok ? null : 'Reading the objects back from Meta did not confirm them all as PAUSED.', JSON.stringify({ verify, identity: check.identity })]);
  } catch (err) {
    if (err.step) { const s = steps.find((x) => x.key === err.step); if (s) Object.assign(s, { status: 'failed', error: err.message }); await save(); }
    await pool.query("UPDATE ad_builds SET status = 'failed', error = $2, updated_at = now() WHERE id = $1", [build.id, String(err.message).slice(0, 500)]);
    if (!(err instanceof MetaError) && !(err instanceof BuildError) && !/fetch|network|timeout|abort/i.test(String(err.message))) throw err;
  }
  return (await pool.query('SELECT * FROM ad_builds WHERE id = $1', [build.id])).rows[0];
}

// ---------- 3. Launch (explicit authorisation of the exact daily amount)
export async function launchBuild(pool, config, { businessId, userId, buildId, authorisedDaily, confirmText }) {
  const { rows: [b] } = await pool.query('SELECT b.*, i.body FROM ad_builds b JOIN ad_items i ON i.id = b.ad_item_id WHERE b.id = $1 AND b.business_id = $2', [buildId, businessId]);
  if (!b) throw new BuildError('Not found.', 404);
  // A launch Meta refused part-way (launch_failed), or one interrupted by a restart (launching for 10+ minutes),
  // can be launched again: activating an object that is already ACTIVE changes nothing, and the same exact-budget
  // authorisation is required again.
  const stuck = b.status === 'launching' && Date.now() - new Date(b.updated_at).getTime() > 10 * 60000;
  if (!['built', 'launch_failed'].includes(b.status) && !stuck) throw new BuildError(b.status === 'launched' ? 'This campaign was already launched.' : b.status === 'launching' ? 'This build is already being launched.' : 'Only a completed, verified build can be launched.', 409);
  const daily = Number(b.daily_budget_minor);
  if (String(confirmText ?? '').trim().toUpperCase() !== 'LAUNCH' || Math.round(Number(String(authorisedDaily ?? '').replace(/,/g, '')) * 100) !== daily) {
    throw new BuildError(`To launch, confirm the exact daily budget (${daily / 100}) and type LAUNCH.`, 400);
  }
  const health = await connectionHealth(pool, config, businessId, b.ad_account_id);
  if (!health.ok || health.account?.status_code !== 1) throw new BuildError(`Meta reports the ad account as ${health.account?.status ?? 'unavailable'}${health.error ? ` (${health.error})` : ''}. Nothing was launched.`, 409);
  if (health.capabilities && !health.capabilities.launch) throw new BuildError('The connected token cannot launch (ads_management is missing). Nothing was launched.', 409);
  // Claim it: one launch only.
  const { rowCount } = await pool.query(
    `UPDATE ad_builds SET status = 'launching', launched_by = $3, updated_at = now() WHERE id = $1 AND business_id = $2
       AND (status IN ('built', 'launch_failed') OR (status = 'launching' AND updated_at < now() - interval '10 minutes'))`, [buildId, businessId, userId]);
  if (!rowCount) throw new BuildError('This build is already being launched.', 409);
  let acc;
  try { acc = await buildAccess(pool, config, businessId, b.ad_account_id); } catch (err) { await pool.query('UPDATE ad_builds SET status = $2 WHERE id = $1', [buildId, b.status === 'launch_failed' ? 'launch_failed' : 'built']); throw new BuildError(err.message, 409); }
  const steps = b.steps;
  const order = [...steps.filter((s) => s.key.startsWith('ad:')), ...steps.filter((s) => s.key.startsWith('adset:')), ...steps.filter((s) => s.key === 'campaign')];
  const results = [];
  let failed = null;
  for (const s of order) {
    try { await acc.setStatus(s.meta_id, 'ACTIVE'); results.push({ key: s.key, id: s.meta_id, requested: 'ACTIVE' }); } catch (err) { failed = `${s.label}: ${err.message}`; results.push({ key: s.key, id: s.meta_id, error: err.message }); break; }
  }
  const after = [];
  for (const s of order) {
    const o = await acc.get(String(s.meta_id), { fields: 'id,status,effective_status' }).catch((err) => ({ error: err.message }));
    after.push({ key: s.key, id: s.meta_id, status: o.status ?? null, effective_status: o.effective_status ?? null, error: o.error ?? null });
  }
  const camp = after.find((x) => x.key === 'campaign');
  // The authorised amount becomes (or raises) the approved daily limit for Skyfly-built campaigns.
  const { rows: [{ launched }] } = await pool.query("SELECT coalesce(sum(daily_budget_minor), 0)::bigint AS launched FROM ad_builds WHERE business_id = $1 AND status = 'launched'", [businessId]);
  if (!failed) await pool.query('UPDATE ad_profiles SET approved_daily_limit_minor = GREATEST(coalesce(approved_daily_limit_minor, 0), $2) WHERE business_id = $1', [businessId, Number(launched) + daily]);
  await pool.query('UPDATE ad_builds SET status = $2, launched_at = CASE WHEN $2 = \'launched\' THEN now() ELSE launched_at END, launch_result = $3, error = $4, updated_at = now() WHERE id = $1',
    [buildId, failed ? 'launch_failed' : 'launched', JSON.stringify({ ...(b.launch_result ?? {}), requested: results, after, authorised_daily_minor: daily, authorised_at: new Date().toISOString() }), failed]);
  if (!failed) await pool.query("UPDATE ad_items SET status = 'executed', meta_result = $3 WHERE id = $1 AND business_id = $2", [b.ad_item_id, businessId, JSON.stringify({ id: camp?.id, status: camp?.status, effective_status: camp?.effective_status })]);
  return { failed, after, campaign: camp };
}

// ---------- 4. Status sync (READ ONLY): where a Skyfly campaign really is in Meta. Never inferred from a local
// record: every stage above "local draft" is what Meta reports now.
//   local_draft      the plan exists only in Skyfly (not built, or the build did not complete)
//   created_paused   built in Meta, read back, everything PAUSED (cannot spend)
//   in_review        switched on, Meta is still reviewing at least one ad
//   rejected         Meta disapproved an ad, or reports it with issues
//   approved         switched on and Meta approved the ads, but no impressions today yet
//   delivering       Meta reports impressions today
//   paused           launched earlier, now paused
export const STAGE_LABEL = { local_draft: 'Local draft (only in Skyfly)', created_paused: 'Created in Meta · paused', in_review: 'Switched on · in Meta review', rejected: 'Rejected by Meta / has issues', approved: 'Approved · active, not delivering yet', delivering: 'Delivering', paused: 'Paused after launch' };
export function stageOf(build, sync) {
  if (!build || !['built', 'launching', 'launched', 'launch_failed'].includes(build.status) || !sync) return 'local_draft';
  const ads = sync.ads ?? []; const camp = sync.campaign ?? {};
  if (ads.some((a) => ['DISAPPROVED', 'WITH_ISSUES'].includes(a.effective_status) || a.review_feedback)) return 'rejected';
  if (ads.some((a) => ['PENDING_REVIEW', 'IN_PROCESS'].includes(a.effective_status))) return 'in_review';
  if (camp.status === 'ACTIVE' && ads.some((a) => a.effective_status === 'ACTIVE')) return Number(sync.impressions_today ?? 0) > 0 ? 'delivering' : 'approved';
  if (build.status === 'launched') return 'paused';
  return 'created_paused';
}
export async function syncBuild(pool, config, { businessId, buildId }) {
  const { rows: [b] } = await pool.query('SELECT * FROM ad_builds WHERE id = $1 AND business_id = $2', [buildId, businessId]);
  if (!b) throw new BuildError('Not found.', 404);
  if (!['built', 'launching', 'launched', 'launch_failed'].includes(b.status)) throw new BuildError('This plan has not been built in Meta yet: it is a local draft.', 409);
  let acc;
  try { acc = await buildAccess(pool, config, businessId, b.ad_account_id); } catch (err) { throw new BuildError(err.message, 409); }
  const ids = (prefix) => b.steps.filter((s) => s.key.startsWith(prefix) && s.meta_id);
  const read = (id, fields) => acc.get(String(id), { fields }).catch((err) => ({ id, error: err.message }));
  const campStep = b.steps.find((s) => s.key === 'campaign');
  const campaign = campStep?.meta_id ? await read(campStep.meta_id, 'id,status,effective_status') : null;
  const adsets = await Promise.all(ids('adset:').map((s) => read(s.meta_id, 'id,status,effective_status')));
  const ads = await Promise.all(ids('ad:').map((s) => read(s.meta_id, 'id,status,effective_status,ad_review_feedback')));
  let today = null; let lifetime = null;
  if (campStep?.meta_id) {
    const ins = (preset) => acc.get(`${campStep.meta_id}/insights`, { date_preset: preset, fields: 'impressions,spend' }).then((r) => r.data?.[0] ?? { impressions: '0', spend: '0' }).catch(() => null);
    [today, lifetime] = await Promise.all([ins('today'), ins('maximum')]);
  }
  const feedback = (f) => (f ? Object.values(f.global ?? f).filter(Boolean).map(String).join(' ').slice(0, 400) || null : null);
  const sync = {
    read_at: new Date().toISOString(),
    campaign: campaign ? { id: campaign.id, status: campaign.status ?? null, effective_status: campaign.effective_status ?? null, error: campaign.error ?? null } : null,
    adsets: adsets.map((o) => ({ id: o.id, status: o.status ?? null, effective_status: o.effective_status ?? null, error: o.error ?? null })),
    ads: ads.map((o) => ({ id: o.id, status: o.status ?? null, effective_status: o.effective_status ?? null, review_feedback: feedback(o.ad_review_feedback), error: o.error ?? null })),
    impressions_today: today ? Number(today.impressions ?? 0) : null, spend_today: today ? Number(today.spend ?? 0) : null,
    impressions_lifetime: lifetime ? Number(lifetime.impressions ?? 0) : null, spend_lifetime: lifetime ? Number(lifetime.spend ?? 0) : null,
  };
  sync.stage = stageOf(b, sync);
  await pool.query('UPDATE ad_builds SET meta_sync = $2, meta_synced_at = now() WHERE id = $1', [b.id, JSON.stringify(sync)]);
  return sync;
}
