// Cloudy as the business director: ONE tool registry over the business's connected systems, shared by Cloudy's
// own conversation (tool calling on Claude or ChatGPT) and by outside MCP clients (src/routes/mcp.js).
//
//   connector → where the data or action lives (Skyfly itself, Meta Ads, email provider, Google Sheets, payments).
//               Its status comes from a real, stored verification; nothing is ever assumed to be connected.
//   tool      → one capability (MCP shape: name, description, inputSchema), with a level and a specialist agent.
//   level     → read (look and analyse) < prepare (drafts and proposals that wait for approval) < execute.
//               The owner sets Cloudy's level per connector. Money, budgets, activation, deletion, bulk sending and
//               account settings are NEVER executed by a tool: they are prepared and the owner approves them in Skyfly.
//   activity  → every tool use is logged (cloudy_activity) with its outcome; refusals are logged too.
// Every tool reads and writes ONLY the business in ctx.businessId (loaded by ID, never from tool arguments).
import { withCloudyMessage } from './entitlements.js';
import { cloudyProvider, CloudyError } from './cloudy.js';
import { performance, listConnections } from './metaAds.js';
import { metaLoginReady } from './metaLogin.js';
import { buyerQuality, buyerQualityForAI, daysAgo } from './buyerQuality.js';
import { approvedResearch } from './research.js';
import { approvedAudiencePlan } from './audiences.js';
import { approvedStrategy } from './strategist.js';
import { periodSummary, topProducts, statusBreakdown } from './analytics.js';
import { segmentCounts, retentionReport } from './lifecycle.js';
import { prepareJourneys } from './journeys.js';
import { prepareAction } from './actions.js';
import { cancelIneligible } from './emailAutomation.js';
import { STATUS_VALUES } from '../lib/statuses.js';
import * as wp from './wordpress.js';
import * as tg from './telegram.js';

export const LEVELS = ['off', 'read', 'prepare', 'execute'];
const RANK = { off: 0, read: 1, prepare: 2, execute: 3 };
export const LEVEL_LABELS = { off: 'Off', read: 'Read', prepare: 'Prepare (drafts for approval)', execute: 'Execute (authorised actions)' };

// The specialists Cloudy coordinates. They are the existing Skyfly engines (Claudia, Buyer Research, the
// analysis engines, the Media Buyer) plus the tool groups below; Cloudy stays the one coordinator.
export const AGENTS = {
  cloudy: { name: 'Cloudy', role: 'Director: understands the request, picks the tools and agents, keeps tasks and reports' },
  media_buyer: { name: 'AI Media Buyer', role: 'Advertising performance, waste, budget proposals (approval needed)' },
  researcher: { name: 'AI Researcher (Claudia and Buyer Research)', role: 'Approved buyer research, audience plan and campaign strategy' },
  sales: { name: 'AI Sales Agent', role: 'Abandoned checkouts, customer segments, follow-up journeys' },
  operations: { name: 'AI Operations Agent', role: 'Orders, order records, tasks and reminders' },
  finance: { name: 'AI Financial Agent', role: 'Revenue, ad spend versus delivered revenue, profitability' },
};

const one = async (pool, sql, params) => (await pool.query(sql, params)).rows[0] ?? null;

// ---------- connectors (status always from a stored verification)
export const CONNECTORS = {
  skyfly: {
    name: 'Skyfly workspace', category: 'Business operations', auth: 'Built in', defaultLevel: 'prepare',
    status: async () => ({ status: 'connected', detail: 'Orders, customers, products, pages, checkouts and email drafts of this business.' }),
  },
  meta_ads: {
    name: 'Meta Ads Manager', category: 'Marketing and advertising', auth: 'Facebook Login (OAuth) or a System User token, per business', defaultLevel: 'prepare',
    status: async (pool, businessId, config) => {
      const accounts = await listConnections(pool, businessId);
      const sel = accounts.find((a) => a.selected) ?? accounts[0];
      if (!sel) return { status: 'not_connected', detail: config && metaLoginReady(config) ? 'No Meta ad account connected. The owner connects it in AI Media Buyer → Advertising Settings → "Connect with Facebook" (also linked from Integrations).' : 'No Meta ad account connected. Facebook sign-in is not available yet (Skyfly\'s Meta app is not set up on the server), so the owner connects it in AI Media Buyer → Advertising Settings with a Meta System User token (also linked from Integrations).' };
      const expired = sel.token_expires_at && new Date(sel.token_expires_at) <= new Date();
      if (sel.status !== 'verified' || expired) return { status: 'needs_attention', detail: `Ad account act_${sel.ad_account_id} must be reconnected${sel.last_error ? `: ${sel.last_error}` : ''}.`, verified_at: sel.verified_at };
      return { status: 'connected', detail: `${sel.ad_account_name ?? 'Ad account'} (act_${sel.ad_account_id})${accounts.length > 1 ? ` + ${accounts.length - 1} more` : ''}`, verified_at: sel.verified_at };
    },
  },
  email: {
    name: 'Email sending (your provider)', category: 'Communication', auth: 'Your provider API key (stored encrypted)', defaultLevel: 'prepare',
    status: async (pool, businessId) => {
      const s = await one(pool, 'SELECT provider, from_email, api_key_enc IS NOT NULL AS has_key, verified_at, last_error FROM email_settings WHERE business_id = $1', [businessId]);
      if (!s?.has_key || !s.from_email) return { status: 'not_connected', detail: 'No email provider set up (Email Automations → Setup).' };
      if (s.last_error) return { status: 'needs_attention', detail: s.last_error, verified_at: s.verified_at };
      if (!s.verified_at) return { status: 'needs_attention', detail: 'Set up but not verified: send a test email first.' };
      return { status: 'connected', detail: `${s.provider} · ${s.from_email}`, verified_at: s.verified_at };
    },
  },
  google_sheets: {
    name: 'Google Sheets (orders sheet)', category: 'Business operations', auth: 'Sheet connection (stored encrypted)', defaultLevel: 'read',
    status: async (pool, businessId) => {
      const { rows } = await pool.query('SELECT name, check_status, check_detail, last_error FROM sheet_connections WHERE business_id = $1', [businessId]);
      if (!rows.length) return { status: 'not_connected', detail: 'No Google Sheet connected.' };
      const bad = rows.find((r) => r.check_status !== 'ok');
      return bad ? { status: 'needs_attention', detail: `${bad.name}: ${bad.check_detail ?? bad.last_error ?? bad.check_status}` } : { status: 'connected', detail: rows.map((r) => r.name).join(', ') };
    },
  },
  payments: {
    name: 'Payment gateways (Stripe, PayPal)', category: 'Business operations', auth: 'Stripe Connect / PayPal partner onboarding (OAuth)', defaultLevel: 'read',
    status: async (pool, businessId) => {
      const { rows } = await pool.query("SELECT provider, mode FROM payment_connections WHERE business_id = $1 AND status = 'connected' AND enabled", [businessId]);
      return rows.length ? { status: 'connected', detail: rows.map((r) => `${r.provider} (${r.mode})`).join(', ') } : { status: 'not_connected', detail: 'No online payment gateway connected (cash on delivery only).' };
    },
  },
  wordpress: {
    name: 'WordPress / WooCommerce', category: 'Business operations', auth: 'WooCommerce REST key or WordPress Application Password, per business (stored encrypted)', defaultLevel: 'read',
    status: async (pool, businessId) => {
      const c = await wp.getConnection(pool, businessId);
      if (!c) return { status: 'not_connected', detail: 'No WordPress site connected (Integrations → WordPress / WooCommerce).' };
      if (c.status !== 'verified') return { status: 'needs_attention', detail: c.last_error ?? 'Reconnect the site.', verified_at: c.verified_at };
      return { status: 'connected', detail: `${c.site_name ?? c.site_url}${c.has_woocommerce ? ' · WooCommerce' : ' · WordPress only'} · store changes: ${{ yes: 'allowed', no: 'read-only credentials', unknown: 'not tested yet' }[c.can_write]}`, verified_at: c.verified_at };
    },
  },
  telegram: {
    name: 'Telegram (your bot)', category: 'Communication', auth: 'Bot token from @BotFather, per business (stored encrypted)', defaultLevel: 'prepare',
    status: async (pool, businessId) => {
      const c = await tg.getConnection(pool, businessId);
      if (!c) return { status: 'not_connected', detail: 'No Telegram bot connected (Integrations → Telegram).' };
      if (c.status !== 'verified') return { status: 'needs_attention', detail: c.last_error ?? 'Connect the bot again.', verified_at: c.verified_at };
      if (c.webhook_status !== 'set') return { status: 'needs_attention', detail: c.webhook_detail ?? 'Telegram cannot deliver messages to Skyfly yet: use "Check connection".', verified_at: c.verified_at };
      const { rows: [n] } = await pool.query("SELECT count(*) FILTER (WHERE kind = 'alerts')::int AS alerts, count(*) FILTER (WHERE kind = 'customer')::int AS customers FROM telegram_chats WHERE business_id = $1 AND status = 'active'", [businessId]);
      return { status: 'connected', detail: `@${c.bot_username} · ${n.alerts} team chat(s) for alerts · ${n.customers} subscriber(s)`, verified_at: c.verified_at };
    },
  },
};

