// Checks Skyfly's Meta app credentials with Meta itself, read-only: META_APP_ID + META_APP_SECRET are used
// to request an app access token (client_credentials), then the app's public name is read with it. Proves the
// pair is valid and belongs together. Prints the app's ID and name only (both public); never the secret or
// the token. Changes nothing.   META_APP_ID=… META_APP_SECRET=… node scripts/check-meta-app.mjs
const GRAPH = process.env.META_CHECK_TEST_GRAPH || 'https://graph.facebook.com/v26.0'; // override only for the automated test (local mock)
const id = String(process.env.META_APP_ID ?? '').trim();
const secret = String(process.env.META_APP_SECRET ?? '').trim();
if (!id || !secret) { console.log(`MISSING  ${[!id && 'META_APP_ID', !secret && 'META_APP_SECRET'].filter(Boolean).join(', ')} (GitHub repository secrets). Nothing was checked.`); process.exit(2); }
if (!/^\d{6,20}$/.test(id)) { console.log('META_APP_ID must be the numeric App ID from Meta for Developers → your app → Settings → Basic.'); process.exit(1); }
if (process.env.GITHUB_ACTIONS) console.log(`::add-mask::${secret}`);
const tok = await fetch(`${GRAPH}/oauth/access_token?${new URLSearchParams({ client_id: id, client_secret: secret, grant_type: 'client_credentials' })}`, { signal: AbortSignal.timeout(20000) });
const t = await tok.json().catch(() => ({}));
if (!tok.ok || !t.access_token) { console.log(`REJECTED  Meta did not accept this App ID + App Secret pair (HTTP ${tok.status}: ${String(t.error?.message ?? '').slice(0, 160)}). Copy both again from Settings → Basic of the SAME app. Nothing was changed.`); process.exit(1); }
if (process.env.GITHUB_ACTIONS) console.log(`::add-mask::${t.access_token}`);
const app = await (await fetch(`${GRAPH}/${id}?${new URLSearchParams({ fields: 'id,name', access_token: t.access_token })}`, { signal: AbortSignal.timeout(20000) })).json().catch(() => ({}));
console.log(`OK  Meta accepted the App ID + App Secret: app "${app.name ?? '?'}" (${app.id ?? id}).`);
