// Claudia (Phase 4): the strategist inside Cloudy. Checks: engine choice (Claude when its key is set, else
// ChatGPT), the business inspection (no AI), a strategy run in the disconnected and connected states, evidence
// rules and readiness enforced in code, approval → Cloudy and the plan writer, approved strategy → briefs (no AI)
// and → a campaign plan draft (existing plan writer), update in place, delivered-customer monitoring signals,
// permissions and tenant isolation. Nothing is created in Meta.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import { setup, resetDatabase, csrfToken, signUp, openClientSignup } from './helpers.js';
import { claudiaEngine, checkStrategy, approvedStrategy } from '../src/services/strategist.js';
import { buyerSignals } from '../src/services/analyst.js';
import { resolveTargeting, targetingFields } from '../src/services/builder.js';

const ai = { bodies: [] };
const dataOf = (input) => JSON.parse(input.slice(input.indexOf('<campaign_data>\n') + 16, input.lastIndexOf('\n</campaign_data>')));
const strategy = (d) => ({
  summary: d.previous_strategy ? 'Updated: retargeting added.' : 'Start with one prospecting campaign for delivered buyers.',
  business_understanding: { offer: 'Glow serum', customer: 'Women 25-40', differentiators: 'Fast delivery', constraints: 'Small budget' },
  objective: { recommended: 'OUTCOME_SALES', conversion_event: 'PURCHASE', why: 'Website sales' },
  target_segments: [{ name: 'Busy professionals', audience_plan_audience: 'Made-up audience', why: 'w', evidence_type: 'audience_verified_in_meta', evidence_basis: 'plan', confidence: 'medium' }],
  campaigns: [
    { name: 'Prospecting', role: 'prospecting', objective: 'OUTCOME_SALES', conversion_event: 'PURCHASE', audiences: ['Made-up audience'], budget_share_percent: 70, creative_angles: ['Authentic'], landing_page: d.inspection.landing_pages[0]?.url ?? 'https://glow.test/', why: 'w', evidence_type: 'buyer_quality', evidence_basis: 'b' },
    { name: d.previous_strategy ? 'Retargeting' : 'Test', role: 'testing', objective: 'OUTCOME_SALES', conversion_event: 'PURCHASE', audiences: [], budget_share_percent: 30, creative_angles: ['Price'], landing_page: 'https://elsewhere.example/x', why: 'w', evidence_type: 'own_data', evidence_basis: 'prices' },
  ],
  creative_briefs: [{ title: 'Authentic serum', segment: 'Busy professionals', angle: 'Authentic', hook: 'Tired of fakes?', format: 'image', key_message: 'Original, delivered in 48h', proof_points: ['NAFDAC'], headline: 'Original Glow serum', primary_text: 'Glow serum ₦15,000, delivered in Lagos.', cta: 'SHOP_NOW', evidence_type: 'research_verified' }],
  kpis: { primary: 'Cost per delivered customer', target_cost_per_delivered_customer: '₦6,000', delivery_rate_target: '80%', repeat_purchase_goal: '10% in 60 days' },
  test_plan: { duration_days: 7, decision_rule: 'Lowest cost per delivered customer', scale_rule: '+20% every 3 days', stop_rule: 'No delivered customer after 2x target' },
  monitoring: ['Daily delivered customers'], risks: [{ risk: 'Fakes', mitigation: 'Proof' }], open_questions: ['q'],
});
const planJson = (d) => ({ name: 'From strategy', objective: 'OUTCOME_SALES', conversion_event: 'PURCHASE', rationale: 'r', why_this_structure: 'w', destination_url: 'https://glow.test/', duration_days: 7, testing_strategy: 't', optimization_strategy: 'o',
  ad_sets: [{ name: 'Lagos', audience_hypothesis: 'h', daily_budget: 5000, country: 'NG', cities: [], age_min: 25, age_max: 45, gender: 'women', advantage_audience: false, audience_names: [], exclusion_names: [],
    ads: [{ name: 'A', angle: 'a', creative_id: '', creative_brief: 'b', primary_text: 'p', headline: 'h', description: 'd', call_to_action: 'SHOP_NOW' }] }], _seen: Boolean(d.approved_campaign_strategy) });
