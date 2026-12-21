// Selar checkout for the Skill Forge courses (ScaleForge Business Hub): the page takes the customer's name, WhatsApp
// number and email as a LEAD, then sends them to the course's own Selar checkout. Skyfly creates no order, enrols
// nobody and counts no purchase; a lead is shown as paid only when a team member marks it after checking Selar.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import request from 'supertest';
import { setup, resetDatabase, signUp, openClientSignup, csrfToken } from './helpers.js';
import { installPackagedPages } from '../src/services/packagedPages.js';
import { ensureScaleForgeHub } from '../src/services/setup.js';
import { clearOriginCache } from '../src/lib/origins.js';
import { deriveVersion } from '../src/hosting/connect.js';
import { readFile } from '../src/hosting/storage.js';

const { pool, app: ex } = setup({ allowedOrigins: [], publicBaseUrl: 'http://skyfly.test' });
const app = ex.listen(0);
const quiet = { log: () => {}, error: () => {} };
const CFG = { publicBaseUrl: 'http://skyfly.test', pagesBaseUrl: '' };
const one = async (q, p = []) => (await pool.query(q, p)).rows[0];
const SELAR = {
  'ai-content-creation-monetisation': 'https://selar.com/jn63dl6949',
  'whatsapp-business-sales-mastery': 'https://selar.com/9e98f15u29',
  'meta-ads-mastery': 'https://selar.com/8wb4t1h7av',
};
const PRICE = { 'ai-content-creation-monetisation': 7500, 'whatsapp-business-sales-mastery': 7500, 'meta-ads-mastery': 15000 };
let hub; let owner; let laroseOwner; let larose; let n = 0;

const lead = (slug, customer = {}, extra = {}) => request(app).post('/api/public/leads').set('Origin', 'null').send({
  landingPage: slug, product: slug,
  customer: { name: 'Ada Learner', phone: `0803${String(3000000 + (n += 1))}`, email: `ada${n}@example.com`, ...customer },
  source: { utm_source: 'facebook', utm_medium: 'paid', utm_campaign: 'dec-launch', fbclid: 'fb.click.123', referrer: 'https://l.facebook.com/' }, ...extra });

before(async () => {
  await resetDatabase(pool); await openClientSignup(pool);
  owner = await signUp(app, { name: 'Platform owner', email: 'laroseskincare3@gmail.com' });
  hub = (await ensureScaleForgeHub(pool, quiet)).businessId;
  laroseOwner = await signUp(app, { name: 'Larose owner', email: 'owner@larose.test', business: 'Larose Natural Skincare Nigeria' });
  larose = await one("SELECT id FROM businesses WHERE name = 'Larose Natural Skincare Nigeria'");
  await pool.query("INSERT INTO products (business_id, code, name, price_minor) VALUES ($1, 'glow', 'Glow set', 2350000)", [larose.id]);
  const out = await installPackagedPages(pool, CFG, { log: quiet });
  assert.equal(out.filter((r) => r.status === 'published').length, 3);
  clearOriginCache();
});
after(async () => { app.close(); await pool.end(); });

test('the three Selar links are set once on the Hub\'s own courses (never on Larose), and are not put back once the owner changes them', async () => {
  const { rows } = await pool.query('SELECT code, external_checkout_url FROM products WHERE business_id = $1 AND external_checkout_url IS NOT NULL ORDER BY code', [hub]);
  assert.deepEqual(Object.fromEntries(rows.map((r) => [r.code, r.external_checkout_url])), SELAR);
  assert.equal((await one('SELECT count(*)::int AS n FROM products WHERE business_id <> $1 AND external_checkout_url IS NOT NULL', [hub])).n, 0);
  // The owner removes one link: a restart (install again) does not put it back.
  await pool.query("UPDATE products SET external_checkout_url = NULL WHERE business_id = $1 AND code = 'meta-ads-mastery'", [hub]);
  await installPackagedPages(pool, CFG, { log: quiet });
  assert.equal((await one("SELECT external_checkout_url AS u FROM products WHERE business_id = $1 AND code = 'meta-ads-mastery'", [hub])).u, null);
  await pool.query("UPDATE products SET external_checkout_url = $2 WHERE business_id = $1 AND code = 'meta-ads-mastery'", [hub, SELAR['meta-ads-mastery']]);
  // The database only takes Selar addresses.
  for (const bad of ['https://evil.example/pay', 'http://selar.com/x', 'https://selar.com.evil.example/x', 'javascript:alert(1)', 'https://selar.com/x"><script>']) {
    await assert.rejects(pool.query("UPDATE products SET external_checkout_url = $2 WHERE business_id = $1 AND code = 'meta-ads-mastery'", [hub, bad]), bad);
  }
});

