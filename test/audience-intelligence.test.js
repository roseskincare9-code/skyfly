// Audience Intelligence (Phase 3): an audience plan through a stand-in OpenAI (strict JSON) and a stand-in Meta.
// Checks: connected vs disconnected states (Meta checks done / marked "needs a Meta connection"), evidence rules
// enforced in code (no "your buyers" without delivered Meta buyers, no "verified research" without verified
// research, unknown audience IDs dropped), first-party eligibility from real counts, reach estimates, that Meta is
// only READ, aggregate data only to the AI, update-in-place versioning, re-check without AI, approval → Cloudy,
// permissions (staff) and tenant isolation.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import { setup, resetDatabase, csrfToken, signUp, openClientSignup } from './helpers.js';
import { verifyPlan, approvedAudiencePlan, compareVersions } from '../src/services/audiences.js';

const ADSET = '120000000000777';
const ai = { bodies: [], round: 0 };
const plan = (round) => ({
  summary: round ? 'Updated: lookalikes added.' : 'Start broad in Lagos; test skincare interests against engaged shoppers.',
  audiences: [
    { key: 'broad', name: 'Broad Lagos women', kind: 'broad', tier: 'broad', meta_terms: [], existing_audience_id: '', countries: ['ng'], regions: 'Lagos', age_min: 22, age_max: 45, gender: 'women', why: 'Meta finds buyers itself', buying_intent: 'broad', market_suitability: 'Main market', buyer_quality_link: 'Ad set 777 delivered 1 customer', evidence_type: 'buyer_quality', confidence: 'medium', evidence_basis: '1 delivered customer from ad set 777' },
    { key: 'skin', name: 'Skincare interest', kind: 'interest', tier: 'niche', meta_terms: ['Skin care', 'Nonexistent thing'], existing_audience_id: '', countries: ['NG'], regions: '', age_min: 25, age_max: 40, gender: 'women', why: 'Research buyer group', buying_intent: 'medium', market_suitability: 'Good', buyer_quality_link: 'no buyer evidence yet', evidence_type: 'research_verified', confidence: 'medium', evidence_basis: 'Research finding', },
    { key: 'shop', name: 'Engaged shoppers', kind: 'behavior', tier: 'high_intent', meta_terms: ['Engaged Shoppers'], existing_audience_id: '', countries: ['NG'], regions: '', age_min: 25, age_max: 50, gender: 'all', why: 'Clicked shop buttons recently', buying_intent: 'high', market_suitability: 'Good', buyer_quality_link: 'no buyer evidence yet', evidence_type: 'hypothesis', confidence: 'low', evidence_basis: 'none' },
    { key: 'past', name: 'Past buyers lookalike', kind: 'lookalike', tier: 'high_intent', meta_terms: [], existing_audience_id: round ? '23800000000001' : '999invented', countries: ['NG'], regions: '', age_min: 18, age_max: 65, gender: 'all', why: 'Similar to buyers', buying_intent: 'high', market_suitability: 'Good', buyer_quality_link: 'x', evidence_type: 'estimate', confidence: 'low', evidence_basis: 'x' },
    ...(round ? [{ key: 'new', name: 'New in v2', kind: 'broad', tier: 'broad', meta_terms: [], existing_audience_id: '', countries: ['NG'], regions: '', age_min: 18, age_max: 65, gender: 'all', why: 'w', buying_intent: 'broad', market_suitability: 'm', buyer_quality_link: 'b', evidence_type: 'estimate', confidence: 'low', evidence_basis: 'e' }] : []),
  ],
  exclusions: [{ name: 'Existing customers', kind: 'existing_customers', existing_audience_id: '23800000000001', why: 'Acquire new buyers' }],
  test_structure: { note: 'Three ad sets', duration_days: 7, decision_rule: 'Keep the lowest cost per delivered customer', ad_sets: [
    { name: 'A broad', audience_keys: ['broad'], exclusion_names: ['Existing customers'], budget_share_percent: 40, hypothesis: 'h', success_metric: 'cost per delivered customer', stop_rule: 's' },
    { name: 'B interests', audience_keys: ['skin', 'shop'], exclusion_names: [], budget_share_percent: 60, hypothesis: 'h', success_metric: 'delivered customers', stop_rule: 's' },
  ] },
  first_party: [{ name: 'Delivered customers list', kind: 'purchaser_list', source: 'Skyfly orders', why: 'w' }, { name: '1% lookalike', kind: 'lookalike', source: 'purchasers', why: 'w' }],
  comparison: [{ option: 'Broad', strengths: 's', weaknesses: 'w', when_to_use: 'u' }],
  opportunities: ['o'], open_questions: ['q'],
});
const openai = createServer(async (req, res) => {
  let raw = ''; for await (const c of req) raw += c;
  const body = JSON.parse(raw); ai.bodies.push(body);
  res.writeHead(200, { 'content-type': 'application/json' });
  if (body.text?.format?.name === 'audience_plan') {
    const r = /previous_plan/.test(body.input) ? 1 : 0;
    return res.end(JSON.stringify({ status: 'completed', model: 'gpt-test', usage: { input_tokens: 500, output_tokens: 400 }, output: [{ type: 'message', content: [{ type: 'output_text', text: JSON.stringify(plan(r)) }] }] }));
  }
  res.end(JSON.stringify({ status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: 'Cloudy answer' }] }] }));
});
const meta = { calls: [] };
const metaServer = createServer(async (req, res) => {
  for await (const _ of req); // eslint-disable-line no-unused-vars
  const u = new URL(req.url, 'http://x'); const p = u.pathname.replace(/^\/v\d+\.\d+/, '');
  meta.calls.push({ method: req.method, path: p, type: u.searchParams.get('type'), spec: u.searchParams.get('targeting_spec') });
  const send = (o) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
  if (p === '/search' && u.searchParams.get('type') === 'adinterest') {
    const q = u.searchParams.get('q');
    return send({ data: /nonexistent/i.test(q) ? [] : [{ id: '6003107902433', name: q, audience_size_lower_bound: 300000000, audience_size_upper_bound: 350000000, path: ['Interests', 'Beauty'] }] });
  }
  if (p === '/search' && u.searchParams.get('type') === 'adTargetingCategory') return send({ data: u.searchParams.get('class') === 'behaviors' ? [{ id: '6071631541183', name: 'Engaged Shoppers', audience_size_lower_bound: 20000000, audience_size_upper_bound: 25000000, type: 'behaviors' }] : [] });
  if (/\/customaudiences$/.test(p)) return send({ data: [{ id: '23800000000001', name: 'Website purchasers 180d', subtype: 'WEBSITE', approximate_count_lower_bound: 2000, approximate_count_upper_bound: 2500, operation_status: { code: 200 }, delivery_status: { code: 200 } }] });
  if (/\/delivery_estimate$/.test(p)) return send({ data: [{ estimate_mau_lower_bound: 1500000, estimate_mau_upper_bound: 1800000, estimate_ready: true }] });
  if (/\/insights$/.test(p)) return send({ data: [{ campaign_id: '120000000000111', campaign_name: 'Sales', adset_id: ADSET, adset_name: 'Lagos women', ad_id: '120000000000999', ad_name: 'Ad 1', spend: '5000' }] });
  if (p === '/' && u.searchParams.get('ids')) return send({ [ADSET]: { name: 'Lagos women', targeting: { geo_locations: { countries: ['NG'] }, age_min: 25, age_max: 45 } } });
  if (p === '/me/permissions') return send({ data: ['ads_read', 'ads_management'].map((permission) => ({ permission, status: 'granted' })) });
  if (/^\/act_\d+$/.test(p)) return send({ id: 'act_2222222222', name: 'Test', currency: 'NGN', account_status: 1, min_daily_budget: 100 });
  return send({ data: [] });
});
await Promise.all([openai, metaServer].map((s) => new Promise((r) => s.listen(0, r))));
const { pool, app: expressApp } = setup({ encryptionKey: randomBytes(32), metaGraphBase: `http://127.0.0.1:${metaServer.address().port}/v26.0`, cloudy: null,
  analyst: { apiKey: 'sk-test', model: 'gpt-test', apiBase: `http://127.0.0.1:${openai.address().port}`, timeoutMs: 5000, dailyLimit: 50 },
  research: { webSearch: true, dailyLimit: 5, maxToolCalls: 4, timeoutMs: 5000 } });