const openai = createServer(async (req, res) => {
  let raw = ''; for await (const c of req) raw += c;
  const body = JSON.parse(raw); ai.bodies.push(body);
  res.writeHead(200, { 'content-type': 'application/json' });
  const name = body.text?.format?.name;
  let out;
  if (name === 'campaign_strategy') out = strategy(dataOf(body.input));
  else if (name === 'campaign_plan') { const p = planJson(dataOf(body.input)); ai.planSawStrategy = p._seen; delete p._seen; out = p; }
  if (out) return res.end(JSON.stringify({ status: 'completed', usage: { input_tokens: 10, output_tokens: 10 }, output: [{ type: 'message', content: [{ type: 'output_text', text: JSON.stringify(out) }] }] }));
  res.end(JSON.stringify({ status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: 'Cloudy answer' }] }] }));
});
const meta = { calls: [] };
const metaServer = createServer(async (req, res) => {
  for await (const _ of req); // eslint-disable-line no-unused-vars
  const u = new URL(req.url, 'http://x'); const p = u.pathname.replace(/^\/v\d+\.\d+/, '');
  meta.calls.push(`${req.method} ${p}`);
  const send = (o) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
  if (p === '/me/permissions') return send({ data: ['ads_read', 'ads_management', 'pages_show_list'].map((permission) => ({ permission, status: 'granted' })) });
  if (/^\/act_\d+$/.test(p)) return send({ id: 'act_3333333333', name: 'Glow ads', currency: 'NGN', account_status: 1, timezone_name: 'Africa/Lagos', min_daily_budget: 100 });
  if (/promote_pages$/.test(p)) return send({ data: [{ id: 'page1', name: 'Glow Page' }] });
  if (/adspixels$/.test(p)) return send({ data: [{ id: 'px1', name: 'Glow pixel', last_fired_time: new Date().toISOString() }] });
  return send({ data: [] });
});
await Promise.all([openai, metaServer].map((s) => new Promise((r) => s.listen(0, r))));
const { pool, app: expressApp } = setup({ encryptionKey: randomBytes(32), metaGraphBase: `http://127.0.0.1:${metaServer.address().port}/v26.0`, cloudy: null, publicBaseUrl: 'https://glow.test',
  analyst: { apiKey: 'sk-test', model: 'gpt-test', apiBase: `http://127.0.0.1:${openai.address().port}`, timeoutMs: 5000, dailyLimit: 50 },
  research: { webSearch: true, dailyLimit: 4, maxToolCalls: 4, timeoutMs: 5000 } });
const app = expressApp.listen(0);
let ownerA; let ownerB; let staffA; let A; let B;
const mb = (biz) => `/businesses/${biz}/media-buyer`;
const settle = async (id) => { for (let i = 0; i < 100; i += 1) { const { rows: [r] } = await pool.query('SELECT status FROM campaign_strategies WHERE id = $1', [id]); if (r.status !== 'running') return r.status; await new Promise((s) => setTimeout(s, 50)); } return 'running'; };
const form = async (agent, biz, path, body = {}, from = `${mb(biz)}?tab=strategy`) => agent.post(`${mb(biz)}${path}`).type('form').send({ _csrf: await csrfToken(agent, from), ...body });
const strategyIdOf = (r) => r.headers.location?.match(/strategy\/(\d+)$/)?.[1];