// Not available yet: what each needs before it can be built and verified (nothing here is ever shown as connected).
export const PLANNED = [
  { key: 'facebook_pages', name: 'Facebook Pages', category: 'Marketing and advertising', requires: 'Meta app keys on the server and Meta App Review for page publishing permissions.' },
  { key: 'instagram', name: 'Instagram', category: 'Marketing and advertising', requires: 'Meta app keys and Meta App Review (instagram_content_publish).' },
  { key: 'whatsapp_business', name: 'WhatsApp Business', category: 'Communication', requires: 'WhatsApp Cloud API: Meta business verification, a dedicated phone number and approved message templates.' },
  { key: 'tiktok', name: 'TikTok Ads', category: 'Marketing and advertising', requires: 'A TikTok for Business developer app approved for the Marketing API.' },
  { key: 'google_ads', name: 'Google Ads', category: 'Marketing and advertising', requires: 'A Google Ads developer token (Basic access approval) and a Google Cloud OAuth client.' },
  { key: 'youtube', name: 'YouTube', category: 'Marketing and advertising', requires: 'A Google Cloud OAuth client with YouTube Data API access and Google verification.' },
  { key: 'google_drive', name: 'Google Drive', category: 'Business operations', requires: 'A Google Cloud OAuth client and Google app verification.' },
  { key: 'gmail', name: 'Gmail', category: 'Communication', requires: 'A Google Cloud OAuth client; Gmail read/send scopes are restricted and need Google\'s security assessment (a paid third-party audit).' },
  { key: 'shopify', name: 'Shopify', category: 'Business operations', requires: 'A Shopify Partner app (custom or public) and each store\'s installation.' },
  { key: 'crm', name: 'CRM (HubSpot and others)', category: 'Business operations', requires: 'A developer app per CRM (OAuth).' },
];

export async function connectorStatuses(pool, businessId, config = null) {
  const { rows } = await pool.query('SELECT connector, level FROM cloudy_permissions WHERE business_id = $1', [businessId]);
  const set = Object.fromEntries(rows.map((r) => [r.connector, r.level]));
  const out = [];
  for (const [key, c] of Object.entries(CONNECTORS)) {
    let st;
    try { st = await c.status(pool, businessId, config); } catch (err) { st = { status: 'needs_attention', detail: `Status check failed: ${err.message}` }; }
    out.push({ key, name: c.name, category: c.category, auth: c.auth, level: set[key] ?? c.defaultLevel, ...st });
  }
  return out;
}
async function levelFor(pool, businessId, connector) {
  const r = await one(pool, 'SELECT level FROM cloudy_permissions WHERE business_id = $1 AND connector = $2', [businessId, connector]);
  return r?.level ?? CONNECTORS[connector]?.defaultLevel ?? 'off';
}
export async function setLevel(pool, { businessId, userId, connector, level }) {
  if (!CONNECTORS[connector]) throw new CloudyError('Unknown connection.', 404);
  if (!LEVELS.includes(level)) throw new CloudyError('Unknown permission level.');
  await pool.query(
    `INSERT INTO cloudy_permissions (business_id, connector, level, updated_by) VALUES ($1, $2, $3, $4)
     ON CONFLICT (business_id, connector) DO UPDATE SET level = EXCLUDED.level, updated_by = EXCLUDED.updated_by, updated_at = now()`,
    [businessId, connector, level, userId]);
}

