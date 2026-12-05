// Integrations → WordPress / WooCommerce: connect the business's own site, check it, see what Cloudy can read,
// and decide on prepared store changes. Owners and managers manage the connection; only the owner applies changes.
import { Router } from 'express';
import { asyncHandler } from '../lib/http.js';
import { audit } from '../lib/audit.js';
import * as wp from '../services/wordpress.js';

export function wordpressRoutes({ pool, config }) {
  const router = Router({ mergeParams: true });
  const id = (v) => (/^\d{1,18}$/.test(String(v ?? '')) ? Number(v) : null);

  async function render(req, res, { error = null, notice = null, status = 200, values = {}, preview = null } = {}) {
    const [conn, changes] = await Promise.all([wp.getConnection(pool, req.business.id), wp.listChanges(pool, req.business.id)]);
    res.set('Cache-Control', 'no-store');
    res.status(status).render('wordpress', {
      active: 'integrations', conn, changes, error, notice, values, preview, isOwner: req.role === 'owner',
      AUTH_KINDS: wp.AUTH_KINDS, CHANGE_KINDS: wp.CHANGE_KINDS, PRODUCT_STATUSES: wp.PRODUCT_STATUSES, ORDER_STATUSES: wp.ORDER_STATUSES, canSave: Boolean(config.encryptionKey),
    });
  }
  const back = (res, notice) => res.redirect(`${res.locals.base}/wordpress?notice=${encodeURIComponent(notice)}`);
  const fail = (req, res, err, extra = {}) => {
    if (!(err instanceof wp.WordPressError)) throw err;
    return render(req, res, { error: err.message, status: err.status >= 500 ? 502 : err.status, ...extra });
  };

  router.get('/', asyncHandler((req, res) => render(req, res, { notice: req.query.notice ? String(req.query.notice).slice(0, 300) : null })));

  router.post('/connect', asyncHandler(async (req, res) => {
    const values = { site_url: String(req.body.site_url ?? '').slice(0, 300), auth_kind: String(req.body.auth_kind ?? ''), login: String(req.body.login ?? '').slice(0, 80) };
    try {
      const r = await wp.connectSite(pool, config, { businessId: req.business.id, userId: req.session.userId, siteUrl: values.site_url, authKind: values.auth_kind, login: req.body.login, secret: req.body.secret });
      await audit(pool, req, { action: 'wordpress.connected', businessId: req.business.id, details: { site: r.site, kind: values.auth_kind, woocommerce: r.hasWoo, can_write: r.canWrite } });
      return back(res, `Connected and verified: ${r.siteName ?? r.site}${r.hasWoo ? ' (WooCommerce)' : ' (WordPress only)'}.`);
    } catch (err) {
      await audit(pool, req, { action: 'wordpress.connect_failed', businessId: req.business.id, details: { site: values.site_url, reason: String(err.message).slice(0, 200) } });
      return fail(req, res, err, { values });
    }
  }));

  router.post('/check', asyncHandler(async (req, res) => {
    try {
      const r = await wp.recheckSite(pool, config, req.business.id);
      await audit(pool, req, { action: 'wordpress.checked', businessId: req.business.id, details: { ok: r.ok } });
      return r.ok ? back(res, 'Connection checked: the site accepted the saved credentials.') : render(req, res, { error: `Check failed: ${r.error}`, status: 502 });
    } catch (err) { return fail(req, res, err); }
  }));

  router.post('/disconnect', asyncHandler(async (req, res) => {
    await wp.disconnectSite(pool, req.business.id);
    await audit(pool, req, { action: 'wordpress.disconnected', businessId: req.business.id });
    return back(res, 'Disconnected. Also revoke the key or Application Password in WordPress.');
  }));

  // A read-only look at what Cloudy will see (products, stock, orders, customers).
  router.post('/preview', asyncHandler(async (req, res) => {
    try {
      const conn = await wp.getConnection(pool, req.business.id);
      const preview = conn?.has_woocommerce
        ? { kind: 'store', inventory: await wp.inventory(pool, config, req.business.id), orders: await wp.orders(pool, config, req.business.id, { days: 30, limit: 10 }) }
        : { kind: 'content', content: await wp.siteContent(pool, config, req.business.id, { limit: 10 }) };
      return render(req, res, { preview });
    } catch (err) { return fail(req, res, err); }
  }));

  router.post('/changes', asyncHandler(async (req, res) => {
    try {
      const r = await wp.prepareChange(pool, config, { businessId: req.business.id, userId: req.session.userId, source: 'owner', kind: String(req.body.kind ?? ''), targetId: req.body.target_id, value: req.body.value, reasoning: String(req.body.reasoning ?? '') });
      await audit(pool, req, { action: 'wordpress.change_prepared', businessId: req.business.id, details: { change: r.id } });
      return back(res, `Prepared: ${r.target}: ${r.before || 'empty'} → ${r.after || 'empty'}. Apply it below when ready.`);
    } catch (err) { return fail(req, res, err); }
  }));

  router.post('/changes/:changeId/:action(apply|reject)', asyncHandler(async (req, res) => {
    if (req.role !== 'owner') return render(req, res, { error: 'Only the business owner can apply or reject store changes.', status: 403 });
    const changeId = id(req.params.changeId);
    if (!changeId) return res.status(404).render('error', { message: 'Store change not found.' });
    if (req.params.action === 'reject') {
      if (!(await wp.rejectChange(pool, { businessId: req.business.id, changeId, userId: req.session.userId }))) return res.status(404).render('error', { message: 'Store change not found.' });
      await audit(pool, req, { action: 'wordpress.change_rejected', businessId: req.business.id, details: { change: changeId } });
      return back(res, 'Rejected; nothing changed in the store.');
    }
    try {
      const r = await wp.applyChange(pool, config, { businessId: req.business.id, changeId, userId: req.session.userId });
      await audit(pool, req, { action: `wordpress.change_${r.status}`, businessId: req.business.id, details: { change: changeId, result: r.result } });
      return r.status === 'applied' ? back(res, `Applied: ${r.result}`) : render(req, res, { error: `Not applied (${r.status}): ${r.result}`, status: 409 });
    } catch (err) { return fail(req, res, err); }
  }));

  return router;
}
