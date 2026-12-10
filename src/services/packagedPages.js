// Installs landing pages supplied by a business owner and shipped with Skyfly (landing-pages/install/<name>/:
// manifest.json + the page's files) into exactly the business named in the manifest, through Skyfly's own
// import, version, server checks and publish steps.
//
// Safety: the business must match BOTH the manifest's ID and its address name (slug); nothing happens if
// the page already exists (an owner's later changes are never overwritten); existing products are never
// changed (only missing ones are added); no other business is touched. Every step is logged and audited.
import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { importFiles } from '../hosting/importer.js';
import { saveVersion, readFile } from '../hosting/storage.js';
import { deriveVersion } from '../hosting/connect.js';
import { validateVersion, publishVersion } from '../hosting/validate.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../landing-pages/install');
const P = 'Packaged page:';

function listFiles(dir, base = dir) {
  return readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) return listFiles(full, base);
    return name === 'manifest.json' ? [] : [{ path: path.relative(base, full).split(path.sep).join('/'), data: readFileSync(full) }];
  });
}

// The connection markers (version 2): each exact text must occur once in the original page.
export function applyConnect(html, edits) {
  let out = html;
  for (const e of edits) {
    const n = out.split(e.find).length - 1;
    if (n !== 1) throw new Error(`connection step not applied: "${e.find.slice(0, 60)}" found ${n} times`);
    out = out.replace(e.find, e.replace);
  }
  return out;
}

