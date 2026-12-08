// /businesses/:id/media-buyer/finance: the business's OWN Ad Finance Center (phase F1).
// Saved amounts per ad account, the split calculator, templates, read access for managers and the history.
// Skyfly records only: nothing here calls Meta, pays Meta or changes a budget or spending limit.
// Who: the business's owner changes everything; managers the owner allowed may look; nobody else (staff,
// managers without access, a Super Admin visiting the workspace) may even open it.
import { Router } from 'express';
import { asyncHandler } from '../lib/http.js';
import { audit } from '../lib/audit.js';
import { formatMoney } from '../lib/money.js';
import {
  FinanceError, PERIODS, parseAmount, parsePercent, distribute, financeAccounts, totalsOf, readAllocationForm, saveAllocations,
  stampOf, listTemplates, saveTemplate, templateOf, templatePreview, financeRole, managersOf, setViewers, financeHistory,
} from '../services/adFinance.js';

const NOTICES = {
  saved: 'Saved. These are Skyfly records of what you plan per account; no money has moved and nothing changed on Meta.',
  unchanged: 'Nothing changed: the amounts were already saved like this.',
  template: 'Template saved.', template_replaced: 'Template updated with the current amounts.',
  template_applied: 'Template applied to the saved amounts. No money has moved.', template_deleted: 'Template deleted.',
  viewers: 'Read access updated.', removed: 'The saved amount for that disconnected account was removed.',
};
const list = (v) => (v == null ? [] : Array.isArray(v) ? v : [v]).map(String);

