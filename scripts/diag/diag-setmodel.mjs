// DIAGNOSTIC BRANCH ONLY. Owner-approved (15 Dec 2026): set OPENAI_MODEL=gpt-6.2-sol on the Render "skyfly" web
// service only (one variable, all others untouched), restart it once by redeploying the same commit, and verify.
// Prints names and counts only; no values except OPENAI_MODEL itself.
const API = 'https://api.render.com/v1';
const MODEL = 'gpt-6.2-sol';
async function render(path, { method = 'GET', body } = {}) {
  const res = await fetch(`${API}${path}`, { method, headers: { Authorization: `Bearer ${process.env.RENDER_API_KEY}`, Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(30000) });
  const t = await res.text();
  if (!res.ok) throw new Error(`Render API ${method} ${path.replace(/\/env-vars\/.*/, '/env-vars/…')} → HTTP ${res.status}`);
  return t ? JSON.parse(t) : null;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let svc;
for (const o of (await render('/owners?limit=20')).map((x) => x.owner ?? x)) {
  svc = (await render(`/services?ownerId=${encodeURIComponent(o.id)}&limit=100`)).map((x) => x.service ?? x).find((x) => x.name === 'skyfly' && x.type === 'web_service');
  if (svc) break;
}
if (!svc) throw new Error('skyfly web service not found');
const names = async () => (await render(`/services/${svc.id}/env-vars?limit=100`)).map((x) => (x.envVar ?? x));
const before = await names();
const beforeNames = before.map((e) => e.key).sort();
const fp = (list) => JSON.stringify(list.filter((e) => e.key !== 'OPENAI_MODEL' && e.key !== 'SKYFLY_E2E_PASSWORD_HASH').map((e) => [e.key, e.value]).sort());
console.log(`Service ${svc.name} (${svc.type}, plan ${svc.serviceDetails?.plan}). Variables before: ${before.length}; OPENAI_MODEL before: ${before.find((e) => e.key === 'OPENAI_MODEL')?.value ?? '(not set)'}`);
await render(`/services/${svc.id}/env-vars/OPENAI_MODEL`, { method: 'PUT', body: { value: MODEL } });
const after = await names();
const added = after.map((e) => e.key).filter((k) => !beforeNames.includes(k));
const removed = beforeNames.filter((k) => !after.some((e) => e.key === k));
console.log(`Variables after: ${after.length}; added: ${added.join(',') || 'none'}; removed: ${removed.join(',') || 'none'}; every other variable unchanged: ${fp(before) === fp(after)}; OPENAI_MODEL now: ${after.find((e) => e.key === 'OPENAI_MODEL')?.value}`);
if (removed.length || fp(before) !== fp(after) || after.find((e) => e.key === 'OPENAI_MODEL')?.value !== MODEL) throw new Error('Unexpected variable change — stopping before restart');
const d = await render(`/services/${svc.id}/deploys`, { method: 'POST', body: { clearCache: 'do_not_clear' } });
let id = d ? (d.deploy ?? d).id : null;
for (let i = 0; !id && i < 6; i += 1) { const [l] = await render(`/services/${svc.id}/deploys?limit=1`); id = (l?.deploy ?? l)?.id; if (!id) await sleep(5000); }
console.log(`Restart (redeploy of the same commit): ${id}`);
let dep = {};
for (let i = 0; i < 90 && !['live', 'build_failed', 'update_failed', 'canceled', 'deactivated', 'pre_deploy_failed'].includes(dep.status); i += 1) { await sleep(10000); dep = await render(`/services/${svc.id}/deploys/${id}`); dep = dep.deploy ?? dep; }
console.log(`Deploy ${id}: ${dep.status}, commit ${dep.commit?.id?.slice(0, 7)}, finished ${dep.finishedAt}`);
if (dep.status !== 'live') throw new Error('Deploy did not go live — STOP');
for (const u of ['https://getskyfly.com/healthz', 'https://getskyfly.com/login', 'https://getskyfly.com/']) {
  const r = await fetch(u, { redirect: 'manual', signal: AbortSignal.timeout(30000) }).catch((e) => ({ status: e.message }));
  console.log(`${u} → ${r.status}${u.endsWith('healthz') && r.text ? ` ${(await r.text()).slice(0, 200)}` : ''}`);
}
const others = [];
for (const o of (await render('/owners?limit=20')).map((x) => x.owner ?? x)) for (const s of (await render(`/services?ownerId=${encodeURIComponent(o.id)}&limit=100`)).map((x) => x.service ?? x)) others.push(`${s.name}:${s.suspended}:${s.updatedAt}`);
console.log(`All services (name:suspended:updatedAt): ${others.join(' | ')}`);
