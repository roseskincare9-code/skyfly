// DIAGNOSTIC BRANCH ONLY. Read-only: which payment-related env var NAMES exist on the Skyfly services
// (skyfly, skyfly-video). Values are never printed; for Paystack keys only the kind (sk/rk, live/test) is shown.
const API = 'https://api.render.com/v1';
async function render(path) {
  const res = await fetch(`${API}${path}`, { headers: { Authorization: `Bearer ${process.env.RENDER_API_KEY}`, Accept: 'application/json' }, signal: AbortSignal.timeout(30000) });
  if (!res.ok) throw new Error(`Render API GET ${path.replace(/\/env-vars.*/, '/env-vars')} → HTTP ${res.status}`);
  return res.json();
}
const want = new Set(['skyfly', 'skyfly-video']);
for (const o of (await render('/owners?limit=20')).map((x) => x.owner ?? x)) {
  const svcs = (await render(`/services?ownerId=${encodeURIComponent(o.id)}&limit=100`)).map((x) => x.service ?? x).filter((s) => want.has(s.name));
  for (const s of svcs) {
    const ev = (await render(`/services/${s.id}/env-vars?limit=100`)).map((x) => x.envVar ?? x);
    for (const e of ev) if (e.value) console.log(`::add-mask::${e.value}`);
    const pay = ev.filter((e) => /PAYSTACK|STRIPE|PAYPAL|PAYONEER|FLUTTER|LAROSE|PAY_/i.test(e.key));
    console.log(`Service ${s.name}: ${ev.length} env vars; payment-related names:`);
    for (const e of pay) {
      const v = String(e.value ?? '').trim();
      const kind = /^(sk|rk|pk)_(live|test)_/.test(v) ? v.match(/^(sk|rk|pk)_(live|test)_/)[0] + '…' : (/SECRET|KEY/.test(e.key) ? (v ? 'set (other format)' : 'empty') : (v.length <= 4 ? JSON.stringify(v) : 'set'));
      console.log(`  ${e.key}: ${kind}`);
    }
  }
}
