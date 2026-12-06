// AI Media Buyer, end to end in a real browser (desktop and iPhone sizes), against a real Skyfly server and
// a throwaway database. Meta and OpenAI are stand-in servers on this machine: the stand-in Meta refuses every
// write (HTTP 405), so nothing here can create, change or spend anything in a real ad account.
//
// What it proves, through the pages a business owner uses:
//   - a wrong Meta token is refused and nothing is saved; a valid one connects the ad account, Page and pixel;
//   - Buyer quality counts delivered and cancelled orders per campaign, and the cost per delivered customer;
//   - an analysis reads this business's campaigns and buyer quality, flags spend without delivered customers;
//   - what the AI is sent: business, products, buyer quality, the APPROVED research only, never customer details,
//     never another business's data;
//   - a recommendation goes to Approvals and approving it changes nothing in Meta;
//   - a prepared Meta change needs the owner's approval; before it nothing is written; when Meta refuses the
//     write the item says it failed (no false success);
//   - a business with no Meta account is told so, honestly, and cannot analyse or draft;
//   - staff are refused (403), another business's owner gets 404; the pages fit a phone screen.
//   node --env-file-if-exists=.env.test test/e2e/media-buyer.e2e.js
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdirSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { chromium, devices } from 'playwright-core';
import { createPool } from '../../src/db.js';
import { resetDatabase, testDatabaseUrl } from '../helpers.js';
import { signUpInBrowser } from './signup.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const shots = path.join(root, 'test/e2e/screenshots/media-buyer');
mkdirSync(shots, { recursive: true });
const DASH = 'http://localhost:3121';
const PASSWORD = 'a-very-long-password';

