// Business-level tracking: tracking IDs belong to a business and reach its pages automatically (all pages,
// pages added later, any market/currency), switching one off removes it everywhere, a connected ad account's
// pixel is added in one click (to that business only), and the Laros UK page tracks boom's and Skin Glow's
// pixels (migration 071) with one GBP Purchase per pixel after a verified Stripe payment, retried on failure.
// Meta and Stripe are stand-ins: nothing reaches real ad reports, nothing is charged.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createHmac, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import request from 'supertest';
import { setup, resetDatabase, csrfToken } from './helpers.js';
import { installPackagedPage } from '../src/services/packagedPages.js';
import { hashPassword } from '../src/lib/passwords.js';
import { encrypt } from '../src/lib/secrets.js';
import { pagePixels, browserConfig, retryEvent, EVENTS } from '../src/services/pixels.js';

const meta = { calls: [], failFor: null };
const mock = createServer((req, res) => {
  let body = ''; req.on('data', (c) => { body += c; });
  req.on('end', () => {
    meta.calls.push({ url: req.url, body: JSON.parse(body || '{}') });
    if (meta.failFor && req.url.includes(`/${meta.failFor}/`)) { res.writeHead(503, { 'Content-Type': 'application/json' }); return res.end('{"error":{"message":"Service unavailable"}}'); }
    res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('{"events_received":1}');
  });
});
await new Promise((r) => mock.listen(0, r));
const encryptionKey = randomBytes(32);
const { pool, app, config } = setup({ encryptionKey, allowedOrigins: [], metaGraphBase: `http://127.0.0.1:${mock.address().port}/meta/v26.0` });

const MAIN = '1357015185691765';
const MASS = '1798662434594348'; // boom
const SKIN = '1395209215400304'; // Skin Glow
const OTHERS = ['1087347357386553', '1105657388903531', '1653102723149813', '1130654146607839', '4389240701387003', '2142131173404318', '1812353773411989'];
const EV = ['PageView', 'ViewContent', 'InitiateCheckout', 'Lead', 'Purchase'];
const SECRET = 'whsec_businessTrackingTest1234567890';
let larose; let other; let ngId; let skinPageId; let ukId; let owner; let ownerOther; let linkUrl;

const ids = (list) => list.map((s) => s.pixel_id);
const snapshot = async () => (await pool.query(
  `SELECT tp.business_id, tp.pixel_id, tp.name, tp.enabled, tp.all_pages, tp.events,
          coalesce((SELECT array_agg(landing_page_id ORDER BY landing_page_id) FROM tracking_pixel_pages WHERE tracking_pixel_id = tp.id), '{}') AS pages
     FROM tracking_pixels tp ORDER BY tp.id`)).rows;
async function signIn(email) {
  const agent = request.agent(app);
  const _csrf = await csrfToken(agent, '/login');
  await agent.post('/login').type('form').send({ _csrf, email, password: 'correct-horse-battery' }).expect(302);
  return agent;
}
const sign = (raw, t = Math.floor(Date.now() / 1000)) => `t=${t},v1=${createHmac('sha256', SECRET).update(`${t}.${raw}`).digest('hex')}`;
const paid = (ref, amount) => JSON.stringify({ id: `evt_${ref}`, type: 'checkout.session.completed', livemode: true,
  data: { object: { id: `cs_${ref}`, object: 'checkout.session', client_reference_id: ref, amount_total: amount, currency: 'gbp', payment_status: 'paid', payment_intent: `pi_${ref}` } } });
async function ukOrder(key, product = 'uk-package-2') {
  const r = await request(app).post('/api/public/orders').set('Origin', 'null').send({
    landingPage: 'larose-uk', idempotencyKey: key, customer: { name: 'Jane Smith', phone: '+447700900123', email: 'jane@example.co.uk', address: 'London' }, items: [{ product, quantity: 1 }],
  });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return r.body.reference;
}
const purchases = (ref) => meta.calls.filter((c) => c.body?.data?.[0]?.event_id === `purchase_${ref}`);