// ---------- tools
const int = (v, min, max, dflt) => { const n = Number.parseInt(v, 10); return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : dflt; };
const str = (v, max) => String(v ?? '').trim().slice(0, max);
const money = (minor) => Number(minor ?? 0) / 100;
const firstName = (n) => String(n ?? '').trim().split(/\s+/)[0] || null;
const selectedAccount = async (pool, businessId) => { const a = await listConnections(pool, businessId); return a.find((x) => x.selected) ?? a[0] ?? null; };

const TOOLS = [
  {
    name: 'business_overview', agent: 'cloudy', connector: 'skyfly', level: 'read',
    description: 'The business: name, currency, advertising profile (goals, offer, budget, markets), active products with prices and landing pages.',
    inputSchema: { type: 'object', properties: {} },
    run: async ({ pool, config, businessId }) => {
      const b = await one(pool, 'SELECT name, currency, timezone FROM businesses WHERE id = $1', [businessId]);
      const p = await one(pool, 'SELECT * FROM ad_profiles WHERE business_id = $1', [businessId]);
      const { rows: products } = await pool.query('SELECT name, price_minor, currency FROM products WHERE business_id = $1 AND active IS NOT FALSE ORDER BY id LIMIT 30', [businessId]);
      const { rows: pages } = await pool.query("SELECT name, slug, status FROM landing_pages WHERE business_id = $1 AND status <> 'archived' ORDER BY id DESC LIMIT 10", [businessId]);
      return {
        business: b, profile: p ? Object.fromEntries(Object.entries(p).filter(([k, v]) => v != null && !['business_id', 'updated_at'].includes(k))) : 'not filled in yet',
        products: products.map((x) => ({ name: x.name, price: money(x.price_minor), currency: x.currency ?? b.currency })),
        landing_pages: pages.map((x) => ({ name: x.name, status: x.status, url: `${config.publicBaseUrl ?? ''}/p/${x.slug}/` })),
      };
    },
  },
  {
    name: 'sales_summary', agent: 'finance', connector: 'skyfly', level: 'read',
    description: 'Orders and revenue for the last N days compared with the previous N days, new customers, status breakdown and top products. Test orders are excluded; revenue excludes cancelled and returned orders.',
    inputSchema: { type: 'object', properties: { days: { type: 'integer', minimum: 1, maximum: 365, description: 'Period length in days (default 7)' } } },
    run: async ({ pool, businessId }, a) => {
      const days = int(a.days, 1, 365, 7);
      const [s, top, statuses] = await Promise.all([periodSummary(pool, businessId, days), topProducts(pool, businessId, days, 5), statusBreakdown(pool, businessId, days)]);
      const b = await one(pool, 'SELECT currency FROM businesses WHERE id = $1', [businessId]);
      return { days, currency: b.currency, orders: s.orders, orders_previous_period: s.orders_prev, order_value: money(s.value), order_value_previous_period: money(s.value_prev), paid_value: money(s.paid),
        new_customers: s.new_customers, cancelled_or_returned: s.cancelled, pending_orders_now: s.pending_all, average_order: money(s.averageOrder),
        status_breakdown: statuses, top_products: top.map((t) => ({ ...t, value: t.value != null ? money(t.value) : undefined })) };
    },
  },
  {
    name: 'list_orders', agent: 'operations', connector: 'skyfly', level: 'read',
    description: 'Recent orders (reference, date, status, payment status, total, items, customer first name and state). Optional filter by fulfilment status.',
    inputSchema: { type: 'object', properties: { status: { type: 'string', enum: STATUS_VALUES }, days: { type: 'integer', minimum: 1, maximum: 90 }, limit: { type: 'integer', minimum: 1, maximum: 50 } } },
    run: async ({ pool, businessId }, a) => {
      const params = [businessId, int(a.days, 1, 90, 14), int(a.limit, 1, 50, 20)];
      const status = STATUS_VALUES.includes(a.status) ? a.status : null;
      if (status) params.push(status);
      const { rows } = await pool.query(
        `SELECT o.reference, o.created_at, o.status, o.payment_status, o.total_minor, o.currency, o.customer_name, o.state,
                (SELECT string_agg(i.product_name || ' x' || i.quantity, ', ') FROM order_items i WHERE i.order_id = o.id) AS items
           FROM orders o WHERE o.business_id = $1 AND NOT o.is_test AND o.created_at > now() - make_interval(days => $2)${status ? ' AND o.status = $4' : ''}
          ORDER BY o.created_at DESC LIMIT $3`, params);
      return { orders: rows.map((o) => ({ reference: o.reference, date: o.created_at, status: o.status, payment: o.payment_status, total: money(o.total_minor), currency: o.currency, items: o.items, customer: firstName(o.customer_name), state: o.state })) };
    },
  },
  {
    name: 'customer_insights', agent: 'sales', connector: 'skyfly', level: 'read',
    description: 'Customer segments (VIP, repeat, new, awaiting delivery, one-time, at risk, lapsed) and retention: repeat rate, new vs returning revenue by month, recovered checkouts, email-assisted orders.',
    inputSchema: { type: 'object', properties: {} },
    run: async ({ pool, businessId }) => {
      const [segments, r] = await Promise.all([segmentCounts(pool, businessId), retentionReport(pool, businessId)]);
      const num = (x) => JSON.parse(JSON.stringify(x, (k, v) => (/_revenue$|^revenue$|recovered_value/.test(k) ? money(v) : v)));
      return { segments, repeat_rate_percent: r.repeatRate, customers: r.customers, repeat_customers: r.repeat_customers, monthly: num(r.monthly), checkouts_90_days: num(r.checkouts), email_assisted_90_days: num(r.assisted), left_checkout_never_ordered: r.abandonedOnly };
    },
  },
  {
    name: 'abandoned_checkouts', agent: 'sales', connector: 'skyfly', level: 'read',
    description: 'Checkouts customers started but did not finish: counts by status and the most recent abandoned ones (first name, products, value, whether they agreed to marketing). Contact details are not shown.',
    inputSchema: { type: 'object', properties: { days: { type: 'integer', minimum: 1, maximum: 90 } } },
    run: async ({ pool, businessId }, a) => {
      const days = int(a.days, 1, 90, 14);
      const [{ rows: counts }, { rows: recent }] = await Promise.all([
        pool.query('SELECT status, count(*)::int AS n FROM checkout_sessions WHERE business_id = $1 AND NOT is_test AND started_at > now() - make_interval(days => $2) GROUP BY status', [businessId, days]),
        pool.query("SELECT customer_name, items, total_minor, currency, marketing_consent, abandoned_at FROM checkout_sessions WHERE business_id = $1 AND NOT is_test AND status = 'abandoned' AND abandoned_at > now() - make_interval(days => $2) ORDER BY abandoned_at DESC LIMIT 15", [businessId, days]),
      ]);
      return { days, by_status: Object.fromEntries(counts.map((c) => [c.status, c.n])),
        recent_abandoned: recent.map((c) => ({ customer: firstName(c.customer_name), products: (c.items || []).map((i) => `${i.name} x${i.quantity}`).join(', '), value: money(c.total_minor), currency: c.currency, agreed_to_marketing: c.marketing_consent, abandoned_at: c.abandoned_at })) };
    },
  },
  {
    name: 'research_and_strategy', agent: 'researcher', connector: 'skyfly', level: 'read',
    description: 'The owner-approved buyer research, audience plan and campaign strategy (by Claudia), if any. Evidence labels are kept: hypotheses are to be tested.',
    inputSchema: { type: 'object', properties: {} },
    run: async ({ pool, businessId }) => {
      const [research, audiences, strategy] = await Promise.all([approvedResearch(pool, businessId), approvedAudiencePlan(pool, businessId), approvedStrategy(pool, businessId)]);
      return { approved_research: research ?? 'none approved yet', approved_audience_plan: audiences ?? 'none approved yet', approved_strategy: strategy ?? 'none approved yet' };
    },
  },
  {
    name: 'ad_performance', agent: 'media_buyer', connector: 'meta_ads', level: 'read',
    description: 'Live Meta advertising results for the selected ad account: totals and each campaign (status, daily budget, spend, results, CPA, ROAS when purchase value exists), ad sets and ads.',
    inputSchema: { type: 'object', properties: { period: { type: 'string', enum: ['today', 'yesterday', 'last_7d', 'last_30d'] } } },
    run: async ({ pool, config, businessId }, a) => {
      const sel = await selectedAccount(pool, businessId);
      const perf = await performance(pool, config, businessId, ['today', 'yesterday', 'last_7d', 'last_30d'].includes(a.period) ? a.period : 'last_7d', sel?.ad_account_id);
      if (!perf.connected || perf.error) throw new CloudyError(perf.error ?? 'No Meta ad account connected.', 409);
      return { ...perf, adsets: perf.adsets.slice(0, 25), ads: perf.ads.slice(0, 25) };
    },
  },
  {
    name: 'ad_profitability', agent: 'finance', connector: 'meta_ads', level: 'read',
    description: 'Compares Meta ad spend with REAL Skyfly orders tied to each campaign/ad set/ad (delivered customers, cost per delivered customer, delivered revenue, delivery rate, repeat buyers) and finds campaigns spending without delivered customers.',
    inputSchema: { type: 'object', properties: { days: { type: 'integer', enum: [7, 30] } } },
    run: async ({ pool, config, businessId }, a) => {
      const days = Number(a.days) === 7 ? 7 : 30;
      const sel = await selectedAccount(pool, businessId);
      const perf = await performance(pool, config, businessId, days === 7 ? 'last_7d' : 'last_30d', sel?.ad_account_id);
      if (!perf.connected || perf.error) throw new CloudyError(perf.error ?? 'No Meta ad account connected.', 409);
      const bq = buyerQualityForAI(await buyerQuality(pool, businessId, { since: daysAgo(days), until: daysAgo(0) }), 20);
      return { days, ad_account: perf.account, currency: perf.currency, meta_totals: perf.totals,
        campaigns: perf.campaigns.map((c) => ({ id: c.id, name: c.name, status: c.status, daily_budget: c.daily_budget, spend: c.stats?.spend ?? 0, meta_results: c.stats ?? null })),
        skyfly_buyer_quality: bq, note: 'Profit needs product costs, which Skyfly does not store: report revenue minus ad spend as "contribution before product and delivery costs".' };
    },
  },
  {
    name: 'pending_work', agent: 'cloudy', connector: 'skyfly', level: 'read',
    description: 'Everything waiting on the owner or on Cloudy: proposed changes in Approvals, draft email automations, open tasks and pending orders.',
    inputSchema: { type: 'object', properties: {} },
    run: async ({ pool, businessId }) => pendingWork(pool, businessId),
  },
  {
    name: 'connections_status', agent: 'cloudy', connector: 'skyfly', level: 'read',
    description: 'Which accounts are connected (verified), which need attention and which are not available yet, with Cloudy\'s permission level for each.',
    inputSchema: { type: 'object', properties: {} },
    run: async ({ pool, config, businessId }) => ({ connected: await connectorStatuses(pool, businessId, config), not_available_yet: PLANNED.map((p) => ({ name: p.name, requires: p.requires })) }),
  },
  {
    name: 'create_task', agent: 'operations', connector: 'skyfly', level: 'prepare',
    description: 'Adds a task or reminder to the business\'s task list (shown in Cloudy Command Center). Use it for follow-ups the owner should do or approve.',
    inputSchema: { type: 'object', required: ['title'], properties: { title: { type: 'string', maxLength: 200 }, details: { type: 'string', maxLength: 2000 }, due_in_days: { type: 'integer', minimum: 0, maximum: 365 }, agent: { type: 'string', enum: Object.keys(AGENTS) } } },
    run: async ({ pool, businessId, userId }, a) => {
      const title = str(a.title, 200);
      if (!title) throw new CloudyError('A task needs a title.');
      const due = a.due_in_days == null ? null : int(a.due_in_days, 0, 365, 0);
      const { rows: [t] } = await pool.query(
        `INSERT INTO cloudy_tasks (business_id, title, details, agent, due_at, proposed_by_cloudy, created_by)
         VALUES ($1, $2, $3, $4, CASE WHEN $5::int IS NULL THEN NULL ELSE now() + make_interval(days => $5::int) END, true, $6) RETURNING id, due_at`,
        [businessId, title, str(a.details, 2000) || null, AGENTS[a.agent] ? a.agent : 'cloudy', due, userId ?? null]);
      return { task_id: t.id, due_at: t.due_at, summary: `Task #${t.id} added: ${title}` };
    },
  },
  {
    name: 'prepare_followup_journeys', agent: 'sales', connector: 'skyfly', level: 'prepare',
    description: 'Prepares the customer lifecycle email journeys (welcome and education, abandoned checkout, post-purchase, replenishment, win-back) as DRAFTS. Nothing is sent until the owner activates each one.',
    inputSchema: { type: 'object', properties: {} },
    run: async ({ pool, businessId }) => {
      const created = await prepareJourneys(pool, businessId);
      return { created_drafts: created.length, summary: created.length ? `${created.length} journey draft(s) created; the owner reviews and activates them in Email Automations.` : 'All lifecycle journeys already exist.' };
    },
  },
  {
    name: 'prepare_ad_change', agent: 'media_buyer', connector: 'meta_ads', level: 'prepare',
    description: 'Prepares ONE change for the owner to approve in Approvals: pause a campaign or ad set, or set its daily budget (at most ±50% per change). Nothing changes in Meta until the owner approves it.',
    inputSchema: { type: 'object', required: ['operation', 'level', 'object_id', 'reasoning'], properties: {
      operation: { type: 'string', enum: ['pause', 'set_daily_budget'] }, level: { type: 'string', enum: ['campaign', 'adset'] },
      object_id: { type: 'string', pattern: '^[0-9]{1,30}$' }, proposed_daily_budget: { type: 'number', description: 'In the ad account currency (set_daily_budget only)' },
      reasoning: { type: 'string', maxLength: 1500 }, risks: { type: 'string', maxLength: 800 }, expected: { type: 'string', maxLength: 800 } } },
    run: async ({ pool, config, businessId, userId }, a) => {
      const sel = await selectedAccount(pool, businessId);
      const itemId = await prepareAction(pool, config, { businessId, userId, adAccountId: sel?.ad_account_id, op: a.operation, level: a.level, objectId: String(a.object_id ?? ''),
        proposedBudget: a.proposed_daily_budget ?? null, reasoning: str(a.reasoning, 1500), risks: str(a.risks, 800), expected: str(a.expected, 800), source: 'cloudy' });
      return { approval_item_id: itemId, summary: 'Prepared and waiting in AI Media Buyer → Approvals. Nothing has changed in Meta.' };
    },
  },
  // ---- WordPress / WooCommerce (the business's own site; customer data reduced to first names)
  {
    name: 'store_catalog', agent: 'operations', connector: 'wordpress', level: 'read',
    description: 'WooCommerce products of the connected store: id, name, SKU, status, regular/sale price, stock status and quantity, total sales. Optional search.',
    inputSchema: { type: 'object', properties: { search: { type: 'string', maxLength: 80 }, status: { type: 'string', enum: ['any', ...wp.PRODUCT_STATUSES] }, limit: { type: 'integer', minimum: 1, maximum: 100 } } },
    run: async ({ pool, config, businessId }, a) => wp.listProducts(pool, config, businessId, { search: str(a.search, 80), status: a.status ?? 'any', limit: int(a.limit, 1, 100, 20) }),
  },
  {
    name: 'store_inventory', agent: 'operations', connector: 'wordpress', level: 'read',
    description: 'WooCommerce stock check: out-of-stock, low-stock (at or under a threshold) and backordered published products, and how many products do not track stock.',
    inputSchema: { type: 'object', properties: { threshold: { type: 'integer', minimum: 0, maximum: 1000 } } },
    run: async ({ pool, config, businessId }, a) => wp.inventory(pool, config, businessId, { threshold: int(a.threshold, 0, 1000, 5) }),
  },
  {
    name: 'store_orders', agent: 'finance', connector: 'wordpress', level: 'read',
    description: 'WooCommerce orders and sales for the last N days: count by status, revenue (processing + completed, minus refunds) per currency, average paid order and the most recent orders (number, status, total, items, customer first name, country).',
    inputSchema: { type: 'object', properties: { days: { type: 'integer', minimum: 1, maximum: 365 }, status: { type: 'string', enum: ['any', ...wp.ORDER_STATUSES, 'refunded', 'failed'] }, limit: { type: 'integer', minimum: 1, maximum: 50 } } },
    run: async ({ pool, config, businessId }, a) => wp.orders(pool, config, businessId, { days: int(a.days, 1, 365, 30), status: a.status ?? 'any', limit: int(a.limit, 1, 50, 15) }),
  },
  {
    name: 'store_customers', agent: 'sales', connector: 'wordpress', level: 'read',
    description: 'WooCommerce customers from paid orders: paying and repeat customers, repeat rate, guests vs registered, and the top 10 buyers by first name (no contact details).',
    inputSchema: { type: 'object', properties: { days: { type: 'integer', minimum: 7, maximum: 365 } } },
    run: async ({ pool, config, businessId }, a) => wp.customers(pool, config, businessId, { days: int(a.days, 7, 365, 90) }),
  },
  {
    name: 'site_content', agent: 'researcher', connector: 'wordpress', level: 'read',
    description: 'The connected WordPress site\'s most recently updated pages and blog posts (title, link, date). Works without WooCommerce.',
    inputSchema: { type: 'object', properties: { limit: { type: 'integer', minimum: 1, maximum: 20 } } },
    run: async ({ pool, config, businessId }, a) => wp.siteContent(pool, config, businessId, { limit: int(a.limit, 1, 20, 10) }),
  },
  {
    name: 'prepare_store_update', agent: 'operations', connector: 'wordpress', level: 'prepare',
    description: 'Prepares ONE WooCommerce change for the owner to apply in Skyfly (Integrations → WordPress / WooCommerce): regular_price, sale_price ("" ends a sale), stock_quantity, product_status (publish, draft, pending, private) or order_status (pending, processing, on-hold, completed, cancelled). Nothing changes in the store until the owner applies it. Refunds are never made.',
    inputSchema: { type: 'object', required: ['kind', 'target_id', 'value', 'reasoning'], properties: {
      kind: { type: 'string', enum: Object.keys(wp.CHANGE_KINDS) }, target_id: { type: 'integer', description: 'WooCommerce product ID, or order ID for order_status' },
      value: { type: 'string', maxLength: 20 }, reasoning: { type: 'string', maxLength: 1500 } } },
    run: async ({ pool, config, businessId, userId, source }, a) => {
      const r = await wp.prepareChange(pool, config, { businessId, userId, source: source === 'mcp' ? 'mcp' : 'cloudy', kind: a.kind, targetId: a.target_id, value: a.value, reasoning: str(a.reasoning, 1500) });
      return { change_id: r.id, summary: `Prepared store change #${r.id}: ${r.target}: ${r.before || 'empty'} → ${r.after || 'empty'}. Waiting for the owner in Integrations → WordPress / WooCommerce; nothing changed in the store.` };
    },
  },
  {
    name: 'apply_store_order_status', agent: 'operations', connector: 'wordpress', level: 'execute',
    description: `Sets a WooCommerce order to ${wp.LOW_IMPACT_ORDER_STATUSES.join(', ')} now (checked against the store first and read back after). Cancelling, prices, stock and product status always go to the owner with prepare_store_update.`,
    inputSchema: { type: 'object', required: ['order_id', 'status'], properties: { order_id: { type: 'integer' }, status: { type: 'string', enum: wp.LOW_IMPACT_ORDER_STATUSES }, note: { type: 'string', maxLength: 500 } } },
    run: async ({ pool, config, businessId, userId }, a) => {
      if (!wp.LOW_IMPACT_ORDER_STATUSES.includes(a.status)) throw new CloudyError('That order status needs the owner: use prepare_store_update.');
      const p = await wp.prepareChange(pool, config, { businessId, userId, source: 'cloudy', kind: 'order_status', targetId: a.order_id, value: a.status, reasoning: str(a.note, 500) || 'Cloudy (Execute permission)' });
      const r = await wp.applyChange(pool, config, { businessId, changeId: p.id, userId });
      if (r.status !== 'applied') throw new CloudyError(`Not applied (${r.status}): ${r.result}`, 409);
      return { summary: `${r.target}: ${r.before} → ${r.after} in WooCommerce (read back from the store).` };
    },
  },
  // ---- Telegram (the business's own bot)
  {
    name: 'telegram_overview', agent: 'operations', connector: 'telegram', level: 'read',
    description: 'The Telegram bot: linked team chats for alerts, customer subscribers (number and first name only; use the number to address them), messages waiting for approval, and the delivery report (sent, failed with reasons, skipped) for the last N days.',
    inputSchema: { type: 'object', properties: { days: { type: 'integer', minimum: 1, maximum: 90 } } },
    run: async ({ pool, businessId }, a) => {
      const [chats, report, waiting] = await Promise.all([tg.chatsFor(pool, businessId), tg.deliveryReport(pool, businessId, int(a.days, 1, 90, 30)), tg.batches(pool, businessId)]);
      return { team_chats: chats.filter((c) => c.kind === 'alerts').map((c) => ({ id: c.id, name: c.first_name, status: c.status })),
        subscribers: chats.filter((c) => c.kind === 'customer').slice(0, 100).map((c) => ({ id: c.id, first_name: c.first_name, status: c.status })),
        waiting_for_approval: waiting.filter((b) => b.proposed > 0).map((b) => ({ reference: b.batch_id, recipients: b.recipients, text: b.text.slice(0, 200) })), delivery: report };
    },
  },
  {
    name: 'prepare_telegram_message', agent: 'sales', connector: 'telegram', level: 'prepare',
    description: 'Prepares a Telegram message to customers who started the bot: chosen subscribers (ids from telegram_overview) or all_subscribers. It is NOT sent: the owner approves it in Integrations → Telegram. Plain text, at most 3500 characters.',
    inputSchema: { type: 'object', required: ['text'], properties: { text: { type: 'string', maxLength: 3500 }, subscriber_ids: { type: 'array', items: { type: 'integer' }, maxItems: 500 }, all_subscribers: { type: 'boolean' } } },
    run: async ({ pool, businessId, userId, source }, a) => {
      const r = await tg.prepareCustomerMessage(pool, { businessId, userId, source: source === 'mcp' ? 'mcp' : 'cloudy', text: a.text, chatRefs: Array.isArray(a.subscriber_ids) ? a.subscriber_ids : [], all: a.all_subscribers === true });
      return { reference: r.batch, recipients: r.recipients, summary: `Telegram message to ${r.recipients} subscriber(s) prepared (${r.batch}); waiting for the owner's approval in Integrations → Telegram. Nothing was sent.` };
    },
  },
  {
    name: 'notify_team_telegram', agent: 'operations', connector: 'telegram', level: 'execute',
    description: 'Sends a short note now to the business team\'s own linked Telegram chats (never to customers), e.g. a report or a reminder.',
    inputSchema: { type: 'object', required: ['text'], properties: { text: { type: 'string', maxLength: 3500 } } },
    run: async ({ pool, config, businessId, userId }, a) => {
      const q = await tg.queueTeamNote(pool, { businessId, text: a.text, source: 'cloudy', userId });
      const r = await tg.sendQueued(pool, config, { businessId });
      if (!r.sent) throw new CloudyError(`The note was not delivered (${r.failed} failed, ${r.waiting} waiting): see Integrations → Telegram.`, 502);
      return { summary: `Sent to ${r.sent} of ${q.chats} team chat(s) on Telegram.` };
    },
  },
  {
    name: 'update_order_status', agent: 'operations', connector: 'skyfly', level: 'execute',
    description: 'Changes an order\'s fulfilment status (e.g. confirmed, processing, dispatched, delivered, cancelled), with a note, in the order history. Never deletes orders and never changes payment status.',
    inputSchema: { type: 'object', required: ['reference', 'status'], properties: { reference: { type: 'string', maxLength: 40 }, status: { type: 'string', enum: STATUS_VALUES }, note: { type: 'string', maxLength: 500 } } },
    run: async ({ pool, businessId, userId }, a) => {
      if (!STATUS_VALUES.includes(a.status)) throw new CloudyError('Unknown order status.');
      const o = await one(pool, 'SELECT id, reference, status FROM orders WHERE business_id = $1 AND reference = $2', [businessId, str(a.reference, 40).toUpperCase()]);
      if (!o) throw new CloudyError('No order with that reference in this business.', 404);
      if (o.status === a.status) return { summary: `${o.reference} is already ${a.status}; nothing changed.` };
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query('UPDATE orders SET status = $1, updated_at = now() WHERE id = $2 AND business_id = $3', [a.status, o.id, businessId]);
        await client.query("INSERT INTO order_status_history (order_id, from_status, to_status, note, changed_by, kind) VALUES ($1, $2, $3, $4, $5, 'fulfillment')",
          [o.id, o.status, a.status, `Cloudy: ${str(a.note, 480) || 'status update'}`, userId ?? null]);
        await client.query('COMMIT');
      } catch (err) { await client.query('ROLLBACK'); throw err; } finally { client.release(); }
      await cancelIneligible(pool, { orderId: o.id });
      return { summary: `${o.reference}: ${o.status} → ${a.status} (recorded in the order history).` };
    },
  },
  {
    name: 'complete_task', agent: 'operations', connector: 'skyfly', level: 'execute',
    description: 'Marks a task in the task list as done.',
    inputSchema: { type: 'object', required: ['task_id'], properties: { task_id: { type: 'integer' } } },
    run: async ({ pool, businessId }, a) => {
      const { rowCount } = await pool.query("UPDATE cloudy_tasks SET status = 'done', completed_at = now(), updated_at = now() WHERE id = $1 AND business_id = $2 AND status = 'open'", [int(a.task_id, 1, 2 ** 53, 0), businessId]);
      if (!rowCount) throw new CloudyError('No open task with that number in this business.', 404);
      return { summary: `Task #${a.task_id} marked done.` };
    },
  },
];
export const TOOL_MAP = Object.fromEntries(TOOLS.map((t) => [t.name, t]));
export const toolList = ({ mcp = false } = {}) => TOOLS.filter((t) => !mcp || t.level !== 'execute');

