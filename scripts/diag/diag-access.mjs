// Read-only network diagnosis of "ERR_CONNECTION_TIMED_OUT" for getskyfly.com (diagnostic branch only; never merged).
// 1. Globalping (free public probe network; receives only the public hostnames): HTTP with DNS/TCP/TLS/first-byte timings,
//    DNS answers from each probe's own (ISP) resolver, TCP connects to port 443, and MTR paths, from Nigeria and other
//    West African networks, with reference probes elsewhere; IPv4 and IPv6 separately; the same probes reused across hosts.
// 2. DNS from the runner: authoritative Cloudflare name servers and public resolvers; A, AAAA, CNAME, NS, CAA, DNSSEC.
// 3. Cloudflare zone settings and rules (read-only API GETs; the token is never printed).
// 4. Render request logs (last 24 h): by host and status, and by country via the public AfriNIC allocation list,
//    matched on the runner. No visitor IP address is printed or sent anywhere.
import { execSync } from 'node:child_process';

const HOSTS = ['getskyfly.com', 'www.getskyfly.com', 'skyfly-gybf.onrender.com'];
const GP = 'https://api.globalping.io/v1';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const now = () => new Date().toISOString();
const sh = (cmd) => { try { return execSync(cmd, { encoding: 'utf8', timeout: 60000, stdio: ['ignore', 'pipe', 'pipe'] }).trim(); } catch (e) { return `ERR ${(e.stdout || '') + (e.stderr || e.message)}`.trim().slice(0, 300); } };
const h = (t) => console.log(`\n========== ${t}  [${now()}]`);

