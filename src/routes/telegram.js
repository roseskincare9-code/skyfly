// Integrations → Telegram: connect the business's own bot, link team chats for alerts, see subscribers, approve
// or reject prepared customer messages, and see what was delivered or failed. Only the owner approves messages
// to customers. The webhook (public, no session) only accepts Telegram's secret header for this bot.
import express, { Router } from 'express';
import { asyncHandler } from '../lib/http.js';
import { audit } from '../lib/audit.js';
import * as tg from '../services/telegram.js';

export function telegramWebhookRoutes({ pool, config }) {
  const router = Router();
  router.post('/webhooks/telegram/:hookPath', express.json({ limit: '64kb' }), asyncHandler(async (req, res) => {
    const businessId = await tg.findHook(pool, req.params.hookPath, req.get('x-telegram-bot-api-secret-token'));
    if (!businessId) return res.status(401).json({ ok: false });
    try { await tg.handleUpdate(pool, config, businessId, req.body); } catch (err) { console.error('Telegram update:', err.message); }
    // Telegram only needs to know it was received; a failure is logged, never retried forever.
    return res.json({ ok: true });
  }));
  return router;
}

export function telegramRoutes({ pool, config }) {
  const router = Router({ mergeParams: true });
  const num = (v) => (/^\d{1,18}$/.test(String(v ?? '')) ? Number(v) : null);

  async function render(req, res, { error = null, notice = null, status = 200, link = null } = {}) {
    const b = req.business.id;
    const [conn, chats, batches, report] = await Promise.all([tg.getConnection(pool, b), tg.chatsFor(pool, b), tg.batches(pool, b), tg.deliveryReport(pool, b, 30)]);
    const { rows: alerts } = await pool.query(
      `SELECT m.text, m.status, m.error, m.created_at, m.sent_at, c.first_name FROM telegram_messages m JOIN telegram_chats c ON c.id = m.chat_ref
        WHERE m.business_id = $1 AND m.kind = 'alert' ORDER BY m.id DESC LIMIT 15`, [b]);
    res.set('Cache-Control', 'no-store');
    res.status(status).render('telegram', { active: 'integrations', conn, chats, batches, report, alerts, error, notice, link, isOwner: req.role === 'owner', canSave: Boolean(config.encryptionKey), MAX_TEXT: tg.MAX_TEXT });
  }
  const back = (res, notice) => res.redirect(`${res.locals.base}/telegram?notice=${encodeURIComponent(notice)}`);
  const fail = (req, res, err) => {
    if (!(err instanceof tg.TelegramError)) throw err;
    return render(req, res, { error: err.message, status: err.status >= 500 ? 502 : err.status });
  };

  router.get('/', asyncHandler((req, res) => render(req, res, { notice: req.query.notice ? String(req.query.notice).slice(0, 300) : null })));

  router.post('/connect', asyncHandler(async (req, res) => {
    try {
      const r = await tg.connectBot(pool, config, { businessId: req.business.id, userId: req.session.userId, token: req.body.token });
      await audit(pool, req, { action: 'telegram.connected', businessId: req.business.id, details: { bot: r.username, webhook: r.webhook } });
      return back(res, `Connected and verified: @${r.username}.${r.webhook === 'set' ? '' : ` ${r.webhookDetail ?? ''}`}`);
    } catch (err) {
      await audit(pool, req, { action: 'telegram.connect_failed', businessId: req.business.id, details: { reason: String(err.message).slice(0, 200) } });
      return fail(req, res, err);
    }
  }));
  router.post('/check', asyncHandler(async (req, res) => {
    try {
      const r = await tg.recheckBot(pool, config, req.business.id);
      await audit(pool, req, { action: 'telegram.checked', businessId: req.business.id, details: { ok: r.ok } });
      return r.ok ? back(res, 'Connection checked: Telegram accepted the bot token.') : render(req, res, { error: `Check failed: ${r.error}`, status: 502 });
    } catch (err) { return fail(req, res, err); }
  }));
  router.post('/disconnect', asyncHandler(async (req, res) => {
    await tg.disconnectBot(pool, config, req.business.id);
    await audit(pool, req, { action: 'telegram.disconnected', businessId: req.business.id });
    return back(res, 'Disconnected. Messages waiting for approval were cancelled. You can also revoke the token with @BotFather.');
  }));
  router.post('/link', asyncHandler(async (req, res) => {
    try {
      const { code, minutes } = await tg.newLinkCode(pool, req.business.id);
      const conn = await tg.getConnection(pool, req.business.id);
      await audit(pool, req, { action: 'telegram.link_code_created', businessId: req.business.id });
      return render(req, res, { link: { url: `https://t.me/${conn.bot_username}?start=${code}`, command: `/start ${code}`, minutes } });
    } catch (err) { return fail(req, res, err); }
  }));
  router.post('/alerts', asyncHandler(async (req, res) => {
    await tg.setAlertOptions(pool, req.business.id, { orders: req.body.orders === 'on', tasks: req.body.tasks === 'on', approvals: req.body.approvals === 'on' });
    await audit(pool, req, { action: 'telegram.alerts_changed', businessId: req.business.id, details: { orders: req.body.orders === 'on', tasks: req.body.tasks === 'on', approvals: req.body.approvals === 'on' } });
    return back(res, 'Alert settings saved.');
  }));
  router.post('/chats/:chatId/remove', asyncHandler(async (req, res) => {
    const chat = num(req.params.chatId);
    if (!chat || !(await tg.removeChat(pool, req.business.id, chat))) return res.status(404).render('error', { message: 'Chat not found.' });
    await audit(pool, req, { action: 'telegram.chat_removed', businessId: req.business.id, details: { chat } });
    return back(res, 'Removed. That chat gets nothing more from Skyfly.');
  }));
  router.post('/test', asyncHandler(async (req, res) => {
    try {
      await tg.queueTeamNote(pool, { businessId: req.business.id, text: `Test from Skyfly: Telegram alerts for ${req.business.name} work.`, source: 'owner', userId: req.session.userId });
      const r = await tg.sendQueued(pool, config, { businessId: req.business.id });
      return r.sent ? back(res, `Test sent to ${r.sent} team chat(s).`) : render(req, res, { error: `The test was not delivered (${r.failed} failed). See the delivery report below.`, status: 502 });
    } catch (err) { return fail(req, res, err); }
  }));
  // Owners and managers prepare; only the owner approves.
  router.post('/messages', asyncHandler(async (req, res) => {
    try {
      const all = req.body.to === 'all';
      const ids = [].concat(req.body.chat ?? []);
      const r = await tg.prepareCustomerMessage(pool, { businessId: req.business.id, userId: req.session.userId, source: 'owner', text: req.body.text, chatRefs: ids, all });
      await audit(pool, req, { action: 'telegram.message_prepared', businessId: req.business.id, details: { batch: r.batch, recipients: r.recipients } });
      return back(res, `Prepared for ${r.recipients} subscriber(s). Nothing is sent until the owner approves it below.`);
    } catch (err) { return fail(req, res, err); }
  }));
  router.post('/messages/:batch/:action(approve|reject)', asyncHandler(async (req, res) => {
    if (req.role !== 'owner') return render(req, res, { error: 'Only the business owner can approve or reject messages to customers.', status: 403 });
    if (!/^b[A-Za-z0-9_-]{6,30}$/.test(req.params.batch)) return res.status(404).render('error', { message: 'Message not found.' });
    try {
      const approve = req.params.action === 'approve';
      const r = await tg.decideBatch(pool, config, { businessId: req.business.id, batch: req.params.batch, userId: req.session.userId, approve });
      await audit(pool, req, { action: approve ? 'telegram.message_approved' : 'telegram.message_rejected', businessId: req.business.id, details: { batch: req.params.batch, messages: r.messages, ...(r.sent ?? {}) } });
      return back(res, approve ? `Approved: ${r.sent.sent} sent, ${r.sent.failed} failed, ${r.sent.skipped} skipped${r.sent.waiting ? `, ${r.sent.waiting} waiting to retry` : ''}.` : 'Rejected; nothing was sent.');
    } catch (err) { return fail(req, res, err); }
  }));

  return router;
}
