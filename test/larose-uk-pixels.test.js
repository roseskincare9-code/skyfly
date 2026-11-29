// The Laros UK Campaign page is limited to the business's main Meta pixel 1357015185691765 (landing_pages.pixel_allowlist).
// Mirrors production (pixel audit, 2026-11-29): business #2 has 1357015185691765 and 8 other Meta IDs on all
// pages, plus one ID assigned to the Nigerian pages only; business #11 has its own records of two of the same IDs.
// The other IDs keep all their other pages (and pages added later); nothing is changed, removed or switched off.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import request from 'supertest';
import { setup, resetDatabase, csrfToken } from './helpers.js';
import { installPackagedPage } from '../src/services/packagedPages.js';
import { hashPassword } from '../src/lib/passwords.js';
import { pagePixels, browserConfig, markBrowserSeen } from '../src/services/pixels.js';

const SRC = path.resolve('landing-pages/install/larose-uk');
const { pool, app } = setup({ allowedOrigins: [] });
const quiet = { log: () => {}, error: () => {} };
const cfg = { publicBaseUrl: 'http://skyfly.test' };
const MAIN = '1357015185691765';
const ALL_PAGES = ['1087347357386553', '1105657388903531', '1653102723149813', '1130654146607839', '4389240701387003', '1798662434594348', '2142131173404318', '1812353773411989'];
const NG_ONLY = '1395209215400304';
const EV = ['PageView', 'ViewContent', 'InitiateCheckout', 'Lead', 'Purchase'];
let larose; let exfol; let ukId; let ngId; let skinId; let before0;

const snapshot = async () => (await pool.query(
  `SELECT tp.business_id, tp.pixel_id, tp.name, tp.enabled, tp.all_pages, tp.events,
          coalesce((SELECT array_agg(landing_page_id ORDER BY landing_page_id) FROM tracking_pixel_pages WHERE tracking_pixel_id = tp.id), '{}') AS pages
     FROM tracking_pixels tp ORDER BY tp.id`)).rows;
const ids = (list) => list.map((s) => s.pixel_id);
async function signIn(email) {
  const agent = request.agent(app);
  const _csrf = await csrfToken(agent, '/login');
  await agent.post('/login').type('form').send({ _csrf, email, password: 'correct-horse-battery' }).expect(302);
  return agent;
}

before(async () => {
  await resetDatabase(pool);
  const hash = await hashPassword('correct-horse-battery');
  const user = async (email) => (await pool.query('INSERT INTO users (email, password_hash, name, email_verified_at) VALUES ($1, $2, $1, now()) RETURNING id', [email, hash])).rows[0].id;
  const owner = await user('owner@larose.test');
  const biz = async (slug, name) => (await pool.query("INSERT INTO businesses (owner_id, name, slug, currency, subscription_status) VALUES ($1, $2, $3, 'NGN', 'internal') RETURNING id, slug", [owner, name, slug])).rows[0];
  await biz('placeholder-one', 'Placeholder');
  larose = await biz('larose-nigeria', 'Larose Natural Skincare Nigeria'); // #2, as in production (the migration names it)
  exfol = await biz('3-in-1-exfoliating-package', '3 in 1 Exfoliating package');
  await pool.query("INSERT INTO business_members (business_id, user_id, role) VALUES ($1, $2, 'owner')", [larose.id, owner]);
  const staff = await user('staff@larose.test');
  await pool.query("INSERT INTO business_members (business_id, user_id, role) VALUES ($1, $2, 'staff')", [larose.id, staff]);
  const page = async (b, slug, name) => (await pool.query("INSERT INTO landing_pages (business_id, name, slug, status) VALUES ($1, $2, $3, 'active') RETURNING id", [b, name, slug])).rows[0].id;
  ngId = await page(larose.id, 'larosenigeria', 'Larose Nigeria (GitHub Pages)');
  skinId = await page(larose.id, 'larose-skincare', 'Larose Skincare (Skyfly-hosted)');
  const exPage = await page(exfol.id, 'exfoliating-3-in-1-combo', 'Exfoliating 3-in-1 Combo');
  const px = async (b, id, name, allPages) => (await pool.query(
    'INSERT INTO tracking_pixels (business_id, platform, name, pixel_id, enabled, all_pages, events) VALUES ($1, \'meta\', $2, $3, true, $4, $5) RETURNING id', [b, name, id, allPages, EV])).rows[0].id;
  await px(larose.id, MAIN, 'Main Meta pixel', true);
  for (const [i, id] of ALL_PAGES.entries()) await px(larose.id, id, `Larose extra ${i + 1}`, true);
  const ngOnly = await px(larose.id, NG_ONLY, 'skincare', false);
  for (const p of [ngId, skinId]) await pool.query('INSERT INTO tracking_pixel_pages (tracking_pixel_id, landing_page_id) VALUES ($1, $2)', [ngOnly, p]);
  await px(exfol.id, '2142131173404318', 'Skincare tems', true);
  await px(exfol.id, '1812353773411989', 'Isuama tems', true);
  void exPage;
  before0 = await snapshot();
  const r = await installPackagedPage(pool, cfg, SRC, { log: quiet });
  assert.equal(r.status, 'published', JSON.stringify(r));
  ukId = r.pageId;
});
after(() => pool.end());

