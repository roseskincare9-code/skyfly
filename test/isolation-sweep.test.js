// Tenant isolation, checked on the backend for every route rather than a hand-picked list.
// Three identities: the Super Admin, Business A's owner and Business B's owner. Business A gets one
// of every kind of record. Then:
//  1. B, inside B's own workspace, sends every GET and POST route with A's record IDs.
//  2. B sends every route inside A's workspace.
//  3. A and B send every Super Admin route.
// Afterwards nothing of A's may have changed, and no response may show A's data. The route list is
// read from the route files, so a new route is swept automatically.
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import request from 'supertest';
import { setup, resetDatabase, csrfToken, adminSignIn } from './helpers.js';
import { hashPassword } from '../src/lib/passwords.js';
import { routesDir, routesOf, workspaceMounts, workspaceRoutes, NOT_WORKSPACE, ruleOf } from './lib/workspace-routes.js';

const { pool, app: expressApp } = setup({ allowedOrigins: [] });
// One listening server for the whole sweep (a new server per request runs out of ports).
const app = expressApp.listen(0);
async function signUp(server, { name, email, password = 'correct-horse-battery' }) {
  const agent = request.agent(server);
  const _csrf = await csrfToken(agent, '/signup');
  const res = await agent.post('/signup').type('form').send({ _csrf, name, email, password, confirm: password });
  if (res.status !== 302) throw new Error(`Sign-up failed with ${res.status}`);
  await adminSignIn(agent, { email, password });
  return agent;
}
const MARKERS = ['Alpha Secretcustomer', 'AlphaSecretProduct', 'AlphaSecretPage', 'AlphaSecretPixel', 'AlphaSecretSubject', 'alpha-contact@secret.test', 'AlphaSecretKey', 'AlphaSecretSheet', 'Alpha Checkoutname', 'AlphaSecretAutomation', 'alpha-staff@secret.test', 'AlphaSecretCreative', 'AlphaSecretDraft', 'AlphaSecretVideoPlan', 'AlphaSecretIndustry', 'AlphaSecretChat', 'AlphaSecretAdAccount', 'AlphaSecretResearch', 'AlphaSecretAudience', 'AlphaSecretStrategy',
  'AlphaSecretStore', 'AlphaSecretStoreProduct', 'alphasecretbot', 'AlphaSecretChatName', 'AlphaSecretTelegramText', 'AlphaSecretTask',
  'AlphaSecretFinanceAccount', 'AlphaSecretPayer', 'AlphaSecretBudgetPlan', 'AlphaSecretBrand', 'AlphaSecretTagline'];
let admin; let ownerA; let ownerB; let staffA;
const A = {}; const B = {};


// Fills a route's parameters with Business A's record IDs (":id" depends on the section).
function fill(path, prefix, ids = A) {
  const byId = { '/checkouts': ids.checkout, '/google-sheets': ids.sheet, '/pixels': ids.pixel };
  // In the Ad Finance Center, ":templateId" is a saved budget plan (elsewhere an email template).
  if (prefix === '/media-buyer/finance') ids = { ...ids, templateId: ids.templateIdFinance };
  // ":action(apply|reject)": a fixed choice of words takes the first one.
  return path.replace(/:(\w+)(?:\(([^)]*)\))?/g, (_, name, choices) => {
    if (choices && /^[\w|-]+$/.test(choices)) return choices.split('|')[0];
    const v = name === 'id' ? byId[prefix] : ids[name];
    assert.ok(v !== undefined, `no Business A record for :${name} in ${prefix}${path}`);
    return String(v);
  });
}

// Everything Business A owns, as one fingerprint (any change shows up).
async function fingerprintA() {
  const { rows: tables } = await pool.query(
    `SELECT table_name FROM information_schema.columns WHERE table_schema = 'public' AND column_name = 'business_id' AND table_name <> 'audit_log' ORDER BY 1`);
  const parts = [];
  for (const { table_name: t } of tables) {
    const { rows: [r] } = await pool.query(`SELECT md5(coalesce(string_agg(x::text, '|' ORDER BY x::text), '')) AS h FROM ${t} x WHERE business_id = $1`, [A.business]);
    parts.push(`${t}:${r.h}`);
  }
  for (const [t, where] of [['order_items', 'order_id IN (SELECT id FROM orders WHERE business_id = $1)'],
    ['page_versions', 'landing_page_id IN (SELECT id FROM landing_pages WHERE business_id = $1)'],
    ['landing_page_products', 'landing_page_id IN (SELECT id FROM landing_pages WHERE business_id = $1)'],
    ['tracking_pixel_pages', 'tracking_pixel_id IN (SELECT id FROM tracking_pixels WHERE business_id = $1)'],
    ['businesses', 'id = $1']]) {
    const { rows: [r] } = await pool.query(`SELECT md5(coalesce(string_agg(x::text, '|' ORDER BY x::text), '')) AS h FROM ${t} x WHERE ${where}`, [A.business]);
    parts.push(`${t}:${r.h}`);
  }
  return parts.join('\n');
}

