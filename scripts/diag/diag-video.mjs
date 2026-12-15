// Diagnostic branch only, READ-ONLY: is the skyfly-video worker doing work? Heartbeat counters (via /healthz),
// CPU and memory history from Render metrics, start-ups and deploys. Prints no business data. Changes nothing.
const API = 'https://api.render.com/v1'; const W = process.env.TARGET || 'srv-dcasm3ivcj2c73b4onag'; const WEB = 'srv-db8dgdhsrm7s73e959qg';
const rn = async (p) => { const r = await fetch(API + p, { headers: { Authorization: `Bearer ${process.env.RENDER_API_KEY}`, Accept: 'application/json' } }); return { status: r.status, body: await r.json().catch(() => null) }; };
const h = await (await fetch('https://getskyfly.com/healthz')).json();
console.log(`video worker heartbeat (from /healthz): ${JSON.stringify(h.videoWorker)}`);
const svc = (await rn(`/services/${W}`)).body;
console.log(`worker service: plan ${svc.serviceDetails?.plan} | start command ${svc.serviceDetails?.envSpecificDetails?.startCommand} | autoDeploy ${svc.autoDeploy} | created ${svc.createdAt}`);
const deps = ((await rn(`/services/${W}/deploys?limit=50`)).body || []).map((d) => d.deploy || d);
console.log(`worker deploys: ${deps.length} (newest ${deps[0]?.finishedAt}, oldest ${deps.at(-1)?.createdAt})`);
const end = new Date(); const start = new Date(Date.now() - 30 * 864e5);
for (const m of ['cpu', 'memory', 'instance-count']) {
  const r = await rn(`/metrics/${m}?resource=${W}&startTime=${start.toISOString()}&endTime=${end.toISOString()}&resolutionSeconds=3600`);
  if (r.status !== 200) { console.log(`metrics ${m}: HTTP ${r.status} ${JSON.stringify(r.body).slice(0, 150)}`); continue; }
  const pts = (r.body || []).flatMap((s) => (s.values || []).map((v) => ({ t: v.timestamp, v: v.value })));
  pts.sort((a, b) => (a.t < b.t ? -1 : 1));
  if (!pts.length) { console.log(`metrics ${m}: no data`); continue; }
  const vals = pts.map((p) => p.v); const max = Math.max(...vals); const avg = vals.reduce((a, b) => a + b, 0) / vals.length;
  console.log(`metrics ${m}: ${pts.length} hourly points from ${pts[0].t} | average ${avg.toFixed(4)} | max ${max.toFixed(4)}`);
  if (m === 'cpu') {
    const base = [...vals].sort((a, b) => a - b)[Math.floor(vals.length / 2)];
    const busy = pts.filter((p) => p.v > Math.max(base * 5, 0.05));
    console.log(`  idle level (median) ${base.toFixed(4)} CPU; hours clearly above idle (>5x median and >0.05 CPU): ${busy.length}`);
    for (const p of busy.slice(-40)) console.log(`   busy hour ${p.t.slice(0, 13)}  cpu ${p.v.toFixed(3)}`);
  }
}
const logs = await rn(`/logs?ownerId=${svc.ownerId}&resource=${W}&limit=100&direction=backward&startTime=${start.toISOString()}`);
const lines = (logs.body?.logs || []).map((l) => `${l.timestamp.slice(0, 16)} ${String(l.message).slice(0, 120)}`);
console.log(`worker log lines (latest 100, last 30 days): ${lines.length}`);
const kinds = {}; for (const l of lines) { const k = l.slice(17).replace(/\d+/g, '#').slice(0, 60); kinds[k] = (kinds[k] || 0) + 1; }
for (const [k, n] of Object.entries(kinds).sort((a, b) => b[1] - a[1]).slice(0, 15)) console.log(`  ${n}x ${k}`);