test('the owner edits the Selar link on the Products screen (Hub only; Selar addresses only; Larose cannot)', async () => {
  const id = (await one("SELECT id FROM products WHERE business_id = $1 AND code = 'ai-content-creation-monetisation'", [hub])).id;
  const form = await owner.get(`/businesses/${hub}/products`).expect(200);
  assert.equal((form.text.match(/data-selar-url/g) || []).length, 3);
  assert.ok(form.text.includes(SELAR['ai-content-creation-monetisation']));
  const save = async (agent, biz, url, own = biz) => agent.post(`/businesses/${biz}/products/${id}`).type('form').send({
    _csrf: await csrfToken(agent, `/businesses/${own}/products`), name: 'AI Content Creation & Monetisation Academy', price: '7500', sort_order: '1', active: 'on',
    payment_settings: '1', paystack_enabled: 'on', external_checkout_url: url });
  for (const bad of ['https://evil.example/pay', 'https://selar.co.evil/x', 'not a link']) {
    const r = await save(owner, hub, bad);
    assert.notEqual(r.status, 302, bad);
  }
  assert.equal((await save(owner, hub, 'https://selar.com/newcode123/')).status, 302);
  assert.equal((await one('SELECT external_checkout_url AS u FROM products WHERE id = $1', [id])).u, 'https://selar.com/newcode123');
  assert.equal((await save(owner, hub, SELAR['ai-content-creation-monetisation'])).status, 302);
  const lf = await laroseOwner.get(`/businesses/${larose.id}/products`).expect(200);
  assert.doesNotMatch(lf.text, /data-selar-url/);
  const cross = await save(laroseOwner, hub, 'https://selar.com/stolen', larose.id);
  assert.ok([403, 404].includes(cross.status));
  assert.equal((await one('SELECT external_checkout_url AS u FROM products WHERE id = $1', [id])).u, SELAR['ai-content-creation-monetisation']);
});

test('catalog: each course says Selar with its own link; never Paystack', async () => {
  for (const [code, url] of Object.entries(SELAR)) {
    const cat = (await request(app).get(`/api/public/pages/${code}/catalog`).expect(200)).body;
    assert.equal(cat.products.length, 1);
    assert.deepEqual(cat.products[0].checkout, { provider: 'selar', url });
    assert.equal(cat.products[0].pay.paystack, false);
    assert.equal(cat.products[0].price, PRICE[code]);
  }
});