export function adFinanceRoutes({ pool }) {
  const router = Router({ mergeParams: true });

  router.use(asyncHandler(async (req, res, next) => {
    const fr = await financeRole(pool, { businessId: req.business.id, userId: req.session.userId, role: req.role, viaAdmin: res.locals.viaAdmin });
    if (!fr) {
      if (req.method !== 'GET') await audit(pool, req, { action: 'ad_finance.denied', businessId: req.business.id, details: { path: req.path, role: req.role, viaAdmin: Boolean(res.locals.viaAdmin) } });
      return res.status(403).render('error', { message: res.locals.viaAdmin
        ? 'The Ad Finance Center is private to the business owner, even for Super Admin support visits.'
        : 'The Ad Finance Center is open to the business owner only. A manager can be given read-only access by the owner.' });
    }
    req.financeRole = fr;
    res.locals.financeRole = fr;
    res.locals.finBase = `/businesses/${req.business.id}/media-buyer/finance`;
    if (req.method !== 'GET' && fr !== 'owner') {
      await audit(pool, req, { action: 'ad_finance.denied', businessId: req.business.id, details: { path: req.path, role: req.role, readOnly: true } });
      return res.status(403).render('error', { message: 'You have read-only access to the Ad Finance Center. Only the business owner can change amounts, templates or access.' });
    }
    next();
  }));

  const page = async (req, res, { error = null, notice = null, status = 200, form = null, split = null, preview = null } = {}) => {
    const b = req.business;
    const [accounts, templates, history, managers] = await Promise.all([
      financeAccounts(pool, b.id, b.currency), listTemplates(pool, b.id), financeHistory(pool, b.id),
      req.financeRole === 'owner' ? managersOf(pool, b.id) : [],
    ]);
    res.status(status).render('ad-finance', {
      active: 'mediabuyer', accounts, totals: totalsOf(accounts), stamp: stampOf(accounts), templates, history, managers,
      PERIODS, formatMoney, error, notice, form, split, preview, canEdit: req.financeRole === 'owner',
    });
  };
  const fail = (req, res, err, extra = {}) => {
    if (!(err instanceof FinanceError)) throw err;
    return page(req, res, { error: err.message, status: err.status, ...extra });
  };

  router.get('/', asyncHandler((req, res) => page(req, res, { notice: NOTICES[req.query.done] ?? null })));

  // Saves the amounts typed per account (or prepared by the calculator or a template). All or nothing.
  router.post('/allocations', asyncHandler(async (req, res) => {
    const b = req.business;
    try {
      const accounts = await financeAccounts(pool, b.id, b.currency);
      const rows = readAllocationForm(req.body, accounts);
      const changes = await saveAllocations(pool, { businessId: b.id, userId: req.session.userId, rows, stamp: String(req.body.stamp ?? ''), fallbackCurrency: b.currency });
      if (!changes.length) return res.redirect(`${res.locals.finBase}?done=unchanged`);
      const source = ['split', 'manual'].includes(req.body.source) ? req.body.source : 'manual';
      await audit(pool, req, { action: 'ad_finance.allocations_saved', businessId: b.id, entityType: 'ad_finance', details: { source, changes, note: 'Skyfly record only; no money moved, nothing changed on Meta' } });
      res.redirect(`${res.locals.finBase}?done=saved`);
    } catch (err) { return fail(req, res, err, { form: req.body }); }
  }));

  // Removes the saved amount of an account that is no longer connected (connected ones are cleared on the form).
  router.post('/allocations/:adAccountId/remove', asyncHandler(async (req, res) => {
    const b = req.business;
    const { rows: [gone] } = await pool.query(
      `DELETE FROM ad_finance_allocations a WHERE a.business_id = $1 AND a.ad_account_id = $2
         AND NOT EXISTS (SELECT 1 FROM ad_connections c WHERE c.business_id = a.business_id AND c.ad_account_id = a.ad_account_id)
       RETURNING ad_account_id, verified_name, amount_minor, currency, period`, [b.id, String(req.params.adAccountId)]);
    if (!gone) return page(req, res, { error: 'There is no saved amount for a disconnected account with that ID in this business.', status: 404 });
    await audit(pool, req, { action: 'ad_finance.allocation_removed', businessId: b.id, entityType: 'ad_finance', details: { ad_account_id: gone.ad_account_id, name: gone.verified_name, before: { amount: Number(gone.amount_minor), currency: gone.currency, period: gone.period } } });
    res.redirect(`${res.locals.finBase}?done=removed`);
  }));

  // The split calculator: shows the distribution of a total over the chosen accounts. Saves nothing.
  router.post('/split', asyncHandler(async (req, res) => {
    const b = req.business;
    try {
      const accounts = await financeAccounts(pool, b.id, b.currency);
      const chosen = list(req.body.account);
      const picked = accounts.filter((a) => a.connection_id && chosen.includes(a.ad_account_id));
      if (picked.length !== new Set(chosen).size) throw new FinanceError('One of the chosen accounts is not connected to this business.', 404);
      if (!picked.length) throw new FinanceError('Choose at least one ad account.');
      const currencies = [...new Set(picked.map((a) => a.meta_currency ?? b.currency))];
      if (currencies.length > 1) throw new FinanceError(`The chosen accounts use different currencies (${currencies.join(', ')}). Split each currency separately; Skyfly never converts silently.`);
      const total = parseAmount(req.body.total, 'Total');
      if (total == null) throw new FinanceError('Enter the total to split.');
      const period = String(req.body.period ?? 'daily');
      if (!PERIODS[period]) throw new FinanceError('Choose how often the total applies.');
      const method = req.body.method === 'percent' ? 'percent' : 'equal';
      const weights = method === 'percent'
        ? picked.map((a) => parsePercent(req.body[`pct_${a.ad_account_id}`], a.ad_account_name ?? `act_${a.ad_account_id}`))
        : picked.map(() => 1);
      if (method === 'percent' && weights.reduce((x, y) => x + y, 0) !== 10000) throw new FinanceError(`The percentages add up to ${weights.reduce((x, y) => x + y, 0) / 100}%. They must add up to exactly 100%.`);
      const amounts = distribute(total, picked.map((a, i) => ({
        key: a.ad_account_id, weight: weights[i],
        min: a.min_minor == null ? null : Number(a.min_minor), max: a.max_minor == null ? null : Number(a.max_minor),
      })));
      const split = {
        total, period, method, currency: currencies[0],
        rows: picked.map((a, i) => ({ ...a, share: amounts.get(a.ad_account_id), pct: method === 'percent' ? weights[i] / 100 : null })),
        limited: picked.some((a) => a.min_minor != null || a.max_minor != null),
      };
      return page(req, res, { split, form: req.body });
    } catch (err) { return fail(req, res, err, { form: req.body }); }
  }));

  router.post('/templates', asyncHandler(async (req, res) => {
    const b = req.business;
    try {
      const t = await saveTemplate(pool, { businessId: b.id, userId: req.session.userId, name: req.body.name, fallbackCurrency: b.currency });
      await audit(pool, req, { action: t.replaced ? 'ad_finance.template_updated' : 'ad_finance.template_saved', businessId: b.id, entityType: 'ad_finance_template', entityId: t.id, details: { name: t.name, items: t.items } });
      res.redirect(`${res.locals.finBase}?done=${t.replaced ? 'template_replaced' : 'template'}`);
    } catch (err) { return fail(req, res, err); }
  }));

  // Step 1: what the template would change (nothing saved). Step 2 (confirm=yes): saves it.
  router.post('/templates/:templateId/apply', asyncHandler(async (req, res) => {
    const b = req.business;
    const t = await templateOf(pool, b.id, req.params.templateId);
    if (!t) return page(req, res, { error: 'Template not found in this business.', status: 404 });
    const accounts = await financeAccounts(pool, b.id, b.currency);
    const items = templatePreview(t, accounts);
    if (req.body.confirm !== 'yes') return page(req, res, { preview: { template: t, items } });
    try {
      const rows = items.filter((i) => i.action === 'set').map((i) => ({ id: i.ad_account_id, amount: i.amount, min: i.min, max: i.max, period: i.period }));
      if (!rows.length) throw new FinanceError('None of this template\'s accounts can be used now (see the reasons in the preview). Nothing was saved.');
      const changes = await saveAllocations(pool, { businessId: b.id, userId: req.session.userId, rows, stamp: String(req.body.stamp ?? ''), fallbackCurrency: b.currency });
      await audit(pool, req, { action: 'ad_finance.template_applied', businessId: b.id, entityType: 'ad_finance_template', entityId: t.id, details: { name: t.name, changes, skipped: items.filter((i) => i.action === 'skip').map((i) => ({ ad_account_id: i.ad_account_id, reason: i.reason })), note: 'Skyfly record only; no money moved, nothing changed on Meta' } });
      res.redirect(`${res.locals.finBase}?done=template_applied`);
    } catch (err) { return fail(req, res, err, { preview: { template: t, items } }); }
  }));

  router.post('/templates/:templateId/delete', asyncHandler(async (req, res) => {
    const b = req.business;
    const t = await templateOf(pool, b.id, req.params.templateId);
    if (!t) return page(req, res, { error: 'Template not found in this business.', status: 404 });
    await pool.query('DELETE FROM ad_finance_templates WHERE business_id = $1 AND id = $2', [b.id, t.id]);
    await audit(pool, req, { action: 'ad_finance.template_deleted', businessId: b.id, entityType: 'ad_finance_template', entityId: t.id, details: { name: t.name, items: t.items } });
    res.redirect(`${res.locals.finBase}?done=template_deleted`);
  }));

  // The owner chooses which managers may look (read-only). Staff can never be added.
  router.post('/viewers', asyncHandler(async (req, res) => {
    const b = req.business;
    try {
      const { added, removed } = await setViewers(pool, { businessId: b.id, ownerId: req.session.userId, userIds: list(req.body.viewer) });
      if (added.length || removed.length) await audit(pool, req, { action: 'ad_finance.viewers_changed', businessId: b.id, entityType: 'ad_finance', details: { added, removed } });
      res.redirect(`${res.locals.finBase}?done=viewers`);
    } catch (err) { return fail(req, res, err); }
  }));

  return router;
}