const app = expressApp.listen(0);
let ownerA; let ownerB; let staffA; let A; let B;
const mb = (biz) => `/businesses/${biz}/media-buyer`;
const settle = async (id) => { for (let i = 0; i < 100; i += 1) { const { rows: [r] } = await pool.query('SELECT status FROM audience_plans WHERE id = $1', [id]); if (r.status !== 'running') return r.status; await new Promise((s) => setTimeout(s, 50)); } return 'running'; };
const startPlan = async (agent, biz, form = {}) => {
  const _csrf = await csrfToken(agent, `${mb(biz)}?tab=audiences`);
  const res = await agent.post(`${mb(biz)}/audiences`).type('form').send({ _csrf, ...form });
  return { res, id: res.headers.location?.match(/audiences\/(\d+)$/)?.[1] };
};
const order = (biz, { phone, status = 'delivered', consent = true, utm = {} }) => {
  const k = randomBytes(10).toString('hex');
  return pool.query(`INSERT INTO orders (business_id, reference, access_token, customer_name, phone, address, state, currency, total_minor, idempotency_key, request_fingerprint, status, marketing_consent, utm_source, utm_term)
    VALUES ($1, $2, $3, 'Private Person', $4, '5 Private Road', 'Lagos', 'NGN', 1500000, $5, 'fp', $6, $7, $8, $9)`, [biz, `SKY-${k}`, `tok-${k}`, phone, `idem-${k}`, status, consent, utm.source ?? null, utm.term ?? null]);
};