async function newBusiness(agent, name) {
  const _csrf = await csrfToken(agent, '/?all=1');
  await agent.post('/businesses').type('form').send({ _csrf, name }).expect(302);
  return (await pool.query('SELECT id FROM businesses WHERE name = $1', [name])).rows[0].id;
}

// One of every kind of record for a business (directly in the database).
async function seed(ids, business, tag) {
  ids.business = business;
  const q = async (sql, params) => (await pool.query(sql, params)).rows[0]?.id;
  ids.productId = await q("INSERT INTO products (business_id, code, name, price_minor) VALUES ($1, $2, $3, 500000) RETURNING id", [business, `${tag.toLowerCase()}-cream`, `${tag}SecretProduct`]);
  ids.pageId = await q("INSERT INTO landing_pages (business_id, name, slug, status) VALUES ($1, $2, $3, 'draft') RETURNING id", [business, `${tag}SecretPage`, `${tag.toLowerCase()}-page`]);
  ids.versionId = await q("INSERT INTO page_versions (landing_page_id, entry_path, file_count, total_bytes, source_name) VALUES ($1, 'index.html', 0, 0, 'index.html') RETURNING id", [ids.pageId]);
  await pool.query('INSERT INTO landing_page_products (landing_page_id, product_id) VALUES ($1, $2)', [ids.pageId, ids.productId]);
  ids.orderId = await q(
    `INSERT INTO orders (business_id, landing_page_id, reference, access_token, customer_name, phone, address, currency, total_minor, idempotency_key, request_fingerprint, source)
     VALUES ($1, $2, $3, $4, $5, '+2348011112222', '1 Secret Street, Lagos', 'NGN', 500000, $6, 'fp', 'manual') RETURNING id`,
    [business, ids.pageId, `SKY-${tag.toUpperCase()}1`, `tok-${tag}-0123456789`, `${tag} Secretcustomer`, `idem-${tag}-0123456789`]);
  await pool.query("INSERT INTO order_items (order_id, product_id, product_code, product_name, quantity, unit_price_minor, line_total_minor) VALUES ($1, $2, 'c', $3, 1, 500000, 500000)", [ids.orderId, ids.productId, `${tag}SecretProduct`]);
  // A customer's bank transfer "I have paid" submission, with a receipt.
  ids.submissionId = await q("INSERT INTO payment_submissions (business_id, order_id, payer_name, order_number, amount_minor, currency, payment_reference, receipt, receipt_type, receipt_name, receipt_size) VALUES ($1, $2, $3, 'X', 500000, 'NGN', $4, '\\x89504e47', 'image/png', 'r.png', 4) RETURNING id",
    [business, ids.orderId, `${tag}SecretPayer`, `${tag}SecretPayer reference`]);
  ids.eventId = await q("INSERT INTO conversion_events (order_id, provider, pixel_id, event_name, event_id) VALUES ($1, 'meta', '123456', 'Purchase', $2) RETURNING id", [ids.orderId, `ev-${tag}`]);
  ids.pixel = await q("INSERT INTO tracking_pixels (business_id, platform, name, pixel_id) VALUES ($1, 'meta', $2, $3) RETURNING id", [business, `${tag}SecretPixel`, tag === 'Alpha' ? '111111' : '222222']);
  ids.keyId = await q("INSERT INTO api_keys (business_id, name, key_hash, key_prefix) VALUES ($1, $2, $3, 'sk_x') RETURNING id", [business, `${tag}SecretKey`, `hash-${tag}`]);
  ids.templateId = await q("INSERT INTO email_templates (business_id, name, subject, body) VALUES ($1, 'T', $2, 'Hello') RETURNING id", [business, `${tag}SecretSubject`]);
  ids.automationId = await q("INSERT INTO email_automations (business_id, name, kind, anchor) VALUES ($1, $2, 'post_purchase', 'order_date') RETURNING id", [business, `${tag}SecretAutomation`]);
  ids.stepId = await q('INSERT INTO email_automation_steps (business_id, automation_id, template_id, delay_days) VALUES ($1, $2, $3, 1) RETURNING id', [business, ids.automationId, ids.templateId]);
  ids.contactId = await q("INSERT INTO email_contacts (business_id, email, source) VALUES ($1, $2, 'manual') RETURNING id", [business, `${tag.toLowerCase()}-contact@secret.test`]);
  ids.checkout = await q("INSERT INTO checkout_sessions (business_id, token, customer_name, status) VALUES ($1, $2, $3, 'abandoned') RETURNING id", [business, `chk-${tag}-0123456789abcd`, `${tag} Checkoutname`]);
  ids.sheet = await q("INSERT INTO sheet_connections (business_id, name, api_url_enc, api_url_hash, api_hint) VALUES ($1, $2, 'enc', $3, 'hint') RETURNING id", [business, `${tag}SecretSheet`, `hash-sheet-${tag}`]);
  ids.inviteId = await q("INSERT INTO business_invites (business_id, email, role, token_hash, expires_at) VALUES ($1, $2, 'staff', $3, now() + interval '7 days') RETURNING id", [business, `${tag.toLowerCase()}-invitee@secret.test`, `hash-invite-${tag}`]);
  ids.task = 'audit';
  ids.accountId = tag === 'Alpha' ? '111222333' : '444555666';
  ids.creativeId = await q("INSERT INTO ad_creatives (business_id, kind, name, mime, size_bytes, data) VALUES ($1, 'image', $2, 'text/plain', 5, '\\x68656c6c6f') RETURNING id", [business, `${tag}SecretCreative.txt`]);
  ids.itemId = await q("INSERT INTO ad_items (business_id, kind, title, body, status) VALUES ($1, 'campaign_draft', $2, '{}', 'proposed') RETURNING id", [business, `${tag}SecretDraft`]);
  // Creative Studio: a video plan and a failed render job (retry route).
  ids.conceptId = await q("INSERT INTO video_concepts (business_id, title, spec) VALUES ($1, $2, $3) RETURNING id", [business, `${tag}SecretVideoPlan`, JSON.stringify({ formats: ['9x16'], clips: [{ creative_id: '1', start: 0, end: 1 }] })]);
  ids.jobId = await q("INSERT INTO video_jobs (business_id, kind, concept_id, format, status, error) VALUES ($1, 'render', $2, '9x16', 'failed', 'x') RETURNING id", [business, ids.conceptId]);
  // ChatGPT analysis (with one recommendation), a monitoring alert and monitoring settings.
  const rec = { priority: 1, category: 'budget', action: 'pause', entity_level: 'campaign', entity_id: '1', entity_name: `${tag}SecretCampaign`, observed: `${tag}SecretObserved`,
    supporting_metrics: [], why_it_matters: '', recommended_action: '', expected_objective: '', confidence: 'low', risks: '', needs_more_data: true, evidence: 'speculation', grounded: true, entity_known: true };
  ids.analysisId = await q("INSERT INTO ad_analyses (business_id, ad_account_id, scope, data, result, status) VALUES ($1, $2, $3, $4, $5, 'ok') RETURNING id",
    [business, ids.accountId, JSON.stringify({ since: '2026-01-01', until: '2026-01-07' }), JSON.stringify({ account: { id: ids.accountId, name: `${tag}SecretAdAccount` }, totals: {} }),
      JSON.stringify({ summary: `${tag}SecretSummary`, recommendations: [rec], priority_actions: [] })]);
  ids.n = 0;
  ids.alertId = await q("INSERT INTO ad_alerts (business_id, ad_account_id, kind, severity, message, dedupe_key) VALUES ($1, $2, 'tracking', 'high', $3, 'k') RETURNING id", [business, ids.accountId, `${tag}SecretAlert`]);
  await pool.query('INSERT INTO ad_monitor_settings (business_id, enabled, cpa_threshold_minor) VALUES ($1, true, 123400)', [business]);
  ids.buildId = await q("INSERT INTO ad_builds (business_id, ad_item_id, ad_account_id, tag, status, steps) VALUES ($1, $2, $3, $4, 'built', '[]') RETURNING id", [business, ids.itemId, ids.accountId, `${tag}SecretBuild`]);
  ids.strategyId = await q("INSERT INTO campaign_strategies (business_id, status, focus, result) VALUES ($1, 'ok', $2, $3) RETURNING id",
    [business, `${tag}SecretStrategy focus`, JSON.stringify({ summary: `${tag}SecretStrategy summary`, readiness: 'ready', blockers: [], campaigns: [], creative_briefs: [], target_segments: [] })]);
  ids.planId = await q("INSERT INTO audience_plans (business_id, status, focus, result) VALUES ($1, 'ok', $2, $3) RETURNING id",
    [business, `${tag}SecretAudience focus`, JSON.stringify({ summary: `${tag}SecretAudience summary`, audiences: [], exclusions: [], test_structure: { ad_sets: [] }, first_party: [] })]);
  ids.researchId = await q("INSERT INTO research_reports (business_id, question, status, result, sources) VALUES ($1, $2, 'ok', $3, '[]') RETURNING id",
    [business, `${tag}SecretResearch question`, JSON.stringify({ summary: `${tag}SecretResearch summary`, buyer_profiles: [], intent_signals: [], competitors: [], customer_complaints: [], audience_strategy: [], acquisition_strategy: {}, demand: {} })]);
  await pool.query("INSERT INTO ad_profiles (business_id, industry) VALUES ($1, $2)", [business, `${tag}SecretIndustry`]);
  await pool.query("INSERT INTO ad_messages (business_id, role, content) VALUES ($1, 'assistant', $2)", [business, `${tag}SecretChat`]);
  // Each business's connected ad account reports its own pixel (Tracking & Pixels can add it to that business only).
  ids.connectionId = await q("INSERT INTO ad_connections (business_id, ad_account_id, ad_account_name, token_enc, status, pixel_id, pixel_name) VALUES ($1, $2, $3, 'enc', 'verified', $4, $5) RETURNING id",
    [business, tag === 'Alpha' ? '111222333' : '444555666', `${tag}SecretAdAccount`, tag === 'Alpha' ? '777000111222333' : '888000444555666', `${tag}SecretPixel`]);
  // Cloudy task, WordPress / WooCommerce store and prepared change, Telegram bot, chat and message batch.
  ids.taskId = await q("INSERT INTO cloudy_tasks (business_id, title) VALUES ($1, $2) RETURNING id", [business, `${tag}SecretTask`]);
  await pool.query("INSERT INTO wordpress_connections (business_id, site_url, auth_kind, login_enc, secret_enc, secret_hint, site_name, has_woocommerce, verified_at) VALUES ($1, $2, 'woocommerce_key', 'enc', 'enc', '…abcd', $3, true, now())",
    [business, `https://${tag.toLowerCase()}-store.example.com`, `${tag}SecretStore`]);
  ids.changeId = await q("INSERT INTO wordpress_changes (business_id, kind, target_type, target_id, target_name, before_value, after_value) VALUES ($1, 'regular_price', 'product', 11, $2, '10.00', '12.00') RETURNING id",
    [business, `${tag}SecretStoreProduct`]);
  await pool.query("INSERT INTO telegram_connections (business_id, token_enc, token_hint, bot_id, bot_username, hook_path, hook_secret_hash, webhook_status, verified_at) VALUES ($1, 'enc', '…wxyz', $2, $3, $4, 'hash', 'set', now())",
    [business, tag === 'Alpha' ? 9001 : 9002, `${tag.toLowerCase()}secretbot`, `${tag}-hook-path-0123456789abcdef`]);
  ids.chatId = await q("INSERT INTO telegram_chats (business_id, chat_id, kind, first_name) VALUES ($1, $2, 'customer', $3) RETURNING id", [business, tag === 'Alpha' ? 5001 : 5002, `${tag}SecretChatName`]);
  ids.batch = `batch-${tag.toLowerCase()}-0123456789`;
  await pool.query("INSERT INTO telegram_messages (business_id, chat_ref, kind, batch_id, text, status, source) VALUES ($1, $2, 'customer', $3, $4, 'proposed', 'owner')",
    [business, ids.chatId, ids.batch, `${tag}SecretTelegramText`]);
  ids.userId = await q("INSERT INTO users (email, password_hash, name) VALUES ($1, 'x', 'Staff') RETURNING id", [`${tag.toLowerCase()}-staff@secret.test`]);
  await pool.query("INSERT INTO business_members (business_id, user_id, role) VALUES ($1, $2, 'staff')", [business, ids.userId]);
  // Ad Finance Center: an amount set aside for the business's ad account and a saved budget plan.
  await pool.query("INSERT INTO ad_finance_allocations (business_id, ad_account_id, verified_name, currency, amount_minor, period) VALUES ($1, $2, $3, 'NGN', 4321000, 'monthly')",
    [business, ids.accountId, `${tag}SecretFinanceAccount`]);
  ids.templateIdFinance = await q("INSERT INTO ad_finance_templates (business_id, name, items) VALUES ($1, $2, $3) RETURNING id",
    [business, `${tag}SecretBudgetPlan`, JSON.stringify([{ ad_account_id: ids.accountId, amount_minor: 1000000, period: 'monthly' }])]);
  // Branding (name, tagline, logo) and the guided setup (/welcome) answers.
  await pool.query("INSERT INTO business_branding (business_id, display_name, tagline, primary_color, logo, logo_mime) VALUES ($1, $2, $3, '#123456', '\\x89504e470d0a1a0a', 'image/png')",
    [business, `${tag}SecretBrand`, `${tag}SecretTagline`]);
  await pool.query("INSERT INTO business_onboarding (business_id, business_type, goals, steps_done) VALUES ($1, 'products', '{online_sales}', '{business}')", [business]);
  ids.step = 'business';
  ids.adAccountId = ids.accountId;
}

