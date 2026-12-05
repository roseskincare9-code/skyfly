// The production validation job (scripts/validate-media-buyer.mjs), run end to end against a stand-in Meta API
// and a stand-in OpenAI: check (assets must belong to the account and be linked), identity, plan (reduced to one
// ad set / one ad at Meta's minimum, the business's own page image converted to JPEG), build (all PAUSED, read
// back), sync. Also: a wrong Page or Instagram account stops it without changing anything; it never activates.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { randomBytes, createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import sharp from 'sharp';
import { setup, resetDatabase, csrfToken, signUp, openClientSignup } from './helpers.js';
import { URL_TAGS } from '../src/services/buyerQuality.js';

const run = promisify(execFile);
const meta = { calls: [], objects: {}, seq: 9000 };
const metaServer = createServer(async (req, res) => {
  let raw = ''; for await (const c of req) raw += c;
  const u = new URL(req.url, 'http://x'); const p = u.pathname.replace(/^\/v\d+\.\d+/, ''); const body = raw ? JSON.parse(raw) : null;
  meta.calls.push({ method: req.method, path: p, body });
  const send = (o, s = 200) => { res.writeHead(s, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
  if (!(u.searchParams.get('access_token') ?? '').startsWith('EAAgood')) return send({ error: { message: 'Invalid OAuth access token.', code: 190 } }, 401);
  if (p === '/me/permissions') return send({ data: ['ads_read', 'ads_management', 'business_management', 'pages_show_list', 'pages_read_engagement'].map((permission) => ({ permission, status: 'granted' })) });
  const ins = /^\/(\d+)\/insights$/.exec(p); if (ins) return send({ data: [{ impressions: '0', spend: '0' }] });
  const obj = /^\/(\d+)$/.exec(p);
  if (obj) { const o = meta.objects[obj[1]]; if (!o) return send({ error: { message: 'Unsupported get request', code: 100 } }, 400); if (req.method === 'POST') { o.status = body.status; return send({ success: true }); } return send({ id: o.id, name: o.name, status: o.status, effective_status: o.status }); }
  const m = /^\/act_(\d+)(\/[a-z_]+)?$/.exec(p);
  if (!m || m[1] !== '1748876806431046') return send({ error: { message: '(#200) no permission', code: 200 } }, 403);
  const edge = m[2]?.slice(1);
  if (!edge) return send({ id: 'act_1748876806431046', name: 'Skinglow', currency: 'NGN', account_status: 1, timezone_name: 'Africa/Lagos', min_daily_budget: 137701 });
  if (edge === 'promote_pages') return send({ data: [{ id: '1338986375959427', name: 'Everything-skinbeauty' }, { id: '102496176129132', name: 'larose health&wellness', ...(/instagram/.test(u.searchParams.get('fields') ?? '') ? { instagram_business_account: { id: '17841454387855472', username: 'larose.skincare5' } } : {}) }] });
  if (edge === 'adspixels') return send({ data: [{ id: '1395209215400304', name: 'skincare', last_fired_time: new Date().toISOString() }] });
  if (edge === 'insights') return send({ data: [] });
  if (req.method === 'POST') {
    if (edge === 'adimages') return send({ images: { x: { hash: 'h1' } } });
    const id = String(meta.seq++); meta.objects[id] = { id, edge, name: body.name, status: body.status ?? null, body }; return send({ id });
  }
  return send({ data: [] });
});
const ai = { calls: 0 };
const openai = createServer(async (req, res) => {
  let raw = ''; for await (const c of req) raw += c; ai.calls += 1; ai.last = raw;
  const ad = (n) => ({ name: `Ad ${n}`, angle: 'a', creative_id: '', creative_brief: 'b', primary_text: 'Glow serum. UK delivery.', headline: 'Glow', description: 'Order now', call_to_action: 'SHOP_NOW' });
  const set = (n) => ({ name: `Set ${n}`, audience_hypothesis: 'h', daily_budget: 5000, country: 'GB', cities: [], age_min: 25, age_max: 55, gender: 'women', advantage_audience: false, audience_names: [], exclusion_names: [], ads: [ad(1), ad(2)] });
  const plan = { name: 'Laros UK test', objective: 'OUTCOME_SALES', conversion_event: 'PURCHASE', rationale: 'r', why_this_structure: 'w', destination_url: 'https://example.com/', duration_days: 7, testing_strategy: 't', optimization_strategy: 'o', ad_sets: [set(1), set(2)] };
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ status: 'completed', usage: { input_tokens: 5, output_tokens: 5 }, output: [{ type: 'message', content: [{ type: 'output_text', text: JSON.stringify(plan) }] }] }));
});
await Promise.all([metaServer, openai].map((s) => new Promise((r) => s.listen(0, r))));
const KEY = randomBytes(32);
const GRAPH = `http://127.0.0.1:${metaServer.address().port}/v26.0`;
const { pool, app: expressApp } = setup({ metaGraphBase: GRAPH, encryptionKey: KEY });
const app = expressApp.listen(0);
let owner; let biz;
const env = (steps, over = {}) => ({ ...process.env, NODE_ENV: 'development', SESSION_SECRET: 'x'.repeat(40), SKYFLY_ENCRYPTION_KEY: KEY.toString('base64'), META_GRAPH_BASE: GRAPH,
  OPENAI_API_KEY: `sk-proj-${'c'.repeat(40)}`, OPENAI_API_BASE: `http://127.0.0.1:${openai.address().port}`, OPENAI_MODEL: 'gpt-test', PUBLIC_BASE_URL: 'https://getskyfly.com',
  BUSINESS_ID: String(biz), AD_ACCOUNT: '1748876806431046', PAGE_ID: '102496176129132', INSTAGRAM_ID: '17841454387855472', PIXEL_ID: '1395209215400304', DESTINATION_SLUG: 'larose-uk', STEPS: steps, ...over });