before(async () => {
  await resetDatabase(pool);
  await signUp(app, { name: 'Founder', email: 'founder@skyfly.test' });
  await openClientSignup(pool);
  ownerA = await signUp(app, { name: 'Owner A', email: 'a@aud.test', business: 'Audience A' });
  ownerB = await signUp(app, { name: 'Owner B', email: 'b@aud.test', business: 'Audience B' });
  [A, B] = (await pool.query("SELECT id FROM businesses WHERE name IN ('Audience A', 'Audience B') ORDER BY name")).rows.map((r) => r.id);
  await order(A, { phone: '+2348011112222', utm: { source: 'facebook', term: ADSET } }); // a delivered buyer from a Meta ad set
  await order(B, { phone: '+2348033334444' });
  // A is connected to a (stand-in) Meta ad account; B is not.
  const _csrf = await csrfToken(ownerA, `${mb(A)}?tab=settings`);
  await ownerA.post(`${mb(A)}/connect`).type('form').send({ _csrf, ad_account_id: '2222222222', token: `EAAgood${'t'.repeat(40)}` });
  // A staff member of A (no "marketing" permission).
  staffA = await signUp(app, { name: 'Staff', email: 'staff@aud.test' });
  const { rows: [u] } = await pool.query("SELECT id FROM users WHERE email = 'staff@aud.test'");
  await pool.query("INSERT INTO business_members (business_id, user_id, role) VALUES ($1, $2, 'staff')", [A, u.id]);
});
after(async () => { app.close(); openai.close(); metaServer.close(); await pool.end(); });

