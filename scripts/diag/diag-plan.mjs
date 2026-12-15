// Diagnostic branch only. "check": read-only — the service's plan and Render's published Starter price.
// "upgrade": changes ONLY the instance plan of srv-db8dgdhsrm7s73e959qg from free to starter (owner-approved), then
// waits for the service to be live on the new plan. No other setting is sent.
const API = 'https://api.render.com/v1'; const ID = 'srv-db8dgdhsrm7s73e959qg';
const rn = async (p, o = {}) => { const r = await fetch(API + p, { ...o, headers: { Authorization: `Bearer ${process.env.RENDER_API_KEY}`, Accept: 'application/json', 'Content-Type': 'application/json' }, body: o.body ? JSON.stringify(o.body) : undefined }); return { status: r.status, body: await r.json().catch(() => null) }; };
const show = (s) => `name ${s.name} | plan ${s.serviceDetails?.plan} | instances ${s.serviceDetails?.numInstances} | region ${s.serviceDetails?.region} | suspended ${s.suspended} | branch ${s.branch} | autoDeploy ${s.autoDeploy} | updatedAt ${s.updatedAt}`;
const before = await rn(`/services/${ID}`);
console.log(`service now: ${show(before.body)}`);
const owner = await rn(`/owners/${before.body.ownerId}`);
console.log(`workspace type: ${owner.body?.type} | name ${owner.body?.name ? '[workspace]' : '?'}`);
if (process.argv[2] === 'check') {
  const html = await (await fetch('https://render.com/pricing')).text();
  const text = html.replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/g, ' ').replace(/<[^>]+>/g, ' ').replace(/&[a-z#0-9]+;/g, ' ').replace(/\s+/g, ' ');
  for (const k of ['Starter', 'Hobby', 'prorated', 'per second', 'Bandwidth', 'Build pipeline', 'Free']) {
    let i = -1, n = 0; while ((i = text.indexOf(k, i + 1)) >= 0 && n < 3) { console.log(`[pricing page] …${text.slice(Math.max(0, i - 80), i + 160)}…`); n += 1; }
  }
} else if (process.argv[2] === 'upgrade') {
  if (before.body.serviceDetails?.plan !== 'free') { console.log('Not on the free plan: nothing changed.'); process.exit(0); }
  let r = await rn(`/services/${ID}`, { method: 'PATCH', body: { serviceDetails: { plan: 'starter' } } });
  if (r.status === 400 && /plan/i.test(JSON.stringify(r.body))) { console.log(`'starter' refused: ${JSON.stringify(r.body).slice(0, 200)}; trying the same $7 plan by its new name`); r = await rn(`/services/${ID}`, { method: 'PATCH', body: { serviceDetails: { plan: '0.5c-512mb' } } }); }
  console.log(`upgrade request: HTTP ${r.status} ${r.status >= 300 ? JSON.stringify(r.body).slice(0, 300) : ''}`);
  if (r.status >= 300) process.exit(1);
  for (let i = 0; i < 60; i += 1) {
    await new Promise((x) => setTimeout(x, 10000));
    const s = (await rn(`/services/${ID}`)).body; const d = (await rn(`/services/${ID}/deploys?limit=1`)).body?.[0]?.deploy;
    console.log(`${new Date().toISOString().slice(11, 19)} plan ${s.serviceDetails?.plan} | latest deploy ${d?.status} ${d?.commit?.id?.slice(0, 7) ?? ''} ${d?.trigger ?? ''}`);
    if (s.serviceDetails?.plan !== 'free' && (!d || !/progress|pending|created/.test(d.status))) break;
  }
  console.log(`service after: ${show((await rn(`/services/${ID}`)).body)}`);
}