// ---------- stand-in Meta Graph API (read only: every write is refused)
const meta = { calls: [] };
const ACCOUNTS = { tokA: ['111111111'] };
const ins = ({ spend, impressions, linkClicks, purchases = 0, value = 0, lpv = 0, frequency = 1.5 }) => ({
  spend: String(spend), impressions: String(impressions), reach: String(Math.round(impressions / frequency)), frequency: String(frequency),
  clicks: String(linkClicks + 10), inline_link_clicks: String(linkClicks), ctr: String(((linkClicks + 10) / impressions) * 100),
  cpc: String(spend / (linkClicks + 10)), cpm: String((spend / impressions) * 1000),
  actions: [...(purchases ? [{ action_type: 'purchase', value: String(purchases) }] : []), ...(lpv ? [{ action_type: 'landing_page_view', value: String(lpv) }] : []), { action_type: 'link_click', value: String(linkClicks) }],
  action_values: value ? [{ action_type: 'purchase', value: String(value) }] : [],
});
const CAMPAIGNS = [
  { campaign_id: '1202000000601', campaign_name: 'Winner campaign', ...ins({ spend: 18000, impressions: 20000, linkClicks: 400, purchases: 6, value: 54000, lpv: 300 }) },
  { campaign_id: '1202000000602', campaign_name: 'Waste campaign', ...ins({ spend: 42000, impressions: 30000, linkClicks: 150, lpv: 120, frequency: 4.2 }) },
];
const ADSETS = [{ ...CAMPAIGNS[0], adset_id: '1202000000611', adset_name: 'Lagos women 25-45' }, { ...CAMPAIGNS[1], adset_id: '1202000000612', adset_name: 'Broad Nigeria' }];
const ADS = [{ ...ADSETS[0], ad_id: '1202000000621', ad_name: 'UGC video 1' }, { ...ADSETS[1], ad_id: '1202000000622', ad_name: 'Static banner' }];
const total = () => {
  const t = { spend: 0, impressions: 0, linkClicks: 0, purchases: 6, value: 54000, lpv: 420 };
  for (const r of CAMPAIGNS) { t.spend += Number(r.spend); t.impressions += Number(r.impressions); t.linkClicks += Number(r.inline_link_clicks); }
  return ins({ ...t, frequency: 2 });
};
const OBJECTS = { 1202000000601: { id: '1202000000601', name: 'Winner campaign', status: 'ACTIVE', effective_status: 'ACTIVE', daily_budget: '500000', account_id: '111111111' }, 1202000000602: { id: '1202000000602', name: 'Waste campaign', status: 'ACTIVE', effective_status: 'ACTIVE', daily_budget: '600000', account_id: '111111111' } };
const metaServer = createServer(async (req, res) => {
  const u = new URL(req.url, 'http://x'); const p = u.pathname.replace(/^\/v\d+\.\d+/, '');
  let raw = ''; for await (const c of req) raw += c;
  const token = (u.searchParams.get('access_token') ?? new URLSearchParams(raw).get('access_token') ?? '').slice(0, 4);
  meta.calls.push({ method: req.method, path: p, token });
  const send = (o, s = 200) => { res.writeHead(s, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
  if (req.method !== 'GET') return send({ error: { message: 'Writes are not allowed on this test server.', code: 3 } }, 405);
  const allowed = ACCOUNTS[token];
  if (!allowed) return send({ error: { message: 'Invalid OAuth access token.', type: 'OAuthException', code: 190 } }, 401);
  if (OBJECTS[p.slice(1)]) return send(OBJECTS[p.slice(1)]);
  if (/^\/px\d+$/.test(p)) return send({ id: p.slice(1), name: 'Test pixel', last_fired_time: new Date(Date.now() - 3600000).toISOString(), is_unavailable: false });
  const m = /^\/act_(\d+)(\/[a-z_]+)?$/.exec(p);
  if (!m || !allowed.includes(m[1])) return send({ error: { message: '(#200) no permission', code: 200 } }, 403);
  const act = m[1];
  const only = JSON.parse(u.searchParams.get('filtering') ?? 'null')?.[0]?.value ?? null;
  const keep = (rows, key = 'campaign_id') => (only ? rows.filter((r) => only.includes(r[key] ?? r.id)) : rows);
  switch (m[2]) {
    case undefined: return send({ id: `act_${act}`, name: 'Alpha test ad account', currency: 'NGN', account_status: 1, timezone_name: 'Africa/Lagos' });
    case '/promote_pages': return send({ data: [{ id: '9001', name: 'Alpha Glow Page' }] });
    case '/adspixels': return send({ data: [{ id: 'px9002', name: 'Alpha pixel' }] });
    case '/campaigns': return send({ data: keep(Object.values(OBJECTS).map((o) => ({ ...o, objective: 'OUTCOME_SALES' }))) });
    case '/adsets': return send({ data: keep([{ id: '1202000000611', name: 'Lagos women 25-45', campaign_id: '1202000000601', effective_status: 'ACTIVE', optimization_goal: 'OFFSITE_CONVERSIONS' }, { id: '1202000000612', name: 'Broad Nigeria', campaign_id: '1202000000602', effective_status: 'ACTIVE', optimization_goal: 'OFFSITE_CONVERSIONS' }]) });
    case '/ads': return send({ data: keep([{ id: '1202000000621', name: 'UGC video 1', adset_id: '1202000000611', campaign_id: '1202000000601', effective_status: 'ACTIVE' }, { id: '1202000000622', name: 'Static banner', adset_id: '1202000000612', campaign_id: '1202000000602', effective_status: 'ACTIVE' }]) });
    case '/insights': {
      const level = u.searchParams.get('level');
      if (level === 'campaign') return send({ data: keep(CAMPAIGNS) });
      if (level === 'adset') return send({ data: keep(ADSETS) });
      if (level === 'ad') return send({ data: keep(ADS) });
      return send({ data: [total()] });
    }
    default: return send({ data: [] });
  }
});

// ---------- stand-in OpenAI Responses API (records every request)
const openai = { requests: [] };
const between = (s, a, b) => s.slice(s.indexOf(a) + a.length, s.lastIndexOf(b));
function analysisAnswer(d) {
  const c = Object.fromEntries(d.campaigns.map((x) => [x.name, x]));
  const w = c['Winner campaign']; const waste = c['Waste campaign'];
  const f = (x, obs, metrics) => ({ entity_level: 'campaign', entity_id: x.id, entity_name: x.name, observation: obs, metrics, evidence: 'statistical' });
  const rec = (x, action, category, metrics, extra = {}) => ({ priority: 1, category, action, entity_level: 'campaign', entity_id: x.id, entity_name: x.name, observed: `${x.name} result`,
    supporting_metrics: metrics, why_it_matters: 'Budget efficiency', recommended_action: `${action} on ${x.name}`, expected_objective: 'Lower cost per delivered customer', confidence: 'medium', risks: 'Small sample', needs_more_data: false, evidence: 'statistical', ...extra });
  return {
    summary: `Winner campaign spent NGN ${w.metrics.spend} and brought delivered customers; Waste campaign spent NGN ${waste.metrics.spend} with no delivered customer.`,
    data_quality: { sufficiency: 'limited', notes: ['Two campaigns only'] },
    working: [f(w, 'Delivered customers at a good cost', [{ name: 'Spend', value: `NGN ${w.metrics.spend}` }])],
    not_working: [f(waste, 'Spend without delivered customers', [{ name: 'Spend', value: `NGN ${waste.metrics.spend}` }])],
    campaigns_needing_attention: [f(waste, 'Review', [{ name: 'Frequency', value: String(waste.metrics.frequency) }])],
    winning_ads: [], weak_ads: [], tracking_concerns: [],
    recommendations: [
      rec(waste, 'pause', 'budget', [{ name: 'Spend', value: `NGN ${waste.metrics.spend}` }, { name: 'Purchases', value: '0' }]),
      rec(w, 'test_creative', 'creative', [], { priority: 2 }),
    ],
    priority_actions: ['Review Waste campaign'],
  };
}
const openaiServer = createServer(async (req, res) => {
  let raw = ''; for await (const c of req) raw += c;
  const body = JSON.parse(raw || '{}'); const input = typeof body.input === 'string' ? body.input : JSON.stringify(body.input);
  openai.requests.push({ path: req.url, input: `${body.instructions ?? ''}\n${input}` });
  const text = input.includes('<campaign_data>')
    ? JSON.stringify(analysisAnswer(JSON.parse(between(input, '<campaign_data>\n', '\n</campaign_data>'))))
    : 'Stand-in answer: I read your business data.';
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ id: 'resp', status: 'completed', output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] }], usage: { input_tokens: 10, output_tokens: 10 } }));
});
await Promise.all([metaServer, openaiServer].map((s) => new Promise((r) => s.listen(0, '127.0.0.1', r))));

