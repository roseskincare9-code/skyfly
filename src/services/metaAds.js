// Each business's OWN Meta ad account, through the Marketing API (the same Graph address Skyfly already uses
// for the Conversions API). The access token is the business's (a System User token from its own Business
// Manager, or a user token with ads_read / ads_management): it is verified with Meta, stored encrypted, used
// only server-side for that business, and never shown again. Reads are free. Writes: approved builds create
// campaigns, ad sets and ads only as PAUSED (buildAccess); activation only through an authorised launch; the
// action layer only pauses or sets a daily budget after approval (withAccount).
import { randomUUID } from 'node:crypto';
import { CREDENTIALS, sealCredential, openCredential } from '../lib/credentials.js';

export class MetaError extends Error {
  constructor(message, status = 400) { super(message); this.status = status; }
}
const clean = (id) => String(id ?? '').replace(/\s/g, '').replace(/^act_/i, '');

async function graph(config, token, path, { params = {}, method = 'GET', body = null } = {}) {
  const url = new URL(`${config.metaGraphBase}/${path.replace(/^\//, '')}`);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, typeof v === 'string' ? v : JSON.stringify(v));
  url.searchParams.set('access_token', token);
  const res = await fetch(url, {
    method, signal: AbortSignal.timeout(25000),
    ...(body ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}),
  });
  return metaAnswer(res);
}

// Meta's answer, or a MetaError with its message (never the token: Meta's messages do not contain it, and the
// URL is not included).
async function metaAnswer(res) {
  const j = await res.json().catch(() => ({}));
  if (!res.ok || j.error) {
    const e = j.error ?? {};
    // Never echo the token: Meta's messages do not contain it, and the URL is not included.
    const detail = e.error_user_title || e.error_user_msg ? ` ${[e.error_user_title, e.error_user_msg].filter(Boolean).join(': ')}` : '';
    throw new MetaError(`Meta: ${String(e.message ?? `HTTP ${res.status}`).slice(0, 220)}${detail.slice(0, 300)}${e.code ? ` (code ${e.code})` : ''}`, res.status === 401 || e.code === 190 ? 401 : res.status >= 500 ? 502 : res.status === 400 || res.status === 403 ? 400 : 502);
  }
  return j;
}

// Checks the token can read THIS ad account, finds its Page and pixel, and stores the connection (encrypted).
export async function connectAccount(pool, config, { businessId, userId, token, adAccountId, pageId = null }) {
  if (!config.encryptionKey) throw new MetaError('Tokens cannot be stored until SKYFLY_ENCRYPTION_KEY is set on the server.', 409);
  const act = clean(adAccountId);
  if (!/^\d{5,20}$/.test(act)) throw new MetaError('Enter the ad account ID (the number after "act_" in Ads Manager).');
  // Pasted tokens often carry a "Bearer " prefix, quotes or line breaks from copying: those are removed.
  token = String(token ?? '').replace(/^\s*(bearer|access_token=)\s*/i, '').replace(/[\s"']/g, '');
  if (!/^[A-Za-z0-9_-]{20,1000}$/.test(token)) throw new MetaError('Paste the access token from your Meta Business Manager (it usually starts with EAA).');
  const account = await graph(config, token, `act_${act}`, { params: { fields: 'name,currency,account_status' } });
  const pages = await graph(config, token, `act_${act}/promote_pages`, { params: { fields: 'id,name', limit: '25' } }).then((r) => r.data ?? []).catch(() => []);
  const pixels = await graph(config, token, `act_${act}/adspixels`, { params: { fields: 'id,name', limit: '25' } }).then((r) => r.data ?? []).catch(() => []);
  const page = (pageId && pages.find((p) => p.id === String(pageId))) || pages[0] || null;
  const pixel = pixels[0] || null;
  const credId = randomUUID(); // a new credential record each time a token is saved (the old one is revoked)
  const enc = sealCredential(config, CREDENTIALS.meta_ad_token, { business_id: businessId, cred_id: credId }, token);
  // Adds the account (or refreshes it if already connected). The first account becomes the selected one.
  await pool.query(
    `INSERT INTO ad_connections (business_id, ad_account_id, ad_account_name, currency, account_status, page_id, page_name, pixel_id, pixel_name,
                                 token_enc, token_hint, status, verified_at, last_error, connected_by, updated_at, selected, cred_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 'verified', now(), NULL, $12, now(),
             NOT EXISTS (SELECT 1 FROM ad_connections WHERE business_id = $1 AND selected), $13)
     ON CONFLICT (business_id, ad_account_id) DO UPDATE SET ad_account_name = EXCLUDED.ad_account_name, currency = EXCLUDED.currency,
       account_status = EXCLUDED.account_status,
       -- A Page / pixel the business chose is kept on reconnection (re-checked at every build).
       page_id = CASE WHEN ad_connections.identity_chosen_at IS NULL THEN EXCLUDED.page_id ELSE ad_connections.page_id END,
       page_name = CASE WHEN ad_connections.identity_chosen_at IS NULL THEN EXCLUDED.page_name ELSE ad_connections.page_name END,
       pixel_id = CASE WHEN ad_connections.identity_chosen_at IS NULL THEN EXCLUDED.pixel_id ELSE ad_connections.pixel_id END,
       pixel_name = CASE WHEN ad_connections.identity_chosen_at IS NULL THEN EXCLUDED.pixel_name ELSE ad_connections.pixel_name END, cred_id = EXCLUDED.cred_id, token_enc = EXCLUDED.token_enc, token_hint = EXCLUDED.token_hint, status = 'verified', verified_at = now(),
       last_error = NULL, connected_by = EXCLUDED.connected_by, updated_at = now()`,
    [businessId, act, account.name ?? null, account.currency ?? null, account.account_status ?? null, page?.id ?? null, page?.name ?? null,
      pixel?.id ?? null, pixel?.name ?? null, enc, `…${token.slice(-4)}`, userId, credId]);
  return { account: { id: act, name: account.name, currency: account.currency, status: account.account_status }, page, pixel, pages, pixels };
}

// This business's connected ad accounts (never another business's), selected first. Tokens are not returned.
export async function listConnections(pool, businessId) {
  const { rows } = await pool.query(
    `SELECT id, business_id, ad_account_id, ad_account_name, currency, account_status, page_id, page_name, pixel_id, pixel_name, token_hint,
            status, verified_at, last_error, selected, created_at, health, health_checked_at, connected_via, token_expires_at,
            instagram_id, instagram_username, identity_chosen_at FROM ad_connections WHERE business_id = $1 ORDER BY selected DESC, created_at`, [businessId]);
  return rows;
}

// Makes one of this business's accounts the selected one. False when the account is not this business's.
export async function selectAccount(pool, businessId, adAccountId) {
  const act = clean(adAccountId);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows: [found] } = await client.query('SELECT id FROM ad_connections WHERE business_id = $1 AND ad_account_id = $2 FOR UPDATE', [businessId, act]);
    if (!found) { await client.query('ROLLBACK'); return false; }
    await client.query('UPDATE ad_connections SET selected = false WHERE business_id = $1 AND selected', [businessId]);
    await client.query('UPDATE ad_connections SET selected = true, updated_at = now() WHERE id = $1', [found.id]);
    await client.query('COMMIT');
    return true;
  } catch (err) { await client.query('ROLLBACK').catch(() => {}); throw err; } finally { client.release(); }
}

