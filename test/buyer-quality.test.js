// Buyer quality: how orders are tied to campaigns / ad sets / ads (strongest evidence only, nothing guessed),
// the report's numbers (delivered, cancelled/returned, revenue, repeat customers, cost per delivered customer),
// that it only READS orders, that one business never sees another's orders, and the page.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { setup, resetDatabase, signUp, openClientSignup } from './helpers.js';
import { attribute, metaIndex, buyerQuality, buyerQualityForAI, URL_TAGS } from '../src/services/buyerQuality.js';

const { pool, app: expressApp } = setup();
const app = expressApp.listen(0);
let A; let B; let ownerA; let ownerB;
const order = async (biz, { status = 'new', phone = '+2348000000001', total = 1000000, currency = 'NGN', utm = {}, url = null, fbc = null, source = 'web', test = false, daysAgo = 2 } = {}) => {
  const k = randomBytes(12).toString('hex');
  const { rows: [o] } = await pool.query(
    `INSERT INTO orders (business_id, reference, access_token, customer_name, phone, address, currency, total_minor, idempotency_key, request_fingerprint, source, status, fbc, source_url,
       utm_source, utm_medium, utm_campaign, utm_term, utm_content, is_test, created_at)
     VALUES ($1, $2, $3, 'Buyer Name', $4, '1 Test Street', $5, $6, $7, 'fp', $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, now() - make_interval(days => $18)) RETURNING id`,
    [biz, `SKY-${k.slice(0, 10)}`, `tok-${k}`, phone, currency, total, `idem-${k}`, source, status, fbc, url, utm.source ?? null, utm.medium ?? null, utm.campaign ?? null, utm.term ?? null, utm.content ?? null, test, daysAgo]);
  return o.id;
};
const tag = (ad, adset, camp) => ({ source: 'facebook', medium: 'paid_social', campaign: camp, term: adset, content: ad });
const META = { account: { currency: 'NGN' }, campaigns: [{ id: '12020000001201', name: 'Glow UK sales', metrics: { spend: 300 } }, { id: '12020000001202', name: 'Idle test', metrics: { spend: 50 } }],
  adsets: [{ id: '12020000002201', name: 'Women 25-45', campaign_id: '12020000001201', metrics: { spend: 300 } }], ads: [{ id: '12020000003301', name: 'Serum video', adset_id: '12020000002201', campaign_id: '12020000001201', metrics: { spend: 200 } }, { id: '12020000003302', name: 'Serum image', adset_id: '12020000002201', campaign_id: '12020000001201', metrics: { spend: 100 } }] };

before(async () => {
  await resetDatabase(pool);
  await signUp(app, { name: 'Founder', email: 'founder@skyfly.test' });
  await openClientSignup(pool);
  ownerA = await signUp(app, { name: 'Owner A', email: 'a@buyers.test', business: 'Buyers A' });
  ownerB = await signUp(app, { name: 'Owner B', email: 'b@buyers.test', business: 'Buyers B' });
  [A, B] = (await pool.query("SELECT id FROM businesses WHERE name IN ('Buyers A', 'Buyers B') ORDER BY name")).rows.map((r) => r.id);
});
after(async () => { app.close(); await pool.end(); });

test('the tags Skyfly puts on ads carry the campaign, ad set and ad IDs', () => {
  for (const k of ['utm_campaign={{campaign.id}}', 'utm_term={{adset.id}}', 'utm_content={{ad.id}}', 'utm_source=facebook']) assert.ok(URL_TAGS.includes(k), k);
});

test('attribution uses the strongest evidence and never guesses', () => {
  const idx = metaIndex(META);
  const at = (o) => attribute({ source: 'web', ...o }, idx);
  assert.deepEqual(at({ utm_content: '12020000003301' }), { level: 'ad', ad_id: '12020000003301', adset_id: '12020000002201', campaign_id: '12020000001201', platform: null }, 'ad ID fills its parents from Meta');
  assert.equal(at({ utm_term: '12020000002201' }).level, 'adset');
  assert.equal(at({ utm_campaign: '12020000001201' }).level, 'campaign');
  assert.deepEqual(at({ utm_campaign: 'glow uk SALES' }), { level: 'campaign', campaign_id: '12020000001201', ad_id: null, adset_id: null, platform: null }, 'exact campaign name (any case)');
  assert.equal(at({ utm_campaign: 'glow' }).level, 'unknown', 'a partial name is not a match');
  assert.equal(attribute({ utm_campaign: 'Dup' }, metaIndex({ campaigns: [{ id: '1', name: 'Dup' }, { id: '2', name: 'dup' }] })).level, 'unknown', 'an ambiguous name matches nothing');
  assert.equal(at({ source_url: 'https://getskyfly.com/p/x/?utm_content=12020000003302&sky_src=ig' }).ad_id, '12020000003302', 'older orders: tags read from the landing-page address');
  assert.equal(at({ source_url: 'https://getskyfly.com/p/x/?utm_content=12020000003302&sky_src=ig' }).platform, 'ig');
  assert.equal(at({ fbc: 'fb.1.1.abc' }).level, 'meta', 'Meta click ID without a tag: from Meta, ad unknown');
  assert.equal(at({ utm_source: 'Instagram' }).level, 'meta');
  assert.equal(at({ referrer: 'https://l.facebook.com/' }).level, 'meta');
  assert.equal(at({ source: 'manual' }).level, 'manual');
  assert.equal(at({ utm_source: 'google' }).level, 'unknown');
  assert.equal(attribute({ utm_content: '12020000003301' }).level, 'ad', 'works without Meta data (IDs only)');
});