let budget = 0;
async function gp(body) {
  const res = await fetch(`${GP}/measurements`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const j = await res.json().catch(() => ({}));
  if (res.status !== 202) return { error: `HTTP ${res.status} ${JSON.stringify(j.error ?? j).slice(0, 200)}` };
  budget += j.probesCount ?? 0;
  for (let i = 0; i < 40; i += 1) {
    await sleep(1500);
    const m = await (await fetch(`${GP}/measurements/${j.id}`)).json();
    if (m.status !== 'in-progress') return m;
  }
  return { error: 'timeout waiting for results', id: j.id };
}
const where = (p) => `${p.country}/${p.city} AS${p.asn} ${String(p.network).slice(0, 28)}`;

// Locations: Nigeria first; then other West African countries; references elsewhere.
const WEST_AFRICA = [{ country: 'NG', limit: 6 }, { country: 'GH', limit: 2 }, { country: 'CI', limit: 1 }, { country: 'SN', limit: 1 }, { country: 'BJ', limit: 1 }, { country: 'TG', limit: 1 }];
const REFERENCE = [{ country: 'GB', limit: 1 }, { country: 'DE', limit: 1 }, { country: 'US', limit: 1 }, { country: 'ZA', limit: 1 }, { country: 'KE', limit: 1 }, { country: 'EG', limit: 1 }];

async function httpFrom(locations, host, ipVersion) {
  return gp({ type: 'http', target: host, locations, measurementOptions: { protocol: 'HTTPS', ipVersion, request: { method: 'GET', path: host.startsWith('skyfly-') ? '/admin/login' : '/' } } });
}
function printHttp(m) {
  if (m.error) { console.log(`  ${m.error}`); return; }
  for (const r of m.results) {
    const x = r.result; const t = x.timings || {};
    const ok = x.status === 'finished';
    console.log(`  ${where(r.probe).padEnd(52)} ${ok ? `HTTP ${x.statusCode}` : 'FAILED '} ip=${x.resolvedAddress ?? '-'} dns=${t.dns ?? '-'}ms tcp=${t.tcp ?? '-'}ms tls=${t.tls ?? '-'}ms ttfb=${t.firstByte ?? '-'}ms total=${t.total ?? '-'}ms${ok ? '' : ` :: ${String(x.rawOutput || '').replace(/\s+/g, ' ').slice(0, 140)}`}`);
  }
}

h('1. Runner identity');
console.log(sh('curl -s -m 10 https://ipinfo.io/json | node -e "let d=\'\';process.stdin.on(\'data\',c=>d+=c).on(\'end\',()=>{try{const j=JSON.parse(d);console.log(j.country,j.region,j.org)}catch{console.log(\'unknown\')}})"'));

h('2. DNS from the runner (authoritative and public resolvers)');
const ns = sh('dig +short NS getskyfly.com @1.1.1.1').split('\n').filter(Boolean);
console.log(`NS: ${ns.join(', ')}`);
for (const name of HOSTS) {
  for (const type of ['A', 'AAAA', 'CNAME']) {
    const rows = [...ns.slice(0, 1).map((n) => [`auth ${n}`, n]), ['1.1.1.1', '1.1.1.1'], ['8.8.8.8', '8.8.8.8'], ['9.9.9.9', '9.9.9.9']]
      .map(([label, srv]) => `${label}: ${sh(`dig +short +time=5 +tries=1 ${type} ${name} @${srv}`).replace(/\n/g, ' ') || '(none)'}`);
    console.log(`${name} ${type} → ${rows.join(' | ')}`);
  }
}
console.log(`CAA getskyfly.com: ${sh('dig +short CAA getskyfly.com @1.1.1.1') || '(none)'}`);
console.log(`DNSSEC DS at registry: ${sh('dig +short DS getskyfly.com @8.8.8.8') || '(none: DNSSEC not enabled)'}`);
console.log(`Validating resolver status (8.8.8.8): ${sh("dig +dnssec getskyfly.com A @8.8.8.8 | grep -E 'status:|flags:' | head -2").replace(/\n/g, ' ')}`);
console.log(`SOA: ${sh('dig +short SOA getskyfly.com @1.1.1.1')}`);

h('3. HTTP from the runner, IPv4 and IPv6 separately');
const fmt = "dns=%{time_namelookup}s tcp=%{time_connect}s tls=%{time_appconnect}s ttfb=%{time_starttransfer}s total=%{time_total}s code=%{http_code} ip=%{remote_ip} http=%{http_version}";
for (const name of HOSTS) for (const v of ['-4', '-6']) console.log(`${name} ${v}: ${sh(`curl ${v} -s -o /dev/null -m 30 -w '${fmt}' https://${name}/`)}`);
for (const ip of ['216.24.57.16', '216.24.57.18', '216.24.57.1']) console.log(`getskyfly.com pinned to ${ip}: ${sh(`curl -4 -s -o /dev/null -m 30 --resolve getskyfly.com:443:${ip} -w '${fmt}' https://getskyfly.com/`)}`);
console.log(`TLS certificate (getskyfly.com): ${sh("echo | openssl s_client -connect getskyfly.com:443 -servername getskyfly.com 2>/dev/null | openssl x509 -noout -subject -issuer -dates -ext subjectAltName 2>/dev/null | tr '\\n' ' '")}`);
console.log(`TLS certificate (www.getskyfly.com): ${sh("echo | openssl s_client -connect www.getskyfly.com:443 -servername www.getskyfly.com 2>/dev/null | openssl x509 -noout -subject -dates 2>/dev/null | tr '\\n' ' '")}`);

h('4. Globalping: HTTPS over IPv4, Nigeria and West Africa, then the same probes for the other hosts');
const wa = await httpFrom(WEST_AFRICA, 'getskyfly.com', 4);
console.log(`getskyfly.com /  (IPv4)  measurement ${wa.id ?? '-'}`); printHttp(wa);
if (wa.id) {
  for (const host of HOSTS.slice(1)) {
    const m = await httpFrom(wa.id, host, 4);
    console.log(`${host} ${host.startsWith('skyfly-') ? '/admin/login' : '/'}  (IPv4, same probes)  measurement ${m.id ?? '-'}`); printHttp(m);
  }
  const again = await httpFrom(wa.id, 'getskyfly.com', 4);
  console.log(`getskyfly.com /  (IPv4, same probes, repeat)  measurement ${again.id ?? '-'}`); printHttp(again);
}

h('5. Globalping: reference regions, IPv4');
const ref = await httpFrom(REFERENCE, 'getskyfly.com', 4);
console.log(`getskyfly.com /  (IPv4)`); printHttp(ref);
if (ref.id) { const m = await httpFrom(ref.id, 'skyfly-gybf.onrender.com', 4); console.log('skyfly-gybf.onrender.com /admin/login (IPv4, same probes)'); printHttp(m); }

h('6. Globalping: IPv6 (only probes with IPv6)');
for (const host of ['getskyfly.com', 'skyfly-gybf.onrender.com']) {
  const m = await httpFrom([{ continent: 'AF', limit: 4 }, { continent: 'EU', limit: 2 }], host, 6);
  console.log(`${host} (IPv6)`); printHttp(m);
}

h('7. Globalping: DNS answers from Nigerian and West African probes (their own ISP resolvers)');
for (const [name, type] of [['getskyfly.com', 'A'], ['getskyfly.com', 'AAAA'], ['www.getskyfly.com', 'A'], ['skyfly-gybf.onrender.com', 'A']]) {
  const m = await gp({ type: 'dns', target: name, locations: wa.id ?? WEST_AFRICA, measurementOptions: { query: { type }, protocol: 'UDP' } });
  console.log(`${name} ${type}`);
  if (m.error) { console.log(`  ${m.error}`); continue; }
  for (const r of m.results) {
    const x = r.result;
    const ans = (x.answers || []).map((a) => `${a.type} ${a.value}`).join(', ') || '(no answer)';
    console.log(`  ${where(r.probe).padEnd(52)} ${x.status === 'finished' ? `${x.statusCodeName ?? ''} via ${x.resolver ?? '?'} in ${x.timings?.total ?? '-'}ms: ${ans}` : `FAILED ${String(x.rawOutput || '').slice(0, 100)}`}`);
  }
}

h('8. Globalping: TCP connect to port 443 (IPv4) from the same probes');
for (const target of ['getskyfly.com', '216.24.57.16', '216.24.57.18', 'skyfly-gybf.onrender.com']) {
  const m = await gp({ type: 'ping', target, locations: wa.id ?? WEST_AFRICA, measurementOptions: { protocol: 'TCP', port: 443, packets: 4, ...(/^\d/.test(target) ? {} : { ipVersion: 4 }) } });
  console.log(`${target}:443`);
  if (m.error) { console.log(`  ${m.error}`); continue; }
  for (const r of m.results) { const s = r.result.stats || {}; console.log(`  ${where(r.probe).padEnd(52)} ${r.result.status === 'finished' ? `ip=${r.result.resolvedAddress} loss=${s.loss}% min/avg/max=${s.min}/${s.avg}/${s.max}ms` : `FAILED ${String(r.result.rawOutput || '').slice(0, 100)}`}`); }
}

h('9. Globalping: MTR path (TCP 443, IPv4) from Nigerian probes: last hops');
for (const target of ['getskyfly.com', 'skyfly-gybf.onrender.com']) {
  const m = await gp({ type: 'mtr', target, locations: [{ country: 'NG', limit: 3 }], measurementOptions: { protocol: 'TCP', port: 443, packets: 3, ipVersion: 4 } });
  console.log(`${target}`);
  if (m.error) { console.log(`  ${m.error}`); continue; }
  for (const r of m.results) {
    const hops = (r.result.hops || []).map((x, i) => `${i + 1}:${x.resolvedHostname || x.resolvedAddress || '*'}${x.asn?.length ? `(AS${x.asn.join('/')})` : ''} ${x.stats ? `${x.stats.loss}%/${x.stats.avg}ms` : ''}`);
    console.log(`  ${where(r.probe)}: ${r.result.status} → ip ${r.result.resolvedAddress}\n    ${hops.slice(-6).join('  ')}`);
  }
}
console.log(`\nGlobalping probes used: ${budget}`);

h('10. Cloudflare zone (read-only)');
const CF = process.env.CLOUDFLARE_API_TOKEN;
if (!CF) console.log('No CLOUDFLARE_API_TOKEN secret available to this workflow: zone settings not readable.');
else {
  const cf = async (p) => { const r = await fetch(`https://api.cloudflare.com/client/v4${p}`, { headers: { Authorization: `Bearer ${CF}` } }); const j = await r.json().catch(() => ({})); return { status: r.status, ok: j.success, result: j.result, errors: (j.errors || []).map((e) => `${e.code} ${e.message}`).join('; ') }; };
  const z = await cf('/zones?name=getskyfly.com');
  const zone = z.result?.[0];
  if (!zone) console.log(`Zone not readable: HTTP ${z.status} ${z.errors}`);
  else {
    console.log(`Zone ${zone.name}: status ${zone.status}, paused ${zone.paused}, plan ${zone.plan?.name}, name servers ${zone.name_servers?.join(', ')}, registrar-side NS ${zone.original_name_servers?.join(', ') ?? '-'}`);
    const d = await cf(`/zones/${zone.id}/dns_records?per_page=100`);
    for (const r of d.result || []) if (['A', 'AAAA', 'CNAME'].includes(r.type)) console.log(`  DNS ${r.type.padEnd(5)} ${r.name.padEnd(28)} → ${r.content}  proxied=${r.proxied} ttl=${r.ttl}`);
    if (!d.ok) console.log(`  DNS records: HTTP ${d.status} ${d.errors}`);
    for (const s of ['ssl', 'always_use_https', 'security_level', 'browser_check', 'ipv6', 'min_tls_version', 'tls_1_3', 'http3', '0rtt', 'challenge_ttl']) {
      const r = await cf(`/zones/${zone.id}/settings/${s}`); console.log(`  setting ${s}: ${r.ok ? JSON.stringify(r.result?.value) : `not readable (HTTP ${r.status})`}`);
    }
    const dnssec = await cf(`/zones/${zone.id}/dnssec`); console.log(`  DNSSEC: ${dnssec.ok ? dnssec.result?.status : `not readable (HTTP ${dnssec.status})`}`);
    for (const phase of ['http_request_firewall_custom', 'http_ratelimit', 'http_request_firewall_managed']) {
      const r = await cf(`/zones/${zone.id}/rulesets/phases/${phase}/entrypoint`);
      console.log(`  rules ${phase}: ${r.ok ? (r.result?.rules || []).map((x) => `${x.action}${x.enabled === false ? '(off)' : ''}: ${String(x.expression).slice(0, 90)}`).join(' | ') || 'none' : r.status === 404 ? 'none' : `not readable (HTTP ${r.status})`}`);
    }
    const ua = await cf(`/zones/${zone.id}/firewall/ua_rules?per_page=50`); console.log(`  user-agent blocks: ${ua.ok ? (ua.result?.length ?? 0) : `not readable (HTTP ${ua.status})`}`);
    const ac = await cf(`/zones/${zone.id}/firewall/access_rules/rules?per_page=50`); console.log(`  IP/country access rules: ${ac.ok ? (ac.result || []).map((x) => `${x.mode} ${x.configuration?.target}=${x.configuration?.value}`).join(', ') || 'none' : `not readable (HTTP ${ac.status})`}`);
  }
}

h('11. Render request logs, last 24 h (counts only; no visitor IP printed)');
const RK = process.env.RENDER_API_KEY;
if (RK) {
  const rn = async (p) => { const r = await fetch(`https://api.render.com/v1${p}`, { headers: { Authorization: `Bearer ${RK}`, Accept: 'application/json' } }); return r.ok ? r.json() : { error: r.status }; };
  const svc = await rn('/services/srv-db8dgdhsrm7s73e959qg');
  console.log(`Service ${svc.name} (${svc.serviceDetails?.plan ?? svc.plan ?? '?'}), region ${svc.serviceDetails?.region ?? '?'}, suspended ${svc.suspended}`);
  const label = (l, n) => (l.labels || []).find((x) => x.name === n)?.value ?? '';
  const start = new Date(Date.now() - 24 * 3600e3).toISOString();
  const logs = []; let end = new Date().toISOString();
  for (let page = 0; page < 30; page += 1) {
    const r = await rn(`/logs?ownerId=${encodeURIComponent(svc.ownerId)}&resource=${svc.id}&type=request&limit=100&direction=backward&startTime=${encodeURIComponent(start)}&endTime=${encodeURIComponent(end)}`);
    if (r.error) { console.log(`logs: HTTP ${r.error}`); break; }
    logs.push(...(r.logs || []));
    if (!r.hasMore || !r.nextEndTime) break;
    end = r.nextEndTime;
  }
  console.log(`Requests read: ${logs.length}${logs.length ? ` (from ${logs[logs.length - 1].timestamp} to ${logs[0].timestamp})` : ''}; label names: ${[...new Set(logs.flatMap((l) => (l.labels || []).map((x) => x.name)))].join(', ')}`);
  const tally = (f) => Object.entries(logs.reduce((a, l) => { const k = f(l); a[k] = (a[k] ?? 0) + 1; return a; }, {})).sort((a, b) => b[1] - a[1]).slice(0, 12).map(([k, v]) => `${k} ${v}`).join(', ');
  console.log(`By host: ${tally((l) => label(l, 'host') || '?')}`);
  console.log(`By status: ${tally((l) => label(l, 'statusCode') || '?')}`);
  console.log(`Slowest (responseTimeMs): ${logs.map((l) => Number(label(l, 'responseTimeMS') || label(l, 'responseTimeMs') || 0)).sort((a, b) => b - a).slice(0, 5).join(', ')}`);
  // Country of each client IP from the public AfriNIC allocation list (local lookup only).
  let ranges = [];
  try {
    const txt = await (await fetch('https://ftp.afrinic.net/stats/afrinic/delegated-afrinic-extended-latest')).text();
    ranges = txt.split('\n').map((l) => l.split('|')).filter((p) => p[2] === 'ipv4' && /^(allocated|assigned)$/.test(p[6]))
      .map((p) => { const [a, b, c, d] = p[3].split('.').map(Number); const s = ((a << 24) >>> 0) + (b << 16) + (c << 8) + d; return [s, s + Number(p[4]), p[1]]; });
  } catch (e) { console.log(`AfriNIC list not available: ${e.message}`); }
  const country = (ip) => { if (!/^\d+\.\d+\.\d+\.\d+$/.test(ip)) return ip.includes(':') ? 'IPv6' : 'unknown'; const [a, b, c, d] = ip.split('.').map(Number); const n = ((a << 24) >>> 0) + (b << 16) + (c << 8) + d; const r = ranges.find(([s, e]) => n >= s && n < e); return r ? r[2] : 'non-AfriNIC'; };
  const ipOf = (l) => label(l, 'clientIP') || label(l, 'clientIp') || '';
  if (ranges.length) {
    console.log(`By client region (AfriNIC country, else non-AfriNIC): ${tally((l) => country(ipOf(l)))}`);
    const ng = logs.filter((l) => country(ipOf(l)) === 'NG');
    console.log(`Nigerian requests: ${ng.length}; distinct Nigerian clients: ${new Set(ng.map(ipOf)).size}; hosts: ${Object.entries(ng.reduce((a, l) => { const k = label(l, 'host'); a[k] = (a[k] ?? 0) + 1; return a; }, {})).map(([k, v]) => `${k} ${v}`).join(', ') || '-'}; latest ${ng[0]?.timestamp ?? '-'}; by hour (UTC): ${Object.entries(ng.reduce((a, l) => { const k = l.timestamp.slice(0, 13); a[k] = (a[k] ?? 0) + 1; return a; }, {})).map(([k, v]) => `${k.slice(11)}h ${v}`).join(' ')}`);
  }
}
console.log(`\nDone ${now()}`);