// Removes one account and its token (only from this business). If it was selected, the oldest remaining one is selected.
export async function disconnectAccount(pool, businessId, adAccountId) {
  const act = clean(adAccountId);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows: [gone] } = await client.query('DELETE FROM ad_connections WHERE business_id = $1 AND ad_account_id = $2 RETURNING selected', [businessId, act]);
    if (gone?.selected) {
      await client.query(`UPDATE ad_connections SET selected = true WHERE id = (SELECT id FROM ad_connections WHERE business_id = $1 ORDER BY created_at LIMIT 1)`, [businessId]);
    }
    await client.query('COMMIT');
    return Boolean(gone);
  } catch (err) { await client.query('ROLLBACK').catch(() => {}); throw err; } finally { client.release(); }
}

// One of this business's accounts: the one named, or else the selected one.
export async function connectionFor(pool, businessId, adAccountId = null) {
  const { rows: [c] } = adAccountId
    ? await pool.query('SELECT * FROM ad_connections WHERE business_id = $1 AND ad_account_id = $2', [businessId, clean(adAccountId)])
    : await pool.query('SELECT * FROM ad_connections WHERE business_id = $1 ORDER BY selected DESC, created_at LIMIT 1', [businessId]);
  return c ?? null;
}
// businessId: the business of the request (server-side): the token opens only if this connection is that business's.
const tokenOf = (config, c, businessId) => {
  try { return openCredential(config, CREDENTIALS.meta_ad_token, c, { businessId }); } catch { /* unreadable, or not this business's record */ }
  throw new MetaError('The stored Meta token cannot be read (the server key changed or is missing): reconnect the ad account.', 409);
};

const PURCHASE = ['purchase', 'offsite_conversion.fb_pixel_purchase', 'omni_purchase'];
const pick = (list, types) => {
  for (const t of types) { const a = (list ?? []).find((x) => x.action_type === t); if (a) return Number(a.value); }
  return 0;
};
function shape(row) {
  const spend = Number(row.spend ?? 0);
  const purchases = pick(row.actions, PURCHASE);
  const value = pick(row.action_values, PURCHASE);
  const results = purchases || pick(row.actions, ['lead', 'onsite_conversion.lead_grouped', 'offsite_conversion.fb_pixel_lead']);
  return {
    // The most specific level first: an ad row also carries its ad set's and campaign's IDs and names.
    id: row.ad_id ?? row.adset_id ?? row.campaign_id, name: row.ad_name ?? row.adset_name ?? row.campaign_name,
    campaign: row.campaign_name ?? null, spend, impressions: Number(row.impressions ?? 0), clicks: Number(row.clicks ?? 0),
    ctr: Number(row.ctr ?? 0), cpc: Number(row.cpc ?? 0), cpm: Number(row.cpm ?? 0), frequency: Number(row.frequency ?? 0),
    purchases, results, purchase_value: value,
    cpa: results ? Math.round((spend / results) * 100) / 100 : null, roas: spend && value ? Math.round((value / spend) * 100) / 100 : null,
  };
}