export async function pendingWork(pool, businessId) {
  const [{ rows: approvals }, { rows: drafts }, { rows: tasks }, { rows: [orders] }, { rows: store }, { rows: telegram }] = await Promise.all([
    pool.query("SELECT id, kind, title, created_at FROM ad_items WHERE business_id = $1 AND status = 'proposed' AND kind IN ('action', 'campaign_draft') ORDER BY id DESC LIMIT 20", [businessId]),
    pool.query("SELECT id, name FROM email_automations WHERE business_id = $1 AND status = 'draft' ORDER BY id", [businessId]),
    pool.query("SELECT id, title, agent, due_at FROM cloudy_tasks WHERE business_id = $1 AND status = 'open' ORDER BY due_at NULLS LAST, id LIMIT 30", [businessId]),
    pool.query("SELECT count(*)::int AS pending FROM orders WHERE business_id = $1 AND status = 'pending' AND NOT is_test", [businessId]),
    pool.query("SELECT id, kind, target_name, before_value, after_value, source FROM wordpress_changes WHERE business_id = $1 AND status = 'proposed' ORDER BY id DESC LIMIT 20", [businessId]),
    pool.query("SELECT batch_id, count(*)::int AS recipients, min(text) AS text, min(source) AS source FROM telegram_messages WHERE business_id = $1 AND kind = 'customer' AND status = 'proposed' GROUP BY batch_id LIMIT 20", [businessId]),
  ]);
  return { approvals_waiting: approvals, draft_email_automations: drafts, open_tasks: tasks, pending_orders: orders.pending,
    store_changes_waiting: store, telegram_messages_waiting: telegram.map((t) => ({ ...t, text: t.text.slice(0, 200) })) };
}

