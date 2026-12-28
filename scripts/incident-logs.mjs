// Read-only, deep look at the ACTUAL Render production logs and events (incident of 28 Dec 2026).
// Prints counts, categories, timings and normalised error signatures only: never IP addresses, cookies, tokens,
// account ids, emails, phone numbers, order references or amounts. Changes nothing.
//   RENDER_API_KEY=… FROM=2026-12-26T00:00:00Z node scripts/incident-logs.mjs
// Optional diag/phone-window.json {"from":"…Z","to":"…Z","note":"…"} lists every request in that window (sanitised).
import { readFileSync, existsSync } from 'node:fs';
import { redactSensitive } from '../src/lib/logSafety.js';
import { routeCategory, deviceCategory } from '../src/lib/accessTrace.js';

const RENDER = 'https://api.render.com/v1';
const KEY = process.env.RENDER_API_KEY;
if (!KEY) throw new Error('RENDER_API_KEY missing');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let calls = 0;
async function api(path) {
  for (let attempt = 0; attempt < 10; attempt += 1) {
    calls += 1;
    const r = await fetch(`${RENDER}${path}`, { headers: { Authorization: `Bearer ${KEY}`, Accept: 'application/json' }, signal: AbortSignal.timeout(45000) });
    if (r.status === 429) { await sleep(Math.min(60000, (Number(r.headers.get('retry-after')) || 10) * 1000)); continue; }
    const t = await r.text(); let j = null; try { j = JSON.parse(t); } catch { /* */ }
    return { status: r.status, json: j };
  }
  return { status: 429, json: null };
}
const out = (k, v) => console.log(`${String(k).padEnd(46)} ${v}`);
const NOW = new Date();
const FROM = new Date(process.env.FROM || '2026-12-26T00:00:00Z');
const iso = (d) => d.toISOString();
const sanitise = (m) => redactSensitive(String(m))
  .replace(/\b\d{1,3}(\.\d{1,3}){3}\b/g, '<ip>').replace(/[0-9a-f]{8}-[0-9a-f-]{27,}/gi, '<id>').replace(/\b[0-9a-f]{16,}\b/gi, '<hex>')
  .replace(/signed in #\d+/g, 'signed in').replace(/https?:\/\/\S+/g, '<url>').replace(/\d+/g, '#').slice(0, 150);

async function readLogs(params, maxPages = 300) {
  const lines = []; let start = iso(FROM); let end = iso(NOW); let pages = 0; let status = 200;
  for (; pages < maxPages; pages += 1) {
    const r = await api(`/logs?${params}&startTime=${encodeURIComponent(start)}&endTime=${encodeURIComponent(end)}&limit=100&direction=backward`);
    if (r.status !== 200) { status = r.status; break; }
    for (const l of r.json?.logs ?? []) lines.push(l);
    if (!r.json?.hasMore) break;
    start = r.json.nextStartTime ?? start; end = r.json.nextEndTime ?? end;
    await sleep(400);
  }
  return { lines, status, complete: status === 200 && pages < maxPages };
}
const arr = (r) => (Array.isArray(r.json) ? r.json : []);
const label = (l, k) => (l.labels ?? []).find((x) => x.name === k)?.value;
const hourOf = (t) => String(t).slice(0, 13);
const bump = (o, k, n = 1) => { o[k] = (o[k] ?? 0) + n; };
const pct = (arr, p) => { if (!arr.length) return '-'; const s = [...arr].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.floor(p * s.length))]; };

console.log(`== Period ${iso(FROM)} → ${iso(NOW)}`);
const owner = ((await api('/owners?limit=20')).json ?? []).map((o) => o.owner ?? o).find((o) => /skyfly/i.test(o.name));
const svcs = ((await api(`/services?ownerId=${owner.id}&limit=50`)).json ?? []).map((s) => s.service ?? s);
const dbs = ((await api(`/postgres?ownerId=${owner.id}&limit=20`)).json ?? []).map((d) => d.postgres ?? d);
const web = svcs.find((s) => s.name === 'skyfly'); const worker = svcs.find((s) => s.name === 'skyfly-video'); const db = dbs.find((d) => d.name === 'skyfly-db');

