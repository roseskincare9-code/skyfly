// Diagnostic branch only (never merged), read-only. Render service events (types, times, status codes; no log lines)
// and page timings for the public pages from a GitHub runner, including the first request after the service has slept.
const RK = process.env.RENDER_API_KEY;
const rn = async (p) => { const r = await fetch(`https://api.render.com/v1${p}`, { headers: { Authorization: `Bearer ${RK}`, Accept: 'application/json' } }); return r.ok ? r.json() : { error: `HTTP ${r.status}` }; };
const ID = 'srv-db8dgdhsrm7s73e959qg';
const svc = await rn(`/services/${ID}`);
console.log(`SERVICE plan=${svc.serviceDetails?.plan} region=${svc.serviceDetails?.region} instances=${svc.serviceDetails?.numInstances} suspended=${svc.suspended}`);
const ev = await rn(`/services/${ID}/events?limit=100`);
if (ev.error) console.log(`EVENTS ${ev.error}`);
else {
  const list = ev.map((x) => x.event ?? x).filter((e) => Date.parse(e.timestamp) > Date.now() - 7 * 864e5);
  const by = {}; for (const e of list) by[e.type] = (by[e.type] ?? 0) + 1;
  console.log(`EVENTS last 7 days: ${list.length}; by type: ${Object.entries(by).map(([k, v]) => `${k} ${v}`).join(', ')}`);
  for (const e of list.filter((x) => !/^(deploy_started|build_started)$/.test(x.type))) {
    const d = e.details || {};
    const code = d.status ?? d.reason?.nonZeroExit ?? d.exitCode ?? '';
    console.log(`EVENT ${e.timestamp} ${e.type}${code !== '' ? ` status/exit ${String(code).replace(/[^\w.-]/g, '').slice(0, 20)}` : ''}${d.reason && typeof d.reason === 'object' ? ` reason-keys ${Object.keys(d.reason).join('/')}` : ''}`);
  }
}
// Page timings from the runner (US/EU GitHub region): status, redirect target path, and timings.
const pages = ['/', '/healthz', '/login', '/admin/login', '/signup', '/forgot-password', '/pricing'];
const timed = async (url) => {
  const t = Date.now();
  try { const r = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(90000) }); await r.arrayBuffer(); const loc = r.headers.get('location'); return `HTTP ${r.status}${loc ? ` → ${new URL(loc, url).pathname}` : ''} in ${Date.now() - t} ms`; }
  catch (err) { return `FAILED ${err.cause?.code ?? err.name} after ${Date.now() - t} ms`; }
};
for (const host of ['getskyfly.com', 'www.getskyfly.com', 'skyfly-gybf.onrender.com']) for (const p of pages) console.log(`PAGE https://${host}${p} ${await timed(`https://${host}${p}`)}`);
for (const u of ['http://getskyfly.com/', 'http://www.getskyfly.com/']) console.log(`PAGE ${u} ${await timed(u)}`);
// Repeated health checks: latency distribution.
const ts = [];
for (let i = 0; i < 20; i += 1) { const t = Date.now(); const r = await fetch('https://getskyfly.com/healthz').catch(() => null); ts.push(r?.ok ? Date.now() - t : -1); }
const ok = ts.filter((x) => x >= 0).sort((a, b) => a - b);
console.log(`HEALTHZ x20: ok ${ok.length}/20; min ${ok[0]} ms, median ${ok[Math.floor(ok.length / 2)]} ms, max ${ok.at(-1)} ms`);
