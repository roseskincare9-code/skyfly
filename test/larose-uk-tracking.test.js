// Larose UK conversion tracking: migration 100 adds the UK ad account's dataset 1842769293503654 to the Laros UK
// page ONLY (Nigerian pages and every other tracking ID unchanged); the page update makes the page's own Meta calls
// go to its own pixel only (no double events in the UK dataset); Purchase reaches the UK dataset only for a real
// order marked Paid, once, in GBP, with the browser's event ID; the "UK Advertising → Conversion Tracking" report
// keeps Skyfly's and Meta's figures apart. Meta is a stand-in: nothing reaches real ad reports.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import request from 'supertest';
import { setup, resetDatabase, csrfToken } from './helpers.js';
import { installPackagedPage, applyPackagedUpdates } from '../src/services/packagedPages.js';
import { hashPassword } from '../src/lib/passwords.js';
import { encrypt } from '../src/lib/secrets.js';
import { CREDENTIALS, sealCredential } from '../src/lib/credentials.js';
import { pagePixels, recordPurchase } from '../src/services/pixels.js';
import { readFile } from '../src/hosting/storage.js';

const UK = '1842769293503654';
const MAIN = '1357015185691765';
const MASS = '1798662434594348';
const SKIN = '1395209215400304';
const EV = ['PageView', 'ViewContent', 'InitiateCheckout', 'Lead', 'Purchase'];

const meta = { calls: [], statsFor: new Set([UK]) };
const mock = createServer((req, res) => {
  let body = ''; req.on('data', (c) => { body += c; });
  req.on('end', () => {
    const url = new URL(req.url, 'http://x');
    meta.calls.push({ method: req.method, path: url.pathname, body: JSON.parse(body || '{}') });
    const send = (code, j) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(j)); };
    const m = url.pathname.match(/\/v26\.0\/(\d+)(\/stats)?$/);
    if (req.method === 'GET' && m) {
      if (!meta.statsFor.has(m[1])) return send(400, { error: { message: 'Unsupported get request.', code: 100 } });
      return m[2]
        ? send(200, { data: [{ start_time: '2026-12-28T10:00:00+0000', data: [{ value: 'PageView', count: 40 }, { value: 'ViewContent', count: 30 }, { value: 'InitiateCheckout', count: 6 }, { value: 'Purchase', count: 1 }] }] })
        : send(200, { id: m[1], name: 'Uk', last_fired_time: '2026-12-28T12:00:00+0000' });
    }
    send(200, { events_received: 1 });
  });
});
await new Promise((r) => mock.listen(0, r));
const encryptionKey = randomBytes(32);
const { pool, app, config } = setup({ encryptionKey, allowedOrigins: [], metaGraphBase: `http://127.0.0.1:${mock.address().port}/meta/v26.0` });
let larose; let ngId; let skinPageId; let ukId; let owner;
const ids = (list) => list.map((s) => s.pixel_id);
const snapshot = async () => (await pool.query(
  `SELECT tp.business_id, tp.pixel_id, tp.name, tp.enabled, tp.all_pages, tp.events, tp.server_purchase,
          coalesce((SELECT array_agg(landing_page_id ORDER BY landing_page_id) FROM tracking_pixel_pages WHERE tracking_pixel_id = tp.id), '{}') AS pages
     FROM tracking_pixels tp ORDER BY tp.id`)).rows;
const migration = readFileSync('migrations/100_larose_uk_dataset.sql', 'utf8');