before(async () => {
  await resetDatabase(pool);
  const hash = await hashPassword('correct-horse-battery');
  const user = async (email) => (await pool.query('INSERT INTO users (email, password_hash, name, email_verified_at) VALUES ($1, $2, $1, now()) RETURNING id', [email, hash])).rows[0].id;
  const o1 = await user('owner@larose.test'); const o2 = await user('owner@other.test');
  const biz = async (owner_, slug, name) => (await pool.query("INSERT INTO businesses (owner_id, name, slug, currency, subscription_status) VALUES ($1, $2, $3, 'NGN', 'internal') RETURNING id", [owner_, name, slug])).rows[0];
  await biz(o1, 'placeholder-one', 'Placeholder');
  larose = await biz(o1, 'larose-nigeria', 'Larose Natural Skincare Nigeria'); // #2, as in production
  other = await biz(o2, 'other-shop', 'Other Shop');
  await pool.query("INSERT INTO business_members (business_id, user_id, role) VALUES ($1, $2, 'owner'), ($3, $4, 'owner')", [larose.id, o1, other.id, o2]);
  const page = async (b, slug, name) => (await pool.query("INSERT INTO landing_pages (business_id, name, slug, status) VALUES ($1, $2, $3, 'active') RETURNING id", [b, name, slug])).rows[0].id;
  ngId = await page(larose.id, 'larosenigeria', 'Larose Nigeria (GitHub Pages)');
  skinPageId = await page(larose.id, 'larose-skincare', 'Larose Skincare (Skyfly-hosted)');
  const px = async (b, id, name, allPages) => (await pool.query(
    "INSERT INTO tracking_pixels (business_id, platform, name, pixel_id, enabled, all_pages, events) VALUES ($1, 'meta', $2, $3, true, $4, $5) RETURNING id", [b, name, id, allPages, EV])).rows[0].id;
  // Production (pixel audit, 2026-11-30): main pixel and 8 others on all pages; Skin Glow on the Nigerian pages only.
  await px(larose.id, MAIN, 'Main Meta pixel', true);
  await px(larose.id, OTHERS[0], 'Pixel New', true);
  await px(larose.id, OTHERS[1], 'Skyfly', true);
  const skin = await px(larose.id, SKIN, 'skincare', false);
  for (const p of [ngId, skinPageId]) await pool.query('INSERT INTO tracking_pixel_pages (tracking_pixel_id, landing_page_id) VALUES ($1, $2)', [skin, p]);
  await px(larose.id, MASS, 'Mass', true);
  for (const [i, id] of OTHERS.slice(2).entries()) await px(larose.id, id, `Larose extra ${i + 1}`, true);
  await px(other.id, '5550001112223334', 'Other shop pixel', true);
  const r = await installPackagedPage(pool, { publicBaseUrl: 'http://skyfly.test' }, path.resolve('landing-pages/install/larose-uk'), { log: { log: () => {}, error: () => {} } });
  assert.equal(r.status, 'published', JSON.stringify(r));
  ukId = r.pageId;
  owner = await signIn('owner@larose.test');
  ownerOther = await signIn('owner@other.test');
});
after(() => { mock.close(); return pool.end(); });

