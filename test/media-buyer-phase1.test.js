// AI Media Buyer phase 1, against a stand-in Meta Marketing API (no real account, nothing can spend):
// choosing the Facebook Page, Instagram account and pixel per ad account (checked with Meta, kept on reconnect,
// used by the build, never another business's), the five objectives and four website events, the status sync
// that separates a local draft from a paused build, an ad in review, an approved ad and a delivering campaign,
// audience / location breakdowns and the funnel costs, and the rule-based optimisation signals.
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import request from 'supertest';
import { setup, resetDatabase, csrfToken, signUp, openClientSignup } from './helpers.js';
import { validatePlan, adsetSettings, stageOf, OBJECTIVES, EVENTS_FOR } from '../src/services/builder.js';
import { resolveIdentity, metricsOf, analysisData } from '../src/services/metaAds.js';
import { signals } from '../src/services/analyst.js';

// ---------- stand-in Meta (state)
const meta = { calls: [], objects: {}, seq: 5000, impressionsToday: 0, review: null };
const PAGES = (act) => [{ id: `pa${act}`, name: 'Main Page' }, { id: `pb${act}`, name: 'Second Page', instagram_business_account: { id: `ig${act}`, username: 'second_ig' } }];
const PIXELS = (act) => [{ id: `x1${act}`, name: 'Old pixel', last_fired_time: null }, { id: `x2${act}`, name: 'Shop pixel', last_fired_time: new Date().toISOString() }];
const metaServer = createServer(async (req, res) => {
  let raw = ''; for await (const c of req) raw += c;
  const u = new URL(req.url, 'http://x'); const token = (u.searchParams.get('access_token') ?? '').slice(0, 4); const p = u.pathname.replace(/^\/v\d+\.\d+/, '');
  const body = raw ? JSON.parse(raw) : null;
  meta.calls.push({ method: req.method, path: p, token, body, query: Object.fromEntries(u.searchParams) });
  const send = (o, s = 200) => { res.writeHead(s, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
  const allowed = { tokA: '111111111', tokB: '222222222' }[token];
  if (!allowed) return send({ error: { message: 'Invalid OAuth access token.', code: 190 } }, 401);
  if (p === '/me/permissions') return send({ data: ['ads_read', 'ads_management', 'pages_show_list', 'business_management', 'pages_read_engagement'].map((permission) => ({ permission, status: 'granted' })) });
  if (p === '/search') return send({ data: [{ key: 'city-x', name: u.searchParams.get('q'), type: 'city', country_code: u.searchParams.get('country_code') }] });
  const ins = /^\/(\d+)\/insights$/.exec(p);
  if (ins) {
    const o = meta.objects[ins[1]];
    if (!o || o.account !== allowed) return send({ error: { message: 'Unsupported get request', code: 100 } }, 400);
    const today = u.searchParams.get('date_preset') === 'today';
    return send({ data: [{ impressions: String(today ? meta.impressionsToday : meta.impressionsToday + 500), spend: today ? '12.5' : '40' }] });
  }
  const obj = /^\/(\d+)$/.exec(p);
  if (obj) {
    const o = meta.objects[obj[1]];
    if (!o || o.account !== allowed) return send({ error: { message: 'Unsupported get request', code: 100 } }, 400);
    if (req.method === 'POST') { o.status = body.status; o.effective_status = body.status === 'ACTIVE' ? 'PENDING_REVIEW' : body.status; return send({ success: true }); }
    return send({ id: o.id, name: o.name, status: o.status, effective_status: o.effective_status, ...(o.edge === 'ads' && meta.review ? { ad_review_feedback: meta.review } : {}) });
  }
  const m = /^\/act_(\d+)(\/[a-z_]+)?$/.exec(p);
  if (!m || m[1] !== allowed) return send({ error: { message: '(#200) no permission', code: 200 } }, 403);
  const act = m[1]; const edge = m[2]?.slice(1);
  if (!edge) return send({ id: `act_${act}`, name: `Account ${act}`, currency: 'GBP', account_status: 1, disable_reason: 0, timezone_name: 'Europe/London', min_daily_budget: 100 });
  if (edge === 'promote_pages') return send({ data: PAGES(act).map((pg) => (/instagram/.test(u.searchParams.get('fields') ?? '') ? pg : { id: pg.id, name: pg.name })) });
  if (edge === 'adspixels') return send({ data: PIXELS(act) });
  if (edge === 'insights') {
    const b = u.searchParams.get('breakdowns');
    const row = (extra, spend, purchases) => ({ ...extra, spend: String(spend), impressions: '5000', reach: '4000', clicks: '100', inline_link_clicks: '80', ctr: '2', cpc: '0.5', cpm: '10', frequency: '1.2',
      actions: [{ action_type: 'landing_page_view', value: '40' }, { action_type: 'add_to_cart', value: '8' }, { action_type: 'initiate_checkout', value: '4' }, ...(purchases ? [{ action_type: 'purchase', value: String(purchases) }] : [])],
      action_values: purchases ? [{ action_type: 'purchase', value: String(purchases * 30) }] : [] });
    if (b === 'age,gender') return send({ data: [row({ age: '25-34', gender: 'female' }, 60, 3), row({ age: '45-54', gender: 'male' }, 40, 0)] });
    if (b === 'country') return send({ data: [row({ country: 'GB' }, 100, 3)] });
    if (b === 'region') return send({ data: [row({ region: 'London' }, 70, 3), row({ region: 'Wales' }, 30, 0)] });
    return send({ data: u.searchParams.get('level') ? [] : [row({}, 100, 3)] });
  }
  if (req.method === 'POST' && ['campaigns', 'adsets', 'adimages', 'adcreatives', 'ads'].includes(edge)) {
    if (edge === 'adimages') return send({ images: { bytes: { hash: `hash${body.bytes.length}` } } });
    const id = String(meta.seq++);
    meta.objects[id] = { id, edge, account: act, name: body.name, status: body.status ?? null, effective_status: body.status ?? null, body };
    return send({ id });
  }
  if (req.method === 'GET' && ['campaigns', 'adsets', 'ads', 'adcreatives'].includes(edge)) return send({ data: [] });
  send({ error: { message: `not mocked ${p}` } }, 404);
});
const posts = (edge) => meta.calls.filter((c) => c.method === 'POST' && c.path.endsWith(`/${edge}`));
await new Promise((r) => metaServer.listen(0, r));

const { pool, app: expressApp, config } = setup({ metaGraphBase: `http://127.0.0.1:${metaServer.address().port}/v26.0`, encryptionKey: randomBytes(32) });
const app = expressApp.listen(0);
let ownerA; let ownerB; let A; let B;
const TOK = (t) => `${t}${'z'.repeat(40)}`;
const post = async (agent, path, form = {}) => { const _csrf = await csrfToken(agent, `/businesses/${path.match(/\/businesses\/(\d+)/)[1]}/subscription`); return agent.post(path).type('form').send({ _csrf, ...form }); };
const mb = (biz) => `/businesses/${biz}/media-buyer`;
const png = Buffer.from('89504e470d0a1a0a0000000d4948445200000001000000010806000000', 'hex');
const planOf = (over = {}) => ({
  name: 'UK serum test', objective: 'OUTCOME_SALES', conversion_event: 'PURCHASE', rationale: 'r', why_this_structure: 'w', destination_url: 'https://shop.test/serum', duration_days: 7, testing_strategy: 't', optimization_strategy: 'o',
  ad_sets: [{ name: 'UK women', audience_hypothesis: 'h', daily_budget: 10, country: 'GB', cities: [], age_min: 25, age_max: 45, gender: 'women', advantage_audience: false, audience_names: [], exclusion_names: [],
    ads: [{ name: 'Ad one', angle: 'a', creative_id: '', creative_brief: '', primary_text: 'Serum £30', headline: 'Glow', description: 'UK delivery', call_to_action: 'SHOP_NOW' }] }],
  ...over,
});
// A plan as the AI would have saved it (the AI itself is tested elsewhere): a proposed campaign_draft item.
const savePlan = async (biz, account, plan) => (await pool.query(
  "INSERT INTO ad_items (business_id, kind, title, body, status, data_basis, ad_account_id) VALUES ($1, 'campaign_draft', 'Campaign plan', $2, 'proposed', 'test', $3) RETURNING id",
  [biz, JSON.stringify({ format: 'plan', plan, check: { errors: [], warnings: [] }, engine: 'chatgpt', model: 'test' }), account])).rows[0].id;

before(async () => {
  await resetDatabase(pool);
  await signUp(app, { name: 'Founder', email: 'founder@skyfly.test' });
  await openClientSignup(pool);
  ownerA = await signUp(app, { name: 'Owner A', email: 'a@uk.test', business: 'UK Shop' });
  ownerB = await signUp(app, { name: 'Owner B', email: 'b@other.test', business: 'Other Shop' });
  [A, B] = await Promise.all(['UK Shop', 'Other Shop'].map(async (n) => (await pool.query('SELECT id FROM businesses WHERE name = $1', [n])).rows[0].id));
  assert.equal((await post(ownerA, `${mb(A)}/connect`, { ad_account_id: '111111111', token: TOK('tokA') })).status, 302);
  assert.equal((await post(ownerB, `${mb(B)}/connect`, { ad_account_id: '222222222', token: TOK('tokB') })).status, 302);
  const _csrf = await csrfToken(ownerA, `${mb(A)}?tab=creatives`);
  await ownerA.post(`${mb(A)}/creatives`).field('_csrf', _csrf).field('kind', 'image').attach('file', png, { filename: 'serum.png', contentType: 'image/png' }).expect(302);
});
after(async () => { app.close(); metaServer.close(); await pool.end(); });

describe('ad identity: Page, Instagram and pixel per ad account', () => {
  test('the connection lists every Page (with its Instagram) and pixel; the System User method is labelled interim', async () => {
    await post(ownerA, `${mb(A)}/accounts/111111111/health`);
    const page = await ownerA.get(`${mb(A)}?tab=settings`).expect(200);
    assert.match(page.text, /data-identity-form/);
    for (const s of ['Main Page', 'Second Page (Instagram @second_ig)', 'Shop pixel (x2111111111)', 'None: Facebook only', 'data-identity-default']) assert.ok(page.text.includes(s), s);
    assert.match(page.text, /System User token \(interim method\)/); assert.match(page.text, /data-interim-note/);
    assert.doesNotMatch(page.text, /tokA/, 'the token is never shown');
  });

  test('a choice is checked with Meta: another account\'s Page or pixel, or an Instagram account not linked to the Page, is refused', async () => {
    let r = await post(ownerA, `${mb(A)}/accounts/111111111/identity`, { page_id: 'pa222222222', pixel_id: 'x2111111111' });
    assert.equal(r.status, 400);
    r = await post(ownerA, `${mb(A)}/accounts/111111111/identity`, { page_id: 'pb111111111', pixel_id: 'x2222222222' });
    assert.equal(r.status, 400);
    r = await post(ownerA, `${mb(A)}/accounts/111111111/identity`, { page_id: 'pa111111111', pixel_id: 'x2111111111', instagram_id: 'ig111111111' });
    assert.equal(r.status, 400, 'the Instagram account belongs to the other Page');
    // Another business cannot set (or probe) this business's account.
    assert.equal((await post(ownerB, `${mb(B)}/accounts/111111111/identity`, { page_id: 'pb111111111' })).status, 404);
    const { rows: [c] } = await pool.query('SELECT page_id, pixel_id, identity_chosen_at FROM ad_connections WHERE business_id = $1', [A]);
    assert.deepEqual([c.page_id, c.pixel_id, c.identity_chosen_at], ['pa111111111', 'x1111111111', null], 'nothing saved');
  });

  test('a valid choice is saved, shown, kept when the account is reconnected, and audited', async () => {
    const r = await post(ownerA, `${mb(A)}/accounts/111111111/identity`, { page_id: 'pb111111111', pixel_id: 'x2111111111', instagram_id: 'ig111111111' });
    assert.match(r.headers.location, /done=identity/);
    await post(ownerA, `${mb(A)}/connect`, { ad_account_id: '111111111', token: TOK('tokA') });
    const { rows: [c] } = await pool.query('SELECT page_id, page_name, pixel_id, pixel_name, instagram_id, instagram_username FROM ad_connections WHERE business_id = $1', [A]);
    assert.deepEqual(c, { page_id: 'pb111111111', page_name: 'Second Page', pixel_id: 'x2111111111', pixel_name: 'Shop pixel', instagram_id: 'ig111111111', instagram_username: 'second_ig' });
    const page = await ownerA.get(`${mb(A)}?tab=settings`).expect(200);
    assert.match(page.text, /Instagram: @second_ig/); assert.doesNotMatch(page.text, /data-identity-default/);
    assert.ok((await pool.query("SELECT 1 FROM audit_log WHERE action = 'media_buyer.identity_chosen' AND business_id = $1", [A])).rowCount);
  });

  test('resolveIdentity: a chosen Page or pixel that disappeared is an error, never a silent switch', () => {
    const health = { pages: [{ id: 'p1', name: 'One', instagram: null }], pixels: [{ id: 'x1', name: 'Px' }] };
    const gone = resolveIdentity({ page_id: 'p9', page_name: 'Gone', pixel_id: 'x9' }, health);
    assert.equal(gone.page, null); assert.equal(gone.pixel, null); assert.equal(gone.errors.length, 2);
    const none = resolveIdentity({ page_id: 'p1', pixel_id: 'x1', instagram_id: 'none' }, { ...health, pages: [{ id: 'p1', name: 'One', instagram: { id: 'i1' } }] });
    assert.equal(none.instagram, null, 'Facebook only');
    const unchosen = resolveIdentity(null, { pages: [{ id: 'p1' }, { id: 'p2' }], pixels: [{ id: 'x1' }, { id: 'x2' }] });
    assert.equal(unchosen.warnings.length, 2, 'the owner is told to choose');
  });
});

describe('objectives and events', () => {
  const ctx = { images: [{ id: 1 }], profile: {}, pages: [], publicBaseUrl: 'https://shop.test' };
  const health = { account: { status_code: 1, min_daily_budget: 1 }, pages: [{ id: 'p1', name: 'P' }], pixels: [{ id: 'x1', last_fired_time: 'now' }] };
  const withImg = (over) => { const p = planOf(over); p.ad_sets[0].ads[0].creative_id = '1'; return p; };

  test('sales optimises for Purchase, InitiateCheckout, AddToCart or ViewContent; a non-purchase event is warned', () => {
    for (const ev of ['PURCHASE', 'INITIATED_CHECKOUT', 'ADD_TO_CART', 'CONTENT_VIEW']) {
      const c = validatePlan(withImg({ conversion_event: ev }), { ...ctx, health });
      assert.deepEqual(c.errors, [], ev);
      assert.equal(c.warnings.some((w) => /not Purchase/.test(w)), ev !== 'PURCHASE', ev);
    }
    assert.ok(validatePlan(withImg({ conversion_event: 'LEAD' }), { ...ctx, health }).errors.some((e) => /optimises for/.test(e)));
    assert.ok(validatePlan(withImg({}), { ...ctx, health: { ...health, pixels: [] } }).errors.some((e) => /no pixel/.test(e)));
  });

  test('traffic, awareness and engagement use no pixel event; leads needs Lead', () => {
    for (const o of ['OUTCOME_TRAFFIC', 'OUTCOME_AWARENESS', 'OUTCOME_ENGAGEMENT']) {
      assert.deepEqual(validatePlan(withImg({ objective: o, conversion_event: 'NONE' }), { ...ctx, health: { ...health, pixels: [] } }).errors, [], o);
      assert.ok(validatePlan(withImg({ objective: o, conversion_event: 'PURCHASE' }), { ...ctx, health }).errors.length, o);
    }
    assert.deepEqual(validatePlan(withImg({ objective: 'OUTCOME_LEADS', conversion_event: 'LEAD' }), { ...ctx, health }).errors, []);
    assert.deepEqual(OBJECTIVES.filter((o) => !EVENTS_FOR[o]), []);
  });

  test('ad set settings per objective', () => {
    const px = { id: 'x1' };
    assert.deepEqual(adsetSettings(planOf({ conversion_event: 'ADD_TO_CART' }), px), { billing_event: 'IMPRESSIONS', optimization_goal: 'OFFSITE_CONVERSIONS', destination_type: 'WEBSITE', promoted_object: { pixel_id: 'x1', custom_event_type: 'ADD_TO_CART' } });
    assert.deepEqual(adsetSettings(planOf({ objective: 'OUTCOME_TRAFFIC', conversion_event: 'NONE' }), px), { billing_event: 'IMPRESSIONS', optimization_goal: 'LANDING_PAGE_VIEWS', destination_type: 'WEBSITE' });
    assert.deepEqual(adsetSettings(planOf({ objective: 'OUTCOME_AWARENESS', conversion_event: 'NONE' }), px), { billing_event: 'IMPRESSIONS', optimization_goal: 'REACH' });
    assert.equal(adsetSettings(planOf({ objective: 'OUTCOME_ENGAGEMENT', conversion_event: 'NONE' }), px).optimization_goal, 'POST_ENGAGEMENT');
  });
});

describe('build uses the chosen identity; status sync separates every stage', () => {
  let itemId; let build;
  test('preview shows account, objective, event, pixel, identity, audience, budget, creative and URL before approval', async () => {
    const { rows: [img] } = await pool.query('SELECT id FROM ad_creatives WHERE business_id = $1', [A]);
    const plan = planOf({ conversion_event: 'INITIATED_CHECKOUT' }); plan.ad_sets[0].ads[0].creative_id = String(img.id);
    itemId = await savePlan(A, '111111111', plan);
    await post(ownerA, `${mb(A)}/items/${itemId}/plan`, { budget_0: '10' }); // re-check with the chosen identity
    const page = await ownerA.get(`${mb(A)}/items/${itemId}`).expect(200);
    for (const s of ['act_111111111', 'SALES', 'InitiateCheckout', 'x2111111111', 'Second Page', '@second_ig', 'GB (whole country)', 'Ages 25-45, women', 'https://shop.test/serum', 'data-approve']) assert.ok(page.text.includes(s), s);
    assert.equal(posts('campaigns').length, 0, 'nothing in Meta before approval');
  });

  test('the build uses the chosen Page, Instagram account and pixel, all PAUSED', async () => {
    const r = await post(ownerA, `${mb(A)}/items/${itemId}/approve`);
    assert.match(r.headers.location, /done=built/);
    const [s] = posts('adsets'); const [cr] = posts('adcreatives');
    assert.deepEqual(s.body.promoted_object, { pixel_id: 'x2111111111', custom_event_type: 'INITIATED_CHECKOUT' });
    assert.equal(cr.body.object_story_spec.page_id, 'pb111111111'); assert.equal(cr.body.object_story_spec.instagram_user_id, 'ig111111111');
    assert.ok(meta.calls.every((x) => x.method !== 'POST' || !x.body?.status || x.body.status === 'PAUSED'), 'nothing activated');
    build = (await pool.query('SELECT * FROM ad_builds WHERE ad_item_id = $1', [itemId])).rows[0];
    assert.equal(build.status, 'built'); assert.equal(build.launch_result.identity.page.id, 'pb111111111');
  });

  test('status sync (read only): created_paused → in_review → rejected → approved → delivering; nothing is written to Meta', async () => {
    const writes = () => meta.calls.filter((x) => x.method === 'POST').length;
    const sync = async () => { await post(ownerA, `${mb(A)}/builds/${build.id}/sync`); return (await pool.query('SELECT meta_sync FROM ad_builds WHERE id = $1', [build.id])).rows[0].meta_sync; };
    let n = writes();
    assert.equal((await sync()).stage, 'created_paused');
    assert.equal(writes(), n);
    // Simulate Meta's side moving on (the owner launched in Ads Manager); Skyfly only reads.
    const ids = build.steps.filter((x) => x.meta_id).map((x) => x.meta_id);
    const setAll = (edge, status, eff) => ids.forEach((id) => { const o = meta.objects[id]; if (o && o.edge === edge) Object.assign(o, { status, effective_status: eff }); });
    setAll('campaigns', 'ACTIVE', 'ACTIVE'); setAll('adsets', 'ACTIVE', 'ACTIVE'); setAll('ads', 'ACTIVE', 'PENDING_REVIEW');
    assert.equal((await sync()).stage, 'in_review');
    meta.review = { global: { 'Body text': 'The ad makes a claim Meta does not allow.' } };
    setAll('ads', 'ACTIVE', 'DISAPPROVED');
    let s = await sync();
    assert.equal(s.stage, 'rejected'); assert.match(s.ads[0].review_feedback, /claim/);
    assert.match((await ownerA.get(`${mb(A)}/items/${itemId}`)).text, /data-review-feedback/);
    meta.review = null; setAll('ads', 'ACTIVE', 'ACTIVE');
    assert.equal((await sync()).stage, 'approved', 'active, but no impressions today');
    meta.impressionsToday = 250;
    s = await sync();
    assert.equal(s.stage, 'delivering'); assert.equal(s.impressions_today, 250);
    const page = await ownerA.get(`${mb(A)}/items/${itemId}`).expect(200);
    assert.match(page.text, /data-stage="delivering"/); assert.match(page.text, /Meta-reported/);
    assert.equal(writes(), n, 'sync never writes to Meta');
    assert.equal((await post(ownerB, `${mb(B)}/builds/${build.id}/sync`)).status, 404, 'another business cannot read it');
  });

  test('stageOf: a plan that was never built is a local draft, whatever the database says', () => {
    assert.equal(stageOf(null, null), 'local_draft');
    assert.equal(stageOf({ status: 'failed' }, { campaign: { status: 'ACTIVE' }, ads: [{ effective_status: 'ACTIVE' }], impressions_today: 9 }), 'local_draft');
    assert.equal(stageOf({ status: 'launched' }, { campaign: { status: 'PAUSED' }, ads: [{ effective_status: 'CAMPAIGN_PAUSED' }] }), 'paused');
  });
});

describe('analytics breakdowns and signals', () => {
  test('funnel costs are computed from Meta\'s numbers; missing ones stay empty', () => {
    const m = metricsOf({ spend: '100', impressions: '1000', actions: [{ action_type: 'landing_page_view', value: '40' }, { action_type: 'add_to_cart', value: '8' }] });
    assert.equal(m.cost_per_landing_page_view, 2.5); assert.equal(m.cost_per_add_to_cart, 12.5);
    assert.equal(m.cost_per_initiate_checkout, null); assert.equal(m.cpa, null); assert.equal(m.roas, null);
  });

  test('the analysis data carries age/gender, country and region breakdowns from Meta for this account only', async () => {
    const d = await analysisData(pool, config, A, '111111111', { period: 'last_7d' });
    assert.deepEqual(d.breakdowns.age_gender.map((r) => `${r.age}/${r.gender}`), ['25-34/female', '45-54/male']);
    assert.equal(d.breakdowns.region[1].region, 'Wales'); assert.equal(d.breakdowns.country[0].metrics.purchases, 3);
    assert.ok(meta.calls.filter((c) => c.query.breakdowns).every((c) => c.path === '/act_111111111/insights'));
    await assert.rejects(analysisData(pool, config, B, '111111111'), /not connected to this business/);
  });

  test('signals: spend with no results by audience and location, landing-page drop-off, overlapping ad sets', () => {
    const z = (spend, purchases = 0, extra = {}) => ({ spend, impressions: 5000, purchases, leads: 0, ...extra });
    const d = {
      account: { id: '1', name: 'Acc' }, totals: { spend: 100, impressions: 20000, purchases: 0, link_clicks: 50, landing_page_views: 150, add_to_cart: 0, initiate_checkout: 0 },
      campaigns: [], ads: [],
      adsets: [{ id: 's1', name: 'One', status: 'ACTIVE', targeting: { countries: ['GB'], age: '25-45', genders: 'all' } }, { id: 's2', name: 'Two', status: 'ACTIVE', targeting: { countries: ['GB'], age: '25-45', genders: 'all' } }],
      breakdowns: { age_gender: [{ age: '45-54', gender: 'male', metrics: z(40) }], country: [], region: [{ region: 'Wales', metrics: z(30) }, { region: 'Kent', metrics: z(5) }] },
    };
    const kinds = signals(d).map((s) => `${s.kind}:${s.name}`);
    assert.ok(kinds.includes('poor_audience:audience 45-54 male'), kinds.join());
    assert.ok(kinds.includes('poor_location:location Wales')); assert.ok(!kinds.some((k) => /Kent/.test(k)), 'small spend is not flagged');
    assert.ok(kinds.includes('landing_page:Acc')); assert.ok(kinds.includes('audience_overlap:Two'));
  });
});