// ---------- Skyfly
const pool = createPool(testDatabaseUrl(), false);
await resetDatabase(pool);
const server = spawn('node', ['src/server.js'], {
  cwd: root,
  env: {
    ...process.env, PORT: '3121', NODE_ENV: 'development', DATABASE_URL: testDatabaseUrl(), SESSION_SECRET: 'e2e-secret-media-buyer',
    ALLOW_SIGNUP: 'true', AUTO_SETUP_LAROSE: 'false', ALLOWED_ORIGINS: '', PUBLIC_BASE_URL: DASH,
    SKYFLY_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
    META_GRAPH_BASE: `http://127.0.0.1:${metaServer.address().port}/v26.0`,
    OPENAI_API_KEY: `sk-proj-${'e'.repeat(40)}`, OPENAI_API_BASE: `http://127.0.0.1:${openaiServer.address().port}`, OPENAI_MODEL: 'gpt-test', OPENAI_TIMEOUT_MS: '20000',
    ANTHROPIC_API_KEY: '', META_APP_ID: '', META_APP_SECRET: '', META_LOGIN_CONFIG_ID: '',
  },
  stdio: ['ignore', 'inherit', 'inherit'],
});
for (let i = 0; i < 75; i += 1) {
  try { if ((await fetch(`${DASH}/healthz`)).ok) break; } catch { /* starting */ }
  await new Promise((r) => setTimeout(r, 200));
}