test('migration 071: the UK page tracks 1357…, boom 1798… and Skin Glow 1395…; nothing else changes', async () => {
  assert.deepEqual(ids(await pagePixels(pool, larose.id, ukId)), [MAIN], 'before: limited to its main pixel (#101)');
  const before0 = await snapshot();
  const sql = readFileSync('migrations/071_larose_uk_boom_skin_glow_pixels.sql', 'utf8');
  await pool.query(sql);
  await pool.query(sql); // a second run changes nothing more
  const uk = await pagePixels(pool, larose.id, ukId);
  assert.deepEqual(ids(uk).sort(), [MAIN, MASS, SKIN].sort());
  // Purchase stays server-only on the UK page (paid by Stripe link), for every pixel.
  assert.ok(uk.every((s) => !s.events.includes('Purchase')));
  // Only change to tracking IDs: Skin Glow's pixel is also assigned to the UK page. Names, events, switches unchanged.
  const after0 = await snapshot();
  assert.deepEqual(after0.map((r) => ({ ...r, pages: r.pixel_id === SKIN ? r.pages.filter((p) => Number(p) !== Number(ukId)) : r.pages })), before0);
  assert.deepEqual(after0.find((r) => r.pixel_id === SKIN).pages.map(Number).sort(), [ngId, skinPageId, ukId].map(Number).sort());
  // Nigerian pages: exactly the same IDs as before (all 10).
  for (const p of [ngId, skinPageId]) assert.equal(ids(await pagePixels(pool, larose.id, p)).length, 10);
  // What the UK page's browser loads: each ID once (1357… is the page's own code, the SDK adds the two others).
  const res = await request(app).get('/api/public/pages/larose-uk/tracking').expect(200);
  assert.deepEqual(res.body.pixels.map((x) => x.id).sort(), [MAIN, MASS, SKIN].sort());
  assert.equal(new Set(res.body.pixels.map((x) => x.id)).size, 3);
  assert.ok(res.body.pixels.every((x) => !JSON.stringify(x).includes('token')));
});

test('a verified Stripe payment sends one GBP Purchase to each UK pixel; repeats send nothing more', async () => {
  for (const id of [MAIN, MASS, SKIN]) {
    await pool.query("UPDATE tracking_pixels SET server_purchase = true, access_token_enc = $3 WHERE business_id = $1 AND pixel_id = $2", [larose.id, id, encrypt(encryptionKey, `TOKEN-${id}-xxxxxxxxxxxxxxxx`)]);
  }
  let _csrf = await csrfToken(owner, `/businesses/${larose.id}/payments`);
  await owner.post(`/businesses/${larose.id}/payments/stripe-links/endpoint`).type('form').send({ _csrf }).expect(302);
  _csrf = await csrfToken(owner, `/businesses/${larose.id}/payments`);
  await owner.post(`/businesses/${larose.id}/payments/stripe-links/secret`).type('form').send({ _csrf, signing_secret: SECRET }).expect(302);
  const { rows: [ep] } = await pool.query('SELECT token FROM stripe_link_webhooks WHERE business_id = $1', [larose.id]);
  linkUrl = `/webhooks/stripe/payment-links/${ep.token}`;

  const ref = await ukOrder('biz-tracking-order-0001');
  assert.equal(purchases(ref).length, 0, 'no Purchase when the order is only saved');
  const raw = paid(ref, 12000);
  const r = await request(app).post(linkUrl).set('Content-Type', 'application/json').set('Stripe-Signature', sign(raw)).send(raw).expect(200);
  assert.equal(r.body.outcome, 'paid');
  const sent = purchases(ref);
  assert.deepEqual(sent.map((c) => c.url.split('/')[3]).sort(), [MAIN, MASS, SKIN].sort());
  for (const c of sent) {
    assert.equal(c.body.data[0].event_name, 'Purchase');
    assert.equal(c.body.data[0].custom_data.currency, 'GBP');
    assert.equal(Number(c.body.data[0].custom_data.value), 120);
    assert.ok(c.url.includes(`access_token=TOKEN-${c.url.split('/')[3]}`), 'each pixel gets its own token');
  }
  await request(app).post(linkUrl).set('Content-Type', 'application/json').set('Stripe-Signature', sign(raw)).send(raw).expect(200);
  assert.equal(purchases(ref).length, 3);
  // The other business's pixel never receives Laros's orders.
  assert.ok(!meta.calls.some((c) => c.url.includes('/5550001112223334/')));
});