// One tool call, with every check, logged. Returns { ok, result } or { ok: false, error }.
export async function callTool(ctx, name, rawArgs = {}) {
  const { pool, businessId } = ctx;
  const tool = TOOL_MAP[name];
  const args = rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs) ? rawArgs : {};
  const log = (outcome, summary) => pool.query(
    'INSERT INTO cloudy_activity (business_id, user_id, source, agent, tool, connector, level, input, outcome, summary) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)',
    [businessId, ctx.userId ?? null, ctx.source ?? 'chat', tool?.agent ?? 'cloudy', tool?.name ?? String(name).slice(0, 60), tool?.connector ?? 'skyfly', tool?.level ?? 'read',
      JSON.stringify(args).slice(0, 4000), outcome, String(summary ?? '').slice(0, 500)]);
  if (!tool) return { ok: false, error: `Unknown tool ${String(name).slice(0, 60)}.` };
  const refuse = async (error) => { await log('refused', error); return { ok: false, error }; };
  if (ctx.source === 'mcp' && tool.level === 'execute') return refuse('Execute tools are not available to outside MCP clients; use Cloudy inside Skyfly.');
  const level = await levelFor(pool, businessId, tool.connector);
  if (RANK[level] < RANK[tool.level]) return refuse(`Cloudy's permission for ${CONNECTORS[tool.connector].name} is "${level}"; this needs "${tool.level}". The owner can change it in Cloudy Command Center → Connections.`);
  if (tool.connector !== 'skyfly') {
    const st = await CONNECTORS[tool.connector].status(pool, businessId, ctx.config);
    if (st.status !== 'connected') return refuse(`${CONNECTORS[tool.connector].name} is not connected: ${st.detail}`);
  }
  try {
    const result = await tool.run(ctx, args);
    await log('ok', result?.summary ?? `${tool.name} done`);
    return { ok: true, result };
  } catch (err) {
    const msg = err instanceof CloudyError || err.status ? err.message : 'The tool failed unexpectedly.';
    if (!(err instanceof CloudyError) && !err.status) console.error(`Cloudy tool ${tool.name} failed:`, err.message);
    await log('error', msg);
    return { ok: false, error: msg };
  }
}