test('the package limits the UK page to pixel 1357015185691765; no tracking ID is added, changed, removed or switched off', async () => {
  assert.equal(JSON.parse(readFileSync(path.join(SRC, 'manifest.json'), 'utf8')).page.pixelsOnly, true);
  assert.deepEqual(await snapshot(), before0);
  const { rows: [p] } = await pool.query('SELECT lp.pixel_allowlist, tp.pixel_id FROM landing_pages lp JOIN tracking_pixels tp ON tp.id = ANY(lp.pixel_allowlist) WHERE lp.id = $1', [ukId]);
  assert.equal(p.pixel_id, MAIN);
  assert.equal(p.pixel_allowlist.length, 1);
});

test('events: the UK page goes to 1357015185691765 only (no Purchase at save); the Nigerian pages keep all their IDs', async () => {
  const uk = await pagePixels(pool, larose.id, ukId);
  assert.deepEqual(ids(uk), [MAIN]);
  assert.deepEqual(uk[0].events, ['PageView', 'ViewContent', 'InitiateCheckout', 'Lead']);
  for (const page of [ngId, skinId]) {
    const ng = await pagePixels(pool, larose.id, page);
    assert.deepEqual(ids(ng), [MAIN, ...ALL_PAGES, NG_ONLY]);
    assert.ok(ng.every((s) => s.events.includes('Purchase')));
  }
  // What the UK page's browser loads, through the public endpoint: one pixel, so nothing is loaded twice.
  const res = await request(app).get('/api/public/pages/larose-uk/tracking').expect(200);
  assert.deepEqual(res.body.pixels.map((x) => x.id), [MAIN]);
  assert.deepEqual((await browserConfig(pool, { id: ukId, slug: 'larose-uk', business_id: larose.id })).pixels.map((x) => x.id), [MAIN]);
});

test('a page added to Laros later gets every all-pages ID automatically (1357015185691765 and the 8 others)', async () => {
  const { rows: [p] } = await pool.query("INSERT INTO landing_pages (business_id, name, slug, status) VALUES ($1, 'New Laros page', 'larose-new', 'active') RETURNING id", [larose.id]);
  assert.deepEqual(ids(await pagePixels(pool, larose.id, p.id)), [MAIN, ...ALL_PAGES]);
  await pool.query('DELETE FROM landing_pages WHERE id = $1', [p.id]);
});

test('no other business is affected: business #11 keeps its own two IDs; the UK page never uses them', async () => {
  const { rows: [ex] } = await pool.query("SELECT id FROM landing_pages WHERE slug = 'exfoliating-3-in-1-combo'");
  assert.deepEqual(ids(await pagePixels(pool, exfol.id, ex.id)), ['2142131173404318', '1812353773411989']);
  // The UK page's tracking (Laros, #2) never includes business #11's records of those IDs.
  assert.ok((await pagePixels(pool, larose.id, ukId)).every((s) => Number(s.business_id) === Number(larose.id)));
  const { rows } = await pool.query('SELECT name FROM tracking_pixels WHERE business_id = $1 ORDER BY id', [exfol.id]);
  assert.deepEqual(rows.map((r) => r.name), ['Skincare tems', 'Isuama tems']);
});

test('"browser tag loaded" from the UK page marks only 1357015185691765, even if other IDs are reported', async () => {
  const reported = [MAIN, ...ALL_PAGES].map((id) => ({ provider: 'meta', id }));
  assert.equal(await markBrowserSeen(pool, { id: ukId, slug: 'larose-uk', business_id: larose.id }, reported), 1);
  const { rows } = await pool.query('SELECT pixel_id FROM tracking_pixels WHERE browser_seen_at IS NOT NULL');
  assert.deepEqual(ids(rows), [MAIN]);
});

test('server Purchase on a UK order marked Paid can only go to 1357015185691765', async () => {
  // recordPurchase sends to the IDs pagePixels returns for the order's page: an excluded ID with a server token
  // still gets nothing from the UK page.
  await pool.query("UPDATE tracking_pixels SET server_purchase = true, access_token_enc = 'x' WHERE pixel_id = $1 AND business_id = $2", [ALL_PAGES[0], larose.id]);
  assert.ok(!ids(await pagePixels(pool, larose.id, ukId)).includes(ALL_PAGES[0]));
  assert.ok(ids(await pagePixels(pool, larose.id, ngId)).includes(ALL_PAGES[0]));
  await pool.query("UPDATE tracking_pixels SET server_purchase = false, access_token_enc = NULL WHERE pixel_id = $1 AND business_id = $2", [ALL_PAGES[0], larose.id]);
});

