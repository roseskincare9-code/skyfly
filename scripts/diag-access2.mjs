// Diagnostic branch only (never merged), read-only. Pass 2: Nigerian consumer ISPs (by ASN) and Render request logs.
const GP = 'https://api.globalping.io/v1';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const now = () => new Date().toISOString();
async function gp(body) {
  const res = await fetch(`${GP}/measurements`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const j = await res.json().catch(() => ({}));
  if (res.status !== 202) return { error: `HTTP ${res.status} ${JSON.stringify(j.error?.message ?? j.error ?? j).slice(0, 160)}` };
  for (let i = 0; i < 40; i += 1) { await sleep(1500); const m = await (await fetch(`${GP}/measurements/${j.id}`)).json(); if (m.status !== 'in-progress') return m; }
  return { error: 'timeout' };
}
const where = (p) => `${p.country}/${p.city} AS${p.asn} ${String(p.network).slice(0, 26)}`;
const ISPS = { 29465: 'MTN Nigeria', 36873: 'Airtel Nigeria', 37148: 'Globacom', 37076: '9mobile/EMTS', 327952: 'Spectranet', 37282: 'MainOne', 37053: 'IPNX', 36920: 'Smile NG', 37340: 'Spectranet (old)', 30998: 'NG Internet Exchange', 328309: 'Tizeti/Wifi.com.ng', 37196: 'Swift Networks' };
console.log(`========== 12. Nigerian consumer networks (Globalping, by ASN)  [${now()}]`);
for (const [asn, name] of Object.entries(ISPS)) {
  const m = await gp({ type: 'http', target: 'getskyfly.com', locations: [{ asn: Number(asn), limit: 2 }], measurementOptions: { protocol: 'HTTPS', ipVersion: 4, request: { method: 'GET', path: '/' } } });
  if (m.error) { console.log(`AS${asn} ${name}: ${/no suitable probes/i.test(m.error) ? 'no probe available in this network' : m.error}`); continue; }
  for (const r of m.results) { const x = r.result; const t = x.timings || {}; console.log(`AS${asn} ${name}: ${where(r.probe)} ${x.status === 'finished' ? `HTTP ${x.statusCode} ip=${x.resolvedAddress} dns=${t.dns}ms tcp=${t.tcp}ms tls=${t.tls}ms ttfb=${t.firstByte}ms total=${t.total}ms` : `FAILED ${String(x.rawOutput || '').replace(/\s+/g, ' ').slice(0, 120)}`}`);
    const o = await gp({ type: 'http', target: 'skyfly-gybf.onrender.com', locations: m.id, measurementOptions: { protocol: 'HTTPS', ipVersion: 4, request: { method: 'GET', path: '/admin/login' } } });
    for (const rr of o.results || []) if (rr.probe.asn === r.probe.asn) { const y = rr.result; console.log(`   same probe → skyfly-gybf.onrender.com/admin/login: ${y.status === 'finished' ? `HTTP ${y.statusCode} total=${y.timings?.total}ms` : `FAILED ${String(y.rawOutput || '').slice(0, 100)}`}`); break; }
    break; }
}
console.log(`\n========== 13. Render request logs (latest 2000 requests; counts only, no IP printed)  [${now()}]`);
const RK = process.env.RENDER_API_KEY;
const rn = async (p) => { const r = await fetch(`https://api.render.com/v1${p}`, { headers: { Authorization: `Bearer ${RK}`, Accept: 'application/json' } }); return r.ok ? r.json() : { error: `HTTP ${r.status} ${(await r.text()).slice(0, 120)}` }; };
const svc = await rn('/services/srv-db8dgdhsrm7s73e959qg');
const label = (l, n) => (l.labels || []).find((x) => x.name === n)?.value ?? '';
const logs = []; let end = '';
for (let page = 0; page < 20; page += 1) {
  const r = await rn(`/logs?ownerId=${encodeURIComponent(svc.ownerId)}&resource=${svc.id}&type=request&limit=100&direction=backward${end}`);
  if (r.error) { console.log(`logs: ${r.error}`); break; }
  logs.push(...(r.logs || []));
  if (!r.hasMore || !r.nextEndTime) break;
  end = `&endTime=${encodeURIComponent(r.nextEndTime)}`;
}
console.log(`Requests read: ${logs.length}${logs.length ? ` (${logs[logs.length - 1].timestamp} → ${logs[0].timestamp})` : ''}; label names: ${[...new Set(logs.flatMap((l) => (l.labels || []).map((x) => x.name)))].join(', ')}`);
const tally = (arr, f, n = 12) => Object.entries(arr.reduce((a, l) => { const k = f(l); a[k] = (a[k] ?? 0) + 1; return a; }, {})).sort((a, b) => b[1] - a[1]).slice(0, n).map(([k, v]) => `${k} ${v}`).join(', ');
console.log(`By host: ${tally(logs, (l) => label(l, 'host') || '?')}`);
console.log(`By status: ${tally(logs, (l) => label(l, 'statusCode') || '?')}`);
const ms = logs.map((l) => Number(label(l, 'responseTimeMS') || 0)).sort((a, b) => b - a);
console.log(`Response time ms: max ${ms.slice(0, 5).join(', ')}; median ${ms[Math.floor(ms.length / 2)] ?? '-'}`);
let ranges = [];
for (const u of ['https://ftp.afrinic.net/pub/stats/afrinic/delegated-afrinic-extended-latest', 'https://ftp.ripe.net/pub/stats/afrinic/delegated-afrinic-extended-latest']) {
  try { const r = await fetch(u); if (!r.ok) throw new Error(`HTTP ${r.status}`); const txt = await r.text();
    ranges = txt.split('\n').map((l) => l.split('|')).filter((p) => p[2] === 'ipv4' && /^(allocated|assigned)$/.test(p[6])).map((p) => { const [a, b, c, d] = p[3].split('.').map(Number); const s = ((a << 24) >>> 0) + (b << 16) + (c << 8) + d; return [s, s + Number(p[4]), p[1]]; });
    console.log(`AfriNIC ranges loaded: ${ranges.length} (${u.split('/')[2]})`); break; } catch (e) { console.log(`AfriNIC list ${u.split('/')[2]}: ${e.message}`); }
}
const ipOf = (l) => label(l, 'clientIP') || label(l, 'clientIp') || '';
const country = (ip) => { if (!/^\d+\.\d+\.\d+\.\d+$/.test(ip)) return ip ? (ip.includes(':') ? 'IPv6' : 'other') : 'no-ip'; const [a, b, c, d] = ip.split('.').map(Number); const n = ((a << 24) >>> 0) + (b << 16) + (c << 8) + d; const r = ranges.find(([s, e]) => n >= s && n < e); return r ? r[2] : 'outside-Africa'; };
if (ranges.length) {
  console.log(`By client region: ${tally(logs, (l) => country(ipOf(l)))}`);
  const ng = logs.filter((l) => country(ipOf(l)) === 'NG');
  console.log(`Nigerian requests: ${ng.length}; distinct Nigerian clients: ${new Set(ng.map(ipOf)).size}; by host: ${tally(ng, (l) => label(l, 'host'))}; by status: ${tally(ng, (l) => label(l, 'statusCode'))}`);
  console.log(`Nigerian requests by hour (UTC): ${Object.entries(ng.reduce((a, l) => { const k = l.timestamp.slice(5, 13).replace('T', ' '); a[k] = (a[k] ?? 0) + 1; return a; }, {})).reverse().map(([k, v]) => `${k}h:${v}`).join(' ')}`);
  console.log(`Latest Nigerian request: ${ng[0]?.timestamp ?? '-'} ${ng[0] ? `${label(ng[0], 'method')} ${label(ng[0], 'host')} ${label(ng[0], 'path').split('?')[0]} ${label(ng[0], 'statusCode')}` : ''}`);
}
console.log(`\nDone ${now()}`);