// ---------- 1. current status and ALL events
console.log('\n== 1. Current status and every event in the period');
for (const s of [web, worker]) {
  const fresh = (await api(`/services/${s.id}`)).json ?? {};
  out(`${s.name} now`, `suspended: ${fresh.suspended} ${fresh.suspenders?.length ? `(${fresh.suspenders})` : ''} · plan ${fresh.serviceDetails?.plan} · autoDeploy ${fresh.autoDeploy} · branch ${fresh.branch}`);
  const ev = ((await api(`/services/${s.id}/events?limit=100`)).json ?? []).map((e) => e.event ?? e).filter((e) => new Date(e.timestamp) >= new Date(FROM.getTime() - 3 * 864e5));
  for (const e of ev) out(`  ${e.timestamp}`, `${e.type} ${JSON.stringify(e.details ?? {}).replace(/"(trigger|deployId|id|user|email)":("[^"]*"|\{[^}]*\})/g, '').slice(0, 160)}`);
  if (!ev.length) out('  events', 'none since 23 Dec');
}
const dbNow = (await api(`/postgres/${db.id}`)).json ?? {};
out('skyfly-db now', `status ${dbNow.status} · suspended ${dbNow.suspended} · plan ${dbNow.plan} · disk ${dbNow.diskSizeGB} GB · HA ${dbNow.highAvailabilityEnabled} · expiresAt ${dbNow.expiresAt ?? 'none'}`);
const dbEv = await api(`/postgres/${db.id}/events?limit=50`);
out('skyfly-db events endpoint', dbEv.status === 200 ? `${(dbEv.json ?? []).length} event(s): ${(dbEv.json ?? []).map((e) => `${(e.event ?? e).timestamp} ${(e.event ?? e).type}`).join(' | ') || 'none'}` : `HTTP ${dbEv.status} (no events API for databases)`);

// ---------- 2. metrics per hour
console.log('\n== 2. Render metrics (hourly)');
const q = `startTime=${encodeURIComponent(iso(FROM))}&endTime=${encodeURIComponent(iso(NOW))}&resolutionSeconds=3600`;
const reqs = await api(`/metrics/http-requests?resource=${web.id}&${q}&aggregateBy=statusCode`);
const byHour = {};
for (const series of arr(reqs)) {
  const code = (series.labels ?? []).find((l) => l.field === 'statusCode')?.value ?? '?';
  for (const v of series.values ?? []) if (Number(v.value)) { byHour[hourOf(v.timestamp)] ??= {}; bump(byHour[hourOf(v.timestamp)], code, Math.round(Number(v.value))); }
}
const total = {}; for (const h of Object.values(byHour)) for (const [c, n] of Object.entries(h)) bump(total, c, n);
out('HTTP requests by status (whole period)', reqs.status === 200 ? Object.entries(total).sort().map(([k, v]) => `${k}: ${v}`).join(', ') : `HTTP ${reqs.status}`);
const bad = Object.entries(byHour).filter(([, h]) => Object.keys(h).some((c) => /^(408|429|5\d\d)$/.test(c)));
out('hours with 408 / 429 / 5xx', bad.length ? bad.map(([hr, h]) => `${hr}h ${Object.entries(h).filter(([c]) => /^(408|429|5\d\d)$/.test(c)).map(([c, n]) => `${c}×${n}`).join(' ')}`).join(' ; ') : 'none');
for (const quant of ['0.5', '0.95', '0.99']) {
  const lat = await api(`/metrics/http-latency?resource=${web.id}&${q}&quantile=${quant}`);
  const vals = arr(lat).flatMap((s) => (s.values ?? []).map((v) => ({ t: v.timestamp, v: Number(v.value) }))).filter((x) => Number.isFinite(x.v));
  const worst = vals.sort((a, b) => b.v - a.v)[0];
  out(`latency p${Number(quant) * 100} (hourly series)`, lat.status !== 200 || !Array.isArray(lat.json) ? `HTTP ${lat.status} ${JSON.stringify(lat.json).slice(0, 120)}` : vals.length ? `worst hour ${Math.round(worst.v)} ms at ${worst.t} · median hour ${Math.round(pct(vals.map((x) => x.v), 0.5))} ms` : 'no data');
}
for (const [res, name] of [[web.id, 'web'], [worker.id, 'worker']]) {
  for (const m of ['cpu', 'memory', 'instance-count']) {
    const r = await api(`/metrics/${m}?resource=${res}&${q}`);
    const vals = arr(r).flatMap((s) => (s.values ?? []).map((v) => Number(v.value))).filter(Number.isFinite);
    const f = m === 'memory' ? (v) => `${(v / 1048576).toFixed(0)} MB` : m === 'cpu' ? (v) => `${(v * 100).toFixed(1)}%` : (v) => String(v);
    out(`${name} ${m}`, r.status !== 200 ? `HTTP ${r.status}` : vals.length ? `min ${f(Math.min(...vals))} · max ${f(Math.max(...vals))}` : 'no data');
  }
}
for (const m of ['active-connections', 'cpu', 'memory', 'disk-usage']) {
  const r = await api(`/metrics/${m}?resource=${db.id}&${q}`);
  const vals = arr(r).flatMap((s) => (s.values ?? []).map((v) => Number(v.value))).filter(Number.isFinite);
  const f = /memory|disk/.test(m) ? (v) => `${(v / 1048576).toFixed(0)} MB` : m === 'cpu' ? (v) => `${(v * 100).toFixed(1)}%` : (v) => String(v);
  out(`db ${m}`, r.status !== 200 ? `HTTP ${r.status}` : vals.length ? `min ${f(Math.min(...vals))} · max ${f(Math.max(...vals))}` : 'no data');
}