test('a failed delivery is recorded, shown on the dashboard, and the retry uses the same event ID', async () => {
  meta.failFor = SKIN;
  const ref = await ukOrder('biz-tracking-order-0002', 'uk-package-1');
  const raw = paid(ref, 7500);
  await request(app).post(linkUrl).set('Content-Type', 'application/json').set('Stripe-Signature', sign(raw)).send(raw).expect(200);
  const { rows: [ev] } = await pool.query("SELECT e.id, e.status, e.last_error FROM conversion_events e JOIN orders o ON o.id = e.order_id WHERE o.reference = $1 AND e.pixel_id = $2", [ref, SKIN]);
  assert.equal(ev.status, 'failed');
  assert.ok(!String(ev.last_error).includes('TOKEN-'), 'errors never keep the token');
  const page = await owner.get(`/businesses/${larose.id}/pixels`).expect(200);
  assert.match(page.text, /data-failed-deliveries>1 failed server event/);
  meta.failFor = null;
  const retried = await retryEvent(pool, config, ev.id, larose.id);
  assert.equal(retried.ok, true);
  assert.ok(purchases(ref).every((c) => c.body.data[0].event_id === `purchase_${ref}`));
  assert.equal(await retryEvent(pool, config, ev.id, other.id), null, 'another business cannot retry it');
});

test('business-level inheritance: new pages (any market) get every all-pages ID; adding, disabling and re-enabling apply everywhere', async () => {
  const { rows: [usPage] } = await pool.query("INSERT INTO landing_pages (business_id, name, slug, status, currency) VALUES ($1, 'US Campaign', 'larose-us', 'active', 'USD') RETURNING id", [larose.id]);
  const allPages = [MAIN, OTHERS[0], OTHERS[1], MASS, ...OTHERS.slice(2)];
  assert.deepEqual(ids(await pagePixels(pool, larose.id, usPage.id)).sort(), [...allPages].sort(), 'a USD page inherits every all-pages ID');
  // Add a new pixel on all pages from the dashboard: every page except the deliberately limited UK page gets it at once.
  let _csrf = await csrfToken(owner, `/businesses/${larose.id}/pixels/new?platform=meta`);
  await owner.post(`/businesses/${larose.id}/pixels`).type('form').send({ _csrf, platform: 'meta', method: 'id', name: 'Canada pixel', pixel_id: '6660001112223334', enabled: 'on', all_pages: 'on', events: EVENTS }).expect(302);
  for (const p of [ngId, skinPageId, usPage.id]) assert.ok(ids(await pagePixels(pool, larose.id, p)).includes('6660001112223334'));
  assert.ok(!ids(await pagePixels(pool, larose.id, ukId)).includes('6660001112223334'), 'the UK page is limited to its chosen IDs');
  const { rows: [{ events }] } = await pool.query("SELECT events FROM tracking_pixels WHERE pixel_id = '6660001112223334'");
  assert.ok(events.includes('AddToCart'), 'new IDs can receive AddToCart');
  // Disable boom's pixel: gone from every page's browser config at once; re-enable: back everywhere.
  const { rows: [mass] } = await pool.query('SELECT id FROM tracking_pixels WHERE business_id = $1 AND pixel_id = $2', [larose.id, MASS]);
  _csrf = await csrfToken(owner, `/businesses/${larose.id}/pixels`);
  await owner.post(`/businesses/${larose.id}/pixels/${mass.id}/toggle`).type('form').send({ _csrf, enabled: 'false' }).expect(302);
  for (const p of [{ id: ngId, slug: 'larosenigeria' }, { id: ukId, slug: 'larose-uk' }, { id: usPage.id, slug: 'larose-us' }]) {
    assert.ok(!(await browserConfig(pool, { ...p, business_id: larose.id })).pixels.some((x) => x.id === MASS));
  }
  _csrf = await csrfToken(owner, `/businesses/${larose.id}/pixels`);
  await owner.post(`/businesses/${larose.id}/pixels/${mass.id}/toggle`).type('form').send({ _csrf, enabled: 'true' }).expect(302);
  assert.ok((await browserConfig(pool, { id: ukId, slug: 'larose-uk', business_id: larose.id })).pixels.some((x) => x.id === MASS));
  // Another business's pages never get Laros's IDs, and Laros's pages never get theirs.
  const { rows: [op] } = await pool.query("INSERT INTO landing_pages (business_id, name, slug, status) VALUES ($1, 'Other page', 'other-page', 'active') RETURNING id", [other.id]);
  assert.deepEqual(ids(await pagePixels(pool, other.id, op.id)), ['5550001112223334']);
  assert.deepEqual(ids(await pagePixels(pool, larose.id, op.id)), [], 'a page of another business is never tracked by Laros IDs');
});