export async function installPackagedPage(pool, config, dir, { log = console } = {}) {
  const m = JSON.parse(readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
  const { rows: [b] } = await pool.query('SELECT id, slug, name, currency, max_landing_pages FROM businesses WHERE id = $1', [m.business.id]);
  if (!b || b.slug !== m.business.slug) {
    log.log(`${P} "${m.page.slug}" skipped: business #${m.business.id} "${m.business.slug}" not found (found ${b ? `"${b.slug}"` : 'none'}). Nothing changed.`);
    return { status: 'skipped_business' };
  }
  const { rows: [existing] } = await pool.query('SELECT id, business_id, status, published_version_id FROM landing_pages WHERE slug = $1', [m.page.slug]);
  if (existing) {
    log.log(`${P} "${m.page.slug}" already exists (page ${existing.id}, business #${existing.business_id}, ${existing.status}${existing.published_version_id ? ', published' : ''}). Nothing changed.`);
    return { status: 'exists', pageId: existing.id };
  }
  // The business's owner is recorded as the person who imported it (as when done in the dashboard).
  const { rows: [owner] } = await pool.query("SELECT user_id FROM business_members WHERE business_id = $1 AND role = 'owner' ORDER BY user_id LIMIT 1", [b.id]);
  const userId = owner?.user_id ?? null;
  const client = await pool.connect();
  let pageId; const ids = {};
  try {
    await client.query('BEGIN');
    const { rows: [n] } = await client.query("SELECT count(*)::int AS n FROM landing_pages WHERE business_id = $1 AND status <> 'archived'", [b.id]);
    if (n.n >= b.max_landing_pages) throw new Error(`the business already has ${n.n} of its ${b.max_landing_pages} landing pages`);
    // NGN for this business, set only while it has no orders yet (an existing business's money is never re-labelled).
    if (m.business.currency && b.currency !== m.business.currency) {
      const { rows: [o] } = await client.query('SELECT count(*)::int AS n FROM orders WHERE business_id = $1', [b.id]);
      if (o.n) throw new Error(`the business's currency is ${b.currency} and it already has orders`);
      await client.query('UPDATE businesses SET currency = $2 WHERE id = $1', [b.id, m.business.currency]);
    }

    // A page (and its products) may be priced in another currency than the business (e.g. a GBP page in an NGN
    // business); the business's own currency and orders are never changed for that. NULL = the business's currency.
    const own = (c) => (c && c !== b.currency ? c : null);
    for (const p of [...m.products, ...(m.upsell ? [m.upsell] : [])]) {
      const { rows: [row] } = await client.query(
        `INSERT INTO products (business_id, code, name, price_minor, compare_at_price_minor, description, sort_order, currency)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8) ON CONFLICT (business_id, code) DO NOTHING RETURNING id`,
        [b.id, p.code, p.name, Math.round(p.price * 100), p.compareAt ? Math.round(p.compareAt * 100) : null, p.description ?? null, p.sortOrder ?? 0, own(p.currency ?? m.page.currency)]);
      if (row) { ids[p.code] = row.id; continue; }
      // An existing product with that code is used only if it has the same price and currency (never changed here).
      const { rows: [ex] } = await client.query('SELECT id, price_minor, coalesce(currency, $3) AS currency FROM products WHERE business_id = $1 AND code = $2', [b.id, p.code, b.currency]);
      const want = p.currency ?? m.page.currency ?? b.currency;
      if (Number(ex.price_minor) !== Math.round(p.price * 100) || ex.currency !== want) throw new Error(`product "${p.code}" already exists with a different price or currency (${Number(ex.price_minor) / 100} ${ex.currency})`);
      ids[p.code] = ex.id;
    }
    ({ rows: [{ id: pageId }] } = await client.query(
      `INSERT INTO landing_pages (business_id, name, slug, url, status, notes, order_destination, upsell_product_id, upsell_headline, upsell_text, currency, purchase_on_payment)
       VALUES ($1, $2, $3, NULL, 'draft', $4, $5, $6, $7, $8, $9, $10) RETURNING id`,
      [b.id, m.page.name, m.page.slug, m.page.notes ?? 'Imported from the owner\'s supplied page (packaged import).', m.page.orderDestination ?? 'checkout',
        m.upsell ? ids[m.upsell.code] : null, m.upsell?.headline ?? null, m.upsell?.text ?? null, own(m.page.currency), m.page.purchaseOn === 'payment']));
    for (const p of m.products) await client.query('INSERT INTO landing_page_products (landing_page_id, product_id) VALUES ($1, $2)', [pageId, ids[p.code]]);
    // The page's own tracking IDs, for this page only (never all of the business's pages). Skyfly does not load
    // an ID the page already loads itself, so its events are not sent twice.
    const pagePixelIds = [];
    for (const px of m.pixels ?? []) {
      const { rows: [t] } = await client.query(
        `INSERT INTO tracking_pixels (business_id, platform, name, pixel_id, enabled, all_pages, events) VALUES ($1, $2, $3, $4, true, false, $5)
         ON CONFLICT (business_id, platform, pixel_id) DO NOTHING RETURNING id`,
        [b.id, px.platform, px.name, px.pixelId, px.events]);
      // The business already has this ID: it is reused exactly as it is (name, events, pages unchanged); it is
      // only added to this page when it is not on all pages already.
      const { rows: [ex] } = t ? { rows: [t] } : await client.query('SELECT id, all_pages FROM tracking_pixels WHERE business_id = $1 AND platform = $2 AND pixel_id = $3', [b.id, px.platform, px.pixelId]);
      if (!ex.all_pages) await client.query('INSERT INTO tracking_pixel_pages (tracking_pixel_id, landing_page_id) VALUES ($1, $2) ON CONFLICT DO NOTHING', [ex.id, pageId]);
      pagePixelIds.push(ex.id);
    }
    // pixelsOnly: the page sends events only to its own tracking IDs (the business's other IDs keep their other pages).
    if (m.page.pixelsOnly) await client.query('UPDATE landing_pages SET pixel_allowlist = $2 WHERE id = $1', [pageId, pagePixelIds]);
    await client.query("INSERT INTO audit_log (business_id, user_id, action, entity_type, entity_id, details) VALUES ($1, $2, 'page.imported', 'landing_page', $3, $4)",
      [b.id, userId, String(pageId), JSON.stringify({ packaged: path.basename(dir), products: Object.keys(ids), currency: m.page.currency ?? b.currency, pixels: (m.pixels ?? []).map((x) => `${x.platform}:${x.pixelId}`) })]);
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    log.log(`${P} "${m.page.slug}" NOT installed in business #${b.id}: ${err.message}. Nothing changed.`);
    return { status: 'failed', error: err.message };
  } finally { client.release(); }

  // Version 1: the original files, exactly as supplied. Version 2: the connection markers only.
  const upload = importFiles(listFiles(dir), `${path.basename(dir)} (owner's original page)`);
  const v1 = await saveVersion(pool, { pageId, userId, upload });
  const original = upload.files.find((f) => f.path === upload.entryPath).data.toString('utf8');
  const v2 = await deriveVersion(pool, { id: v1, entry_path: upload.entryPath, page_id: pageId }, applyConnect(original, m.connect ?? []), new Map(), 'Checkout connected to Skyfly (order form, fields, package, add-on)', userId);
  const { rows: [page] } = await pool.query('SELECT * FROM landing_pages WHERE id = $1', [pageId]);
  const validation = await validateVersion(pool, config, page, v2);
  if (validation.blocked) {
    const why = validation.checks.filter((c) => c.status === 'BLOCKED').map((c) => `${c.label}: ${c.message}`).join(' • ');
    log.log(`${P} "${m.page.slug}" imported into business #${b.id} (page ${pageId}, versions ${v1}/${v2}) but NOT published: ${why}`);
    return { status: 'blocked', pageId, why };
  }
  await publishVersion(pool, page, v2);
  await pool.query("INSERT INTO audit_log (business_id, user_id, action, entity_type, entity_id, details) VALUES ($1, $2, 'page.published', 'landing_page', $3, $4)",
    [b.id, userId, String(pageId), JSON.stringify({ versionId: v2, packaged: true })]);
  const url = config.pagesBaseUrl ? `${config.pagesBaseUrl}/${m.page.slug}/` : `${config.publicBaseUrl}/p/${m.page.slug}/`;
  log.log(`${P} "${m.page.slug}" installed and published in business #${b.id} "${b.name}" (page ${pageId}, original version ${v1}, connected version ${v2}, products ${Object.keys(ids).join(', ')}, ${upload.files.length} files): ${url}`);
  return { status: 'published', pageId, versions: [v1, v2], url };
}

// Owner-approved changes to a page that is already live (manifest "updates": [{ id, note, edits }]). Each update is
// applied once, to the version that is published now, only if every edit's exact text occurs once in it, so a page
// the owner has changed since is never overwritten (nothing changes and the reason is logged). The new version goes
// through Skyfly's own checks and is published; the update is recorded in the audit log.
export async function applyPackagedUpdates(pool, config, dir, { log = console } = {}) {
  const m = JSON.parse(readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
  const out = [];
  for (const u of m.updates ?? []) {
    const { rows: [page] } = await pool.query('SELECT * FROM landing_pages WHERE slug = $1', [m.page.slug]);
    if (!page || String(page.business_id) !== String(m.business.id) || !page.published_version_id) { out.push({ id: u.id, status: 'skipped_page' }); continue; }
    const { rows: [done] } = await pool.query("SELECT 1 FROM audit_log WHERE business_id = $1 AND action = 'page.packaged_update' AND entity_id = $2 AND details->>'update' = $3",
      [page.business_id, String(page.id), u.id]);
    if (done) { out.push({ id: u.id, status: 'already_applied' }); continue; }
    const { rows: [v] } = await pool.query('SELECT id, entry_path, landing_page_id AS page_id FROM page_versions WHERE id = $1', [page.published_version_id]);
    const html = (await readFile(pool, v.id, v.entry_path)).data.toString('utf8');
    let next;
    try { next = applyConnect(html, u.edits ?? []); } catch (err) {
      log.log(`${P} update "${u.id}" for "${m.page.slug}" NOT applied: the live page differs from the one this update was made for (${err.message}). Nothing changed.`);
      out.push({ id: u.id, status: 'page_changed', error: err.message }); continue;
    }
    const { rows: [owner] } = await pool.query("SELECT user_id FROM business_members WHERE business_id = $1 AND role = 'owner' ORDER BY user_id LIMIT 1", [page.business_id]);
    const userId = owner?.user_id ?? null;
    const vNew = await deriveVersion(pool, v, next, new Map(), (u.note ?? `Update ${u.id}`).slice(0, 200), userId);
    const validation = await validateVersion(pool, config, page, vNew);
    if (validation.blocked) {
      const why = validation.checks.filter((c) => c.status === 'BLOCKED').map((c) => `${c.label}: ${c.message}`).join(' • ');
      log.log(`${P} update "${u.id}" for "${m.page.slug}" saved as version ${vNew} but NOT published: ${why}`);
      out.push({ id: u.id, status: 'blocked', why, versionId: vNew }); continue;
    }
    await publishVersion(pool, page, vNew);
    await pool.query("INSERT INTO audit_log (business_id, user_id, action, entity_type, entity_id, details) VALUES ($1, $2, 'page.packaged_update', 'landing_page', $3, $4)",
      [page.business_id, userId, String(page.id), JSON.stringify({ update: u.id, fromVersion: v.id, toVersion: vNew, note: u.note ?? null })]);
    log.log(`${P} update "${u.id}" applied to "${m.page.slug}": version ${v.id} → ${vNew}, published.`);
    out.push({ id: u.id, status: 'published', versionId: vNew });
  }
  return out;
}

// Start-up: every packaged page, one at a time; a failure is logged and never stops the server.
export async function installPackagedPages(pool, config, opts = {}) {
  if (!existsSync(ROOT)) return [];
  const out = [];
  for (const name of readdirSync(ROOT).sort()) {
    const dir = path.join(ROOT, name);
    if (!existsSync(path.join(dir, 'manifest.json'))) continue;
    out.push(await installPackagedPage(pool, config, dir, opts).catch((err) => { (opts.log ?? console).error(`${P} ${name} failed: ${err.message}`); return { status: 'error', error: err.message }; }));
    await applyPackagedUpdates(pool, config, dir, opts).catch((err) => (opts.log ?? console).error(`${P} ${name} update failed: ${err.message}`));
  }
  return out;
}