const BODY = (extra = {}) => ({
  status: 'cancelled', payment_status: 'paid', name: 'HACKED', role: 'owner', email: 'hacker@b.test', price: '1', subject: 'x', body: 'x',
  enabled: 'on', delay_days: '1', template_id: String(A.templateId), version_id: String(A.versionId), product_ids: String(A.productId),
  page_id: String(A.pageId), connection_id: String(A.sheet), domain: 'hack.example.com', ...extra,
});
const leaks = (text) => MARKERS.filter((m) => String(text ?? '').includes(m));

before(async () => {
  await resetDatabase(pool);
  admin = await signUp(app, { name: 'Super Admin', email: 'admin@skyfly.test' });
  // Sign-up is invitation-only after the first account: owners join by invitation from the Super Admin.
  A.business = await newBusiness(admin, 'Business A');
  B.business = await newBusiness(admin, 'Business B');
  for (const [biz, email] of [[A.business, 'owner-a@shop-a.test'], [B.business, 'owner-b@shop-b.test']]) {
    const _csrf = await csrfToken(admin, `/admin/businesses/${biz}`);
    const res = await admin.post(`/admin/businesses/${biz}/invite`).type('form').send({ _csrf, email, role: 'owner' }).expect(200);
    const link = res.text.match(/\/invite\/([A-Za-z0-9_-]+)/)[1];
    const agent = request.agent(app);
    const _c = await csrfToken(agent, `/invite/${link}`);
    await agent.post(`/invite/${link}`).type('form').send({ _csrf: _c, name: 'Owner', password: 'correct-horse-battery' }).expect(302);
    if (biz === A.business) ownerA = agent; else ownerB = agent;
  }
  // The Super Admin set the businesses up and is not a member of them afterwards (support access only).
  await pool.query('DELETE FROM business_members m USING users u WHERE u.id = m.user_id AND u.email = $1', ['admin@skyfly.test']);
  await seed(A, A.business, 'Alpha');
  await seed(B, B.business, 'Beta');
  // A's staff member signs in (role: staff, orders only).
  await pool.query('UPDATE users SET password_hash = $2 WHERE id = $1', [A.userId, await hashPassword('correct-horse-battery')]);
  staffA = request.agent(app);
  const _csrf = await csrfToken(staffA, '/login');
  await staffA.post('/login').type('form').send({ _csrf, email: 'alpha-staff@secret.test', password: 'correct-horse-battery' }).expect(302);
});
after(async () => { app.close(); await pool.end(); });

