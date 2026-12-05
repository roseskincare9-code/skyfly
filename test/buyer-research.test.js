// Buyer research (Cloudy): a run through a stand-in OpenAI (web search results + a strict-JSON answer) and a
// stand-in Meta (interest search). Checks the evidence rules enforced in code (a "verified" claim needs a page
// the search returned; invented links are removed; contact details are removed), what the AI is given (this
// business's aggregate data only), research memory (updates), approval → Cloudy and the plan writer, the
// research-to-briefs step, limits, and that one business can never see or act on another's research.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import { setup, resetDatabase, csrfToken, signUp, openClientSignup } from './helpers.js';
import { ground, normalUrl, approvedResearch } from '../src/services/research.js';

const ai = { bodies: [] };
const REAL = 'https://www.example-reviews.com/serum-review?utm_source=x';
const answer = () => ({
  summary: 'Demand for brightening serums is strong among women 25-40 in Lagos.',
  demand: {
    problems_solved: [{ text: 'Dark spots after acne.', evidence_type: 'verified_source', confidence: 'high', source_urls: ['https://example-reviews.com/serum-review'] }],
    what_people_look_for: [{ text: 'Fast results.', evidence_type: 'verified_source', confidence: 'medium', source_urls: ['https://invented.example.org/made-up'] }],
    common_questions: [], purchase_considerations: [{ text: 'Price under ₦20,000.', evidence_type: 'own_data', confidence: 'medium', source_urls: [] }],
    by_market: [{ market: 'Lagos', demand_level: 'high', reason: 'Most orders', evidence_type: 'own_data', confidence: 'high', source_urls: [] }],
  },
  intent_signals: [{ tier: 'high', signal: 'People asking where to buy authentic brightening serum', why_this_tier: 'asking where to buy', evidence_type: 'verified_source', confidence: 'medium', source_urls: ['https://forum.example.net/thread/1'] }],
  competitors: [{ name: 'GlowCo', website: 'glowco.example', offering: 'Serum', price_range: '₦15,000', promotions: 'Contact sales@glowco.example or +234 803 123 4567', advertising_approach: 'Instagram reels', customer_praise: 'works', customer_complaints: 'slow delivery', opportunity_for_us: 'faster delivery', evidence_type: 'verified_source', confidence: 'medium', source_urls: ['https://example-reviews.com/serum-review'] }],
  customer_complaints: [{ text: 'Fake products sold online.', evidence_type: 'hypothesis', confidence: 'low', source_urls: [] }],
  buyer_profiles: [{ name: 'Busy professional', who: 'Women 25-40 in Lagos', needs: ['even tone'], motivations: ['confidence'], objections: ['fakes'], interests: ['skin care'], markets: ['Lagos'], purchase_considerations: ['authenticity'], evidence_type: 'estimate', confidence: 'medium', source_urls: [] }],
  audience_strategy: [{ segment: 'Busy professional', approach: 'interest_targeting', meta_interest_keywords: ['Skin care', 'Hyperpigmentation'], locations: 'Lagos', age_range: '25-40', rationale: 'r', evidence_type: 'estimate', confidence: 'medium', source_urls: [] }],
  acquisition_strategy: { first_segment: 'Busy professional', market_priority: ['Lagos'], angles: [{ angle: 'Authentic, delivered fast', for_segment: 'Busy professional', hook: 'h', objection_it_answers: 'fakes' }], landing_page_recommendations: ['Show NAFDAC number'], test_plan: 't', budget_note: 'b', next_steps: ['n'] },
  open_questions: ['q'],
});
const openai = createServer(async (req, res) => {
  let raw = ''; for await (const c of req) raw += c;
  const body = JSON.parse(raw); ai.bodies.push(body);
  res.writeHead(200, { 'content-type': 'application/json' });
  if (body.text?.format?.name === 'buyer_research') {
    return res.end(JSON.stringify({ status: 'completed', model: 'gpt-test', usage: { input_tokens: 900, output_tokens: 700 }, output: [
      { type: 'web_search_call', status: 'completed', action: { type: 'search', query: 'serum', sources: [{ type: 'url', url: REAL }, { type: 'url', url: 'https://forum.example.net/thread/1' }] } },
      { type: 'message', content: [{ type: 'output_text', text: JSON.stringify(answer()), annotations: [{ type: 'url_citation', url: REAL, title: 'Serum review' }] }] },
    ] }));
  }
  // Cloudy (briefs): plain text with a JSON block.
  res.end(JSON.stringify({ status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: '```json\n{"items":[{"title":"Authentic serum","objective":"sales","audience":"a","angle":"a","hook":"h","format":"image","duration":"","script":"","scenes":[],"voiceover":"","caption":"c","headline":"h","cta":"Shop","notes":""}]}\n```' }] }] }));
});
const meta = { calls: [] };
const metaServer = createServer(async (req, res) => {
  for await (const _ of req); // eslint-disable-line no-unused-vars
  const u = new URL(req.url, 'http://x'); const p = u.pathname.replace(/^\/v\d+\.\d+/, ''); meta.calls.push(`${req.method} ${p}?${u.searchParams.get('type') ?? ''}`);
  const send = (o) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
  if (p === '/search') return send({ data: [{ id: '6003', name: `${u.searchParams.get('q')} (interest)`, audience_size_lower_bound: 1000000, audience_size_upper_bound: 1200000, path: ['Interests', 'Beauty'] }] });
  if (p === '/me/permissions') return send({ data: ['ads_read', 'ads_management'].map((permission) => ({ permission, status: 'granted' })) });
  if (/^\/act_\d+$/.test(p)) return send({ id: 'act_1111111111', name: 'Test', currency: 'NGN', account_status: 1, min_daily_budget: 100 });
  if (/promote_pages|adspixels/.test(p)) return send({ data: [] });
  return send({ data: [] });
});
await Promise.all([openai, metaServer].map((s) => new Promise((r) => s.listen(0, r))));
const KEY = randomBytes(32);
const { pool, app: expressApp } = setup({ encryptionKey: KEY, metaGraphBase: `http://127.0.0.1:${metaServer.address().port}/v26.0`, cloudy: null,
  analyst: { apiKey: 'sk-test', model: 'gpt-test', apiBase: `http://127.0.0.1:${openai.address().port}`, timeoutMs: 5000, dailyLimit: 50 },
  research: { webSearch: true, dailyLimit: 4, maxToolCalls: 4, timeoutMs: 5000 } });
