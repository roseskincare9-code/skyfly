// Copies ONE key from a GitHub Actions secret to the Skyfly Render service, without anyone seeing it:
// the owner saves the key in GitHub (Settings → Secrets and variables → Actions; the value is write-only and
// masked in every log), then runs the "Set a Skyfly server key" workflow. This script:
//   - accepts only a fixed list of names, and only the Skyfly service (srv-db8dgdhsrm7s73e959qg, never AIVORA);
//   - checks the key with its provider first (status code only) and changes nothing if the provider rejects it;
//   - sets that ONE variable (PUT …/env-vars/<NAME>: every other variable and setting stays as it is);
//   - redeploys and waits until the new deploy is live.
// It never prints, writes or returns the value: only its name, length and status codes.
const API = 'https://api.render.com/v1';
const SERVICE_ID = 'srv-db8dgdhsrm7s73e959qg';
const ALLOWED = ['OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'META_APP_ID', 'META_APP_SECRET', 'META_LOGIN_CONFIG_ID', 'RESEND_API_KEY', 'CLOUDFLARE_API_TOKEN', 'PAYSTACK_SECRET_KEY', 'SCALEFORGE_PAYSTACK_SECRET_KEY', 'SCALEFORGE_PAYSTACK_SUBACCOUNT'];
const NAME = String(process.env.SECRET_NAME ?? '');
const VALUE = String(process.env.SECRET_VALUE ?? '').trim();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// Non-secret rollout switches with one fixed value each, set by this code (never from a form or a secret).
// SKYFLY_CREDENTIAL_WRITE=v1: W6 rollout step 0 (docs/credential-encryption.md §6 and §11).
// SCALEFORGE_PAYSTACK_LIVE_APPROVED=yes: the owner's deliberate approval for ScaleForge Business Hub to take real
// (live) Paystack payments for its training orders. Without it a live key is ignored and only test orders can pay.
const FIXED = { SKYFLY_CREDENTIAL_WRITE: 'v1', SCALEFORGE_PAYSTACK_LIVE_APPROVED: 'yes' };
// Must stay absent while the fixed switch is set (W6: v1 reading on, no key rotation).
const MUST_STAY_UNSET = { SKYFLY_CREDENTIAL_WRITE: ['SKYFLY_LEGACY_CREDENTIALS', 'SKYFLY_ENCRYPTION_KEYS_PREVIOUS'] };

async function render(path, { method = 'GET', body } = {}) {
  const res = await fetch(`${API}${path}`, {
    method, headers: { Authorization: `Bearer ${process.env.RENDER_API_KEY}`, Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(30000),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`Render API ${method} ${path.replace(/\/env-vars\/.*/, '/env-vars/…')} → HTTP ${res.status}`);
  return text ? JSON.parse(text) : null;
}

// Provider check, status only. Returns null when the provider has no simple key check.
async function providerCheck(name, value) {
  const get = async (url, headers) => (await fetch(url, { headers, signal: AbortSignal.timeout(20000) })).status;
  if (name === 'OPENAI_API_KEY') return { provider: 'OpenAI', status: await get('https://api.openai.com/v1/models', { Authorization: `Bearer ${value}` }) };
  if (name === 'ANTHROPIC_API_KEY') return { provider: 'Anthropic', status: await get('https://api.anthropic.com/v1/models', { 'x-api-key': value, 'anthropic-version': '2023-06-01' }) };
  if (name === 'RESEND_API_KEY') return { provider: 'Resend', status: await get('https://api.resend.com/domains', { Authorization: `Bearer ${value}` }) };
  // Paystack: lists one transaction with the key (read-only); 401 means the key is wrong.
  if (name === 'PAYSTACK_SECRET_KEY') return { provider: 'Paystack', status: await get('https://api.paystack.co/transaction?perPage=1', { Authorization: `Bearer ${value}` }) };
  // ScaleForge: the Paystack account is shared with Larose Skincare, so the check reads no transaction at all. It asks
  // Paystack to verify a reference that cannot exist: a valid key with the "verify transaction" permission gets 400
  // ("Transaction reference not found"); a wrong key gets 401, and a restricted key without that permission 401/403.
  if (name === 'SCALEFORGE_PAYSTACK_SECRET_KEY') {
    const { randomBytes } = await import('node:crypto');
    const status = await get(`https://api.paystack.co/transaction/verify/skyfly-key-check-${randomBytes(8).toString('hex')}`, { Authorization: `Bearer ${value}` });
    return { provider: 'Paystack', status, accepted: status === 400 || status === 404 || status === 200 };
  }
  if (name === 'CLOUDFLARE_API_TOKEN') return { provider: 'Cloudflare', status: await get('https://api.cloudflare.com/client/v4/user/tokens/verify', { Authorization: `Bearer ${value}` }) };
  return null;
}

if (!process.env.RENDER_API_KEY) throw new Error('RENDER_API_KEY is not set (repository secret)');
if (FIXED[NAME] !== undefined) { await setFixed(NAME, FIXED[NAME]); process.exit(0); }
if (!ALLOWED.includes(NAME)) throw new Error(`Not an allowed name: ${NAME || '(empty)'}`);
if (!VALUE) {
  console.log(`MISSING: there is no GitHub Actions secret named ${NAME} (Settings → Secrets and variables → Actions → New repository secret; the name must be exactly ${NAME}). Nothing was changed.`);
  process.exit(1);
}
// Paystack: only a TEST secret key may be set here. Live billing needs the owner's explicit approval and a
// separate, deliberate change; a public key (pk_…) is not what the server needs.
if (NAME === 'PAYSTACK_SECRET_KEY') {
  if (/^sk_live_/.test(VALUE)) { console.log('REFUSED: this is a Paystack LIVE secret key. Only a test key (sk_test_…) can be set until live billing is approved. Nothing was changed.'); process.exit(1); }
  if (!/^sk_test_[A-Za-z0-9]+$/.test(VALUE)) { console.log(`REFUSED: PAYSTACK_SECRET_KEY must be the Paystack TEST secret key (starts with "sk_test_")${/^pk_/.test(VALUE) ? '; this looks like the public key (pk_…)' : ''}. Nothing was changed.`); process.exit(1); }
}
// ScaleForge Business Hub's Paystack key for production: only a LIVE key, either a restricted key (rk_live_…,
// recommended: limited to the calls Skyfly makes) or a secret key (sk_live_…). Test keys are for development and
// test environments, never the production service. A live key only takes real payments once
// SCALEFORGE_PAYSTACK_LIVE_APPROVED is set to yes (a separate, deliberate step); until then it is ignored.
if (NAME === 'SCALEFORGE_PAYSTACK_SECRET_KEY' && !/^(sk|rk)_live_[A-Za-z0-9_]+$/.test(VALUE)) {
  console.log(`REFUSED: SCALEFORGE_PAYSTACK_SECRET_KEY must be a Paystack LIVE key (starts with "rk_live_" or "sk_live_")${/^pk_/.test(VALUE) ? '; this looks like the public key (pk_…)' : /^(sk|rk)_test_/.test(VALUE) ? '; this is a test key' : ''}. Nothing was changed.`);
  process.exit(1);
}
// The Paystack subaccount the Hub's checkouts settle into (not a secret; an ACCT_ code).
if (NAME === 'SCALEFORGE_PAYSTACK_SUBACCOUNT' && !/^ACCT_[A-Za-z0-9]+$/.test(VALUE)) {
  console.log('REFUSED: SCALEFORGE_PAYSTACK_SUBACCOUNT must be a Paystack subaccount code (starts with "ACCT_"). Nothing was changed.');
  process.exit(1);
}
if (/\s/.test(VALUE)) throw new Error(`${NAME} contains spaces or line breaks; save it again without them. Nothing was changed.`);
// Shape hints only (never the value): help the owner fix a mis-pasted secret. The provider decides validity.
const hints = [
  ...(/^["'`]|["'`]$/.test(VALUE) ? ['it starts or ends with a quote mark: save it again without quotes'] : []),
  ...(/^[A-Z_]+=/.test(VALUE) ? ['it starts with "NAME=": save only the key itself, not the variable name'] : []),
  ...(NAME === 'OPENAI_API_KEY' && !VALUE.startsWith('sk-') ? ['it does not start with "sk-" as OpenAI API keys do (an organisation or project ID, or a ChatGPT login, is not an API key)'] : []),
  ...(/[^A-Za-z0-9_\-]/.test(VALUE.replace(/^["'`]|["'`]$/g, '')) ? ['it contains characters other than letters, digits, "-" and "_"'] : []),
];
console.log(`Secret ${NAME}: present, ${VALUE.length} characters (value never printed)${hints.length ? `; check: ${hints.join('; ')}` : ''}.`);

const check = await providerCheck(NAME, VALUE);
if (check) {
  console.log(`${check.provider} key check: HTTP ${check.status}`);
  if (check.status === 401 || check.status === 403) {
    console.log(`${check.provider} rejected the key (HTTP ${check.status}). Nothing was changed on Render.${hints.length ? ' Likely cause: the saved secret ' + hints[0] + '.' : ' Create a new key and save it again as the secret.'}`);
    process.exit(1);
  }
  if (check.accepted === false) {
    console.log(`${check.provider} did not confirm the key (HTTP ${check.status}). Nothing was changed on Render; run the workflow again later.`);
    process.exit(1);
  }
  if (check.accepted) console.log(`${check.provider} accepted the key (a made-up reference was reported as not found; no transaction was read).`);
  else if (check.status >= 400) console.log(`Note: ${check.provider} answered ${check.status}; the key is set anyway (it was not rejected as invalid).`);
}

// CHECK_ONLY=1: stop after the provider check (used by "Configure Skyfly" in check mode). Nothing on Render changes.
if (process.env.CHECK_ONLY === '1') { console.log(`CHECK ONLY: ${NAME} was not changed on Render.`); process.exit(0); }

const svc = await render(`/services/${SERVICE_ID}`);
if ((svc.name ?? svc.service?.name) !== 'skyfly') throw new Error('The target service is not the Skyfly service. Nothing was changed.');
const before = (await render(`/services/${SERVICE_ID}/env-vars?limit=100`)).map((e) => (e.envVar ?? e).key);
await render(`/services/${SERVICE_ID}/env-vars/${NAME}`, { method: 'PUT', body: { value: VALUE } });
const after = (await render(`/services/${SERVICE_ID}/env-vars?limit=100`)).map((e) => (e.envVar ?? e).key);
const lost = before.filter((k) => !after.includes(k));
console.log(`Render: ${NAME} ${before.includes(NAME) ? 'updated' : 'added'} on the skyfly service; variables before ${before.length}, after ${after.length}${lost.length ? `; MISSING NOW: ${lost.join(', ')}` : '; all others kept'}.`);

// SKIP_DEPLOY=1: set the variable only; a later step redeploys (used to set META_APP_ID and META_APP_SECRET together).
if (process.env.SKIP_DEPLOY === '1') { console.log('Not redeployed yet (a later step redeploys).'); process.exit(0); }
// ScaleForge settings redeploy the commit that is already live, so setting the key never ships code that is merged
// into main but not yet approved for deployment.
let liveCommit = null;
if (NAME.startsWith('SCALEFORGE_')) {
  const recent = (await render(`/services/${SERVICE_ID}/deploys?limit=5`)).map((x) => x.deploy ?? x);
  liveCommit = recent.find((x) => x.status === 'live')?.commit?.id ?? null;
  if (!liveCommit) { console.log('No live deploy with a commit was found: the variable is saved but NOT redeployed. Redeploy the live commit from Render.'); process.exit(1); }
}
const deploy = await render(`/services/${SERVICE_ID}/deploys`, { method: 'POST', body: { clearCache: 'do_not_clear', ...(liveCommit ? { commitId: liveCommit } : {}) } });
const id = (deploy.deploy ?? deploy).id;
console.log(`Redeploying${liveCommit ? ` the live commit ${liveCommit.slice(0, 7)}` : ''} (deploy ${id})…`);
let status = '';
for (let i = 0; i < 90 && !['live', 'build_failed', 'update_failed', 'canceled', 'deactivated'].includes(status); i += 1) {
  await sleep(10000);
  const d = await render(`/services/${SERVICE_ID}/deploys/${id}`);
  status = (d.deploy ?? d).status;
}
console.log(`Deploy ${id}: ${status || 'still running after 15 minutes'}`);
if (status !== 'live') process.exit(1);

// Sets one fixed, non-secret switch on the Skyfly service and redeploys the commit that is already live (so no new
// code goes out with it). Proves that nothing else changed: every other variable's value is compared before and after
// by a SHA-256 fingerprint computed in memory (the Render API returns values with the list; none is ever printed,
// written or returned), and the names that must stay absent are checked.
async function setFixed(name, value) {
  const { createHash } = await import('node:crypto');
  const svc = await render(`/services/${SERVICE_ID}`);
  if ((svc.name ?? svc.service?.name) !== 'skyfly') throw new Error('The target service is not the Skyfly service. Nothing was changed.');
  const list = async () => {
    const out = new Map();
    let cursor = '';
    for (let page = 0; page < 10; page += 1) {
      const rows = await render(`/services/${SERVICE_ID}/env-vars?limit=100${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
      for (const r of rows) { const e = r.envVar ?? r; out.set(e.key, { fp: createHash('sha256').update(String(e.value ?? '')).digest('hex'), isTarget: e.key === name, plain: e.key === name ? String(e.value ?? '') : null }); }
      if (rows.length < 100) break;
      cursor = rows[rows.length - 1].cursor; if (!cursor) break;
    }
    return out;
  };
  const deploys = (await render(`/services/${SERVICE_ID}/deploys?limit=5`)).map((d) => d.deploy ?? d);
  const live = deploys.find((d) => d.status === 'live');
  if (!live?.commit?.id) throw new Error('No live deploy with a commit was found. Nothing was changed.');
  const before = await list();
  const mustBeUnset = MUST_STAY_UNSET[name] ?? [];
  const presentBad = mustBeUnset.filter((k) => before.has(k));
  if (presentBad.length) { console.log(`REFUSED: ${presentBad.join(', ')} is set on the service; it must be absent for this step. Nothing was changed.`); process.exit(1); }
  console.log(`Service: skyfly (${SERVICE_ID}); live commit ${live.commit.id.slice(0, 7)}; variables before: ${before.size}; SKYFLY_ENCRYPTION_KEY ${before.has('SKYFLY_ENCRYPTION_KEY') ? 'set' : 'NOT SET'}.`);
  if (before.get(name)?.plain === value) { console.log(`${name} is already ${value}: nothing to change, no redeploy.`); return; }
  if (before.has(name)) console.log(`${name} exists with another value; it is set to ${value}.`);
  await render(`/services/${SERVICE_ID}/env-vars/${name}`, { method: 'PUT', body: { value } });
  const after = await list();
  const others = [...before.keys()].filter((k) => k !== name);
  const lost = others.filter((k) => !after.has(k));
  const changed = others.filter((k) => after.has(k) && after.get(k).fp !== before.get(k).fp);
  const added = [...after.keys()].filter((k) => !before.has(k) && k !== name);
  const ok = after.get(name)?.plain === value && !lost.length && !changed.length && !added.length && mustBeUnset.every((k) => !after.has(k));
  console.log(`After: ${name} = ${after.get(name)?.plain === value ? value : 'NOT SET AS EXPECTED'}; variables after: ${after.size}; other variables removed: ${lost.length ? lost.join(', ') : 'none'}; other variables whose value changed: ${changed.length ? changed.join(', ') : 'none'}; other variables added: ${added.length ? added.join(', ') : 'none'}.`);
  console.log(`SKYFLY_ENCRYPTION_KEY value unchanged: ${after.has('SKYFLY_ENCRYPTION_KEY') && after.get('SKYFLY_ENCRYPTION_KEY').fp === before.get('SKYFLY_ENCRYPTION_KEY')?.fp ? 'yes' : 'NO'}; ${mustBeUnset.map((k) => `${k}: ${after.has(k) ? 'SET' : 'not set'}`).join('; ')}.`);
  if (!ok) { console.log('STOP: the result is not exactly as expected. No redeploy.'); process.exit(1); }
  // Redeploy the commit that is already live: the setting takes effect, no new code is deployed.
  const deploy = await render(`/services/${SERVICE_ID}/deploys`, { method: 'POST', body: { clearCache: 'do_not_clear', commitId: live.commit.id } });
  const id = (deploy.deploy ?? deploy).id;
  console.log(`Redeploying the live commit ${live.commit.id.slice(0, 7)} (deploy ${id})…`);
  let status = '';
  for (let i = 0; i < 90 && !['live', 'build_failed', 'update_failed', 'canceled', 'deactivated', 'pre_deploy_failed'].includes(status); i += 1) {
    await sleep(10000);
    const d = await render(`/services/${SERVICE_ID}/deploys/${id}`);
    status = (d.deploy ?? d).status;
  }
  const d = await render(`/services/${SERVICE_ID}/deploys/${id}`);
  console.log(`Deploy ${id}: ${status || 'still running after 15 minutes'} (commit ${((d.deploy ?? d).commit?.id ?? '?').slice(0, 7)})`);
  if (status !== 'live') process.exit(1);
}
