// Larose UK page: the online payment option moves from Stripe (card, Apple Pay, Google Pay) to the owner's Selar
// payment link ("Online Card & Digital Wallet Payment – Secure Selar Checkout"). Checks the shipped one-time update
// against the page exactly as it is published in production today (the packaged page + the bank transfer update),
// that ONLY payment wording, the payment links and the Stripe-only link parameters change, and that the UK bank
// transfer option, packages, prices, form, countdown, WhatsApp button and SEO are byte-for-byte unchanged.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, cpSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import request from 'supertest';
import { setup, resetDatabase } from './helpers.js';
import { installPackagedPage, applyPackagedUpdates, applyConnect } from '../src/services/packagedPages.js';
import { selarUpdate, selarLinks } from './larose-uk-selar-links.js';

const SRC = path.resolve('landing-pages/install/larose-uk');
const { pool, app } = setup({ allowedOrigins: [] });
const quiet = { log: () => {}, error: () => {} };
const cfg = { publicBaseUrl: 'http://skyfly.test' };
const m = JSON.parse(readFileSync(path.join(SRC, 'manifest.json'), 'utf8'));
const installed = applyConnect(readFileSync(path.join(SRC, 'index.html'), 'utf8'), m.connect ?? []);
// The page as it is live today: installed, then the bank transfer update (already applied in production).
const liveToday = applyConnect(installed, m.updates[0].edits);
let pageId;

before(async () => {
  await resetDatabase(pool);
  const { rows: [{ id: owner }] } = await pool.query("INSERT INTO users (email, password_hash, name, email_verified_at) VALUES ('owner@larose.test', 'x', 'Owner', now()) RETURNING id");
  const { rows: [b] } = await pool.query("INSERT INTO businesses (owner_id, name, slug, currency, subscription_status) VALUES ($1, 'Larose Natural Skincare Nigeria', 'larose-nigeria', 'NGN', 'internal') RETURNING id, slug", [owner]);
  await pool.query("INSERT INTO business_members (business_id, user_id, role) VALUES ($1, $2, 'owner')", [b.id, owner]);
  const d = mkdtempSync(path.join(tmpdir(), 'pkg-uk-selar-'));
  cpSync(SRC, d, { recursive: true });
  const mm = JSON.parse(readFileSync(path.join(d, 'manifest.json'), 'utf8'));
  mm.business = { ...mm.business, id: b.id, slug: b.slug };
  writeFileSync(path.join(d, 'manifest.json'), JSON.stringify(mm));
  const r = await installPackagedPage(pool, cfg, d, { log: quiet });
  assert.equal(r.status, 'published', JSON.stringify(r));
  pageId = r.pageId;
  const u = await applyPackagedUpdates(pool, cfg, d, { log: quiet });
  assert.deepEqual(u.map((x) => x.status), ['applied', 'applied', 'applied', 'applied'], JSON.stringify(u));
});
after(() => pool.end());

test('the Selar update comes after the bank transfer update, and every text it changes is on the live page exactly once', () => {
  // Shipped in this order; the later WhatsApp-after-payment update is applied on top (test/larose-uk-whatsapp-after-payment.test.js).
  assert.deepEqual(m.updates.map((u) => u.id), ['2026-12-20-package-1-bank-transfer-option', '2026-12-21-selar-online-payment', '2026-12-22-whatsapp-after-payment', '2026-12-29-uk-dataset-single-events']);
  assert.equal(selarUpdate.bankTransfer, undefined, 'the bank transfer settings are not touched');
  for (const e of selarUpdate.edits) assert.equal(liveToday.split(e.find).length, 2, `found once: ${e.find.slice(0, 60)}`);
});

test('the Selar links are https links on Selar, used exactly as given', () => {
  for (const [k, url] of Object.entries(selarLinks)) {
    const u = new URL(url);
    assert.equal(u.protocol, 'https:', k);
    assert.match(u.hostname, /^([a-z0-9-]+\.)*selar\.(co|com)$/, k);
  }
});

test('the Selar link has been provided by the owner (not the placeholder)', () => {
  for (const url of Object.values(selarLinks)) assert.doesNotMatch(url, /NOT-PROVIDED/, 'waiting for the Selar payment link');
});

test('outside the payment wording, the payment links and the redirect, the page is byte-for-byte unchanged', () => {
  const after = applyConnect(liveToday, selarUpdate.edits);
  // Undo the Selar edits on the result: exactly the live page again (so nothing else moved).
  assert.equal(applyConnect(after, selarUpdate.edits.map((e) => ({ find: e.replace, replace: e.find }))), liveToday);
  assert.doesNotMatch(after, /stripe|apple pay|google pay|prefilled_email|client_reference_id/i);
  assert.match(after, /<strong>Online Card &amp; Digital Wallet Payment<\/strong> – Secure Selar Checkout/);
  // Kept: bank transfer choice and redirect, prices, WhatsApp, countdown, form fields, Meta pixel, Google Sheet, SEO.
  for (const s of ['SKY_TRANSFER=["uk-package-1"]', 'name="pm" value="bank"', 'confirmationUrl', 'const WA="447594801289"',
    "fbq('init','1357015185691765')", 'https://sheetdb.io/api/v1/m111fq96ve953', 'id="fn"', 'id="addr"', 'id="ph"', 'id="em"', 'id="pr"', '£75', '£120']) {
    assert.ok(after.includes(s), `kept: ${s}`);
  }
  const head = (h) => h.slice(0, h.indexOf('</head>'));
  assert.equal(head(after), head(liveToday), 'head (title, description, social tags, pixel) unchanged');
  const countdown = (h) => h.match(/[^\n]*(countdown|timer)[^\n]*/gi);
  assert.deepEqual(countdown(after), countdown(liveToday), 'countdown unchanged');
  // Online payment: the order is saved in Skyfly first, then the customer goes to PAY[pr] with nothing added.
  assert.match(after, /const url=PAY\[pr\];/);
  assert.match(after, /window\.location\.href=url;/);
});

test('the published page serves the Selar option and links; bank transfer stays for Package 1', async () => {
  const page = await request(app).get('/p/larose-uk/').expect(200);
  assert.ok(page.text.includes('Online Card &amp; Digital Wallet Payment</strong> – Secure Selar Checkout'));
  assert.ok(page.text.includes(JSON.stringify(selarLinks.p1)) && page.text.includes(JSON.stringify(selarLinks.p2)));
  assert.doesNotMatch(page.text, /buy\.stripe\.com|Apple Pay|Google Pay/);
  assert.match(page.text, /SKY_TRANSFER=\["uk-package-1"\]/);
  const { rows: [lp] } = await pool.query('SELECT bank_transfer FROM landing_pages WHERE id = $1', [pageId]);
  assert.equal(lp.bank_transfer.details.find((d) => d.label === 'Account number').value, '57227272');
});