test('disconnected: the plan is built, every Meta check is marked "needs a Meta connection", nothing is called', async () => {
  const before = meta.calls.length;
  const { res, id } = await startPlan(ownerB, B, { focus: 'Lagos repeat buyers' });
  assert.equal(res.status, 302, res.text); assert.ok(id);
  assert.equal(await settle(id), 'ok');
  assert.equal(meta.calls.length, before, 'no Meta call without a connection');
  const { rows: [p] } = await pool.query('SELECT * FROM audience_plans WHERE id = $1', [id]);
  assert.equal(p.business_id, B); assert.equal(p.connected, false); assert.equal(p.version, 1);
  const by = Object.fromEntries(p.result.audiences.map((a) => [a.key, a]));
  assert.equal(by.skin.meta_status, 'needs_meta_connection'); assert.equal(by.shop.meta_status, 'needs_meta_connection');
  assert.equal(by.past.meta_status, 'needs_meta_connection'); assert.equal(by.past.existing_audience_id, '', 'an audience ID not in the account is dropped');
  assert.equal(by.broad.evidence_type, 'hypothesis', 'no delivered Meta buyers → cannot claim buyer evidence');
  assert.equal(by.skin.evidence_type, 'research_unverified', 'no verified research → cannot claim verified');
  assert.deepEqual(by.broad.countries, ['NG']);
  assert.ok(p.result.test_structure.ad_sets.every((s) => s.reach.status === 'needs_meta_connection'));
  assert.equal(p.result.first_party.find((f) => f.kind === 'purchaser_list').eligible, 'not_yet');
  const page = await ownerB.get(`${mb(B)}/audiences/${id}`);
  assert.equal(page.status, 200);
  for (const s of ['data-meta-disconnected', 'data-meta-status="needs_meta_connection"', 'data-evidence="hypothesis"', 'data-test-adset', 'data-first-party-kind="purchaser_list"', 'data-recheck', 'data-approve']) assert.ok(page.text.includes(s), s);
});

test('connected: interests and behaviours verified in Meta, audiences read, reach estimated; Meta only read; aggregate data only', async () => {
  const before = meta.calls.length;
  const { id } = await startPlan(ownerA, A, {});
  assert.equal(await settle(id), 'ok');
  const calls = meta.calls.slice(before);
  assert.ok(calls.length > 0);
  assert.ok(calls.every((c) => c.method === 'GET'), 'Meta is only read');
  assert.ok(!calls.some((c) => /\/(campaigns|adsets|ads|adcreatives)$/.test(c.path) || /customaudiences$/.test(c.path) && c.method !== 'GET'), 'nothing created');
  const { rows: [p] } = await pool.query('SELECT * FROM audience_plans WHERE id = $1', [id]);
  assert.equal(p.connected, true); assert.equal(p.ad_account_id, '2222222222'); assert.equal(p.meta_check.existing_audiences, 1);
  const by = Object.fromEntries(p.result.audiences.map((a) => [a.key, a]));
  assert.equal(by.skin.meta_status, 'partly_in_meta');
  assert.deepEqual(by.skin.terms.map((t) => t.status), ['verified_in_meta', 'not_found_in_meta']);
  assert.equal(by.skin.terms[0].match.id, '6003107902433');
  assert.equal(by.shop.meta_status, 'verified_in_meta'); assert.equal(by.shop.terms[0].match.kind, 'behavior');
  assert.equal(by.past.meta_status, 'to_be_created', 'an invented audience ID is not trusted');
  assert.equal(by.broad.evidence_type, 'buyer_quality', 'real delivered buyers from a Meta ad set support it');
  assert.equal(p.result.exclusions[0].meta_status, 'available_in_account');
  const [s1, s2] = p.result.test_structure.ad_sets;
  assert.equal(s1.reach.status, 'estimated'); assert.equal(s1.reach.label, 'medium');
  const spec2 = JSON.parse(calls.filter((c) => /delivery_estimate$/.test(c.path))[1].spec);
  assert.deepEqual(spec2.flexible_spec[0].interests, [{ id: '6003107902433', name: 'Skin care' }]);
  assert.deepEqual(spec2.flexible_spec[0].behaviors, [{ id: '6071631541183', name: 'Engaged Shoppers' }]);
  const spec1 = JSON.parse(calls.filter((c) => /delivery_estimate$/.test(c.path))[0].spec);
  assert.deepEqual(spec1.excluded_custom_audiences, [{ id: '23800000000001' }]); assert.deepEqual(spec1.genders, [2]);
  assert.equal(s2.reach.status, 'estimated');
  assert.equal(p.result.first_party.find((f) => f.kind === 'lookalike').eligible, 'yes', 'a 2000+ audience in the account can seed a lookalike');
  // Scores are explained; high intent + checked in Meta ranks above a hypothesis that is not.
  assert.ok(by.shop.score_reasons.some((r) => /checked in Meta/.test(r)));
  // What the AI was given.
  const body = ai.bodies.filter((b) => b.text?.format?.name === 'audience_plan').at(-1);
  assert.equal(body.tools, undefined, 'no web search for audience plans');
  assert.match(body.input, /Lagos women/, 'past ad set and its buyer quality are given');
  assert.match(body.input, /Website purchasers 180d/);
  assert.doesNotMatch(body.input, /\+2348011112222|Private Person|Private Road/, 'no customer personal data');
  assert.doesNotMatch(body.input, /Audience B|\+2348033334444/, "never another business's data");
  assert.doesNotMatch(body.input, /EAAgood/, 'never the token');
  const page = await ownerA.get(`${mb(A)}/audiences/${id}`);
  for (const s of ['data-meta-connected', 'data-meta-status="verified_in_meta"', 'data-term-status="not_found_in_meta"', 'data-meta-status="partly_in_meta"', 'data-reach="estimated"', 'data-evidence="buyer_quality"', 'Website purchasers 180d']) assert.ok(page.text.includes(s), s);
  assert.doesNotMatch(page.text, /EAAgood/);
});

