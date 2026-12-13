// W6: business-bound credentials, end to end, with two businesses (A and B) on a real database and stand-in
// WordPress / Telegram / Meta services. Numbers refer to the W6 test list (docs/credential-encryption.md):
//  14 workers, 15 MCP, 16 Cloudy, 17 webhooks, 18 Super Admin each use a business's credential only for that
//     business: a credential copied or moved into another business's row is refused, and the other business's
//     secret never reaches any outside service on its behalf;
//  19 key rotation through the migration; 20 a revoked (replaced or disconnected) credential can't be reused;
//  21 several migration runs at once; 22 a failed run is recovered, rolled back and finalized;
//  plus the quarantine of uncertain ownership, and no plaintext in logs, migration records or admin pages.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import request from 'supertest';
import { setup, resetDatabase, signUp, openClientSignup, adminSignIn } from './helpers.js';
import { newApiKey } from '../src/lib/apiKeys.js';
import { callTool } from '../src/services/director.js';
import { CREDENTIALS, PLATFORM_CREDENTIALS, sealCredential, openCredential, isCurrent, formatOf } from '../src/lib/credentials.js';
import { encrypt as encryptV1 } from '../src/lib/secrets.js';
import { connectSite } from '../src/services/wordpress.js';
import { connectBot, recheckBot, disconnectBot } from '../src/services/telegram.js';
import { notifyTransport } from '../src/services/orderNotifications.js';
import { providerFor } from '../src/services/emailAutomation.js';
import { loadConnection, addConnection } from '../src/services/sheets.js';
import { sendTestEvent } from '../src/services/pixels.js';
import { handleLinkWebhook, ensureLinkEndpoint, saveLinkSecret } from '../src/services/stripeLinks.js';
import { storedGoogleKey, saveGoogleKey } from '../src/services/googleKey.js';
import { inventory, run, rollback, finalize, releaseQuarantined } from '../src/services/credentialMigration.js';