const job = async (steps, over) => { try { const r = await run('node', ['scripts/validate-media-buyer.mjs'], { env: env(steps, over) }); return { code: 0, out: r.stdout }; } catch (e) { return { code: e.code, out: e.stdout }; } };

before(async () => {
  await resetDatabase(pool);
  await signUp(app, { name: 'Founder', email: 'founder@skyfly.test' });
  await openClientSignup(pool);
  owner = await signUp(app, { name: 'Owner', email: 'o@larose.test', business: 'Larose Test' });
  biz = (await pool.query("SELECT id FROM businesses WHERE name = 'Larose Test'")).rows[0].id;
  // The business's own published page with one (WebP) product image.
  const webp = await sharp(randomBytes(300 * 300 * 3), { raw: { width: 300, height: 300, channels: 3 } }).webp({ quality: 90 }).toBuffer();
  const { rows: [lp] } = await pool.query("INSERT INTO landing_pages (business_id, name, slug, status) VALUES ($1, 'Laros UK', 'larose-uk', 'active') RETURNING id", [biz]);
  const { rows: [v] } = await pool.query("INSERT INTO page_versions (landing_page_id, source_name, entry_path, file_count, total_bytes) VALUES ($1, 'x.zip', 'index.html', 1, $2) RETURNING id", [lp.id, webp.length]);
  const sha = createHash('sha256').update(webp).digest('hex');
  await pool.query('INSERT INTO page_blobs (sha256, size, data) VALUES ($1, $2, $3)', [sha, webp.length, webp]);
  await pool.query("INSERT INTO page_files (version_id, path, content_type, size, sha256) VALUES ($1, 'img/serum.webp', 'image/webp', $2, $3)", [v.id, webp.length, sha]);
  await pool.query('UPDATE landing_pages SET published_version_id = $2 WHERE id = $1', [lp.id, v.id]);
  assert.ok(webp.length > 20000, `test image ${webp.length} bytes`);
});
after(async () => { app.close(); metaServer.close(); openai.close(); await pool.end(); });

