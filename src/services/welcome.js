// Guided onboarding for a new business (owner only), phone-first, in seven steps:
//   1 business    what it sells (products / services / both), category, location, website
//   2 goals       goals and challenges
//   3 cloudy      the AI Media Buyer's onboarding conversation (the existing one, ChatGPT/Claude), which fills
//                 the rest of the advertising profile; without an AI key Skyfly says so and offers the form
//   4 team        meet the AI agents, and choose how far Cloudy may go in this workspace (read / prepare)
//   5 connect     integrations checklist, each with its REAL state from Skyfly's own records
//   6 plan        trial status and plans; pay on Paystack where online payment is open for this business
//   7 done        completion, then the dashboard
// Answers are stored once: category, location, website and goals go into the advertising profile
// (ad_profiles), so nothing is asked twice. Nothing here sends, spends or connects anything by itself.
import { connectorStatuses, setLevel, AGENTS } from './director.js';
import { onboardingState } from './mbOnboarding.js';
import { listConnections } from './metaAds.js';
import { sendEmail } from './emailProviders.js';
import { isE2eEmail } from './setup.js';
import { skyflyEmail } from '../lib/emailLayout.js';

export const STEPS = [
  { key: 'business', title: 'Your business' },
  { key: 'goals', title: 'Goals and challenges' },
  { key: 'cloudy', title: 'Talk to Cloudy' },
  { key: 'team', title: 'Meet your AI team' },
  { key: 'connect', title: 'Connect your tools' },
  { key: 'plan', title: 'Choose your plan' },
  { key: 'done', title: 'All set' },
];
export const BUSINESS_TYPES = { products: 'Physical or digital products', services: 'Services', both: 'Both products and services' };
export const INDUSTRIES = ['Beauty and skincare', 'Fashion and accessories', 'Food and drinks', 'Health and wellness', 'Electronics and gadgets',
  'Home and living', 'Education and courses', 'Professional services', 'Events and entertainment', 'Real estate', 'Agriculture', 'Other'];
export const GOALS = {
  online_sales: 'More sales online', leads: 'More leads and enquiries', whatsapp: 'More orders on WhatsApp', recover: 'Recover abandoned checkouts',
  repeat: 'More repeat customers', ad_costs: 'Lower advertising costs', time: 'Save time on admin and follow-up',
};
export const CHALLENGES = {
  ads_cost: 'Ads cost too much', few_orders: 'Few orders from ads', checkout: 'Customers do not finish checkout', follow_up: 'Hard to follow up with customers',
  tracking: 'Tracking / pixels not working', delivery: 'Delivery and fulfilment', no_time: 'No time to manage marketing', unsure: 'Not sure what works',
};
// The two levels a new owner chooses between (execute is only granted later, per action, in Cloudy Command Center).
export const TEAM_LEVELS = { read: 'Read and report only', prepare: 'Prepare drafts for my approval (recommended)' };

const clean = (v, n = 200) => String(v ?? '').trim().slice(0, n);
const pick = (v, allowed) => [...new Set((Array.isArray(v) ? v : v == null ? [] : [v]).map(String))].filter((x) => x in allowed);

export async function welcomeState(pool, businessId) {
  const { rows: [w] } = await pool.query('SELECT * FROM business_onboarding WHERE business_id = $1', [businessId]);
  return w ?? null;
}
export async function startWelcome(pool, businessId) {
  await pool.query('INSERT INTO business_onboarding (business_id) VALUES ($1) ON CONFLICT (business_id) DO NOTHING', [businessId]);
}
async function markStep(pool, businessId, step) {
  await pool.query(
    `INSERT INTO business_onboarding (business_id, steps_done) VALUES ($1, ARRAY[$2]::text[])
     ON CONFLICT (business_id) DO UPDATE SET steps_done = (SELECT array_agg(DISTINCT s) FROM unnest(business_onboarding.steps_done || ARRAY[$2]::text[]) s), updated_at = now()`,
    [businessId, step]);
}
// Writes only the given advertising-profile fields (others untouched), creating the profile if needed.
async function saveProfile(pool, businessId, fields) {
  const keys = Object.keys(fields).filter((k) => fields[k] != null && fields[k] !== '');
  if (!keys.length) return;
  await pool.query(
    `INSERT INTO ad_profiles (business_id, ${keys.join(', ')}, updated_at) VALUES ($1, ${keys.map((_, i) => `$${i + 2}`).join(', ')}, now())
     ON CONFLICT (business_id) DO UPDATE SET ${keys.map((k) => `${k} = EXCLUDED.${k}`).join(', ')}, updated_at = now()`,
    [businessId, ...keys.map((k) => fields[k])]);
}

