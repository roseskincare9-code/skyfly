// Read-only incident diagnostics (28 Dec 2026): Render service/database state, suspensions, events, metrics,
// and the access trace aggregated to COUNTS ONLY (hour × address × device × page × status), never log contents.
// Changes nothing. RENDER_API_KEY=… node scripts/incident-diagnose.mjs
const RENDER = 'https://api.render.com/v1';
const KEY = process.env.RENDER_API_KEY;
if (!KEY) throw new Error('RENDER_API_KEY missing');
const api = async (path) => {
  const r = await fetch(`${RENDER}${path}`, { headers: { Authorization: `Bearer ${KEY}`, Accept: 'application/json' }, signal: AbortSignal.timeout(30000) });
  const t = await r.text(); let j = null; try { j = JSON.parse(t); } catch { /* */ }
  return { status: r.status, json: j };
};
const out = (k, v) => console.log(`${String(k).padEnd(44)} ${v}`);
const now = new Date();
const iso = (d) => d.toISOString();
const hoursAgo = (h) => new Date(now.getTime() - h * 3600e3);

console.log(`\n== Time of check: ${iso(now)}`);
const owners = (await api('/owners?limit=20')).json ?? [];
const owner = owners.map((o) => o.owner ?? o).find((o) => /skyfly/i.test(o.name));
out('Workspace', owner ? `${owner.name} (type ${owner.type})` : 'NOT FOUND');
if (!owner) process.exit(1);
out('Billing / invoices', 'not available through the Render API (dashboard only: Workspace → Billing)');

console.log('\n== Services');
const svcs = ((await api(`/services?ownerId=${owner.id}&limit=50`)).json ?? []).map((s) => s.service ?? s);
for (const s of svcs) {
  const d = s.serviceDetails ?? {};
  out(`${s.name} (${s.type})`, `plan ${d.plan ?? '?'} · region ${d.region ?? '?'} · suspended: ${s.suspended}${s.suspenders?.length ? ` by ${s.suspenders.join(',')}` : ''} · instances ${d.numInstances ?? '?'} · updated ${s.updatedAt}`);
  const ev = (await api(`/services/${s.id}/events?limit=100`)).json ?? [];
  const events = ev.map((e) => e.event ?? e).filter((e) => new Date(e.timestamp) > hoursAgo(24 * 14));
  const counts = {};
  for (const e of events) counts[e.type] = (counts[e.type] ?? 0) + 1;
  out('  events, last 14 days (type × count)', Object.entries(counts).map(([k, v]) => `${k}×${v}`).join(', ') || 'none');
  for (const e of events.filter((x) => !/^(deploy_started|deploy_ended|build_started|build_ended)$/.test(x.type)).slice(0, 25)) {
    const det = e.details ?? {};
    const extra = [det.reason?.nonZeroExit !== undefined ? `exit ${det.reason.nonZeroExit}` : '', det.reason?.oomKilled ? 'OUT OF MEMORY' : '', det.reason?.timedOutHealthCheck ? 'health check timeout' : '',
      det.fromPlan ? `plan ${det.fromPlan} → ${det.toPlan}` : '', det.status ? `status ${det.status}` : '', det.suspendedByUser !== undefined ? `suspendedByUser ${det.suspendedByUser}` : ''].filter(Boolean).join(' ');
    out(`    ${e.timestamp}`, `${e.type}${extra ? ` (${extra})` : ''}`);
  }
  if (s.type === 'web_service' || s.type === 'background_worker') {
    for (const m of ['cpu', 'memory']) {
      const r = await api(`/metrics/${m}?resource=${s.id}&startTime=${encodeURIComponent(iso(hoursAgo(48)))}&endTime=${encodeURIComponent(iso(now))}&resolutionSeconds=3600`);
      const vals = (r.json ?? []).flatMap((series) => (series.values ?? []).map((v) => Number(v.value))).filter(Number.isFinite);
      const unit = m === 'memory' ? (v) => `${(v / 1048576).toFixed(0)} MB` : (v) => `${(v * 100).toFixed(1)}% of a CPU`;
      out(`  ${m}, last 48 h (hourly)`, r.status !== 200 ? `HTTP ${r.status}` : vals.length ? `max ${unit(Math.max(...vals))} · avg ${unit(vals.reduce((a, b) => a + b, 0) / vals.length)} · ${vals.length} points` : 'no data');
    }
  }
  if (s.type === 'web_service') {
    const r = await api(`/metrics/http-requests?resource=${s.id}&startTime=${encodeURIComponent(iso(hoursAgo(48)))}&endTime=${encodeURIComponent(iso(now))}&resolutionSeconds=3600&aggregateBy=statusCode`);
    if (r.status === 200) {
      const by = {};
      for (const series of r.json ?? []) { const code = (series.labels ?? []).find((l) => l.field === 'statusCode')?.value ?? '?'; by[code] = (by[code] ?? 0) + (series.values ?? []).reduce((a, v) => a + Number(v.value || 0), 0); }
      out('  HTTP requests last 48 h by status', Object.entries(by).sort().map(([k, v]) => `${k}: ${Math.round(v)}`).join(', ') || 'none');
    } else out('  HTTP requests metric', `HTTP ${r.status}`);
  }
}