const app = expressApp.listen(0);
let ownerA; let ownerB; let A; let B;
const mb = (biz) => `/businesses/${biz}/media-buyer`;
const settle = async (id) => { for (let i = 0; i < 100; i += 1) { const { rows: [r] } = await pool.query('SELECT status FROM research_reports WHERE id = $1', [id]); if (r.status !== 'running') return r.status; await new Promise((s) => setTimeout(s, 50)); } return 'running'; };
const start = async (agent, biz, form) => {
  const _csrf = await csrfToken(agent, `${mb(biz)}?tab=research`);
  const res = await agent.post(`${mb(biz)}/research`).type('form').send({ _csrf, ...form });
  return { res, id: res.headers.location?.match(/research\/(\d+)$/)?.[1] };
};

before(async () => {
  await resetDatabase(pool);
  await signUp(app, { name: 'Founder', email: 'founder@skyfly.test' });
  await openClientSignup(pool);
  ownerA = await signUp(app, { name: 'Owner A', email: 'a@research.test', business: 'Research A' });
  ownerB = await signUp(app, { name: 'Owner B', email: 'b@research.test', business: 'Research B' });
  [A, B] = (await pool.query("SELECT id FROM businesses WHERE name IN ('Research A', 'Research B') ORDER BY name")).rows.map((r) => r.id);
  for (const [biz, phone, state] of [[A, '+2348011112222', 'Lagos'], [B, '+2348033334444', 'Secretstate']]) {
    const k = randomBytes(10).toString('hex');
    await pool.query(`INSERT INTO orders (business_id, reference, access_token, customer_name, phone, address, state, currency, total_minor, idempotency_key, request_fingerprint, status)
      VALUES ($1, $2, $3, 'Private Person', $4, '5 Private Road', $5, 'NGN', 1500000, $6, 'fp', 'delivered')`, [biz, `SKY-${k}`, `tok-${k}`, phone, state, `idem-${k}`]);
  }
  const _csrf = await csrfToken(ownerA, `${mb(A)}?tab=settings`);
  await ownerA.post(`${mb(A)}/connect`).type('form').send({ _csrf, ad_account_id: '1111111111', token: `EAAgood${'t'.repeat(40)}` });
});
after(async () => { app.close(); openai.close(); metaServer.close(); await pool.end(); });

