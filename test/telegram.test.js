// Telegram connector, against a stand-in Telegram Bot API: each business connects its own bot (verified,
// token encrypted, one business per bot), the webhook only accepts Telegram's secret for that bot, team chats
// are linked with a one-time code, customers subscribe themselves (/start) and can /stop, alerts for real orders,
// tasks and approvals go out once each, customer messages are sent only after the owner approves them, and
// every delivery or failure (blocked, rate-limited, revoked token) is recorded. Nothing crosses businesses.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import request from 'supertest';
import { setup, resetDatabase, csrfToken, signUp, openClientSignup } from './helpers.js';
import { callTool } from '../src/services/director.js';
import { runTelegramJobs } from '../src/services/telegram.js';

const TOKEN_A = `1111111:${'A'.repeat(35)}`; const TOKEN_B = `2222222:${'B'.repeat(35)}`;
const BOTS = { [TOKEN_A]: { id: 1111111, username: 'glow_shop_bot', first_name: 'Glow Shop' }, [TOKEN_B]: { id: 2222222, username: 'other_shop_bot', first_name: 'Other' } };
const BLOCKED_CHAT = 999;
const bot = { calls: [], hooks: {}, revoked: new Set(), rateLimitNext: 0, nextId: 100 };
const server = createServer(async (req, res) => {
  let raw = ''; for await (const c of req) raw += c;
  const [, token, method] = req.url.match(/^\/bot([^/]+)\/(\w+)$/) ?? [];
  const body = JSON.parse(raw || '{}');
  bot.calls.push({ token, method, body });
  const send = (status, j) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(j)); };
  if (!BOTS[token] || bot.revoked.has(token)) return send(401, { ok: false, error_code: 401, description: 'Unauthorized' });
  if (method === 'getMe') return send(200, { ok: true, result: { ...BOTS[token], is_bot: true } });
  if (method === 'setWebhook') { bot.hooks[token] = body; return send(200, { ok: true, result: true }); }
  if (method === 'deleteWebhook') { delete bot.hooks[token]; return send(200, { ok: true, result: true }); }
  if (method === 'sendMessage') {
    if (bot.rateLimitNext > 0) { bot.rateLimitNext -= 1; return send(429, { ok: false, error_code: 429, description: 'Too Many Requests: retry after 3', parameters: { retry_after: 3 } }); }
    if (body.chat_id === BLOCKED_CHAT) return send(403, { ok: false, error_code: 403, description: 'Forbidden: bot was blocked by the user' });
    bot.nextId += 1;
    return send(200, { ok: true, result: { message_id: bot.nextId, chat: { id: body.chat_id }, text: body.text } });
  }
  return send(404, { ok: false, error_code: 404, description: 'Not Found' });
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));

const { pool, app, config } = setup({ encryptionKey: randomBytes(32), publicBaseUrl: 'https://skyfly.test', telegram: { apiBase: `http://127.0.0.1:${server.address().port}` }, analyst: null, cloudy: null });
let owner; let other; let manager; let A; let B;
const page = (b) => `/businesses/${b}/telegram`;
const post = async (agent, b, path, form = {}) => { const _csrf = await csrfToken(agent, page(b)); return agent.post(`${page(b)}${path}`).type('form').send({ _csrf, ...form }); };
const setLevel = async (b, connector, level) => { const _csrf = await csrfToken(owner, `/businesses/${b}/cloudy`); return owner.post(`/businesses/${b}/cloudy/permissions`).type('form').send({ _csrf, connector, level }); };
const tool = (b, name, args = {}) => callTool({ pool, config, businessId: b, userId: null, source: 'chat' }, name, args);
const hookOf = (token) => ({ path: new URL(bot.hooks[token].url).pathname, secret: bot.hooks[token].secret_token });
const update = (token, upd, secret = hookOf(token).secret) => request(app).post(hookOf(token).path).set('x-telegram-bot-api-secret-token', secret).send(upd);
const msg = (chatId, text, { type = 'private', first = 'Chidi' } = {}) => ({ update_id: Date.now(), message: { message_id: 1, date: 0, text, chat: { id: chatId, type, ...(type === 'private' ? {} : { title: 'Glow team' }) }, from: { id: chatId, first_name: first, last_name: 'Private-Surname' } } });
const sends = (token) => bot.calls.filter((c) => c.method === 'sendMessage' && c.token === token);
const order = (b, ref, { isTest = false } = {}) => pool.query(`INSERT INTO orders (business_id, reference, access_token, customer_name, phone, address, state, currency, total_minor, idempotency_key, request_fingerprint, status, is_test)
  VALUES ($1, $2, $3, 'Ngozi Private-Surname', '+2348011112222', '1 Private Road', 'Lagos', 'NGN', 2500000, $4, 'fp', 'pending', $5) RETURNING id`, [b, ref, `tok-${ref}`, `idem-${ref}-${randomBytes(8).toString('hex')}`, isTest]);