// The business's live numbers (read-only). period: Meta date preset (today, yesterday, last_7d, last_30d).
export async function performance(pool, config, businessId, period = 'last_7d', adAccountId = null) {
  const c = await connectionFor(pool, businessId, adAccountId);
  if (!c || c.status !== 'verified') return { connected: false };
  let token;
  try { token = tokenOf(config, c, businessId); } catch (err) { return { connected: true, error: err.message }; }
  const fields = 'campaign_id,campaign_name,adset_id,adset_name,ad_id,ad_name,spend,impressions,clicks,ctr,cpc,cpm,frequency,actions,action_values';
  try {
    const [campaigns, campaignStats, adsets, ads, total] = await Promise.all([
      graph(config, token, `act_${c.ad_account_id}/campaigns`, { params: { fields: 'id,name,status,effective_status,objective,daily_budget,lifetime_budget', limit: '100' } }),
      graph(config, token, `act_${c.ad_account_id}/insights`, { params: { level: 'campaign', date_preset: period, fields, limit: '100' } }),
      graph(config, token, `act_${c.ad_account_id}/insights`, { params: { level: 'adset', date_preset: period, fields, limit: '100' } }),
      graph(config, token, `act_${c.ad_account_id}/insights`, { params: { level: 'ad', date_preset: period, fields, limit: '100' } }),
      graph(config, token, `act_${c.ad_account_id}/insights`, { params: { date_preset: period, fields: 'spend,impressions,clicks,ctr,cpc,cpm,frequency,actions,action_values' } }),
    ]);
    const stats = Object.fromEntries((campaignStats.data ?? []).map((r) => [r.campaign_id, shape(r)]));
    return {
      connected: true, period, currency: c.currency, account: { id: c.ad_account_id, name: c.ad_account_name },
      totals: shape(total.data?.[0] ?? {}),
      campaigns: (campaigns.data ?? []).map((k) => ({ id: k.id, name: k.name, status: k.effective_status ?? k.status, objective: k.objective,
        daily_budget: k.daily_budget ? Number(k.daily_budget) / 100 : null, ...(stats[k.id] ? { stats: stats[k.id] } : {}) })),
      adsets: (adsets.data ?? []).map(shape), ads: (ads.data ?? []).map(shape),
    };
  } catch (err) {
    if (err.status === 401) await pool.query("UPDATE ad_connections SET status = 'failed', last_error = $2, updated_at = now() WHERE id = $1", [c.id, err.message]);
    return { connected: true, error: err.message };
  }
}

// After approval: a campaign SHELL, status PAUSED (no ad set, no ad, no budget). Meta's own status is read back.
// Only ever in the ad account the draft was prepared for, and only while it is still this business's account.
export async function createPausedCampaign(pool, config, businessId, draft, adAccountId) {
  if (!adAccountId) throw new MetaError('This draft does not say which ad account it is for: prepare a new draft.', 409);
  const c = await connectionFor(pool, businessId, adAccountId);
  if (!c) throw new MetaError(`This draft was prepared for ad account act_${clean(adAccountId)}, which is no longer connected to this business. Nothing was created.`, 409);
  if (c.status !== 'verified') throw new MetaError(`Ad account act_${c.ad_account_id} needs to be reconnected first. Nothing was created.`, 409);
  const token = tokenOf(config, c, businessId);
  const objective = ['OUTCOME_SALES', 'OUTCOME_LEADS', 'OUTCOME_TRAFFIC', 'OUTCOME_AWARENESS', 'OUTCOME_ENGAGEMENT'].includes(draft.objective) ? draft.objective : 'OUTCOME_SALES';
  const made = await graph(config, token, `act_${c.ad_account_id}/campaigns`, {
    method: 'POST', body: { name: `[Skyfly draft] ${String(draft.name ?? 'Campaign').slice(0, 180)}`, objective, status: 'PAUSED', special_ad_categories: [], is_adset_budget_sharing_enabled: false },
  });
  const check = await graph(config, token, made.id, { params: { fields: 'id,name,status,effective_status,objective' } });
  return { id: check.id, name: check.name, status: check.status, effective_status: check.effective_status, objective: check.objective, ad_account_id: c.ad_account_id };
}

