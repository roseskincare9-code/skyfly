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
console.log(`\nDone ${now()}`);