test('evidence rules: verified needs a returned source, invented links removed, contact details removed', () => {
  const { result, downgraded } = ground({ a: [{ text: 'x', evidence_type: 'verified_source', confidence: 'high', source_urls: ['https://made.up/x'] }, { text: 'mail me at a@b.co or +44 7700 900123', evidence_type: 'verified_source', confidence: 'high', source_urls: ['https://ok.example/p/'] }] }, ['https://www.ok.example/p?utm_source=z']);
  assert.equal(downgraded, 1);
  assert.equal(result.a[0].evidence_type, 'hypothesis'); assert.equal(result.a[0].unverified_citation, true); assert.deepEqual(result.a[0].source_urls, []);
  assert.equal(result.a[1].evidence_type, 'verified_source'); assert.deepEqual(result.a[1].source_urls, ['https://ok.example/p/']);
  assert.equal(result.a[1].text, 'mail me at [removed] or [removed]');
  assert.equal(normalUrl('javascript:alert(1)'), null);
});

test('a research run: web search request, aggregate business data only, grounded result, Meta interests', async () => {
  const { res, id } = await start(ownerA, A, { question: 'Research this product and find the people most likely to buy it.', markets: 'Lagos' });
  assert.equal(res.status, 302); assert.ok(id, res.headers.location);
  assert.equal(await settle(id), 'ok');
  const body = ai.bodies.find((b) => b.text?.format?.name === 'buyer_research');
  assert.deepEqual(body.tools, [{ type: 'web_search', search_context_size: 'low' }]);
  assert.equal(body.max_tool_calls, 4); assert.deepEqual(body.include, ['web_search_call.action.sources']); assert.equal(body.text.format.strict, true);
  assert.match(body.input, /Lagos/, 'aggregate order places are given');
  assert.doesNotMatch(body.input, /\+2348011112222|Private Person|Private Road/, 'no customer personal data reaches the AI');
  assert.doesNotMatch(body.input, /Secretstate|Research B/, "never another business's data");
  const { rows: [r] } = await pool.query('SELECT * FROM research_reports WHERE id = $1', [id]);
  assert.equal(r.business_id, A);
  assert.equal(r.result.relabelled_unverified, 1, 'the invented link was caught');
  assert.equal(r.result.demand.what_people_look_for[0].evidence_type, 'hypothesis');
  assert.equal(r.result.demand.problems_solved[0].evidence_type, 'verified_source');
  assert.equal(r.result.intent_signals[0].evidence_type, 'verified_source', 'a search result URL counts as verified');
  assert.equal(r.result.competitors[0].promotions, 'Contact [removed] or [removed]');
  assert.equal(r.sources.length, 2); assert.equal(r.usage.web_searches, 1);
  assert.deepEqual(r.meta_interests.keywords.map((k) => k.options[0].name), ['Skin care (interest)', 'Hyperpigmentation (interest)']);
  assert.ok(meta.calls.every((c) => c.startsWith('GET')), 'research only reads Meta');

  const page = await ownerA.get(`${mb(A)}/research/${id}`);
  assert.equal(page.status, 200);
  for (const s of ['data-evidence="verified_source"', 'data-evidence="hypothesis"', 'its source could not be confirmed', 'data-meta-interests', 'GlowCo', 'data-approve', 'High intent']) assert.ok(page.text.includes(s), s);
  assert.doesNotMatch(page.text, /invented\.example/);
  const tab = await ownerA.get(`${mb(A)}?tab=research`);
  assert.match(tab.text, new RegExp(`data-research-row="${id}"`));
});

