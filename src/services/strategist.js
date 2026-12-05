// Claudia, the advertising strategist inside Cloudy. Cloudy coordinates; Claudia understands the business and
// writes its campaign strategy; the Media Buyer turns an APPROVED strategy into drafts (creative briefs and a
// campaign plan that is built PAUSED) and monitors results. There is one strategist and one plan writer:
// Claudia does not build campaigns, and the Media Buyer does not invent strategy.
//
// Claudia runs on Claude when ANTHROPIC_API_KEY is set, otherwise on ChatGPT (OPENAI_API_KEY): the same engines
// and keys as the rest of the Media Buyer. No new service or paid API.
//
// 1. INSPECTION (code, no AI): products, offer, landing pages, tracking, ad accounts, campaigns, history, buyer
//    quality and the approved research / audience plan, each as ok / warning / missing / needs a connection.
// 2. STRATEGY (one AI call, strict JSON) from the inspection and the intelligence already built.
// 3. CODE CHECKS: evidence labels enforced, audiences checked against the approved audience plan, landing pages
//    against the business's own pages, readiness taken from the inspection (the AI cannot declare it ready).
// Meta is only read here. Nothing is created, launched or spent.
import { listConnections, performance, MetaError } from './metaAds.js';
import { AnalystError, ENGINES, runEngines, wrapData, SECURITY_RULES } from './analyst.js';
import { buyerQuality, buyerQualityForAI, daysAgo } from './buyerQuality.js';
import { approvedResearch } from './research.js';
import { approvedAudiencePlan } from './audiences.js';

export class StrategyError extends Error {
  constructor(message, status = 400) { super(message); this.status = status; }
}
// Claude when available, else ChatGPT; null when neither key is set.
export const claudiaEngine = (config) => (ENGINES.claude.ready(config) ? 'claude' : ENGINES.chatgpt.ready(config) ? 'chatgpt' : null);
export const claudiaReady = (config) => Boolean(claudiaEngine(config));

export const EVIDENCE = {
  buyer_quality: 'Your buyers: delivered / repeat customers from your Meta ads',
  audience_verified_in_meta: 'Audience checked in Meta (approved audience plan)',
  research_verified: 'Research (verified sources)',
  research_unverified: 'Research (not verified)',
  own_data: 'Your data (products, prices, pages, results)',
  estimate: 'Estimate: reasoned, not measured',
  hypothesis: 'Hypothesis: to be tested',
};
const OBJECTIVES = ['OUTCOME_SALES', 'OUTCOME_LEADS', 'OUTCOME_TRAFFIC', 'OUTCOME_AWARENESS', 'OUTCOME_ENGAGEMENT'];
const EVENTS = ['PURCHASE', 'INITIATED_CHECKOUT', 'ADD_TO_CART', 'CONTENT_VIEW', 'LEAD', 'NONE'];

const str = { type: 'string' }; const int = { type: 'integer' };
const strs = { type: 'array', items: str };
const en = (...v) => ({ type: 'string', enum: v });
const obj = (properties) => ({ type: 'object', additionalProperties: false, required: Object.keys(properties), properties });
const list = (items) => ({ type: 'array', items });
const ev = en(...Object.keys(EVIDENCE));
export const SCHEMA = obj({
  summary: str,
  business_understanding: obj({ offer: str, customer: str, differentiators: str, constraints: str }),
  objective: obj({ recommended: en(...OBJECTIVES), conversion_event: en(...EVENTS), why: str }),
  target_segments: list(obj({ name: str, audience_plan_audience: str, why: str, evidence_type: ev, evidence_basis: str, confidence: en('high', 'medium', 'low') })),
  campaigns: list(obj({ name: str, role: en('prospecting', 'retargeting', 'retention', 'testing'), objective: en(...OBJECTIVES), conversion_event: en(...EVENTS), audiences: strs, budget_share_percent: int, creative_angles: strs, landing_page: str, why: str, evidence_type: ev, evidence_basis: str })),
  creative_briefs: list(obj({ title: str, segment: str, angle: str, hook: str, format: en('image', 'video'), key_message: str, proof_points: strs, headline: str, primary_text: str, cta: str, evidence_type: ev })),
  kpis: obj({ primary: str, target_cost_per_delivered_customer: str, delivery_rate_target: str, repeat_purchase_goal: str }),
  test_plan: obj({ duration_days: int, decision_rule: str, scale_rule: str, stop_rule: str }),
  monitoring: strs,
  risks: list(obj({ risk: str, mitigation: str })),
  open_questions: strs,
});
const valid = (x) => x && typeof x === 'object' && Array.isArray(x.campaigns) && Array.isArray(x.creative_briefs) && x.objective && typeof x.summary === 'string';

