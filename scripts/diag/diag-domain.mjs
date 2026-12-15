// Diagnostic branch only (never merged), read-only. Domain registration, DNS, certificate history, Render custom
// domains, deploy and event history, and network tests from Nigerian networks. Changes nothing anywhere.
import { execSync } from 'node:child_process';
const sh = (c, t = 60000) => { try { return execSync(c, { encoding: 'utf8', timeout: t, stdio: ['ignore', 'pipe', 'pipe'] }).trim(); } catch (e) { return `ERR ${((e.stdout || '') + (e.stderr || e.message)).trim()}`.slice(0, 600); } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const H = 'getskyfly.com'; const R = 'skyfly-gybf.onrender.com';
const J = async (u, o = {}) => { try { const r = await fetch(u, { ...o, signal: AbortSignal.timeout(40000) }); return { status: r.status, body: await r.json().catch(() => null) }; } catch (e) { return { status: 0, error: e.message }; } };

console.log('==================== 1. REGISTRATION (RDAP, the official registry record)');
const rd = await J(`https://rdap.org/domain/${H}`);
if (rd.body) {
  const b = rd.body;
  console.log(`status: ${(b.status || []).join(', ')}`);
  for (const e of b.events || []) console.log(`event: ${e.eventAction} ${e.eventDate}`);
  console.log(`nameservers: ${(b.nameservers || []).map((n) => n.ldhName).join(', ')}`);
  const reg = (b.entities || []).find((e) => (e.roles || []).includes('registrar'));
  console.log(`registrar: ${reg ? (reg.vcardArray?.[1]?.find((x) => x[0] === 'fn')?.[3] ?? reg.handle) : '?'}`);
  console.log(`DNSSEC signed at registry: ${b.secureDNS?.delegationSigned}`);
} else console.log(`RDAP ${rd.status} ${rd.error || ''}`);

console.log('\n==================== 2. DNS records now (authoritative and public resolvers)');
const ns = sh(`dig +short NS ${H}`).split('\n').filter(Boolean);
console.log(`NS: ${ns.join(', ')}`);
console.log(`SOA: ${sh(`dig +short SOA ${H}`)}`);
for (const n of ns.slice(0, 2)) for (const [name, t] of [[H, 'A'], [H, 'AAAA'], [`www.${H}`, 'CNAME'], [`www.${H}`, 'A'], [H, 'CAA'], [H, 'HTTPS'], [H, 'DS']]) console.log(`@${n} ${name} ${t}: ${sh(`dig +short +norec @${n} ${name} ${t}`).replace(/\n/g, ' ; ') || '(none)'}`);
for (const r of ['1.1.1.1', '8.8.8.8', '9.9.9.9', '208.67.222.222']) console.log(`resolver ${r}: ${H} A ${sh(`dig +short @${r} ${H} A`).replace(/\n/g, ',')} | DNSSEC ${/ad;|flags:.* ad/.test(sh(`dig +dnssec @${r} ${H} A | grep flags`)) ? 'validated' : 'not signed / not validated'} | ${R} A ${sh(`dig +short @${r} ${R} A`).replace(/\n/g, ',')}`);
console.log(`DNSSEC chain: ${sh(`dig +short DS ${H} @1.1.1.1`) || 'no DS record (zone not DNSSEC-signed)'}`);

console.log('\n==================== 3. CERTIFICATES served now (both addresses)');
for (const h of [H, `www.${H}`, R]) {
  const chain = sh(`echo | openssl s_client -connect ${h}:443 -servername ${h} -showcerts 2>/dev/null | awk '/BEGIN CERT/,/END CERT/' > /tmp/c.pem; csplit -s -z -f /tmp/cc- /tmp/c.pem '/BEGIN CERT/' '{*}' 2>/dev/null; for f in /tmp/cc-*; do openssl x509 -in $f -noout -subject -issuer -startdate -enddate -ext subjectAltName 2>/dev/null | tr '\\n' ' '; echo; openssl x509 -in $f -noout -text 2>/dev/null | grep -m1 'Public Key Algorithm' ; done; rm -f /tmp/cc-*`);
  console.log(`-- ${h}\n${chain}`);
  console.log(`   TLS 1.2 only: ${sh(`echo | openssl s_client -connect ${h}:443 -servername ${h} -tls1_2 2>&1 | grep -E 'Protocol|Cipher is' | head -2 | tr '\\n' ' '`)}`);
  console.log(`   TLS 1.3: ${sh(`echo | openssl s_client -connect ${h}:443 -servername ${h} -tls1_3 2>&1 | grep -E 'Protocol|Cipher is' | head -2 | tr '\\n' ' '`)}`);
  console.log(`   OCSP stapled: ${sh(`echo | openssl s_client -connect ${h}:443 -servername ${h} -status 2>&1 | grep -m1 'OCSP Response Status' || echo none`)}`);
}

console.log('\n==================== 4. CERTIFICATE HISTORY (public Certificate Transparency logs, last 120 days)');
const ct = await J(`https://crt.sh/?q=${H}&output=json`);
if (Array.isArray(ct.body)) {
  const seen = new Set();
  for (const c of ct.body.sort((a, b) => (a.not_before < b.not_before ? 1 : -1))) {
    if (Date.parse(c.not_before) < Date.now() - 120 * 864e5) continue;
    const k = `${c.not_before}|${c.issuer_name}|${c.name_value}`; if (seen.has(k)) continue; seen.add(k);
    console.log(`${c.not_before.slice(0, 16)} → ${c.not_after.slice(0, 10)} | ${String(c.name_value).replace(/\n/g, ',')} | ${c.issuer_name}`);
  }
} else console.log(`crt.sh ${ct.status} ${ct.error || ''}`);

console.log('\n==================== 5. HTTP versions from here');
console.log(`curl features: ${sh("curl -V | head -1")} | HTTP3 support: ${/HTTP3/.test(sh('curl -V')) ? 'yes' : 'no'}`);
for (const h of [H, R]) {
  console.log(`${h} alt-svc (HTTP/3 offered): ${sh(`curl -sI --http2 https://${h}/login | grep -i alt-svc | tr -d '\\r'`) || 'none'}`);
  if (/HTTP3/.test(sh('curl -V'))) console.log(`${h} HTTP/3: ${sh(`curl -s --http3-only -o /dev/null -w '%{http_code} %{http_version} %{time_total}s' -m 20 https://${h}/login`)}`);
}

console.log('\n==================== 6. RENDER: custom domains, deploys and events (read-only API)');
const API = 'https://api.render.com/v1'; const ID = 'srv-db8dgdhsrm7s73e959qg';
const rn = (p) => J(API + p, { headers: { Authorization: `Bearer ${process.env.RENDER_API_KEY}`, Accept: 'application/json' } });
const cd = await rn(`/services/${ID}/custom-domains?limit=20`);
for (const d of cd.body || []) { const x = d.customDomain || d; console.log(`custom domain: ${x.name} | type ${x.domainType} | verification ${x.verificationStatus} | redirect for ${x.redirectForName || '-'} | created ${x.createdAt} | server ${JSON.stringify(x.server || {})}`); }
const svc = await rn(`/services/${ID}`);
if (svc.body) { const s = svc.body; console.log(`service: suspended ${s.suspended} | autoDeploy ${s.autoDeploy} | branch ${s.branch} | updatedAt ${s.updatedAt} | plan ${s.serviceDetails?.plan} | region ${s.serviceDetails?.region} | healthCheckPath ${s.serviceDetails?.healthCheckPath || '(none)'} | url ${s.serviceDetails?.url}`); }
const dep = await rn(`/services/${ID}/deploys?limit=40`);
console.log('deploys (newest first):');
for (const d of dep.body || []) { const x = d.deploy || d; console.log(`  ${String(x.finishedAt || x.createdAt).slice(0, 16)} ${x.status.padEnd(22)} ${x.trigger || ''} ${x.commit?.id?.slice(0, 7) || ''} ${String(x.commit?.message || '').split('\n')[0].slice(0, 70)}`); }
const ev = await rn(`/services/${ID}/events?limit=100`);
console.log('events (newest first):');
for (const e of ev.body || []) { const x = e.event || e; const det = { ...(x.details || {}) }; delete det.deployId; console.log(`  ${String(x.timestamp).slice(0, 16)} ${x.type} ${JSON.stringify(det).slice(0, 160)}`); }

console.log('\n==================== 7. NIGERIAN NETWORKS: DNS, packet loss, route, HTTPS (Globalping)');
const GP = 'https://api.globalping.io/v1';
async function gp(body) {
  const res = await fetch(`${GP}/measurements`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const j = await res.json().catch(() => ({}));
  if (res.status !== 202) return { error: `HTTP ${res.status} ${JSON.stringify(j.error ?? j).slice(0, 200)}` };
  for (let i = 0; i < 60; i += 1) { await sleep(2000); const m = await (await fetch(`${GP}/measurements/${j.id}`)).json(); if (m.status !== 'in-progress') return m; }
  return { error: 'timeout' };
}
const NG = [{ country: 'NG', limit: 12 }];
const who = (p) => `${p.city} AS${p.asn} ${String(p.network).slice(0, 26)}`;
for (const h of [H, R]) {
  const m = await gp({ type: 'dns', target: h, locations: NG, measurementOptions: { query: { type: 'A' } } });
  console.log(`-- DNS ${h} using each probe's own ISP resolver`);
  for (const r of m.results || []) console.log(`  ${who(r.probe)} | resolver ${r.result.resolver} | ${r.result.status === 'finished' ? (r.result.answers || []).map((a) => a.value).join(',') || 'NO ANSWER ' + r.result.statusCodeName : 'FAILED ' + String(r.result.rawOutput).slice(0, 80)} | ${r.result.timings?.total ?? '?'} ms`);
  if (m.error) console.log(`  ${m.error}`);
}
for (const h of [H, R]) {
  const m = await gp({ type: 'ping', target: h, locations: NG, measurementOptions: { packets: 16 } });
  console.log(`-- packet loss / latency to ${h} (16 packets)`);
  for (const r of m.results || []) { const s = r.result.stats || {}; console.log(`  ${who(r.probe)} | ${r.result.status === 'finished' ? `loss ${s.loss}% | avg ${s.avg} ms | min ${s.min} | max ${s.max} | to ${r.result.resolvedAddress}` : 'FAILED ' + String(r.result.rawOutput).slice(0, 80)}`); }
  if (m.error) console.log(`  ${m.error}`);
}
{
  const m = await gp({ type: 'mtr', target: H, locations: [{ country: 'NG', limit: 4 }], measurementOptions: { packets: 6, protocol: 'TCP', port: 443 } });
  console.log(`-- route (TCP 443) to ${H}`);
  for (const r of m.results || []) {
    console.log(`  ${who(r.probe)}:`);
    for (const hop of r.result.hops || []) console.log(`     ${String(hop.resolvedHostname || hop.resolvedAddress || '*').slice(0, 40).padEnd(40)} AS${(hop.asn || []).join('/') || '?'} loss ${hop.stats?.loss}% avg ${hop.stats?.avg} ms`);
  }
  if (m.error) console.log(`  ${m.error}`);
}
for (const h of [H, R]) for (const proto of ['HTTPS', 'HTTP2']) {
  const m = await gp({ type: 'http', target: h, locations: NG, measurementOptions: { protocol: proto, request: { method: 'GET', path: '/login' } } });
  console.log(`-- ${proto} ${h}/login`);
  for (const r of m.results || []) { const x = r.result, t = x.timings || {}; console.log(`  ${who(r.probe)} | ${x.status === 'finished' ? `HTTP ${x.statusCode} | dns ${t.dns} tcp ${t.tcp} tls ${t.tls} first byte ${t.firstByte} total ${t.total} ms | ${x.tls ? x.tls.protocol + ' cert ok ' + x.tls.authorized : ''}` : 'FAILED ' + String(x.rawOutput).slice(0, 100)}`); }
  if (m.error) console.log(`  ${m.error}`);
}
