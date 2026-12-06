// Creates Skyfly's video worker on Render (approved by the owner: Background Worker, Starter plan), next to the
// existing "skyfly" web service, in the same workspace and region, using the same database. Mirrors render.yaml.
//
//   node scripts/provision-video-worker.mjs           -> dry run: shows the plan and cost, creates nothing
//   node scripts/provision-video-worker.mjs --apply   -> creates "skyfly-video", waits for its deploy
//
// Safety: touches only the workspace of the "skyfly" web service; never changes the web service or the database;
// refuses to create a second worker (if "skyfly-video" exists it only reports its state). The database address is
// read from the web service's own settings and copied to the worker without ever being printed.
const API = 'https://api.render.com/v1';
const KEY = process.env.RENDER_API_KEY;
const APPLY = process.argv.includes('--apply');
const NAME = 'skyfly-video';
const PLAN = 'starter';
const PRICE = '$7/month (Render Starter instance: 512 MB RAM, 0.5 CPU; billed by the second while it exists)';
const REPO = 'https://github.com/roseskincare9-code/skyfly';
if (!KEY) { console.error('RENDER_API_KEY is not set'); process.exit(1); }

async function api(method, path, body) {
  const res = await fetch(`${API}${path}`, {
    method, headers: { Authorization: `Bearer ${KEY}`, Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(60000),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  if (!res.ok) throw new Error(`${method} ${path.replace(/env-vars.*/, 'env-vars')} -> HTTP ${res.status}: ${String(json?.message || text).slice(0, 300)}`);
  return json;
}
const unwrap = (list, k) => (list || []).map((x) => x[k] ?? x);
const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });

let web = null; let worker = null;
for (const o of unwrap(await api('GET', '/owners?limit=50'), 'owner')) {
  const services = unwrap(await api('GET', `/services?ownerId=${encodeURIComponent(o.id)}&limit=100`), 'service');
  web ||= services.find((s) => s.name === 'skyfly' && s.type === 'web_service');
  worker ||= services.find((s) => s.name === NAME);
}
if (!web) { console.error('The "skyfly" web service was not found.'); process.exit(1); }
const region = web.serviceDetails?.region ?? 'frankfurt';
console.log(`Web service: skyfly (${web.serviceDetails?.plan ?? '?'} plan, ${region}), branch ${web.branch}`);

const report = async (svc) => {
  const d = unwrap(await api('GET', `/services/${svc.id}/deploys?limit=1`), 'deploy')[0];
  console.log(`Worker: ${svc.name} (${svc.type}, plan ${svc.serviceDetails?.plan ?? '?'}, ${svc.serviceDetails?.region ?? '?'}${svc.suspended === 'suspended' ? ', SUSPENDED' : ''})`);
  console.log(`  start command: ${svc.serviceDetails?.envSpecificDetails?.startCommand ?? '?'}; latest deploy: ${d?.status ?? 'none'} (commit ${d?.commit?.id?.slice(0, 7) ?? '?'}, ${d?.finishedAt ?? d?.createdAt ?? ''})`);
  return d;
};
if (worker) {
  console.log(`"${NAME}" already exists: nothing created.`);
  const d = await report(worker);
  process.exit(d?.status === 'live' ? 0 : 1);
}

console.log(`
Plan:
  Background Worker "${NAME}"   plan ${PLAN}, region ${region}, Node 22, repo ${REPO} (branch ${web.branch ?? 'main'}, auto-deploy)
    build: npm ci --omit=dev   start: npm run worker
    env:   NODE_ENV=production, NODE_VERSION=22, DATABASE_URL and DATABASE_SSL copied from the skyfly web service (never shown)
  Cost: ${PRICE}. The web service and the database are not changed.`);
if (!APPLY) { console.log('\nDRY RUN: nothing was created.'); process.exit(0); }

const env = Object.fromEntries(unwrap(await api('GET', `/services/${web.id}/env-vars?limit=100`), 'envVar').map((e) => [e.key, e.value ?? '']));
if (!env.DATABASE_URL) { console.error('The web service has no DATABASE_URL setting to share.'); process.exit(1); }
console.log(`\nCreating ${NAME} ...`);
const created = await api('POST', '/services', {
  type: 'background_worker', name: NAME, ownerId: web.ownerId, repo: REPO, branch: web.branch ?? 'main', autoDeploy: 'yes',
  envVars: [
    { key: 'NODE_ENV', value: 'production' },
    { key: 'NODE_VERSION', value: '22' },
    { key: 'DATABASE_URL', value: env.DATABASE_URL },
    { key: 'DATABASE_SSL', value: env.DATABASE_SSL ?? 'false' },
  ],
  serviceDetails: { runtime: 'node', plan: PLAN, region, envSpecificDetails: { buildCommand: 'npm ci --omit=dev', startCommand: 'npm run worker' } },
});
const svc = created.service ?? created;
console.log(`  created ${svc.name} (${svc.id})`);
let d = null;
for (let i = 0; i < 90; i += 1) {
  await sleep(10000);
  d = unwrap(await api('GET', `/services/${svc.id}/deploys?limit=1`), 'deploy')[0];
  console.log(`  deploy: ${d?.status ?? 'pending'}`);
  if (['live', 'build_failed', 'update_failed', 'canceled', 'deactivated'].includes(d?.status)) break;
}
await report(await api('GET', `/services/${svc.id}`));
process.exit(d?.status === 'live' ? 0 : 1);
