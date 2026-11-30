// Read-only audit of every tracking ID in production: which business owns it, which of that business's
// landing pages it tracks (all pages or chosen ones), its events, whether a server token is saved (yes/no
// only, never the token), and which pixel IDs each published page loads in its own HTML.
// Runs in GitHub Actions on a restored copy of a fresh backup (AUDIT_DATABASE_URL; the production database
// only accepts connections from inside Render), or with RENDER_API_KEY. READ ONLY transaction; changes nothing.
import pg from 'pg';

const RENDER = 'https://api.render.com/v1';
const api = async (path) => {
  const res = await fetch(`${RENDER}${path}`, { headers: { Authorization: `Bearer ${process.env.RENDER_API_KEY}`, Accept: 'application/json' }, signal: AbortSignal.timeout(30000) });
  return { status: res.status, json: await res.json().catch(() => null) };
};
// AUDIT_DATABASE_URL: a local test database instead (used to check this script; production uses Render).
async function connection() {
  if (process.env.AUDIT_DATABASE_URL) return process.env.AUDIT_DATABASE_URL;
  const owners = ((await api('/owners?limit=20')).json || []).map((o) => o.owner ?? o);
  let db = null;
  for (const o of owners) {
    const list = ((await api(`/postgres?ownerId=${encodeURIComponent(o.id)}&limit=100`)).json || []).map((x) => x.postgres ?? x);
    db ||= list.find((x) => x.name === 'skyfly-db');
  }
  if (!db) { console.log('skyfly-db not found'); process.exit(1); }
  const conn = (await api(`/postgres/${db.id}/connection-info`)).json?.externalConnectionString;
  if (!conn) { console.log('connection info not available'); process.exit(1); }
  return conn;
}
const conn = await connection();
const local = Boolean(process.env.AUDIT_DATABASE_URL);
if (!local) console.log(`::add-mask::${conn}`);
const client = new pg.Client({ connectionString: conn, ssl: local ? false : { rejectUnauthorized: false } });
await client.connect();
await client.query('BEGIN TRANSACTION READ ONLY');
const q = async (sql, args = []) => (await client.query(sql, args)).rows;

const businesses = await q('SELECT id, name, slug, currency, subscription_status FROM businesses ORDER BY id');
const pages = await q(`SELECT id, business_id, name, slug, status, currency, purchase_on_payment, published_version_id, pixel_allowlist,
                              (SELECT count(*)::int FROM orders o WHERE o.landing_page_id = lp.id) AS orders
                         FROM landing_pages lp ORDER BY business_id, id`);
const pixels = await q(`SELECT tp.id, tp.business_id, tp.platform, tp.name, tp.pixel_id, tp.enabled, tp.all_pages, tp.events,
                               tp.server_purchase, (tp.access_token_enc IS NOT NULL) AS has_token, tp.test_event_code IS NOT NULL AS has_test_code,
                               tp.browser_seen_at, tp.browser_seen_page, tp.server_verified_at, tp.created_at, tp.legacy_ref,
                               coalesce((SELECT array_agg(pp.landing_page_id ORDER BY pp.landing_page_id) FROM tracking_pixel_pages pp WHERE pp.tracking_pixel_id = tp.id), '{}') AS pages,
                               (SELECT count(*)::int FROM conversion_events ce JOIN orders o ON o.id = ce.order_id
                                 WHERE o.business_id = tp.business_id AND ce.provider = tp.platform AND ce.pixel_id = tp.pixel_id AND ce.status = 'sent') AS server_events
                          FROM tracking_pixels tp ORDER BY tp.business_id, tp.id`);
// Pixel IDs written into each published page's own HTML (fbq('init', …), ttq.load(…), twq('config', …)).
const html = await q(`SELECT lp.id AS page_id, pf.path, convert_from(b.data, 'UTF8') AS text
                        FROM landing_pages lp JOIN page_versions v ON v.id = lp.published_version_id
                        JOIN page_files pf ON pf.version_id = v.id JOIN page_blobs b ON b.sha256 = pf.sha256
                       WHERE pf.content_type LIKE 'text/html%' OR pf.path ~* '\\.(html?|js)$'`);