export class WelcomeError extends Error { constructor(message, status = 400) { super(message); this.status = status; } }

export async function saveStep(pool, { businessId, userId, step, body }) {
  if (step === 'business') {
    const type = clean(body.business_type, 20);
    if (!(type in BUSINESS_TYPES)) throw new WelcomeError('Choose what your business sells.');
    let industry = clean(body.industry, 80);
    if (!INDUSTRIES.includes(industry)) throw new WelcomeError('Choose your business category.');
    if (industry === 'Other') { industry = clean(body.industry_other, 120); if (!industry) throw new WelcomeError('Type your business category.'); }
    const location = clean(body.location, 200);
    if (!location) throw new WelcomeError('Enter where your business is based (city and country).');
    const website = clean(body.website, 300);
    if (website && !/^(https?:\/\/)?[a-z0-9.-]+\.[a-z]{2,}(\/\S*)?$/i.test(website)) throw new WelcomeError('Enter a website address like example.com, or leave it empty.');
    await pool.query(
      `INSERT INTO business_onboarding (business_id, business_type) VALUES ($1, $2)
       ON CONFLICT (business_id) DO UPDATE SET business_type = EXCLUDED.business_type, updated_at = now()`, [businessId, type]);
    await saveProfile(pool, businessId, { industry, business_location: location, website: website || null });
  } else if (step === 'goals') {
    const goals = pick(body.goals, GOALS); const challenges = pick(body.challenges, CHALLENGES);
    if (!goals.length) throw new WelcomeError('Choose at least one goal.');
    await pool.query(
      `INSERT INTO business_onboarding (business_id, goals, challenges) VALUES ($1, $2, $3)
       ON CONFLICT (business_id) DO UPDATE SET goals = EXCLUDED.goals, challenges = EXCLUDED.challenges, updated_at = now()`, [businessId, goals, challenges]);
    // The Media Buyer's "advertising goal" is filled from these only if the owner has not written one yet.
    await pool.query(
      `INSERT INTO ad_profiles (business_id, goals, updated_at) VALUES ($1, $2, now())
       ON CONFLICT (business_id) DO UPDATE SET goals = coalesce(nullif(ad_profiles.goals, ''), EXCLUDED.goals), updated_at = now()`,
      [businessId, goals.map((g) => GOALS[g]).join('; ')]);
  } else if (step === 'team') {
    const level = clean(body.level, 20);
    if (!(level in TEAM_LEVELS)) throw new WelcomeError('Choose how far Cloudy may go.');
    await setLevel(pool, { businessId, userId, connector: 'skyfly', level });
  } else if (!['cloudy', 'connect', 'plan'].includes(step)) {
    throw new WelcomeError('Unknown step.', 404);
  }
  await markStep(pool, businessId, step);
}

export async function completeWelcome(pool, { businessId, userId }) {
  await pool.query(
    `INSERT INTO business_onboarding (business_id, completed_at, completed_by) VALUES ($1, now(), $2)
     ON CONFLICT (business_id) DO UPDATE SET completed_at = coalesce(business_onboarding.completed_at, now()), completed_by = coalesce(business_onboarding.completed_by, $2), updated_at = now()`,
    [businessId, userId]);
}

