// Diagnostic branch only (never merged), read-only. Both addresses, home and sign-in pages:
// (1) from the GitHub runner with curl: full response headers, status, size, redirects, timing per phase, HTTP/1.1 and HTTP/2;
// (2) from independent Globalping probes (Nigeria first, then Ghana, Benin, UK, Germany, US, South Africa, Kenya):
//     DNS answer, TLS, status, size, timing per phase. No account is used; nothing is submitted.
import { execSync } from 'node:child_process';
const GP = 'https://api.globalping.io/v1';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sh = (c) => { try { return execSync(c, { encoding: 'utf8', timeout: 60000, stdio: ['ignore', 'pipe', 'pipe'] }); } catch (e) { return `ERR ${(e.stdout || '') + (e.stderr || e.message)}`.slice(0, 400); } };
const HOSTS = ['getskyfly.com', 'skyfly-gybf.onrender.com'];
const PATHS = ['/', '/login'];
console.log('========== From the GitHub runner (curl)');
for (const h of HOSTS) for (const p of PATHS) for (const v of ['--http1.1', '--http2']) {
  const out = sh(`curl -s ${v} -o /tmp/body -D /tmp/hdr -w 'status=%{http_code} http=%{http_version} ip=%{remote_ip} size=%{size_download}B dns=%{time_namelookup}s tcp=%{time_connect}s tls=%{time_appconnect}s first_byte=%{time_starttransfer}s total=%{time_total}s redirect=%{redirect_url}' --compressed -m 60 https://${h}${p}`);
  console.log(`\n-- ${v} https://${h}${p}\n${out}`);
  if (v === '--http2') {
    console.log(sh(`grep -viE '^(set-cookie|date|rndr-id|x-render-routing|cf-ray)' /tmp/hdr | tr -d '\\r' | sed 's/^/   /'`).trim());
    const body = sh('cat /tmp/body');
    console.log(`   body: ${body.length} chars; ends with </html>: ${/<\/html>\s*$/.test(body)}; sign-in form on page: ${/name="password"/.test(body)}; home sign-in form: ${/data-home-signin/.test(body)}; scripts: ${(body.match(/<script/g) || []).length}`);
  }
}
async function gp(body) {
  const res = await fetch(`${GP}/measurements`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const j = await res.json().catch(() => ({}));
  if (res.status !== 202) return { error: `HTTP ${res.status} ${JSON.stringify(j.error ?? j).slice(0, 200)}` };
  for (let i = 0; i < 40; i += 1) { await sleep(1500); const m = await (await fetch(`${GP}/measurements/${j.id}`)).json(); if (m.status !== 'in-progress') return m; }
  return { error: 'timeout' };
}
const LOC = [{ country: 'NG', limit: 6 }, { country: 'GH', limit: 2 }, { country: 'BJ', limit: 1 }, { country: 'GB', limit: 1 }, { country: 'DE', limit: 1 }, { country: 'US', limit: 1 }, { country: 'ZA', limit: 1 }, { country: 'KE', limit: 1 }];
for (const h of HOSTS) for (const p of PATHS) {
  console.log(`\n========== Independent probes: https://${h}${p}`);
  const m = await gp({ type: 'http', target: h, locations: LOC, measurementOptions: { protocol: 'HTTPS', request: { method: 'GET', path: p } } });
  if (m.error) { console.log(m.error); continue; }
  for (const r of m.results) {
    const x = r.result; const pr = r.probe; const t = x.timings || {};
    const size = x.rawBody != null ? `${x.rawBody.length}B${x.truncated ? '+' : ''}` : '?';
    console.log(`${pr.country}/${pr.city} AS${pr.asn} ${String(pr.network).slice(0, 24).padEnd(24)} ${x.status === 'finished' ? `HTTP ${x.statusCode} ip ${x.resolvedAddress} dns ${t.dns}ms tcp ${t.tcp}ms tls ${t.tls}ms first byte ${t.firstByte}ms total ${t.total}ms body ${size} ${x.tls ? `TLS ${x.tls.protocol} cert ok ${x.tls.authorized}` : ''}${x.headers?.location ? ` → ${x.headers.location}` : ''}` : `FAILED ${x.status} ${String(x.rawOutput).slice(0, 120)}`}`);
  }
}
