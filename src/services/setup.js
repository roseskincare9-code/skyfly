// Makes sure the owner's Larose business exists, so the live Larose page can take
// orders without a manual setup step. Only when exactly one account exists (the
// owner, with sign-up limited to the first account) and Larose is not set up yet.
// Uses the same idempotent setup as the "Set up Larose" button: never duplicates.
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { seedLarose } from '../scripts/seed-larose.js';
import { saveVersion } from '../hosting/storage.js';
import { analyzeFiles } from '../hosting/report.js';

export async function ensureLaroseForOwner(pool, config, log = console) {
  if (!config.autoSetupLarose) return null;
  const { rows: users } = await pool.query('SELECT id, email FROM users ORDER BY id LIMIT 2');
  if (users.length !== 1) return null;
  const { rows: [existing] } = await pool.query("SELECT 1 FROM landing_pages WHERE slug = 'larosenigeria'");
  if (existing) return null;
  const businessId = await seedLarose(pool, users[0].email);
  await pool.query(
    "INSERT INTO audit_log (user_id, business_id, action, details) VALUES ($1, $2, 'business.larose_setup', '{\"automatic\":true}')",
    [users[0].id, businessId],
  );
  log.log(`Larose Natural Skincare Nigeria set up automatically for the owner account (business #${businessId}).`);
  return businessId;
}

// A labelled demo site for checking Skyfly's own hosting end to end without touching any real
// business: "Skyfly Demo Shop (test)" with a page published at /p/skyfly-demo/ in test mode
// (its orders are test orders: never counted, never sent to Meta/TikTok, never emailed).
// No pixel or Google Sheet is connected to it. Created once, for the platform owner.
const DEMO_FILES = [['index.html', 'text/html; charset=utf-8'], ['style.css', 'text/css; charset=utf-8'], ['hero.jpg', 'image/jpeg'],
  ['product-1.jpg', 'image/jpeg'], ['product-2.jpg', 'image/jpeg'], ['product-3.jpg', 'image/jpeg']];