const inline = {};
for (const f of html) {
  const ids = [...f.text.matchAll(/fbq\(\s*['"]init['"]\s*,\s*['"](\d{10,20})['"]/g)].map((m) => `meta:${m[1]}`)
    .concat([...f.text.matchAll(/ttq\.load\(\s*['"]([A-Z0-9]{10,40})['"]/g)].map((m) => `tiktok:${m[1]}`))
    .concat([...f.text.matchAll(/twq\(\s*['"]config['"]\s*,\s*['"]([a-z0-9]{4,12})['"]/g)].map((m) => `x:${m[1]}`));
  if (ids.length) (inline[f.page_id] ??= new Set()) && ids.forEach((i) => inline[f.page_id].add(`${i} (${f.path})`));
}
// Connected ad accounts (ids and the pixel Meta reported only; never tokens).
const accounts = await q('SELECT business_id, ad_account_id, ad_account_name, pixel_id, status FROM ad_connections ORDER BY business_id, ad_account_id').catch(() => []);
const failedEvents = await q(`SELECT o.business_id, ce.provider, ce.pixel_id, count(*)::int AS n FROM conversion_events ce JOIN orders o ON o.id = ce.order_id
                               WHERE ce.status = 'failed' GROUP BY 1, 2, 3`).catch(() => []);
const legacy = {
  pixel_settings: await q('SELECT business_id, landing_page_id, provider, pixel_id, enabled FROM pixel_settings ORDER BY business_id').catch(() => []),
  additional_pixels: await q('SELECT * FROM additional_pixels ORDER BY 1').catch(() => []),
};
await client.query('ROLLBACK');
await client.end();

const bName = (id) => { const b = businesses.find((x) => x.id === id); return b ? `#${b.id} ${b.name} (${b.slug}, ${b.currency})` : `#${id}`; };
const pName = (id) => { const p = pages.find((x) => Number(x.id) === Number(id)); return p ? `page ${p.id} "${p.name}" /p/${p.slug}/` : `page ${id}`; };
const day = (d) => (d ? new Date(d).toISOString().slice(0, 16).replace('T', ' ') : '—');

console.log(`\n== ${pixels.length} tracking IDs in ${businesses.length} businesses`);
for (const b of businesses) {
  const mine = pixels.filter((p) => Number(p.business_id) === Number(b.id));
  const bp = pages.filter((p) => Number(p.business_id) === Number(b.id));
  if (!mine.length && !bp.length) continue;
  console.log(`\n### ${bName(b.id)} — ${bp.length} pages, ${mine.length} tracking IDs`);
  for (const p of bp) {
    const limit = p.pixel_allowlist ? ` · limited to: ${p.pixel_allowlist.map((id) => { const t = mine.find((x) => Number(x.id) === Number(id)); return t ? `${t.platform}:${t.pixel_id}` : `#${id}`; }).join(', ')}` : '';
    console.log(`  page ${p.id} "${p.name}" /p/${p.slug}/ · ${p.status}${p.published_version_id ? ', published' : ''} · ${p.currency || b.currency} · purchase_on_payment=${p.purchase_on_payment} · ${p.orders} orders${limit}${inline[p.id] ? ` · IDs in its own HTML: ${[...inline[p.id]].join(', ')}` : ''}`);
    // Flags: page HTML loads an ID the business does not have in Tracking (hardcoded / outdated).
    for (const id of inline[p.id] ?? []) {
      const [plat, pid] = id.split(' ')[0].split(':');
      if (!mine.some((t) => t.platform === plat && t.pixel_id === pid)) console.log(`    ! FLAG page ${p.id}: its HTML loads ${plat}:${pid}, which is not in this business's Tracking & Pixels (hardcoded / outdated)`);
    }
    if (p.status === 'active' && p.published_version_id && !mine.some((t) => t.enabled && (t.all_pages || t.pages.map(Number).includes(Number(p.id))) && (!p.pixel_allowlist || p.pixel_allowlist.map(Number).includes(Number(t.id))))) console.log(`    ! FLAG page ${p.id}: published but no enabled tracking ID reaches it`);
  }
  for (const a of accounts.filter((x) => Number(x.business_id) === Number(b.id))) {
    console.log(`  ad account ${a.ad_account_id} "${a.ad_account_name ?? ''}" · ${a.status} · pixel ${a.pixel_id ?? 'none'}${a.pixel_id ? (mine.some((t) => t.pixel_id === a.pixel_id) ? ' (in Tracking)' : ' (NOT in Tracking yet)') : ''}`);
  }
  for (const f of failedEvents.filter((x) => Number(x.business_id) === Number(b.id))) console.log(`    ! FLAG ${f.provider}:${f.pixel_id}: ${f.n} failed server event(s) waiting for a retry`);
  for (const t of mine) {
    const scope = t.all_pages ? `ALL ${bp.length} pages of this business` : (t.pages.length ? t.pages.map(pName).join('; ') : 'no page');
    if (t.enabled && t.events.includes('Purchase') && !t.has_token && t.platform !== 'x') console.log(`    · ${t.platform}:${t.pixel_id}: no server token (server-side Purchase off)`);
    console.log(`  [${t.id}] ${t.platform} ${t.pixel_id} "${t.name}" · ${t.enabled ? 'on' : 'OFF'} · ${scope} · events ${t.events.join(',')} · server Purchase ${t.server_purchase ? 'on' : 'off'}, token ${t.has_token ? 'saved' : 'none'} · server events ${t.server_events ?? '?'} · browser seen ${day(t.browser_seen_at)} ${t.browser_seen_page ?? ''} · server verified ${day(t.server_verified_at)} · added ${day(t.created_at)}${t.legacy_ref ? ` · from ${t.legacy_ref}` : ''}`);
  }
}
const shared = {};
for (const t of pixels) (shared[`${t.platform}:${t.pixel_id}`] ??= new Set()).add(Number(t.business_id));
const multi = Object.entries(shared).filter(([, s]) => s.size > 1);
console.log(`\n== Same ID in more than one business: ${multi.length ? multi.map(([k, s]) => `${k} in ${[...s].map(bName).join(' + ')}`).join('; ') : 'none'}`);
console.log(`\n== Old pixel tables (not read by Skyfly since tracking_pixels): pixel_settings ${legacy.pixel_settings.length} rows, additional_pixels ${legacy.additional_pixels.length} rows`);
for (const r of legacy.pixel_settings) console.log(`  pixel_settings: ${bName(Number(r.business_id))} page ${r.landing_page_id ?? 'all'} ${r.provider} ${r.pixel_id} ${r.enabled ? 'on' : 'off'}`);
for (const r of legacy.additional_pixels) console.log(`  additional_pixels: ${bName(Number(r.business_id))} ${r.provider ?? r.platform ?? ''} ${r.pixel_id ?? ''}`);
