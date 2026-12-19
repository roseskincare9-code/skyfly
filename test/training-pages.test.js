// The three Skill Forge training pages in ScaleForge Business Hub, installed at start-up the way production does it
// (every package in landing-pages/install): each opens at its own public address (/p/<slug>/, HTTP 200), shows its
// own course and price, its Enrol buttons open Skyfly's checkout for its own training, and the payment goes to
// its own Paystack link (Meta Ads: https://paystack.shop/pay/nuohd66fo4; the two ₦7,500 trainings: never that link,
// a Skyfly-opened Paystack payment until their own links are set). No Larose data on any of them.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import request from 'supertest';
import { setup, resetDatabase, signUp, openClientSignup } from './helpers.js';
import { installPackagedPages } from '../src/services/packagedPages.js';
import { ensureScaleForgeHub } from '../src/services/setup.js';
import { clearOriginCache } from '../src/lib/origins.js';

const SECRET = 'sk_live_scaleforge_pages_test_only';
const calls = [];
const mock = createServer(async (req, res) => {
  let raw = ''; for await (const c of req) raw += c;
  calls.push({ path: new URL(req.url, 'http://x').pathname, body: raw ? JSON.parse(raw) : null });
  const b = raw ? JSON.parse(raw) : {};
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ status: true, data: { authorization_url: `https://checkout.paystack.com/${b.reference}`, reference: b.reference } }));
});
await new Promise((r) => mock.listen(0, r));
const { pool, app: expressApp } = setup({ allowedOrigins: [], payments: { paystackOrders: { secretKey: SECRET, mode: 'live', apiBase: `http://127.0.0.1:${mock.address().port}` } } });
const app = expressApp.listen(0);
const quiet = { log: () => {}, error: () => {} };
const one = async (q, p = []) => (await pool.query(q, p)).rows[0];
let hub; let laroseOwner; let larose;

const PAGES = [
  { slug: 'ai-content-creation-monetisation', code: 'ai-content-creation-monetisation', name: 'AI Content Creation & Monetisation Academy', price: 7500, headline: 'Create content faster with AI, and learn how to earn from it.', link: null },
  { slug: 'whatsapp-business-sales-mastery', code: 'whatsapp-business-sales-mastery', name: 'WhatsApp Business & Sales Mastery', price: 7500, headline: 'Turn WhatsApp chats into orders, not just conversations.', link: null },
  { slug: 'meta-ads-mastery', code: 'meta-ads-mastery', name: 'Facebook & Instagram Ads Mastery', price: 15000, headline: 'Stop boosting posts and hoping for customers.', link: 'https://paystack.shop/pay/nuohd66fo4' },
];

before(async () => {
  await resetDatabase(pool);
  await openClientSignup(pool);
  await signUp(app, { name: 'Platform owner', email: 'laroseskincare3@gmail.com' });
  laroseOwner = await signUp(app, { name: 'Larose owner', email: 'owner@larose.test', business: 'Larose Natural Skincare Nigeria' });
  larose = await one("SELECT id FROM businesses WHERE name = 'Larose Natural Skincare Nigeria'");
  await pool.query("INSERT INTO products (business_id, code, name, price_minor) VALUES ($1, 'glow', 'Larose Glow set', 750000)", [larose.id]);
  hub = await one('SELECT id FROM businesses WHERE id = $1', [(await ensureScaleForgeHub(pool, quiet)).businessId]);
  // Exactly what start-up runs: every package, in order (Larose's packages are skipped: their business is absent here).
  const out = await installPackagedPages(pool, { publicBaseUrl: 'http://skyfly.test', pagesBaseUrl: '' }, { log: quiet });
  assert.equal(out.filter((r) => r.status === 'published').length, 3, JSON.stringify(out));
  clearOriginCache();
});
after(async () => { app.close(); mock.close(); await pool.end(); });

test('the three trainings are products of the Hub with the right prices and payment links, each on its own published page', async () => {
  const { rows } = await pool.query(
    `SELECT p.code, p.name, p.price_minor, p.payment_link, lp.slug, lp.status, lp.digital, lp.published_version_id IS NOT NULL AS published
       FROM products p JOIN landing_page_products lpp ON lpp.product_id = p.id JOIN landing_pages lp ON lp.id = lpp.landing_page_id
      WHERE p.business_id = $1 AND lp.business_id = $1 ORDER BY p.sort_order`, [hub.id]);
  assert.deepEqual(rows.map((r) => [r.slug, r.code, r.name, Number(r.price_minor) / 100, r.payment_link, r.status, r.digital, r.published]),
    PAGES.map((p) => [p.slug, p.code, p.name, p.price, p.link, 'active', true, true]));
  // Exactly one product per page, and the Meta Ads link on the Meta Ads training only.
  assert.equal((await one("SELECT count(*)::int AS n FROM products WHERE payment_link = 'https://paystack.shop/pay/nuohd66fo4'")).n, 1);
  assert.equal((await one('SELECT count(*)::int AS n FROM products WHERE business_id = $1', [hub.id])).n, 3);
  assert.equal((await one('SELECT count(*)::int AS n FROM landing_pages WHERE business_id = $1', [larose.id])).n, 0, 'nothing installed into Larose');
});