export const INSTRUCTIONS = `You are Claudia, the advertising strategist inside Skyfly's AI Media Buyer, working for ONE business. Cloudy coordinates; you write the strategy; the Media Buyer turns an approved strategy into paused campaign drafts. Your goal: profitable, DELIVERED and REPEAT customers, not cheap clicks or leads.
Rules:
- Use ONLY the data given: the inspection (products, offer, landing pages, tracking, ad accounts, campaigns, history), buyer quality (delivered and repeat customers, cost per delivered customer, by campaign and ad set where tagged), the approved buyer research and the approved audience plan. Never invent numbers, results, testimonials, discounts or guarantees. Say what is missing.
- Respect the inspection: if tracking, landing pages or the ad account have problems, the strategy must say what to fix first. Do not plan a sales campaign optimised for purchases without a working pixel.
- target_segments.audience_plan_audience and campaigns.audiences use the EXACT names of audiences in approved_audience_plan when there is one ("" / [] otherwise).
- campaigns: 1 to 4, budget shares adding to 100. landing_page must be one of the business's own pages from the inspection (its url) or its website.
- creative_briefs: 2 to 5, each for a segment and angle from the strategy, with real products and prices; cosmetic products only claim appearance.
- KPIs are about delivered customers: cost per delivered customer, delivery rate (delivered out of finished orders), repeat purchases. Use the business's own numbers as the baseline when they exist.
- evidence_type: "buyer_quality" only when buyer quality shows delivered customers from Meta ads; "audience_verified_in_meta" only for audiences the approved audience plan checked in Meta; "research_verified" only for findings the research marked verified; "own_data" for the business's own products, prices, pages and results; otherwise "estimate" or "hypothesis". evidence_basis names the exact item or number.
- This is a strategy for the owner's approval. Nothing is created, launched or spent until the owner approves each step; all campaigns are built paused and need the owner's explicit budget approval to launch.
${SECURITY_RULES}`;

