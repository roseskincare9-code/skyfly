// ScaleForge AI Advertiser course page (landing-pages/install/scaleforge-ai-advertiser): installs only into the
// business its manifest names, publishes with the one ₦14,999 product, saves an order through its own form,
// and sends the buyer to Selar only after Skyfly has saved it.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, cpSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import request from 'supertest';
import { setup, resetDatabase } from './helpers.js';
import { installPackagedPage } from '../src/services/packagedPages.js';

const SRC = path.resolve('landing-pages/install/scaleforge-ai-advertiser');
const { pool, app } = setup({ allowedOrigins: [] });
const quiet = { log: () => {}, error: () => {} };
let biz;

before(async () => {
  await resetDatabase(pool);
  const { rows: [u] } = await pool.query("INSERT INTO users (email, password_hash, name) VALUES ('owner@scaleforge.test', 'x', 'Owner') RETURNING id");
  ({ rows: [biz] } = await pool.query("INSERT INTO businesses (owner_id, name, slug, currency) VALUES ($1, 'ScaleForge AI', 'scaleforge-ai', 'NGN') RETURNING id, slug", [u.id]));
  await pool.query("INSERT INTO business_members (business_id, user_id, role) VALUES ($1, $2, 'owner')", [biz.id, u.id]);
});
after(() => pool.end());

function packageFor(business) {
  const d = mkdtempSync(path.join(tmpdir(), 'sfai-'));
  cpSync(SRC, d, { recursive: true });
  const m = JSON.parse(readFileSync(path.join(d, 'manifest.json'), 'utf8'));
  m.business = { ...m.business, id: business.id, slug: business.slug };
  writeFileSync(path.join(d, 'manifest.json'), JSON.stringify(m));
  return d;
}

test('the shipped manifest installs nothing until the real business is filled in', async () => {
  const r = await installPackagedPage(pool, {}, SRC, { log: quiet });
  assert.equal(r.status, 'skipped_business');
  const { rows } = await pool.query("SELECT 1 FROM landing_pages WHERE slug = 'scaleforge-ai-advertiser'");
  assert.equal(rows.length, 0);
});

test('installs and publishes into the named business with the one ₦14,999 product', async () => {
  const r = await installPackagedPage(pool, { publicBaseUrl: 'http://localhost' }, packageFor(biz), { log: quiet });
  assert.equal(r.status, 'published', r.why);
  const { rows } = await pool.query('SELECT code, price_minor FROM products WHERE business_id = $1', [biz.id]);
  assert.deepEqual(rows.map((p) => [p.code, Number(p.price_minor)]), [['scaleforge-ai-advertiser', 1499900]]);
});

test('the page saves the order in Skyfly first and only then goes to Selar', () => {
  const html = readFileSync(path.join(SRC, 'index.html'), 'utf8');
  assert.match(html, /fetch\('\/api\/public\/orders'/);
  assert.match(html, /if\(res&&res\.ok&&data&&data\.ok&&data\.reference\)\{[\s\S]*?location\.href=SELAR/);
  assert.equal((html.match(/selar\.com\/727yr7374v/g) || []).length, 1);
  assert.ok(!/fbq\('track','Purchase'/.test(html), 'Purchase is sent by Selar after payment, never by this page');
});

test('an order from the page is saved in that business at ₦14,999', async () => {
  const res = await request(app).post('/api/public/orders').set('Origin', 'null').send({
    landingPage: 'scaleforge-ai-advertiser', idempotencyKey: 'sfai-test-order-000001',
    customer: { name: 'Test Buyer', phone: '08012345678', email: 'buyer@example.com', address: 'Ikeja, Lagos' },
    items: [{ product: 'scaleforge-ai-advertiser', quantity: 1, unitPrice: 14999 }],
  });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  assert.equal(res.body.total, 14999);
  const { rows: [o] } = await pool.query('SELECT business_id FROM orders WHERE reference = $1', [res.body.reference]);
  assert.equal(o.business_id, biz.id);
});
