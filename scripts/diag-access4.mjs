// Diagnostic branch only, read-only: Render service events (48 h) and a masked sample of the app log lines around the latest burst.
const RK = process.env.RENDER_API_KEY;
const rn = async (p) => { const r = await fetch(`https://api.render.com/v1${p}`, { headers: { Authorization: `Bearer ${RK}`, Accept: 'application/json' } }); return r.ok ? r.json() : { error: `HTTP ${r.status} ${(await r.text()).slice(0, 160)}` }; };
const ID = 'srv-db8dgdhsrm7s73e959qg';
const svc = await rn(`/services/${ID}`);
console.log(`SERVICE plan=${svc.serviceDetails?.plan} region=${svc.serviceDetails?.region} instances=${svc.serviceDetails?.numInstances} suspended=${svc.suspended} updatedAt=${svc.updatedAt}`);
const ev = await rn(`/services/${ID}/events?limit=100`);
if (ev.error) console.log(`EVENTS ${ev.error}`);
else for (const e of ev.map((x) => x.event ?? x).filter((e) => Date.parse(e.timestamp) > Date.now() - 4 * 864e5)) {
  const d = e.details || {};
  console.log(`EVENT ${e.timestamp} ${e.type} ${JSON.stringify({ reason: d.reason, status: d.status, deployId: d.deployId, trigger: d.trigger?.manual ?? d.trigger, from: d.fromInstances, to: d.toInstances, exit: d.exitCode ?? d.reason?.nonZeroExit, msg: d.message ?? d.reason?.message }).replace(/"[a-z]+":null,?/g, '').slice(0, 260)}`);
}
const mask = (s) => String(s).replace(/(key|token|secret|password|passphrase)=\S+/gi, '$1=***').replace(/[A-Za-z0-9+/_-]{32,}/g, '<long>').replace(/\b\d{1,3}(\.\d{1,3}){3}\b/g, '<ip>').replace(/[\w.+-]+@[\w-]+\.[\w.]+/g, '<email>').slice(0, 150);
const base = `/logs?ownerId=${encodeURIComponent(svc.ownerId)}&resource=${ID}&type=app&limit=100&direction=backward`;
const pages = []; let end = '';
for (let i = 0; i < 6; i += 1) { const r = await rn(base + end); if (r.error) break; pages.push(...(r.logs || [])); if (!r.hasMore || !r.nextEndTime) break; end = `&endTime=${encodeURIComponent(r.nextEndTime)}`; }
const byMin = {}; for (const l of pages) { const k = l.timestamp.slice(0, 16); byMin[k] = (byMin[k] ?? 0) + 1; }
console.log(`APPLOG ${pages.length} lines; by minute (UTC): ${Object.entries(byMin).reverse().map(([k, v]) => `${k.slice(5).replace('T', ' ')}=${v}`).join(' ')}`);
const seen = new Set();
for (const l of pages.slice().reverse()) { const m = mask(l.message).replace(/\d+/g, '#'); if (seen.has(m.slice(0, 60))) continue; seen.add(m.slice(0, 60)); console.log(`APPLINE ${l.timestamp.slice(0, 19)} ${mask(l.message)}`); if (seen.size > 40) break; }