test('update keeps the same plan (version + 1, earlier version kept, changes shown); re-check uses no AI', async () => {
  const { rows: [p] } = await pool.query('SELECT id FROM audience_plans WHERE business_id = $1 ORDER BY id LIMIT 1', [A]);
  let _csrf = await csrfToken(ownerA, `${mb(A)}/audiences/${p.id}`);
  const n = (await pool.query('SELECT count(*)::int AS n FROM audience_plans WHERE business_id = $1', [A])).rows[0].n;
  const up = await ownerA.post(`${mb(A)}/audiences/${p.id}/update`).type('form').send({ _csrf });
  assert.equal(up.headers.location, `${mb(A)}/audiences/${p.id}`, 'same plan');
  assert.equal(await settle(p.id), 'ok');
  const { rows: [q] } = await pool.query('SELECT * FROM audience_plans WHERE id = $1', [p.id]);
  assert.equal(q.version, 2); assert.equal(q.previous.length, 1); assert.equal(q.previous[0].version, 1);
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM audience_plans WHERE business_id = $1', [A])).rows[0].n, n, 'no duplicate');
  assert.match(ai.bodies.filter((b) => b.text?.format?.name === 'audience_plan').at(-1).input, /previous_plan/);
  assert.equal(q.result.audiences.find((a) => a.key === 'past').meta_status, 'available_in_account');
  const page = await ownerA.get(`${mb(A)}/audiences/${p.id}`);
  assert.ok(page.text.includes('data-changes') && page.text.includes('New in v2'), 'changes since version 1');
  assert.ok(page.text.includes('data-versions'));
  _csrf = await csrfToken(ownerA, `${mb(A)}/audiences/${p.id}`);
  const aiBefore = ai.bodies.length;
  const rc = await ownerA.post(`${mb(A)}/audiences/${p.id}/recheck`).type('form').send({ _csrf });
  assert.equal(rc.status, 302); assert.equal(ai.bodies.length, aiBefore, 're-check makes no AI call');
  const { rows: [r] } = await pool.query('SELECT version, meta_check FROM audience_plans WHERE id = $1', [p.id]);
  assert.equal(r.version, 2); assert.equal(r.meta_check.rechecked, true);
});

