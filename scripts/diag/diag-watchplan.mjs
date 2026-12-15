// Diagnostic branch only, READ-ONLY: wait until the owner changes the skyfly website's plan in the dashboard,
// then report the plan, the restart, health and the login pages. Changes nothing.
const API = 'https://api.render.com/v1'; const ID = 'srv-db8dgdhsrm7s73e959qg';
const rn = async (p) => (await fetch(API + p, { headers: { Authorization: `Bearer ${process.env.RENDER_API_KEY}`, Accept: 'application/json' } })).json().catch(() => null);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let s = await rn(`/services/${ID}`); console.log(`${new Date().toISOString().slice(11, 19)} plan ${s.serviceDetails?.plan} (watching)`);
const t0 = Date.now();
while (s.serviceDetails?.plan === 'free' && Date.now() - t0 < 45 * 60e3) { await sleep(30000); s = await rn(`/services/${ID}`); }
console.log(`${new Date().toISOString().slice(11, 19)} plan ${s.serviceDetails?.plan} | instances ${s.serviceDetails?.numInstances} | suspended ${s.suspended}`);
if (s.serviceDetails?.plan === 'free') { console.log('Plan still Free after 45 minutes: nothing to verify yet.'); process.exit(0); }
for (let i = 0; i < 40; i += 1) {
  const d = (await rn(`/services/${ID}/deploys?limit=1`))?.[0]?.deploy;
  console.log(`${new Date().toISOString().slice(11, 19)} latest deploy ${d?.status} ${d?.commit?.id?.slice(0, 7)} trigger ${d?.trigger}`);
  if (d && !/progress|pending|created/.test(d.status)) break; await sleep(15000);
}
const ev = (await rn(`/services/${ID}/events?limit=8`)) || [];
for (const e of ev.map((x) => x.event || x)) console.log(`event ${String(e.timestamp).slice(0, 19)} ${e.type}`);
const h = await (await fetch('https://getskyfly.com/healthz')).json().catch(() => null);
console.log(`healthz: status ${h?.status} | migrations applied ${h?.migrations?.applied} pending ${h?.migrations?.pending} | video worker alive ${h?.videoWorker?.alive}`);
for (const u of ['https://getskyfly.com/', 'https://getskyfly.com/login', 'https://getskyfly.com/admin/login', 'https://skyfly-gybf.onrender.com/login']) {
  const t = Date.now(); const r = await fetch(u); const b = await r.text();
  console.log(`${u} -> HTTP ${r.status} in ${Date.now() - t} ms | password field ${/type="password"/.test(b)}`);
}
for (const [n, id] of [['skyfly-db', 'dpg-db8dfggm7kps73e0es10-a']]) { const d = await rn(`/postgres/${id}`); console.log(`${n} unchanged: plan ${d?.plan} status ${d?.status}`); }
const v = await rn('/services/srv-dcasm3ivcj2c73b4onag'); console.log(`skyfly-video unchanged: plan ${v?.serviceDetails?.plan} suspended ${v?.suspended}`);
