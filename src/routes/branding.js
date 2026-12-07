// /businesses/:id/branding: the business's own identity (display name, profile line, colours, logo), used in the
// sidebar, the mobile app and Skyfly's emails. Owners and managers ("settings") edit; the logo itself is served
// to members only (mounted under the workspace access check, see workspace.js).
import { Router } from 'express';
import multer from 'multer';
import { asyncHandler } from '../lib/http.js';
import { audit } from '../lib/audit.js';
import { requireCsrf } from '../lib/csrf.js';
import { brandingFor, saveBranding, setLogo, removeLogo, logoOf, BrandingError, PALETTE, MAX_LOGO } from '../services/branding.js';

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX_LOGO, files: 1, fields: 5 } });

export async function serveLogo(pool, req, res) {
  const l = await logoOf(pool, req.business.id);
  if (!l) return res.status(404).end();
  res.set({ 'Content-Type': l.logo_mime, 'Cache-Control': 'private, max-age=86400', 'X-Content-Type-Options': 'nosniff', 'Content-Disposition': 'inline' });
  res.send(l.logo);
}

export function brandingRoutes({ pool }) {
  const router = Router({ mergeParams: true });
  const page = async (req, res, { error = null, notice = null, values = null, status = 200 } = {}) => {
    const branding = await brandingFor(pool, req.business.id);
    res.status(status).render('branding', { active: 'branding', branding, values: values ?? branding, error, notice, PALETTE });
  };
  router.get('/', asyncHandler((req, res) => page(req, res, { notice: { saved: 'Saved. Your branding is shown across Skyfly.', logo: 'Logo updated.', removed: 'Logo removed.' }[req.query.done] ?? null })));
  router.post('/', asyncHandler(async (req, res) => {
    try { await saveBranding(pool, { businessId: req.business.id, userId: req.session.userId, body: req.body }); }
    catch (err) { if (!(err instanceof BrandingError)) throw err; return page(req, res, { error: err.message, values: { ...(await brandingFor(pool, req.business.id)), ...req.body }, status: 400 }); }
    await audit(pool, req, { action: 'branding.updated', businessId: req.business.id });
    res.redirect(`/businesses/${req.business.id}/branding?done=saved`);
  }));
  router.post('/logo', (req, res, next) => upload.single('logo')(req, res, (err) => {
    if (err) { req.uploadError = err.code === 'LIMIT_FILE_SIZE' ? 'The logo is larger than 300 KB. Use a smaller PNG, JPEG or WebP image.' : 'The upload could not be read.'; req.body ||= {}; }
    requireCsrf(req, res, next);
  }), asyncHandler(async (req, res) => {
    if (req.uploadError) return page(req, res, { error: req.uploadError, status: 400 });
    try { await setLogo(pool, { businessId: req.business.id, userId: req.session.userId, data: req.file?.buffer }); }
    catch (err) { if (!(err instanceof BrandingError)) throw err; return page(req, res, { error: err.message, status: 400 }); }
    await audit(pool, req, { action: 'branding.logo_updated', businessId: req.business.id });
    res.redirect(`/businesses/${req.business.id}/branding?done=logo`);
  }));
  router.post('/logo/remove', asyncHandler(async (req, res) => {
    await removeLogo(pool, { businessId: req.business.id, userId: req.session.userId });
    await audit(pool, req, { action: 'branding.logo_removed', businessId: req.business.id });
    res.redirect(`/businesses/${req.business.id}/branding?done=removed`);
  }));
  return router;
}