before(async () => {
  await resetDatabase(pool);
  await signUp(app, { name: 'Founder', email: 'founder@skyfly.test' });
  await openClientSignup(pool);
  ownerA = await signUp(app, { name: 'Owner A', email: 'a@claudia.test', business: 'Claudia A' });
  ownerB = await signUp(app, { name: 'Owner B', email: 'b@claudia.test', business: 'Claudia B' });
  [A, B] = (await pool.query("SELECT id FROM businesses WHERE name IN ('Claudia A', 'Claudia B') ORDER BY name")).rows.map((r) => r.id);
  // A: product, an active landing page with the product and a Meta pixel, an advertising profile, a connected ad account.
  const { rows: [prod] } = await pool.query("INSERT INTO products (business_id, code, name, price_minor) VALUES ($1, 'serum', 'Glow serum', 1500000) RETURNING id", [A]);
  const { rows: [lp] } = await pool.query("INSERT INTO landing_pages (business_id, slug, name, status) VALUES ($1, 'glow-serum', 'Glow serum page', 'active') RETURNING id", [A]);
  await pool.query('INSERT INTO landing_page_products (landing_page_id, product_id) VALUES ($1, $2)', [lp.id, prod.id]);
  await pool.query("INSERT INTO tracking_pixels (business_id, platform, name, pixel_id, all_pages) VALUES ($1, 'meta', 'Glow pixel', 'px1', true)", [A]);
  await pool.query("INSERT INTO ad_profiles (business_id, industry, offer, daily_budget_minor, website) VALUES ($1, 'Skincare', 'Glow serum ₦15,000, Lagos delivery', 1000000, 'https://glow.test') ON CONFLICT (business_id) DO UPDATE SET offer = EXCLUDED.offer, daily_budget_minor = EXCLUDED.daily_budget_minor, website = EXCLUDED.website", [A]);
  const k = randomBytes(8).toString('hex');
  await pool.query(`INSERT INTO orders (business_id, reference, access_token, customer_name, phone, address, state, currency, total_minor, idempotency_key, request_fingerprint, status)
    VALUES ($1, $2, $3, 'Private Person', '+2348099990000', '9 Private Road', 'Lagos', 'NGN', 1500000, $4, 'fp', 'delivered')`, [A, `SKY-${k}`, `tok-${k}`, `idem-${k}`]);
  const _csrf = await csrfToken(ownerA, `${mb(A)}?tab=settings`);
  await ownerA.post(`${mb(A)}/connect`).type('form').send({ _csrf, ad_account_id: '3333333333', token: `EAAgood${'t'.repeat(40)}` });
  staffA = await signUp(app, { name: 'Staff', email: 'staff@claudia.test' });
  const { rows: [u] } = await pool.query("SELECT id FROM users WHERE email = 'staff@claudia.test'");
  await pool.query("INSERT INTO business_members (business_id, user_id, role) VALUES ($1, $2, 'staff')", [A, u.id]);
});
after(async () => { app.close(); openai.close(); metaServer.close(); await pool.end(); });

test('Claudia runs on Claude when its key is set, otherwise on ChatGPT', () => {
  assert.equal(claudiaEngine({ cloudy: { apiKey: 'x' }, analyst: { apiKey: 'y' } }), 'claude');
  assert.equal(claudiaEngine({ cloudy: null, analyst: { apiKey: 'y' } }), 'chatgpt');
  assert.equal(claudiaEngine({ cloudy: null, analyst: {} }), null);
});

test('inspection (no AI): a business with nothing set up shows what is missing and that Meta is not connected', async () => {
  const n = ai.bodies.length;
  const page = await ownerB.get(`${mb(B)}?tab=strategy&inspect=1`);
  assert.equal(page.status, 200);
  assert.match(page.text, /data-check="products" data-check-status="missing"/);
  assert.match(page.text, /data-check="tracking" data-check-status="missing"/);
  assert.match(page.text, /data-check="ad_account" data-check-status="needs_connection"/);
  assert.match(page.text, /data-claudia-engine>Claudia is running on ChatGPT/);
  assert.equal(ai.bodies.length, n, 'no AI call for an inspection');
});

