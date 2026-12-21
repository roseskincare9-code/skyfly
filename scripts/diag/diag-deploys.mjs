// Read-only: the Skyfly web service's latest deploys (commit, status, times). Prints no secrets.
const key = process.env.RENDER_API_KEY; if (!key) throw new Error('RENDER_API_KEY missing');
const r = await fetch('https://api.render.com/v1/services/srv-db8dgdhsrm7s73e959qg/deploys?limit=6', { headers: { Authorization: `Bearer ${key}`, Accept: 'application/json' } });
console.log('Render API HTTP', r.status);
for (const { deploy: d } of await r.json()) console.log([d.status, d.commit?.id?.slice(0, 7), (d.commit?.message || '').split('\n')[0].slice(0, 70), 'created', d.createdAt, 'finished', d.finishedAt, 'trigger', d.trigger].join(' | '));
// Public pages from this runner (a different network from the agent): status, Selar/Paystack wording.
for (const s of ['ai-content-creation-monetisation', 'whatsapp-business-sales-mastery', 'meta-ads-mastery']) {
  const res = await fetch(`https://getskyfly.com/p/${s}/`, { headers: { 'User-Agent': 'Mozilla/5.0 (Linux; Android 14; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Mobile Safari/537.36' } });
  const h = await res.text();
  console.log(s, 'HTTP', res.status, 'cf-cache', res.headers.get('cf-cache-status'), 'selar wording', h.includes('Pay securely on Selar'), 'paystack mentions', (h.match(/paystack/gi) || []).length);
}