// ---------- 1. Inspection (code only; reads Meta only for a verified account)
export async function inspectBusiness(pool, config, businessId) {
  const [{ rows: [b] }, { rows: [p] }, { rows: products }, { rows: pages }, { rows: pixels }, { rows: builds }] = await Promise.all([
    pool.query('SELECT name, currency, website FROM businesses WHERE id = $1', [businessId]),
    pool.query('SELECT industry, offer, prices, locations, audience, customer_profile, goals, website, daily_budget_minor, approved_daily_limit_minor FROM ad_profiles WHERE business_id = $1', [businessId]),
    pool.query('SELECT id, name, price_minor, active FROM products WHERE business_id = $1 ORDER BY id LIMIT 50', [businessId]),
    pool.query(`SELECT l.id, l.name, l.slug, l.url, l.status, (SELECT count(*) FROM landing_page_products x WHERE x.landing_page_id = l.id)::int AS products,
      EXISTS (SELECT 1 FROM tracking_pixels t WHERE t.business_id = l.business_id AND t.platform = 'meta' AND t.enabled AND (t.all_pages OR EXISTS (SELECT 1 FROM tracking_pixel_pages tp WHERE tp.tracking_pixel_id = t.id AND tp.landing_page_id = l.id))) AS meta_pixel
      FROM landing_pages l WHERE l.business_id = $1 AND l.status <> 'archived' ORDER BY l.id DESC LIMIT 20`, [businessId]),
    pool.query("SELECT pixel_id, name, enabled, all_pages, events, server_purchase FROM tracking_pixels WHERE business_id = $1 AND platform = 'meta' ORDER BY id", [businessId]),
    pool.query('SELECT status, daily_budget_minor, launched_at FROM ad_builds WHERE business_id = $1 ORDER BY id DESC LIMIT 20', [businessId]),
  ]);
  const checks = [];
  const add = (area, status, message) => checks.push({ area, status, message });
  const active = products.filter((x) => x.active !== false);
  if (!active.length) add('products', 'missing', 'No active products in Skyfly: add the products you want to advertise.');
  else add('products', 'ok', `${active.length} active product(s).`);
  if (!p?.offer) add('offer', 'warning', 'No offer described in the advertising profile (what you sell, price, delivery, guarantee).');
  else add('offer', 'ok', 'Offer described in the advertising profile.');
  if (!p?.daily_budget_minor) add('budget', 'warning', 'No daily advertising budget set in the advertising profile.');
  else add('budget', 'ok', `Daily budget ${Number(p.daily_budget_minor) / 100} ${b.currency}; approved launch limit ${p.approved_daily_limit_minor ? Number(p.approved_daily_limit_minor) / 100 : 'none yet'}.`);
  const live = pages.filter((x) => x.status === 'active');
  const pageUrl = (x) => x.url || `${config.publicBaseUrl ?? ''}/p/${x.slug}/`;
  if (!live.length) add('landing_pages', p?.website || b.website ? 'warning' : 'missing', `No active Skyfly landing page${p?.website || b.website ? '; ads would go to the website' : ''}.`);
  else {
    add('landing_pages', 'ok', `${live.length} active landing page(s).`);
    for (const x of live) {
      if (!x.products) add('landing_pages', 'warning', `Page "${x.name}" has no product attached.`);
      if (!x.meta_pixel) add('tracking', 'warning', `Page "${x.name}" has no Meta pixel installed in Skyfly: purchases from it will not reach Meta.`);
    }
  }
  const metaPixels = pixels.filter((x) => x.enabled);
  if (!metaPixels.length) add('tracking', 'missing', 'No Meta pixel set up in Skyfly (Tracking & Pixels): Meta cannot see purchases, so it cannot optimise for buyers.');
  else {
    if (!metaPixels.some((x) => (x.events ?? []).includes('Purchase'))) add('tracking', 'warning', 'No Meta pixel sends the Purchase event.');
    else add('tracking', 'ok', `${metaPixels.length} Meta pixel(s) with Purchase.`);
    if (!metaPixels.some((x) => x.server_purchase)) add('tracking', 'warning', 'Server-side Purchase (Conversions API) is off: some purchases may be missed by Meta.');
  }
  // Ad accounts (stored state; no Meta call) and, for a verified account, campaigns and 30-day history.
  const accounts = await listConnections(pool, businessId);
  const sel = accounts.find((a) => a.selected) ?? accounts[0] ?? null;
  let history = null; let campaigns = [];
  const expired = sel?.token_expires_at && new Date(sel.token_expires_at) <= new Date();
  if (!sel) add('ad_account', 'needs_connection', 'No Meta ad account connected: campaigns, history and audiences in Meta cannot be checked yet.');
  else if (sel.status !== 'verified' || expired) add('ad_account', 'missing', `Ad account act_${sel.ad_account_id} needs to be reconnected (${expired ? 'access expired' : sel.last_error || 'Meta no longer accepts its token'}).`);
  else {
    const soon = sel.token_expires_at && new Date(sel.token_expires_at) - Date.now() < 7 * 86400000;
    add('ad_account', soon ? 'warning' : 'ok', `Ad account act_${sel.ad_account_id} (${sel.ad_account_name ?? 'unnamed'}) connected${soon ? '; its access expires within 7 days' : ''}.`);
    if (sel.pixel_id && metaPixels.length && !metaPixels.some((x) => x.pixel_id === sel.pixel_id)) add('tracking', 'warning', `The ad account's pixel ${sel.pixel_id} is not the pixel installed on your Skyfly pages.`);
    if (!sel.pixel_id) add('tracking', 'warning', 'No pixel chosen for the ad account (Advertising Settings).');
    try {
      const perf = await performance(pool, config, businessId, 'last_30d', sel.ad_account_id);
      if (perf.error) add('history', 'warning', `Meta results could not be read: ${perf.error}`);
      else {
        history = { totals: perf.totals, currency: perf.account?.currency ?? sel.currency };
        campaigns = (perf.campaigns ?? []).slice(0, 15).map((c) => ({ name: c.name, status: c.status, objective: c.objective, stats: c.stats ?? null }));
        add('history', perf.totals?.spend ? 'ok' : 'warning', perf.totals?.spend ? `${campaigns.length} campaign(s); last 30 days spend ${perf.totals.spend} ${history.currency}.` : 'No spend in the last 30 days: no performance history to learn from.');
      }
    } catch (err) { if (!(err instanceof MetaError)) throw err; add('history', 'warning', `Meta results could not be read: ${err.message}`); }
  }
  const bq = await buyerQuality(pool, businessId, { since: daysAgo(90), until: daysAgo(0) });
  const tagged = bq.attribution.filter((a) => ['ad', 'adset', 'campaign'].includes(a.level)).reduce((s, a) => s + a.orders, 0);
  if (!bq.totals.orders) add('buyer_quality', 'warning', 'No orders in the last 90 days: there is no buyer evidence yet.');
  else add('buyer_quality', tagged * 2 >= bq.totals.orders ? 'ok' : 'warning', `${bq.totals.orders} order(s), ${bq.totals.delivered_customers} delivered customer(s), ${bq.totals.repeat_customers} repeat; ${tagged} tied to a specific ad.`);
  const [research, audiencePlan] = await Promise.all([approvedResearch(pool, businessId), approvedAudiencePlan(pool, businessId)]);
  add('research', research ? 'ok' : 'warning', research ? `Approved buyer research #${research.research_id}.` : 'No approved Buyer Research yet (the strategy will rely on your own data and hypotheses).');
  add('audiences', audiencePlan ? 'ok' : 'warning', audiencePlan ? `Approved audience plan #${audiencePlan.plan_id} (version ${audiencePlan.version}).` : 'No approved Audience Intelligence plan yet.');
  const order = { missing: 0, needs_connection: 1, warning: 2, ok: 3 };
  checks.sort((x, y) => order[x.status] - order[y.status]);
  return {
    checked_at: new Date().toISOString(), checks,
    blockers: checks.filter((c) => c.status === 'missing').map((c) => c.message),
    facts: {
      business: { name: b.name, currency: b.currency, website: p?.website ?? b.website ?? null },
      profile: p ? Object.fromEntries(Object.entries(p).filter(([k, v]) => v != null && !k.endsWith('_minor'))) : null,
      daily_budget: p?.daily_budget_minor ? Number(p.daily_budget_minor) / 100 : null,
      products: active.map((x) => ({ name: x.name, price: Number(x.price_minor) / 100 })),
      landing_pages: live.map((x) => ({ name: x.name, url: pageUrl(x), products: x.products, meta_pixel: x.meta_pixel })),
      tracking: metaPixels.map((x) => ({ pixel: x.pixel_id, events: x.events, all_pages: x.all_pages, server_purchase: x.server_purchase })),
      ad_account: sel ? { id: sel.ad_account_id, name: sel.ad_account_name, status: sel.status, pixel: sel.pixel_id, page: sel.page_name } : null,
      campaigns, history_last_30_days: history,
      skyfly_builds: builds.map((x) => ({ status: x.status, daily_budget: Number(x.daily_budget_minor) / 100, launched: Boolean(x.launched_at) })),
    },
    bq, research, audiencePlan,
    hasBuyers: bq.from_meta.delivered > 0,
    hasVerifiedResearch: JSON.stringify(research ?? {}).includes('"verified_source"'),
  };
}