before(async () => {
  await resetDatabase(pool);
  const hash = await hashPassword('correct-horse-battery');
  const { rows: [{ id: o1 }] } = await pool.query("INSERT INTO users (email, password_hash, name, email_verified_at) VALUES ('owner@larose.test', $1, 'Owner', now()) RETURNING id", [hash]);
  const biz = async (slug, name) => (await pool.query("INSERT INTO businesses (owner_id, name, slug, currency, subscription_status) VALUES ($1, $2, $3, 'NGN', 'internal') RETURNING id", [o1, name, slug])).rows[0];
  await biz('placeholder-one', 'Placeholder');
  larose = await biz('larose-nigeria', 'Larose Natural Skincare Nigeria'); // #2, as in production
  await pool.query("INSERT INTO business_members (business_id, user_id, role) VALUES ($1, $2, 'owner')", [larose.id, o1]);
  const page = async (slug, name) => (await pool.query("INSERT INTO landing_pages (business_id, name, slug, status) VALUES ($1, $2, $3, 'active') RETURNING id", [larose.id, name, slug])).rows[0].id;
  ngId = await page('larosenigeria', 'Larose Nigeria (GitHub Pages)');
  skinPageId = await page('larose-skincare', 'Larose Skincare (Skyfly-hosted)');
  const px = async (id, name, allPages) => (await pool.query(
    "INSERT INTO tracking_pixels (business_id, platform, name, pixel_id, enabled, all_pages, events) VALUES ($1, 'meta', $2, $3, true, $4, $5) RETURNING id", [larose.id, name, id, allPages, EV])).rows[0].id;
  await px(MAIN, 'Main Meta pixel', true);
  const skin = await px(SKIN, 'skincare', false);
  for (const p of [ngId, skinPageId]) await pool.query('INSERT INTO tracking_pixel_pages (tracking_pixel_id, landing_page_id) VALUES ($1, $2)', [skin, p]);
  await px(MASS, 'Mass', true);
  const r = await installPackagedPage(pool, { publicBaseUrl: 'http://skyfly.test' }, path.resolve('landing-pages/install/larose-uk'), { log: { log: () => {}, error: () => {} } });
  assert.equal(r.status, 'published', JSON.stringify(r));
  ukId = r.pageId;
  await pool.query(readFileSync('migrations/071_larose_uk_boom_skin_glow_pixels.sql', 'utf8')); // production state before 100
  const agent = request.agent(app);
  const _csrf = await csrfToken(agent, '/login');
  await agent.post('/login').type('form').send({ _csrf, email: 'owner@larose.test', password: 'correct-horse-battery' }).expect(302);
  owner = agent;
});
after(() => { mock.close(); return pool.end(); });

test('migration 100: the UK dataset is added to the UK page only; nothing else changes; a second run changes nothing', async () => {
  const before0 = await snapshot();
  const ng0 = await Promise.all([ngId, skinPageId].map(async (p) => ids(await pagePixels(pool, larose.id, p))));
  await pool.query(migration);
  await pool.query(migration);
  const after0 = await snapshot();
  assert.deepEqual(after0.slice(0, before0.length), before0, 'every existing tracking ID is exactly as before');
  assert.equal(after0.length, before0.length + 1);
  const uk = after0.at(-1);
  assert.equal(uk.pixel_id, UK);
  assert.equal(uk.all_pages, false);
  assert.deepEqual(uk.pages.map(Number), [Number(ukId)]);
  assert.deepEqual(uk.events, ['PageView', 'ViewContent', 'AddToCart', 'InitiateCheckout', 'Purchase']);
  assert.ok(ids(await pagePixels(pool, larose.id, ukId)).includes(UK));
  // Nigerian pages: exactly the same IDs as before; never the UK dataset.
  const ng1 = await Promise.all([ngId, skinPageId].map(async (p) => ids(await pagePixels(pool, larose.id, p))));
  assert.deepEqual(ng1, ng0);
  assert.ok(ng1.every((l) => !l.includes(UK)));
  const { rows } = await pool.query("SELECT count(*)::int AS n FROM audit_log WHERE action = 'page.pixels_added' AND details->'added' ? $1", [`meta:${UK}`]);
  assert.equal(rows[0].n, 1);
  // The browser of the UK page loads the UK dataset once, with no token, and no Purchase (paid elsewhere).
  const res = await request(app).get('/api/public/pages/larose-uk/tracking').expect(200);
  const p = res.body.pixels.find((x) => x.id === UK);
  assert.ok(p);
  assert.equal(res.body.pixels.filter((x) => x.id === UK).length, 1);
  assert.ok(!p.events.includes('Purchase'));
  assert.ok(['PageView', 'ViewContent', 'AddToCart', 'InitiateCheckout'].every((e) => p.events.includes(e)));
  assert.ok(!JSON.stringify(res.body).includes('token'));
  // The Nigerian page's browser never loads it.
  const ngRes = await request(app).get('/api/public/pages/larosenigeria/tracking').expect(200);
  assert.ok(ngRes.body.pixels.every((x) => x.id !== UK));
});

