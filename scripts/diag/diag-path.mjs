// Diagnostic branch only (never merged), read-only. Everything in front of the app: Render's own request
// metrics by host / status / path (counts only), the custom domains Render serves, the dashboard address
// settings (PUBLIC_BASE_URL, PAGES_BASE_URL, PLATFORM_DOMAIN: addresses, not secrets), and for every address:
// DNS (A/AAAA/CNAME on 3 resolvers), TLS certificate, http→https and the sign-in page.
import { execSync } from 'node:child_process';
import tls from 'node:tls';
const API = 'https://api.render.com/v1';
const ID = 'srv-db8dgdhsrm7s73e959qg';
const rn = async (p) => { const r = await fetch(API + p, { headers: { Authorization: `Bearer ${process.env.RENDER_API_KEY}`, Accept: 'application/json' }, signal: AbortSignal.timeout(30000) }); const t = await r.text(); return r.ok ? (t ? JSON.parse(t) : null) : { error: `HTTP ${r.status} ${t.slice(0, 150)}` }; };
const end = new Date(); const start = new Date(end - 72 * 3600e3);
const span = `startTime=${start.toISOString()}&endTime=${end.toISOString()}`;
console.log('== Render custom domains');
const doms = await rn(`/services/${ID}/custom-domains?limit=50`);
const hosts = new Set(['getskyfly.com', 'www.getskyfly.com', 'skyfly-gybf.onrender.com']);
for (const d of (doms.error ? [] : doms.map((x) => x.customDomain ?? x))) { console.log(`DOMAIN ${d.name} type ${d.domainType} verification ${d.verificationStatus} redirect ${d.redirectForName ?? '-'}`); hosts.add(d.name); }
if (doms.error) console.log(doms.error);
console.log('== Address settings on the service');
for (const k of ['PUBLIC_BASE_URL', 'PAGES_BASE_URL', 'PLATFORM_DOMAIN', 'AUTH_IP_LIMIT']) {
  const r = await rn(`/services/${ID}/env-vars/${k}`);
  console.log(`${k} = ${r?.error ? '(not set)' : JSON.stringify((r.envVar ?? r).value)}`);
  const v = r?.error ? '' : String((r.envVar ?? r).value || ''); try { if (/^https?:/.test(v)) hosts.add(new URL(v).hostname); } catch {}
}
console.log('== Render request metrics, last 72 h (counts only)');
for (const f of ['http', 'path']) { const r = await rn(`/metrics/filters/${f}?resource=${ID}&${span}`); console.log(`filters/${f}: ${JSON.stringify(r).slice(0, 1500)}`); }
for (const by of ['host', 'statusCode']) {
  const r = await rn(`/metrics/http-requests?resource=${ID}&${span}&resolutionSeconds=3600&aggregateHttpRequestsBy=${by}`);
  if (r?.error || !Array.isArray(r)) { console.log(`requests by ${by}: ${r?.error ?? 'no data'}`); continue; }
  for (const s of r) {
    const lab = JSON.stringify((s.labels || []).map((l) => `${l.field}=${l.value}`));
    const vals = (s.values || []).filter((v) => Number(v.value) > 0);
    console.log(`requests by ${by} ${lab}: total ${vals.reduce((n, v) => n + Number(v.value), 0).toFixed(0)}; hours ${vals.map((v) => `${v.timestamp.slice(5, 13)}=${Number(v.value).toFixed(0)}`).join(' ')}`);
  }
}
for (const p of ['/login', '/admin/login', '/', '/admin']) {
  const r = await rn(`/metrics/http-requests?resource=${ID}&${span}&resolutionSeconds=3600&path=${encodeURIComponent(p)}&aggregateHttpRequestsBy=statusCode`);
  if (r?.error || !Array.isArray(r)) { console.log(`path ${p}: ${r?.error ?? 'no data'}`); continue; }
  for (const s of r) { const vals = (s.values || []).filter((v) => Number(v.value) > 0); console.log(`path ${p} ${JSON.stringify((s.labels || []).map((l) => `${l.field}=${l.value}`))}: ${vals.map((v) => `${v.timestamp.slice(5, 13)}=${Number(v.value).toFixed(0)}`).join(' ') || 'none'}`); }
}
const lat = await rn(`/metrics/http-latency?resource=${ID}&${span}&resolutionSeconds=3600&quantile=0.99`);
if (Array.isArray(lat)) for (const s of lat) console.log(`latency p99 by hour: ${(s.values || []).filter((v) => Number(v.value) > 2000).map((v) => `${v.timestamp.slice(5, 13)}=${(Number(v.value) / 1000).toFixed(1)}s`).join(' ') || 'never above 2 s'}`);
else console.log(`latency: ${lat?.error ?? 'no data'}`);
console.log('== Each address: DNS, TLS, http→https, sign-in page');
const sh = (c) => { try { return execSync(c, { encoding: 'utf8', timeout: 20000 }).trim().replace(/\n/g, ' ') || '(none)'; } catch { return '(failed)'; } };
for (const h of hosts) {
  console.log(`-- ${h}`);
  for (const ns of ['1.1.1.1', '8.8.8.8', '9.9.9.9']) console.log(`DNS @${ns}: A ${sh(`dig +short A ${h} @${ns}`)} | AAAA ${sh(`dig +short AAAA ${h} @${ns}`)} | CNAME ${sh(`dig +short CNAME ${h} @${ns}`)}`);
  await new Promise((res) => { const s = tls.connect({ host: h, port: 443, servername: h, timeout: 10000 }, () => { const c = s.getPeerCertificate(); console.log(`TLS ${s.authorized ? 'valid' : `INVALID (${s.authorizationError})`} ${s.getProtocol()} subject ${c.subject?.CN} altnames ${String(c.subjectaltname).slice(0, 120)} until ${c.valid_to}`); s.end(); res(); }); s.on('error', (e) => { console.log(`TLS FAILED ${e.code || e.message}`); res(); }); s.on('timeout', () => { console.log('TLS TIMEOUT'); s.destroy(); res(); }); });
  for (const u of [`http://${h}/`, `http://${h}/login`, `https://${h}/`, `https://${h}/login`, `https://${h}/admin/login`, `https://${h}/dashboard`]) {
    const t = Date.now();
    try { const r = await fetch(u, { redirect: 'manual', signal: AbortSignal.timeout(30000) }); const body = r.status === 200 ? await r.text() : ''; console.log(`${u} → ${r.status}${r.headers.get('location') ? ` → ${r.headers.get('location')}` : ''} in ${Date.now() - t} ms${body ? ` | sign-in form ${/name="password"/.test(body) ? 'yes' : 'no'}` : ''}${r.headers.get('set-cookie') ? ` | cookie ${r.headers.get('set-cookie').split(';').slice(1).map((x) => x.trim().split('=')[0]).join(',')}` : ''}`); }
    catch (e) { console.log(`${u} → FAILED ${e.cause?.code || e.name} in ${Date.now() - t} ms`); }
  }
}