// ---------- the conversation: Cloudy decides which tools and agents to use
export const DIRECTOR_RULES = `You are Cloudy, the business director inside Skyfly for ONE business. You coordinate specialist agents (AI Media Buyer, AI Researcher (Claudia and Buyer Research), AI Sales Agent, AI Operations Agent, AI Financial Agent) through TOOLS. Decide which tools a request needs, call them, then answer.
Rules:
- Facts come ONLY from tool results. Never invent numbers, accounts, results or actions. Quote currencies and periods.
- An account is connected only if a tool result says so. If a needed account is not connected or not available yet, say so plainly and what is needed.
- Levels: read < prepare < execute, set by the owner per connection. A refused tool call means it did NOT happen: say why.
- Never claim something was done unless the tool result says ok. Prepared changes wait for the owner's approval in Skyfly; say where.
- Spending money, increasing budgets, launching or activating campaigns, deleting records, sending bulk messages, payments and account settings are NEVER done by you: prepare them for approval (prepare_ad_change, prepare_followup_journeys, create_task) and tell the owner.
- For multi-step work (e.g. "find wasted spend, compare with orders, propose a budget allocation"), gather data first (ad_profitability, sales_summary), then explain, then prepare the specific changes for approval.
- Store changes (WooCommerce prices, stock, product or order status) and Telegram messages to customers are prepared for the owner (prepare_store_update, prepare_telegram_message). Never claim they were applied or sent.
- Customer contact details are not available to you and must not be requested. Answer in plain language for a busy owner; be specific and short.
- When several specialists worked, end with a short consolidated report: what each specialist found or did, what is waiting for the owner's approval and where, and anything that failed or was refused and why.`;