describe('every workspace route', () => {
  // Read at load time; if workspace.js cannot be read, the coverage test below fails (not just a load error).
  let routes = []; let routeError = null;
  try { routes = workspaceRoutes(); } catch (err) { routeError = err; }

  test('the sweep covers every workspace section and every route file is accounted for', () => {
    assert.equal(routeError, null, `the sweep could not read the workspace routes: ${routeError?.message}`);
    const mounts = workspaceMounts();
    // Every swept route has a written access rule.
    const noRule = routes.filter(([, path, prefix]) => !ruleOf(path, prefix)).map(([m, p]) => `${m.toUpperCase()} ${p}`);
    assert.deepEqual(noRule, [], 'routes without an access rule in SECTION_RULES / DIRECT_RULES');
    const swept = new Set(mounts.map((m) => m.file));
    // Every section mounted in workspace.js is swept, with at least one route (none silently empty).
    for (const { prefix, fn, file } of mounts) {
      assert.ok(routes.some(([, , pre]) => pre === prefix), `section ${prefix || '(no prefix)'} (${fn} in ${file}) has no swept route`);
      const src = readFileSync(new URL(file, routesDir), 'utf8');
      // The sweep reads GET and POST routes; any other kind would not be swept, so it is not allowed in a section.
      assert.doesNotMatch(src, /\brouter\.(put|patch|delete|all)\(/, `${file} uses a route method the sweep does not cover`);
      assert.doesNotMatch(src, /\brouter\.use\('\//, `${file} mounts a sub-router the sweep does not read`);
    }
    // The three sections added to the sweep in Phase 1 are among them.
    for (const prefix of ['/media-buyer/finance', '/branding', '/welcome']) assert.ok(mounts.some((m) => m.prefix === prefix), `${prefix} is not swept`);
    // Every route file is either a swept section or listed (with its reason) as not a workspace section.
    const files = readdirSync(routesDir).filter((f) => f.endsWith('.js'));
    const unclassified = files.filter((f) => !swept.has(f) && !NOT_WORKSPACE[f]);
    assert.deepEqual(unclassified, [], 'route files neither swept nor classified');
    assert.ok(routes.length >= 140, `only ${routes.length} routes found`);
    console.log(`  sweep: ${routes.length} workspace routes (${mounts.length} sections + workspace.js's own routes); section files: ${[...swept].sort().join(', ')}`);
  });

  test("signed out: every route of A's workspace asks for sign-in, shows nothing of A and changes nothing", async () => {
    const before = await fingerprintA();
    const anon = request.agent(app);
    const _csrf = await csrfToken(anon, '/login'); // a valid form token, so a POST is refused for being signed out, not for the token
    for (const [method, path, prefix] of routes) {
      const url = `/businesses/${A.business}${fill(path, prefix)}`;
      const res = method === 'get' ? await anon.get(url) : await anon.post(url).type('form').send(BODY({ _csrf }));
      assert.equal(res.status, 302, `${method.toUpperCase()} ${url} -> ${res.status}`);
      assert.match(res.headers.location ?? '', /^\/login(\?|$)/, `${method.toUpperCase()} ${url} -> ${res.headers.location}`);
      assert.deepEqual(leaks(res.text), [], url);
    }
    assert.equal(await fingerprintA(), before);
  });

  test("A's staff member (orders only) is refused every section their role does not include, and changes nothing", async () => {
    const before = await fingerprintA();
    const STAFF = new Set(['member', 'orders']); // what a staff member may use
    const refused = routes.filter(([, path, prefix]) => !STAFF.has(ruleOf(path, prefix)));
    assert.ok(refused.length >= 100, `${refused.length} routes`);
    for (const [method, path, prefix] of refused) {
      const url = `/businesses/${A.business}${fill(path, prefix)}`;
      const res = method === 'get' ? await staffA.get(url)
        : await staffA.post(url).type('form').send(BODY({ _csrf: await csrfToken(staffA, `/businesses/${A.business}/orders`) }));
      assert.equal(res.status, 403, `${method.toUpperCase()} ${url} -> ${res.status}`);
      assert.deepEqual(leaks(res.text), [], url);
    }
    assert.equal(await fingerprintA(), before);
    // Staff cannot make themselves owner or reach the Super Admin area either.
    assert.equal((await pool.query('SELECT role FROM business_members WHERE business_id = $1 AND user_id = $2', [A.business, A.userId])).rows[0].role, 'staff');
    assert.equal((await staffA.get('/admin')).status, 404);
  });

  test("B, in its own workspace, gets nothing of A's with A's record IDs (every GET and POST), and changes nothing", async () => {
    const before = await fingerprintA();
    const results = [];
    for (const [method, path, prefix] of routes.filter(([, p]) => p.includes(':'))) {
      const url = `/businesses/${B.business}${fill(path, prefix)}`;
      let res;
      if (method === 'get') res = await ownerB.get(url);
      else {
        const _csrf = await csrfToken(ownerB, `/businesses/${B.business}`);
        res = await ownerB.post(url).type('form').send(BODY({ _csrf }));
      }
      results.push(`${method.toUpperCase()} ${url} -> ${res.status}`);
      assert.deepEqual(leaks(res.text), [], `${method.toUpperCase()} ${url} (${res.status}) shows Business A's data`);
      assert.ok(res.status !== 200 || method === 'get', `${method.toUpperCase()} ${url} answered 200`);
      assert.ok(!(res.status >= 500), `${method.toUpperCase()} ${url} errored (${res.status})`);
    }
    // A page of B's with a version of A's (the version must belong to the page).
    for (const [method, path] of routes.filter(([, p]) => p.includes(':versionId'))) {
      const url = `/businesses/${B.business}${path.replace(':pageId', B.pageId).replace(':versionId', A.versionId)}`;
      const res = method === 'get' ? await ownerB.get(url) : await ownerB.post(url).type('form').send(BODY({ _csrf: await csrfToken(ownerB, `/businesses/${B.business}`) }));
      assert.deepEqual(leaks(res.text), [], url);
      assert.ok([302, 400, 403, 404].includes(res.status), `${url} -> ${res.status}`);
    }
    assert.equal(await fingerprintA(), before, "Business A's records changed");
    assert.ok(results.length >= 60, `${results.length} ID-based requests`);
  });

  test("B gets 404 for every route inside A's workspace, GET and POST, and changes nothing", async () => {
    const before = await fingerprintA();
    for (const [method, path, prefix] of routes) {
      const url = `/businesses/${A.business}${fill(path, prefix)}`;
      const res = method === 'get' ? await ownerB.get(url)
        : await ownerB.post(url).type('form').send(BODY({ _csrf: await csrfToken(ownerB, `/businesses/${B.business}`) }));
      assert.equal(res.status, 404, `${method.toUpperCase()} ${url}`);
      assert.deepEqual(leaks(res.text), [], url);
    }
    assert.equal(await fingerprintA(), before);
  });

  test("A's own records open for A (the sweep is not passing because the routes are broken)", async () => {
    for (const path of ['/orders/:orderId', '/products', '/landing-pages/:pageId', '/pixels', '/email-contacts', '/checkouts/:id', '/cloudy', '/wordpress', '/telegram', '/media-buyer/finance', '/branding']) {
      const prefix = path.startsWith('/media-buyer/finance') ? '/media-buyer/finance' : `/${path.split('/')[1]}`;
      const res = await ownerA.get(`/businesses/${A.business}${fill(path, prefix)}`).expect(200);
      assert.ok(leaks(res.text).length > 0, `${path} shows A's data to A`);
    }
  });
});

describe('Super Admin area', () => {
  // "Leave Super Admin" only clears this session's own Super Admin sign-in, so it is harmless for anyone.
  // The public one-time Super Admin invitation link (/admin-invite/:token) is not an admin page; it has its own tests.
  const adminRoutes = routesOf('admin.js').filter(([m, p]) => !(m === 'post' && p === '/admin/logout') && !p.startsWith('/admin-invite'));

  test('business owners get 404 for every Super Admin route, GET and POST', async () => {
    const before = await fingerprintA();
    for (const agent of [ownerA, ownerB]) {
      for (const [method, path] of adminRoutes) {
        const url = path.replace(/:id\b/g, A.business).replace(/:userId/g, A.userId);
        const res = method === 'get' ? await agent.get(url)
          : await agent.post(url).type('form').send(BODY({ _csrf: await csrfToken(agent, '/subscription'.replace('/subscription', `/businesses/${agent === ownerA ? A.business : B.business}`)) }));
        assert.equal(res.status, 404, `${method.toUpperCase()} ${url}`);
        assert.deepEqual(leaks(res.text), [], url);
      }
    }
    assert.equal(await fingerprintA(), before);
  });

  test('a business owner sees no platform menu', async () => {
    const res = await ownerA.get(`/businesses/${A.business}`).expect(200);
    assert.doesNotMatch(res.text, /href="\/admin"/);
  });
});

describe('sessions and business switching', () => {
  test('after A signs out, B signing in on the same browser sees only B', async () => {
    const browser = request.agent(app);
    let _csrf = await csrfToken(browser, '/login');
    await browser.post('/login').type('form').send({ _csrf, email: 'owner-a@shop-a.test', password: 'correct-horse-battery' }).expect(302);
    await browser.get(`/businesses/${A.business}`).expect(200);
    _csrf = await csrfToken(browser, `/businesses/${A.business}`);
    await browser.post('/logout').type('form').send({ _csrf }).expect(302);
    await browser.get(`/businesses/${A.business}`).expect(302);
    _csrf = await csrfToken(browser, '/login');
    const login = await browser.post('/login').type('form').send({ _csrf, email: 'owner-b@shop-b.test', password: 'correct-horse-battery' }).expect(302);
    const home = await browser.get(login.headers.location);
    assert.equal(home.status, 302, 'one business: straight into it');
    assert.equal(home.headers.location, `/businesses/${B.business}`);
    assert.equal((await browser.get(`/businesses/${A.business}`)).status, 404);
  });
});

describe('business API keys', () => {
  test("B's API key cannot place an order on A's page", async () => {
    const { createHash } = await import('node:crypto');
    const key = 'sk_live_betakey_0123456789abcdefghij';
    await pool.query('UPDATE api_keys SET key_hash = $2 WHERE id = $1', [B.keyId, createHash('sha256').update(key).digest('hex')]);
    await pool.query("UPDATE landing_pages SET status = 'active' WHERE id = $1", [A.pageId]);
    const before = (await pool.query('SELECT count(*)::int AS n FROM orders WHERE business_id = $1', [A.business])).rows[0].n;
    const res = await request(app).post('/api/public/orders').set('Authorization', `Bearer ${key}`).send({
      landingPage: 'alpha-page', customerName: 'Cross Business', phone: '+2348011112222', address: '1 Test Street, Lagos',
      items: [{ productCode: 'alpha-cream', quantity: 1 }], idempotencyKey: 'cross-business-0123456789',
    });
    assert.ok(res.status >= 400, `answered ${res.status}`);
    assert.equal((await pool.query('SELECT count(*)::int AS n FROM orders WHERE business_id = $1', [A.business])).rows[0].n, before);
    await pool.query("UPDATE landing_pages SET status = 'draft' WHERE id = $1", [A.pageId]);
  });
});

describe('database guards (even if application code forgot a check)', () => {
  const refused = async (sql, params) => assert.rejects(pool.query(sql, params), /cross-(business|page) reference refused/);

  test("the database refuses to link a record of B's to a record of A's", async () => {
    await refused("UPDATE orders SET landing_page_id = $2 WHERE id = $1", [B.orderId, A.pageId]);
    await refused("INSERT INTO order_items (order_id, product_id, product_code, product_name, quantity, unit_price_minor, line_total_minor) VALUES ($1, $2, 'c', 'x', 1, 1, 1)", [B.orderId, A.productId]);
    await refused('INSERT INTO landing_page_products (landing_page_id, product_id) VALUES ($1, $2)', [B.pageId, A.productId]);
    await refused('INSERT INTO tracking_pixel_pages (tracking_pixel_id, landing_page_id) VALUES ($1, $2)', [B.pixel, A.pageId]);
    await refused('UPDATE landing_pages SET upsell_product_id = $2 WHERE id = $1', [B.pageId, A.productId]);
    await refused('UPDATE checkout_sessions SET order_id = $2 WHERE id = $1', [B.checkout, A.orderId]);
    await refused("INSERT INTO email_messages (business_id, kind, order_id, to_email, scheduled_for, idempotency_key) VALUES ($1, 'test', $2, 'x@x.test', now(), 'guard-test-1')", [B.business, A.orderId]);
    await refused('UPDATE landing_pages SET published_version_id = $2 WHERE id = $1', [B.pageId, A.versionId]);
  });

  test('links within one business still work', async () => {
    await pool.query('UPDATE landing_pages SET upsell_product_id = $2 WHERE id = $1', [B.pageId, B.productId]);
    await pool.query('UPDATE landing_pages SET published_version_id = $2 WHERE id = $1', [B.pageId, B.versionId]);
    await pool.query('UPDATE landing_pages SET upsell_product_id = NULL, published_version_id = NULL WHERE id = $1', [B.pageId]);
  });
});

describe('public links and files', () => {
  test("A's order, draft page and page files are not reachable without their secret token", async () => {
    const anon = request(app);
    for (const url of [`/o/SKY-ALPHA1`, `/o/SKY-ALPHA1?t=wrong-token-0123456789`, `/o/sky-alpha1?t=`]) {
      const res = await anon.get(url);
      assert.equal(res.status, 404, url);
      assert.deepEqual(leaks(res.text), [], url);
    }
    const ok = await anon.get('/o/SKY-ALPHA1?t=tok-Alpha-0123456789');
    assert.equal(ok.status, 200, 'with the token, the customer sees their own confirmation');
    // A draft page has no public catalog, and its version is not served without a signed preview link.
    assert.equal((await anon.get('/api/public/pages/alpha-page/catalog')).status, 404);
    assert.equal((await anon.get(`/_preview/${A.versionId}/not-a-valid-signature/`).set('Host', 'pages.test')).status >= 400, true);
    assert.notEqual((await ownerB.get(`/businesses/${B.business}/landing-pages/${A.pageId}/preview`)).status, 200);
  });
});