test('approval feeds Cloudy and the plan writer', async () => {
  const { rows: [p] } = await pool.query('SELECT id FROM audience_plans WHERE business_id = $1 ORDER BY id LIMIT 1', [A]);
  assert.equal(await approvedAudiencePlan(pool, A), null);
  const _csrf = await csrfToken(ownerA, `${mb(A)}/audiences/${p.id}`);
  assert.equal((await ownerA.post(`${mb(A)}/audiences/${p.id}/approve`).type('form').send({ _csrf })).status, 302);
  const ap = await approvedAudiencePlan(pool, A);
  assert.equal(ap.plan_id, p.id);
  assert.deepEqual(ap.audiences.find((a) => a.name === 'Skincare interest').meta_options, [{ kind: 'interest', id: '6003107902433', name: 'Skin care' }]);
  const before = ai.bodies.length;
  const c2 = await csrfToken(ownerA, `${mb(A)}?tab=overview`);
  await ownerA.post(`${mb(A)}/ask`).type('form').send({ _csrf: c2, question: 'Which audience first?' });
  assert.match(JSON.stringify(ai.bodies.slice(before)), /approved_audience_plan/);
  assert.equal(await approvedAudiencePlan(pool, B), null);
});

test('isolation and permissions: another business and staff cannot see or act on a plan', async () => {
  const { rows: [p] } = await pool.query('SELECT id FROM audience_plans WHERE business_id = $1 ORDER BY id LIMIT 1', [A]);
  assert.ok([403, 404].includes((await ownerB.get(`${mb(A)}/audiences/${p.id}`)).status), "not a member of A's workspace");
  assert.equal((await ownerB.get(`${mb(B)}/audiences/${p.id}`)).status, 404, "A's plan through B's workspace");
  const _csrf = await csrfToken(ownerB, `${mb(B)}?tab=audiences`);
  for (const path of ['approve', 'update', 'recheck']) assert.equal((await ownerB.post(`${mb(B)}/audiences/${p.id}/${path}`).type('form').send({ _csrf })).status, 404, path);
  assert.doesNotMatch((await ownerB.get(`${mb(B)}?tab=audiences`)).text, new RegExp(`data-audience-row="${p.id}"`));
  assert.equal((await staffA.get(`${mb(A)}/audiences/${p.id}`)).status, 403, 'staff have no marketing permission');
  const { rows: [q] } = await pool.query('SELECT business_id, version FROM audience_plans WHERE id = $1', [p.id]);
  assert.equal(q.business_id, A); assert.equal(q.version, 2);
});

test('verifyPlan and compareVersions (pure)', async () => {
  const r = await verifyPlan({ audiences: [{ key: 'k', name: 'N', kind: 'interest', tier: 'niche', meta_terms: ['x'], countries: ['gb', 'GBR'], age_min: 10, age_max: 99, buying_intent: 'high', evidence_type: 'buyer_quality' }], first_party: [{ kind: 'purchaser_list' }] },
    { access: null, consent: { consented_delivered: 150 } });
  assert.deepEqual(r.audiences[0].countries, ['GB']); assert.equal(r.audiences[0].age_min, 18); assert.equal(r.audiences[0].age_max, 65);
  assert.equal(r.audiences[0].evidence_type, 'hypothesis'); assert.deepEqual(r.relabelled, ['N']);
  assert.equal(r.first_party[0].eligible, 'yes');
  assert.deepEqual(compareVersions({ audiences: [{ name: 'b' }, { name: 'a' }] }, { audiences: [{ name: 'a' }, { name: 'c' }] }), { added: ['b'], removed: ['c'], moved: [{ name: 'a', from: 1, to: 2 }] });
});

test('limits: one at a time and a daily cap', async () => {
  const { rows: [{ n }] } = await pool.query("SELECT count(*)::int AS n FROM audit_log WHERE business_id = $1 AND action LIKE 'media_buyer.audiences_%ed' AND action <> 'media_buyer.audiences_approved' AND action <> 'media_buyer.audiences_rechecked'", [B]);
  const { rows: [p] } = await pool.query('SELECT id FROM audience_plans WHERE business_id = $1 ORDER BY id LIMIT 1', [B]);
  for (let i = n; i < 5; i += 1) { // updates of the SAME plan count toward the cap too
    const _csrf = await csrfToken(ownerB, `${mb(B)}/audiences/${p.id}`);
    await ownerB.post(`${mb(B)}/audiences/${p.id}/update`).type('form').send({ _csrf }); await settle(p.id);
  }
  const over = await startPlan(ownerB, B, {});
  assert.equal(over.res.status, 429); assert.match(over.res.text, /audience-plan limit/);
});
