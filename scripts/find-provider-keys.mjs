// Finds where the AI and Meta app keys actually are, without showing them: every Render workspace's services
// and environment groups, plus the GitHub Actions secrets passed in (GH_<NAME>). For each candidate it prints
// only where it is, its name, its length, shape hints and the provider's answer (status code).
// APPLY=1: a key that its provider ACCEPTS, found anywhere but not on the Skyfly service, is set on the Skyfly
// service under the name Skyfly reads (one PUT per key, every other setting kept), then ONE redeploy.
// Never changes any other service or group, never deletes anything.   RENDER_API_KEY=… node scripts/find-provider-keys.mjs
const API = 'https://api.render.com/v1';
const SERVICE_ID = 'srv-db8dgdhsrm7s73e959qg';
const WANT = ['OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'META_APP_ID', 'META_APP_SECRET'];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function render(path, { method = 'GET', body } = {}) {
  const res = await fetch(`${API}${path}`, {
    method, headers: { Authorization: `Bearer ${process.env.RENDER_API_KEY}`, Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(30000),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`Render API ${method} ${path.replace(/\/env-vars\/.*/, '/env-vars/…')} → HTTP ${res.status}`);
  return text ? JSON.parse(text) : null;
}
// Which Skyfly setting a variable name stands for (tolerates other spellings such as "openai-key", "CLAUDE_API_KEY").
function canonical(name) {
  const n = name.toUpperCase().replace(/[^A-Z0-9]/g, '_');
  if (/OPENAI/.test(n) && /KEY|TOKEN|SECRET/.test(n) && !/ORG|PROJECT/.test(n)) return 'OPENAI_API_KEY';
  if (/(ANTHROPIC|CLAUDE)/.test(n) && /KEY|TOKEN|SECRET/.test(n)) return 'ANTHROPIC_API_KEY';
  if (/(META|FACEBOOK|FB)_?APP_?ID$/.test(n)) return 'META_APP_ID';
  if (/(META|FACEBOOK|FB)_?APP_?SECRET$/.test(n)) return 'META_APP_SECRET';
  if (/OPENAI|ANTHROPIC|CLAUDE|META_APP|FACEBOOK_APP/.test(n)) return 'related';
  return null;
}
const status = async (url, headers) => { try { return (await fetch(url, { headers, signal: AbortSignal.timeout(20000) })).status; } catch (e) { return `error ${e.message}`; } };
async function check(kind, value, pair) {
  if (kind === 'OPENAI_API_KEY') return status('https://api.openai.com/v1/models', { Authorization: `Bearer ${value}` });
  if (kind === 'ANTHROPIC_API_KEY') return status('https://api.anthropic.com/v1/models', { 'x-api-key': value, 'anthropic-version': '2023-06-01' });
  if (kind === 'META_APP_SECRET' && pair) return status(`https://graph.facebook.com/oauth/access_token?client_id=${encodeURIComponent(pair)}&client_secret=${encodeURIComponent(value)}&grant_type=client_credentials`, {});
  if (kind === 'META_APP_ID') return /^\d{10,20}$/.test(value) ? 'looks like an app ID' : 'not a numeric app ID';
  return 'not checked';
}
const hints = (kind, v) => [
  ...(/^\s|\s$/.test(v) ? ['spaces at the start or end'] : []),
  ...(/^["'`]|["'`]$/.test(v) ? ['quote marks around it'] : []),
  ...(kind === 'OPENAI_API_KEY' && !/^sk-/.test(v.trim()) ? ['does not start with "sk-" (OpenAI API keys do; an org/project ID is not a key)'] : []),
  ...(kind === 'ANTHROPIC_API_KEY' && !/^sk-ant-/.test(v.trim()) ? ['does not start with "sk-ant-"'] : []),
];
const accepted = (s) => s === 200;

if (!process.env.RENDER_API_KEY) throw new Error('RENDER_API_KEY is not set');
const found = [];
// 1. GitHub Actions secrets passed in by the workflow.
for (const k of WANT) { const v = process.env[`GH_${k}`]; if (v) found.push({ where: 'GitHub Actions secret', name: k, kind: k, value: v }); }
// 2. Every Render workspace: services (all types) and environment groups.
const owners = (await render('/owners?limit=20')).map((o) => o.owner ?? o);
for (const o of owners) {
  const services = (await render(`/services?ownerId=${encodeURIComponent(o.id)}&limit=100`)).map((s) => s.service ?? s);
  for (const s of services) {
    // Inventory: which service is which (type, runtime, repository, domains), to verify the production Skyfly service.
    const doms = (await render(`/services/${s.id}/custom-domains?limit=20`).catch(() => [])).map((d) => (d.customDomain ?? d).name);
    const det = s.serviceDetails ?? {};
    console.log(`SERVICE ${s.name} (${s.id})${s.id === SERVICE_ID ? ' ← target of Skyfly automation' : ''} · workspace "${o.name}" · ${s.type ?? '?'} · runtime ${det.runtime ?? det.env ?? '?'} · repo ${s.repo ?? '-'}@${s.branch ?? '-'} · auto-deploy ${s.autoDeploy ?? '?'} · ${s.suspended === 'suspended' ? 'SUSPENDED · ' : ''}url ${det.url ?? '-'} · domains ${doms.join(', ') || '-'} · start "${det.envSpecificDetails?.startCommand ?? det.startCommand ?? '-'}"`);
    const vars = (await render(`/services/${s.id}/env-vars?limit=100`).catch(() => [])).map((e) => e.envVar ?? e);
    for (const v of vars) { const kind = canonical(v.key); if (kind) found.push({ where: `Render workspace "${o.name}", service "${s.name}"${s.id === SERVICE_ID ? ' (SKYFLY)' : ''}`, name: v.key, kind, value: v.value ?? '', onSkyfly: s.id === SERVICE_ID }); }
  }
  const groups = (await render(`/env-groups?ownerId=${encodeURIComponent(o.id)}&limit=50`).catch(() => [])).map((g) => g.envGroup ?? g);
  for (const g of groups) {
    const d = await render(`/env-groups/${g.id}`).catch(() => ({}));
    const linked = (d.serviceLinks ?? g.serviceLinks ?? []).some((l) => l.id === SERVICE_ID);
    for (const v of (d.envVars ?? []).map((e) => e.envVar ?? e)) { const kind = canonical(v.key); if (kind) found.push({ where: `Render workspace "${o.name}", environment group "${g.name}" (${linked ? 'LINKED to skyfly' : 'not linked to skyfly'})`, name: v.key, kind, value: v.value ?? '', onSkyfly: linked && v.key === kind }); }
    for (const f of (d.secretFiles ?? []).map((e) => e.secretFile ?? e)) { const kind = canonical(f.name); if (kind) found.push({ where: `Render workspace "${o.name}", group "${g.name}" secret FILE`, name: f.name, kind, value: String(f.content ?? '').trim() }); }
  }
}
console.log(`Searched ${owners.length} Render workspace(s) and the GitHub Actions secrets.`);
const appIds = found.filter((f) => f.kind === 'META_APP_ID').map((f) => f.value.trim());
for (const f of found) {
  const v = f.value.trim();
  f.status = f.kind === 'related' ? 'not a Skyfly setting' : await check(f.kind, v, f.kind === 'META_APP_SECRET' ? appIds.find((id) => /^\d+$/.test(id)) : null);
  const h = f.kind === 'related' ? [] : hints(f.kind, f.value);
  console.log(`FOUND  ${f.where}: "${f.name}"${f.kind !== f.name ? ` (→ ${f.kind})` : ''} · ${f.value.length} characters${h.length ? ` · ${h.join('; ')}` : ''} · provider: ${f.status === 200 ? 'ACCEPTED (200)' : f.status}`);
}
for (const k of WANT) {
  const all = found.filter((f) => f.kind === k);
  const onSkyfly = all.find((f) => f.onSkyfly);
  const good = all.find((f) => accepted(f.status) || (k === 'META_APP_ID' && f.status === 'looks like an app ID' && found.some((s) => s.kind === 'META_APP_SECRET' && accepted(s.status))));
  console.log(`${k.padEnd(18)} ${onSkyfly ? `on the Skyfly service (${onSkyfly.status === 200 ? 'accepted' : onSkyfly.status})` : 'NOT on the Skyfly service'}${good && !onSkyfly ? ` · a working one is in ${good.where}` : ''}${!all.length ? ' · not found anywhere' : ''}${all.length && !good ? ' · none found is accepted by its provider' : ''}`);
}
if (process.env.APPLY === '1') {
  const svc = await render(`/services/${SERVICE_ID}`);
  if ((svc.name ?? svc.service?.name) !== 'skyfly') throw new Error('Not the Skyfly service');
  let changed = 0;
  const before = (await render(`/services/${SERVICE_ID}/env-vars?limit=100`)).map((e) => (e.envVar ?? e).key);
  for (const k of WANT) {
    const onSkyfly = found.find((f) => f.kind === k && f.onSkyfly && (accepted(f.status) || k === 'META_APP_ID'));
    if (onSkyfly) continue;
    const metaOk = found.some((s) => s.kind === 'META_APP_SECRET' && accepted(s.status));
    const good = found.find((f) => f.kind === k && (accepted(f.status) || (k === 'META_APP_ID' && metaOk && f.status === 'looks like an app ID')));
    if (!good) continue;
    await render(`/services/${SERVICE_ID}/env-vars/${k}`, { method: 'PUT', body: { value: good.value.trim() } });
    console.log(`SET    ${k} on the Skyfly service (from ${good.where})`); changed += 1;
  }
  const after = (await render(`/services/${SERVICE_ID}/env-vars?limit=100`)).map((e) => (e.envVar ?? e).key);
  const lost = before.filter((k) => !after.includes(k));
  if (lost.length) console.log(`WARNING: missing after the change: ${lost.join(', ')}`);
  if (changed) {
    const d = await render(`/services/${SERVICE_ID}/deploys`, { method: 'POST', body: { clearCache: 'do_not_clear' } });
    const id = (d.deploy ?? d).id; let st = '';
    for (let i = 0; i < 90 && !['live', 'build_failed', 'update_failed', 'canceled', 'deactivated'].includes(st); i += 1) { await sleep(10000); st = (await render(`/services/${SERVICE_ID}/deploys/${id}`)).status; }
    console.log(`Redeploy ${id}: ${st}`);
  } else console.log('Nothing to change on the Skyfly service.');
}