// ---- stand-in outside services: they record every credential they are sent
const seen = { wp: [], telegram: [], meta: [] };
const SECRETS = {
  A: { ck: `ck_${'a'.repeat(40)}`, cs: `cs_${'b'.repeat(40)}`, bot: `111111:AA${'x'.repeat(33)}`, email: `re_A${randomBytes(12).toString('hex')}`, sheet: 'https://sheetdb.io/api/v1/businessAAAA', pixel: `EAAB-pixel-A-${randomBytes(10).toString('hex')}`, whsec: `whsec_A${randomBytes(16).toString('hex')}` },
  B: { ck: `ck_${'c'.repeat(40)}`, cs: `cs_${'d'.repeat(40)}`, bot: `222222:BB${'y'.repeat(33)}`, email: `re_B${randomBytes(12).toString('hex')}`, sheet: 'https://sheetdb.io/api/v1/businessBBBB', pixel: `EAAB-pixel-B-${randomBytes(10).toString('hex')}`, whsec: `whsec_B${randomBytes(16).toString('hex')}` },
};
const json = (res, status, body) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
const server = createServer(async (req, res) => {
  for await (const _ of req) { /* drain */ }
  const u = new URL(req.url, 'http://x');
  if (u.pathname.startsWith('/tg/bot')) {
    const [, , tokenPart, method] = u.pathname.split('/');
    const token = tokenPart.slice(3);
    seen.telegram.push(token);
    const id = token.startsWith('111111') ? 111111 : token.startsWith('222222') ? 222222 : token.startsWith('333333') ? 333333 : 0;
    if (!id) return json(res, 401, { ok: false, error_code: 401, description: 'Unauthorized' });
    if (method === 'getMe') return json(res, 200, { ok: true, result: { id, is_bot: true, username: `bot${id}`, first_name: 'Bot' } });
    return json(res, 200, { ok: true, result: true });
  }
  if (u.pathname.startsWith('/meta')) { seen.meta.push(u.searchParams.get('access_token')); return json(res, 200, { events_received: 1 }); }
  const auth = Buffer.from(String(req.headers.authorization ?? '').replace(/^Basic /, ''), 'base64').toString();
  if (auth) seen.wp.push(auth);
  const path = u.pathname.split('/').slice(2).join('/');
  if (path === 'wp-json/' || path === 'wp-json') return json(res, 200, { name: 'Store', namespaces: ['wp/v2', 'wc/v3'] });
  const ok = [SECRETS.A, SECRETS.B].some((s) => auth === `${s.ck}:${s.cs}`);
  if (!ok) return json(res, 401, { code: 'woocommerce_rest_cannot_view', message: 'Sorry, you cannot list resources.' });
  const who = auth === `${SECRETS.A.ck}:${SECRETS.A.cs}` ? 'A' : 'B';
  if (path.startsWith('wp-json/wc/v3/products')) { res.setHeader('x-wp-total', '1'); return json(res, 200, [{ id: 1, name: `Product of ${who}`, status: 'publish', price: '10', stock_status: 'instock', categories: [] }]); }
  if (path.startsWith('wp-json/wc/v3/')) return json(res, 200, []);
  return json(res, 404, { code: 'rest_no_route' });
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;

const KEY = randomBytes(32);
const { pool, app, config } = setup({
  encryptionKey: KEY, wordpress: { allowLocalHttp: true }, telegram: { apiBase: `${base}/tg` }, metaGraphBase: `${base}/meta`, analyst: null, cloudy: null,
});
let A; let B; let admin; let keyA; let keyB;
const logs = [];
const original = { log: console.log, error: console.error, warn: console.warn, info: console.info };

const mkKey = async (b) => { const k = newApiKey(); await pool.query("INSERT INTO api_keys (business_id, name, key_prefix, key_hash, allow_mcp) VALUES ($1, 'mcp', $2, $3, true)", [b, k.prefix, k.hash]); return k.key; };
const mcp = (key, name, args = {}) => request(app).post('/mcp').set('accept', 'application/json, text/event-stream').set('authorization', `Bearer ${key}`)
  .send({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
const row = async (table, where, args) => (await pool.query(`SELECT * FROM ${table} WHERE ${where}`, args)).rows[0];
const allSecrets = () => [...Object.values(SECRETS.A), ...Object.values(SECRETS.B)];

before(async () => {
  for (const k of Object.keys(original)) console[k] = (...a) => { logs.push(a.map(String).join(' ')); original[k](...a); };
  await resetDatabase(pool);
  await signUp(app, { name: 'Founder', email: 'founder@w6.test' });
  await pool.query("UPDATE users SET is_platform_admin = true WHERE email = 'founder@w6.test'");
  await openClientSignup(pool);
  await signUp(app, { name: 'Ada', email: 'ada@w6.test', business: 'Business A' });
  await signUp(app, { name: 'Bo', email: 'bo@w6.test', business: 'Business B' });
  [A, B] = await Promise.all(['Business A', 'Business B'].map(async (n) => Number((await pool.query('SELECT id FROM businesses WHERE name = $1', [n])).rows[0].id)));
  admin = request.agent(app);
  assert.equal((await adminSignIn(admin, { email: 'founder@w6.test' })).status, 302);
  keyA = await mkKey(A); keyB = await mkKey(B);

  // Each business connects its own integrations through the real code paths.
  for (const [b, s, site] of [[A, SECRETS.A, 'siteA'], [B, SECRETS.B, 'siteB']]) {
    await connectSite(pool, config, { businessId: b, userId: null, siteUrl: `${base}/${site}`, authKind: 'woocommerce_key', login: s.ck, secret: s.cs });
    await connectBot(pool, config, { businessId: b, userId: null, token: s.bot });
    const credId = randomUUID();
    await pool.query("INSERT INTO email_settings (business_id, provider, api_key_enc, api_key_hint, from_email, cred_id) VALUES ($1, 'resend', $2, 'hint', 'shop@example.com', $3)",
      [b, sealCredential(config, CREDENTIALS.email_api_key, { business_id: b, provider: 'resend', cred_id: credId }, s.email), credId]);
    await addConnection(pool, KEY, b, { name: 'Orders', apiUrl: s.sheet });
    const pixelCred = randomUUID();
    await pool.query(`INSERT INTO tracking_pixels (business_id, platform, name, pixel_id, enabled, all_pages, events, server_purchase, access_token_enc, test_event_code, cred_id)
      VALUES ($1, 'meta', 'Pixel', $2, true, true, ARRAY['Purchase'], true, $3, 'TEST1', $4)`,
    [b, b === A ? '111111111111111' : '222222222222222', sealCredential(config, CREDENTIALS.tracking_access_token, { business_id: b, platform: 'meta', cred_id: pixelCred }, s.pixel), pixelCred]);
    await ensureLinkEndpoint(pool, null, b);
    await saveLinkSecret(pool, config, null, b, s.whsec);
  }
});
after(async () => { Object.assign(console, original); server.close(); await pool.end(); });

test('every credential saved through the application is stored bound (v2, current key), never in plaintext', async () => {
  const inv = await inventory(pool, config);
  assert.ok(inv.totals.values >= 14, `stored ${inv.totals.values}`);
  assert.equal(inv.totals.current, inv.totals.values, JSON.stringify(inv.totals));
  for (const t of ['wordpress_connections', 'telegram_connections', 'email_settings', 'sheet_connections', 'tracking_pixels', 'stripe_link_webhooks']) {
    const text = JSON.stringify((await pool.query(`SELECT * FROM ${t}`)).rows);
    for (const s of allSecrets()) assert.ok(!text.includes(s), `${t} holds a plaintext credential`);
  }
});

test('14: workers (email, notifications, Telegram, sheets, pixels) use each business\'s own credential, and refuse one copied from another business', async () => {
  // Own credentials work.
  assert.equal((await notifyTransport(pool, config, A)).apiKey, SECRETS.A.email);
  assert.equal(providerFor(await row('email_settings', 'business_id = $1', [B]), KEY, config).apiKey, SECRETS.B.email);
  assert.equal((await recheckBot(pool, config, A)).ok, true);
  assert.equal((await loadConnection(pool, KEY, B, (await row('sheet_connections', 'business_id = $1', [B])).id)).url, SECRETS.B.sheet);
  // Copy every one of A's ciphertexts into B's rows (what a bug, a bad query or a database attacker could do).
  for (const [t, c] of [['email_settings', 'api_key_enc'], ['telegram_connections', 'token_enc'], ['wordpress_connections', 'login_enc'], ['wordpress_connections', 'secret_enc'], ['sheet_connections', 'api_url_enc'], ['tracking_pixels', 'access_token_enc'], ['stripe_link_webhooks', 'signing_secret_enc']]) {
    await pool.query(`UPDATE ${t} SET ${c} = (SELECT ${c} FROM ${t} WHERE business_id = $1 LIMIT 1) WHERE business_id = $2`, [A, B]);
  }
  seen.telegram.length = 0; seen.meta.length = 0;
  const rowOf = { email: await row('email_settings', 'business_id = $1', [B]) };
  assert.equal(await notifyTransport(pool, config, B), null, 'B falls back (no Skyfly sender configured) instead of using A\'s key');
  assert.throws(() => providerFor(Object.assign({}, { from_email: 'shop@example.com' }, rowOf.email), KEY, config), /can't be used/);
  await assert.rejects(recheckBot(pool, config, B), /can no longer be read/); // refused before Telegram is called
  assert.ok(!seen.telegram.includes(SECRETS.A.bot), 'A\'s bot token never reached Telegram for B');
  const sheet = await loadConnection(pool, KEY, B, (await row('sheet_connections', 'business_id = $1', [B])).id);
  assert.equal(sheet.url, null); assert.match(sheet.urlError, /can no longer be read/);
  const pixelB = await row('tracking_pixels', 'business_id = $1', [B]);
  const sent = await sendTestEvent(config, 'meta', pixelB, 'NGN', B);
  assert.equal(sent.ok, false); assert.match(sent.error, /can't be used/);
  assert.ok(!seen.meta.includes(SECRETS.A.pixel), 'A\'s pixel token never reached Meta for B');
  // A pixel row of A used for an event of B (wrong business context): refused too.
  const pixelA = await row('tracking_pixels', 'business_id = $1', [A]);
  assert.equal((await sendTestEvent(config, 'meta', pixelA, 'NGN', B)).ok, false);
  assert.equal((await sendTestEvent(config, 'meta', pixelA, 'NGN', A)).ok, true);
  assert.deepEqual(seen.meta, [SECRETS.A.pixel], 'only A\'s own event used A\'s token');
});

test('15–16: MCP and Cloudy reach only the calling business\'s store; a copied credential is refused, not used', async () => {
  seen.wp.length = 0;
  const a = await mcp(keyA, 'store_catalog').expect(200);
  assert.equal(a.body.result.isError, false, JSON.stringify(a.body));
  assert.match(a.body.result.content[0].text, /Product of A/);
  // B's row now holds A's WordPress ciphertexts (test 14): B's MCP client and B's Cloudy get an error, A's store is never called for B.
  const before = seen.wp.length;
  const b = await mcp(keyB, 'store_catalog').expect(200);
  assert.equal(b.body.result.isError, true);
  assert.match(b.body.result.content[0].text, /can no longer be read|reconnect/i);
  const cloudy = await callTool({ pool, config, businessId: B, userId: null, source: 'chat' }, 'store_catalog', {});
  assert.equal(cloudy.ok, false); assert.match(cloudy.error, /can no longer be read|reconnect/i);
  assert.equal(seen.wp.length, before, 'no request reached any store for B');
  // A business ID given by the caller is ignored: the API key decides the business.
  const spoof = await mcp(keyB, 'store_catalog', { business_id: String(A) }).expect(200);
  assert.equal(spoof.body.result.isError, true);
  assert.ok(!JSON.stringify([a.body, b.body, spoof.body, cloudy]).includes(SECRETS.A.cs), 'no credential in any answer');
});

test('17: webhooks: each Stripe endpoint verifies with its own business\'s secret only', async () => {
  const sign = (raw, secret) => { const t = Math.floor(Date.now() / 1000); return `t=${t},v1=${createHmac('sha256', secret).update(`${t}.${raw}`).digest('hex')}`; };
  const raw = JSON.stringify({ id: `evt_${randomBytes(6).toString('hex')}`, type: 'customer.created', livemode: false, data: { object: {} } });
  const epA = await row('stripe_link_webhooks', 'business_id = $1', [A]);
  const epB = await row('stripe_link_webhooks', 'business_id = $1', [B]);
  assert.equal((await handleLinkWebhook(pool, config, { token: epA.token, rawBody: Buffer.from(raw), signature: sign(raw, SECRETS.A.whsec) })).status, 200);
  // B's endpoint holds A's ciphertext (test 14): an event signed with A's secret is not accepted at B's address.
  const r = await handleLinkWebhook(pool, config, { token: epB.token, rawBody: Buffer.from(raw.replace('evt_', 'evt_b')), signature: sign(raw.replace('evt_', 'evt_b'), SECRETS.A.whsec) });
  assert.equal(r.status, 503); assert.equal(r.body.error, 'NOT_SET_UP');
  // B saves its own secret again: works, and A's secret still does not.
  await saveLinkSecret(pool, config, null, B, SECRETS.B.whsec);
  const raw2 = raw.replace('evt_', 'evt_c');
  assert.equal((await handleLinkWebhook(pool, config, { token: epB.token, rawBody: Buffer.from(raw2), signature: sign(raw2, SECRETS.B.whsec) })).status, 200);
  const raw3 = raw.replace('evt_', 'evt_d');
  assert.equal((await handleLinkWebhook(pool, config, { token: epB.token, rawBody: Buffer.from(raw3), signature: sign(raw3, SECRETS.A.whsec) })).status, 400);
});

test('18: Super Admin: the credentials page shows counts only, needs a Super Admin, and platform secrets are bound to the platform', async () => {
  const page = await admin.get('/admin/credentials').expect(200);
  assert.match(page.text, /data-credentials-status/);
  assert.match(page.text, /data-total="\d+"/);
  const stored = (await pool.query('SELECT token_enc AS v FROM telegram_connections UNION ALL SELECT api_key_enc FROM email_settings UNION ALL SELECT login_enc FROM wordpress_connections')).rows.map((r) => r.v);
  for (const s of [...allSecrets(), ...stored, KEY.toString('base64')]) assert.ok(!page.text.includes(s), 'no credential, ciphertext or key on the page');
  // Not for business owners or signed-out visitors.
  const owner = await signUp(app, { name: 'Cy', email: 'cy@w6.test', business: 'Business C' });
  assert.notEqual((await owner.get('/admin/credentials')).status, 200);
  assert.notEqual((await request(app).get('/admin/credentials')).status, 200);
  // Changing runs need the password again.
  const _csrf = page.text.match(/name="_csrf" value="([^"]+)"/)[1];
  const refused = await admin.post('/admin/credentials/run').type('form').send({ _csrf, mode: 'migrate', password: 'wrong' });
  assert.equal(refused.status, 403);
  // The Google service-account key is a platform secret: a business's ciphertext put in its place is refused.
  await saveGoogleKey(pool, KEY, JSON.stringify({ type: 'service_account', client_email: 'x@y.iam.gserviceaccount.com', private_key: '-----BEGIN PRIVATE KEY-----\nAAA\n-----END PRIVATE KEY-----\n', project_id: 'p' }));
  const g = await row('platform_settings', "key = 'google_service_account'", []);
  assert.equal(openCredential(KEY, PLATFORM_CREDENTIALS.google_service_account, {}, { stored: g.value.enc, businessId: 'platform' }).includes('service_account'), true);
  await pool.query("UPDATE platform_settings SET value = jsonb_set(value, '{enc}', to_jsonb((SELECT token_enc FROM telegram_connections WHERE business_id = $1))) WHERE key = 'google_service_account'", [A]);
  assert.match((await storedGoogleKey(pool, KEY)).problem, /cannot be decrypted/);
  await pool.query("DELETE FROM platform_settings WHERE key = 'google_service_account'");
});

test('20: a revoked credential can\'t be reused: replaced or disconnected records are refused by the database, and an old ciphertext does not open in the new record', async () => {
  // Restore B's own credentials (test 14 put A's ciphertexts there) by connecting again: new records.
  await connectBot(pool, config, { businessId: B, userId: null, token: SECRETS.B.bot });
  const first = await row('telegram_connections', 'business_id = $1', [B]);
  await connectBot(pool, config, { businessId: B, userId: null, token: `333333:CC${'z'.repeat(33)}` }); // the owner replaces the bot token
  const second = await row('telegram_connections', 'business_id = $1', [B]);
  assert.notEqual(second.cred_id, first.cred_id);
  assert.equal((await pool.query('SELECT 1 FROM credential_revocations WHERE cred_id = $1', [first.cred_id])).rowCount, 1);
  // Putting the old record back is refused by the database itself.
  await assert.rejects(pool.query('UPDATE telegram_connections SET cred_id = $2, token_enc = $3 WHERE business_id = $1', [B, first.cred_id, first.token_enc]), /credential record was revoked/);
  // The old ciphertext alone does not open in the new record.
  await pool.query('UPDATE telegram_connections SET token_enc = $2 WHERE business_id = $1', [B, first.token_enc]);
  seen.telegram.length = 0;
  await assert.rejects(recheckBot(pool, config, B), /can no longer be read/);
  assert.ok(!seen.telegram.includes(SECRETS.B.bot), 'the replaced token was not used');
  // Disconnecting revokes the record; a row re-created with it is refused.
  await disconnectBot(pool, config, B).catch(() => {});
  assert.equal((await pool.query('SELECT 1 FROM telegram_connections WHERE business_id = $1', [B])).rowCount, 0);
  await assert.rejects(pool.query(`INSERT INTO telegram_connections (business_id, token_enc, token_hint, bot_id, bot_username, hook_path, hook_secret_hash, cred_id)
    VALUES ($1, $2, 'x', 333333, 'bot', 'p', 'h', $3)`, [B, second.token_enc, second.cred_id]), /credential record was revoked/);
  // Reconnecting creates a fresh record and works.
  await connectBot(pool, config, { businessId: B, userId: null, token: SECRETS.B.bot });
  assert.equal((await recheckBot(pool, config, B)).ok, true);
});

// Every business saves its own credentials again (new records, current format), as an owner reconnecting would.
async function resaveOwn() {
  for (const [b, s, site] of [[A, SECRETS.A, 'siteA'], [B, SECRETS.B, 'siteB']]) {
    await connectSite(pool, config, { businessId: b, userId: null, siteUrl: `${base}/${site}`, authKind: 'woocommerce_key', login: s.ck, secret: s.cs });
    await connectBot(pool, config, { businessId: b, userId: null, token: s.bot });
    const c1 = randomUUID();
    await pool.query('UPDATE email_settings SET api_key_enc = $2, cred_id = $3 WHERE business_id = $1', [b, sealCredential(config, CREDENTIALS.email_api_key, { business_id: b, provider: 'resend', cred_id: c1 }, s.email), c1]);
    const c2 = randomUUID();
    await pool.query("UPDATE sheet_connections SET api_url_enc = $2, cred_id = $3 WHERE business_id = $1 AND name = 'Orders'", [b, sealCredential(config, CREDENTIALS.sheet_api_url, { business_id: b, cred_id: c2 }, s.sheet), c2]);
    const c3 = randomUUID();
    await pool.query("UPDATE tracking_pixels SET access_token_enc = $2, cred_id = $3 WHERE business_id = $1 AND platform = 'meta'", [b, sealCredential(config, CREDENTIALS.tracking_access_token, { business_id: b, platform: 'meta', cred_id: c3 }, s.pixel), c3]);
    await saveLinkSecret(pool, config, null, b, s.whsec);
  }
}

// ---- Migration. Old (v1) values are put back in place, as they are in production before the migration.
async function downgradeEverything() {
  const v1 = {};
  for (const [name, spec] of Object.entries(CREDENTIALS)) {
    if (spec.retired) continue;
    const { rows } = await pool.query(`SELECT * FROM ${spec.table}`);
    for (const r of rows) {
      if (!r[spec.column]) continue;
      let plain;
      try { plain = openCredential(config, spec, r); } catch { continue; }
      const old = encryptV1(KEY, plain);
      await pool.query(`UPDATE ${spec.table} SET ${spec.column} = $2 WHERE ${spec.pk} = $1`, [r[spec.pk], old]);
      v1[`${name}:${r[spec.pk]}`] = old;
    }
  }
  return v1;
}
const formats = async () => (await inventory(pool, config)).totals;

test('22 (and dry run): a failed migration leaves that credential untouched and is completed by running again; nothing secret is logged or recorded', async () => {
  await resaveOwn(); // undo test 14's copies
  const originals = await downgradeEverything();
  const total = Object.keys(originals).length;
  assert.ok(total >= 12, `v1 values: ${total}`);
  assert.equal((await formats()).v1, total);
  // The application still works on v1 values during the migration window (dual read).
  assert.equal((await notifyTransport(pool, config, A)).apiKey, SECRETS.A.email);

  const dry = await run(pool, config, { mode: 'dry-run' });
  assert.equal(dry.counts.upgrade, total); assert.equal(dry.counts.quarantine, 0);
  assert.equal((await formats()).v1, total, 'a dry run changes nothing');

  logs.length = 0;
  let n = 0;
  const broken = await run(pool, config, { mode: 'migrate', hooks: { beforeWrite: () => { n += 1; if (n === 3) throw new Error('simulated crash'); } } });
  assert.equal(broken.counts.failed, 1); assert.equal(broken.counts.migrated, total - 1);
  const failed = (await pool.query("SELECT * FROM credential_migration WHERE status = 'failed'")).rows;
  assert.equal(failed.length, 1);
  const [spec, rowKey] = [failed[0].spec, failed[0].row_key];
  const still = await pool.query(`SELECT ${CREDENTIALS[spec].column} AS v FROM ${CREDENTIALS[spec].table} WHERE ${CREDENTIALS[spec].pk} = $1`, [rowKey]);
  assert.equal(still.rows[0].v, originals[`${spec}:${rowKey}`], 'the failed credential is exactly as before');

  const again = await run(pool, config, { mode: 'migrate' });
  assert.deepEqual([again.counts.migrated, again.counts.current, again.counts.failed], [1, total - 1, 0]);
  assert.equal((await formats()).current, (await formats()).values);
  const third = await run(pool, config, { mode: 'migrate' });
  assert.equal(third.counts.migrated, 0, 'idempotent: nothing left to do');
  assert.equal((await run(pool, config, { mode: 'verify' })).counts.failed, 0);

  // Everything still works, bound to its own business.
  assert.equal((await notifyTransport(pool, config, A)).apiKey, SECRETS.A.email);
  assert.equal((await recheckBot(pool, config, A)).ok, true);
  assert.equal((await mcp(keyA, 'store_catalog').expect(200)).body.result.isError, false);
  // The migration records keep the old ciphertext (until finalize) and never a secret; nothing secret was logged.
  const records = JSON.stringify((await pool.query('SELECT * FROM credential_migration')).rows);
  for (const s of allSecrets()) { assert.ok(!records.includes(s), 'a secret in the migration records'); assert.ok(!logs.join('\n').includes(s), 'a secret in the logs'); }
  assert.ok(records.includes(originals[`${spec}:${rowKey}`]), 'the previous ciphertext is kept for rollback');
});

test('22 (rollback and finalize): rollback restores the exact previous ciphertexts; finalize is refused until v1 reading is off', async () => {
  const before = await downgradeEverything(); // fresh v1 values, as a database restored from before the migration
  await pool.query('DELETE FROM credential_migration');
  assert.equal((await run(pool, config, { mode: 'migrate' })).counts.failed, 0);
  assert.equal((await formats()).v1, 0);
  const back = await rollback(pool, config);
  assert.equal(back.counts.failed, 0); assert.equal(back.counts.restored, Object.keys(before).length);
  for (const [k, v] of Object.entries(before)) {
    const [name, key] = [k.slice(0, k.lastIndexOf(':')), k.slice(k.lastIndexOf(':') + 1)];
    const s = CREDENTIALS[name];
    assert.equal((await pool.query(`SELECT ${s.column} AS v FROM ${s.table} WHERE ${s.pk} = $1`, [key])).rows[0].v, v, `${k} restored exactly`);
  }
  assert.equal((await formats()).v1, Object.keys(before).length);
  assert.equal((await run(pool, config, { mode: 'migrate' })).counts.failed, 0);
  const blocked = await finalize(pool, config);
  assert.equal(blocked.done, false); assert.ok(blocked.blockers.includes('legacy_read_on'));
  const off = { ...config, credentials: { ...config.credentials, legacyRead: false } };
  const done = await finalize(pool, off);
  assert.equal(done.done, true, JSON.stringify(done));
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM credential_migration WHERE old_value IS NOT NULL')).rows[0].n, 0);
  // With v1 reading off, everything still works (all bound), and a stray v1 value is refused.
  assert.equal((await notifyTransport(pool, off, A)).apiKey, SECRETS.A.email);
  assert.throws(() => openCredential(off, CREDENTIALS.telegram_bot_token, { business_id: A, cred_id: randomUUID(), token_enc: encryptV1(KEY, 'x') }), /can't be used/);
});

test('quarantine: a credential found under two businesses, or one that can\'t be decrypted, is never assigned; a Super Admin can release a shared one after review', async () => {
  // Same ciphertext under A and B (a copy), the same secret under A and B (re-entered), and an unreadable value.
  const shared = encryptV1(KEY, `444444:DD${'q'.repeat(33)}`);
  await pool.query('UPDATE telegram_connections SET token_enc = $1 WHERE business_id = ANY($2)', [shared, [A, B]]);
  await pool.query('UPDATE email_settings SET api_key_enc = $2 WHERE business_id = $1', [A, encryptV1(KEY, 're_same_secret_for_both_1234')]);
  await pool.query('UPDATE email_settings SET api_key_enc = $2 WHERE business_id = $1', [B, encryptV1(KEY, 're_same_secret_for_both_1234')]);
  await pool.query('UPDATE sheet_connections SET api_url_enc = $2 WHERE business_id = $1', [A, encryptV1(randomBytes(32), 'https://sheetdb.io/api/v1/lost')]);
  const r = await run(pool, config, { mode: 'migrate' });
  assert.equal(r.counts.quarantined, 5, JSON.stringify(r));
  const q = (await pool.query("SELECT spec, business_id, reason FROM credential_migration WHERE status = 'quarantined' ORDER BY spec, business_id")).rows.map((x) => `${x.spec}:${Number(x.business_id) === A ? 'A' : 'B'}:${x.reason}`);
  assert.deepEqual(q.sort(), ['email_api_key:A:shared_secret', 'email_api_key:B:shared_secret', 'sheet_api_url:A:undecryptable', 'telegram_bot_token:A:shared_ciphertext', 'telegram_bot_token:B:shared_ciphertext'].sort());
  assert.equal((await row('telegram_connections', 'business_id = $1', [A])).token_enc, shared, 'left exactly as it was');
  // The Super Admin page lists them (no values).
  const page = await admin.get('/admin/credentials').expect(200);
  assert.match(page.text, /shared ciphertext/); assert.ok(!page.text.includes(shared));
  // An undecryptable one can't be released; a shared one can, then it is sealed for the business on its row only.
  const ids = Object.fromEntries((await pool.query("SELECT id, spec, business_id, reason FROM credential_migration WHERE status = 'quarantined'")).rows.map((x) => [`${x.spec}:${Number(x.business_id)}`, x.id]));
  assert.equal(await releaseQuarantined(pool, ids[`sheet_api_url:${A}`], null), null);
  assert.ok(await releaseQuarantined(pool, ids[`email_api_key:${A}`], null));
  const r2 = await run(pool, config, { mode: 'migrate' });
  assert.equal(r2.counts.migrated, 1); assert.equal(r2.counts.quarantined, 4);
  const emailA = await row('email_settings', 'business_id = $1', [A]);
  assert.ok(isCurrent(config, emailA.api_key_enc));
  assert.throws(() => openCredential(config, CREDENTIALS.email_api_key, { ...emailA, business_id: B }));
  assert.equal(formatOf((await row('email_settings', 'business_id = $1', [B])).api_key_enc), 'v1', 'the other copy stays quarantined');
  assert.equal((await finalize(pool, { ...config, credentials: { ...config.credentials, legacyRead: false } })).done, false);
});

test('rollout step 1: the read-only dry run reports Meta OAuth grants and the pre-012 backup copies by category and owner; migrate is refused while new values are written as v1', async () => {
  const userA = (await pool.query("SELECT id FROM users WHERE email = 'ada@w6.test'")).rows[0].id;
  const grantPlain = `EAAG-oauth-${randomBytes(12).toString('hex')}`;
  const grantStored = encryptV1(KEY, grantPlain);
  const { rows: [grant] } = await pool.query("INSERT INTO meta_oauth_grants (business_id, user_id, token_enc, expires_at) VALUES ($1, $2, $3, now() + interval '1 hour') RETURNING id", [A, userA, grantStored]);
  // Backup rows have no foreign key: one belongs to Business A, one to a business that no longer exists, and one
  // under Business B holds the very same ciphertext as that orphan (so its ownership is uncertain too).
  const backupPlain = [`EAAB-backup-own-${randomBytes(8).toString('hex')}`, `EAAB-backup-orphan-${randomBytes(8).toString('hex')}`];
  const backupStored = backupPlain.map((v) => encryptV1(KEY, v));
  // (The backup schema is not emptied between test runs, so these rows are removed in a finally block.)
  await pool.query('DELETE FROM backup_before_012.pixel_settings WHERE id IN (900001, 900002, 900003)');
  await pool.query("INSERT INTO backup_before_012.pixel_settings (id, business_id, provider, access_token_enc) VALUES (900001, $1, 'meta', $2), (900002, 999999, 'meta', $3), (900003, $4, 'meta', $3)", [A, ...backupStored, B]);
  try {
  const snapshot = async () => JSON.stringify((await pool.query(`SELECT (SELECT json_agg(t ORDER BY id) FROM meta_oauth_grants t) AS g,
    (SELECT json_agg(t ORDER BY id) FROM backup_before_012.pixel_settings t) AS b, (SELECT json_agg(t ORDER BY id) FROM credential_migration t) AS m,
    (SELECT json_agg(t ORDER BY t::text) FROM telegram_connections t) AS tg, (SELECT json_agg(t ORDER BY t::text) FROM email_settings t) AS em`)).rows[0]);
  const untouched = await snapshot();

  // The first production step: new values still written as v1. The dry run reads only; migrate is refused.
  const step1 = { ...config, credentials: { ...config.credentials, write: 'v1' } };
  const dry = await run(pool, step1, { mode: 'dry-run' });
  const place = (n) => dry.places.find((p) => p.name === n);
  const g = place('meta_oauth_token');
  assert.deepEqual([g.present, g.total, g.formats, g.ownership, g.actions], [true, 1, { v1: 1 }, { owned: 1 }, { upgrade: 1 }]);
  const bk = place('legacy_pixel_token_backup_012');
  assert.deepEqual([bk.present, bk.retired, bk.total, bk.formats, bk.ownership, bk.actions], [true, true, 3, { v1: 3 }, { owned: 2, no_business: 1 }, { upgrade: 1, quarantine: 2 }]);
  assert.deepEqual(dry.quarantine.filter((q) => q.spec === 'legacy_pixel_token_backup_012'),
    [{ spec: 'legacy_pixel_token_backup_012', table: 'backup_before_012.pixel_settings', row_key: '900002', business_id: '999999', ownership: 'no_business', format: 'v1', reason: 'no_business' },
      { spec: 'legacy_pixel_token_backup_012', table: 'backup_before_012.pixel_settings', row_key: '900003', business_id: String(B), ownership: 'owned', format: 'v1', reason: 'shared_ciphertext' }]);
  assert.equal(place('google_service_account').platform, true);
  // Every value is counted once: the categories, the ownership and the plan all add up to the same total.
  assert.equal(dry.places.reduce((a, p) => a + p.total, 0), dry.counts.values);
  assert.equal(Object.values(dry.ownership).reduce((a, n) => a + n, 0), dry.counts.values);
  assert.equal(dry.quarantine.length, dry.counts.quarantine);
  assert.deepEqual(dry.migrate_blockers, ['write_format_v1']);
  const out = JSON.stringify(dry);
  for (const v of [grantPlain, grantStored, ...backupPlain, ...backupStored, ...allSecrets(), KEY.toString('base64')]) assert.ok(!out.includes(v), 'no credential, ciphertext or key in the dry run');
  assert.equal((await run(pool, step1, { mode: 'verify' })).mode, 'verify');
  const refused = await run(pool, step1, { mode: 'migrate' });
  assert.deepEqual(refused, { mode: 'migrate', done: false, blockers: ['write_format_v1'] });
  assert.equal(await snapshot(), untouched, 'dry run, verify and the refused migrate changed nothing');

  // The Super Admin page shows the same detail (no password needed for a dry run) and no value.
  const page = await admin.get('/admin/credentials').expect(200);
  const _csrf = page.text.match(/name="_csrf" value="([^"]+)"/)[1];
  const shown = await admin.post('/admin/credentials/run').type('form').send({ _csrf, mode: 'dry-run' }).expect(200);
  assert.match(shown.text, /data-dry-run-places/); assert.match(shown.text, /data-place="meta_oauth_token" data-total="1"/);
  assert.match(shown.text, /data-place="legacy_pixel_token_backup_012" data-total="3"/); assert.match(shown.text, /<td>900002<\/td><td>999999<\/td><td>no business<\/td>/);
  for (const v of [grantPlain, grantStored, ...backupPlain, ...backupStored]) assert.ok(!shown.text.includes(v));
  assert.equal(await snapshot(), untouched);

  // Once v2 writing is switched on, migrate seals the grant and the owned backup copy, and leaves the orphan quarantined.
  const r = await run(pool, config, { mode: 'migrate' });
  assert.equal(r.counts.failed, 0);
  assert.equal(openCredential(config, CREDENTIALS.meta_oauth_token, await row('meta_oauth_grants', 'id = $1', [grant.id])), grantPlain);
  assert.equal(openCredential(config, CREDENTIALS.legacy_pixel_token_backup_012, await row('backup_before_012.pixel_settings', 'id = 900001', [])), backupPlain[0]);
  for (const id of [900002, 900003]) assert.equal((await row('backup_before_012.pixel_settings', 'id = $1', [id])).access_token_enc, backupStored[1], 'the orphan and its copy are left exactly as they were');
  } finally {
    await pool.query('DELETE FROM meta_oauth_grants WHERE id = $1', [grant.id]);
    await pool.query('DELETE FROM backup_before_012.pixel_settings WHERE id IN (900001, 900002, 900003)');
    await pool.query("DELETE FROM credential_migration WHERE spec IN ('meta_oauth_token', 'legacy_pixel_token_backup_012')");
  }
});

test('21: several migration runs at once never process the same credential twice and all finish consistent', async () => {
  // Clean state: every business re-saves its own credentials, then everything is put back to v1.
  await pool.query('DELETE FROM credential_migration');
  await resaveOwn();
  // Many more rows: 40 tracking IDs per business.
  for (const b of [A, B]) {
    for (let i = 0; i < 40; i += 1) {
      const c = randomUUID();
      await pool.query(`INSERT INTO tracking_pixels (business_id, platform, name, pixel_id, enabled, all_pages, events, server_purchase, access_token_enc, cred_id)
        VALUES ($1, 'tiktok', $2, $3, true, true, ARRAY['Purchase'], true, $4, $5)`, [b, `Bulk ${i}`, `C${String(b).padStart(3, '0')}BULK${String(i).padStart(10, '0')}`,
        sealCredential(config, CREDENTIALS.tracking_access_token, { business_id: b, platform: 'tiktok', cred_id: c }, `tok-${b}-${i}-${'x'.repeat(20)}`), c]);
    }
  }
  const originals = await downgradeEverything();
  const total = Object.keys(originals).length;
  const results = await Promise.all([1, 2, 3, 4].map(() => run(pool, config, { mode: 'migrate' })));
  const migrated = results.reduce((a, r) => a + r.counts.migrated, 0);
  assert.equal(migrated, total, `migrated ${migrated} of ${total}: ${JSON.stringify(results.map((r) => r.counts))}`);
  assert.equal(results.reduce((a, r) => a + r.counts.failed, 0), 0);
  const t = await formats();
  assert.equal(t.current, t.values);
  const once = (await pool.query("SELECT count(*)::int AS n, max(attempts)::int AS most FROM credential_migration WHERE status = 'migrated'")).rows[0];
  assert.equal(once.n, total); assert.equal(once.most, 1, 'no credential was processed twice');
  // Every value opens for its own business only, with its original secret.
  for (const b of [A, B]) {
    const { rows } = await pool.query("SELECT * FROM tracking_pixels WHERE business_id = $1 AND platform = 'tiktok'", [b]);
    for (const r of rows) assert.match(openCredential(config, CREDENTIALS.tracking_access_token, r), new RegExp(`^tok-${b}-`));
  }
});

test('19: key rotation through the migration: the new key seals everything, the previous key can then be removed', async () => {
  const NEW = randomBytes(32);
  const rotating = { ...config, encryptionKey: NEW, credentials: { ...config.credentials, previousKeys: [KEY] } };
  const done = { ...config, encryptionKey: NEW, credentials: { ...config.credentials, previousKeys: [] } };
  const before = await inventory(pool, rotating);
  assert.equal(before.totals.current, 0); assert.equal(before.totals.v2_older_key, before.totals.values - before.totals.v1 - before.totals.plain);
  assert.equal((await notifyTransport(pool, rotating, A)).apiKey, SECRETS.A.email, 'old-key values are readable during the rotation');
  const r = await run(pool, rotating, { mode: 'migrate' });
  assert.equal(r.counts.failed, 0);
  const after = await inventory(pool, done);
  assert.equal(after.totals.v2_older_key, 0);
  assert.equal(after.totals.current + after.totals.v1, after.totals.values, JSON.stringify(after.totals)); // v1 = still-quarantined values
  assert.equal((await notifyTransport(pool, done, A)).apiKey, SECRETS.A.email);
  assert.equal((await run(pool, done, { mode: 'verify' })).counts.failed, 0);
});
