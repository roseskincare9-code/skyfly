// Conversion Tracking: per market (UK Advertising, Nigeria Advertising…) and per landing page, the Meta Pixel and
// Conversions API health, Skyfly's own order figures and Meta's own event counts. Read-only.
import { Router } from 'express';
import { asyncHandler } from '../lib/http.js';
import { pagesByMarket, pageReport } from '../services/conversionReport.js';

export function conversionTrackingRoutes({ pool, config }) {
  const router = Router({ mergeParams: true });
  router.get('/', asyncHandler(async (req, res) => {
    res.render('conversion-tracking', { active: 'conversions', markets: await pagesByMarket(pool, req.business), report: null });
  }));
  router.get('/:pageId', asyncHandler(async (req, res, next) => {
    if (!/^\d+$/.test(req.params.pageId)) return next();
    const report = await pageReport(pool, config, req.business, req.params.pageId, { days: req.query.days, withMeta: req.query.meta !== '0' });
    if (!report) return next();
    res.render('conversion-tracking', { active: 'conversions', markets: null, report });
  }));
  return router;
}
