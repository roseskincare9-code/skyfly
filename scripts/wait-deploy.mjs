// Waits until the Skyfly service's newest deploy is live, then gives the server time for its start-up
// launch checks (real test email, Turnstile secret) before anything is tested. Read-only. Prints no secrets.
const API = 'https://api.render.com/v1';
const SERVICE_ID = 'srv-db8dgdhsrm7s73e959qg';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const get = async (p) => { const r = await fetch(`${API}${p}`, { headers: { Authorization: `Bearer ${process.env.RENDER_API_KEY}`, Accept: 'application/json' } }); if (!r.ok) throw new Error(`Render ${p.split('?')[0]}: HTTP ${r.status}`); return r.json(); };
let status = ''; let id = '';
for (let i = 0; i < 90; i += 1) {
  const [d] = (await get(`/services/${SERVICE_ID}/deploys?limit=1`)).map((x) => x.deploy ?? x);
  ({ status, id } = d);
  if (['live', 'build_failed', 'update_failed', 'canceled'].includes(status)) break;
  await sleep(10000);
}
console.log(`Newest deploy ${id}: ${status}`);
if (status !== 'live') process.exit(1);
await sleep(Number(process.env.SETTLE_MS ?? 60000));
console.log('Waited for the start-up launch checks.');
