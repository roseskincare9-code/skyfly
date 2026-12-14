// Diagnostic branch only (never merged), read-only. Sign-in path on both addresses without any real account:
// CSRF form, session cookie attributes, a wrong password (must be a normal 401 page, not an error), protected
// pages redirecting to sign-in. Then Render deploy events and app-log error categories (no log text printed).
const now = () => new Date().toISOString();
const ua = { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/131 Safari/537.36' };
async function flow(base, loginPath) {
  const t0 = Date.now();
  const out = [];
  try {
    const g = await fetch(`${base}${loginPath}`, { redirect: 'manual', headers: ua, signal: AbortSignal.timeout(60000) });
    const html = await g.text();
    const cookie = (g.headers.getSetCookie?.() ?? []).map((c) => c.split(';')[0]).join('; ');
    const attrs = (g.headers.getSetCookie?.() ?? []).map((c) => c.split(';').slice(1).map((x) => x.trim().split('=')[0]).join(',')).join(' | ');
    const csrf = html.match(/name="_csrf" value="([^"]+)"/)?.[1];
    out.push(`GET ${loginPath} HTTP ${g.status} in ${Date.now() - t0} ms; form ${csrf ? 'has CSRF token' : 'NO CSRF TOKEN'}; cookie attrs ${attrs || 'none'}`);
    const t1 = Date.now();
    const p = await fetch(`${base}${loginPath}`, { method: 'POST', redirect: 'manual', headers: { ...ua, 'Content-Type': 'application/x-www-form-urlencoded', Cookie: cookie, Origin: base, Referer: `${base}${loginPath}` },
      body: new URLSearchParams({ _csrf: csrf ?? '', email: `outage-check-${Date.now()}@skyfly.invalid`, password: 'not-a-real-password-123' }), signal: AbortSignal.timeout(60000) });
    const body = await p.text();
    const msg = body.match(/class="[^"]*(error|alert)[^"]*"[^>]*>([^<]{0,140})/)?.[2]?.trim();
    out.push(`POST ${loginPath} (unknown account, wrong password) HTTP ${p.status} in ${Date.now() - t1} ms${p.headers.get('location') ? ` → ${p.headers.get('location')}` : ''}; message: ${msg ?? '(none found)'}`);
  } catch (err) { out.push(`FAILED ${err.cause?.code ?? err.name}: ${String(err.message).slice(0, 100)} after ${Date.now() - t0} ms`); }
  return out;
}
console.log(`========== Sign-in path from the runner  [${now()}]`);
for (const base of ['https://getskyfly.com', 'https://skyfly-gybf.onrender.com']) {
  for (const lp of ['/login', '/admin/login']) for (const l of await flow(base, lp)) console.log(`${base} ${l}`);
  for (const p of ['/dashboard', '/businesses', '/admin', '/orders', '/welcome', '/']) {
    const r = await fetch(`${base}${p}`, { redirect: 'manual', headers: ua }).catch((e) => ({ status: `ERR ${e.cause?.code}`, headers: new Headers() }));
    console.log(`${base} GET ${p} (signed out) HTTP ${r.status}${r.headers.get('location') ? ` → ${r.headers.get('location')}` : ''}`);
  }
}
// Globalping (GET only): the sign-in pages from Nigerian / West African probes, twice.
const GP = 'https://api.globalping.io/v1';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function gp(body) {
  const res = await fetch(`${GP}/measurements`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const j = await res.json().catch(() => ({}));
  if (res.status !== 202) return { error: `HTTP ${res.status} ${JSON.stringify(j.error?.message ?? j).slice(0, 120)}` };
  for (let i = 0; i < 40; i += 1) { await sleep(1500); const m = await (await fetch(`${GP}/measurements/${j.id}`)).json(); if (m.status !== 'in-progress') return m; }
  return { error: 'timeout' };
}
console.log(`\n========== Sign-in pages from Nigeria and West Africa (Globalping)  [${now()}]`);
let ref = null;
for (const [host, path] of [['getskyfly.com', '/login'], ['getskyfly.com', '/admin/login'], ['skyfly-gybf.onrender.com', '/login'], ['getskyfly.com', '/login']]) {
  const m = await gp({ type: 'http', target: host, locations: ref ?? [{ country: 'NG', limit: 6 }, { country: 'GH', limit: 2 }, { country: 'BJ', limit: 1 }, { country: 'CI', limit: 1 }, { country: 'SN', limit: 1 }], measurementOptions: { protocol: 'HTTPS', ipVersion: 4, request: { method: 'GET', path } } });
  ref ??= m.id;
  console.log(`${host}${path}${m.error ? `: ${m.error}` : ''}`);
  for (const r of m.results ?? []) { const x = r.result; const t = x.timings || {}; console.log(`  ${r.probe.country}/${r.probe.city} AS${r.probe.asn} ${String(r.probe.network).slice(0, 24).padEnd(24)} ${x.status === 'finished' ? `HTTP ${x.statusCode}` : 'FAILED'} total=${t.total ?? '-'}ms ${x.status !== 'finished' ? String(x.rawOutput ?? '').slice(0, 80) : ''}`); }
}
// Render: deploys and instance events in the last 24 h, and app-log categories since 12:00 UTC (no text).
const RK = process.env.RENDER_API_KEY;
const rn = async (p) => { const r = await fetch(`https://api.render.com/v1${p}`, { headers: { Authorization: `Bearer ${RK}`, Accept: 'application/json' } }); return r.ok ? r.json() : { error: `HTTP ${r.status}` }; };
const ID = 'srv-db8dgdhsrm7s73e959qg';
console.log(`\n========== Render events (24 h)  [${now()}]`);
const svc = await rn(`/services/${ID}`);
console.log(`service suspended=${svc.suspended} plan=${svc.serviceDetails?.plan}`);
const ev = await rn(`/services/${ID}/events?limit=50`);
for (const e of (ev.error ? [] : ev.map((x) => x.event ?? x)).filter((e) => Date.parse(e.timestamp) > Date.now() - 864e5)) console.log(`EVENT ${e.timestamp} ${e.type}${e.details?.status != null ? ` status ${e.details.status}` : ''}${e.details?.reason ? ` reason ${Object.keys(e.details.reason).join('/')}` : ''}`);
const dep = await rn(`/services/${ID}/deploys?limit=3`);
for (const d of (dep.error ? [] : dep.map((x) => x.deploy ?? x))) console.log(`DEPLOY ${d.status} ${d.commit?.id?.slice(0, 7)} created ${d.createdAt} finished ${d.finishedAt}`);
console.log(`\n========== App log since 12:00 UTC: lines per 30 min, error categories (no text)  [${now()}]`);
const start = new Date(); start.setUTCHours(12, 0, 0, 0);
const logs = []; let end = '';
for (let i = 0; i < 30; i += 1) { const r = await rn(`/logs?ownerId=${encodeURIComponent(svc.ownerId)}&resource=${ID}&type=app&limit=100&direction=backward&startTime=${encodeURIComponent(start.toISOString())}${end}`); if (r.error) { console.log(`logs ${r.error}`); break; } logs.push(...(r.logs || [])); if (!r.hasMore || !r.nextEndTime) break; end = `&endTime=${encodeURIComponent(r.nextEndTime)}`; }
const bucket = {}; for (const l of logs) { const d = new Date(l.timestamp); d.setUTCMinutes(d.getUTCMinutes() < 30 ? 0 : 30, 0, 0); const k = d.toISOString().slice(11, 16); bucket[k] = (bucket[k] ?? 0) + 1; }
console.log(`lines ${logs.length}; per 30 min: ${Object.entries(bucket).sort().map(([k, v]) => `${k}=${v}`).join(' ')}`);
const cats = {}; const frames = {};
for (const l of logs) {
  const m = String(l.message ?? '');
  if (!/error|exception|unhandled|failed|refused|ECONN|timeout|crash|listening|SIGTERM/i.test(m) || /^(Sheet evidence|Tenancy map|Orders check|Order notifications:)/.test(m)) continue;
  const type = m.match(/\b([A-Z][A-Za-z]*Error|ECONN[A-Z]+|ETIMEDOUT|SIGTERM|Skyfly listening|Unhandled[A-Za-z ]*)\b/)?.[1] ?? (m.match(/^([A-Za-z][A-Za-z ]{2,40}?)(:| failed)/)?.[1] ?? 'other');
  cats[type] = (cats[type] ?? 0) + 1;
  for (const f of m.matchAll(/\(?(\/[\w/.-]+\.m?js):(\d+)/g)) { const k = `${f[1].replace(/^.*\/(src|node_modules)\//, '$1/')}:${f[2]}`; frames[k] = (frames[k] ?? 0) + 1; }
}
console.log(`error/notice categories: ${Object.entries(cats).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k} x${v}`).join(', ') || 'none'}`);
console.log(`code locations in stack traces: ${Object.entries(frames).sort((a, b) => b[1] - a[1]).slice(0, 15).map(([k, v]) => `${k} x${v}`).join(', ') || 'none'}`);
console.log(`\nDone ${now()}`);