// ---------- Data for the ChatGPT performance analysis (READ-ONLY: only GET requests to Meta).
// Skyfly computes every metric itself from Meta's raw numbers, so the AI explains figures, never invents them.
const round = (v, d = 2) => (v == null || !Number.isFinite(v) ? null : Math.round(v * 10 ** d) / 10 ** d);
const LEAD = ['lead', 'onsite_conversion.lead_grouped', 'offsite_conversion.fb_pixel_lead'];
export function metricsOf(row = {}) {
  const spend = Number(row.spend ?? 0);
  const impressions = Number(row.impressions ?? 0);
  const linkClicks = Number(row.inline_link_clicks ?? pick(row.actions, ['link_click']) ?? 0);
  const purchases = pick(row.actions, PURCHASE);
  const value = pick(row.action_values, PURCHASE);
  const leads = pick(row.actions, LEAD);
  const lpv = pick(row.actions, ['landing_page_view', 'omni_landing_page_view']);
  const atc = pick(row.actions, ['add_to_cart', 'offsite_conversion.fb_pixel_add_to_cart', 'omni_add_to_cart']);
  const ic = pick(row.actions, ['initiate_checkout', 'offsite_conversion.fb_pixel_initiate_checkout', 'omni_initiated_checkout']);
  return {
    spend: round(spend), impressions, reach: Number(row.reach ?? 0), frequency: round(Number(row.frequency ?? 0)),
    clicks: Number(row.clicks ?? 0), link_clicks: linkClicks,
    ctr: round(Number(row.ctr ?? 0)), link_ctr: impressions ? round((linkClicks / impressions) * 100) : null,
    cpc: round(Number(row.cpc ?? 0)), cpm: round(Number(row.cpm ?? 0)),
    landing_page_views: lpv, cost_per_landing_page_view: lpv ? round(spend / lpv) : null,
    add_to_cart: atc, cost_per_add_to_cart: atc ? round(spend / atc) : null,
    initiate_checkout: ic, cost_per_initiate_checkout: ic ? round(spend / ic) : null,
    purchases, purchase_value: round(value), leads,
    cpa: purchases ? round(spend / purchases) : null, cost_per_lead: leads ? round(spend / leads) : null,
    roas: spend && value ? round(value / spend) : null,
    conversion_rate: linkClicks ? round((purchases / linkClicks) * 100) : null,
    landing_page_conversion_rate: lpv ? round((purchases / lpv) * 100) : null,
  };
}
const ymd = (d, tz) => new Intl.DateTimeFormat('en-CA', { timeZone: tz || 'UTC', year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
const addDays = (s, n) => { const d = new Date(`${s}T12:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const DAYS = { today: 1, yesterday: 1, last_7d: 7, last_14d: 14, last_30d: 30 };
export const ANALYSIS_PERIODS = Object.keys(DAYS);
// The requested window and the equal window just before it, as dates in the ad account's time zone.
export function windows({ period = 'last_7d', since = null, until = null }, tz, now = new Date()) {
  const today = ymd(now, tz);
  let s; let u;
  if (since && until) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(since) || !/^\d{4}-\d{2}-\d{2}$/.test(until) || since > until) throw new MetaError('Choose a valid date range (from ≤ to).');
    if (until > today) throw new MetaError('The date range cannot end in the future.');
    if ((new Date(until) - new Date(since)) / 86400000 > 89) throw new MetaError('Choose a date range of at most 90 days.');
    [s, u] = [since, until];
  } else {
    const n = DAYS[period] ?? 7;
    if (period === 'today') [s, u] = [today, today];
    else { u = addDays(today, -1); s = addDays(u, -(n - 1)); } // Meta's last_Nd presets end yesterday
  }
  const len = Math.round((new Date(u) - new Date(s)) / 86400000) + 1;
  return { current: { since: s, until: u, days: len }, previous: { since: addDays(s, -len), until: addDays(s, -1), days: len }, today };
}
export function targetingSummary(t) {
  if (!t) return null;
  const geo = t.geo_locations ?? {};
  const names = (l) => (l ?? []).map((x) => x.name ?? x.key ?? x).slice(0, 10);
  return {
    age: t.age_min || t.age_max ? `${t.age_min ?? 18}-${t.age_max ?? 65}` : null,
    genders: t.genders?.length ? t.genders.map((g) => (g === 1 ? 'men' : g === 2 ? 'women' : g)) : 'all',
    countries: geo.countries ?? [], regions: names(geo.regions), cities: names(geo.cities),
    interests: (t.flexible_spec ?? []).flatMap((f) => names(f.interests)).slice(0, 10),
    custom_audiences: (t.custom_audiences ?? []).length, excluded_custom_audiences: (t.excluded_custom_audiences ?? []).length,
    advantage_audience: t.targeting_automation?.advantage_audience === 1 ? true : undefined,
  };
}
// Everything the analysis needs from ONE of this business's ad accounts, for one window (+ the one before).
export async function analysisData(pool, config, businessId, adAccountId, { period = 'last_7d', since = null, until = null, campaignId = null, withBreakdowns = true } = {}) {
  const c = await connectionFor(pool, businessId, adAccountId);
  if (!c) throw new MetaError('That ad account is not connected to this business.', 404);
  if (c.status !== 'verified') throw new MetaError(`Ad account act_${c.ad_account_id} needs to be reconnected first.`, 409);
  const token = tokenOf(config, c, businessId);
  const act = `act_${c.ad_account_id}`;
  const acct = await graph(config, token, act, { params: { fields: 'name,currency,timezone_name,account_status' } });
  const w = windows({ period, since, until }, acct.timezone_name);
  const camp = campaignId && /^\d{1,30}$/.test(String(campaignId)) ? String(campaignId) : null;
  const filtering = camp ? [{ field: 'campaign.id', operator: 'IN', value: [camp] }] : undefined;
  const fields = 'campaign_id,campaign_name,adset_id,adset_name,ad_id,ad_name,spend,impressions,reach,frequency,clicks,inline_link_clicks,ctr,cpc,cpm,actions,action_values';
  const ins = (level, win) => graph(config, token, `${act}/insights`, { params: { ...(level ? { level } : {}), time_range: { since: win.since, until: win.until }, fields: level ? fields : fields.replace(/^campaign_id,campaign_name,adset_id,adset_name,ad_id,ad_name,/, ''), limit: '200', ...(filtering ? { filtering } : {}) } });
  const list = (edge, f) => graph(config, token, `${act}/${edge}`, { params: { fields: f, limit: '200', ...(filtering ? { filtering } : {}) } });
  const [campaigns, adsets, ads, cNow, cPrev, sNow, aNow, tNow, tPrev] = await Promise.all([
    list('campaigns', 'id,name,status,effective_status,objective,daily_budget,lifetime_budget,bid_strategy,created_time'),
    list('adsets', 'id,name,campaign_id,effective_status,optimization_goal,daily_budget,lifetime_budget,targeting'),
    list('ads', 'id,name,adset_id,campaign_id,effective_status,creative{title,body,object_type,call_to_action_type}'),
    ins('campaign', w.current), ins('campaign', w.previous), ins('adset', w.current), ins('ad', w.current), ins(null, w.current), ins(null, w.previous),
  ]);
  const pixel = c.pixel_id ? await graph(config, token, c.pixel_id, { params: { fields: 'last_fired_time,is_unavailable' } }).catch(() => null) : null;
  // Audience and location breakdowns for the current window (Meta's own numbers; null when Meta refuses).
  const bfields = 'spend,impressions,reach,frequency,clicks,inline_link_clicks,ctr,cpc,cpm,actions,action_values';
  const brk = (breakdowns) => graph(config, token, `${act}/insights`, { params: { time_range: { since: w.current.since, until: w.current.until }, breakdowns, fields: bfields, limit: '200', ...(filtering ? { filtering } : {}) } })
    .then((r) => (r.data ?? []).map((row) => ({ ...Object.fromEntries(breakdowns.split(',').map((k) => [k, row[k] ?? null])), metrics: metricsOf(row) }))
      .sort((a, b) => b.metrics.spend - a.metrics.spend).slice(0, 40))
    .catch(() => null);
  const [ageGender, country, region] = withBreakdowns ? await Promise.all([brk('age,gender'), brk('country'), brk('region')]) : [null, null, null];
  const budget = (v) => (v ? Number(v) / 100 : null);
  const by = (res, key) => Object.fromEntries((res.data ?? []).map((r) => [r[key], metricsOf(r)]));
  const [cm, cp, sm, am] = [by(cNow, 'campaign_id'), by(cPrev, 'campaign_id'), by(sNow, 'adset_id'), by(aNow, 'ad_id')];
  const truncated = [campaigns, adsets, ads, cNow, sNow, aNow].some((r) => r.paging?.next);
  return {
    fetched_at: new Date().toISOString(),
    account: { id: c.ad_account_id, name: acct.name ?? c.ad_account_name, currency: acct.currency ?? c.currency, timezone: acct.timezone_name ?? null, status: acct.account_status ?? null },
    window: w.current, previous_window: w.previous, period: since && until ? 'custom' : period, partial_day: w.current.until === w.today,
    campaign_filter: camp,
    totals: metricsOf(tNow.data?.[0]), previous_totals: metricsOf(tPrev.data?.[0]),
    campaigns: (campaigns.data ?? []).map((k) => ({ id: k.id, name: k.name, status: k.effective_status ?? k.status, objective: k.objective ?? null,
      daily_budget: budget(k.daily_budget), lifetime_budget: budget(k.lifetime_budget), bid_strategy: k.bid_strategy ?? null,
      metrics: cm[k.id] ?? null, previous: cp[k.id] ?? null })),
    adsets: (adsets.data ?? []).map((s) => ({ id: s.id, name: s.name, campaign_id: s.campaign_id, status: s.effective_status ?? null, optimization_goal: s.optimization_goal ?? null,
      daily_budget: budget(s.daily_budget), lifetime_budget: budget(s.lifetime_budget), targeting: targetingSummary(s.targeting), metrics: sm[s.id] ?? null })),
    ads: (ads.data ?? []).map((a) => ({ id: a.id, name: a.name, adset_id: a.adset_id, campaign_id: a.campaign_id, status: a.effective_status ?? null,
      creative: a.creative ? { title: a.creative.title ?? null, body: a.creative.body ? String(a.creative.body).slice(0, 400) : null, format: a.creative.object_type ?? null, cta: a.creative.call_to_action_type ?? null } : null,
      metrics: am[a.id] ?? null })),
    breakdowns: { age_gender: ageGender, country, region },
    pixel: c.pixel_id ? { id: c.pixel_id, last_fired_time: pixel?.last_fired_time ?? null, unavailable: pixel?.is_unavailable ?? null } : null,
    truncated,
  };
}

// Spend per ad (with its ad set and campaign) for a date range: the Buyer quality page's only Meta reads (two).
export async function spendByAd(pool, config, businessId, adAccountId, { since, until }) {
  const c = await connectionFor(pool, businessId, adAccountId);
  if (!c) throw new MetaError('That ad account is not connected to this business.', 404);
  if (c.status !== 'verified') throw new MetaError(`Ad account act_${c.ad_account_id} needs to be reconnected first.`, 409);
  const token = tokenOf(config, c, businessId);
  const act = `act_${c.ad_account_id}`;
  const [acct, ins] = await Promise.all([
    graph(config, token, act, { params: { fields: 'name,currency' } }),
    graph(config, token, `${act}/insights`, { params: { level: 'ad', time_range: { since, until }, fields: 'campaign_id,campaign_name,adset_id,adset_name,ad_id,ad_name,spend', limit: '500' } }),
  ]);
  return {
    account: { id: c.ad_account_id, name: acct.name ?? c.ad_account_name, currency: acct.currency ?? c.currency },
    ads: (ins.data ?? []).map((r) => ({ id: r.ad_id, name: r.ad_name, adset_id: r.adset_id, adset_name: r.adset_name, campaign_id: r.campaign_id, campaign_name: r.campaign_name, spend: Number(r.spend) || 0 })),
    truncated: Boolean(ins.paging?.next),
  };
}

// Meta's own interest targeting options for keywords (Targeting Search: aggregate audience sizes, no personal
// data, free), through THIS business's selected ad account. Returns null when no usable account is connected.
export async function searchInterests(pool, config, businessId, keywords) {
  const c = await connectionFor(pool, businessId);
  if (!c || c.status !== 'verified') return null;
  const token = tokenOf(config, c, businessId);
  const out = [];
  for (const q of [...new Set(keywords.map((k) => String(k).trim()).filter((k) => k.length >= 2))].slice(0, 12)) {
    const r = await graph(config, token, 'search', { params: { type: 'adinterest', q: q.slice(0, 80), limit: '3', locale: 'en_US' } }).catch(() => null);
    out.push({ keyword: q, options: (r?.data ?? []).map((x) => ({ id: String(x.id), name: x.name, audience_lower: x.audience_size_lower_bound ?? null, audience_upper: x.audience_size_upper_bound ?? null, path: Array.isArray(x.path) ? x.path.join(' › ') : null, topic: x.topic ?? null })) });
  }
  return { ad_account_id: c.ad_account_id, checked_at: new Date().toISOString(), keywords: out };
}

// Read-only audience tools for THIS business's selected (or given) ad account: Meta's interest search, its
// behaviour and demographic categories, the account's existing custom/lookalike audiences, and audience-size
// estimates for a targeting spec. Nothing here creates or changes anything in Meta. null when not connected.
export async function audienceAccess(pool, config, businessId, adAccountId = null) {
  const c = await connectionFor(pool, businessId, adAccountId);
  if (!c || c.status !== 'verified') return null;
  if (c.token_expires_at && new Date(c.token_expires_at) <= new Date()) return null;
  const token = tokenOf(config, c, businessId);
  const act = `act_${c.ad_account_id}`;
  let cats = null;
  const size = (x) => ({ lower: x.audience_size_lower_bound ?? null, upper: x.audience_size_upper_bound ?? null });
  return {
    adAccountId: c.ad_account_id, currency: c.currency,
    async interests(q) {
      const r = await graph(config, token, 'search', { params: { type: 'adinterest', q: String(q).slice(0, 80), limit: '5', locale: 'en_US' } });
      return (r.data ?? []).map((x) => ({ kind: 'interest', id: String(x.id), name: x.name, ...size(x), path: Array.isArray(x.path) ? x.path.join(' › ') : null }));
    },
    async categories() {
      if (cats) return cats;
      const get = (cls) => graph(config, token, 'search', { params: { type: 'adTargetingCategory', class: cls, limit: '1000' } })
        .then((r) => (r.data ?? []).map((x) => ({ kind: cls === 'behaviors' ? 'behavior' : 'demographic', id: String(x.id), name: x.name, ...size(x), path: Array.isArray(x.path) ? x.path.join(' › ') : null, type: x.type ?? null })))
        .catch(() => []);
      const [b, d] = await Promise.all([get('behaviors'), get('demographics')]);
      cats = [...b, ...d];
      return cats;
    },
    async customAudiences() {
      const r = await graph(config, token, `${act}/customaudiences`, { params: { fields: 'id,name,subtype,approximate_count_lower_bound,approximate_count_upper_bound,delivery_status,operation_status,time_updated', limit: '100' } });
      return (r.data ?? []).map((x) => ({ id: String(x.id), name: x.name, subtype: x.subtype ?? null, lower: x.approximate_count_lower_bound ?? null, upper: x.approximate_count_upper_bound ?? null,
        ready: (x.operation_status?.code ?? 200) === 200 && (x.delivery_status?.code ?? 200) === 200, status: x.operation_status?.description ?? x.delivery_status?.description ?? null }));
    },
    // Targeting and names of the account's own ad sets (to link buyer quality to the audiences that produced it).
    async adsets(ids) {
      const list = [...new Set(ids.filter((x) => /^\d+$/.test(String(x))))].slice(0, 50);
      if (!list.length) return {};
      const r = await graph(config, token, '', { params: { ids: list.join(','), fields: 'name,targeting' } }).catch(() => ({}));
      return Object.fromEntries(Object.entries(r).map(([id, x]) => [id, { name: x.name, targeting: targetingSummary(x.targeting) }]));
    },
    async estimate(spec) {
      const r = await graph(config, token, `${act}/delivery_estimate`, { params: { optimization_goal: 'REACH', targeting_spec: spec } });
      const d = r.data?.[0] ?? {};
      return { lower: d.estimate_mau_lower_bound ?? null, upper: d.estimate_mau_upper_bound ?? null, ready: d.estimate_ready ?? null };
    },
  };
}

// Campaign names for the analysis scope picker (one read; empty if Meta is unavailable).
export async function listCampaigns(pool, config, businessId, adAccountId) {
  const c = await connectionFor(pool, businessId, adAccountId);
  if (!c || c.status !== 'verified') return [];
  try {
    const r = await graph(config, tokenOf(config, c, businessId), `act_${c.ad_account_id}/campaigns`, { params: { fields: 'id,name,effective_status', limit: '200' } });
    return (r.data ?? []).map((k) => ({ id: k.id, name: k.name, status: k.effective_status }));
  } catch { return []; }
}

// One of THIS business's ad accounts, for the action layer and the WhatsApp audit. Reads any object or edge;
// the only writes allowed through here are a status of PAUSED and a daily_budget (see actions.js), and only
// on objects that Meta reports as belonging to this ad account.
export async function withAccount(pool, config, businessId, adAccountId) {
  const c = await connectionFor(pool, businessId, adAccountId);
  if (!c) throw new MetaError('That ad account is not connected to this business.', 404);
  if (c.status !== 'verified') throw new MetaError(`Ad account act_${c.ad_account_id} needs to be reconnected first.`, 409);
  const token = tokenOf(config, c, businessId);
  return {
    connection: c, act: `act_${c.ad_account_id}`,
    get: (path, params = {}) => graph(config, token, path, { params }),
    update: (objectId, change) => {
      const keys = Object.keys(change);
      const allowed = keys.length === 1 && ((keys[0] === 'status' && change.status === 'PAUSED') || (keys[0] === 'daily_budget' && /^\d+$/.test(String(change.daily_budget))));
      if (!allowed || !/^\d{1,30}$/.test(String(objectId))) throw new MetaError('Skyfly only pauses or sets a daily budget, after approval.', 400);
      return graph(config, token, String(objectId), { method: 'POST', body: change });
    },
  };
}

// ---------- Connection health: what this token can actually do in this account (read-only).
const ACCOUNT_STATUS = { 1: 'active', 2: 'disabled', 3: 'unsettled (payment due)', 7: 'pending risk review', 8: 'pending settlement', 9: 'in grace period', 100: 'pending closure', 101: 'closed', 201: 'any active', 202: 'any closed' };
export const NEEDED_PERMISSIONS = { ads_read: 'read campaigns and results', ads_management: 'create drafts, launch, pause and change budgets', pages_show_list: 'see your Facebook Pages', pages_read_engagement: 'use your Page in ads', business_management: 'access ad accounts owned by a Business Manager' };
export async function connectionHealth(pool, config, businessId, adAccountId) {
  const c = await connectionFor(pool, businessId, adAccountId);
  if (!c) throw new MetaError('That ad account is not connected to this business.', 404);
  let token;
  try { token = tokenOf(config, c, businessId); } catch (err) { return { ok: false, error: err.message }; }
  const out = { checked_at: new Date().toISOString(), ok: true };
  try {
    const perms = await graph(config, token, 'me/permissions', { params: { limit: '100' } }).catch(() => null);
    out.permissions = perms ? Object.fromEntries((perms.data ?? []).map((p) => [p.permission, p.status])) : null; // null: not reported for this kind of token
    const acct = await graph(config, token, `act_${c.ad_account_id}`, { params: { fields: 'name,account_status,disable_reason,currency,timezone_name,amount_spent,spend_cap,min_daily_budget' } });
    out.account = { name: acct.name, status: ACCOUNT_STATUS[acct.account_status] ?? String(acct.account_status), status_code: acct.account_status, disable_reason: acct.disable_reason ?? 0, currency: acct.currency, timezone: acct.timezone_name, spend_cap: acct.spend_cap ? Number(acct.spend_cap) / 100 : null,
      // Meta's smallest daily budget for one ad set in this account (account currency); an ad set below it is refused.
      min_daily_budget: Number(acct.min_daily_budget) > 0 ? Number(acct.min_daily_budget) / 100 : null };
    // Pages first, on their own: reading a Page's Instagram account can need a permission Skyfly does not ask
    // for (instagram_basic), and a refusal there must not hide the Page itself (builds need only the Page).
    const pages = await graph(config, token, `act_${c.ad_account_id}/promote_pages`, { params: { fields: 'id,name', limit: '25' } }).catch((e) => ({ error: e.message }));
    let igByPage = {};
    if (!pages.error && (pages.data ?? []).length) {
      const ig = await graph(config, token, `act_${c.ad_account_id}/promote_pages`, { params: { fields: 'id,instagram_business_account{id,username}', limit: '25' } }).catch(() => null);
      if (ig) igByPage = Object.fromEntries((ig.data ?? []).filter((p) => p.instagram_business_account).map((p) => [p.id, { id: p.instagram_business_account.id, username: p.instagram_business_account.username ?? null }]));
      else out.instagram_unreadable = true;
    }
    out.pages = pages.error ? { error: pages.error } : (pages.data ?? []).map((p) => ({ id: p.id, name: p.name, instagram: igByPage[p.id] ?? null }));
    const px = await graph(config, token, `act_${c.ad_account_id}/adspixels`, { params: { fields: 'id,name,last_fired_time', limit: '25' } }).catch((e) => ({ error: e.message }));
    out.pixels = px.error ? { error: px.error } : (px.data ?? []).map((p) => ({ id: p.id, name: p.name, last_fired_time: p.last_fired_time ?? null }));
    // What Skyfly can do with this connection, worked out from the above.
    const granted = (p) => out.permissions == null ? null : out.permissions[p] === 'granted';
    out.capabilities = {
      read_results: true,
      build_drafts: granted('ads_management') !== false && out.account.status_code === 1 && Array.isArray(out.pages) && out.pages.length > 0,
      launch: granted('ads_management') !== false && out.account.status_code === 1,
      conversion_tracking: Array.isArray(out.pixels) && out.pixels.length > 0,
      instagram: Array.isArray(out.pages) && out.pages.some((p) => p.instagram),
    };
    out.problems = [
      ...(out.account.status_code !== 1 ? [`The ad account is ${out.account.status}: Meta will not deliver ads until this is resolved in Ads Manager.`] : []),
      ...(granted('ads_management') === false ? ['The token lacks ads_management: Skyfly can read results but cannot build drafts, launch or change budgets.'] : []),
      ...(Array.isArray(out.pages) && !out.pages.length ? ['No Facebook Page is available to this ad account: ads cannot be created until a Page is assigned to it.'] : []),
      ...(Array.isArray(out.pixels) && !out.pixels.length ? ['No pixel (dataset) on this ad account: sales campaigns cannot optimise for purchases.'] : []),
    ];
  } catch (err) {
    out.ok = false; out.error = err.message;
    if (err.status === 401) await pool.query("UPDATE ad_connections SET status = 'failed', last_error = $2, updated_at = now() WHERE id = $1", [c.id, err.message]);
  }
  await pool.query('UPDATE ad_connections SET health = $2, health_checked_at = now() WHERE id = $1', [c.id, JSON.stringify(out)]);
  return out;
}

// ---------- Campaign builds. Creates objects ONLY as PAUSED (campaigns, ad sets, ads), plus images and
// creatives (which cannot spend). Activation is a separate call used only by an authorised launch.
const BUILD_EDGES = new Set(['campaigns', 'adsets', 'adimages', 'adcreatives', 'ads']);
// Video files go to Meta's video upload host (graph-video.facebook.com) as a multipart upload; a stand-in Graph
// API (tests) is used as it is.
const videoBase = (config) => config.metaGraphBase.replace('://graph.facebook.com', '://graph-video.facebook.com');
export async function buildAccess(pool, config, businessId, adAccountId) {
  const c = await connectionFor(pool, businessId, adAccountId);
  if (!c) throw new MetaError('That ad account is not connected to this business.', 404);
  if (c.status !== 'verified') throw new MetaError(`Ad account act_${c.ad_account_id} needs to be reconnected first.`, 409);
  const token = tokenOf(config, c, businessId);
  const act = `act_${c.ad_account_id}`;
  return {
    connection: c, act,
    get: (path, params = {}) => graph(config, token, path, { params }),
    create: (edge, body) => {
      if (!BUILD_EDGES.has(edge)) throw new MetaError('Unsupported build step.', 400);
      if (['campaigns', 'adsets', 'ads'].includes(edge) && body.status !== 'PAUSED') throw new MetaError('Skyfly creates campaigns, ad sets and ads only as PAUSED.', 400);
      return graph(config, token, `${act}/${edge}`, { method: 'POST', body });
    },
    // An APPROVED video from the business's own library, uploaded to its own ad account (used by a build only).
    uploadVideo: async (buffer, name) => {
      const url = new URL(`${videoBase(config)}/${act}/advideos`);
      url.searchParams.set('access_token', token);
      const form = new FormData();
      form.set('name', String(name).slice(0, 100));
      form.set('source', new Blob([buffer], { type: 'video/mp4' }), `${String(name).replace(/[^\w.-]/g, '_').slice(0, 60)}.mp4`);
      return metaAnswer(await fetch(url, { method: 'POST', body: form, signal: AbortSignal.timeout(180000) }));
    },
    // Used only by launchBuild() after the owner's explicit authorisation.
    setStatus: (objectId, status) => {
      if (!['ACTIVE', 'PAUSED'].includes(status) || !/^\d{1,30}$/.test(String(objectId))) throw new MetaError('Invalid status change.', 400);
      return graph(config, token, String(objectId), { method: 'POST', body: { status } });
    },
    geo: async (q, country) => {
      const r = await graph(config, token, 'search', { params: { type: 'adgeolocation', q, location_types: ['city'], country_code: country, limit: '5' } });
      return (r.data ?? []).find((x) => x.type === 'city' && (!country || x.country_code === country)) ?? null;
    },
  };
}

// ---------- Ad identity: which Facebook Page, Instagram account and pixel (dataset) of an ad account Skyfly's
// campaigns use. Chosen by the business, checked live against what Meta says THIS account can use.
// The identity a build would use, from the stored choice and the latest health. Errors when a choice made
// earlier is no longer available in the account (never silently falls back to another Page or pixel).
export function resolveIdentity(c, health) {
  const errors = []; const warnings = [];
  const pages = Array.isArray(health?.pages) ? health.pages : [];
  const pixels = Array.isArray(health?.pixels) ? health.pixels : [];
  let page = null;
  if (c?.page_id) {
    page = pages.find((p) => String(p.id) === String(c.page_id)) ?? null;
    if (!page && pages.length) errors.push(`The chosen Facebook Page (${c.page_name || c.page_id}) is no longer available to this ad account: choose another Page in Advertising Settings.`);
  } else if (pages.length) {
    page = pages[0];
    if (pages.length > 1) warnings.push(`No Facebook Page chosen: Skyfly would use ${page.name}. Choose the Page in Advertising Settings.`);
  }
  let pixel = null;
  if (c?.pixel_id) {
    pixel = pixels.find((p) => String(p.id) === String(c.pixel_id)) ?? null;
    if (!pixel && pixels.length) errors.push(`The chosen pixel (${c.pixel_name || c.pixel_id}) is no longer available to this ad account: choose another pixel in Advertising Settings.`);
  } else if (pixels.length) {
    pixel = pixels[0];
    if (pixels.length > 1) warnings.push(`No pixel chosen: Skyfly would use ${pixel.name || pixel.id}. Choose the pixel in Advertising Settings.`);
  }
  let instagram = null;
  if (c?.instagram_id === 'none') instagram = null;
  else if (c?.instagram_id) {
    instagram = page?.instagram && String(page.instagram.id) === String(c.instagram_id) ? page.instagram : null;
    if (!instagram && page) errors.push(`The chosen Instagram account (${c.instagram_username ? `@${c.instagram_username}` : c.instagram_id}) is not linked to the chosen Page: choose again in Advertising Settings.`);
  } else instagram = page?.instagram ?? null;
  return { page, pixel, instagram, errors, warnings };
}

// Saves the business's choice after checking it with Meta (live). Values: an ID Meta lists for this ad account;
// instagramId may also be 'none' (Facebook placements only) or '' (the Page's own Instagram account).
export async function setIdentity(pool, config, businessId, adAccountId, { pageId, pixelId, instagramId }) {
  const c = await connectionFor(pool, businessId, adAccountId);
  if (!c) throw new MetaError('That ad account is not connected to this business.', 404);
  const health = await connectionHealth(pool, config, businessId, c.ad_account_id);
  if (!health.ok) throw new MetaError(`Meta did not answer: ${health.error}`, 409);
  const pages = Array.isArray(health.pages) ? health.pages : [];
  const pixels = Array.isArray(health.pixels) ? health.pixels : [];
  const page = pages.find((p) => String(p.id) === String(pageId ?? ''));
  if (!page) throw new MetaError('Choose one of the Facebook Pages Meta lists for this ad account.', 400);
  const pixel = pixelId ? pixels.find((p) => String(p.id) === String(pixelId)) : null;
  if (pixelId && !pixel) throw new MetaError('Choose one of the pixels (datasets) Meta lists for this ad account.', 400);
  const ig = String(instagramId ?? '');
  if (ig && ig !== 'none' && String(page.instagram?.id ?? '') !== ig) throw new MetaError('That Instagram account is not linked to the chosen Facebook Page.', 400);
  await pool.query(
    `UPDATE ad_connections SET page_id = $3, page_name = $4, pixel_id = $5, pixel_name = $6, instagram_id = $7, instagram_username = $8, identity_chosen_at = now(), updated_at = now()
      WHERE business_id = $1 AND ad_account_id = $2`,
    [businessId, c.ad_account_id, page.id, page.name ?? null, pixel?.id ?? null, pixel?.name ?? null, ig || null, ig && ig !== 'none' ? page.instagram?.username ?? null : null]);
  return { page, pixel, instagram: ig === 'none' ? null : page.instagram ?? null };
}