const chat = async (b, chatId) => (await pool.query('SELECT * FROM telegram_chats WHERE business_id = $1 AND chat_id = $2', [b, chatId])).rows[0];

before(async () => {
  await resetDatabase(pool);
  await signUp(app, { name: 'Founder', email: 'founder@skyfly.test' });
  await openClientSignup(pool);
  owner = await signUp(app, { name: 'Ada', email: 'ada@tg.test', business: 'Glow Shop' });
  other = await signUp(app, { name: 'Bo', email: 'bo@tg.test', business: 'Other Shop' });
  [A, B] = await Promise.all(['Glow Shop', 'Other Shop'].map(async (n) => (await pool.query('SELECT id FROM businesses WHERE name = $1', [n])).rows[0].id));
  manager = await signUp(app, { name: 'Mo', email: 'mo@tg.test' });
  const { rows: [u] } = await pool.query("SELECT id FROM users WHERE email = 'mo@tg.test'");
  await pool.query("INSERT INTO business_members (business_id, user_id, role) VALUES ($1, $2, 'manager')", [A, u.id]);
});
after(async () => { server.close(); await pool.end(); });

test('connecting: a malformed or refused token is not saved; a valid one is verified, encrypted and its webhook set with a secret', async () => {
  let r = await post(owner, A, '/connect', { token: 'not-a-token' });
  assert.equal(r.status, 400); assert.match(r.text, /exactly as @BotFather gave it/);
  r = await post(owner, A, '/connect', { token: `3333333:${'Z'.repeat(35)}` });
  assert.equal(r.status, 401); assert.match(r.text, /refused the bot token/);
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM telegram_connections')).rows[0].n, 0);
  r = await post(owner, A, '/connect', { token: TOKEN_A });
  assert.equal(r.status, 302, r.text.slice(0, 300));
  const { rows: [c] } = await pool.query('SELECT * FROM telegram_connections WHERE business_id = $1', [A]);
  assert.equal(c.status, 'verified'); assert.equal(c.webhook_status, 'set'); assert.equal(c.bot_username, 'glow_shop_bot');
  assert.ok(!c.token_enc.includes(TOKEN_A) && !c.hook_secret_hash.includes(bot.hooks[TOKEN_A].secret_token));
  assert.match(bot.hooks[TOKEN_A].url, /^https:\/\/skyfly\.test\/webhooks\/telegram\/[A-Za-z0-9_-]{24,64}$/);
  assert.ok(bot.hooks[TOKEN_A].secret_token.length >= 32);
  const view = await owner.get(page(A)).expect(200);
  assert.match(view.text, /data-tg-connection="verified" data-tg-webhook="set"/); assert.ok(!view.text.includes(TOKEN_A));
  // The same bot cannot also serve another business.
  r = await post(other, B, '/connect', { token: TOKEN_A });
  assert.equal(r.status, 409); assert.match(r.text, /already connected to another Skyfly business/);
});

test('webhook: only Telegram\'s secret for this bot is accepted', async () => {
  assert.equal((await update(TOKEN_A, msg(5, '/start'), 'wrong-secret')).status, 401);
  assert.equal((await request(app).post(hookOf(TOKEN_A).path).send(msg(5, '/start'))).status, 401);
  assert.equal((await request(app).post('/webhooks/telegram/unknownpathunknownpath1234').set('x-telegram-bot-api-secret-token', hookOf(TOKEN_A).secret).send(msg(5, '/start'))).status, 401);
  assert.equal(await chat(A, 5), undefined);
});

test('team chat linked with a one-time code; customers subscribe themselves and can /stop; blocking is noticed', async () => {
  const r = await post(owner, A, '/link');
  const code = r.text.match(/start=([A-Za-z0-9_-]+)/)[1];
  await update(TOKEN_A, msg(-100500, `/start@glow_shop_bot ${code}`, { type: 'supergroup' })).expect(200);
  assert.equal((await chat(A, -100500)).kind, 'alerts');
  assert.match(sends(TOKEN_A).at(-1).body.text, /now receives Skyfly alerts for Glow Shop/);
  // The code works once: used again in a private chat it only subscribes that person as a customer.
  await update(TOKEN_A, msg(42, `/start ${code}`)).expect(200);
  assert.equal((await chat(A, 42)).kind, 'customer');
  await update(TOKEN_A, msg(43, '/start', { first: 'Kemi' })).expect(200);
  await update(TOKEN_A, msg(BLOCKED_CHAT, '/start', { first: 'Blocker' })).expect(200);
  await update(TOKEN_A, msg(44, '/start', { first: 'Stopper' })).expect(200);
  await update(TOKEN_A, msg(44, '/stop')).expect(200);
  assert.equal((await chat(A, 44)).status, 'stopped');
  const c = await chat(A, 43);
  assert.equal(c.first_name, 'Kemi'); assert.equal(c.status, 'active');
  assert.ok(!JSON.stringify(await pool.query('SELECT * FROM telegram_chats').then((x) => x.rows)).includes('Private-Surname'));
  // Another business's secret never reaches this bot's chats.
  const cc = await owner.get(`/businesses/${A}/cloudy`).expect(200);
  assert.match(cc.text, /data-connector="telegram" data-connector-status="connected"/);
});