test('before the owner connects the account, check stops and says so', async () => {
  const r = await job('check');
  assert.equal(r.code, 1); assert.match(r.out, /not connected to business/);
});

test('check → identity → plan → build → sync: one PAUSED campaign at the minimum budget, read back, nothing activated', async () => {
  const _csrf = await csrfToken(owner, `/businesses/${biz}/subscription`);
  assert.equal((await owner.post(`/businesses/${biz}/media-buyer/connect`).type('form').send({ _csrf, ad_account_id: '1748876806431046', token: `EAAgood${'t'.repeat(40)}` })).status, 302);
  const r = await job('check,identity,plan,build,sync');
  assert.equal(r.code, 0, r.out);
  for (const s of ['PASS Page 102496176129132 is listed', 'PASS Pixel 1395209215400304 is listed', 'PASS Instagram 17841454387855472 is linked to Page 102496176129132', 'VALIDATION STEPS PASSED', 'created_paused', 'PASS campaign, ad set and ad are PAUSED in Meta', 'PASS no spend'])
    assert.ok(r.out.replace(/mbv |\s+/g, ' ').includes(s.replace(/\s+/g, ' ')), `${s}\n${r.out}`);
  assert.doesNotMatch(r.out, /EAAgood/, 'token never printed');
  const posts = (edge) => meta.calls.filter((c) => c.method === 'POST' && c.path.endsWith(`/${edge}`));
  assert.equal(posts('campaigns').length, 1); assert.equal(posts('adsets').length, 1); assert.equal(posts('ads').length, 1);
  const [s] = posts('adsets'); const [cr] = posts('adcreatives');
  assert.equal(s.body.daily_budget, '137701', 'Meta minimum (₦1,377.01)');
  assert.deepEqual(s.body.promoted_object, { pixel_id: '1395209215400304', custom_event_type: 'PURCHASE' });
  assert.equal(cr.body.object_story_spec.page_id, '102496176129132'); assert.equal(cr.body.object_story_spec.instagram_user_id, '17841454387855472');
  assert.equal(cr.body.object_story_spec.link_data.link, 'https://getskyfly.com/p/larose-uk/');
  assert.equal(cr.body.url_tags, URL_TAGS, 'the ad carries the campaign / ad set / ad tags (Buyer quality)');
  assert.match(ai.last, /buyer_quality_last_60_days/, 'the plan writer is given real buyer quality');
  assert.ok(meta.calls.every((c) => c.method !== 'POST' || !c.body?.status || c.body.status === 'PAUSED'), 'nothing activated');
  const { rows: [img] } = await pool.query('SELECT mime FROM ad_creatives WHERE business_id = $1', [biz]);
  assert.equal(img.mime, 'image/jpeg', 'WebP page image converted for Meta');
  assert.equal(ai.calls, 1, 'one AI request');
  // Running it again builds nothing new (one test campaign only).
  const again = await job('plan,build,sync');
  assert.equal(again.code, 0, again.out); assert.equal(posts('campaigns').length, 1); assert.equal(ai.calls, 1);
});

test('an Instagram account or Page the ad account does not have stops the run; nothing is substituted', async () => {
  const before = meta.calls.filter((c) => c.method === 'POST').length;
  let r = await job('check,identity', { INSTAGRAM_ID: '99999999999' });
  assert.equal(r.code, 1); assert.match(r.out, /FAIL\s+Instagram 99999999999 is linked/);
  r = await job('identity', { PAGE_ID: '55555555555' });
  assert.equal(r.code, 1); assert.match(r.out, /Choose one of the Facebook Pages/);
  assert.equal(meta.calls.filter((c) => c.method === 'POST').length, before);
  const { rows: [c] } = await pool.query('SELECT page_id, instagram_id FROM ad_connections WHERE business_id = $1', [biz]);
  assert.deepEqual([c.page_id, c.instagram_id], ['102496176129132', '17841454387855472'], 'the saved identity is unchanged');
});