test('lead: saved for the right course, then the course\'s own Selar checkout; no order, no enrolment, no purchase', async () => {
  const before = await one('SELECT (SELECT count(*) FROM orders)::int AS o, (SELECT count(*) FROM enrolments)::int AS e, (SELECT count(*) FROM conversion_events)::int AS p');
  for (const code of Object.keys(SELAR)) {
    const r = await lead(code, { marketingConsent: true });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    assert.equal(r.body.checkoutUrl, SELAR[code]);
    assert.equal(r.body.provider, 'selar');
    assert.equal(r.body.value, PRICE[code]);
    assert.equal(r.body.currency, 'NGN');
    assert.match(r.body.leadEventId, /^lead_\d+$/);
    const row = await one('SELECT * FROM page_leads WHERE id = $1', [r.body.leadEventId.slice(5)]);
    assert.equal(Number(row.business_id), Number(hub));
    assert.equal(row.product_code, code);
    assert.equal(Number(row.price_minor), PRICE[code] * 100);
    assert.equal(row.status, 'checkout_opened');
    assert.ok(row.checkout_opened_at);
    assert.equal(row.marketing_consent, true);
    assert.ok(row.consent_at);
    assert.match(row.phone, /^\+2348033/);
    assert.deepEqual([row.utm_source, row.utm_medium, row.utm_campaign, row.fbclid, row.referrer], ['facebook', 'paid', 'dec-launch', 'fb.click.123', 'https://l.facebook.com/']);
  }
  const after = await one('SELECT (SELECT count(*) FROM orders)::int AS o, (SELECT count(*) FROM enrolments)::int AS e, (SELECT count(*) FROM conversion_events)::int AS p');
  assert.deepEqual(after, before, 'no order, no enrolment and no server purchase event');
  // Marketing consent is optional (off unless ticked).
  const r = await lead('meta-ads-mastery');
  assert.equal((await one('SELECT marketing_consent FROM page_leads WHERE id = $1', [r.body.leadEventId.slice(5)])).marketing_consent, false);
});

test('lead: the same customer tapping again soon after updates their lead (one lead, same event ID)', async () => {
  const customer = { name: 'Bola Twice', phone: '08035550000', email: 'Bola.Twice@Example.com' };
  const a = await lead('whatsapp-business-sales-mastery', customer);
  const b = await lead('whatsapp-business-sales-mastery', { ...customer, name: 'Bola T. Twice' });
  assert.equal(a.status, 201); assert.equal(b.status, 200);
  assert.equal(a.body.leadEventId, b.body.leadEventId);
  const rows = (await pool.query("SELECT customer_name, email FROM page_leads WHERE email = 'bola.twice@example.com'")).rows;
  assert.deepEqual(rows, [{ customer_name: 'Bola T. Twice', email: 'bola.twice@example.com' }]);
});

test('lead: refused with nothing saved for bad details, bots, other websites, other businesses\' products and courses without Selar', async () => {
  const count = async () => (await one('SELECT count(*)::int AS n FROM page_leads')).n;
  const start = await count();
  const bad = [
    [await lead('ai-content-creation-monetisation', { name: 'A' }), 400],
    [await lead('ai-content-creation-monetisation', { phone: '123' }), 400],
    [await lead('ai-content-creation-monetisation', { email: 'not-an-email' }), 400],
    [await lead('ai-content-creation-monetisation', { email: '' }), 400],
    [await lead('ai-content-creation-monetisation', {}, { website: 'http://spam.example' }), 400],
    // A course from another page, or Larose's product, named on this page.
    [await lead('ai-content-creation-monetisation', {}, { product: 'meta-ads-mastery' }), 400],
    [await lead('ai-content-creation-monetisation', {}, { product: 'glow' }), 400],
    [await lead('no-such-page'), 400],
  ];
  for (const [r, status] of bad) assert.equal(r.status, status, JSON.stringify(r.body));
  assert.deepEqual(bad[1][0].body.fields && Object.keys(bad[1][0].body.fields), ['phone']);
  // From a website that is not this page's.
  const other = await request(app).post('/api/public/leads').set('Origin', 'https://evil.example').send({ landingPage: 'meta-ads-mastery', product: 'meta-ads-mastery', customer: { name: 'Eve', phone: '08031112222', email: 'eve@example.com' } });
  assert.ok([403, 401].includes(other.status), String(other.status));
  const noOrigin = await request(app).post('/api/public/leads').send({ landingPage: 'meta-ads-mastery', product: 'meta-ads-mastery', customer: { name: 'Eve', phone: '08031112222', email: 'eve@example.com' } });
  assert.equal(noOrigin.status, 401);
  // A course without a Selar link: no lead, no checkout address.
  await pool.query("UPDATE products SET external_checkout_url = NULL WHERE business_id = $1 AND code = 'meta-ads-mastery'", [hub]);
  const closed = await lead('meta-ads-mastery');
  assert.equal(closed.status, 409); assert.equal(closed.body.checkoutUrl, undefined);
  await pool.query("UPDATE products SET external_checkout_url = $2 WHERE business_id = $1 AND code = 'meta-ads-mastery'", [hub, SELAR['meta-ads-mastery']]);
  assert.equal(await count(), start);
  // The database refuses a lead pointing at another business's product, whatever writes it.
  const glow = await one("SELECT id FROM products WHERE business_id = $1 AND code = 'glow'", [larose.id]);
  await assert.rejects(pool.query(`INSERT INTO page_leads (business_id, product_id, product_code, product_name, price_minor, currency, customer_name, phone, email, checkout_url)
    VALUES ($1, $2, 'glow', 'Glow', 1, 'NGN', 'Eve Mallory', '+2348031112222', 'eve@example.com', 'https://selar.com/x')`, [hub, glow.id]));
});