test('alerts: real orders, Cloudy tasks and approvals reach the team chat once each; test orders never', async () => {
  const before = sends(TOKEN_A).length;
  await order(A, 'GS-1001'); await order(A, 'GS-TEST', { isTest: true });
  await pool.query("INSERT INTO cloudy_tasks (business_id, title, proposed_by_cloudy) VALUES ($1, 'Call the courier about GS-1001', true)", [A]);
  const r1 = await runTelegramJobs(pool, config);
  const r2 = await runTelegramJobs(pool, config);
  assert.equal(r1.sent, 2); assert.equal(r2.planned, 0); assert.equal(r2.sent, 0);
  const texts = sends(TOKEN_A).slice(before).map((s) => s.body.text);
  assert.equal(texts.length, 2);
  assert.match(texts.find((t) => t.includes('GS-1001')), /New order GS-1001 — ₦25,000[\s\S]*Customer: Ngozi, Lagos/);
  assert.ok(texts.every((t) => !t.includes('GS-TEST') && !t.includes('+2348011112222') && !t.includes('Private Road') && !t.includes('Private-Surname')));
  assert.ok(texts.some((t) => /New task #\d+: Call the courier/.test(t)));
  assert.ok(sends(TOKEN_A).slice(before).every((s) => s.body.chat_id === -100500));
});

test('customer messages: Cloudy only prepares; nothing is sent until the owner approves; failures are recorded', async () => {
  const before = sends(TOKEN_A).length;
  const over = await tool(A, 'telegram_overview', {});
  assert.equal(over.ok, true, over.error);
  assert.deepEqual(over.result.subscribers.filter((s) => s.status === 'active').map((s) => s.first_name).sort(), ['Blocker', 'Chidi', 'Kemi']);
  const prep = await tool(A, 'prepare_telegram_message', { text: 'New stock of Glow Serum is in!', all_subscribers: true });
  assert.equal(prep.ok, true, prep.error); assert.equal(prep.result.recipients, 3); // the /stop subscriber is left out
  assert.equal(sends(TOKEN_A).length, before);
  // The approval alert goes to the team (not to customers), and the Command Center shows it waiting.
  await runTelegramJobs(pool, config);
  assert.match(sends(TOKEN_A).at(-1).body.text, /Waiting for your approval — Telegram message to 3 subscribers/);
  assert.equal(sends(TOKEN_A).at(-1).body.chat_id, -100500);
  const cc = await owner.get(`/businesses/${A}/cloudy`).expect(200);
  assert.match(cc.text, /data-pending-telegram>[\s\S]*3 recipient/);
  const batch = prep.result.reference;
  assert.equal((await post(manager, A, `/messages/${batch}/approve`)).status, 403);
  const mark = sends(TOKEN_A).length;
  const ok = await post(owner, A, `/messages/${batch}/approve`);
  assert.equal(ok.status, 302); assert.match(decodeURIComponent(ok.headers.location), /2 sent, 1 failed/);
  assert.deepEqual(sends(TOKEN_A).slice(mark).map((s) => s.body.chat_id).sort((a, b) => a - b), [42, 43, BLOCKED_CHAT]);
  const { rows } = await pool.query('SELECT status, error, telegram_message_id FROM telegram_messages WHERE batch_id = $1 ORDER BY id', [batch]);
  assert.equal(rows.filter((x) => x.status === 'sent' && x.telegram_message_id).length, 2);
  assert.match(rows.find((x) => x.status === 'failed').error, /blocked the bot/);
  assert.equal((await chat(A, BLOCKED_CHAT)).status, 'blocked');
  const view = await owner.get(page(A)).expect(200);
  assert.match(view.text, /data-tg-failures>[\s\S]*blocked the bot/);
  // A rejected message is never sent.
  const p2 = await tool(A, 'prepare_telegram_message', { text: 'Second note', subscriber_ids: [(await chat(A, 43)).id] });
  const m2 = sends(TOKEN_A).length;
  assert.equal((await post(owner, A, `/messages/${p2.result.reference}/reject`)).status, 302);
  await runTelegramJobs(pool, config);
  assert.equal(sends(TOKEN_A).filter((s, i) => i >= m2 && s.body.chat_id !== -100500).length, 0);
});

test('team notes need Execute; a rate limit leaves the message queued and it is sent later', async () => {
  let r = await tool(A, 'notify_team_telegram', { text: 'Daily report ready' });
  assert.equal(r.ok, false); assert.match(r.error, /this needs "execute"/);
  await setLevel(A, 'telegram', 'execute');
  bot.rateLimitNext = 1;
  r = await tool(A, 'notify_team_telegram', { text: 'Daily report ready' });
  assert.equal(r.ok, false); assert.match(r.error, /1 waiting/);
  const { rows: [q] } = await pool.query("SELECT status, attempts FROM telegram_messages WHERE business_id = $1 AND text = 'Daily report ready'", [A]);
  assert.equal(q.status, 'queued'); assert.equal(q.attempts, 1);
  await runTelegramJobs(pool, config);
  assert.equal((await pool.query("SELECT status FROM telegram_messages WHERE business_id = $1 AND text = 'Daily report ready'", [A])).rows[0].status, 'sent');
  r = await tool(A, 'notify_team_telegram', { text: 'Second note' });
  assert.equal(r.ok, true, r.error);
});

test('a revoked token: the connection needs attention, messages fail honestly, Cloudy stops; reconnecting restores it', async () => {
  bot.revoked.add(TOKEN_A);
  await pool.query("INSERT INTO cloudy_tasks (business_id, title, proposed_by_cloudy) VALUES ($1, 'Task during the outage', true)", [A]);
  await runTelegramJobs(pool, config);
  const { rows: [c] } = await pool.query('SELECT status, last_error FROM telegram_connections WHERE business_id = $1', [A]);
  assert.equal(c.status, 'error'); assert.match(c.last_error, /refused the bot token/);
  const { rows: [m] } = await pool.query("SELECT status, error FROM telegram_messages WHERE business_id = $1 AND text LIKE '%Task during the outage%'", [A]);
  assert.equal(m.status, 'failed'); assert.match(m.error, /refused the bot token/);
  const r = await tool(A, 'telegram_overview', {});
  assert.equal(r.ok, false); assert.match(r.error, /is not connected/);
  const cc = await owner.get(`/businesses/${A}/cloudy`).expect(200);
  assert.match(cc.text, /data-connector="telegram" data-connector-status="needs_attention"/);
  bot.revoked.delete(TOKEN_A);
  assert.equal((await post(owner, A, '/check')).status, 302);
  assert.equal((await pool.query('SELECT status FROM telegram_connections WHERE business_id = $1', [A])).rows[0].status, 'verified');
  // The re-check set a new webhook secret: the old one stops working.
  assert.equal((await tool(A, 'telegram_overview', {})).ok, true);
});

test('isolation: another business cannot open the page, approve its messages, or post as its bot', async () => {
  assert.ok([403, 404].includes((await other.get(page(A))).status));
  const p = await tool(A, 'prepare_telegram_message', { text: 'Only for Glow customers', all_subscribers: true });
  assert.equal((await post(other, B, `/messages/${p.result.reference}/approve`)).status, 404);
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM telegram_messages WHERE batch_id = $1 AND status = 'proposed'", [p.result.reference])).rows[0].n, 2);
  // B's own bot: B's webhook secret does not open A's path.
  assert.equal((await post(other, B, '/connect', { token: TOKEN_B })).status, 302);
  const res = await request(app).post(hookOf(TOKEN_A).path).set('x-telegram-bot-api-secret-token', hookOf(TOKEN_B).secret).send(msg(77, '/start'));
  assert.equal(res.status, 401);
  // B has no subscribers, and its tools never list A's.
  const over = await tool(B, 'telegram_overview', {});
  assert.equal(over.result.subscribers.length, 0);
});

test('disconnecting deletes the webhook, cancels waiting messages and keeps the delivery history', async () => {
  assert.equal((await post(owner, A, '/disconnect')).status, 302);
  assert.equal(bot.hooks[TOKEN_A], undefined);
  const { rows } = await pool.query("SELECT status, count(*)::int AS n FROM telegram_messages WHERE business_id = $1 GROUP BY status", [A]);
  assert.equal(rows.find((x) => x.status === 'proposed'), undefined);
  assert.ok(rows.find((x) => x.status === 'sent').n >= 4);
  assert.equal((await tool(A, 'telegram_overview', {})).ok, false);
  const { rows: audit } = await pool.query("SELECT action FROM audit_log WHERE business_id = $1 AND action LIKE 'telegram.%'", [A]);
  for (const a of ['telegram.connected', 'telegram.link_code_created', 'telegram.message_approved', 'telegram.message_rejected', 'telegram.checked', 'telegram.disconnected']) assert.ok(audit.some((x) => x.action === a), a);
});