// ---------- 3. HTTP request logs (Render's edge → service)
console.log('\n== 3. Render HTTP request logs');
const rq = await readLogs(`ownerId=${owner.id}&resource=${web.id}&type=request`);
out('request log lines read', `${rq.lines.length}${rq.complete ? ' (complete)' : ` (INCOMPLETE: stopped with HTTP ${rq.status})`}`);
const reqStatus = {}; const reqBad = {}; const durs = []; const slow = {}; const hostStatus = {};
for (const l of rq.lines) {
  const code = label(l, 'statusCode') ?? '?'; const path = label(l, 'path') ?? ''; const ms = Number(label(l, 'responseTimeMS'));
  const host = /onrender/.test(label(l, 'host') ?? '') ? 'onrender' : /getskyfly/.test(label(l, 'host') ?? '') ? 'getskyfly' : 'other';
  bump(reqStatus, code); bump(hostStatus, `${host} ${code[0]}xx`);
  if (Number.isFinite(ms)) { durs.push(ms); if (ms > 5000) bump(slow, `${routeCategory(path.split('?')[0])} ${code}`); }
  if (!/^[23]/.test(code)) bump(reqBad, `${code} ${routeCategory(path.split('?')[0])} ${host}`);
}
out('status codes', Object.entries(reqStatus).sort().map(([k, v]) => `${k}: ${v}`).join(', ') || 'none');
out('by address', Object.entries(hostStatus).sort().map(([k, v]) => `${k}: ${v}`).join(', ') || 'none');
out('response time ms (p50 / p95 / p99 / max)', durs.length ? `${pct(durs, 0.5)} / ${pct(durs, 0.95)} / ${pct(durs, 0.99)} / ${Math.max(...durs)}` : '-');
out('slower than 5 s (page × status)', Object.entries(slow).map(([k, v]) => `${k}×${v}`).join(', ') || 'none');
for (const [k, v] of Object.entries(reqBad).sort((a, b) => b[1] - a[1]).slice(0, 40)) console.log(`  ${String(v).padStart(5)} × ${k}`);
if (rq.lines[0]) out('request log label names (shape)', (rq.lines[0].labels ?? []).map((x) => x.name).filter((n) => !/ip|client/i.test(n)).join(', '));

// ---------- 4. application logs of the web service
console.log('\n== 4. Web service application logs');
const app = await readLogs(`ownerId=${owner.id}&resource=${web.id}&type=app`);
out('app log lines read', `${app.lines.length}${app.complete ? ' (complete)' : ` (INCOMPLETE: stopped with HTTP ${app.status})`}`);
const levels = {}; const sig = {}; const traceStatus = {}; const traceBad = {}; const traceDash = {}; const startups = [];
const PAT = /error|fail|refused|reset|timeout|timed out|econn|etimedout|epipe|heap|memory|killed|sigterm|crash|too many|terminated|unhandled|exception|abort|still waiting/i;
for (const l of app.lines) {
  const m = String(l.message ?? ''); const lvl = label(l, 'level') ?? 'info'; bump(levels, lvl);
  if (/Skyfly (listening|started)|listening on|Server started/i.test(m)) startups.push(l.timestamp);
  const t = m.match(/Access trace: (\w+) (.+?) (?:on (\S+) → (.+?)|STILL WAITING.*?)(?: \| |$)/);
  if (t) {
    const status = /STILL WAITING/.test(m) ? 'STILL WAITING 15 s' : /ABORTED/.test(m) ? 'ABORTED by browser' : (t[4] ?? '').split(' ')[0];
    bump(traceStatus, status);
    if (!/^[23]/.test(status)) bump(traceBad, `${status} ${t[1]} ${t[2]}${/\| (rate limited|CSRF refused|server error|[^|]*limit[^|]*)/.test(m) ? ` (${m.match(/\| (rate limited|CSRF refused|server error|[^|]*limit[^|]*)/)[1].trim()})` : ''}`);
    if (/^business/.test(t[2])) bump(traceDash, `${t[2].split(':').slice(0, 2).join(':')} → ${status}${/session signed in/.test(m) ? ' (signed in)' : ''}`);
    continue;
  }
  if (lvl === 'error' || PAT.test(m)) { const s = sanitise(m); sig[s] ??= { n: 0, first: l.timestamp, last: l.timestamp }; sig[s].n += 1; sig[s].first = l.timestamp; }
}
out('levels', Object.entries(levels).map(([k, v]) => `${k}: ${v}`).join(', '));
out('process start-ups in period', startups.length ? startups.join(', ') : 'none (no restart)');
out('access trace outcomes', Object.entries(traceStatus).sort().map(([k, v]) => `${k}: ${v}`).join(', '));
console.log('  access trace: non-2xx/3xx outcomes (status method page (reason)):');
for (const [k, v] of Object.entries(traceBad).sort((a, b) => b[1] - a[1]).slice(0, 30)) console.log(`  ${String(v).padStart(5)} × ${k}`);
console.log('  access trace: business dashboard requests (page → status):');
for (const [k, v] of Object.entries(traceDash).sort((a, b) => b[1] - a[1]).slice(0, 30)) console.log(`  ${String(v).padStart(5)} × ${k}`);
console.log('  error / warning signatures (normalised; count, first, last):');
for (const [k, v] of Object.entries(sig).sort((a, b) => b[1].n - a[1].n).slice(0, 40)) console.log(`  ${String(v.n).padStart(5)} × ${k}  [${v.first.slice(0, 16)} … ${v.last.slice(0, 16)}]`);
if (!Object.keys(sig).length) console.log('  none');