test('a Selar course can never be ordered through Skyfly\'s own checkout', async () => {
  const r = await request(app).post('/api/public/orders').set('Origin', 'null').send({
    landingPage: 'meta-ads-mastery', idempotencyKey: 'selar-no-order-000000000001', paymentMethod: 'paystack',
    customer: { name: 'Ada Learner', phone: '08031234567', email: 'ada@example.com', address: '', state: '' }, items: [{ product: 'meta-ads-mastery', quantity: 1 }] });
  assert.equal(r.status, 409);
  assert.equal((await one("SELECT count(*)::int AS n FROM orders WHERE email = 'ada@example.com'")).n, 0);
});

test('dashboard: leads are listed apart from paid students, marked paid only by the team (audited), exported; Larose sees none', async () => {
  const t = await owner.get(`/businesses/${hub}/training`).expect(200);
  assert.match(t.text, /data-leads/);
  assert.match(t.text, /A lead is not a paid customer/);
  const leadRows = t.text.match(/data-lead="\d+"/g) || [];
  assert.ok(leadRows.length >= 5);
  assert.match(t.text, /Lead: sent to Selar, payment not confirmed/);
  assert.match(t.text, /https:\/\/wa\.me\/2348033/);
  assert.doesNotMatch(t.text.split('data-enrolments')[1], /Ada Learner/, 'no lead among the enrolments');
  // Mark one paid (with the Selar order ref), another not paid.
  const [paidId, notPaidId] = (await pool.query("SELECT id FROM page_leads WHERE business_id = $1 ORDER BY id LIMIT 2", [hub])).rows.map((r) => r.id);
  const token = await csrfToken(owner, `/businesses/${hub}/training`);
  await owner.post(`/businesses/${hub}/training/leads/${paidId}/status`).type('form').send({ _csrf: token, status: 'paid_confirmed', note: 'Selar #SL-1001' }).expect(302);
  await owner.post(`/businesses/${hub}/training/leads/${notPaidId}/status`).type('form').send({ _csrf: token, status: 'not_paid' }).expect(302);
  const p = await one('SELECT status, status_note, status_changed_by, status_changed_at FROM page_leads WHERE id = $1', [paidId]);
  assert.equal(p.status, 'paid_confirmed'); assert.equal(p.status_note, 'Selar #SL-1001'); assert.ok(p.status_changed_by); assert.ok(p.status_changed_at);
  assert.equal((await one("SELECT count(*)::int AS n FROM audit_log WHERE action = 'lead.status' AND entity_id = $1", [String(paidId)])).n, 1);
  // Marking paid creates nothing else: no order, no enrolment, no purchase event.
  assert.equal((await one('SELECT count(*)::int AS n FROM orders WHERE business_id = $1', [hub])).n, 0);
  assert.equal((await one('SELECT count(*)::int AS n FROM enrolments')).n, 0);
  const t2 = await owner.get(`/businesses/${hub}/training`).expect(200);
  assert.match(t2.text, /Paid: confirmed on Selar/);
  assert.match(t2.text, /data-leads-paid>1</);
  // Without the form token: refused.
  const noCsrf = await owner.post(`/businesses/${hub}/training/leads/${notPaidId}/status`).type('form').send({ status: 'paid_confirmed' });
  assert.equal(noCsrf.status, 403);
  // Undo.
  await owner.post(`/businesses/${hub}/training/leads/${notPaidId}/status`).type('form').send({ _csrf: token, status: 'checkout_opened' }).expect(302);
  // Export: this business's leads only.
  const csv = await owner.get(`/businesses/${hub}/training/leads.csv`).expect(200);
  assert.match(csv.headers['content-type'], /text\/csv/);
  assert.match(csv.text, /Paid: confirmed on Selar/);
  assert.match(csv.text, /Selar #SL-1001/);
  assert.match(csv.text, /facebook/);
  assert.equal((await one("SELECT count(*)::int AS n FROM audit_log WHERE action = 'leads.exported'")).n, 1);
  // Larose: no leads of the Hub, cannot export or mark them, not even by changing the address.
  const lt = await laroseOwner.get(`/businesses/${larose.id}/training`);
  if (lt.status === 200) assert.doesNotMatch(lt.text, /Ada Learner|ada\d+@example\.com/);
  const lcsv = await laroseOwner.get(`/businesses/${larose.id}/training/leads.csv`);
  if (lcsv.status === 200) assert.doesNotMatch(lcsv.text, /example\.com/);
  assert.ok([403, 404].includes((await laroseOwner.get(`/businesses/${hub}/training/leads.csv`)).status));
  const ltoken = await csrfToken(laroseOwner, `/businesses/${larose.id}/products`);
  const cross = await laroseOwner.post(`/businesses/${hub}/training/leads/${notPaidId}/status`).type('form').send({ _csrf: ltoken, status: 'paid_confirmed' });
  assert.ok([403, 404].includes(cross.status));
  const viaOwn = await laroseOwner.post(`/businesses/${larose.id}/training/leads/${notPaidId}/status`).type('form').send({ _csrf: ltoken, status: 'paid_confirmed' });
  assert.ok([403, 404].includes(viaOwn.status), String(viaOwn.status));
  assert.equal((await one('SELECT status FROM page_leads WHERE id = $1', [notPaidId])).status, 'checkout_opened');
});

test('pages: Selar wording, original colours and prices kept, search-engine details, no Paystack promise', async () => {
  const colour = { 'ai-content-creation-monetisation': /#ff4a1c/i, 'whatsapp-business-sales-mastery': /#073b30/i, 'meta-ads-mastery': /#1d2bd8/i };
  for (const code of Object.keys(SELAR)) {
    const pub = await request(app).get(`/p/${code}/`).expect(200);
    const h = pub.text;
    assert.match(h, colour[code], code);
    assert.ok(h.includes('<!-- skyfly-update:launch-2 -->'), code);
    assert.match(h, /<h3>Pay securely on Selar<\/h3>/);
    assert.match(h, /secure Selar checkout for this course/);
    assert.doesNotMatch(h, /Paystack/, `${code}: no Paystack wording`);
    assert.match(h, /<title>[^<]*Skill Forge<\/title>/);
    assert.equal((h.match(/<title>/g) || []).length, 1);
    assert.match(h, /<meta name="description" content="[^"]{60,160}">/);
    assert.equal((h.match(/<meta name="description"/g) || []).length, 1);
    assert.ok(h.includes(`<link rel="canonical" href="http://skyfly.test/p/${code}/">`), code);
    assert.ok(h.includes(`<meta property="og:url" content="http://skyfly.test/p/${code}/">`));
    assert.match(h, /<meta property="og:title"/);
    assert.match(h, /<meta name="robots" content="index, follow">/);
    assert.doesNotMatch(h, /noindex/);
    const ld = JSON.parse(h.match(/<script type="application\/ld\+json">(.*?)<\/script>/s)[1]);
    assert.equal(ld['@type'], 'Course');
    assert.deepEqual([ld.offers.price, ld.offers.priceCurrency], [String(PRICE[code]), 'NGN']);
    assert.equal((h.match(/<h1[\s>]/g) || []).length, 1, `${code}: one main heading`);
    assert.match(h, /<meta name="viewport" content="width=device-width, initial-scale=1">/);
    // No private Telegram link and no Selar link written into the page (the checkout address comes from Skyfly).
    assert.doesNotMatch(h, /t\.me\/|selar\.com/);
  }
  // Larose's pages are untouched: no canonical added (not a training page).
});

test('search engines: robots.txt allows the pages and names the sitemap; the sitemap lists the three course pages only', async () => {
  const robots = await request(app).get('/robots.txt').expect(200);
  assert.match(robots.text, /User-agent: \*\nAllow: \//);
  assert.match(robots.text, /Sitemap: http:\/\/skyfly\.test\/sitemap\.xml/);
  assert.doesNotMatch(robots.text, /Disallow: \/p\/|Disallow: \/\n/);
  const sm = await request(app).get('/sitemap.xml').expect(200);
  assert.match(sm.headers['content-type'], /xml/);
  const locs = [...sm.text.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1]).sort();
  assert.deepEqual(locs, Object.keys(SELAR).map((c) => `http://skyfly.test/p/${c}/`).sort());
});

test('page update launch-2: applied once to the live (launch-1) pages; an owner-changed page is never overwritten', async () => {
  // As in production now: the live page is the launch-1 version (before Selar). Rebuild it from today's page.
  const back = {};
  const { readFileSync } = await import('node:fs');
  for (const code of Object.keys(SELAR)) {
    const m = JSON.parse(readFileSync(new URL(`../landing-pages/install/${code}/manifest.json`, import.meta.url), 'utf8'));
    const u2 = m.update.find((u) => u.id === 'launch-2');
    const lp = await one('SELECT id, published_version_id FROM landing_pages WHERE slug = $1', [code]);
    const cur = await one('SELECT id, entry_path, landing_page_id AS page_id FROM page_versions WHERE id = $1', [lp.published_version_id]);
    let html = (await readFile(pool, cur.id, cur.entry_path)).data.toString('utf8');
    for (const e of u2.edits) { assert.equal(html.split(e.replace).length, 2, `${code}: ${e.replace.slice(0, 60)}`); html = html.replace(e.replace, e.find); }
    html = html.replace(/\n?<!-- skyfly-update:launch-2 -->/, '');
    back[code] = { lp, cur, html };
    const prev = await deriveVersion(pool, cur, html, new Map(), 'launch-1 page', null);
    await pool.query('UPDATE landing_pages SET published_version_id = $2 WHERE id = $1', [lp.id, prev]);
    assert.match((await request(app).get(`/p/${code}/`)).text, /Paystack/, `${code}: the launch-1 page is live`);
  }
  const up = await installPackagedPages(pool, CFG, { log: quiet });
  assert.deepEqual(up.filter((r) => r.status !== 'skipped_business').map((r) => r.status).sort(), ['updated', 'updated', 'updated']);
  for (const code of Object.keys(SELAR)) {
    const h = (await request(app).get(`/p/${code}/`).expect(200)).text;
    assert.doesNotMatch(h, /Paystack/); assert.match(h, /Pay securely on Selar/); assert.ok(h.includes('<!-- skyfly-update:launch-2 -->'));
  }
  // Once only.
  const again = await installPackagedPages(pool, CFG, { log: quiet });
  assert.deepEqual(again.filter((r) => r.status !== 'skipped_business').map((r) => r.status).sort(), ['exists', 'exists', 'exists']);
  // An owner-changed launch-1 page (one FAQ answer rewritten): kept as the owner left it.
  const { lp, cur, html } = back['meta-ads-mastery'];
  const owned = await deriveVersion(pool, cur, html.replace('<summary>How do I pay?</summary><p>Tap Enrol now,', '<summary>How do I pay?</summary><p>Message us, or tap Enrol now,'), new Map(), 'Owner edit', null);
  await pool.query('UPDATE landing_pages SET published_version_id = $2 WHERE id = $1', [lp.id, owned]);
  await installPackagedPages(pool, CFG, { log: quiet });
  assert.equal((await one('SELECT published_version_id AS v FROM landing_pages WHERE id = $1', [lp.id])).v, owned);
});