test('page update: the page\'s own Lead and InitiateCheckout go to its own pixel only (no double events elsewhere)', async () => {
  const out = await applyPackagedUpdates(pool, { publicBaseUrl: 'http://skyfly.test' }, path.resolve('landing-pages/install/larose-uk'), { log: { log: () => {}, error: () => {} } });
  assert.equal(out.find((u) => u.id === '2026-12-29-uk-dataset-single-events')?.status, 'applied', JSON.stringify(out));
  const { rows: [lp] } = await pool.query('SELECT published_version_id FROM landing_pages WHERE id = $1', [ukId]);
  const { rows: [v] } = await pool.query('SELECT entry_path FROM page_versions WHERE id = $1', [lp.published_version_id]);
  const html = (await readFile(pool, lp.published_version_id, v.entry_path)).data.toString('utf8');
  assert.equal((html.match(/fbq\('track','(Lead|InitiateCheckout)'/g) ?? []).length, 0);
  assert.equal((html.match(new RegExp(`fbq\\('trackSingle','${MAIN}','(Lead|InitiateCheckout)'`, 'g')) ?? []).length, 3);
  assert.match(html, new RegExp(`fbq\\('init','${MAIN}'\\)`), 'the page keeps its own pixel');
  // Skyfly sends the other IDs their events once: AddToCart on a package choice, InitiateCheckout (not to the page's
  // own pixel, which has its own call), Lead after the order is saved (with its reference).
  assert.match(html, /Skyfly\.trackAddToCart\(pk\.code,pk\.price,'GBP'\)/);
  assert.match(html, /s\.addEventListener\('change',skyCart\)/);
  assert.match(html, /Skyfly\.trackInitiateCheckout\(\{value:pk\?pk\.price:undefined,currency:'GBP',exceptOwn:true\}\)/);
  assert.match(html, /ref=r\.data\.reference;\n    try\{if\(window\.Skyfly&&Skyfly\.trackLead\)Skyfly\.trackLead\(pk\?pk\.price:undefined,'GBP',ref\)/);
  assert.doesNotMatch(html, /Skyfly\.trackPurchase|fbq\([^)]*Purchase/, 'never a Purchase in the browser on this page');
  assert.match(html, /selar\.com\/47k7156927/, 'payment links unchanged');
  const again = await applyPackagedUpdates(pool, { publicBaseUrl: 'http://skyfly.test' }, path.resolve('landing-pages/install/larose-uk'), { log: { log: () => {}, error: () => {} } });
  assert.equal(again.find((u) => u.id === '2026-12-29-uk-dataset-single-events')?.status, 'already_applied');
});

async function ukOrder(name = 'Jane Smith') {
  const r = await request(app).post('/api/public/orders').set('Origin', 'null').send({
    landingPage: 'larose-uk', idempotencyKey: randomUUID(), customer: { name, phone: '+447700900123', email: 'jane@example.co.uk', address: 'London' }, items: [{ product: 'uk-package-2', quantity: 1 }],
  });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return (await pool.query('SELECT * FROM orders WHERE reference = $1', [r.body.reference])).rows[0];
}
const purchasesTo = (pixel, ref) => meta.calls.filter((c) => c.method === 'POST' && c.path.includes(`/${pixel}/events`) && c.body?.data?.[0]?.event_id === `purchase_${ref}`);

test('Purchase reaches the UK dataset only for a real order marked Paid: once, GBP, the order\'s value, the browser\'s event ID', async () => {
  await pool.query('UPDATE tracking_pixels SET server_purchase = true, access_token_enc = $2 WHERE business_id = $1 AND pixel_id = $3', [larose.id, encrypt(encryptionKey, 'TOKEN-UK-xxxxxxxxxxxxxxxxxxxx'), UK]);
  const order = await ukOrder();
  assert.equal(order.currency, 'GBP');
  // Saved, not paid: nothing (a visit, a click, an opened checkout or an unpaid order is never a Purchase).
  await recordPurchase(pool, config, order.id, { trigger: 'saved' });
  await recordPurchase(pool, config, order.id);
  assert.equal(purchasesTo(UK, order.reference).length, 0);
  await pool.query("UPDATE orders SET payment_status = 'paid' WHERE id = $1", [order.id]);
  await recordPurchase(pool, config, order.id);
  await recordPurchase(pool, config, order.id); // a second "Paid" sends nothing more
  const sent = purchasesTo(UK, order.reference);
  assert.equal(sent.length, 1);
  const e = sent[0].body.data[0];
  assert.equal(e.event_name, 'Purchase');
  assert.equal(e.custom_data.currency, 'GBP');
  assert.equal(Number(e.custom_data.value), Number(order.total_minor) / 100);
  assert.ok(Math.abs(e.event_time - Math.floor(Date.now() / 1000)) < 600);
  // Customer data hashed, never in clear; the token never in the body.
  const raw = JSON.stringify(sent[0].body);
  assert.ok(!raw.includes('jane@example.co.uk') && !raw.includes('+447700900123') && !raw.includes('TOKEN-UK'));
  assert.match(e.user_data.em?.[0] ?? e.user_data.em, /^[a-f0-9]{64}$/);
  // A test order is never a real Purchase.
  const t = await ukOrder('TEST ORDER Jane');
  await pool.query("UPDATE orders SET payment_status = 'paid' WHERE id = $1", [t.id]);
  await recordPurchase(pool, config, t.id);
  assert.equal(purchasesTo(UK, t.reference).filter((c) => !c.body.test_event_code).length, 0);
});

test('UK Advertising → Conversion Tracking: sections, Skyfly vs Meta figures, health, Nigeria separation', async () => {
  const list = await owner.get(`/businesses/${larose.id}/conversion-tracking`).expect(200);
  assert.match(list.text, /data-market="UK Advertising"/);
  assert.match(list.text, /data-page-report="larose-uk"/);
  // Without a connected ad account: Meta figures are "not available" with the reason, Skyfly figures shown.
  let r = await owner.get(`/businesses/${larose.id}/conversion-tracking/${ukId}`).expect(200);
  assert.match(r.text, /UK Advertising → Conversion Tracking/);
  assert.match(r.text, /data-meta-unavailable/);
  assert.match(r.text, /data-metric="Purchase"><td>[^<]+<\/td><td>1</);
  assert.match(r.text, /data-metric="revenue"><td>[^<]+<\/td><td>£/);
  assert.match(r.text, /data-metric="duplicates"><td>[^<]+<\/td><td>0</);
  assert.match(r.text, new RegExp(`data-dataset="${UK}"`));
  // Skin Glow's dataset is shared with the Nigerian pages: flagged as mixing markets; the UK dataset is not.
  const card = (id) => r.text.split(`data-dataset="${id}"`)[1].split('data-dataset=')[0];
  assert.match(card(SKIN), /data-mixed/);
  assert.doesNotMatch(card(UK), /data-mixed/);
  assert.match(card(UK), /data-capi-health>Token saved|data-capi-health>Connected/);
  // With the UK ad account connected: Meta's own counts, labelled as Meta's.
  const credId = randomUUID();
  await pool.query(
    "INSERT INTO ad_connections (business_id, ad_account_id, ad_account_name, currency, account_status, token_enc, status, cred_id) VALUES ($1, '1000000000000001', 'Uk', 'NGN', 1, $2, 'verified', $3)",
    [larose.id, sealCredential(config, CREDENTIALS.meta_ad_token, { business_id: larose.id, cred_id: credId }, 'META-READ-TOKEN-xxxxxxxx'), credId]);
  r = await owner.get(`/businesses/${larose.id}/conversion-tracking/${ukId}`).expect(200);
  assert.match(r.text, /data-metric="PageView"><td>PageView<\/td><td>40</);
  assert.match(r.text, /data-metric="InitiateCheckout"><td>InitiateCheckout<\/td><td>6</);
  assert.match(r.text, /data-metric="conversion"><td>[^<]+<\/td><td>2.5%/);
  assert.ok(!r.text.includes('META-READ-TOKEN') && !r.text.includes('TOKEN-UK'));
  // Another business's page is never reachable.
  await owner.get('/businesses/1/conversion-tracking').expect((x) => assert.ok([302, 403, 404].includes(x.status)));
});
