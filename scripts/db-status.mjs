// Read-only report on the production database: Render plan, creation and expiry dates,
// backups/exports, and row counts (counts only, never customer data). Runs in GitHub
// Actions with RENDER_API_KEY. Connects in a READ ONLY transaction; changes nothing.
import pg from 'pg';
import { promises as dns } from 'node:dns';
import { rdapLookup } from '../src/services/platformDomains.js';

const RENDER = 'https://api.render.com/v1';
const api = async (path) => {
  const res = await fetch(`${RENDER}${path}`, { headers: { Authorization: `Bearer ${process.env.RENDER_API_KEY}`, Accept: 'application/json' }, signal: AbortSignal.timeout(30000) });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: res.status, json, text: text.slice(0, 300) };
};
const line = (k, v) => console.log(`${k.padEnd(34)} ${v}`);

const owners = ((await api('/owners?limit=20')).json || []).map((o) => o.owner ?? o);
let db = null;
for (const o of owners) {
  const list = ((await api(`/postgres?ownerId=${encodeURIComponent(o.id)}&limit=100`)).json || []).map((x) => x.postgres ?? x);
  db ||= list.find((x) => x.name === 'skyfly-db');
}
if (!db) { console.log('skyfly-db not found'); process.exit(1); }

// The web service's plan (instance size) and instance count: what the capacity numbers apply to.
let webService = null;
for (const o of owners) {
  const services = ((await api(`/services?ownerId=${encodeURIComponent(o.id)}&limit=100`)).json || []).map((x) => x.service ?? x);
  for (const svc of services.filter((x) => x.name === 'skyfly')) {
    const d = svc.serviceDetails ?? {};
    console.log('== Render web service (skyfly)');
    line('plan', JSON.stringify(d.plan ?? svc.plan ?? 'unknown'));
    line('instances', JSON.stringify(d.numInstances ?? 'unknown'));
    line('region', JSON.stringify(d.region ?? 'unknown'));
    line('suspended', JSON.stringify(svc.suspended ?? 'unknown'));
    webService = svc;
  }
}

// Render's own measurements (read-only): what the plan decision is based on.
const metric = async (name, resource, extra = '', hours = 168, step = 3600) => {
  const end = new Date(); const start = new Date(end - hours * 3600e3);
  const r = await api(`/metrics/${name}?resource=${encodeURIComponent(resource)}&startTime=${start.toISOString()}&endTime=${end.toISOString()}&resolutionSeconds=${step}${extra}`);
  if (r.status !== 200 || !Array.isArray(r.json)) return { status: r.status, text: r.text?.slice(0, 120) };
  const values = r.json.flatMap((series) => (series.values || []).map((v) => Number(v.value))).filter((v) => Number.isFinite(v));
  if (!values.length) return { status: 200, empty: true };
  return { status: 200, n: values.length, max: Math.max(...values), avg: values.reduce((a, b) => a + b, 0) / values.length };
};
const show = (label, m, fmt = (v) => v.toFixed(3)) => line(label, m.n ? `max ${fmt(m.max)}, average ${fmt(m.avg)} (${m.n} hourly points, last 7 days)` : m.empty ? 'no data' : `HTTP ${m.status} ${m.text ?? ''}`);

// The platform domain (read-only): the registry's record, public DNS, and Render's custom domains.
const domain = (process.env.PLATFORM_DOMAIN_CHECK || 'getskyfly.com').toLowerCase();
console.log(`\n== Domain ${domain}`);
try {
  const r = await rdapLookup(domain);
  if (!r.registered) line('registry (RDAP)', 'NOT REGISTERED: the .com registry has no record of this domain');
  else {
    line('registry (RDAP)', 'registered');
    line('registrar', r.registrar ?? 'unknown');
    line('registered on', r.registeredAt ?? 'unknown');
    line('expires', r.expiresAt ?? 'unknown');
    line('status codes', r.statuses.join(', ') || 'none');
  }
} catch (err) { line('registry (RDAP)', `check failed: ${err.message}`); }
for (const host of [domain, `www.${domain}`]) {
  const out = [];
  for (const [type, fn] of [['NS', dns.resolveNs], ['A', dns.resolve4], ['AAAA', dns.resolve6], ['CNAME', dns.resolveCname]]) {
    if (type === 'NS' && host !== domain) continue;
    const v = await fn.call(dns, host).catch((e) => (e.code === 'ENODATA' || e.code === 'ENOTFOUND' ? [] : [`error ${e.code}`]));
    if (v.length) out.push(`${type} ${v.join(', ')}`);
  }
  line(`DNS ${host}`, out.join('; ') || 'no records');
}
if (webService) {
  const cd = await api(`/services/${webService.id}/custom-domains?limit=20`);
  const list = (Array.isArray(cd.json) ? cd.json : []).map((x) => x.customDomain ?? x);
  if (cd.status !== 200) line('Render custom domains', `HTTP ${cd.status}`);
  else if (!list.length) line('Render custom domains', 'none (the service answers only on its onrender.com address)');
  for (const c of list) line(`Render custom domain`, `${c.name}: ${c.verificationStatus ?? '?'}${c.domainType ? ` (${c.domainType})` : ''}${c.redirectForName ? `, redirects to ${c.redirectForName}` : ''}`);
}

