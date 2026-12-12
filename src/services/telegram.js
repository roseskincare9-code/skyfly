// Telegram connector: each business connects its OWN bot (token from @BotFather, stored encrypted).
//
//   Alerts      The business team links its own chat (or team group) with a one-time code from Skyfly. Skyfly then
//               sends it new orders, Cloudy tasks and items waiting for approval. Planned by the same background
//               worker as order emails (one message per item and chat, never twice).
//   Customers   Only people who started the bot themselves can receive messages (Telegram rule and consent). /stop
//               ends it. A message to customers is ALWAYS prepared first and sent only after the owner approves it,
//               whoever prepared it (owner, Cloudy or an MCP client). Cloudy can never send to customers on its own.
//   Delivery    Every message records Telegram's answer: sent (with Telegram's message id), failed (with the
//               reason), skipped (chat stopped or blocked). A refused token marks the connection "needs attention".
//   Incoming    Telegram posts updates to /webhooks/telegram/<path unique to this bot>, with a secret header only
//               Telegram and Skyfly know (stored as a hash). Anything else is refused.
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { CREDENTIALS, sealCredential, openCredential } from '../lib/credentials.js';
import { formatMoney } from '../lib/money.js';

export class TelegramError extends Error {
  constructor(message, status = 400, code = 'error', extra = {}) { super(message); this.status = status; this.code = code; Object.assign(this, extra); }
}

const TOKEN = /^\d{5,15}:[A-Za-z0-9_-]{30,50}$/;
const hash = (s) => createHash('sha256').update(String(s)).digest('hex');
const LINK_MINUTES = 30;
export const MAX_TEXT = 3500;
const SEND_LIMIT = 25;