test('connected ad accounts: each account\'s pixel is shown, verified, and added to all pages in one click (own business only)', async () => {
  const conn = async (b, act, name, pixel) => (await pool.query(
    "INSERT INTO ad_connections (business_id, ad_account_id, ad_account_name, token_enc, status, pixel_id, pixel_name) VALUES ($1, $2, $3, 'enc', 'verified', $4, $5) RETURNING id", [b, act, name, pixel, `${name} pixel`])).rows[0].id;
  await conn(larose.id, '1710786180007531', 'boom', MASS);
  await conn(larose.id, '1748876806431046', 'Skinglow', SKIN);
  const newConn = await conn(larose.id, '1999000111222', 'US account', '7770001112223334');
  const otherConn = await conn(other.id, '1888000111222', 'Other account', '8880001112223334');
  let page = await owner.get(`/businesses/${larose.id}/pixels`).expect(200);
  assert.match(page.text, /data-ad-account="1710786180007531"/);
  assert.match(page.text, /Verified: boom/);
  assert.match(page.text, /Verified: Skinglow/);
  assert.ok(!page.text.includes('Other account'), 'another business\'s ad accounts are never shown');
  // Add the US account's pixel: business-level, all pages, enabled.
  let _csrf = await csrfToken(owner, `/businesses/${larose.id}/pixels`);
  await owner.post(`/businesses/${larose.id}/pixels/from-ad-account/${newConn}`).type('form').send({ _csrf }).expect(302);
  const { rows: [t] } = await pool.query("SELECT enabled, all_pages, events FROM tracking_pixels WHERE business_id = $1 AND pixel_id = '7770001112223334'", [larose.id]);
  assert.deepEqual([t.enabled, t.all_pages], [true, true]);
  assert.ok(ids(await pagePixels(pool, larose.id, ngId)).includes('7770001112223334'));
  _csrf = await csrfToken(owner, `/businesses/${larose.id}/pixels`);
  const again = await owner.post(`/businesses/${larose.id}/pixels/from-ad-account/${newConn}`).type('form').send({ _csrf }).expect(302);
  assert.match(again.headers.location, /done=already/);
  // Laros's owner cannot use the other business's connection; the other owner cannot use Laros's.
  _csrf = await csrfToken(owner, `/businesses/${larose.id}/pixels`);
  await owner.post(`/businesses/${larose.id}/pixels/from-ad-account/${otherConn}`).type('form').send({ _csrf }).expect(404);
  _csrf = await csrfToken(ownerOther, `/businesses/${other.id}/pixels`);
  await ownerOther.post(`/businesses/${other.id}/pixels/from-ad-account/${newConn}`).type('form').send({ _csrf }).expect(404);
  const { rows } = await pool.query("SELECT business_id FROM tracking_pixels WHERE pixel_id IN ('7770001112223334', '8880001112223334')");
  assert.deepEqual(rows.map((r) => Number(r.business_id)), [Number(larose.id)]);
  page = await owner.get(`/businesses/${larose.id}/pixels`).expect(200);
  assert.match(page.text, /new pages inherit it/);
});

test('AddToCart is an allowed event; existing tracking IDs keep their events unchanged', async () => {
  assert.ok(EVENTS.includes('AddToCart'));
  await pool.query("INSERT INTO tracking_pixels (business_id, platform, name, pixel_id, enabled, all_pages, events) VALUES ($1, 'meta', 'ATC', '9990001112223334', true, true, ARRAY['AddToCart'])", [other.id]);
  await assert.rejects(pool.query("INSERT INTO tracking_pixels (business_id, platform, name, pixel_id, enabled, all_pages, events) VALUES ($1, 'meta', 'Bad', '9990001112223335', true, true, ARRAY['Nonsense'])", [other.id]));
  const { rows } = await pool.query("SELECT events FROM tracking_pixels WHERE business_id = $1 AND pixel_id = $2", [larose.id, MAIN]);
  assert.deepEqual(rows[0].events, EV);
});
