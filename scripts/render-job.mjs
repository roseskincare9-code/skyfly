// Runs ONE allowed Skyfly script as a Render one-off job on the Skyfly service (same build, database and
// server keys as the live app; nothing is exposed outside Render), waits for it and prints its output.
// Only scripts in ALLOWED can run, with only the listed settings (digits / fixed words), so a workflow input
// can never become a shell command.   RENDER_API_KEY=… JOB=validate-media-buyer node scripts/render-job.mjs
const API = 'https://api.render.com/v1';
const SERVICE_ID = 'srv-db8dgdhsrm7s73e959qg';
const ALLOWED = {
  // runnerEnv: on a Render plan without one-off jobs (free tier), this script can instead run on the GitHub
  // runner with ONLY these settings read from the skyfly service (masked in the log; never printed).
  'ai-check': { script: 'scripts/ai-check.mjs', vars: {}, marker: 'aic', runnerEnv: ['OPENAI_API_KEY', 'OPENAI_MODEL', 'OPENAI_REASONING_EFFORT', 'OPENAI_TIMEOUT_MS'] },
  'validate-media-buyer': { script: 'scripts/validate-media-buyer.mjs', vars: { BUSINESS_ID: /^\d+$/, AD_ACCOUNT: /^\d{5,20}$/, PAGE_ID: /^\d{5,30}$/, INSTAGRAM_ID: /^(\d{5,30}|none)$/, PIXEL_ID: /^\d{5,30}$/, DESTINATION_SLUG: /^[a-z0-9-]{1,60}$/, STEPS: /^(check|identity|plan|build|sync)(,(check|identity|plan|build|sync))*$/ }, marker: 'mbv' },
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function render(path, { method = 'GET', body } = {}) {
  const res = await fetch(`${API}${path}`, {
    method, headers: { Authorization: `Bearer ${process.env.RENDER_API_KEY}`, Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(30000),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`Render API ${method} ${path} → HTTP ${res.status} ${text.slice(0, 200)}`);
  return text ? JSON.parse(text) : null;
}
if (!process.env.RENDER_API_KEY) throw new Error('RENDER_API_KEY is not set');
const job = ALLOWED[process.env.JOB];
if (!job) throw new Error(`JOB must be one of ${Object.keys(ALLOWED).join(', ')}`);
const assigns = [];
for (const [k, re] of Object.entries(job.vars)) {
  const v = String(process.env[k] ?? '').trim();
  if (!v) continue;
  if (!re.test(v)) throw new Error(`${k} has an invalid value`);
  assigns.push(`${k}=${v}`);
}
const svc = await render(`/services/${SERVICE_ID}`);
if ((svc.name ?? svc.service?.name) !== 'skyfly') throw new Error('Not the Skyfly service');
const startCommand = `${assigns.length ? `${assigns.join(' ')} ` : ''}node ${job.script}`;
console.log(`Starting a one-off job on skyfly: ${startCommand}`);
let started;
try { started = await render(`/services/${SERVICE_ID}/jobs`, { method: 'POST', body: { startCommand } }); } catch (e) {
  if (!/free tier plans are not supported for jobs/.test(e.message) || !job.runnerEnv) throw e;
  // Same script, same commit, with the live service's own settings for this check (nothing else is copied).
  console.log(`Render one-off jobs are not available on this plan; running the same script here with the skyfly service's ${job.runnerEnv.join(', ')} settings (values masked).`);
  const live = Object.fromEntries((await render(`/services/${SERVICE_ID}/env-vars?limit=100`)).map((e) => e.envVar ?? e).map((e) => [e.key, e.value ?? '']));
  const env = { PATH: process.env.PATH, HOME: process.env.HOME, NODE_ENV: 'production', SESSION_SECRET: 'runner-check-only-'.padEnd(40, 'x'), PUBLIC_BASE_URL: 'https://getskyfly.com', DATABASE_URL: 'postgres://unused@localhost/unused' };
  for (const k of job.runnerEnv) if (live[k]) { console.log(`::add-mask::${live[k]}`); env[k] = live[k]; }
  for (const k of job.runnerEnv) console.log(`  ${k}: ${live[k] ? `set on skyfly (${live[k].length} characters)` : 'not set on skyfly'}`);
  const { spawnSync } = await import('node:child_process');
  const r = spawnSync('node', [job.script], { env, encoding: 'utf8' });
  console.log('----- output -----'); console.log(`${r.stdout ?? ''}${r.stderr ? `\n${r.stderr.split('\n').slice(0, 5).join('\n')}` : ''}`.trim()); console.log('------------------');
  process.exit(r.status === 0 ? 0 : 1);
}
const id = started.id ?? started.job?.id;
let j = started;
for (let i = 0; i < 120 && !['succeeded', 'failed', 'canceled'].includes(j.status); i += 1) { await sleep(10000); j = await render(`/services/${SERVICE_ID}/jobs/${id}`); }
console.log(`Job ${id}: ${j.status} (started ${j.startedAt ?? '?'}, finished ${j.finishedAt ?? '?'})`);
// The job's own output, from Render's log store (it can take a few seconds to arrive).
const ownerId = svc.ownerId ?? svc.service?.ownerId;
let lines = [];
for (let i = 0; i < 12 && !lines.length; i += 1) {
  await sleep(5000);
  const start = new Date(new Date(j.createdAt ?? Date.now() - 3600000).getTime() - 60000).toISOString();
  const r = await render(`/logs?ownerId=${encodeURIComponent(ownerId)}&resource=${id}&limit=500&direction=forward&startTime=${encodeURIComponent(start)}`).catch((e) => ({ error: e.message }));
  if (r.error) console.log(`Job logs not readable: ${r.error}`);
  lines = (r.logs ?? []).map((l) => l.message);
  // Fallback: the same lines in the service's own log stream (each carries the job's marker).
  if (!lines.length) {
    const s2 = await render(`/logs?ownerId=${encodeURIComponent(ownerId)}&resource=${SERVICE_ID}&text=${job.marker}&limit=500&direction=forward&startTime=${encodeURIComponent(start)}`).catch(() => ({}));
    lines = (s2.logs ?? []).map((l) => l.message).filter((m) => m.startsWith(`${job.marker} `));
  }
}
console.log('----- job output -----');
console.log(lines.length ? lines.join('\n') : '(no output found in Render logs)');
console.log('----------------------');
process.exit(j.status === 'succeeded' ? 0 : 1);
