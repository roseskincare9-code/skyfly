// Read-only: Render request logs for the three course pages (last 12 h), as COUNTS only.
// Prints no IP addresses, no full user agents, no query strings (the repository is public).
const key = process.env.RENDER_API_KEY; if (!key) throw new Error('RENDER_API_KEY missing');
const H = { Authorization: `Bearer ${key}`, Accept: 'application/json' };
const SRV = 'srv-db8dgdhsrm7s73e959qg';
const svc = await (await fetch(`https://api.render.com/v1/services/${SRV}`, { headers: H })).json();
console.log('service', svc.name, 'suspended', svc.suspended, 'region', svc.serviceDetails?.region, 'plan', svc.serviceDetails?.plan);
const end = new Date(); const start = new Date(end - 12 * 3600e3);
const fam = (ua = '') => /FBAN|FBAV|FB_IAB/.test(ua) ? 'facebook-app' : /Instagram/.test(ua) ? 'instagram-app' : /WhatsApp/.test(ua) ? 'whatsapp-preview' : /Opera Mini|OPR/.test(ua) ? 'opera' : /HeadlessChrome|Playwright/.test(ua) ? 'automated-test' : /curl|python|node|Go-http|undici/i.test(ua) ? 'script' : /iPhone|iPad/.test(ua) ? 'iphone/ipad' : /Android/.test(ua) ? 'android' : /Windows|Macintosh|X11/.test(ua) ? 'desktop' : 'other';
const counts = {}; const seenPaths = {}; let total = 0; let next = null; let pages = 0;
do {
  const q = new URLSearchParams({ ownerId: svc.ownerId, startTime: start.toISOString(), endTime: end.toISOString(), limit: '100', direction: 'backward' });
  q.append('resource', SRV);
  if (next) { q.set('startTime', next.startTime); q.set('endTime', next.endTime); }
  const r = await fetch(`https://api.render.com/v1/logs?${q}`, { headers: H });
  if (!r.ok) { console.log('logs HTTP', r.status, (await r.text()).slice(0, 200)); break; }
  const d = await r.json();
  if (pages === 0) { console.log('fetched', (d.logs || []).length, 'hasMore', d.hasMore); const ls = d.logs || []; if (ls[0]) console.log('label names:', (ls[0].labels || []).map((x) => x.name).join(','), 'msg-start:', String(ls[0].message || '').slice(0, 25).replace(/\d+\.\d+\.\d+\.\d+/g, 'IP')); }
  for (const l of d.logs || []) {
    const lab = Object.fromEntries((l.labels || []).map((x) => [x.name, x.value]));
    const msg = String(l.message || ''); const mm = msg.match(/\/(p\/[a-z0-9-]+|api\/public\/[a-z]+)/); const p = String(lab.path || lab.requestPath || (mm ? '/' + mm[1] : '')).split('?')[0];
    const sc = (msg.match(/\b([1-5]\d\d)\b/) || [])[1]; if (!lab.statusCode && sc) lab.statusCode = sc; lab.type = lab.type || '';
    seenPaths[p.split('/').slice(0, 3).join('/')] = (seenPaths[p.split('/').slice(0, 3).join('/')] || 0) + 1;
    if (!/^\/p\/(ai-content-creation-monetisation|whatsapp-business-sales-mastery|meta-ads-mastery)|^\/api\/public\/(leads|pages\/(ai-content|whatsapp-business|meta-ads))/.test(p)) continue;
    const k = `${lab.type}:${lab.statusCode || '?'} ${lab.method || ''} ${p.replace(/\/(catalog|tracking)$/, '/$1')} [${fam(lab.userAgent)}]`;
    counts[k] = (counts[k] || 0) + 1; total++;
  }
  next = d.hasMore ? { startTime: d.nextStartTime, endTime: d.nextEndTime } : null;
} while (next && ++pages < 60);
console.log('path prefixes seen:', JSON.stringify(Object.entries(seenPaths).sort((a, b) => b[1] - a[1]).slice(0, 15)));
console.log('course-page requests in the last 12 h:', total);
for (const [k, n] of Object.entries(counts).sort((a, b) => b[1] - a[1])) console.log(String(n).padStart(5), k);
