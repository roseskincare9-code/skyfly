// Installs landing pages supplied by a business owner and shipped with Skyfly (landing-pages/install/<name>/:
// manifest.json + the page's files) into exactly the business named in the manifest, through Skyfly's own
// import, version, server checks and publish steps.
//
// Safety: the business must match BOTH the manifest's ID and its address name (slug); nothing happens if
// the page already exists (an owner's later changes are never overwritten); existing products are never
// changed (only missing ones are added); no other business is touched. Every step is logged and audited.
import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { importFiles } from '../hosting/importer.js';
import { saveVersion, readFile } from '../hosting/storage.js';
import { deriveVersion } from '../hosting/connect.js';
import { validateVersion, publishVersion } from '../hosting/validate.js';
import { parseConfig as parseTransferConfig } from './bankTransfer.js';
import { hubBusinessId } from './paystackOrders.js';
import { SELAR_URL_RE } from './leads.js';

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
  // "hub": "scaleforge" = ScaleForge Business Hub, found by its own creation record (its ID differs between
  // databases); its address name must still match the manifest's, as for a business named by ID.
  if (m.business.hub === 'scaleforge') m.business.id = await hubBusinessId(pool);
  const { rows: [b] } = m.business.id ? await pool.query('SELECT id, slug, name, currency, max_landing_pages FROM businesses WHERE id = $1', [m.business.id]) : { rows: [] };
  if (!b || b.slug !== m.business.slug) {
    log.log(`${P} "${m.page.slug}" skipped: business #${m.business.id} "${m.business.slug}" not found (found ${b ? `"${b.slug}"` : 'none'}). Nothing changed.`);
    return { status: 'skipped_business' };
  }
  const { rows: [existing] } = await pool.query('SELECT id, business_id, status, published_version_id FROM landing_pages WHERE slug = $1', [m.page.slug]);
  if (existing) {
    if (Number(existing.business_id) === Number(b.id)) await applyPackagedCheckoutLinks(pool, m, b, log);
    // An update shipped with the page (manifest "update") is applied only to this business's own page, only while
    // the published version is still the packaged one (every text it changes is found exactly once), and once.
    if (m.update && Number(existing.business_id) === Number(b.id) && existing.published_version_id) {
      const { rows: [owner] } = await pool.query("SELECT user_id FROM business_members WHERE business_id = $1 AND role = 'owner' ORDER BY user_id LIMIT 1", [b.id]);
      const u = await applyPackagedUpdate(pool, config, m, existing.id, owner?.user_id ?? null, log, dir);
      if (u.status === 'updated') return { status: 'updated', pageId: existing.id, versionId: u.versionId };
    }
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
    // "catalog": more products of the business that are not on this page (e.g. other trainings sold later).
    for (const p of [...m.products, ...(m.upsell ? [m.upsell] : []), ...(m.catalog ?? [])]) {
      const { rows: [row] } = await client.query(
        `INSERT INTO products (business_id, code, name, price_minor, compare_at_price_minor, description, sort_order, currency, image_url)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) ON CONFLICT (business_id, code) DO NOTHING RETURNING id`,
        [b.id, p.code, p.name, Math.round(p.price * 100), p.compareAt ? Math.round(p.compareAt * 100) : null, p.description ?? null, p.sortOrder ?? 0, own(p.currency ?? m.page.currency), p.imageUrl ?? null]);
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
    // Training / online product page: no delivery address, customers enrolled when payment is confirmed.
    if (m.page.digital) await client.query('UPDATE landing_pages SET digital = true WHERE id = $1', [pageId]);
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
  if (m.update) await applyPackagedUpdate(pool, config, m, pageId, userId, log, dir);
  await applyPackagedCheckoutLinks(pool, m, b, log);
  const url = config.pagesBaseUrl ? `${config.pagesBaseUrl}/${m.page.slug}/` : `${config.publicBaseUrl}/p/${m.page.slug}/`;
  log.log(`${P} "${m.page.slug}" installed and published in business #${b.id} "${b.name}" (page ${pageId}, original version ${v1}, connected version ${v2}, products ${Object.keys(ids).join(', ')}, ${upload.files.length} files): ${url}`);
  return { status: 'published', pageId, versions: [v1, v2], url };
}

// The owner's Selar checkout links shipped with a page (manifest "checkoutLinks": { id, links: { <product code>: url } }).
// Each link is set once (recorded in the audit log), only on this business's product with that code, only while the
// product has no Selar link and only at the price the manifest names: a link the owner later changes or removes in
// Products is never put back.
export async function applyPackagedCheckoutLinks(pool, m, b, log = console) {
  const c = m.checkoutLinks;
  if (!c?.id || !/^[a-z0-9-]{1,40}$/.test(c.id) || !c.links || typeof c.links !== 'object') return [];
  const out = [];
  for (const [code, link] of Object.entries(c.links)) {
    const url = String(link?.url ?? '');
    if (!SELAR_URL_RE.test(url) || !Number.isFinite(Number(link?.price))) { out.push({ code, status: 'invalid' }); continue; }
    const { rows: [done] } = await pool.query(
      "SELECT 1 FROM audit_log WHERE business_id = $1 AND action = 'product.packaged_checkout_link' AND details->>'id' = $2 AND details->>'code' = $3 LIMIT 1", [b.id, c.id, code]);
    if (done) { out.push({ code, status: 'already_applied' }); continue; }
    const { rows: [p] } = await pool.query(
      `UPDATE products SET external_checkout_url = $3, updated_at = now()
        WHERE business_id = $1 AND code = $2 AND external_checkout_url IS NULL AND price_minor = $4 RETURNING id`, [b.id, code, url, Math.round(Number(link.price) * 100)]);
    await pool.query("INSERT INTO audit_log (business_id, action, entity_type, entity_id, details) VALUES ($1, 'product.packaged_checkout_link', 'product', $2, $3)",
      [b.id, p ? String(p.id) : null, JSON.stringify({ id: c.id, code, url, set: Boolean(p) })]);
    log.log(`${P} "${m.page.slug}" Selar checkout for product "${code}": ${p ? `set to ${url}` : 'NOT set (the product already has a link, has another price or does not exist); nothing changed'}.`);
    out.push({ code, status: p ? 'set' : 'skipped' });
  }
  return out;
}

// Applies the manifest's "update" to the page's published version as a new version, then publishes it after the
// usual server checks. Two kinds: "edits" (exact text replacements, each found exactly once), or "fromSha256" + "file"
// (the packaged page file, with its connection steps, replaces a published page that is byte-for-byte one of the
// listed earlier packaged versions). Skipped, with nothing changed, when it was already applied (its marker is in the
// page) or when the owner has changed the page (their edits are never overwritten).
export async function applyPackagedUpdate(pool, config, m, pageId, userId, log = console, dir = null) {
  // "update" may be one update or a list, applied in order (each once: its marker is then in the page).
  const list = Array.isArray(m.update) ? m.update : m.update ? [m.update] : [];
  let last = { status: 'none' }; let applied = null;
  for (const u of list) {
    last = await applyOneUpdate(pool, config, m, u, pageId, userId, log, dir);
    if (last.status === 'updated') applied = last;
  }
  return applied ?? last;
}

async function applyOneUpdate(pool, config, m, u, pageId, userId, log, dir) {
  const byEdits = Array.isArray(u?.edits) && u.edits.length > 0;
  const byFile = Array.isArray(u?.fromSha256) && u.fromSha256.length > 0 && typeof u.file === 'string' && /^[a-z0-9._-]+\.html$/i.test(u.file) && dir;
  if (!u?.id || !/^[a-z0-9-]{1,40}$/.test(u.id) || (!byEdits && !byFile)) return { status: 'none' };
  const { rows: [page] } = await pool.query('SELECT * FROM landing_pages WHERE id = $1', [pageId]);
  if (!page?.published_version_id) return { status: 'not_published' };
  const { rows: [v] } = await pool.query('SELECT id, entry_path, landing_page_id AS page_id FROM page_versions WHERE id = $1', [page.published_version_id]);
  const html = (await readFile(pool, v.id, v.entry_path)).data.toString('utf8');
  const marker = `<!-- skyfly-update:${u.id} -->`;
  if (html.includes(marker)) return { status: 'up_to_date' };
  let next;
  if (byFile) {
    const sha = createHash('sha256').update(html).digest('hex');
    if (!u.fromSha256.includes(sha)) {
      log.log(`${P} "${m.page.slug}" update ${u.id} NOT applied: the published page is not an earlier packaged version (it was changed). The owner's version is kept; nothing changed.`);
      return { status: 'skipped_changed' };
    }
    next = applyConnect(readFileSync(path.join(dir, u.file), 'utf8'), m.connect ?? []);
    if (!next.includes(marker)) next = next.replace('</body>', `${marker}\n</body>`);
  } else {
    const missing = u.edits.filter((e) => html.split(e.find).length !== 2);
    if (missing.length || html.split('</body>').length !== 2) {
      log.log(`${P} "${m.page.slug}" update ${u.id} NOT applied: the published page was changed (${missing.length} of ${u.edits.length} texts not found exactly once). The owner's version is kept; nothing changed.`);
      return { status: 'skipped_changed' };
    }
    next = applyConnect(html, u.edits).replace('</body>', `${marker}\n</body>`);
  }
  const versionId = await deriveVersion(pool, v, next, new Map(), `Skyfly update ${u.id}: ${String(u.label ?? '').slice(0, 120)}`, userId);
  const validation = await validateVersion(pool, config, page, versionId);
  if (validation.blocked) {
    const why = validation.checks.filter((c) => c.status === 'BLOCKED').map((c) => `${c.label}: ${c.message}`).join(' • ');
    log.log(`${P} "${m.page.slug}" update ${u.id} saved as version ${versionId} but NOT published: ${why}`);
    return { status: 'blocked', versionId };
  }
  await publishVersion(pool, page, versionId);
  await pool.query("INSERT INTO audit_log (business_id, user_id, action, entity_type, entity_id, details) VALUES ($1, $2, 'page.published', 'landing_page', $3, $4)",
    [page.business_id, userId, String(pageId), JSON.stringify({ versionId, packaged: true, update: u.id, from: v.id })]);
  log.log(`${P} "${m.page.slug}" update ${u.id} published (version ${versionId}, from ${v.id}).`);
  return { status: 'updated', versionId };
}

// Later changes shipped for a packaged page (manifest "updates"), each applied once, in order. An update is a new
// version made from the page's CURRENTLY PUBLISHED version with exact text edits (each text must occur exactly once,
// so a page the owner has changed since is never overwritten: the update is then skipped and logged), plus optional
// page settings (bankTransfer). The new version passes Skyfly's usual checks before it is published; the settings
// and the publish are saved together. Recorded in the audit log ("page.packaged_update"), so it never runs twice.
export async function applyPackagedUpdates(pool, config, dir, { log = console } = {}) {
  const m = JSON.parse(readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
  const out = [];
  if (!Array.isArray(m.updates) || !m.updates.length) return out;
  const { rows: [b] } = await pool.query('SELECT id, slug FROM businesses WHERE id = $1', [m.business.id]);
  if (!b || b.slug !== m.business.slug) return out;
  const { rows: [owner] } = await pool.query("SELECT user_id FROM business_members WHERE business_id = $1 AND role = 'owner' ORDER BY user_id LIMIT 1", [b.id]);
  const userId = owner?.user_id ?? null;
  for (const u of m.updates) {
    const { rows: [page] } = await pool.query('SELECT * FROM landing_pages WHERE slug = $1 AND business_id = $2', [m.page.slug, b.id]);
    if (!page) { out.push({ id: u.id, status: 'no_page' }); continue; }
    const { rows: [done] } = await pool.query(
      "SELECT 1 FROM audit_log WHERE business_id = $1 AND action = 'page.packaged_update' AND entity_id = $2 AND details->>'update' = $3 LIMIT 1", [b.id, String(page.id), u.id]);
    if (done) { out.push({ id: u.id, status: 'already_applied' }); continue; }
    const skip = (why) => { log.log(`${P} "${m.page.slug}" update "${u.id}" NOT applied: ${why}. Nothing changed.`); out.push({ id: u.id, status: 'skipped', why }); };
    if (!page.published_version_id) { skip('the page is not published'); continue; }
    const { rows: [v] } = await pool.query('SELECT id, entry_path, landing_page_id AS page_id FROM page_versions WHERE id = $1 AND landing_page_id = $2', [page.published_version_id, page.id]);
    const entry = v ? await readFile(pool, v.id, v.entry_path) : null;
    if (!entry) { skip('the published version could not be read'); continue; }
    let html;
    try { html = applyConnect(entry.data.toString('utf8'), u.edits ?? []); } catch (err) { skip(`the published page has changed since it was installed (${err.message})`); continue; }
    let transfer = null;
    if (u.bankTransfer) {
      transfer = parseTransferConfig(u.bankTransfer);
      if (!transfer) { skip('the bank transfer settings are incomplete'); continue; }
      const { rows: codes } = await pool.query(
        'SELECT p.code FROM landing_page_products lpp JOIN products p ON p.id = lpp.product_id WHERE lpp.landing_page_id = $1 AND p.business_id = $2', [page.id, b.id]);
      const missing = transfer.products.filter((c) => !codes.some((r) => r.code === c));
      if (missing.length) { skip(`products not on the page: ${missing.join(', ')}`); continue; }
    }
    const versionId = await deriveVersion(pool, v, html, new Map(), String(u.label ?? u.id), userId);
    const validation = await validateVersion(pool, config, page, versionId);
    if (validation.blocked) {
      skip(`the new version ${versionId} did not pass the checks: ${validation.checks.filter((c) => c.status === 'BLOCKED').map((c) => `${c.label}: ${c.message}`).join(' • ')}`);
      continue;
    }
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      if (u.bankTransfer) await client.query('UPDATE landing_pages SET bank_transfer = $2, updated_at = now() WHERE id = $1 AND business_id = $3', [page.id, JSON.stringify(transfer), b.id]);
      await publishVersion(client, page, versionId);
      await client.query("INSERT INTO audit_log (business_id, user_id, action, entity_type, entity_id, details) VALUES ($1, $2, 'page.packaged_update', 'landing_page', $3, $4)",
        [b.id, userId, String(page.id), JSON.stringify({ update: u.id, from: page.published_version_id, to: versionId, bankTransfer: Boolean(u.bankTransfer) })]);
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally { client.release(); }
    log.log(`${P} "${m.page.slug}" update "${u.id}" applied in business #${b.id}: version ${page.published_version_id} → ${versionId} published${u.bankTransfer ? ', bank transfer settings saved' : ''}.`);
    out.push({ id: u.id, status: 'applied', versionId });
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
    const r = await installPackagedPage(pool, config, dir, opts).catch((err) => { (opts.log ?? console).error(`${P} ${name} failed: ${err.message}`); return { status: 'error', error: err.message }; });
    r.updates = await applyPackagedUpdates(pool, config, dir, opts).catch((err) => { (opts.log ?? console).error(`${P} ${name} updates failed: ${err.message}`); return [{ status: 'error', error: err.message }]; });
    out.push(r);
  }
  return out;
}