test('another business cannot see, approve, update or use the research', async () => {
  const { rows: [r] } = await pool.query('SELECT id FROM research_reports WHERE business_id = $1 ORDER BY id LIMIT 1', [A]);
  assert.equal((await ownerB.get(`${mb(A)}/research/${r.id}`)).status, 404);
  assert.equal((await ownerB.get(`${mb(B)}/research/${r.id}`)).status, 404, "through B's own workspace with A's research ID");
  const _csrf = await csrfToken(ownerB, `${mb(B)}?tab=research`);
  for (const path of ['approve', 'update', 'briefs', 'plan']) {
    const s = (await ownerB.post(`${mb(B)}/research/${r.id}/${path}`).type('form').send({ _csrf })).status;
    assert.equal(s, 404, `${path} → ${s}`);
  }
  assert.doesNotMatch((await ownerB.get(`${mb(B)}?tab=research`)).text, /data-research-row/);
  assert.equal((await pool.query('SELECT approved_at FROM research_reports WHERE id = $1', [r.id])).rows[0].approved_at, null);
  assert.equal(await approvedResearch(pool, B), null);
});

test('approval feeds Cloudy; research → creative briefs; updates keep the history', async () => {
  const { rows: [r] } = await pool.query('SELECT id FROM research_reports WHERE business_id = $1 ORDER BY id LIMIT 1', [A]);
  let _csrf = await csrfToken(ownerA, `${mb(A)}/research/${r.id}`);
  const early = await ownerA.post(`${mb(A)}/research/${r.id}/briefs`).type('form').send({ _csrf });
  assert.equal(early.status, 409, 'campaign work only from approved research');
  assert.equal((await ownerA.post(`${mb(A)}/research/${r.id}/approve`).type('form').send({ _csrf })).status, 302);
  const ap = await approvedResearch(pool, A);
  assert.equal(ap.research_id, r.id); assert.equal(ap.meta_interest_options_checked_in_meta[0].meta_interest, 'Skin care (interest)');
  const before = ai.bodies.length;
  const br = await ownerA.post(`${mb(A)}/research/${r.id}/briefs`).type('form').send({ _csrf });
  assert.equal(br.status, 302); assert.match(br.headers.location, /items\/\d+$/);
  const cloudyCall = JSON.stringify(ai.bodies.slice(before));
  assert.match(cloudyCall, /approved_buyer_research/); assert.match(cloudyCall, /Authentic, delivered fast/);

  _csrf = await csrfToken(ownerA, `${mb(A)}/research/${r.id}`);
  const up = await ownerA.post(`${mb(A)}/research/${r.id}/update`).type('form').send({ _csrf, question: '' });
  const child = up.headers.location?.match(/research\/(\d+)$/)?.[1];
  assert.ok(child); assert.equal(await settle(child), 'ok');
  const { rows: [c] } = await pool.query('SELECT parent_id, question, markets FROM research_reports WHERE id = $1', [child]);
  assert.equal(String(c.parent_id), String(r.id)); assert.match(c.question, /most likely to buy/); assert.equal(c.markets, 'Lagos');
  assert.match(ai.bodies.at(-1).input, /previous_research_to_update/);
});

test('presets start research; the daily limit is enforced', async () => {
  const { id } = await start(ownerA, A, { question: '', preset: '1' });
  assert.ok(id); await settle(id);
  assert.equal((await pool.query('SELECT question FROM research_reports WHERE id = $1', [id])).rows[0].question, 'Find competitors selling similar products.');
  const { res } = await start(ownerA, A, { question: 'One more' }); // 4th today → over the limit of 4? (3 so far + this = 4 allowed)
  if (res.status === 302) await settle(res.headers.location.match(/(\d+)$/)[1]);
  const over = await start(ownerA, A, { question: 'Too many' });
  assert.equal(over.res.status, 429); assert.match(over.res.text, /today&#39;s research limit|today's research limit/);
});