export async function ensureDemoSite(pool, config, log = console) {
  if (!config.demoSite) return null;
  const { rows: [admin] } = await pool.query('SELECT id FROM users WHERE is_platform_admin ORDER BY id LIMIT 1');
  if (!admin) return null;
  const { rows: [existing] } = await pool.query("SELECT 1 FROM landing_pages WHERE slug = 'skyfly-demo'");
  if (existing) return null;
  const files = DEMO_FILES.map(([name, contentType]) => {
    const data = readFileSync(new URL(`../demo/${name}`, import.meta.url));
    return { path: name, contentType, size: data.length, sha256: createHash('sha256').update(data).digest('hex'), data };
  });
  const client = await pool.connect();
  let businessId; let pageId;
  try {
    await client.query('BEGIN');
    const { rows: [b] } = await client.query(
      `INSERT INTO businesses (owner_id, name, slug, currency, order_prefix, subscription_status)
       VALUES ($1, 'Skyfly Demo Shop (test)', 'skyfly-demo', 'NGN', 'DM', 'internal') ON CONFLICT (slug) DO NOTHING RETURNING id`, [admin.id]);
    if (!b) { await client.query('ROLLBACK'); return null; }
    businessId = b.id;
    await client.query("INSERT INTO business_members (business_id, user_id, role) VALUES ($1, $2, 'owner')", [businessId, admin.id]);
    const { rows: products } = await client.query(
      `INSERT INTO products (business_id, code, name, price_minor, sort_order) VALUES
         ($1, 'demo-serum', 'Glow Demo Serum', 1250000, 1), ($1, 'demo-duo', 'Glow Demo Duo (serum + cleanser)', 2200000, 2) RETURNING id`, [businessId]);
    ({ rows: [{ id: pageId }] } = await client.query(
      `INSERT INTO landing_pages (business_id, slug, name, status, test_mode, notes)
       VALUES ($1, 'skyfly-demo', 'Skyfly demo page (test)', 'draft', true, 'Created automatically for testing Skyfly hosting. Orders are test orders.') RETURNING id`, [businessId]));
    for (const p of products) await client.query('INSERT INTO landing_page_products (landing_page_id, product_id) VALUES ($1, $2)', [pageId, p.id]);
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
  const versionId = await saveVersion(pool, {
    pageId, userId: admin.id,
    upload: { sourceName: 'Skyfly demo page', entryPath: 'index.html', files, totalBytes: files.reduce((n, f) => n + f.size, 0), report: analyzeFiles(files, 'index.html') },
  });
  await pool.query("UPDATE landing_pages SET published_version_id = $1, status = 'active', updated_at = now() WHERE id = $2", [versionId, pageId]);
  await pool.query(
    "INSERT INTO audit_log (user_id, business_id, action, details) VALUES ($1, $2, 'business.demo_setup', '{\"automatic\":true}')", [admin.id, businessId]);
  log.log(`Skyfly demo site published at /p/skyfly-demo/ (business #${businessId}, test mode).`);
  return businessId;
}

// The demo shop (test business) gets an upsell and a WhatsApp number once, so the full checkout
// (add-on, total, thank-you, WhatsApp hand-off) can be tested live without touching a real business.
export async function ensureDemoUpsell(pool) {
  const { rows: [page] } = await pool.query(
    "SELECT lp.id, lp.business_id, lp.upsell_product_id FROM landing_pages lp WHERE lp.slug = 'skyfly-demo' AND lp.test_mode");
  if (!page || page.upsell_product_id) return false;
  const { rows: [p] } = await pool.query(
    `INSERT INTO products (business_id, code, name, price_minor, sort_order) VALUES ($1, 'demo-addon', 'Glow Demo Travel Size (add-on)', 450000, 9)
     ON CONFLICT DO NOTHING RETURNING id`, [page.business_id]);
  const id = p?.id ?? (await pool.query("SELECT id FROM products WHERE business_id = $1 AND code = 'demo-addon'", [page.business_id])).rows[0]?.id;
  if (!id) return false;
  await pool.query(
    "UPDATE landing_pages SET upsell_product_id = $1, upsell_headline = 'Add a travel-size serum', upsell_text = '15ml travel size (test add-on)' WHERE id = $2",
    [id, page.id]);
  await pool.query("UPDATE businesses SET whatsapp_number = '+2349049206695' WHERE id = $1 AND whatsapp_number IS NULL", [page.business_id]);
  return true;
}

// The live Larose page, also hosted on Skyfly for testing before a custom domain: page
// "larose-skincare" in the Larose business, published at /p/larose-skincare/ with the same
// packages (prices from Skyfly), the business's Meta Pixel and Google Sheet settings. The
// GitHub Pages page (form key "larosenigeria") is not touched. Created once: an existing page
// with this key keeps the owner's own versions (see below).
const IMPORT_NAME = 'Larose page (GitHub Pages copy)';
export async function ensureLaroseHostedPage(pool, config, log = console) {
  if (!config.publicBaseUrl) return null;
  const { rows: [src] } = await pool.query(
    `SELECT lp.id, lp.business_id, b.owner_id FROM landing_pages lp JOIN businesses b ON b.id = lp.business_id
      WHERE lp.slug = 'larosenigeria' AND b.slug = 'larose-nigeria'`);
  if (!src) return null;
  const data = readFileSync(new URL('../import/larose-skincare.html', import.meta.url));
  const files = [{ path: 'index.html', contentType: 'text/html; charset=utf-8', size: data.length, sha256: createHash('sha256').update(data).digest('hex'), data }];
  const upload = () => ({ sourceName: IMPORT_NAME, entryPath: 'index.html', files, totalBytes: data.length, report: analyzeFiles(files, 'index.html') });
  const { rows: [existing] } = await pool.query("SELECT id, business_id, published_version_id FROM landing_pages WHERE slug = 'larose-skincare'");
  if (existing) {
    // Updated only while the newest version is still this automatic import, published, and the
    // bundled copy changed. Once the owner uploads or edits a version, it is never replaced.
    const { rows: [latest] } = await pool.query(
      `SELECT v.id, v.source_name, f.sha256 FROM page_versions v LEFT JOIN page_files f ON f.version_id = v.id AND f.path = 'index.html'
        WHERE v.landing_page_id = $1 ORDER BY v.id DESC LIMIT 1`, [existing.id]);
    if (!latest || latest.source_name !== IMPORT_NAME || String(latest.id) !== String(existing.published_version_id) || latest.sha256 === files[0].sha256) return null;
    const versionId = await saveVersion(pool, { pageId: existing.id, userId: src.owner_id, upload: upload() });
    await pool.query('UPDATE landing_pages SET published_version_id = $1, updated_at = now() WHERE id = $2', [versionId, existing.id]);
    await pool.query(
      "INSERT INTO audit_log (user_id, business_id, action, entity_type, entity_id, details) VALUES ($1, $2, 'page.published', 'landing_page', $3, '{\"automatic\":true,\"updated_from\":\"larosenigeria\"}')",
      [src.owner_id, existing.business_id, String(existing.id)]);
    log.log(`Larose hosted page updated to the current copy of the live page (version ${versionId}).`);
    return existing.id;
  }
  const { rows: [page] } = await pool.query(
    `INSERT INTO landing_pages (business_id, slug, name, status, notes)
     VALUES ($1, 'larose-skincare', 'Larose Skincare (Skyfly-hosted)', 'draft',
             'Imported from the live GitHub Pages page (form key larosenigeria, unchanged). Orders arrive in this business.')
     ON CONFLICT (slug) DO NOTHING RETURNING id`, [src.business_id]);
  if (!page) return null;
  await pool.query(
    'INSERT INTO landing_page_products (landing_page_id, product_id) SELECT $1, product_id FROM landing_page_products WHERE landing_page_id = $2',
    [page.id, src.id]);
  const versionId = await saveVersion(pool, {
    pageId: page.id, userId: src.owner_id,
    upload: upload(),
  });
  await pool.query("UPDATE landing_pages SET published_version_id = $1, status = 'active', updated_at = now() WHERE id = $2", [versionId, page.id]);
  await pool.query(
    "INSERT INTO audit_log (user_id, business_id, action, entity_type, entity_id, details) VALUES ($1, $2, 'page.published', 'landing_page', $3, '{\"automatic\":true,\"imported_from\":\"larosenigeria\"}')",
    [src.owner_id, src.business_id, String(page.id)]);
  log.log(`Larose page imported and published at ${config.publicBaseUrl}/p/larose-skincare/ (Larose business #${src.business_id}).`);
  return page.id;
}

// A labelled, isolated test of the universal import on the live service: business "Skyfly Import
// Test (test)" (own products, no pixel, no sheet), whose page is an AI-style page that sends
// orders to WhatsApp. It goes through the same steps as an owner's import (import, match
// products and fields, connect checkout, server checks, publish, live check) and is published
// in test mode at /p/skyfly-import-test/. Created once, for the platform owner.
const IMPORT_TEST = 'skyfly-import-test';
export async function ensureImportTestSite(pool, config, log = console) {
  if (!config.demoSite || !config.publicBaseUrl) return null;
  const { rows: [admin] } = await pool.query('SELECT id FROM users WHERE is_platform_admin ORDER BY id LIMIT 1');
  if (!admin) return null;
  const data = readFileSync(new URL('../demo/import-sample/index.html', import.meta.url));
  const sha = createHash('sha256').update(data).digest('hex');
  const { detectCheckout, connectCheckout } = await import('../hosting/adapter.js');
  const { validateVersion, publishVersion, checkLive, businessCatalogue } = await import('../hosting/validate.js');
  let { rows: [page] } = await pool.query(
    `SELECT lp.* FROM landing_pages lp JOIN businesses b ON b.id = lp.business_id WHERE lp.slug = $1 AND b.slug = $1`, [IMPORT_TEST]);
  let b;
  if (page) {
    // Rebuilt (same address, same business) only when the bundled test page changed.
    const { rows: [orig] } = await pool.query(
      `SELECT f.sha256 FROM page_versions v JOIN page_files f ON f.version_id = v.id AND f.path = 'index.html'
        WHERE v.landing_page_id = $1 AND v.source_name = 'import-sample/index.html' ORDER BY v.id DESC LIMIT 1`, [page.id]);
    if (orig?.sha256 === sha) return null;
    b = { id: page.business_id };
  } else {
    if ((await pool.query('SELECT 1 FROM landing_pages WHERE slug = $1', [IMPORT_TEST])).rows[0]) return null;
    ({ rows: [b] } = await pool.query(
      `INSERT INTO businesses (owner_id, name, slug, currency, order_prefix, subscription_status, whatsapp_number)
       VALUES ($1, 'Skyfly Import Test (test)', $2, 'NGN', 'IT', 'internal', '+2349049206695') ON CONFLICT (slug) DO NOTHING RETURNING id`, [admin.id, IMPORT_TEST]));
    if (!b) return null;
    await pool.query("INSERT INTO business_members (business_id, user_id, role) VALUES ($1, $2, 'owner')", [b.id, admin.id]);
    ({ rows: [page] } = await pool.query(
      `INSERT INTO landing_pages (business_id, slug, name, status, test_mode, notes)
       VALUES ($1, $2, 'Import test: AI-generated page', 'draft', true, 'Created automatically to test the universal import on the live service. Orders are test orders.')
       RETURNING *`, [b.id, IMPORT_TEST]));
  }
  // The test catalogue: two products with a Size option each (own price differences), and a delivery fee.
  await pool.query(
    `INSERT INTO products (business_id, code, name, price_minor, sort_order, description, compare_at_price_minor, options) VALUES
       ($1, 'radiance-serum', 'Radiance Serum', 1500000, 1, '30ml vitamin C serum', 1800000, '[{"name":"Size","values":[{"label":"30ml","delta_minor":0},{"label":"50ml","delta_minor":500000}]}]'),
       ($1, 'glow-duo', 'Glow Duo Set', 2750000, 2, 'Serum + gentle cleanser', NULL, '[{"name":"Size","values":[{"label":"30ml","delta_minor":0},{"label":"50ml","delta_minor":800000}]}]')
     ON CONFLICT (business_id, code) DO UPDATE SET name = EXCLUDED.name, price_minor = EXCLUDED.price_minor, description = EXCLUDED.description,
       compare_at_price_minor = EXCLUDED.compare_at_price_minor, options = EXCLUDED.options, active = true`, [b.id]);
  await pool.query('UPDATE businesses SET delivery_fee_minor = 250000, free_delivery_from_minor = 5000000 WHERE id = $1', [b.id]);
  const file = (buf) => [{ path: 'index.html', contentType: 'text/html; charset=utf-8', size: buf.length, sha256: createHash('sha256').update(buf).digest('hex'), data: buf }];
  const upload = (buf, sourceName) => ({ sourceName, entryPath: 'index.html', files: file(buf), totalBytes: buf.length, report: analyzeFiles(file(buf), 'index.html') });
  await saveVersion(pool, { pageId: page.id, userId: admin.id, upload: upload(data, 'import-sample/index.html') });
  // Automatic matching only (no owner answers): what an owner gets by clicking "Connect checkout automatically".
  const catalogue = await businessCatalogue(pool, b.id);
  const found = detectCheckout(data.toString('utf8'), catalogue);
  const { html, changes } = connectCheckout(data.toString('utf8'), { slug: IMPORT_TEST, catalogue });
  const versionId = await saveVersion(pool, { pageId: page.id, userId: admin.id, upload: upload(Buffer.from(html), 'Checkout connected (from import-sample/index.html)') });
  const codes = [...new Set([...html.matchAll(/data-product="([^"]+)"/g)].map((m) => m[1]))];
  await pool.query(
    'INSERT INTO landing_page_products (landing_page_id, product_id) SELECT $1, id FROM products WHERE business_id = $2 AND code = ANY($3::text[]) ON CONFLICT DO NOTHING', [page.id, b.id, codes]);
  log.log(`Import test site: found ${found.forms.filter((f) => f.isOrder).length} order form(s), ${found.buttons.length} purchase button(s) (${found.whatsappOrderButtons} to WhatsApp), ${found.candidates.filter((c) => c.match?.confidence === 'high').length}/${found.candidates.length} products matched; connected: ${changes.length} change(s).`);
  const validation = await validateVersion(pool, config, page, versionId);
  log.log(`Import test site checks: ${validation.checks.map((c) => `${c.label} ${c.status}`).join('; ')}`);
  if (validation.blocked) return null;
  await publishVersion(pool, page, versionId);
  await pool.query(
    "INSERT INTO audit_log (user_id, business_id, action, entity_type, entity_id, details) VALUES ($1, $2, 'page.published', 'landing_page', $3, '{\"automatic\":true,\"import_test\":true}')",
    [admin.id, b.id, String(page.id)]);
  const live = await checkLive(pool, config, page);
  log.log(`Import test site published at ${config.publicBaseUrl}/p/${IMPORT_TEST}/ (business #${b.id}, test mode); live check: ${live}`);
  return page.id;
}

// The automated live tests (GitHub Actions) sign in as their own accounts, never as the owner.
// They can open only the two labelled test businesses, can't create businesses, and aren't
// platform admins:
//   - E2E_EMAIL: Manager of both test businesses (pages, products, orders; switching between them),
//   - E2E_OWNER_A / E2E_OWNER_B: Owner of one test business each, to prove one owner can't open the
//     other's business (owners also manage the team, so invitations are tested with them).
// The test workflow picks a new random password on each run and gives the server only its hash
// (SKYFLY_E2E_PASSWORD_HASH, set through the Render deployment settings); the password is never
// stored. Without that setting they cannot sign in. Accounts the tests create through an invitation
// use the same reserved addresses (e2e-…@skyfly.invalid) and are disabled with them.
export const E2E_EMAIL = 'e2e-tests@skyfly.invalid';
export const E2E_OWNER_A = 'e2e-owner-a@skyfly.invalid';
export const E2E_OWNER_B = 'e2e-owner-b@skyfly.invalid';
// Three-business isolation check (separate, non-admin, one business each): a Staff member of Larose, a Staff
// member of the 3-in-1 business (least access that still opens their own business), and the Owner of a
// labelled test business Skyfly creates for itself. Same 20-minute window; disabled and removed after.
export const E2E_LAROSE = 'e2e-iso-larose@skyfly.invalid';
export const E2E_3IN1 = 'e2e-iso-3in1@skyfly.invalid';
export const E2E_NEWBIZ = 'e2e-iso-new@skyfly.invalid';
export const E2E_NEW_BUSINESS = { slug: 'skyfly-isolation-new-test', name: 'Isolation New Business (test)' };
// Dedicated demo business for the live Creative Studio check (synthetic videos only; no ad account, no customers).
export const E2E_VIDEO = 'e2e-video-owner@skyfly.invalid';
export const E2E_VIDEO_BUSINESS = { slug: 'skyfly-video-demo', name: 'Skyfly Video Demo (test)' };
export const E2E_EMAIL_LIKE = 'e2e-%@skyfly.invalid';
export const isE2eEmail = (email) => /^e2e-[a-z0-9.-]+@skyfly\.invalid$/.test(String(email || '').toLowerCase());
const E2E_ACCOUNTS = [
  { email: E2E_EMAIL, name: 'Automated live tests', role: 'manager', businesses: ['skyfly-import-test'] }, // one business only (only a Super Admin may belong to several),
  { email: E2E_OWNER_A, name: 'Live test owner A', role: 'owner', businesses: ['skyfly-demo'] },
  { email: E2E_OWNER_B, name: 'Live test owner B', role: 'owner', businesses: ['skyfly-import-test'] },
  { email: E2E_LAROSE, name: 'Isolation check (Larose staff)', role: 'staff', businesses: ['larose-nigeria'] },
  { email: E2E_3IN1, name: 'Isolation check (3-in-1 staff)', role: 'staff', businesses: ['3-in-1-exfoliating-package-e71584'] },
  { email: E2E_NEWBIZ, name: 'Isolation check (new business owner)', role: 'owner', businesses: [E2E_NEW_BUSINESS.slug] },
  { email: E2E_VIDEO, name: 'Video studio check (demo owner)', role: 'owner', businesses: [E2E_VIDEO_BUSINESS.slug] },
];
// Each sign-in the test workflow sets (a new random password per run, given here only as its
// hash) works for E2E_WINDOW_MS after it is first seen, once: a later start with the same hash
// (e.g. if the workflow's "disable" step never ran) keeps the accounts disabled. When the window
// ends they are disabled again in the database and their signed-in sessions are ended.
export const E2E_WINDOW_MS = 20 * 60000;
let e2eTimer = null;
export async function disableE2eAccount(pool, log = console) {
  const { rows: users } = await pool.query("UPDATE users SET password_hash = 'disabled', is_platform_admin = false WHERE email LIKE $1 RETURNING id", [E2E_EMAIL_LIKE]);
  if (!users.length) return;
  const ids = users.map((u) => u.id);
  await pool.query('DELETE FROM business_members WHERE user_id = ANY($1::bigint[])', [ids]);
  await pool.query("DELETE FROM user_sessions WHERE sess->>'userId' = ANY($1::text[])", [ids.map(String)]);
  await pool.query('UPDATE business_invites SET revoked_at = now() WHERE email LIKE $1 AND accepted_at IS NULL AND revoked_at IS NULL', [E2E_EMAIL_LIKE]);
  log.log('Live-test account: disabled (sign-in window over; its sessions were ended)');
}

export async function ensureE2eAccount(pool, log = console, { now = Date.now() } = {}) {
  clearTimeout(e2eTimer);
  const hash = String(process.env.SKYFLY_E2E_PASSWORD_HASH || '').trim();
  const fingerprint = createHash('sha256').update(hash).digest('hex').slice(0, 32);
  let usable = /^scrypt:[0-9a-f]{32}:[0-9a-f]{128}$/.test(hash);
  let until = null;
  if (usable) {
    const { rows: [seen] } = await pool.query(
      "SELECT created_at FROM audit_log WHERE action = 'e2e.sign_in_enabled' AND details->>'fingerprint' = $1 ORDER BY id LIMIT 1", [fingerprint]);
    const since = seen ? new Date(seen.created_at).getTime() : now;
    if (!seen) await pool.query("INSERT INTO audit_log (action, details, created_at) VALUES ('e2e.sign_in_enabled', $1, to_timestamp($2 / 1000.0))", [{ fingerprint }, now]);
    until = since + E2E_WINDOW_MS;
    usable = until > now;
  }
  const users = [];
  for (const a of E2E_ACCOUNTS) {
    const { rows: [user] } = await pool.query(
      `INSERT INTO users (email, password_hash, name, is_platform_admin) VALUES ($1, 'disabled', $2, false)
       ON CONFLICT (email) DO UPDATE SET is_platform_admin = false RETURNING id`, [a.email, a.name]);
    users.push({ ...a, id: user.id });
  }
  if (!usable) {
    await disableE2eAccount(pool, { log() {} });
    log.log(`Live-test account: disabled (${hash && hash !== 'disabled' ? 'this sign-in was already used and has expired' : 'no SKYFLY_E2E_PASSWORD_HASH'})`);
    return false;
  }
  // The labelled test business for the "new business" owner (created once, like a registration would).
  // Recorded as created by the platform's first real account (never by a live-test account); skipped on a
  // brand-new installation that has no real account yet.
  const { rows: [first] } = await pool.query('SELECT id FROM users WHERE email NOT LIKE $1 ORDER BY id LIMIT 1', [E2E_EMAIL_LIKE]);
  if (first) {
    await pool.query(
      `INSERT INTO businesses (owner_id, name, slug, currency, subscription_status) VALUES ($1, $2, $3, 'NGN', 'internal')
       ON CONFLICT (slug) DO NOTHING`, [first.id, E2E_NEW_BUSINESS.name, E2E_NEW_BUSINESS.slug]);
    await pool.query(
      `INSERT INTO businesses (owner_id, name, slug, currency, subscription_status) VALUES ($1, $2, $3, 'NGN', 'internal')
       ON CONFLICT (slug) DO NOTHING`, [first.id, E2E_VIDEO_BUSINESS.name, E2E_VIDEO_BUSINESS.slug]);
  }
  for (const u of users) {
    // Platform-made test accounts (@skyfly.invalid, no mailbox): marked confirmed so the email gate never locks them out.
    await pool.query('UPDATE users SET password_hash = $2, email_verified_at = coalesce(email_verified_at, now()) WHERE id = $1', [u.id, hash]);
    await pool.query('DELETE FROM business_members WHERE user_id = $1 AND business_id NOT IN (SELECT id FROM businesses WHERE slug = ANY($2::text[]))', [u.id, u.businesses]);
    await pool.query(
      `INSERT INTO business_members (business_id, user_id, role) SELECT id, $1, $3 FROM businesses WHERE slug = ANY($2::text[])
       ON CONFLICT (business_id, user_id) DO UPDATE SET role = EXCLUDED.role`, [u.id, u.businesses, u.role]);
  }
  e2eTimer = setTimeout(() => disableE2eAccount(pool, log).catch((err) => log.error('Live-test account: disable failed:', err.message)), until - now);
  e2eTimer.unref?.();
  log.log(`Live-test account: can sign in until ${new Date(until).toISOString()} (test businesses only: ${E2E_ACCOUNTS.map((a) => `${a.email} ${a.role} of ${a.businesses.join(' + ')}`).join('; ')})`);
  return true;
}

// "ScaleForge Business Hub": the platform owner's own new business (owner's request, 17 Nov 2026), created
// once, as a NEW business with its own ID and workspace, owned by the existing Super Admin account
// (Laroseskincare3@gmail.com, which keeps its global access). Never merged with or linked to any other
// business (e.g. ScaleForge business growth, Skill Forge); never re-created once made, even if renamed.
export const HUB = { name: 'ScaleForge Business Hub', slug: 'scaleforge-business-hub', owner: 'laroseskincare3@gmail.com' };
export async function ensureScaleForgeHub(pool, log = console) {
  const { rows: [done] } = await pool.query("SELECT business_id FROM audit_log WHERE action = 'business.scaleforge_hub_created' LIMIT 1");
  if (done) return { status: 'exists', businessId: done.business_id };
  const { rows: [taken] } = await pool.query('SELECT id FROM businesses WHERE slug = $1', [HUB.slug]);
  if (taken) return { status: 'exists', businessId: taken.id };
  const { rows: [owner] } = await pool.query('SELECT id FROM users WHERE lower(email) = $1 AND is_platform_admin AND disabled_at IS NULL', [HUB.owner]);
  if (!owner) { log.log('ScaleForge Business Hub: not created (the Super Admin account was not found).'); return { status: 'no_owner' }; }
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows: [b] } = await client.query(
      `INSERT INTO businesses (owner_id, name, slug, currency, timezone, subscription_status, subscription_updated_at)
       VALUES ($1, $2, $3, 'NGN', 'Africa/Lagos', 'internal', now()) RETURNING id`, [owner.id, HUB.name, HUB.slug]);
    await client.query("INSERT INTO business_members (business_id, user_id, role) VALUES ($1, $2, 'owner')", [b.id, owner.id]);
    await client.query("INSERT INTO audit_log (user_id, business_id, action, details) VALUES ($1, $2, 'business.scaleforge_hub_created', $3)",
      [owner.id, b.id, JSON.stringify({ automatic: true, requestedBy: 'platform owner', name: HUB.name })]);
    await client.query('COMMIT');
    log.log(`ScaleForge Business Hub created as business #${b.id} (own workspace; Owner: the Super Admin account).`);
    return { status: 'created', businessId: b.id };
  } catch (err) { await client.query('ROLLBACK').catch(() => {}); throw err; } finally { client.release(); }
}
