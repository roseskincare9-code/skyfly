// Read-only audit of the AI Media Buyer in production (run on a restored copy of a fresh backup, like the
// pixel audit): connected Meta ad accounts per business (never tokens: only how they were connected, status,
// expiry and the last health check), Facebook Login grants, plans, builds, launches and approved actions.
//   AUDIT_DATABASE_URL=postgres://… node scripts/media-buyer-audit.mjs
import pg from 'pg';

const client = new pg.Client({ connectionString: process.env.AUDIT_DATABASE_URL });
await client.connect();
await client.query('BEGIN TRANSACTION READ ONLY');
const q = async (sql, a = []) => (await client.query(sql, a)).rows;
const day = (d) => (d ? new Date(d).toISOString().slice(0, 16).replace('T', ' ') : '—');

const conns = await q(`SELECT c.*, b.name AS business, b.slug FROM ad_connections c JOIN businesses b ON b.id = c.business_id ORDER BY c.business_id, c.id`);
console.log(`\n== Meta ad accounts connected: ${conns.length}`);
for (const c of conns) {
  const h = c.health ?? {};
  const expired = c.token_expires_at && new Date(c.token_expires_at) < new Date();
  console.log(`#${c.business_id} ${c.business} · act_${c.ad_account_id} "${c.ad_account_name ?? ''}" ${c.currency ?? ''} · ${c.selected ? 'SELECTED · ' : ''}status ${c.status} · via ${c.connected_via} · token ${c.token_hint ?? ''} expires ${c.token_expires_at ? day(c.token_expires_at) + (expired ? ' (EXPIRED)' : '') : 'never (system user)'} · verified ${day(c.verified_at)}${c.last_error ? ` · last error: ${String(c.last_error).slice(0, 160)}` : ''}`);
  console.log(`    page ${c.page_id ?? '—'} "${c.page_name ?? ''}" · pixel ${c.pixel_id ?? '—'} "${c.pixel_name ?? ''}"`);
  if (c.health) {
    console.log(`    health ${day(c.health_checked_at)}: ok=${h.ok} account=${h.account?.status ?? '?'} tz=${h.account?.timezone ?? '?'} min_daily=${h.account?.min_daily_budget ?? '?'}`
      + ` · permissions ${h.permissions ? Object.entries(h.permissions).map(([k, v]) => `${k}:${v}`).join(',') : 'not reported (system user token)'}`
      + ` · pages ${Array.isArray(h.pages) ? h.pages.map((p) => `${p.id}${p.instagram ? '+IG' : ''}`).join(',') || 'none' : 'error'}`
      + ` · pixels ${Array.isArray(h.pixels) ? h.pixels.map((p) => `${p.id}${p.last_fired_time ? '(fired)' : '(never fired)'}`).join(',') || 'none' : 'error'}`
      + ` · capabilities ${h.capabilities ? Object.entries(h.capabilities).map(([k, v]) => `${k}:${v}`).join(',') : '?'}${h.error ? ` · error: ${String(h.error).slice(0, 160)}` : ''}`);
  }
}
const grants = await q('SELECT business_id, count(*)::int AS n, max(created_at) AS last FROM meta_oauth_grants GROUP BY business_id').catch(() => []);
console.log(`\n== Facebook Login grants waiting (30-minute lifetime): ${grants.length ? grants.map((g) => `#${g.business_id}: ${g.n} (last ${day(g.last)})`).join('; ') : 'none'}`);
const profiles = await q('SELECT p.business_id, b.name FROM ad_profiles p JOIN businesses b ON b.id = p.business_id ORDER BY 1');
console.log(`\n== Media Buyer business profiles: ${profiles.map((p) => `#${p.business_id} ${p.name}`).join('; ') || 'none'}`);
const items = await q('SELECT business_id, kind, status, count(*)::int AS n, max(created_at) AS last FROM ad_items GROUP BY 1, 2, 3 ORDER BY 1, 2, 3');
console.log(`\n== Media Buyer items (analyses, plans, actions) by business, kind and status:`);
for (const i of items) console.log(`  #${i.business_id} ${i.kind} ${i.status}: ${i.n} (last ${day(i.last)})`);
const builds = await q('SELECT id, business_id, ad_account_id, status, daily_budget_minor, created_at, launched_at, error, launch_result FROM ad_builds ORDER BY id');
console.log(`\n== Campaign builds in Meta: ${builds.length}`);
for (const b of builds) {
  const v = b.launch_result?.verify ?? b.launch_result?.after ?? [];
  console.log(`  build ${b.id} #${b.business_id} act_${b.ad_account_id} · ${b.status} · daily ${Number(b.daily_budget_minor) / 100} · created ${day(b.created_at)}${b.launched_at ? ` · launched ${day(b.launched_at)}` : ''}${b.error ? ` · error: ${String(b.error).slice(0, 200)}` : ''}`
    + (v.length ? ` · read back: ${v.map((x) => `${x.key}=${x.effective_status ?? x.status ?? x.error}`).join(', ')}` : ''));
}
const actions = await q("SELECT business_id, operation || ' ' || outcome AS action, count(*)::int AS n, max(created_at) AS last FROM ad_action_log GROUP BY 1, 2 ORDER BY 1, 2").catch((e) => [{ business_id: '?', action: `unavailable: ${e.message}`, n: 0 }]);
console.log(`\n== Action log (pause / daily budget, approved): ${actions.length ? '' : 'none'}`);
for (const a of actions) console.log(`  #${a.business_id} ${a.action}: ${a.n} (last ${day(a.last)})`);
await client.query('ROLLBACK');
await client.end();