// ---------- 5. build/deploy logs, worker logs, database logs
for (const [name, params] of [['Build/deploy logs (web)', `ownerId=${owner.id}&resource=${web.id}&type=build`], ['Video worker logs', `ownerId=${owner.id}&resource=${worker.id}`], ['Database logs', `ownerId=${owner.id}&resource=${db.id}`]]) {
  console.log(`\n== 5. ${name}`);
  const r = await readLogs(params, 100);
  out('lines read', `${r.lines.length}${r.complete ? ' (complete)' : ` (INCOMPLETE: HTTP ${r.status})`}`);
  const lv = {}; const sg = {};
  for (const l of r.lines) {
    const m = String(l.message ?? ''); const lvl = label(l, 'level') ?? '-'; bump(lv, lvl);
    if (lvl === 'error' || /FATAL|PANIC|ERROR|error|fail|refused|timeout|too many|terminat|killed|out of memory|no space/i.test(m)) { const s = sanitise(m); sg[s] ??= { n: 0, first: l.timestamp, last: l.timestamp }; sg[s].n += 1; sg[s].first = l.timestamp; }
  }
  out('levels', Object.entries(lv).map(([k, v]) => `${k}: ${v}`).join(', ') || 'none');
  for (const [k, v] of Object.entries(sg).sort((a, b) => b[1].n - a[1].n).slice(0, 25)) console.log(`  ${String(v.n).padStart(5)} × ${k}  [${v.first.slice(0, 16)} … ${v.last.slice(0, 16)}]`);
  if (!Object.keys(sg).length) console.log('  no error-like lines');
}

// ---------- 6. the owner's timed phone test
const wf = 'diag/phone-window.json';
if (existsSync(wf)) {
  const w = JSON.parse(readFileSync(wf, 'utf8'));
  const from = new Date(w.from); const to = new Date(w.to);
  console.log(`\n== 6. Every request between ${iso(from)} and ${iso(to)} (${w.note ?? ''}) — sanitised`);
  const inWin = (t) => new Date(t) >= from && new Date(t) <= to;
  const reqW = rq.lines.filter((l) => inWin(l.timestamp)).reverse();
  out('Render request-log entries in window', String(reqW.length));
  for (const l of reqW) console.log(`  ${l.timestamp.slice(11, 23)} ${/onrender/.test(label(l, 'host') ?? '') ? 'onrender ' : 'getskyfly'} ${label(l, 'method')} ${routeCategory((label(l, 'path') ?? '').split('?')[0]).padEnd(22)} → ${label(l, 'statusCode')} in ${label(l, 'responseTimeMS')} ms · ${deviceCategory(label(l, 'userAgent') ?? label(l, 'user_agent') ?? '')}`);
  const trW = app.lines.filter((l) => inWin(l.timestamp) && /Access trace/.test(l.message)).reverse();
  out('access-trace lines in window', String(trW.length));
  for (const l of trW) console.log(`  ${l.timestamp.slice(11, 23)} ${sanitise(String(l.message).replace('Access trace: ', '')).replace(/#/g, 'n')}`);
}
console.log(`\n(Render API calls: ${calls})`);