const browser = await chromium.launch();
let failed = 0;
const step = async (name, fn) => {
  try { await fn(); console.log(`  ✓ ${name}`); } catch (err) { failed += 1; console.log(`  ✗ ${name}: ${err.message}`); }
};
const metaWrites = () => meta.calls.filter((c) => c.method !== 'GET');
const bizId = async (name) => (await pool.query('SELECT id FROM businesses WHERE name = $1', [name])).rows[0].id;
const fitsPhone = async (p, name) => {
  const w = await p.evaluate(() => document.documentElement.scrollWidth);
  assert.ok(w <= 390, `${name}: no sideways scrolling on a phone (page is ${w}px wide)`);
};
const shot = (p, name) => p.screenshot({ path: path.join(shots, `${name}.png`), fullPage: true });
// Each customer's details: none of them may ever reach the AI.
const PII = ['Adaeze Secretname', '+2348099990001', 'adaeze@secret.test', '9 Hidden Close'];

try {
  const ctxA = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const ctxB = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const ctxS = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const ownerA = await ctxA.newPage(); const ownerB = await ctxB.newPage(); const staff = await ctxS.newPage();
  let A; let B; let mbA; let mbB;

  await step('two owners and one staff member sign up (separate businesses)', async () => {
    // The first account on a new Skyfly is the platform owner (no business), as in production.
    const founder = await browser.newContext();
    await signUpInBrowser(await founder.newPage(), DASH, { name: 'Founder', email: 'founder@skyfly.test', password: PASSWORD });
    await founder.close();
    await signUpInBrowser(ownerA, DASH, { name: 'Owner A', email: 'a@alpha.test', password: PASSWORD, business: 'Alpha Glow (test)' });
    await signUpInBrowser(ownerB, DASH, { name: 'Owner B', email: 'b@beta.test', password: PASSWORD, business: 'Beta Bakes (test)' });
    await signUpInBrowser(staff, DASH, { name: 'Staff S', email: 's@alpha.test', password: PASSWORD, business: 'Staff own shop (test)' });
    [A, B] = [await bizId('Alpha Glow (test)'), await bizId('Beta Bakes (test)')];
    mbA = `${DASH}/businesses/${A}/media-buyer`; mbB = `${DASH}/businesses/${B}/media-buyer`;
    const s = (await pool.query("SELECT id FROM users WHERE email = 's@alpha.test'")).rows[0].id;
    // An account belongs to one business: the staff member's own sign-up business is removed (test database),
    // then they join Alpha Glow as staff, as an accepted invitation does.
    await pool.query("DELETE FROM businesses WHERE name = 'Staff own shop (test)'");
    await pool.query("INSERT INTO business_members (business_id, user_id, role) VALUES ($1, $2, 'staff')", [A, s]);
  });

  await step('test data: products, a business profile, research (one approved, one not), and real-shaped orders tagged to the campaigns', async () => {
    const { rows: [prod] } = await pool.query("INSERT INTO products (business_id, code, name, price_minor) VALUES ($1, 'serum', 'Glow serum', 900000) RETURNING id", [A]);
    await pool.query("INSERT INTO products (business_id, code, name, price_minor) VALUES ($1, 'bread', 'SECRET-BETA-BREAD', 200000)", [B]);
    await pool.query("INSERT INTO ad_profiles (business_id, offer, prices) VALUES ($1, 'Glow serum 30ml', 'NGN 9,000')", [A]);
    await pool.query(`INSERT INTO research_reports (business_id, question, status, result, approved_at, finished_at) VALUES
      ($1, 'Who buys serum?', 'ok', '{"summary":"APPROVED-RESEARCH-MARKER: Lagos mothers 30-45 buy after reviews"}', now(), now()),
      ($1, 'Unapproved question', 'ok', '{"summary":"UNAPPROVED-RESEARCH-MARKER"}', NULL, now())`, [A]);
    const order = async (biz, { status, phone, camp, name = 'Buyer Name', email = null, address = '1 Test Street' }) => {
      const k = randomBytes(12).toString('hex');
      const { rows: [o] } = await pool.query(
        `INSERT INTO orders (business_id, reference, access_token, customer_name, phone, email, address, currency, total_minor, idempotency_key, request_fingerprint, source, status,
           utm_source, utm_medium, utm_campaign, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, 'NGN', 900000, $8, 'fp', 'web', $9, 'facebook', 'paid_social', $10, now() - interval '2 days') RETURNING id`,
        [biz, `SKY-${k.slice(0, 10)}`, `tok-${k}`, name, phone, email, address, `idem-${k}`, status, camp]);
      await pool.query("INSERT INTO order_items (order_id, product_id, product_code, product_name, quantity, unit_price_minor, line_total_minor) VALUES ($1, $2, 'serum', 'Glow serum', 1, 900000, 900000)", [o.id, prod.id]);
    };
    await order(A, { status: 'delivered', phone: '+2348099990001', camp: '1202000000601', name: PII[0], email: PII[2], address: `${PII[3]}, Lagos` });
    await order(A, { status: 'delivered', phone: '+2348099990002', camp: '1202000000601' });
    await order(A, { status: 'delivered', phone: '+2348099990003', camp: '1202000000601' });
    await order(A, { status: 'cancelled', phone: '+2348099990004', camp: '1202000000602' });
    await order(A, { status: 'cancelled', phone: '+2348099990005', camp: '1202000000602' });
  });

  await step('no Meta account: the page says so; analysis and the Buyers spend are unavailable; no Meta call is made', async () => {
    await ownerB.goto(`${mbB}?tab=analysis`);
    const text = await ownerB.locator('main').innerText();
    assert.match(text, /connect (a|your) meta|no meta ad account|not connected/i, 'the owner is told to connect Meta');
    assert.equal(await ownerB.locator('[data-analyze]:not([disabled])').count(), 0, 'no working "Analyze" button without an ad account');
    await ownerB.goto(`${mbB}/buyers`);
    assert.equal(await ownerB.locator('[data-no-account]').count(), 1, 'Buyers page: "No Meta ad account is connected"');
    assert.equal(meta.calls.length, 0, 'nothing was asked of Meta');
    await shot(ownerB, 'no-meta-buyers');
  });

  await step('missing or wrong token: refused with Meta\'s reason, nothing saved', async () => {
    await ownerA.goto(`${mbA}?tab=settings`);
    await ownerA.fill('#ad_account_id', 'act_111111111');
    await ownerA.fill('#token', `bad0${'x'.repeat(40)}`);
    await Promise.all([ownerA.waitForLoadState('domcontentloaded'), ownerA.locator('form[action$="/media-buyer/connect"] button[type=submit]').click()]);
    assert.match(await ownerA.locator('main').innerText(), /invalid|token|refused|could not/i);
    assert.equal((await pool.query('SELECT count(*)::int AS n FROM ad_connections WHERE business_id = $1', [A])).rows[0].n, 0);
  });

  await step('valid token: the ad account, its Page and pixel are connected; the token is stored encrypted and never shown', async () => {
    await ownerA.goto(`${mbA}?tab=settings`);
    const token = `tokA${'z'.repeat(40)}`;
    await ownerA.fill('#ad_account_id', 'act_111111111');
    await ownerA.fill('#token', token);
    await Promise.all([ownerA.waitForURL(/done=connected/), ownerA.locator('form[action$="/media-buyer/connect"] button[type=submit]').click()]);
    const html = await ownerA.content();
    assert.ok(!html.includes(token), 'the token is not in the page');
    assert.match(html, /act_111111111/);
    const { rows: [c] } = await pool.query('SELECT page_id, pixel_id, token_hint, token_enc FROM ad_connections WHERE business_id = $1', [A]);
    assert.deepEqual([c.page_id, c.pixel_id], ['9001', 'px9002']);
    assert.ok(!String(c.token_enc ?? '').includes(token), 'stored encrypted');
    assert.equal(metaWrites().length, 0);
    await shot(ownerA, 'connected-settings');
  });

  await step('Buyer quality: delivered vs cancelled per campaign, cost per delivered customer, spend with no delivered customer', async () => {
    await ownerA.goto(`${mbA}/buyers`);
    assert.equal((await ownerA.locator('[data-delivered]').innerText()).trim(), '3');
    assert.match(await ownerA.locator('[data-cancelled]').innerText(), /^2\b/);
    assert.match(await ownerA.locator('[data-cpdc]').innerText(), /20,000|20000/, 'NGN 60,000 spend ÷ 3 delivered customers');
    const waste = await ownerA.locator('[data-table="campaign"] [data-row="1202000000602"]').innerText();
    assert.match(waste, /no delivered customers yet/, 'Waste campaign: spend without delivered customers');
    const winner = await ownerA.locator('[data-table="campaign"] [data-row="1202000000601"]').innerText();
    assert.match(winner, /6,000|6000/, `Winner campaign: NGN 18,000 ÷ 3 delivered customers (row: ${winner.replace(/\s+/g, ' ')})`);
    await shot(ownerA, 'buyers');
  });

  let analysisUrl;
  await step('analysis: reads this business\'s campaigns, uses buyer quality, flags the waste; the AI gets no customer details', async () => {
    openai.requests.length = 0;
    await ownerA.goto(`${mbA}?tab=analysis`);
    await Promise.all([ownerA.waitForURL(/\/analysis\/\d+$/, { timeout: 60000 }), ownerA.locator('[data-analyze]').click()]);
    analysisUrl = ownerA.url();
    const text = await ownerA.locator('main').innerText();
    assert.match(text, /Waste campaign/);
    assert.match(await ownerA.locator('[data-signals]').innerText(), /Waste campaign spent 42,?000(\.00)? NGN with no delivered customer/i, 'Skyfly\'s own check flags spend without delivered customers');
    const sent = openai.requests.map((r) => r.input).join('\n');
    assert.match(sent, /buyer_quality/);
    assert.match(sent, /Glow serum 30ml/, 'business identity: its profile (offer)');
    assert.match(sent, /Glow serum/, 'products and offer');
    assert.match(sent, /"delivered":3/, 'delivered orders');
    for (const s of [...PII, 'SECRET-BETA-BREAD', 'Beta Bakes']) assert.ok(!sent.includes(s), `not sent to the AI: ${s}`);
    assert.equal(metaWrites().length, 0, 'analysing writes nothing to Meta');
    await shot(ownerA, 'analysis');
  });

  await step('Ask Cloudy: the AI gets the APPROVED research only, the products, buyer quality and the ad account; no customer details', async () => {
    openai.requests.length = 0;
    await ownerA.goto(mbA);
    await ownerA.fill('input[name=question]', 'What should I do with my budget?');
    await Promise.all([ownerA.waitForLoadState('domcontentloaded'), ownerA.locator('form[action$="/media-buyer/ask"] button[type=submit]').click()]);
    assert.match(await ownerA.locator('main').innerText(), /Stand-in answer/);
    const sent = openai.requests.map((r) => r.input).join('\n');
    assert.match(sent, /APPROVED-RESEARCH-MARKER/);
    assert.ok(!sent.includes('UNAPPROVED-RESEARCH-MARKER'), 'research not yet approved is not used');
    assert.match(sent, /buyer_quality_last_30_days/);
    assert.match(sent, /111111111/);
    for (const s of [...PII, 'SECRET-BETA-BREAD']) assert.ok(!sent.includes(s), `not sent to the AI: ${s}`);
  });

  await step('Ask Cloudy without Meta: the AI is told there is no advertising data (no invented results)', async () => {
    openai.requests.length = 0;
    await ownerB.goto(mbB);
    await ownerB.fill('input[name=question]', 'How are my ads doing?');
    await Promise.all([ownerB.waitForLoadState('domcontentloaded'), ownerB.locator('form[action$="/media-buyer/ask"] button[type=submit]').click()]);
    const sent = openai.requests.map((r) => r.input).join('\n');
    assert.match(sent, /No Meta ad account connected: no advertising data is available/);
    for (const s of ['Alpha Glow', 'Winner campaign', 'APPROVED-RESEARCH-MARKER', ...PII]) assert.ok(!sent.includes(s), `another business's data not sent: ${s}`);
  });

  await step('recommendation → Approvals → approved: the decision is recorded, nothing changes in Meta', async () => {
    await ownerA.goto(analysisUrl);
    await Promise.all([ownerA.waitForURL(/\/items\/\d+/), ownerA.locator('[data-rec="0"] [data-propose]').click()]);
    assert.equal((await ownerA.locator('[data-status]').innerText()).trim(), 'proposed');
    await Promise.all([ownerA.waitForURL(/done=approved/), ownerA.locator('[data-approve]').click()]);
    assert.equal((await ownerA.locator('[data-status]').innerText()).trim(), 'approved');
    assert.match(await ownerA.locator('main').innerText(), /does not change Meta/);
    assert.equal(metaWrites().length, 0);
  });

  await step('prepared Meta change: current vs proposed shown; nothing written until approved; Meta refusing the write is reported as failed', async () => {
    await ownerA.goto(analysisUrl);
    await Promise.all([ownerA.waitForURL(/\/items\/\d+/), ownerA.locator('[data-rec="0"] [data-prepare]').click()]);
    assert.match(await ownerA.locator('[data-current]').innerText(), /ACTIVE/);
    assert.match(await ownerA.locator('[data-proposed]').innerText(), /PAUSED/);
    assert.equal(metaWrites().length, 0, 'preparing only reads');
    await shot(ownerA, 'prepared-change');
    await Promise.all([ownerA.waitForLoadState('domcontentloaded'), ownerA.locator('[data-approve]').click()]);
    await ownerA.waitForSelector('[data-status]');
    assert.equal((await ownerA.locator('[data-status]').innerText()).trim(), 'failed', 'recorded as failed, not done');
    assert.equal(await ownerA.locator('[data-executed]').count(), 0, 'no "Applied in Meta" message');
    assert.match(await ownerA.locator('main').innerText(), /Meta refused the change/, 'the failure and Meta\'s reason are shown');
    assert.ok(metaWrites().every((c) => c.path === '/1202000000602'), 'the only write attempted is the one approved change');
    await shot(ownerA, 'prepared-change-meta-refused');
  });

  await step('staff of the business are refused (403); another business\'s owner gets 404', async () => {
    for (const p of ['', '/buyers', '?tab=analysis']) {
      assert.equal((await staff.goto(`${mbA}${p}`)).status(), 403, `staff ${p || '/'}`);
      assert.equal((await ownerB.goto(`${mbA}${p}`)).status(), 404, `other owner ${p || '/'}`);
    }
    assert.equal((await ownerB.goto(analysisUrl)).status(), 404, 'other owner: analysis');
  });

  await step('phone (iPhone size): Media Buyer, Buyer quality and the analysis fit the screen', async () => {
    const phone = await browser.newContext({ ...devices['iPhone 13'] });
    await phone.addCookies(await ctxA.cookies());
    const p = await phone.newPage();
    for (const [url, name] of [[mbA, 'overview'], [`${mbA}/buyers`, 'buyers'], [analysisUrl, 'analysis']]) {
      assert.equal((await p.goto(url)).status(), 200, name);
      await fitsPhone(p, name);
      await shot(p, `${name}-mobile`);
    }
    await phone.close();
  });

  await step('orders were only read (statuses unchanged)', async () => {
    const { rows } = await pool.query('SELECT status, count(*)::int AS n FROM orders WHERE business_id = $1 GROUP BY status ORDER BY status', [A]);
    assert.deepEqual(rows, [{ status: 'cancelled', n: 2 }, { status: 'delivered', n: 3 }]);
  });
} finally {
  await browser.close();
  server.kill();
  metaServer.close(); openaiServer.close();
  await pool.end();
}
console.log(failed ? `\n${failed} step(s) failed` : '\nAll Media Buyer steps passed');
process.exit(failed ? 1 : 0);
