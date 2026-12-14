// Diagnostic branch only (never merged), read-only: is the free-plan service sleeping, and how long does a
// visitor wait? Render metrics (5-minute points, last 48 h: a gap = no instance running), start-up lines
// in the app log (each wake from sleep starts the app again; only their times are printed), and the
// keep-awake job's actual run times. Mode "uptime" polls /healthz every 2 s for DURATION seconds and
// counts failures (used while the test redeploy runs).
const API = 'https://api.render.com/v1';
const ID = 'srv-db8dgdhsrm7s73e959qg';
const rn = async (p) => { const r = await fetch(API + p, { headers: { Authorization: `Bearer ${process.env.RENDER_API_KEY}`, Accept: 'application/json' }, signal: AbortSignal.timeout(30000) }); const t = await r.text(); return r.ok ? (t ? JSON.parse(t) : null) : { error: `HTTP ${r.status}` }; };
const mode = process.argv[2] || 'wake';
if (mode === 'uptime') {
  const until = Date.now() + Number(process.env.DURATION || 600) * 1000; let ok = 0, bad = 0, slow = 0, worst = 0; const fails = [];
  while (Date.now() < until) {
    const t = Date.now();
    try { const r = await fetch('https://getskyfly.com/healthz', { signal: AbortSignal.timeout(15000) }); const ms = Date.now() - t; worst = Math.max(worst, ms); if (r.status === 200) { ok += 1; if (ms > 3000) slow += 1; } else { bad += 1; fails.push(`${new Date().toISOString()} HTTP ${r.status}`); } }
    catch (e) { bad += 1; fails.push(`${new Date().toISOString()} ${e.name}`); }
    await new Promise((r) => setTimeout(r, 2000));
  }
  console.log(`UPTIME during test: ${ok} OK, ${bad} failed, ${slow} slower than 3 s, slowest ${worst} ms`);
  for (const f of fails.slice(0, 30)) console.log(`  failed ${f}`);
  process.exit(0);
}
if (mode === 'checkvar') {
  const r = await rn(`/services/${ID}/env-vars/SKYFLY_E2E_PASSWORD_HASH`);
  const v = r?.error ? r.error : (r.envVar ?? r).value;
  console.log(`TEST SIGN-IN SETTING on Render: ${v === 'disabled' ? 'cleared ("disabled")' : r?.error ? `could not read (${v})` : 'STILL SET'}`);
  process.exit(0);
}
const svc = await rn(`/services/${ID}`);
console.log(`PLAN ${svc.serviceDetails?.plan}; instances ${svc.serviceDetails?.numInstances}; suspended ${svc.suspended}; region ${svc.serviceDetails?.region}`);
const end = new Date(); const start = new Date(end - 48 * 3600e3);
for (const name of ['instance-count', 'cpu']) {
  const r = await rn(`/metrics/${name}?resource=${ID}&startTime=${start.toISOString()}&endTime=${end.toISOString()}&resolutionSeconds=300`);
  if (r?.error || !Array.isArray(r)) { console.log(`METRIC ${name}: ${r?.error ?? 'no data'}`); continue; }
  const pts = r.flatMap((s) => (s.values || []).map((v) => ({ t: Date.parse(v.timestamp), v: Number(v.value) }))).sort((a, b) => a.t - b.t);
  const awake = new Set(pts.filter((p) => name === 'cpu' || p.v > 0).map((p) => Math.floor(p.t / 300e3)));
  console.log(`METRIC ${name}: ${pts.length} points; 5-minute slots with the server running: ${awake.size} of ${48 * 12}`);
  // Asleep stretches (≥15 min with no running instance), last 48 h.
  let gapStart = null; const gaps = [];
  for (let s = Math.floor(start / 300e3); s <= Math.floor(end / 300e3); s += 1) {
    if (!awake.has(s)) { if (gapStart == null) gapStart = s; } else if (gapStart != null) { gaps.push([gapStart, s]); gapStart = null; }
  }
  if (gapStart != null) gaps.push([gapStart, Math.floor(end / 300e3)]);
  const long = gaps.filter(([a, b]) => b - a >= 3);
  console.log(`  asleep stretches (≥15 min): ${long.length}; total ${(long.reduce((n, [a, b]) => n + b - a, 0) * 5 / 60).toFixed(1)} h`);
  for (const [a, b] of long.filter(([a]) => a * 300e3 > end - 30 * 3600e3)) console.log(`  asleep ${new Date(a * 300e3).toISOString().slice(5, 16)} → ${new Date(b * 300e3).toISOString().slice(5, 16)} UTC (${((b - a) * 5 / 60).toFixed(1)} h)`);
}
// App start-ups (only their times) over 48 h.
const logs = []; let endQ = '';
for (let i = 0; i < 60; i += 1) { const r = await rn(`/logs?ownerId=${encodeURIComponent(svc.ownerId)}&resource=${ID}&type=app&limit=100&direction=backward&text=${encodeURIComponent('listening')}&startTime=${encodeURIComponent(start.toISOString())}${endQ}`); if (r?.error) { console.log(`logs ${r.error}`); break; } logs.push(...(r.logs || [])); if (!r.hasMore || !r.nextEndTime) break; endQ = `&endTime=${encodeURIComponent(r.nextEndTime)}`; }
const starts = logs.filter((l) => /listening/i.test(String(l.message))).map((l) => l.timestamp).sort();
console.log(`APP START-UPS last 48 h (deploys + wakes from sleep): ${starts.length}`);
for (const s of starts) console.log(`  start ${String(s).slice(0, 19)}Z`);
const deps = await rn(`/services/${ID}/deploys?limit=10`);
console.log(`DEPLOYS: ${(deps.error ? [] : deps.map((x) => x.deploy ?? x)).filter((d) => Date.parse(d.createdAt) > start).map((d) => `${d.createdAt.slice(5, 16)} ${d.status}`).join('; ') || 'none'}`);
// Timed first visit now.
for (const u of ['https://getskyfly.com/healthz', 'https://getskyfly.com/login']) { const t = Date.now(); const r = await fetch(u, { signal: AbortSignal.timeout(120000) }).catch((e) => ({ status: e.name })); console.log(`VISIT ${u} HTTP ${r.status} in ${((Date.now() - t) / 1000).toFixed(1)} s`); }
