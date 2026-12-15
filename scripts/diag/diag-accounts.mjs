// Diagnostic branch only (never merged). Reads the app's latest "Account health (read-only)" report from the
// Render logs and prints it ENCRYPTED to the investigator's public key (scripts/diag/readout-pub.pem; the private
// key never leaves the investigator's machine), because even masked account lines do not belong in a public log.
// In the clear it prints counts only.
import { readFileSync } from 'node:fs';
import { publicEncrypt, randomBytes, createCipheriv, constants } from 'node:crypto';
const API = 'https://api.render.com/v1';
const ID = 'srv-db8dgdhsrm7s73e959qg';
const rn = async (p) => { const r = await fetch(API + p, { headers: { Authorization: `Bearer ${process.env.RENDER_API_KEY}`, Accept: 'application/json' }, signal: AbortSignal.timeout(30000) }); const t = await r.text(); return r.ok ? JSON.parse(t) : { error: `HTTP ${r.status}` }; };
const svc = await rn(`/services/${ID}`);
const start = new Date(Date.now() - 3 * 3600e3).toISOString();
let logs = [];
for (let tries = 0; tries < 12; tries += 1) {
  logs = []; let end = '';
  for (let i = 0; i < 20; i += 1) {
    const r = await rn(`/logs?ownerId=${encodeURIComponent(svc.ownerId)}&resource=${ID}&type=app&limit=100&direction=backward&text=${encodeURIComponent('Account health')}&startTime=${encodeURIComponent(start)}${end}`);
    if (r.error) { console.log(`logs ${r.error}`); break; }
    logs.push(...(r.logs || [])); if (!r.hasMore || !r.nextEndTime) break; end = `&endTime=${encodeURIComponent(r.nextEndTime)}`;
  }
  if (logs.some((l) => /Account health \(read-only\): END/.test(l.message))) break;
  await new Promise((r) => setTimeout(r, 20000));
}
logs.sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp));
const msgs = logs.map((l) => String(l.message));
const b = msgs.map((m, i) => (/: BEGIN /.test(m) ? i : -1)).filter((i) => i >= 0).pop();
if (b == null) { console.log('No account health report found yet'); process.exit(1); }
const block = msgs.slice(b, msgs.findIndex((m, i) => i > b && /: END$/.test(m)) + 1);
console.log(`report lines ${block.length}; accounts ${block.filter((m) => /: ACCOUNT #/.test(m)).length}; accounts that cannot sign in now ${block.filter((m) => /CAN SIGN IN: NO/.test(m)).length}; report time ${logs.find((l) => l.message === block[0])?.timestamp}`);
// Request trace lines (src/lib/accessTrace.js), last 24 h, oldest first.
const trace = []; let endT = '';
const startT = new Date(Date.now() - 24 * 3600e3).toISOString();
for (let i = 0; i < 40; i += 1) {
  const r = await rn(`/logs?ownerId=${encodeURIComponent(svc.ownerId)}&resource=${ID}&type=app&limit=100&direction=backward&text=${encodeURIComponent('Access trace')}&startTime=${encodeURIComponent(startT)}${endT}`);
  if (r.error) break;
  trace.push(...(r.logs || [])); if (!r.hasMore || !r.nextEndTime) break; endT = `&endTime=${encodeURIComponent(r.nextEndTime)}`;
}
trace.sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp));
console.log(`trace lines ${trace.length}`);
block.push('--- ACCESS TRACE (UTC) ---', ...trace.map((l) => `${String(l.timestamp).slice(5, 19)} ${String(l.message).replace(/^Access trace: /, '')}`));
const key = randomBytes(32); const iv = randomBytes(12);
const c = createCipheriv('aes-256-gcm', key, iv);
const data = Buffer.concat([c.update(block.join('\n'), 'utf8'), c.final()]);
const wrapped = publicEncrypt({ key: readFileSync(new URL('./readout-pub.pem', import.meta.url)), oaepHash: 'sha256', padding: constants.RSA_PKCS1_OAEP_PADDING }, key);
const out = [wrapped, iv, c.getAuthTag(), data].map((x) => x.toString('base64')).join('.');
for (let i = 0; i < out.length; i += 3000) console.log(`ENC ${String(i / 3000).padStart(3, '0')} ${out.slice(i, i + 3000)}`);