test('report: delivered, cancelled/returned, revenue, repeat customers, cost per delivered customer; orders unchanged; other businesses excluded', async () => {
  const repeat = '+2348000000777';
  await order(A, { status: 'delivered', phone: repeat, daysAgo: 90 }); // an earlier delivered order (outside the dates) makes this phone a repeat customer
  await order(A, { status: 'delivered', phone: repeat, utm: tag('12020000003301', '12020000002201', '12020000001201') });
  await order(A, { status: 'delivered', phone: '+2348000000002', utm: tag('12020000003301', '12020000002201', '12020000001201'), total: 2000000 });
  await order(A, { status: 'cancelled', phone: '+2348000000003', utm: tag('12020000003301', '12020000002201', '12020000001201') });
  await order(A, { status: 'returned', phone: '+2348000000004', utm: tag('12020000003302', '12020000002201', '12020000001201') });
  await order(A, { status: 'confirmed', phone: '+2348000000005', fbc: 'fb.1.1.x' });
  await order(A, { status: 'delivered', phone: '+2348000000006', source: 'manual' });
  await order(A, { status: 'delivered', phone: '+447700900000', currency: 'GBP', total: 4500, utm: tag('12020000003302', '12020000002201', '12020000001201') });
  await order(A, { status: 'delivered', test: true, utm: tag('12020000003301', '12020000002201', '12020000001201') }); // test orders never count
  await order(B, { status: 'delivered', utm: tag('12020000003301', '12020000002201', '12020000001201') }); // another business, same tags
  const before = (await pool.query('SELECT * FROM orders ORDER BY id')).rows;
  const since = new Date(Date.now() - 30 * 864e5).toISOString().slice(0, 10); const until = new Date().toISOString().slice(0, 10);

  const r = await buyerQuality(pool, A, { since, until, meta: META });
  assert.deepEqual((await pool.query('SELECT * FROM orders ORDER BY id')).rows, before, 'orders are only read');
  assert.equal(r.totals.orders, 7); assert.equal(r.totals.delivered, 4); assert.equal(r.totals.cancelled, 1); assert.equal(r.totals.returned, 1); assert.equal(r.totals.open, 1);
  assert.deepEqual(r.totals.revenue, { NGN: 40000, GBP: 45 }, 'delivered revenue per currency, never added across currencies');
  assert.equal(r.totals.repeat_customers, 1);
  const lv = Object.fromEntries(r.attribution.map((a) => [a.level, a.orders]));
  assert.deepEqual(lv, { ad: 5, adset: 0, campaign: 0, meta: 1, manual: 1, unknown: 0 });
  const ad = r.ads.find((x) => x.id === '12020000003301');
  assert.equal(ad.name, 'Serum video'); assert.equal(ad.orders, 3); assert.equal(ad.delivered, 2); assert.equal(ad.cancelled, 1);
  assert.equal(ad.delivered_customers, 2); assert.equal(ad.repeat_customers, 1); assert.equal(ad.cost_per_delivered_customer, 100); assert.equal(ad.delivery_rate, 0.67);
  assert.equal(ad.delivered_roas, 150, 'NGN 30,000 delivered on NGN 200 spend');
  const img = r.ads.find((x) => x.id === '12020000003302');
  assert.equal(img.delivered_roas, null, 'no return on spend when revenue is in another currency than the ad account');
  assert.equal(r.campaigns.find((x) => x.id === '12020000001201').orders, 5);
  const idle = r.campaigns.find((x) => x.id === '12020000001202');
  assert.ok(idle && idle.spend === 50 && idle.orders === 0, 'a campaign that spent with no buyers is listed');
  assert.equal(r.from_meta.orders, 6); assert.equal(r.from_meta.spend, 350);
  assert.match(r.notes.join(' '), /2 of 7 order\(s\) cannot be tied/);

  const ai = JSON.stringify(buyerQualityForAI(r));
  assert.doesNotMatch(ai, /\+234|\+44|Buyer Name|SKY-/, 'no phone numbers, names or order references reach the AI');
  assert.match(ai, /Serum video/);

  const rb = await buyerQuality(pool, B, { since, until });
  assert.equal(rb.totals.orders, 1, "business B sees only its own order");
});

test('page: the owner sees the report; another business cannot open it', async () => {
  const res = await ownerA.get(`/businesses/${A}/media-buyer/buyers`);
  assert.equal(res.status, 200);
  assert.match(res.text, /data-buyer-quality/); assert.match(res.text, /data-no-account/);
  assert.match(res.text, /<div class="n" data-orders>7<\/div>/);
  assert.doesNotMatch(res.text, /\+2348000000777/, 'no phone numbers on the page');
  const other = await ownerB.get(`/businesses/${A}/media-buyer/buyers`);
  assert.ok([403, 404].includes(other.status), `HTTP ${other.status}`);
  const own = await ownerB.get(`/businesses/${B}/media-buyer/buyers`);
  assert.match(own.text, /<div class="n" data-orders>1<\/div>/);
});