const detail = (await api(`/postgres/${db.id}`)).json ?? db;
console.log('== Render database (skyfly-db)');
for (const k of ['name', 'plan', 'status', 'region', 'version', 'createdAt', 'updatedAt', 'expiresAt', 'diskSizeGB', 'highAvailabilityEnabled', 'databaseName', 'suspended', 'role']) {
  if (detail[k] !== undefined) line(k, JSON.stringify(detail[k]));
}
if (Array.isArray(detail.ipAllowList)) line('external access (IP allow list)', detail.ipAllowList.length ? detail.ipAllowList.map((x) => x.cidrBlock).join(', ') : 'none: outside connections are blocked (only the Render service can connect)');
const shown = new Set(['name', 'plan', 'status', 'region', 'version', 'createdAt', 'updatedAt', 'expiresAt', 'diskSizeGB', 'highAvailabilityEnabled', 'databaseName', 'suspended', 'role', 'id', 'owner', 'dashboardUrl', 'ipAllowList', 'databaseUser']);
const other = Object.keys(detail).filter((k) => !shown.has(k));
if (other.length) line('other fields (names only)', other.join(', '));
if (detail.createdAt) {
  const created = new Date(detail.createdAt);
  const days = Math.floor((Date.now() - created) / 864e5);
  line('age', `${days} days`);
  if (detail.plan === 'free' && !detail.expiresAt) line('expiry (free plan rule, computed)', `${new Date(created.getTime() + 30 * 864e5).toISOString()} (30 days after creation)`);
}