const MAX_ROUNDS = 8;
const resultText = (r) => JSON.stringify(r).slice(0, 14000);

async function openaiRound(config, { system, input, tools }) {
  const a = config.analyst;
  let res;
  try {
    res = await fetch(`${a.apiBase}/v1/responses`, {
      method: 'POST', signal: AbortSignal.timeout(a.timeoutMs ?? 120000),
      headers: { 'content-type': 'application/json', authorization: `Bearer ${a.apiKey}` },
      body: JSON.stringify({ model: a.model, instructions: system, input, tools, store: false, max_output_tokens: 12000,
        ...(/^(gpt-5|o\d)/.test(a.model) ? { reasoning: { effort: 'low' }, include: ['reasoning.encrypted_content'] } : {}) }),
    });
  } catch { throw new CloudyError('Cloudy could not reach ChatGPT; nothing was done. Try again.', 504); }
  const j = await res.json().catch(() => ({}));
  if (res.status === 401) throw new CloudyError('OpenAI refused the API key.', 502);
  if (res.status === 429) throw new CloudyError('OpenAI is rate-limiting or out of credit; try again later.', 503);
  if (!res.ok) throw new CloudyError(`Cloudy could not answer (${String(j.error?.message ?? `HTTP ${res.status}`).slice(0, 200)})`, 502);
  const output = j.output ?? [];
  const calls = output.filter((o) => o.type === 'function_call');
  const text = (j.output_text ?? output.flatMap((o) => o.content ?? []).filter((c) => c.type === 'output_text').map((c) => c.text).join('')).trim();
  return { output, calls: calls.map((c) => ({ id: c.call_id, name: c.name, args: (() => { try { return JSON.parse(c.arguments || '{}'); } catch { return {}; } })() })), text };
}
async function claudeRound(config, { system, messages, tools }) {
  let res;
  try {
    res = await fetch(`${config.cloudy.apiBase}/v1/messages`, {
      method: 'POST', signal: AbortSignal.timeout(config.cloudy.timeoutMs ?? 120000),
      headers: { 'content-type': 'application/json', 'x-api-key': config.cloudy.apiKey, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({ model: config.cloudy.model, max_tokens: 4000, system, messages, tools }),
    });
  } catch { throw new CloudyError('Cloudy could not reach Claude; nothing was done. Try again.', 504); }
  const j = await res.json().catch(() => ({}));
  if (!res.ok) throw new CloudyError(`Cloudy could not answer (${String(j.error?.message ?? `HTTP ${res.status}`).slice(0, 200)})`, 502);
  const content = j.content ?? [];
  return { content, calls: content.filter((c) => c.type === 'tool_use').map((c) => ({ id: c.id, name: c.name, args: c.input ?? {} })), text: content.filter((c) => c.type === 'text').map((c) => c.text).join('\n').trim() };
}

export async function direct(pool, config, { businessId, userId, message }) {
  const provider = cloudyProvider(config);
  if (!provider) throw new CloudyError('Cloudy is not switched on yet: the server has no AI key.', 409);
  const q = str(message, 3000);
  if (!q) throw new CloudyError('Type an instruction for Cloudy.');
  return withCloudyMessage(pool, { businessId, userId, source: 'director' }, (m, st) => new CloudyError(m, st), async () => {
    const ctx = { pool, config, businessId, userId, source: 'chat' };
    const b = await one(pool, 'SELECT name, currency, timezone FROM businesses WHERE id = $1', [businessId]);
    const connections = await connectorStatuses(pool, businessId, config);
    const system = `${DIRECTOR_RULES}\n\nBusiness: ${b.name} (currency ${b.currency}, time zone ${b.timezone}). Today: ${new Date().toISOString().slice(0, 10)}.\nConnections now: ${JSON.stringify(connections.map((c) => ({ key: c.key, name: c.name, status: c.status, permission: c.level })))}\nNot available yet: ${PLANNED.map((p) => p.name).join(', ')}.`;
    const tools = TOOLS;
    const { rows: history } = await pool.query("SELECT role, content FROM ad_messages WHERE business_id = $1 AND topic = 'director' ORDER BY id DESC LIMIT 8", [businessId]);
    const past = history.reverse().map((m) => ({ role: m.role, content: m.content }));
    const steps = [];
    let answer = '';
    if (provider === 'claude') {
      const messages = [...past, { role: 'user', content: q }];
      const spec = tools.map((t) => ({ name: t.name, description: `[${t.level} · ${AGENTS[t.agent].name}] ${t.description}`, input_schema: t.inputSchema }));
      for (let round = 0; round < MAX_ROUNDS; round += 1) {
        const r = await claudeRound(config, { system, messages, tools: spec });
        if (!r.calls.length) { answer = r.text; break; }
        messages.push({ role: 'assistant', content: r.content });
        const results = [];
        for (const c of r.calls) {
          const out = await callTool(ctx, c.name, c.args);
          steps.push({ tool: c.name, agent: TOOL_MAP[c.name]?.agent ?? 'cloudy', ok: out.ok, note: out.ok ? out.result?.summary ?? null : out.error });
          results.push({ type: 'tool_result', tool_use_id: c.id, content: resultText(out), ...(out.ok ? {} : { is_error: true }) });
        }
        messages.push({ role: 'user', content: results });
      }
    } else {
      const input = [...past, { role: 'user', content: q }];
      const spec = tools.map((t) => ({ type: 'function', name: t.name, description: `[${t.level} · ${AGENTS[t.agent].name}] ${t.description}`, parameters: t.inputSchema, strict: false }));
      for (let round = 0; round < MAX_ROUNDS; round += 1) {
        const r = await openaiRound(config, { system, input, tools: spec });
        if (!r.calls.length) { answer = r.text; break; }
        input.push(...r.output);
        for (const c of r.calls) {
          const out = await callTool(ctx, c.name, c.args);
          steps.push({ tool: c.name, agent: TOOL_MAP[c.name]?.agent ?? 'cloudy', ok: out.ok, note: out.ok ? out.result?.summary ?? null : out.error });
          input.push({ type: 'function_call_output', call_id: c.id, output: resultText(out) });
        }
      }
    }
    if (!answer) answer = steps.length ? `I used ${steps.length} tool(s) but did not finish within ${MAX_ROUNDS} rounds. Ask a narrower question.` : 'No answer was returned; nothing was done.';
    await pool.query("INSERT INTO ad_messages (business_id, user_id, role, content, topic) VALUES ($1, $2, 'user', $3, 'director'), ($1, NULL, 'assistant', $4, 'director')", [businessId, userId, q, answer]);
    return { answer, steps };
  });
}
