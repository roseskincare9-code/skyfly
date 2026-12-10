// /businesses/:id/welcome: the guided onboarding (owner only). See src/services/welcome.js.
import { Router } from 'express';
import { asyncHandler } from '../lib/http.js';
import { audit } from '../lib/audit.js';
import { PLANS } from '../lib/plans.js';
import { canPayOnline, billingMode } from '../services/billing.js';
import { cloudyReady } from '../services/cloudy.js';
import { onboardingTurn } from '../services/mbOnboarding.js';
import { cloudyAllowance } from '../services/entitlements.js';
import { AnalystError } from '../services/analyst.js';
import {
  STEPS, BUSINESS_TYPES, INDUSTRIES, GOALS, CHALLENGES, TEAM_LEVELS, WelcomeError, saveStep, completeWelcome, welcomeData, startWelcome, welcomeState, sendWelcomeDone,
} from '../services/welcome.js';

export function welcomeRoutes({ pool, config }) {
  const router = Router({ mergeParams: true });
  router.use((req, res, next) => (req.role === 'owner' && !res.locals.viaAdmin ? next()
    : res.status(403).render('error', { message: 'The guided setup is for the business owner.' })));
  const base = (req) => `/businesses/${req.business.id}/welcome`;

  const render = async (req, res, { step, error = null, values = {}, status = 200 } = {}) => {
    await startWelcome(pool, req.business.id);
    const data = await welcomeData(pool, config, req.business);
    const current = STEPS.find((s) => s.key === step) ?? STEPS.find((s) => !data.done.has(s.key)) ?? STEPS.at(-1);
    res.status(status).render('welcome', {
      active: 'overview', STEPS, step: current, index: STEPS.indexOf(current), BUSINESS_TYPES, INDUSTRIES, GOALS, CHALLENGES, TEAM_LEVELS, PLANS,
      ...data, error, values, wbase: base(req), cloudyToday: await cloudyAllowance(pool, req.business.id), aiOn: cloudyReady(config), payOn: canPayOnline(config, req.business), billingTest: billingMode(config) === 'test',
    });
  };

  router.get('/', asyncHandler((req, res) => render(req, res, { step: String(req.query.step ?? '') })));

  // Cloudy's onboarding conversation, shown inside step 3 (answers go to the advertising profile).
  router.post('/cloudy/message', asyncHandler(async (req, res) => {
    try {
      const r = await onboardingTurn(pool, config, { businessId: req.business.id, userId: req.session.userId, message: req.body.message });
      if (r.saved.length) await audit(pool, req, { action: 'media_buyer.onboarding_updated', businessId: req.business.id, details: { fields: r.saved, via: 'welcome' } });
      return res.redirect(`${base(req)}?step=cloudy#chat`);
    } catch (err) {
      if (!(err instanceof AnalystError)) throw err;
      return render(req, res, { step: 'cloudy', error: err.message, status: err.status ?? 400 });
    }
  }));

  router.post('/finish', asyncHandler(async (req, res) => {
    const firstTime = !(await welcomeState(pool, req.business.id))?.completed_at;
    await completeWelcome(pool, { businessId: req.business.id, userId: req.session.userId });
    await audit(pool, req, { action: 'onboarding.completed', businessId: req.business.id });
    if (firstTime) {
      const base = config.publicBaseUrl || `${req.protocol}://${req.get('host')}`;
      await sendWelcomeDone(pool, config, { business: req.business, userId: req.session.userId, base })
        .catch((err) => console.error('Welcome email failed:', err.message));
    }
    res.redirect(`/businesses/${req.business.id}?welcome=done`);
  }));

  router.post('/:step', asyncHandler(async (req, res) => {
    const step = String(req.params.step);
    try {
      await saveStep(pool, { businessId: req.business.id, userId: req.session.userId, step, body: req.body });
    } catch (err) {
      if (!(err instanceof WelcomeError)) throw err;
      if (err.status === 404) return res.status(404).render('error', { message: 'Not found.' });
      return render(req, res, { step, error: err.message, values: req.body, status: 400 });
    }
    await audit(pool, req, { action: 'onboarding.step_saved', businessId: req.business.id, details: { step } });
    const next = STEPS[STEPS.findIndex((s) => s.key === step) + 1]?.key ?? 'done';
    res.redirect(`${base(req)}?step=${next}`);
  }));
  return router;
}
