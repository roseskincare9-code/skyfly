// Read-only: reconciles phone visits with sign-in activity, from the access trace in the ACTUAL Render app logs.
// Prints counts by visitor kind × method × page × status × redirect × session state, never addresses, accounts
// or contents. Also lists, sanitised, the lines in PROBE_FROM..PROBE_TO (known test requests) to prove logging.
import { routeCategory } from '../src/lib/accessTrace.js';

const RENDER = 'https://api.render.com/v1';
const KEY = process.env.RENDER_API_KEY;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function api(path) {
  for (let i = 0; i < 12; i += 1) {
    const r = await fetch(`${RENDER}${path}`, { headers: { Authorization: `Bearer ${KEY}`, Accept: 'application/json' }, signal: AbortSignal.timeout(45000) });
    if (r.status === 429) { await sleep(15000); continue; }
    return { status: r.status, json: await r.json().catch(() => null) };
  }
  return { status: 429, json: null };
}
const FROM = new Date(process.env.FROM || '2026-12-26T00:00:00Z'); const NOW = new Date();
const owner = ((await api('/owners?limit=20')).json ?? []).map((o) => o.owner ?? o).find((o) => /skyfly/i.test(o.name));
const web = ((await api(`/services?ownerId=${owner.id}&limit=50`)).json ?? []).map((s) => s.service ?? s).find((s) => s.name === 'skyfly');
const lines = []; let start = FROM.toISOString(); let end = NOW.toISOString(); let complete = false;
for (let page = 0; page < 300; page += 1) {
  const r = await api(`/logs?ownerId=${owner.id}&resource=${web.id}&type=app&text=${encodeURIComponent('Access trace')}&startTime=${encodeURIComponent(start)}&endTime=${encodeURIComponent(end)}&limit=100&direction=backward`);
  if (r.status !== 200) break;
  for (const l of r.json?.logs ?? []) lines.push({ t: l.timestamp, m: String(l.message) });
  if (!r.json?.hasMore) { complete = true; break; }
  start = r.json.nextStartTime; end = r.json.nextEndTime; await sleep(300);
}
console.log(`Access-trace lines ${FROM.toISOString()} → ${NOW.toISOString()}: ${lines.length} (${complete ? 'complete' : 'INCOMPLETE'})`);
const RE = /Access trace: (\w+) (.+?) on (\S+) → (.+?) \| cookie (\w+) \| session (.+?) \| redirect (.+?)(?: \| ([^|]+?))? \| ([^|]+)$/;
const kinds = {}; const table = {}; const unparsed = [];
const kindOf = (dev) => `${/^mobile/.test(dev) ? 'phone' : 'desktop'}${/automatic fetcher/.test(dev) ? ' bot/preview' : /in-app/.test(dev) ? ' in-app browser (Facebook/Instagram/WhatsApp…)' : ' browser'}`;
for (const { t, m } of lines) {
  if (/STILL WAITING|CSP VIOLATION/.test(m)) { const k = /STILL/.test(m) ? 'STILL WAITING' : 'CSP'; table[k] = (table[k] ?? 0) + 1; continue; }
  const g = m.match(RE);
  if (!g) { unparsed.push(t); continue; }
  const [, method, route, host, result, , session, redirect, , dev] = g;
  const kind = kindOf(dev.trim());
  kinds[kind] = (kinds[kind] ?? 0) + 1;
  const status = /ABORTED/.test(result) ? 'ABORTED' : result.split(' ')[0];
  const sess = /^signed in/.test(session) ? `SIGNED IN${/new sign-in/.test(session) ? ' (new)' : ''}` : session.replace(/\(.*\)/, '').trim();
  const key = `${kind} | ${host} | ${method} ${route} → ${status} → ${redirect} | ${sess}`;
  table[key] = (table[key] ?? 0) + 1;
}
console.log('\nRequests by visitor kind:'); for (const [k, v] of Object.entries(kinds).sort((a, b) => b[1] - a[1])) console.log(`  ${String(v).padStart(5)}  ${k}`);
console.log(`unparsed lines: ${unparsed.length}`);
console.log('\nPHONE requests (all kinds): visitor | address | method page → status → redirect | session');
for (const [k, v] of Object.entries(table).filter(([k]) => k.startsWith('phone')).sort((a, b) => b[1] - a[1])) console.log(`  ${String(v).padStart(5)}  ${k}`);
console.log('\nSIGN-IN and SIGNED-IN activity, any device (login POSTs, admin sign-in, signed-in sessions):');
for (const [k, v] of Object.entries(table).filter(([k]) => /POST (login|admin-login)|SIGNED IN|GET (admin|business)/.test(k)).sort((a, b) => b[1] - a[1])) console.log(`  ${String(v).padStart(5)}  ${k}`);
console.log('\nLOGIN page views by real browsers (GET login, PAGE SHOWN: login):');
for (const [k, v] of Object.entries(table).filter(([k]) => /browser/.test(k) && /(GET login|PAGE SHOWN: login)/.test(k)).sort((a, b) => b[1] - a[1])) console.log(`  ${String(v).padStart(5)}  ${k}`);
if (process.env.PROBE_FROM) {
  const a = new Date(process.env.PROBE_FROM); const b = new Date(process.env.PROBE_TO);
  console.log(`\nKnown test requests sent ${a.toISOString()} … ${b.toISOString()} (curl, Android user agent, Render address):`);
  for (const { t, m } of lines.filter((l) => new Date(l.t) >= a && new Date(l.t) <= b).reverse()) console.log(`  ${t.slice(11, 23)}  ${m.replace(/signed in #\d+/g, 'signed in').replace('Access trace: ', '')}`);
}
console.log(`\nWhat the phone-test address is logged as: GET ${routeCategory('/phone-test-2812')} (signed out it redirects to the login page)`);
