// Diagnostic branch only, read-only: every app start-up in the Render logs (last 8 days) and the deploy times,
// so cold starts after sleeping can be told apart from deploy restarts. Prints times only.
const API = 'https://api.render.com/v1'; const ID = 'srv-db8dgdhsrm7s73e959qg';
const rn = async (p) => { const r = await fetch(API + p, { headers: { Authorization: `Bearer ${process.env.RENDER_API_KEY}`, Accept: 'application/json' } }); return r.json().catch(() => ({})); };
const svc = await rn(`/services/${ID}`);
const deploys = (await rn(`/services/${ID}/deploys?limit=60`)).map((d) => d.deploy || d).map((d) => Date.parse(d.finishedAt || d.createdAt));
async function find(text, days) {
  const out = []; let end = ''; const start = new Date(Date.now() - days * 864e5).toISOString();
  for (let i = 0; i < 60; i += 1) {
    const r = await rn(`/logs?ownerId=${svc.ownerId}&resource=${ID}&limit=100&direction=backward&text=${encodeURIComponent(text)}&startTime=${start}${end}`);
    if (!r.logs) { console.log('logs error', JSON.stringify(r).slice(0, 200)); break; }
    out.push(...r.logs); if (!r.hasMore || !r.nextEndTime) break; end = `&endTime=${encodeURIComponent(r.nextEndTime)}`;
  }
  return out.map((l) => Date.parse(l.timestamp)).sort((a, b) => a - b);
}
const starts = await find('Skyfly listening on port', 9);
console.log(`app start-ups found: ${starts.length} (oldest log line available: ${starts[0] ? new Date(starts[0]).toISOString() : 'none'})`);
for (const t of starts) {
  const nearDeploy = deploys.some((d) => Math.abs(d - t) < 10 * 60e3);
  console.log(`${new Date(t).toISOString().slice(0, 16)}  ${nearDeploy ? 'deploy restart' : 'START WITHOUT A DEPLOY (woke from sleep or restarted by Render)'}`);
}
const stops = await find('SIGTERM', 9);
console.log(`\nshutdown signals (SIGTERM) logged: ${stops.length}`); for (const t of stops) console.log(`  ${new Date(t).toISOString().slice(0, 16)}`);