test('Tracking & Pixels shows the exception; the page form shows and changes the limit (owner only, own IDs only)', async () => {
  const agent = await signIn('owner@larose.test');
  const list = await agent.get(`/businesses/${larose.id}/pixels`).expect(200);
  assert.equal((list.text.match(/data-pixel-excluded/g) ?? []).length, 8);
  assert.match(list.text, /except Laros UK Campaign/);
  const form = await agent.get(`/businesses/${larose.id}/landing-pages/${ukId}`).expect(200);
  assert.match(form.text, /data-page-pixels/);
  assert.equal((form.text.match(/data-page-pixel="/g) ?? []).length, 9);
  assert.match(form.text, new RegExp(`value="only" checked`));
  // Saving with another business's ID ticked: only Laros's own ID is kept.
  const { rows: [foreign] } = await pool.query('SELECT id FROM tracking_pixels WHERE business_id = $1 LIMIT 1', [exfol.id]);
  const { rows: [main] } = await pool.query('SELECT id FROM tracking_pixels WHERE business_id = $1 AND pixel_id = $2', [larose.id, MAIN]);
  const save = async (extra) => {
    const page = await agent.get(`/businesses/${larose.id}/landing-pages/${ukId}`);
    const _csrf = page.text.match(/name="_csrf" value="([^"]+)"/)[1];
    const { rows: [lp] } = await pool.query('SELECT name, slug, status FROM landing_pages WHERE id = $1', [ukId]);
    const products = (await pool.query('SELECT product_id FROM landing_page_products WHERE landing_page_id = $1', [ukId])).rows.map((r) => String(r.product_id));
    await agent.post(`/businesses/${larose.id}/landing-pages/${ukId}`).type('form').send({ _csrf, name: lp.name, slug: lp.slug, status: lp.status, order_destination: 'checkout', currency: 'GBP', products, pixel_scope_form: '1', ...extra }).expect(302);
    return (await pool.query('SELECT pixel_allowlist FROM landing_pages WHERE id = $1', [ukId])).rows[0].pixel_allowlist;
  };
  assert.equal(await save({ pixel_scope: 'all' }), null);
  assert.equal((await pagePixels(pool, larose.id, ukId)).length, 9);
  assert.deepEqual((await save({ pixel_scope: 'only', pixel_ids: [String(main.id), String(foreign.id)] })).map(Number), [Number(main.id)]);
  assert.deepEqual(ids(await pagePixels(pool, larose.id, ukId)), [MAIN]);
  assert.deepEqual(await snapshot().then((s) => s.map((r) => ({ ...r, browser_seen_at: undefined }))), before0.map((r) => ({ ...r, browser_seen_at: undefined })));
  // Staff (no Tracking & Pixels permission) cannot change it, even by posting the fields.
  const staff = await signIn('staff@larose.test');
  const page = await staff.get(`/businesses/${larose.id}/landing-pages/${ukId}`);
  if (page.status === 200) {
    assert.doesNotMatch(page.text, /data-page-pixels/);
    const _csrf = page.text.match(/name="_csrf" value="([^"]+)"/)[1];
    await staff.post(`/businesses/${larose.id}/landing-pages/${ukId}`).type('form').send({ _csrf, name: 'Laros UK Campaign', slug: 'larose-uk', status: 'active', order_destination: 'checkout', currency: 'GBP', pixel_scope_form: '1', pixel_scope: 'all' });
  }
  assert.deepEqual(ids(await pagePixels(pool, larose.id, ukId)), [MAIN]);
});

test('migration 069 sets the same limit on the production page, once, and only for business #2 larose-nigeria', async () => {
  assert.equal(Number(larose.id), 2);
  const sql = readFileSync('migrations/069_page_pixel_allowlist.sql', 'utf8').replace(/^ALTER TABLE[^;]+;/m, '');
  await pool.query('UPDATE landing_pages SET pixel_allowlist = NULL WHERE id = $1', [ukId]);
  await pool.query(sql);
  assert.deepEqual(ids(await pagePixels(pool, larose.id, ukId)), [MAIN]);
  const { rows: [a] } = await pool.query("SELECT details FROM audit_log WHERE action = 'page.pixels_limited' ORDER BY id DESC LIMIT 1");
  assert.deepEqual(a.details.only, [`meta:${MAIN}`]);
  // No other page got a limit.
  const { rows } = await pool.query('SELECT slug FROM landing_pages WHERE pixel_allowlist IS NOT NULL');
  assert.deepEqual(rows.map((r) => r.slug), ['larose-uk']);
});