// "Your workspace is ready": sent once, to the owner who finished the guided setup, when Skyfly's sender is set
// up. Lists only what is still to do, from Skyfly's own records. Failure to send never blocks finishing.
export async function sendWelcomeDone(pool, config, { business, userId, base }) {
  const sender = config.notifyEmail;
  if (!sender?.apiKey || !sender?.fromEmail) return { sent: false, reason: 'no sender' };
  const { rows: [u] } = await pool.query('SELECT name, email FROM users WHERE id = $1', [userId]);
  if (!u || isE2eEmail(u.email)) return { sent: false, reason: 'no account' };
  const data = await welcomeData(pool, config, business);
  const todo = data.checklist.filter((c) => !c.done && !/optional/.test(c.label)).map((c) => `• ${c.label}`);
  await sendEmail({ provider: sender.provider, apiKey: sender.apiKey, baseOverride: config.emailApiBase || null }, {
    to: u.email, fromEmail: sender.fromEmail, fromName: sender.fromName || 'Skyfly', replyTo: null, headers: {},
    idempotencyKey: `welcome-done:${business.id}`,
    subject: `${business.name} is set up on Skyfly`,
    ...skyflyEmail({
      greeting: `Hi ${u.name},`,
      paragraphs: [`Your Skyfly workspace for ${business.name} is ready. Cloudy and your AI team can now prepare work for your approval; nothing is sent, spent or published without you.`,
        ...(todo.length ? ['Still to do when you are ready:', ...todo] : ['Your products, page, pixel and ad account are all connected.'])],
      button: { label: 'Open my dashboard', url: `${base}/businesses/${business.id}` },
      footer: 'You received this email because you finished setting up a business on Skyfly.',
    }),
  });
  return { sent: true };
}

// Everything the pages show, read from Skyfly's own records.
export async function welcomeData(pool, config, business) {
  const id = business.id;
  const [w, mb, connections, { rows: [counts] }, { rows: [perm] }, accounts] = await Promise.all([
    welcomeState(pool, id), onboardingState(pool, id), connectorStatuses(pool, id, config),
    pool.query(`SELECT (SELECT count(*)::int FROM products WHERE business_id = $1 AND active) AS products,
                       (SELECT count(*)::int FROM tracking_pixels WHERE business_id = $1 AND enabled) AS pixels,
                       (SELECT count(*)::int FROM landing_pages WHERE business_id = $1 AND status = 'active') AS pages`, [id]),
    pool.query("SELECT level FROM cloudy_permissions WHERE business_id = $1 AND connector = 'skyfly'", [id]),
    listConnections(pool, id),
  ]);
  const { rows: messages } = await pool.query("SELECT role, content FROM ad_messages WHERE business_id = $1 AND topic = 'onboarding' ORDER BY id DESC LIMIT 12", [id]);
  const done = new Set(w?.steps_done ?? []);
  const byKey = Object.fromEntries(connections.map((c) => [c.key, c]));
  const meta = accounts.find((a) => a.selected) ?? accounts[0] ?? null;
  const checklist = [
    { key: 'products', label: 'Add your products and prices', done: counts.products > 0, detail: `${counts.products} active product(s)`, href: `/businesses/${id}/products` },
    { key: 'page', label: 'Publish a landing page or connect your store', done: counts.pages > 0 || byKey.wordpress?.status === 'connected', detail: counts.pages ? `${counts.pages} live page(s)` : byKey.wordpress?.status === 'connected' ? 'WordPress / WooCommerce connected' : 'Not yet', href: `/businesses/${id}/landing-pages` },
    { key: 'pixels', label: 'Add your Meta / TikTok tracking pixel', done: counts.pixels > 0, detail: counts.pixels ? `${counts.pixels} pixel(s) on` : 'Not yet', href: `/businesses/${id}/pixels` },
    { key: 'meta', label: 'Connect your Meta ad account', done: Boolean(meta && meta.status === 'verified'), detail: byKey.meta_ads?.detail ?? 'Not connected', href: `/businesses/${id}/media-buyer?tab=settings#meta-connection` },
    { key: 'email', label: 'Set up email sending (optional)', done: byKey.email?.status === 'connected', detail: byKey.email?.detail ?? '', href: `/businesses/${id}/email?tab=setup` },
    { key: 'telegram', label: 'Team alerts on Telegram (optional)', done: byKey.telegram?.status === 'connected', detail: byKey.telegram?.detail ?? '', href: `/businesses/${id}/telegram` },
  ];
  return {
    welcome: w, done, mb, checklist, messages: messages.reverse(), level: perm?.level ?? 'prepare',
    agents: Object.values(AGENTS),
    stepsComplete: STEPS.filter((s) => s.key !== 'done' && done.has(s.key)).length,
  };
}
