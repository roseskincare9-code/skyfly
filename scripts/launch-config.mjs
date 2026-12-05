// Names-only snapshot of the production settings that decide which launch features can work: for each setting
// Skyfly reads, whether it is SET or NOT SET on the Render "skyfly" service. Never prints, stores or compares
// values. Read-only.   RENDER_API_KEY=… node scripts/launch-config.mjs
const API = 'https://api.render.com/v1';
const SERVICE_ID = 'srv-db8dgdhsrm7s73e959qg';
const GROUPS = {
  'Platform email (verification, password reset, alerts)': ['SKYFLY_NOTIFY_PROVIDER', 'SKYFLY_NOTIFY_API_KEY', 'SKYFLY_NOTIFY_FROM'],
  'Bot check on registration (Cloudflare Turnstile)': ['TURNSTILE_SITE_KEY', 'TURNSTILE_SECRET_KEY'],
  'Encryption of stored keys and backups': ['SKYFLY_ENCRYPTION_KEY', 'SKYFLY_BACKUP_KEY'],
  'AI: Cloudy / Claudia on Claude': ['ANTHROPIC_API_KEY'],
  'AI: ChatGPT (analyst, research, Claudia fallback)': ['OPENAI_API_KEY'],
  'Meta (Facebook/Instagram ads, login)': ['META_APP_ID', 'META_APP_SECRET', 'META_LOGIN_CONFIG_ID'],
  'Subscription billing (Paystack)': ['PAYSTACK_SECRET_KEY'],
  'Customer card payments (Stripe Connect)': ['STRIPE_SECRET_KEY', 'STRIPE_CONNECT_CLIENT_ID', 'STRIPE_WEBHOOK_SECRET'],
  'Customer payments (PayPal)': ['PAYPAL_CLIENT_ID', 'PAYPAL_CLIENT_SECRET', 'PAYPAL_WEBHOOK_ID'],
  'Google Sheets sync': ['GOOGLE_SERVICE_ACCOUNT_JSON'],
  'Main address': ['PUBLIC_BASE_URL'],
};
if (!process.env.RENDER_API_KEY) throw new Error('RENDER_API_KEY is not set');
const names = new Set();
for (let cursor = null, i = 0; i < 20; i += 1) {
  const res = await fetch(`${API}/services/${SERVICE_ID}/env-vars?limit=100${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`, {
    headers: { Authorization: `Bearer ${process.env.RENDER_API_KEY}`, Accept: 'application/json' }, signal: AbortSignal.timeout(30000),
  });
  if (!res.ok) throw new Error(`Render API → HTTP ${res.status}`);
  const page = await res.json();
  for (const x of page) { const e = x.envVar ?? x; if (e.key && String(e.value ?? '').trim() && e.value !== 'disabled') names.add(e.key); }
  cursor = page.length === 100 ? page.at(-1).cursor : null;
  if (!cursor) break;
}
// Settings can also come from environment groups linked to the service, and from secret files.
const get = async (path) => {
  const res = await fetch(`${API}${path}`, { headers: { Authorization: `Bearer ${process.env.RENDER_API_KEY}`, Accept: 'application/json' }, signal: AbortSignal.timeout(30000) });
  return res.ok ? res.json() : [];
};
for (const o of (await get('/owners?limit=20')).map((x) => x.owner ?? x)) {
  for (const g of (await get(`/env-groups?ownerId=${encodeURIComponent(o.id)}&limit=100`)).map((x) => x.envGroup ?? x)) {
    if (!(g.serviceLinks || []).some((l) => (l.id ?? l.serviceId) === SERVICE_ID)) continue;
    const full = await get(`/env-groups/${g.id}`);
    for (const e of (full.envVars || [])) if (e.key && String(e.value ?? '').trim()) names.add(e.key);
    for (const f of (full.secretFiles || [])) if (f.name) names.add(f.name);
  }
}
for (const f of (await get(`/services/${SERVICE_ID}/secret-files?limit=100`)).map((x) => x.secretFile ?? x)) if (f.name) names.add(f.name);
console.log(`CONFIG  (service settings, linked environment groups and secret files: ${names.size} names found; values never read out)`);
for (const [group, keys] of Object.entries(GROUPS)) {
  const set = keys.filter((k) => names.has(k));
  const status = set.length === keys.length ? 'READY' : set.length ? 'PARTIAL' : 'NOT SET';
  console.log(`CONFIG  ${status.padEnd(8)} ${group}: ${keys.map((k) => `${k}=${names.has(k) ? 'set' : 'not set'}`).join(', ')}`);
}
