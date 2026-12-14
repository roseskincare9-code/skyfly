// Prints the latest "Sheet evidence" report (or another start-up report) from the Skyfly service's own
// logs (Render API, read-only). Its output is public (GitHub Actions), so a log line is printed only if it
// matches one of the counts-only formats below (safeLine); every other line is counted, never shown. Older
// log entries written before the counts-only change (they held order details) are therefore withheld.
//
//   RENDER_API_KEY=… node scripts/sheet-evidence.mjs
import { safeLine } from './lib/logSummary.mjs';

const RENDER = 'https://api.render.com/v1';
async function render(path) {
  const res = await fetch(`${RENDER}${path}`, { headers: { Authorization: `Bearer ${process.env.RENDER_API_KEY}`, Accept: 'application/json' } });
  if (res.status !== 200) throw new Error(`Render API ${path.split('?')[0]} -> HTTP ${res.status}`);
  return res.json();
}
if (!process.env.RENDER_API_KEY) throw new Error('Set RENDER_API_KEY');
let svc = null;
for (const o of (await render('/owners?limit=20')).map((x) => x.owner ?? x)) {
  const services = (await render(`/services?ownerId=${encodeURIComponent(o.id)}&limit=100`)).map((x) => x.service ?? x);
  svc ||= services.find((x) => x.name === 'skyfly');
}
if (!svc) throw new Error('skyfly service not found');
const hours = Number(process.env.HOURS || 12);
// Which report: the sheet evidence (default) or the tenancy map (MATCH='Tenancy map').
const MATCH = process.env.MATCH || 'Sheet evidence';
const HEADER = MATCH === 'Sheet evidence' ? /: \d+ tabs[,(]| tabs \(/ : /DATABASE size| BEGIN /;
const start = new Date(Date.now() - hours * 3600000).toISOString();
const logs = [];
for (let page = 0, end = ''; page < 20; page += 1) {
  const r = await render(`/logs?ownerId=${encodeURIComponent(svc.ownerId)}&resource=${svc.id}&type=app&text=${encodeURIComponent(MATCH)}&limit=100&direction=backward&startTime=${start}${end}`);
  logs.push(...(r.logs || []));
  if (!r.hasMore || !r.nextEndTime) break;
  end = `&endTime=${encodeURIComponent(r.nextEndTime)}`;
}
const lines = logs.map((l) => ({ at: l.timestamp, m: String(l.message || '') })).filter((l) => l.m.includes(MATCH)).sort((a, b) => a.at.localeCompare(b.at));
// The report's first line (DATABASE size for the tenancy map); BEGIN follows it.
const firstOf = MATCH === 'Sheet evidence' ? HEADER : MATCH === 'Tenancy map' ? /DATABASE size/ : /./; // single-line reports: the latest line
const lastHeader = lines.map((l) => firstOf.test(l.m)).lastIndexOf(true);
const run = lastHeader >= 0 ? lines.slice(lastHeader) : lines;
const shown = run.map((l) => safeLine(MATCH, l.m)).filter(Boolean);
console.log(`${lines.length} "${MATCH}" lines in the last ${hours} h; latest report (${run.length} lines) from ${run[0]?.at ?? '—'}; ${shown.length} shown, ${run.length - shown.length} withheld (not in a counts-only format)\n`);
for (const m of shown) console.log(m);
if (!run.length) console.log('No report yet: it is written at start-up for each Google connection whose waiting orders are held.');