test('disconnected strategy: readiness from the inspection, evidence relabelled, pages checked, Meta not called', async () => {
  const calls = meta.calls.length;
  const r = await form(ownerB, B, '/strategy', { focus: 'First campaign' });
  const id = strategyIdOf(r); assert.ok(id, r.text);
  assert.equal(await settle(id), 'ok');
  assert.equal(meta.calls.length, calls, 'no Meta call without a connection');
  const { rows: [s] } = await pool.query('SELECT * FROM campaign_strategies WHERE id = $1', [id]);
  assert.equal(s.business_id, B); assert.equal(s.engine, 'chatgpt'); assert.equal(s.version, 1);
  assert.equal(s.result.readiness, 'not_ready', 'missing products and tracking block it, whatever the AI says');
  assert.ok(s.result.blockers.some((b) => /No active products/.test(b)));
  assert.equal(s.result.campaigns[0].evidence_type, 'hypothesis', 'no delivered Meta buyers → not "your buyers"');
  assert.equal(s.result.target_segments[0].evidence_type, 'hypothesis', 'no approved audience plan → not "checked in Meta"');
  assert.equal(s.result.target_segments[0].audience_plan_audience, '', 'unknown audience name dropped');
  assert.equal(s.result.creative_briefs[0].evidence_type, 'research_unverified');
  assert.ok(s.result.check_notes.some((x) => /needs a working Meta pixel/.test(x)));
  const body = ai.bodies.filter((b) => b.text?.format?.name === 'campaign_strategy').at(-1);
  assert.match(body.instructions, /You are Claudia/);
  assert.doesNotMatch(body.input, /Claudia A|\+2348099990000|Private Road|EAAgood/, 'only this business, aggregate data, no token');
  const page = await ownerB.get(`${mb(B)}/strategy/${id}`);
  for (const t of ['data-readiness="not_ready"', 'data-blockers', 'data-evidence="hypothesis"', 'data-relabelled', 'data-approve', 'not checked (no page of yours to compare)']) assert.ok(page.text.includes(t), t);
});

test('connected strategy → approve → briefs (no AI) and a campaign plan draft through the existing plan writer', async () => {
  const r = await form(ownerA, A, '/strategy');
  const id = strategyIdOf(r); assert.equal(await settle(id), 'ok');
  const { rows: [s] } = await pool.query('SELECT * FROM campaign_strategies WHERE id = $1', [id]);
  assert.ok(s.inspection.checks.some((c) => c.area === 'ad_account' && c.status === 'ok'));
  assert.notEqual(s.result.readiness, 'not_ready');
  assert.equal(s.result.campaigns[0].landing_page_ok, true); assert.equal(s.result.campaigns[1].landing_page_ok, false);
  assert.ok(meta.calls.every((c) => c.startsWith('GET')), 'Meta only read');
  // Drafts only from an approved strategy.
  const early = await form(ownerA, A, `/strategy/${id}/plan`, {}, `${mb(A)}/strategy/${id}`);
  assert.equal(early.status, 409);
  assert.equal((await form(ownerA, A, `/strategy/${id}/approve`, {}, `${mb(A)}/strategy/${id}`)).status, 302);
  const ap = await approvedStrategy(pool, A);
  assert.equal(ap.strategy_id, Number(id)); assert.equal(ap.objective.recommended, 'OUTCOME_SALES');
  const n = ai.bodies.length;
  const br = await form(ownerA, A, `/strategy/${id}/briefs`, {}, `${mb(A)}/strategy/${id}`);
  assert.match(br.headers.location, /items\/\d+$/); assert.equal(ai.bodies.length, n, 'briefs need no AI call');
  const { rows: [item] } = await pool.query('SELECT kind, body, business_id FROM ad_items WHERE id = $1', [br.headers.location.split('/').pop()]);
  assert.equal(item.kind, 'brief'); assert.equal(item.business_id, A); assert.equal(item.body.items[0].headline, 'Original Glow serum');
  const pl = await form(ownerA, A, `/strategy/${id}/plan`, {}, `${mb(A)}/strategy/${id}`);
  assert.match(pl.headers.location, /items\/\d+$/, pl.text.slice(0, 300));
  assert.equal(ai.planSawStrategy, true, 'the plan writer receives the approved strategy');
  const { rows: [plan] } = await pool.query('SELECT kind, status FROM ad_items WHERE id = $1', [pl.headers.location.split('/').pop()]);
  assert.deepEqual([plan.kind, plan.status], ['campaign_draft', 'proposed']);
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM ad_builds WHERE business_id = $1', [A])).rows[0].n, 0, 'nothing built in Meta');
  // Cloudy (Ask) sees the approved strategy and knows Claudia's role.
  const before = ai.bodies.length;
  await form(ownerA, A, '/ask', { question: 'What should we do first?' }, `${mb(A)}?tab=overview`);
  const ask = JSON.stringify(ai.bodies.slice(before));
  assert.match(ask, /approved_campaign_strategy/); assert.match(ask, /Claudia is the strategist/);
});