if (webService) {
  console.log('\n== Measured use (Render metrics, last 7 days)');
  show('web CPU (cores used)', await metric('cpu', webService.id));
  show('web memory (MB)', await metric('memory', webService.id), (v) => (v / 1048576).toFixed(0));
  show('web requests (per hour)', await metric('http-requests', webService.id), (v) => v.toFixed(0));
  // DIAGNOSTIC BRANCH ONLY (not for main): availability detail over 14 days. Counts, response times, event types
  // and timestamps only: no request paths, addresses or log lines (this output is public).
  try {
    const end = new Date(); const start = new Date(end - 14 * 86400e3);
    const q = `resource=${encodeURIComponent(webService.id)}&startTime=${start.toISOString()}&endTime=${end.toISOString()}&resolutionSeconds=3600`;
    const label = (s, f) => (s.labels || []).find((l) => l.field === f)?.value ?? '?';
    const byCode = await api(`/metrics/http-requests?${q}&aggregateBy=statusCode`);
    if (byCode.status === 200 && Array.isArray(byCode.json)) {
      const totals = {}; const bad = [];
      for (const s of byCode.json) {
        const code = String(label(s, 'statusCode'));
        for (const v of s.values || []) { const n = Number(v.value) || 0; totals[code] = (totals[code] || 0) + n; if (/^5/.test(code) && n > 0) bad.push(`${v.timestamp} ${code} x${Math.round(n)}`); }
      }
      line('requests by status code (14 d)', Object.entries(totals).sort().map(([c, n]) => `${c}: ${Math.round(n)}`).join(', ') || 'none');
      line('hours with 5xx answers (14 d)', bad.length ? `${bad.length}: ${bad.sort().slice(-40).join(' | ')}` : 'none');
    } else line('requests by status code', `HTTP ${byCode.status} ${byCode.text?.slice(0, 160)}`);
    for (const qt of ['0.5', '0.95', '0.99']) {
      const r = await api(`/metrics/http-latency?${q}&quantile=${qt}`);
      if (r.status === 200 && Array.isArray(r.json)) {
        const vals = r.json.flatMap((s) => (s.values || []).map((v) => ({ t: v.timestamp, v: Number(v.value) }))).filter((x) => Number.isFinite(x.v));
        const sorted = vals.map((x) => x.v).sort((a, b) => a - b);
        const top = [...vals].sort((a, b) => b.v - a.v).slice(0, 6);
        line(`response time p${Math.round(Number(qt) * 100)} (ms, 14 d)`, vals.length ? `${vals.length} hours; typical hour ${sorted[Math.floor(sorted.length / 2)].toFixed(0)}; worst hours: ${top.map((x) => `${x.t} ${x.v.toFixed(0)}`).join(' | ')}` : 'no data');
      } else line(`response time p${qt}`, `HTTP ${r.status} ${r.text?.slice(0, 160)}`);
    }
    const inst = await api(`/metrics/instance-count?${q}`);
    if (inst.status === 200 && Array.isArray(inst.json)) {
      const vals = inst.json.flatMap((s) => (s.values || []).map((v) => ({ t: v.timestamp, v: Number(v.value) })));
      const zero = vals.filter((x) => x.v < 1);
      line('instance count (14 d)', `${vals.length} hours; hours with 0 instances: ${zero.length}${zero.length ? ' (' + zero.slice(-20).map((x) => x.t).join(', ') + ')' : ''}`);
    } else line('instance count', `HTTP ${inst.status} ${inst.text?.slice(0, 160)}`);
    let events = []; let cursor = '';
    for (let page = 0; page < 5; page += 1) {
      const ev = await api(`/services/${webService.id}/events?limit=100&startTime=${start.toISOString()}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
      if (ev.status !== 200 || !Array.isArray(ev.json)) { line('service events', `HTTP ${ev.status} ${ev.text?.slice(0, 160)}`); break; }
      events.push(...ev.json.map((x) => x.event ?? x)); cursor = ev.json.at(-1)?.cursor; if (ev.json.length < 100 || !cursor) break;
    }
    const counts = {}; for (const e of events) counts[e.type] = (counts[e.type] || 0) + 1;
    line('service events (14 d)', Object.entries(counts).map(([k, n]) => `${k} ${n}`).join(', ') || 'none');
    for (const e of events.sort((a, b) => String(a.timestamp).localeCompare(String(b.timestamp)))) {
      const d = e.details || {}; const why = d.reason ?? d.status ?? d.deployStatus ?? '';
      line('  event', `${e.timestamp} ${e.type}${why !== '' ? ' ' + JSON.stringify(why).slice(0, 140) : ''}${d.deployId ? '' : ''}`);
    }
  } catch (err) { line('availability detail', err.message); }
  const cpu = await metric('cpu', webService.id);
  if (cpu.n) line('hours with the server awake', `${cpu.n} of 168 (the free plan sleeps after 15 idle minutes)`);
  // One timed visit, as the first visitor after a quiet spell would see it.
  const url = (webService.serviceDetails?.url || '').replace(/\/$/, '');
  if (url) {
    const t = Date.now();
    const r = await fetch(`${url}/healthz`, { signal: AbortSignal.timeout(120000) }).catch((e) => ({ status: e.name }));
    line('first request now (/healthz)', `HTTP ${r.status} in ${((Date.now() - t) / 1000).toFixed(1)} s`);
  }
}
show('database connections', await metric('active-connections', db.id), (v) => v.toFixed(0));
show('database CPU (cores used)', await metric('cpu', db.id));
show('database memory (MB)', await metric('memory', db.id), (v) => (v / 1048576).toFixed(0));

console.log('\n== Backups and recovery (Render API)');
// ---- Upgrade preparation (read-only): which database production really uses, and where to upgrade/pay.
console.log('\n== Upgrade preparation (read-only; nothing is changed)');
const ownerOf = owners.find((o) => o.id === (detail.owner?.id ?? db.ownerId ?? detail.ownerId)) ?? null;
line('database id', detail.id ?? db.id);
line('workspace', ownerOf ? `${ownerOf.name} (${ownerOf.type ?? 'workspace'})` : 'unknown');
line('dashboard page', detail.dashboardUrl ?? `https://dashboard.render.com/d/${db.id}`);
line('billing page', 'https://dashboard.render.com/billing (choose the workspace above first)');
line('disk size (GB)', JSON.stringify(detail.diskSizeGB ?? 'not reported'));
// Does the skyfly web service connect to THIS database? Compare host names only (no credentials printed).
try {
  const ci = (await api(`/postgres/${db.id}/connection-info`)).json ?? {};
  const host = (u) => { try { return new URL(u).hostname; } catch { return null; } };
  const internal = host(ci.internalConnectionString); const external = host(ci.externalConnectionString);
  let svcHost = null;
  if (webService) {
    const vars = ((await api(`/services/${webService.id}/env-vars?limit=100`)).json || []).map((x) => x.envVar ?? x);
    const v = vars.find((x) => x.key === 'DATABASE_URL');
    if (v?.value) { console.log(`::add-mask::${v.value}`); svcHost = host(v.value); }
  }
  const same = svcHost && (svcHost === internal || svcHost === external || svcHost.startsWith(`${db.id}`));
  line('production connection', svcHost ? (same ? `the skyfly web service's DATABASE_URL points to skyfly-db (host ${svcHost})` : `MISMATCH: DATABASE_URL host ${svcHost} is not skyfly-db's host (${internal ?? '?'})`) : 'DATABASE_URL not readable');
} catch (err) { line('production connection', `check failed: ${err.message}`); }
line('upgrade keeps data', 'changing the instance type keeps the same database, data and connection string (Render instance-type change)');

for (const [label, path] of [['point-in-time recovery', `/postgres/${db.id}/recovery`], ['exports (logical backups)', `/postgres/${db.id}/export`]]) {
  const r = await api(path);
  line(label, `HTTP ${r.status} ${r.json ? JSON.stringify(r.json).slice(0, 400) : r.text}`);
}

console.log('\n== Data (read-only transaction; counts only)');
const info = await api(`/postgres/${db.id}/connection-info`);
const conn = info.json?.externalConnectionString;
if (!conn) { line('connection info', `HTTP ${info.status} (not available)`); process.exit(0); }
console.log(`::add-mask::${conn}`);
const client = new pg.Client({ connectionString: conn, ssl: { rejectUnauthorized: false } });
try {
  await client.connect();
} catch (err) {
  line('row counts', `not available from outside Render (${err.message}); the database only accepts connections allowed by its IP allow list`);
  process.exit(0);
}
try {
  await client.query('BEGIN TRANSACTION READ ONLY');
  const one = async (sql) => (await client.query(sql)).rows;
  line('database size', (await one('SELECT pg_size_pretty(pg_database_size(current_database())) AS s'))[0].s);
  line('migrations applied', (await one('SELECT string_agg(name, \', \' ORDER BY name) AS m FROM schema_migrations'))[0].m);
  for (const t of ['users', 'businesses', 'business_members', 'products', 'landing_pages', 'orders', 'order_items', 'order_status_history',
    'pixel_settings', 'sheet_connections', 'email_contacts', 'email_automations', 'email_messages', 'audit_log']) {
    try { line(`rows: ${t}`, (await one(`SELECT count(*)::int AS n FROM ${t}`))[0].n); } catch (err) { line(`rows: ${t}`, `n/a (${err.message.slice(0, 60)})`); }
  }
  for (const r of await one(`SELECT b.name, b.subscription_status, count(o.id)::int AS orders,
                                    count(o.id) FILTER (WHERE o.is_test)::int AS test_orders, min(o.created_at)::date AS first, max(o.created_at)::date AS last
                               FROM businesses b LEFT JOIN orders o ON o.business_id = b.id GROUP BY b.id ORDER BY b.id`)) {
    line(`business: ${r.name}`, `${r.subscription_status}; ${r.orders} orders (${r.test_orders} test), ${r.first ?? '-'} .. ${r.last ?? '-'}`);
  }
  for (const r of await one('SELECT sheet_sync_status AS s, count(*)::int AS n FROM orders GROUP BY 1 ORDER BY 1')) line(`sheet copy: ${r.s}`, r.n);
  try {
    for (const r of await one("SELECT table_name FROM information_schema.tables WHERE table_schema = 'backup_before_012' ORDER BY 1")) {
      line(`safety copy: ${r.table_name}`, (await one(`SELECT count(*)::int AS n FROM backup_before_012.${r.table_name}`))[0].n);
    }
  } catch (err) { line('safety copy', err.message.slice(0, 80)); }
  console.log('\n== Landing pages (published = has a public address)');
  for (const r of await one(`SELECT lp.slug, b.slug AS business, lp.status, lp.published_version_id IS NOT NULL AS hosted, lp.test_mode, lp.url IS NOT NULL AS external
                               FROM landing_pages lp JOIN businesses b ON b.id = lp.business_id ORDER BY lp.id`)) {
    const where = r.status === 'active' && r.hosted ? `PUBLISHED at /p/${r.slug}/` : r.hosted ? 'hosted, not published' : r.external ? 'external page (not hosted by Skyfly)' : 'not hosted';
    line(`page: ${r.slug}`, `business ${r.business}; status ${r.status}; ${where}${r.test_mode ? '; test mode' : ''}`);
  }
  // AI Media Buyer (Cloudy) usage across businesses: counts and statuses only (no tokens, no content).
  console.log('\n== AI Media Buyer (counts only)');
  const safe = async (label, sql) => { try { const rows = await one(sql); if (!rows.length) line(label, 0); for (const r of rows) line(`${label}${r.k != null ? `: ${r.k}` : ''}`, r.n); } catch (err) { line(label, `n/a (${err.message.slice(0, 60)})`); } };
  await safe('businesses with a Meta ad account', "SELECT coalesce(connected_via, 'token') || ' / ' || status AS k, count(DISTINCT business_id)::int AS n FROM ad_connections GROUP BY 1 ORDER BY 1");
  await safe('Meta ad accounts connected', "SELECT status AS k, count(*)::int AS n FROM ad_connections GROUP BY 1 ORDER BY 1");
  await safe('Meta tokens expired', 'SELECT count(*)::int AS n FROM ad_connections WHERE token_expires_at <= now()');
  await safe('business profiles filled', 'SELECT count(*)::int AS n FROM ad_profiles');
  await safe('Cloudy messages', "SELECT topic AS k, count(*)::int AS n FROM ad_messages GROUP BY 1 ORDER BY 1");
  await safe('AI items', "SELECT kind || ' / ' || status AS k, count(*)::int AS n FROM ad_items GROUP BY 1 ORDER BY 1");
  await safe('performance analyses', "SELECT engine || ' / ' || status AS k, count(*)::int AS n FROM ad_analyses GROUP BY 1 ORDER BY 1");
  await safe('campaign builds', "SELECT status AS k, count(*)::int AS n FROM ad_builds GROUP BY 1 ORDER BY 1");
  await safe('approved actions', "SELECT operation || ' / ' || outcome AS k, count(*)::int AS n FROM ad_action_log GROUP BY 1 ORDER BY 1");
  await safe('Facebook Login started', "SELECT count(*)::int AS n FROM audit_log WHERE action = 'media_buyer.facebook_login_started'");
  // Labelled TEST ORDERs: Skyfly's internal IDs, statuses and counts only. This run log is public, so no
  // order reference, amount, product or customer details are printed.
  console.log('\n== Latest TEST ORDERs (internal IDs, statuses and counts only)');
  for (const r of await one(`SELECT o.id, b.slug AS business, o.status, o.sheet_sync_status, o.created_at,
                                    (SELECT count(*)::int FROM order_items i WHERE i.order_id = o.id) AS lines,
                                    (SELECT count(*)::int FROM orders d WHERE d.business_id = o.business_id AND d.idempotency_key = o.idempotency_key) AS copies
                               FROM orders o JOIN businesses b ON b.id = o.business_id
                              WHERE o.is_test ORDER BY o.id DESC LIMIT 6`)) {
    line(`order #${r.id}`, `business ${r.business}; ${r.lines} item line(s); status ${r.status}; sheet ${r.sheet_sync_status}; orders for this submission: ${r.copies}; ${r.created_at.toISOString()}`);
  }
  await client.query('ROLLBACK');
} finally {
  await client.end();
}
