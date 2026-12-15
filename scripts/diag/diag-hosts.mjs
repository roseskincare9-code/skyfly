// Diagnostic branch only: (a) can the check page be opened from a public address that shows it directly,
// (b) Nigerian consumer ISPs (MTN, Airtel, Glo, 9mobile, Spectranet, MainOne...) by network number.
import { webkit } from 'playwright-core';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const C = [
  'https://cdn.statically.io/gh/roseskincare9-code/skyfly/connection-check/index.html',
  'https://htmlpreview.github.io/?https://github.com/roseskincare9-code/skyfly/blob/connection-check/index.html',
  'https://rawcdn.githack.com/roseskincare9-code/skyfly/ee0804c/index.html',
  'https://raw.githack.com/roseskincare9-code/skyfly/connection-check/index.html',
  'https://roseskincare9-code.github.io/skyfly/',
];
for (const u of C) {
  const b = await webkit.launch(); const p = await b.newPage();
  try {
    const r = await p.goto(u, { waitUntil: 'load', timeout: 45000 });
    const ok = await p.waitForFunction(() => /Finished/.test(document.getElementById('foot')?.textContent || ''), null, { timeout: 60000 }).then(() => true).catch(() => false);
    console.log(`${u}\n   HTTP ${r?.status()} ${r?.headers()['content-type']} | title "${await p.title()}" | check ran to the end: ${ok}${ok ? ' | ' + (await p.evaluate(() => [...document.querySelectorAll('.verdict')].map((v) => v.textContent.slice(0, 45)).join(' / '))) : ''}`);
  } catch (e) { console.log(`${u}\n   FAILED ${e.message.split('\n')[0]}`); }
  await b.close();
}
const GP = 'https://api.globalping.io/v1';
async function gp(body) {
  const res = await fetch(`${GP}/measurements`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const j = await res.json().catch(() => ({}));
  if (res.status !== 202) return { error: `HTTP ${res.status} ${JSON.stringify(j.error ?? j).slice(0, 160)}` };
  for (let i = 0; i < 40; i += 1) { await sleep(1500); const m = await (await fetch(`${GP}/measurements/${j.id}`)).json(); if (m.status !== 'in-progress') return m; }
  return { error: 'timeout' };
}
const ISP = { 29465: 'MTN Nigeria', 36873: 'Airtel Nigeria', 37148: 'Globacom', 37076: '9mobile', 36873.1: '', 37340: 'Spectranet', 37282: 'MainOne', 30982: 'Cafe/IPNX', 37124: 'Smile', 328309: 'FiberOne', 36923: 'Swift', 37193: 'Tizeti' };
for (const h of ['getskyfly.com', 'skyfly-gybf.onrender.com']) {
  for (const [asn, name] of Object.entries(ISP)) {
    if (!name) continue;
    const m = await gp({ type: 'http', target: h, locations: [{ magic: `AS${asn}`, limit: 2 }], measurementOptions: { protocol: 'HTTPS', request: { method: 'GET', path: '/login' } } });
    if (m.error) { console.log(`${h} | ${name} AS${asn}: no probe available (${m.error.slice(0, 80)})`); continue; }
    for (const r of m.results || []) { const x = r.result, t = x.timings || {}; console.log(`${h} | ${name} AS${asn} (${r.probe.city}, ${r.probe.country}) | ${x.status === 'finished' ? `HTTP ${x.statusCode} dns ${t.dns} tcp ${t.tcp} tls ${t.tls} first byte ${t.firstByte} total ${t.total} ms ${x.tls?.protocol}` : 'FAILED ' + String(x.rawOutput).slice(0, 100)}`); }
  }
}
