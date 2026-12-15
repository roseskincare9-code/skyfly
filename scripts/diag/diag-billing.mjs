// Diagnostic branch only, READ-ONLY: what the Render workspace runs and on which plans, so payments can be
// matched to items. Prints no email, workspace name, key or secret (public log). Changes nothing.
const API = 'https://api.render.com/v1';
const rn = async (p) => { const r = await fetch(API + p, { headers: { Authorization: `Bearer ${process.env.RENDER_API_KEY}`, Accept: 'application/json' } }); return { status: r.status, body: await r.json().catch(() => null) }; };
const owners = await rn('/owners?limit=20');
console.log(`workspaces this key can see: ${(owners.body || []).length}`);
for (const o of (owners.body || []).map((x) => x.owner || x)) {
  console.log(`\n=== workspace ${o.id} | type ${o.type} | 2FA ${o.twoFactorAuthEnabled ?? '?'} | ${Object.keys(o).filter((k) => !['id', 'name', 'email', 'type', 'twoFactorAuthEnabled'].includes(k)).map((k) => `${k} ${JSON.stringify(o[k])}`).join(' | ')}`);
  const svcs = (await rn(`/services?ownerId=${o.id}&limit=100`)).body || [];
  console.log(`services: ${svcs.length}`);
  for (const s of svcs.map((x) => x.service || x)) console.log(`  SERVICE ${s.name} | ${s.id} | type ${s.type} | plan ${s.serviceDetails?.plan ?? '-'} | instances ${s.serviceDetails?.numInstances ?? '-'} | region ${s.serviceDetails?.region ?? '-'} | suspended ${s.suspended} | created ${String(s.createdAt).slice(0, 10)} | updated ${String(s.updatedAt).slice(0, 10)}`);
  const pg = (await rn(`/postgres?ownerId=${o.id}&limit=100`)).body || [];
  console.log(`databases: ${pg.length}`);
  for (const d of pg.map((x) => x.postgres || x)) console.log(`  POSTGRES ${d.name} | ${d.id} | plan ${d.plan} | disk ${d.diskSizeGB ?? '?'} GB | version ${d.version} | status ${d.status} | suspended ${d.suspended} | created ${String(d.createdAt).slice(0, 10)} | expires ${d.expiresAt ?? '-'} | HA ${d.highAvailabilityEnabled ?? '-'}`);
  const kv = (await rn(`/key-value?ownerId=${o.id}&limit=100`)).body || [];
  console.log(`key-value stores: ${Array.isArray(kv) ? kv.length : 'n/a'}`);
  for (const k of (Array.isArray(kv) ? kv : []).map((x) => x.keyValue || x)) console.log(`  KEYVALUE ${k.name} | plan ${k.plan} | created ${String(k.createdAt).slice(0, 10)}`);
  const disks = (await rn(`/disks?ownerId=${o.id}&limit=100`)).body || [];
  console.log(`disks: ${Array.isArray(disks) ? disks.length : 'n/a'}`);
  for (const k of (Array.isArray(disks) ? disks : []).map((x) => x.disk || x)) console.log(`  DISK ${k.name} | ${k.sizeGB} GB | service ${k.serviceId} | created ${String(k.createdAt).slice(0, 10)}`);
  const envg = (await rn(`/env-groups?ownerId=${o.id}&limit=100`)).body || [];
  console.log(`environment groups: ${Array.isArray(envg) ? envg.length : 'n/a'} (free)`);
}
for (const p of ['/billing', '/invoices', '/owners/me/billing']) { const r = await rn(p); console.log(`billing endpoint ${p}: HTTP ${r.status}`); }