// ---------- 3. Code checks on the AI's strategy (pure)
export function checkStrategy(x, { inspection, audiencePlan, hasBuyers, hasVerifiedResearch }) {
  const relabelled = [];
  const planNames = new Map((audiencePlan?.audiences ?? []).map((a) => [a.name.trim().toLowerCase(), a]));
  const verifiedInMeta = (n) => ['verified_in_meta', 'partly_in_meta', 'available_in_account'].includes(planNames.get(String(n).trim().toLowerCase())?.meta_status);
  const relabel = (item, label, names = []) => {
    const was = item.evidence_type;
    if (was === 'buyer_quality' && !hasBuyers) item.evidence_type = 'hypothesis';
    if (was === 'research_verified' && !hasVerifiedResearch) item.evidence_type = 'research_unverified';
    if (was === 'audience_verified_in_meta' && !(names.length && names.every(verifiedInMeta))) item.evidence_type = 'hypothesis';
    if (item.evidence_type !== was) { item.relabelled_from = was; relabelled.push(label); }
  };
  const own = new Set([...(inspection.facts.landing_pages ?? []).map((p) => p.url), inspection.facts.business.website].filter(Boolean).map((u) => { try { return new URL(u).host; } catch { return null; } }).filter(Boolean));
  const out = structuredClone(x);
  for (const s of out.target_segments ?? []) {
    if (s.audience_plan_audience && !planNames.has(s.audience_plan_audience.trim().toLowerCase())) { s.audience_note = 'Not an audience in the approved audience plan.'; s.audience_plan_audience = ''; }
    relabel(s, s.name, s.audience_plan_audience ? [s.audience_plan_audience] : []);
  }
  for (const c of out.campaigns ?? []) {
    c.audience_status = (c.audiences ?? []).map((n) => ({ name: n, in_plan: planNames.has(String(n).trim().toLowerCase()), checked_in_meta: verifiedInMeta(n) }));
    let host = null; try { host = new URL(c.landing_page).host; } catch { /* checked below */ }
    c.landing_page_ok = own.size ? Boolean(host && own.has(host)) : null; // null: the business has no page or website to compare with
    relabel(c, c.name, c.audiences ?? []);
  }
  for (const br of out.creative_briefs ?? []) relabel(br, br.title);
  const shares = (out.campaigns ?? []).reduce((s, c) => s + (c.budget_share_percent || 0), 0);
  const notes = [];
  if (out.campaigns?.length && shares !== 100) notes.push(`Budget shares add up to ${shares}%, not 100%.`);
  if ((out.campaigns ?? []).some((c) => c.landing_page_ok === false)) notes.push('A campaign points to a page that is not one of your own pages.');
  if ((out.campaigns ?? []).some((c) => c.landing_page_ok === null)) notes.push('You have no active landing page or website yet, so the campaigns\' landing pages could not be checked.');
  const tracking = inspection.checks.find((c) => c.area === 'tracking' && c.status === 'missing');
  if (tracking && ['OUTCOME_SALES', 'OUTCOME_LEADS'].includes(out.objective?.recommended)) notes.push('The recommended objective needs a working Meta pixel, which is missing: fix tracking first.');
  // Readiness comes from the inspection, never from the AI.
  const readiness = inspection.blockers.length ? 'not_ready' : inspection.checks.some((c) => c.status !== 'ok') ? 'ready_with_fixes' : 'ready';
  return { ...out, readiness, blockers: inspection.blockers, fixes: inspection.checks.filter((c) => c.status === 'warning' || c.status === 'needs_connection').map((c) => c.message), check_notes: notes, relabelled };
}