for (const p of PAGES) {
  test(`${p.slug}: opens at /p/${p.slug}/ (200) with its own course, price and Enrol buttons for its own training`, async () => {
    const res = await request(app).get(`/p/${p.slug}/`).expect(200);
    assert.match(res.headers['content-type'], /text\/html/);
    assert.ok(res.text.includes(p.headline), 'headline');
    assert.ok(res.text.includes(`₦${p.price.toLocaleString('en-NG')}`), 'price');
    assert.ok(res.text.includes('name="viewport" content="width=device-width, initial-scale=1"'), 'mobile viewport');
    assert.equal((res.text.match(new RegExp(`data-skyfly-buy data-product="${p.code}"`, 'g')) || []).length, 2, 'nav and hero Enrol buttons');
    assert.equal((res.text.match(new RegExp(`data-skyfly-checkout data-product="${p.code}"`, 'g')) || []).length, 1, 'checkout');
    for (const other of PAGES.filter((x) => x.code !== p.code)) assert.ok(!res.text.includes(`data-product="${other.code}"`), `no ${other.code} button`);
    assert.doesNotMatch(res.text, /Larose|larose|Glow set/);
    // Without the trailing slash: one permanent redirect to the page (no loop, no error).
    const bare = await request(app).get(`/p/${p.slug}`);
    assert.deepEqual([bare.status, bare.headers.location], [301, `/p/${p.slug}/`]);
    // The checkout's catalog: this training only, its price, Paystack in NGN, no delivery.
    const cat = (await request(app).get(`/api/public/pages/${p.slug}/catalog`).expect(200)).body;
    assert.deepEqual(cat.products.map((x) => [x.code, x.price]), [[p.code, p.price]]);
    assert.deepEqual(cat.paystack, { currency: 'NGN', links: p.link ? [p.code] : [] });
    assert.equal(cat.digital, true);
  });

  test(`${p.slug}: enrolling saves a Hub order for this training and sends the customer to the right payment`, async () => {
    const r = await request(app).post('/api/public/orders').set('Origin', 'null').send({
      landingPage: p.slug, idempotencyKey: `pages-${p.slug}-0000000001`.slice(0, 60),
      customer: { name: 'Chioma Okafor', phone: '08031234567', email: `chioma+${p.code}@example.com` },
      items: [{ product: p.code, quantity: 1 }], paymentMethod: 'paystack' });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    const o = await one('SELECT o.business_id, o.total_minor, o.payment_status, i.product_code FROM orders o JOIN order_items i ON i.order_id = o.id WHERE o.reference = $1', [r.body.reference]);
    assert.deepEqual([Number(o.business_id), Number(o.total_minor) / 100, o.payment_status, o.product_code], [hub.id, p.price, 'pending', p.code]);
    if (p.link) {
      assert.equal(r.body.payment.redirectUrl, p.link);
    } else {
      // No link of its own yet: a Paystack payment Skyfly opens for exactly this order and amount (never the Meta Ads link).
      assert.notEqual(r.body.payment.redirectUrl, 'https://paystack.shop/pay/nuohd66fo4');
      const init = calls.findLast((c) => c.path === '/transaction/initialize');
      assert.deepEqual([init.body.amount, init.body.currency, init.body.reference], [p.price * 100, 'NGN', `${r.body.reference}-1`]);
    }
  });
}

test('the shipped pages: the two new pages carry no WhatsApp redirect, no other course\'s link, and a results disclaimer', () => {
  for (const slug of ['ai-content-creation-monetisation', 'whatsapp-business-sales-mastery']) {
    const html = readFileSync(`landing-pages/install/${slug}/index.html`, 'utf8');
    assert.doesNotMatch(html, /wa\.me|api\.whatsapp\.com|paystack\.shop/);
    assert.match(html, /<b>Important:<\/b> (Earnings|Sales results) are not guaranteed\./);
  }
});

test('Larose cannot see the Hub\'s training pages or orders in its workspace', async () => {
  const pages = await laroseOwner.get(`/businesses/${larose.id}/landing-pages`).expect(200);
  for (const p of PAGES) assert.ok(!pages.text.includes(p.slug), p.slug);
  for (const url of [`/businesses/${hub.id}/landing-pages`, `/businesses/${hub.id}/orders`, `/businesses/${hub.id}/training`]) {
    const r = await laroseOwner.get(url);
    assert.ok([403, 404].includes(r.status), `${url} → ${r.status}`);
  }
});