// ---------- Bot API
export async function botApi(config, token, method, body = {}) {
  const base = config.telegram?.apiBase ?? 'https://api.telegram.org';
  let res;
  try {
    res = await fetch(`${base}/bot${token}/${method}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(15000) });
  } catch { throw new TelegramError('Telegram could not be reached; try again.', 502, 'unreachable'); }
  const j = await res.json().catch(() => ({}));
  if (j.ok) return j.result;
  // The token is never part of an error message.
  const description = String(j.description ?? `HTTP ${res.status}`).slice(0, 200);
  if (res.status === 401 || j.error_code === 401) throw new TelegramError('Telegram refused the bot token (revoked or wrong). Connect the bot again with its current token.', 401, 'auth');
  if (res.status === 429 || j.error_code === 429) throw new TelegramError('Telegram is limiting messages; they will be retried.', 503, 'rate_limited', { retryAfter: Number(j.parameters?.retry_after) || 30 });
  if (j.error_code === 403) throw new TelegramError(`The person blocked the bot or left the chat (${description}).`, 403, 'blocked');
  if (/chat not found|user is deactivated|chat_id is empty/i.test(description)) throw new TelegramError(`The chat no longer exists (${description}).`, 400, 'chat_gone');
  throw new TelegramError(`Telegram refused the request: ${description}`, 400, 'refused');
}

const hookUrl = (config, path) => (config.publicBaseUrl && /^https:\/\//.test(config.publicBaseUrl) ? `${config.publicBaseUrl}/webhooks/telegram/${path}` : null);

// Registers Skyfly's address with Telegram, with a new secret each time (only its hash is kept).
async function setWebhook(config, token, path) {
  const url = hookUrl(config, path);
  if (!url) return { webhook_status: 'not_set', hook_secret_hash: hash(randomBytes(16)), webhook_detail: "Skyfly's address is not https here, so Telegram cannot deliver /start messages (local server)." };
  const secret = randomBytes(32).toString('base64url');
  try {
    await botApi(config, token, 'setWebhook', { url, secret_token: secret, allowed_updates: ['message', 'my_chat_member'], drop_pending_updates: true, max_connections: 10 });
    return { webhook_status: 'set', hook_secret_hash: hash(secret), webhook_detail: null };
  } catch (err) {
    if (err.code === 'auth') throw err;
    return { webhook_status: 'error', hook_secret_hash: hash(randomBytes(16)), webhook_detail: err.message };
  }
}

// ---------- connecting
export async function connectBot(pool, config, { businessId, userId, token }) {
  if (!config.encryptionKey) throw new TelegramError('Saving credentials is not switched on (the server has no encryption key).', 503);
  const t = String(token ?? '').trim();
  if (!TOKEN.test(t)) throw new TelegramError('Paste the bot token exactly as @BotFather gave it (numbers, a colon, then letters and numbers).');
  const me = await botApi(config, t, 'getMe');
  if (!me?.is_bot || !me.username) throw new TelegramError('That token does not belong to a bot.');
  const { rows: [taken] } = await pool.query('SELECT business_id FROM telegram_connections WHERE bot_id = $1 AND business_id <> $2', [me.id, businessId]);
  if (taken) throw new TelegramError('This bot is already connected to another Skyfly business. Create a separate bot for this business with @BotFather.', 409, 'taken');
  const { rows: [prev] } = await pool.query('SELECT bot_id, hook_path FROM telegram_connections WHERE business_id = $1', [businessId]);
  const path = prev?.bot_id === me.id ? prev.hook_path : randomBytes(24).toString('base64url');
  const hook = await setWebhook(config, t, path);
  const credId = randomUUID(); // every saved token is a new credential record (the old one is revoked)
  await pool.query(
    `INSERT INTO telegram_connections (business_id, token_enc, token_hint, bot_id, bot_username, bot_name, hook_path, hook_secret_hash, webhook_status, webhook_detail, status, last_error, verified_at, connected_by, cred_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'verified', NULL, now(), $11, $12)
     ON CONFLICT (business_id) DO UPDATE SET cred_id = EXCLUDED.cred_id, token_enc = EXCLUDED.token_enc, token_hint = EXCLUDED.token_hint, bot_id = EXCLUDED.bot_id, bot_username = EXCLUDED.bot_username,
       bot_name = EXCLUDED.bot_name, hook_path = EXCLUDED.hook_path, hook_secret_hash = EXCLUDED.hook_secret_hash, webhook_status = EXCLUDED.webhook_status,
       webhook_detail = EXCLUDED.webhook_detail, status = 'verified', last_error = NULL, verified_at = now(), connected_by = EXCLUDED.connected_by, updated_at = now()`,
    [businessId, sealCredential(config, CREDENTIALS.telegram_bot_token, { business_id: businessId, cred_id: credId }, t), `…${t.slice(-4)}`, me.id, me.username, String(me.first_name ?? '').slice(0, 100), path, hook.hook_secret_hash, hook.webhook_status, hook.webhook_detail, userId ?? null, credId]);
  // A different bot: chats of the old bot cannot be reached any more.
  if (prev && prev.bot_id !== me.id) await pool.query("UPDATE telegram_chats SET status = 'removed', updated_at = now() WHERE business_id = $1", [businessId]);
  return { username: me.username, webhook: hook.webhook_status, webhookDetail: hook.webhook_detail };
}

export async function getConnection(pool, businessId) {
  const { rows: [c] } = await pool.query(
    `SELECT business_id, token_hint, bot_id, bot_username, bot_name, webhook_status, webhook_detail, notify_orders, notify_tasks, notify_approvals, status, last_error, verified_at, updated_at,
            link_code_expires_at > now() AS link_active
       FROM telegram_connections WHERE business_id = $1`, [businessId]);
  return c ?? null;
}

async function tokenFor(pool, config, businessId) {
  const { rows: [c] } = await pool.query('SELECT * FROM telegram_connections WHERE business_id = $1', [businessId]);
  if (!c) throw new TelegramError('No Telegram bot is connected (Integrations → Telegram).', 409, 'not_connected');
  try { return { c, token: openCredential(config, CREDENTIALS.telegram_bot_token, c, { businessId }) }; } catch { throw new TelegramError('The saved bot token can no longer be read; connect the bot again.', 409, 'needs_attention'); }
}
const markAuthFailure = (pool, businessId, err) => pool.query("UPDATE telegram_connections SET status = 'error', last_error = $2, updated_at = now() WHERE business_id = $1", [businessId, err.message]);

export async function recheckBot(pool, config, businessId) {
  const { c, token } = await tokenFor(pool, config, businessId);
  try {
    const me = await botApi(config, token, 'getMe');
    if (me.id !== Number(c.bot_id)) throw new TelegramError('The token now belongs to a different bot; connect it again.', 409, 'auth');
    const hook = await setWebhook(config, token, c.hook_path);
    await pool.query("UPDATE telegram_connections SET status = 'verified', last_error = NULL, bot_username = $2, hook_secret_hash = $3, webhook_status = $4, webhook_detail = $5, verified_at = now(), updated_at = now() WHERE business_id = $1",
      [businessId, me.username, hook.hook_secret_hash, hook.webhook_status, hook.webhook_detail]);
    return { ok: true, webhook: hook.webhook_status };
  } catch (err) {
    if (err.code === 'auth') await markAuthFailure(pool, businessId, err);
    else await pool.query('UPDATE telegram_connections SET last_error = $2, updated_at = now() WHERE business_id = $1', [businessId, err.message]);
    return { ok: false, error: err.message };
  }
}

export async function disconnectBot(pool, config, businessId) {
  let token = null;
  try { ({ token } = await tokenFor(pool, config, businessId)); } catch { /* nothing readable to tidy at Telegram */ }
  if (token) await botApi(config, token, 'deleteWebhook', { drop_pending_updates: true }).catch(() => null);
  await pool.query("UPDATE telegram_messages SET status = 'rejected', error = 'The bot was disconnected before this was sent.' WHERE business_id = $1 AND status IN ('proposed', 'queued')", [businessId]);
  await pool.query("UPDATE telegram_chats SET status = 'removed', updated_at = now() WHERE business_id = $1", [businessId]);
  const { rowCount } = await pool.query('DELETE FROM telegram_connections WHERE business_id = $1', [businessId]);
  return rowCount > 0;
}

// A one-time code the team sends to the bot (/start <code>) to receive alerts in that chat.
export async function newLinkCode(pool, businessId) {
  const code = `a${randomBytes(15).toString('base64url')}`;
  const { rowCount } = await pool.query(`UPDATE telegram_connections SET link_code_hash = $2, link_code_expires_at = now() + make_interval(mins => ${LINK_MINUTES}) WHERE business_id = $1`, [businessId, hash(code)]);
  if (!rowCount) throw new TelegramError('Connect a bot first.', 409, 'not_connected');
  return { code, minutes: LINK_MINUTES };
}

export async function setAlertOptions(pool, businessId, { orders, tasks, approvals }) {
  await pool.query('UPDATE telegram_connections SET notify_orders = $2, notify_tasks = $3, notify_approvals = $4, updated_at = now() WHERE business_id = $1', [businessId, Boolean(orders), Boolean(tasks), Boolean(approvals)]);
}

export async function removeChat(pool, businessId, chatRef) {
  const { rowCount } = await pool.query("UPDATE telegram_chats SET status = 'removed', updated_at = now() WHERE id = $1 AND business_id = $2", [chatRef, businessId]);
  return rowCount > 0;
}

// ---------- incoming updates (webhook)
export async function findHook(pool, path, secretHeader) {
  if (!/^[A-Za-z0-9_-]{24,64}$/.test(String(path)) || !secretHeader) return null;
  const { rows: [c] } = await pool.query('SELECT business_id, hook_secret_hash FROM telegram_connections WHERE hook_path = $1', [path]);
  if (!c) return null;
  const a = Buffer.from(hash(secretHeader)); const b = Buffer.from(c.hook_secret_hash);
  return a.length === b.length && timingSafeEqual(a, b) ? c.business_id : null;
}

async function reply(pool, config, businessId, chatId, text) {
  try { const { token } = await tokenFor(pool, config, businessId); await botApi(config, token, 'sendMessage', { chat_id: chatId, text }); } catch { /* best effort */ }
}

export async function handleUpdate(pool, config, businessId, update) {
  const { rows: [b] } = await pool.query('SELECT name FROM businesses WHERE id = $1', [businessId]);
  const member = update?.my_chat_member;
  if (member?.chat?.id) {
    const st = member.new_chat_member?.status;
    if (st === 'kicked' || st === 'left') await pool.query("UPDATE telegram_chats SET status = 'blocked', updated_at = now() WHERE business_id = $1 AND chat_id = $2 AND status = 'active'", [businessId, member.chat.id]);
    return { handled: 'membership' };
  }
  const m = update?.message;
  if (!m?.chat?.id || typeof m.text !== 'string') return { handled: 'ignored' };
  const text = m.text.trim();
  const chatId = m.chat.id;
  const start = text.match(/^\/start(?:@\w+)?(?:\s+(\S{1,64}))?$/);
  if (start) {
    const code = start[1];
    if (code) {
      const { rows: [hit] } = await pool.query(
        "UPDATE telegram_connections SET link_code_hash = NULL, link_code_expires_at = NULL WHERE business_id = $1 AND link_code_hash = $2 AND link_code_expires_at > now() RETURNING business_id",
        [businessId, hash(code)]);
      if (hit) {
        await pool.query(
          `INSERT INTO telegram_chats (business_id, chat_id, kind, first_name, status) VALUES ($1, $2, 'alerts', $3, 'active')
           ON CONFLICT (business_id, chat_id) DO UPDATE SET kind = 'alerts', status = 'active', first_name = EXCLUDED.first_name, updated_at = now()`,
          [businessId, chatId, String(m.chat.title ?? m.from?.first_name ?? '').slice(0, 80) || null]);
        await reply(pool, config, businessId, chatId, `This chat now receives Skyfly alerts for ${b.name}: new orders, Cloudy tasks and items waiting for approval. Remove it any time in Skyfly → Integrations → Telegram.`);
        return { handled: 'alerts_linked' };
      }
    }
    if (m.chat.type !== 'private') return { handled: 'ignored' };
    // A person who starts the bot themselves agrees to hear from this business here (first name only is kept).
    const { rows: [existing] } = await pool.query('SELECT kind FROM telegram_chats WHERE business_id = $1 AND chat_id = $2', [businessId, chatId]);
    if (existing?.kind === 'alerts') { await pool.query("UPDATE telegram_chats SET status = 'active', updated_at = now() WHERE business_id = $1 AND chat_id = $2", [businessId, chatId]); return { handled: 'alerts_reactivated' }; }
    await pool.query(
      `INSERT INTO telegram_chats (business_id, chat_id, kind, first_name, status) VALUES ($1, $2, 'customer', $3, 'active')
       ON CONFLICT (business_id, chat_id) DO UPDATE SET status = 'active', first_name = EXCLUDED.first_name, updated_at = now()`,
      [businessId, chatId, String(m.from?.first_name ?? '').slice(0, 80) || null]);
    await reply(pool, config, businessId, chatId, `Welcome! You will receive updates from ${b.name} here. Send /stop at any time to stop them.`);
    return { handled: 'subscribed' };
  }
  if (/^\/stop(?:@\w+)?$/.test(text)) {
    await pool.query("UPDATE telegram_chats SET status = 'stopped', updated_at = now() WHERE business_id = $1 AND chat_id = $2", [businessId, chatId]);
    await reply(pool, config, businessId, chatId, `You will not receive more messages from ${b.name}. Send /start to receive them again.`);
    return { handled: 'stopped' };
  }
  return { handled: 'ignored' };
}

// ---------- customer messages: prepared, then sent only after the owner approves
export async function prepareCustomerMessage(pool, { businessId, userId = null, source = 'owner', text, chatRefs = null, all = false }) {
  const body = String(text ?? '').trim();
  if (!body) throw new TelegramError('Write the message.');
  if (body.length > MAX_TEXT) throw new TelegramError(`Keep the message under ${MAX_TEXT} characters.`);
  const { rows: [c] } = await pool.query("SELECT status FROM telegram_connections WHERE business_id = $1", [businessId]);
  if (!c) throw new TelegramError('No Telegram bot is connected.', 409, 'not_connected');
  const ids = all ? null : [...new Set((chatRefs ?? []).map((x) => Number.parseInt(x, 10)).filter((x) => Number.isSafeInteger(x) && x > 0))].slice(0, 500);
  if (!all && !ids.length) throw new TelegramError('Choose who receives it (subscriber numbers), or all subscribers.');
  const { rows: chats } = await pool.query(
    `SELECT id FROM telegram_chats WHERE business_id = $1 AND kind = 'customer' AND status = 'active' ${all ? '' : 'AND id = ANY($2::bigint[])'} ORDER BY id LIMIT 2000`,
    all ? [businessId] : [businessId, ids]);
  if (!chats.length) throw new TelegramError(all ? 'Nobody has started the bot yet, so there is nobody to message.' : 'None of those subscribers can receive messages (unknown, stopped or blocked).', 409, 'no_recipients');
  const batch = `b${randomBytes(9).toString('base64url')}`;
  await pool.query(
    `INSERT INTO telegram_messages (business_id, chat_ref, kind, batch_id, text, status, source, created_by)
     SELECT $1, x, 'customer', $2, $3, 'proposed', $4, $5 FROM unnest($6::bigint[]) AS x`,
    [businessId, batch, body, source, userId, chats.map((r) => r.id)]);
  return { batch, recipients: chats.length };
}

export async function decideBatch(pool, config, { businessId, batch, userId, approve }) {
  const { rowCount } = await pool.query(
    `UPDATE telegram_messages SET status = $3, approved_by = $4, approved_at = now()${approve ? '' : ", error = 'Rejected by the owner.'"}
      WHERE business_id = $1 AND batch_id = $2 AND status = 'proposed'`,
    [businessId, String(batch).slice(0, 40), approve ? 'queued' : 'rejected', userId]);
  if (!rowCount) throw new TelegramError('Nothing waiting for approval with that reference.', 404, 'not_found');
  const sent = approve ? await sendQueued(pool, config, { businessId }) : null;
  return { messages: rowCount, sent };
}

// ---------- alerts to the business team (planned by the background worker)
async function queueAlert(pool, businessId, chats, key, text) {
  let n = 0;
  for (const ch of chats) {
    const { rowCount } = await pool.query(
      `INSERT INTO telegram_messages (business_id, chat_ref, kind, text, status, source, idempotency_key) VALUES ($1, $2, 'alert', $3, 'queued', 'system', $4)
       ON CONFLICT (business_id, idempotency_key) DO NOTHING`, [businessId, ch.id, text.slice(0, 4000), `${key}:${ch.id}`]);
    n += rowCount;
  }
  return n;
}

export async function planAlerts(pool, config) {
  const { rows: conns } = await pool.query(
    `SELECT t.*, b.name AS business_name, b.timezone FROM telegram_connections t JOIN businesses b ON b.id = t.business_id
      WHERE t.status = 'verified' AND EXISTS (SELECT 1 FROM telegram_chats c WHERE c.business_id = t.business_id AND c.kind = 'alerts' AND c.status = 'active')`);
  let queued = 0;
  for (const t of conns) {
    const { rows: chats } = await pool.query("SELECT id FROM telegram_chats WHERE business_id = $1 AND kind = 'alerts' AND status = 'active'", [t.business_id]);
    const since = t.notify_since;
    const link = (p) => (config.publicBaseUrl ? `\n${config.publicBaseUrl}/businesses/${t.business_id}${p}` : '');
    if (t.notify_orders) {
      const { rows } = await pool.query(
        `SELECT o.id, o.reference, o.total_minor, o.currency, o.status, o.customer_name, o.state,
                (SELECT string_agg(i.product_name || ' x' || i.quantity, ', ') FROM order_items i WHERE i.order_id = o.id) AS items
           FROM orders o WHERE o.business_id = $1 AND NOT o.is_test AND o.created_at >= $2 AND o.created_at > now() - interval '2 days' ORDER BY o.id LIMIT 50`, [t.business_id, since]);
      for (const o of rows) {
        queued += await queueAlert(pool, t.business_id, chats, `order:${o.id}`,
          `🛒 New order ${o.reference} — ${formatMoney(o.total_minor, o.currency)}\n${o.items ?? ''}\nCustomer: ${String(o.customer_name ?? '').split(/\s+/)[0] || '—'}${o.state ? `, ${o.state}` : ''} · status ${o.status}${link(`/orders/${o.id}`)}`);
      }
    }
    if (t.notify_tasks) {
      const { rows } = await pool.query("SELECT id, title, due_at FROM cloudy_tasks WHERE business_id = $1 AND status = 'open' AND created_at >= $2 AND created_at > now() - interval '2 days' ORDER BY id LIMIT 50", [t.business_id, since]);
      for (const k of rows) queued += await queueAlert(pool, t.business_id, chats, `task:${k.id}`, `📋 New task #${k.id}: ${k.title}${k.due_at ? ` (due ${new Date(k.due_at).toISOString().slice(0, 10)})` : ''}${link('/cloudy')}`);
    }
    if (t.notify_approvals) {
      const { rows: wp } = await pool.query("SELECT id, kind, target_name, before_value, after_value FROM wordpress_changes WHERE business_id = $1 AND status = 'proposed' AND created_at >= $2 AND created_at > now() - interval '2 days' ORDER BY id LIMIT 50", [t.business_id, since]);
      for (const w of wp) queued += await queueAlert(pool, t.business_id, chats, `approval:wp:${w.id}`, `✅ Waiting for your approval — store change: ${w.target_name}: ${w.before_value || 'empty'} → ${w.after_value || 'empty'}${link('/wordpress')}`);
      const { rows: tg } = await pool.query("SELECT batch_id, count(*)::int AS n, min(text) AS text FROM telegram_messages WHERE business_id = $1 AND kind = 'customer' AND status = 'proposed' AND created_at >= $2 AND created_at > now() - interval '2 days' GROUP BY batch_id LIMIT 20", [t.business_id, since]);
      for (const g of tg) queued += await queueAlert(pool, t.business_id, chats, `approval:tg:${g.batch_id}`, `✅ Waiting for your approval — Telegram message to ${g.n} subscriber${g.n === 1 ? '' : 's'}: "${g.text.slice(0, 200)}"${link('/telegram')}`);
      const { rows: ads } = await pool.query("SELECT id, title FROM ad_items WHERE business_id = $1 AND status = 'proposed' AND kind IN ('action', 'campaign_draft') AND created_at >= $2 AND created_at > now() - interval '2 days' ORDER BY id LIMIT 20", [t.business_id, since]);
      for (const a of ads) queued += await queueAlert(pool, t.business_id, chats, `approval:ad:${a.id}`, `✅ Waiting for your approval — advertising: ${a.title ?? `item #${a.id}`}${link('/media-buyer')}`);
    }
  }
  return queued;
}

// Team alerts Cloudy (Execute) or the owner sends now, to the business's own alert chats only.
export async function queueTeamNote(pool, { businessId, text, source = 'owner', userId = null }) {
  const body = String(text ?? '').trim().slice(0, MAX_TEXT);
  if (!body) throw new TelegramError('Write the message.');
  const { rows: chats } = await pool.query("SELECT id FROM telegram_chats WHERE business_id = $1 AND kind = 'alerts' AND status = 'active'", [businessId]);
  if (!chats.length) throw new TelegramError('No team chat is linked for alerts yet (Integrations → Telegram → Link a chat).', 409, 'no_alert_chat');
  const key = `note:${randomBytes(8).toString('hex')}`;
  for (const ch of chats) {
    await pool.query("INSERT INTO telegram_messages (business_id, chat_ref, kind, text, status, source, idempotency_key, created_by) VALUES ($1, $2, 'alert', $3, 'queued', $4, $5, $6)",
      [businessId, ch.id, body, source, `${key}:${ch.id}`, userId]);
  }
  return { chats: chats.length };
}

// ---------- sending (queued messages only; each records Telegram's answer)
export async function sendQueued(pool, config, { businessId = null, limit = SEND_LIMIT } = {}) {
  const { rows } = await pool.query(
    `SELECT m.id, m.business_id, m.text, m.attempts, c.chat_id, c.status AS chat_status, c.id AS chat_ref, t.status AS conn_status
       FROM telegram_messages m JOIN telegram_chats c ON c.id = m.chat_ref LEFT JOIN telegram_connections t ON t.business_id = m.business_id
      WHERE m.status = 'queued' ${businessId ? 'AND m.business_id = $2' : ''} ORDER BY m.id LIMIT $1`, businessId ? [limit, businessId] : [limit]);
  const out = { sent: 0, failed: 0, skipped: 0, waiting: 0 };
  const tokens = new Map();
  for (const m of rows) {
    const done = (status, extra = {}) => pool.query('UPDATE telegram_messages SET status = $2, attempts = attempts + 1, error = $3, telegram_message_id = $4, sent_at = CASE WHEN $2 = \'sent\' THEN now() ELSE sent_at END WHERE id = $1',
      [m.id, status, extra.error ?? null, extra.messageId ?? null]);
    if (m.chat_status !== 'active') { await done('skipped', { error: `The chat is ${m.chat_status}.` }); out.skipped += 1; continue; }
    if (m.conn_status !== 'verified') { await done('failed', { error: m.conn_status ? 'The bot connection needs attention (token refused).' : 'The bot was disconnected.' }); out.failed += 1; continue; }
    let token = tokens.get(m.business_id);
    if (!token) {
      try { ({ token } = await tokenFor(pool, config, m.business_id)); tokens.set(m.business_id, token); } catch (err) { await done('failed', { error: err.message }); out.failed += 1; continue; }
    }
    try {
      const r = await botApi(config, token, 'sendMessage', { chat_id: Number(m.chat_id), text: m.text, link_preview_options: { is_disabled: true } });
      await done('sent', { messageId: r?.message_id ?? null }); out.sent += 1;
    } catch (err) {
      if (err.code === 'rate_limited' && m.attempts < 4) {
        await pool.query('UPDATE telegram_messages SET attempts = attempts + 1, error = $2 WHERE id = $1', [m.id, err.message]); out.waiting += 1; break;
      }
      if (err.code === 'unreachable' && m.attempts < 4) { await pool.query('UPDATE telegram_messages SET attempts = attempts + 1, error = $2 WHERE id = $1', [m.id, err.message]); out.waiting += 1; continue; }
      if (err.code === 'auth') { await markAuthFailure(pool, m.business_id, err); tokens.delete(m.business_id); }
      if (err.code === 'blocked' || err.code === 'chat_gone') await pool.query("UPDATE telegram_chats SET status = 'blocked', updated_at = now() WHERE id = $1", [m.chat_ref]);
      await done('failed', { error: err.message }); out.failed += 1;
    }
  }
  return out;
}

export async function runTelegramJobs(pool, config) {
  const planned = await planAlerts(pool, config);
  const sent = await sendQueued(pool, config);
  return { planned, ...sent };
}

// ---------- reporting
export async function deliveryReport(pool, businessId, days = 30) {
  const { rows } = await pool.query(
    `SELECT kind, status, count(*)::int AS n FROM telegram_messages WHERE business_id = $1 AND created_at > now() - make_interval(days => $2) GROUP BY kind, status`, [businessId, days]);
  const { rows: failures } = await pool.query(
    `SELECT m.id, m.kind, m.error, m.created_at, c.first_name FROM telegram_messages m JOIN telegram_chats c ON c.id = m.chat_ref
      WHERE m.business_id = $1 AND m.status = 'failed' AND m.created_at > now() - make_interval(days => $2) ORDER BY m.id DESC LIMIT 10`, [businessId, days]);
  const by = {};
  for (const r of rows) (by[r.kind] ??= {})[r.status] = r.n;
  return { days, by_kind_and_status: by, recent_failures: failures.map((f) => ({ id: f.id, kind: f.kind, to: f.first_name, error: f.error, at: f.created_at })) };
}

export async function chatsFor(pool, businessId) {
  const { rows } = await pool.query("SELECT id, kind, first_name, status, created_at FROM telegram_chats WHERE business_id = $1 AND status <> 'removed' ORDER BY kind, id", [businessId]);
  return rows;
}

export async function batches(pool, businessId) {
  const { rows } = await pool.query(
    `SELECT batch_id, min(text) AS text, min(source) AS source, min(created_at) AS created_at, count(*)::int AS recipients,
            count(*) FILTER (WHERE status = 'proposed')::int AS proposed, count(*) FILTER (WHERE status = 'sent')::int AS sent,
            count(*) FILTER (WHERE status = 'failed')::int AS failed, count(*) FILTER (WHERE status = 'skipped')::int AS skipped,
            count(*) FILTER (WHERE status = 'queued')::int AS queued, count(*) FILTER (WHERE status = 'rejected')::int AS rejected
       FROM telegram_messages WHERE business_id = $1 AND kind = 'customer' GROUP BY batch_id ORDER BY min(id) DESC LIMIT 20`, [businessId]);
  return rows;
}