test('update keeps the same strategy (version + 1, earlier version kept, changes shown)', async () => {
  const { rows: [s] } = await pool.query('SELECT id FROM campaign_strategies WHERE business_id = $1 ORDER BY id LIMIT 1', [A]);
  const r = await form(ownerA, A, `/strategy/${s.id}/update`, {}, `${mb(A)}/strategy/${s.id}`);
  assert.equal(strategyIdOf(r), String(s.id)); assert.equal(await settle(s.id), 'ok');
  const { rows: [x] } = await pool.query('SELECT version, previous, approved_at FROM campaign_strategies WHERE id = $1', [s.id]);
  assert.equal(x.version, 2); assert.equal(x.previous[0].version, 1); assert.equal(x.approved_at, null, 'a new version needs a new approval');
  assert.equal(await approvedStrategy(pool, A), null);
  const page = await ownerA.get(`${mb(A)}/strategy/${s.id}`);
  assert.ok(page.text.includes('data-changes') && page.text.includes('Retargeting'));
});

test('a strategy interrupted by a server restart offers "Run it again" on its page; it reruns the same strategy and keeps earlier versions', async () => {
  const { rows: [s] } = await pool.query('SELECT id, version FROM campaign_strategies WHERE business_id = $1 ORDER BY id LIMIT 1', [A]);
  // A run that was still "running" when the server restarted (15 minutes old): listing it marks it failed.
  await pool.query("UPDATE campaign_strategies SET status = 'running', updated_at = now() - interval '20 minutes' WHERE id = $1", [s.id]);
  await ownerA.get(`${mb(A)}?tab=strategy`).expect(200);
  const failed = await ownerA.get(`${mb(A)}/strategy/${s.id}`).expect(200);
  assert.match(failed.text, /data-failed>This strategy did not complete: The strategy did not finish \(the server restarted\)/);
  assert.match(failed.text, new RegExp(`action="/businesses/${A}/media-buyer/strategy/${s.id}/update"[\\s\\S]*data-update>Run it again`));
  assert.match(failed.text, new RegExp(`The previous version \\(${s.version - 1}\\) is kept`));
  const r = await form(ownerA, A, `/strategy/${s.id}/update`, {}, `${mb(A)}/strategy/${s.id}`);
  assert.equal(strategyIdOf(r), String(s.id), 'the same strategy, not a new one');
  assert.equal(await settle(s.id), 'ok');
  const { rows: [x] } = await pool.query('SELECT version, previous FROM campaign_strategies WHERE id = $1', [s.id]);
  assert.equal(x.version, s.version + 1);
  assert.equal(x.previous[0].version, s.version - 1, 'the last completed version is kept; the failed run adds nothing');
  assert.doesNotMatch((await ownerA.get(`${mb(A)}/strategy/${s.id}`)).text, /data-run-again/, 'no "Run it again" once it has completed');
});