console.log('\n== Databases');
const dbs = ((await api(`/postgres?ownerId=${owner.id}&limit=20`)).json ?? []).map((d) => d.postgres ?? d);
for (const d of dbs) {
  out(`${d.name}`, `status ${d.status} · plan ${d.plan} · region ${d.region} · suspended: ${d.suspended ?? '?'}${d.suspenders?.length ? ` by ${d.suspenders.join(',')}` : ''} · version ${d.version} · expiresAt ${d.expiresAt ?? 'none'} · disk ${d.diskSizeGB ?? '?'} GB`);
  const r = await api(`/metrics/active-connections?resource=${d.id}&startTime=${encodeURIComponent(iso(hoursAgo(48)))}&endTime=${encodeURIComponent(iso(now))}&resolutionSeconds=3600`);
  const vals = (r.json ?? []).flatMap((series) => (series.values ?? []).map((v) => Number(v.value))).filter(Number.isFinite);
  out('  active connections, last 48 h', r.status !== 200 ? `HTTP ${r.status}` : vals.length ? `max ${Math.max(...vals)} · min ${Math.min(...vals)}` : 'no data');
}

// ---- access trace, aggregated
const web = svcs.find((s) => s.name === 'skyfly' && s.type === 'web_service');
console.log('\n== Access trace, last 72 h (counts only; no addresses, accounts or contents)');
const lines = [];
let start = iso(hoursAgo(72)); let end = iso(now);
for (let page = 0; page < 60; page += 1) {
  const r = await api(`/logs?ownerId=${owner.id}&resource=${web.id}&type=app&text=${encodeURIComponent('Access trace')}&startTime=${encodeURIComponent(start)}&endTime=${encodeURIComponent(end)}&limit=100&direction=backward`);
  if (r.status !== 200) { out('logs', `HTTP ${r.status}`); break; }
  for (const l of r.json?.logs ?? []) lines.push({ t: l.timestamp, m: String(l.message ?? '') });
  if (!r.json?.hasMore) break;
  start = r.json.nextStartTime ?? start; end = r.json.nextEndTime ?? end;
}
out('trace lines read', `${lines.length}${lines.length ? ` (${lines.at(-1).t} … ${lines[0].t})` : ''}`);
const agg = {};
const phones = {};
for (const { t, m } of lines) {
  const g = m.match(/Access trace: (\w+) (.+?) on (\S+) → (.+?) \| cookie (\w+) \| session (.+?) \| redirect .*\| ([^|]+)$/);
  if (!g) continue;
  const [, method, route, host, result, , session, device] = g;
  const status = /ABORTED/.test(result) ? 'ABORTED' : result.split(' ')[0];
  const sess = /^signed in/.test(session) ? 'signed in' : session;
  const hour = t.slice(0, 13);
  const key = `${hour}h | ${host.padEnd(8)} | ${device.trim().padEnd(34)} | ${method} ${route} → ${status} | ${sess}`;
  agg[key] = (agg[key] ?? 0) + 1;
  if (/^mobile/.test(device.trim())) phones[`${device.trim()} on ${host}`] = (phones[`${device.trim()} on ${host}`] ?? 0) + 1;
}
out('mobile devices seen (device on address × requests)', Object.entries(phones).map(([k, v]) => `${k}: ${v}`).join(' ; ') || 'none');
for (const [k, v] of Object.entries(agg).sort().reverse().slice(0, 150)) console.log(`  ${String(v).padStart(4)} × ${k}`);

console.log('\n== Application errors, last 72 h (counts per hour; no contents)');
const errs = {};
start = iso(hoursAgo(72)); end = iso(now);
for (let page = 0; page < 20; page += 1) {
  const r = await api(`/logs?ownerId=${owner.id}&resource=${web.id}&type=app&level=error&startTime=${encodeURIComponent(start)}&endTime=${encodeURIComponent(end)}&limit=100&direction=backward`);
  if (r.status !== 200) { out('error logs', `HTTP ${r.status}`); break; }
  for (const l of r.json?.logs ?? []) errs[l.timestamp.slice(0, 13)] = (errs[l.timestamp.slice(0, 13)] ?? 0) + 1;
  if (!r.json?.hasMore) break;
  start = r.json.nextStartTime ?? start; end = r.json.nextEndTime ?? end;
}
out('error-level lines per hour', Object.entries(errs).sort().map(([k, v]) => `${k}h: ${v}`).join(', ') || 'none');
