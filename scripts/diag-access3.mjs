// Diagnostic branch only, read-only: what the Render logs API returns for the skyfly service (counts and label names only).
const RK = process.env.RENDER_API_KEY;
const rn = async (p) => { const r = await fetch(`https://api.render.com/v1${p}`, { headers: { Authorization: `Bearer ${RK}`, Accept: 'application/json' } }); return r.ok ? r.json() : { error: `HTTP ${r.status} ${(await r.text()).slice(0, 160)}` }; };
const svc = await rn('/services/srv-db8dgdhsrm7s73e959qg');
const base = `/logs?ownerId=${encodeURIComponent(svc.ownerId)}&resource=${svc.id}&limit=100&direction=backward`;
for (const q of ['', '&type=request', '&type=app', '&type=build']) {
  const r = await rn(base + q);
  if (r.error) { console.log(`type${q || '=any'}: ${r.error}`); continue; }
  const L = r.logs || [];
  const types = {}; const names = new Set();
  for (const l of L) { for (const x of l.labels || []) { names.add(x.name); if (x.name === 'type') types[x.value] = (types[x.value] ?? 0) + 1; } }
  console.log(`type${q || '=any'}: ${L.length} entries${L.length ? ` (${L[L.length - 1].timestamp} → ${L[0].timestamp})` : ''}; types ${JSON.stringify(types)}; label names: ${[...names].join(', ')}; hasMore ${r.hasMore}`);
}
const r = await rn(`${base}&type=request&startTime=${encodeURIComponent(new Date(Date.now() - 7 * 864e5).toISOString())}`);
console.log(`type=request, last 7 days: ${r.error ?? `${(r.logs || []).length} entries`}`);