test('isolation and permissions', async () => {
  const { rows: [s] } = await pool.query('SELECT id FROM campaign_strategies WHERE business_id = $1 ORDER BY id LIMIT 1', [A]);
  assert.ok([403, 404].includes((await ownerB.get(`${mb(A)}/strategy/${s.id}`)).status));
  assert.equal((await ownerB.get(`${mb(B)}/strategy/${s.id}`)).status, 404);
  for (const path of ['approve', 'update', 'briefs', 'plan']) assert.equal((await form(ownerB, B, `/strategy/${s.id}/${path}`)).status, 404, path);
  assert.doesNotMatch((await ownerB.get(`${mb(B)}?tab=strategy`)).text, new RegExp(`data-strategy-row="${s.id}"`));
  assert.equal((await staffA.get(`${mb(A)}/strategy/${s.id}`)).status, 403, 'staff have no marketing permission');
  assert.equal((await staffA.get(`${mb(A)}?tab=strategy`)).status, 403);
});

test('daily cap counts new strategies and updates', async () => {
  const { rows: [s] } = await pool.query('SELECT id FROM campaign_strategies WHERE business_id = $1 ORDER BY id LIMIT 1', [B]);
  for (let i = 0; i < 5; i += 1) {
    const r = await form(ownerB, B, `/strategy/${s.id}/update`, {}, `${mb(B)}/strategy/${s.id}`);
    if (r.status === 429) { assert.match(r.text, /strategy limit/); return; }
    await settle(s.id);
  }
  assert.fail('the cap was not reached');
});

test('delivered-customer monitoring signals and audience-plan targeting (pure)', () => {
  const row = (o) => ({ level: 'adset', id: o.id, name: o.id, orders: 0, delivered: 0, cancelled: 0, returned: 0, delivery_rate: null, delivered_customers: 0, repeat_customers: 0, cost_per_delivered_customer: null, spend: 0, ...o });
  const bq = { currency: 'NGN', totals: { orders: 20 }, attribution: [{ level: 'adset', orders: 20 }], from_meta: { spend: 100000, delivered_customers: 10 }, campaigns: [], adsets: [
    row({ id: 'waste', spend: 25000 }),
    row({ id: 'cancels', spend: 20000, delivered: 2, cancelled: 4, returned: 0, delivery_rate: 0.33, delivered_customers: 2, cost_per_delivered_customer: 10000 }),
    row({ id: 'winner', spend: 15000, delivered: 5, delivery_rate: 1, delivered_customers: 5, cost_per_delivered_customer: 3000, repeat_customers: 2 }),
  ] };
  const kinds = buyerSignals(bq, 'act').map((x) => `${x.kind}:${x.id}`);
  assert.deepEqual(kinds.sort(), ['delivered_customer_winner:winner', 'low_delivery_rate:cancels', 'repeat_customers:winner', 'spend_no_delivered_customers:waste'].sort());
  assert.deepEqual(buyerSignals({ ...bq, currency: null }, 'act'), [], 'no Meta spend → no cost signals');
  const t = resolveTargeting({ ad_sets: [{ audience_names: ['A1'], exclusion_names: [] }] }, { plan_id: 1, version: 1, audiences: [{ name: 'A1', meta_status: 'verified_in_meta', meta_options: [{ kind: 'demographic', id: '9', name: 'Parents' }] }], exclusions: [] });
  assert.deepEqual(targetingFields(t[0]), { flexible_spec: [{ demographics: [{ id: '9', name: 'Parents' }] }] });
  assert.equal(resolveTargeting({ ad_sets: [] }, null), null);
  const x = checkStrategy({ summary: 's', objective: { recommended: 'OUTCOME_TRAFFIC' }, target_segments: [], campaigns: [{ name: 'c', audiences: [], budget_share_percent: 50, landing_page: 'not a url', evidence_type: 'estimate' }], creative_briefs: [] },
    { inspection: { checks: [{ area: 'x', status: 'ok', message: 'm' }], blockers: [], facts: { landing_pages: [], business: { website: 'https://a.example' } } }, audiencePlan: null, hasBuyers: false, hasVerifiedResearch: false });
  assert.equal(x.readiness, 'ready'); assert.ok(x.check_notes.some((n) => /50%/.test(n))); assert.equal(x.campaigns[0].landing_page_ok, false);
});