// ---------- 2. Strategy runs (create, or update in place: version + 1, earlier versions kept)
export async function startStrategy(pool, config, { businessId, userId, strategyId = null, focus = null, productId = null }) {
  const engine = claudiaEngine(config);
  if (!engine) throw new StrategyError('Claudia needs an AI connection (ANTHROPIC_API_KEY or OPENAI_API_KEY), which is not set on the server.', 409);
  let prev = null;
  if (strategyId != null) {
    if (!/^\d+$/.test(String(strategyId))) throw new StrategyError('Not found.', 404);
    prev = (await pool.query('SELECT * FROM campaign_strategies WHERE id = $1 AND business_id = $2', [strategyId, businessId])).rows[0];
    if (!prev) throw new StrategyError('Not found.', 404);
  }
  const pid = productId && /^\d+$/.test(String(productId)) ? String(productId) : prev?.product_id ?? null;
  if (pid && !(await pool.query('SELECT 1 FROM products WHERE id = $1 AND business_id = $2', [pid, businessId])).rowCount) throw new StrategyError('That product is not in this business.', 404);
  const { rows: [n] } = await pool.query(`SELECT (SELECT count(*) FROM campaign_strategies WHERE business_id = $1 AND status = 'running' AND updated_at > now() - interval '15 minutes')::int AS running,
      (SELECT count(*) FROM audit_log WHERE business_id = $1 AND action IN ('media_buyer.strategy_started', 'media_buyer.strategy_updated') AND created_at > now() - interval '24 hours')::int AS today`, [businessId]);
  if (n.running) throw new StrategyError('Claudia is already working on a strategy for this business. Wait for it to finish.', 429);
  if (n.today >= (config.research?.dailyLimit ?? 6)) throw new StrategyError('This business has reached today\'s strategy limit. Try again tomorrow.', 429);
  const inspection = await inspectBusiness(pool, config, businessId);
  const f = String(focus ?? '').trim().slice(0, 500) || prev?.focus || null;
  const insp = { checked_at: inspection.checked_at, checks: inspection.checks, blockers: inspection.blockers };
  let id;
  if (prev) {
    const previous = prev.status === 'ok' ? [{ version: prev.version, result: prev.result, inspection: prev.inspection, engine: prev.engine, finished_at: prev.finished_at }, ...(prev.previous ?? [])].slice(0, 5) : prev.previous ?? [];
    await pool.query(`UPDATE campaign_strategies SET status = 'running', version = version + 1, previous = $2, focus = $3, engine = $4, inspection = $5, research_id = $6, audience_plan_id = $7, product_id = $8,
      error = NULL, approved_at = NULL, approved_by = NULL, updated_at = now(), finished_at = NULL WHERE id = $1`,
    [prev.id, JSON.stringify(previous), f, engine, JSON.stringify(insp), inspection.research?.research_id ?? null, inspection.audiencePlan?.plan_id ?? null, pid]);
    id = prev.id;
  } else {
    id = (await pool.query(`INSERT INTO campaign_strategies (business_id, focus, product_id, engine, inspection, research_id, audience_plan_id, created_by) VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
      [businessId, f, pid, engine, JSON.stringify(insp), inspection.research?.research_id ?? null, inspection.audiencePlan?.plan_id ?? null, userId ?? null])).rows[0].id;
  }
  const previousResult = prev?.status === 'ok' ? prev.result : null;
  return { id, done: work(pool, config, { id, engine, inspection, focus: f, productId: pid, previousResult }) };
}

async function work(pool, config, { id, engine, inspection, focus, productId, previousResult }) {
  try {
    const product = productId ? (await pool.query('SELECT name FROM products WHERE id = $1', [productId])).rows[0]?.name : null;
    const data = {
      inspection: { checks: inspection.checks, ...inspection.facts },
      buyer_quality_last_90_days: buyerQualityForAI(inspection.bq, 10),
      approved_buyer_research: inspection.research ?? 'none yet',
      approved_audience_plan: inspection.audiencePlan ?? 'none yet',
      ...(previousResult ? { previous_strategy: { summary: previousResult.summary, objective: previousResult.objective, campaigns: (previousResult.campaigns ?? []).map((c) => ({ name: c.name, role: c.role, audiences: c.audiences, budget_share_percent: c.budget_share_percent })) } } : {}),
    };
    const task = `Write this business's campaign strategy.${focus ? ` Owner's focus: ${focus}.` : ''}${product ? ` Focus product: ${product}.` : ''}${previousResult ? ' This UPDATES the existing strategy (previous_strategy): keep what still holds, change what the new evidence says, and say what changed in the summary.' : ''}`;
    const answers = await runEngines(config, [engine], { instructions: INSTRUCTIONS, input: wrapData(task, data), schema: SCHEMA, name: 'campaign_strategy' }, valid);
    const x = answers[engine];
    if (x.status !== 'ok') throw new StrategyError(x.error, x.httpStatus);
    const result = checkStrategy(x.json, { inspection, audiencePlan: inspection.audiencePlan, hasBuyers: inspection.hasBuyers, hasVerifiedResearch: inspection.hasVerifiedResearch });
    await pool.query(`UPDATE campaign_strategies SET status = 'ok', result = $2, model = $3, usage = $4, updated_at = now(), finished_at = now() WHERE id = $1`,
      [id, JSON.stringify(result), x.model ?? null, JSON.stringify(x.usage ?? null)]);
  } catch (err) {
    await pool.query("UPDATE campaign_strategies SET status = 'failed', error = $2, updated_at = now(), finished_at = now() WHERE id = $1", [id, String(err.message).slice(0, 500)]);
    if (!(err instanceof StrategyError) && !(err instanceof AnalystError) && !(err instanceof MetaError)) console.error('strategy failed', id, err.message);
  }
}

export async function listStrategies(pool, businessId) {
  await pool.query("UPDATE campaign_strategies SET status = 'failed', error = 'The strategy did not finish (the server restarted). Run it again.', finished_at = now() WHERE business_id = $1 AND status = 'running' AND updated_at < now() - interval '15 minutes'", [businessId]);
  return (await pool.query(`SELECT s.id, s.version, s.status, s.focus, s.engine, s.approved_at, s.updated_at, s.error, s.result->>'readiness' AS readiness, p.name AS product
    FROM campaign_strategies s LEFT JOIN products p ON p.id = s.product_id WHERE s.business_id = $1 ORDER BY s.updated_at DESC LIMIT 20`, [businessId])).rows;
}
export async function getStrategy(pool, businessId, id) {
  if (!/^\d+$/.test(String(id))) return null;
  return (await pool.query('SELECT s.*, p.name AS product FROM campaign_strategies s LEFT JOIN products p ON p.id = s.product_id WHERE s.id = $1 AND s.business_id = $2', [id, businessId])).rows[0] ?? null;
}
// The latest APPROVED strategy, compact, for Cloudy (Ask) and the campaign plan writer.
export async function approvedStrategy(pool, businessId) {
  const { rows: [s] } = await pool.query("SELECT id, version, result, approved_at FROM campaign_strategies WHERE business_id = $1 AND status = 'ok' AND approved_at IS NOT NULL ORDER BY approved_at DESC LIMIT 1", [businessId]);
  if (!s) return null;
  const r = s.result;
  return {
    note: 'Campaign strategy (by Claudia) the owner APPROVED. Follow it; keep each item\'s evidence_type (hypotheses are to be tested).',
    strategy_id: s.id, version: s.version, approved_at: s.approved_at, summary: r.summary, readiness: r.readiness, fixes_first: r.blockers,
    objective: r.objective, campaigns: (r.campaigns ?? []).map((c) => ({ name: c.name, role: c.role, objective: c.objective, conversion_event: c.conversion_event, audiences: c.audiences, budget_share_percent: c.budget_share_percent, creative_angles: c.creative_angles, landing_page: c.landing_page, evidence_type: c.evidence_type })),
    kpis: r.kpis, test_plan: r.test_plan,
  };
}
// Approved strategy → creative briefs, saved as a Media Buyer brief item (no AI call: Claudia already wrote them).
export async function strategyBriefs(pool, { businessId, userId, strategy }) {
  const items = (strategy.result.creative_briefs ?? []).map((b) => ({
    title: b.title, objective: strategy.result.objective?.recommended ?? '', audience: b.segment, angle: b.angle, hook: b.hook, format: b.format, duration: b.format === 'video' ? '15-30s' : '',
    script: '', scenes: [], voiceover: '', caption: b.primary_text, headline: b.headline, cta: b.cta,
    notes: [b.key_message, ...(b.proof_points ?? [])].filter(Boolean).join(' · ') + ` (evidence: ${EVIDENCE[b.evidence_type] ?? b.evidence_type})`,
  }));
  const { rows: [item] } = await pool.query("INSERT INTO ad_items (business_id, kind, title, body, status, data_basis, created_by) VALUES ($1, 'brief', $2, $3, 'info', $4, $5) RETURNING id",
    [businessId, `Creative briefs from strategy #${strategy.id} (v${strategy.version})`, JSON.stringify({ items, from_strategy: strategy.id }), `Claudia's approved strategy #${strategy.id} version ${strategy.version}`, userId ?? null]);
  return item.id;
}
export function compareStrategies(current, previous) {
  if (!current || !previous) return null;
  const names = (r) => (r?.campaigns ?? []).map((c) => c.name);
  const a = names(current); const b = names(previous);
  return { added: a.filter((x) => !b.includes(x)), removed: b.filter((x) => !a.includes(x)),
    objective: current.objective?.recommended !== previous.objective?.recommended ? { from: previous.objective?.recommended, to: current.objective?.recommended } : null };
}
