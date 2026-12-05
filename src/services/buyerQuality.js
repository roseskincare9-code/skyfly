// Buyer quality: which campaigns, ad sets and ads brought REAL buyers (delivered orders, repeat customers,
// revenue, cost per delivered customer), not just clicks or leads. Built from this business's own Skyfly
// orders (read only: nothing here writes to orders) plus, when given, Meta spend for the same dates.
//
// How an order is tied to an ad, strongest evidence first:
//   ad        utm_content is a Meta ad ID (the tags Skyfly puts on every ad it builds: see URL_TAGS)
//   adset     utm_term is a Meta ad set ID
//   campaign  utm_campaign is a Meta campaign ID, or exactly a campaign's name (tags owners often add by hand)
//   meta      clearly came from Facebook/Instagram (click ID or source) but no ad tag: the ad is unknown
//   manual    entered by the team (WhatsApp, phone): Skyfly cannot tell which ad it came from
//   unknown   no advertising evidence at all
// Tags are read from the order's UTM fields and, for older orders, from the landing-page address saved with
// the order. Nothing is guessed: an order without an ID or an exact name match is never given to an ad.

// Meta fills these placeholders in when someone clicks the ad (dynamic URL parameters).
export const URL_TAGS = 'utm_source=facebook&utm_medium=paid_social&utm_campaign={{campaign.id}}&utm_term={{adset.id}}&utm_content={{ad.id}}&sky_src={{site_source_name}}&sky_pl={{placement}}';

export const LEVELS = {
  ad: 'Tied to an ad',
  adset: 'Tied to an ad set (ad unknown)',
  campaign: 'Tied to a campaign (ad set and ad unknown)',
  meta: 'From Facebook/Instagram, but the ad is unknown (no ad tag)',
  manual: 'Entered by the team (WhatsApp/phone): ad unknown',
  unknown: 'No advertising evidence (direct, other sites or untagged)',
};
const META_SOURCE = /^(facebook|fb|ig|instagram|meta|messenger|msg|an|audience_network|facebook_ads|fb_ads|paid_social)$/i;
const META_REFERRER = /(^|\.)(facebook|instagram|messenger)\.com$|^(l|lm|m)\.facebook\.com$|^fb\.me$/i;
const isId = (v) => /^\d{6,25}$/.test(String(v ?? '').trim());

// The tags of one order: its UTM fields, falling back to the query string of the landing page it came from.
function tagsOf(o) {
  let q = null;
  try { q = o.source_url ? new URL(o.source_url).searchParams : null; } catch { q = null; }
  const pick = (k) => { const v = o[k] ?? q?.get(k) ?? null; return v == null ? null : String(v).trim() || null; };
  return { source: pick('utm_source'), medium: pick('utm_medium'), campaign: pick('utm_campaign'), term: pick('utm_term'), content: pick('utm_content'), fbclid: q?.get('fbclid') ?? null, src: q?.get('sky_src') ?? null };
}

// Normalises Meta data (from analysisData or spendByAd) into lookups of names, parents and spend.
export function metaIndex(meta) {
  if (!meta) return null;
  const sum = (list, key) => list.reduce((m, x) => { if (x[key]) m[x[key]] = (m[x[key]] ?? 0) + (x.spend ?? 0); return m; }, {});
  const spendOf = (x) => Number(x.spend ?? x.metrics?.spend ?? 0) || 0;
  const ads = (meta.ads ?? []).map((a) => ({ id: String(a.id), name: a.name ?? null, adset_id: a.adset_id ? String(a.adset_id) : null, campaign_id: a.campaign_id ? String(a.campaign_id) : null, spend: spendOf(a) }));
  const adsets = (meta.adsets ?? []).map((s) => ({ id: String(s.id), name: s.name ?? null, campaign_id: s.campaign_id ? String(s.campaign_id) : null, spend: spendOf(s) }));
  const campaigns = (meta.campaigns ?? []).map((c) => ({ id: String(c.id), name: c.name ?? null, spend: spendOf(c) }));
  // Spend-only data (spendByAd) lists ads with their parents' names: build the parent rows from them.
  const sAd = sum(ads, 'adset_id'); const cAd = sum(ads, 'campaign_id');
  for (const a of meta.ads ?? []) {
    if (a.adset_id && !adsets.some((s) => s.id === String(a.adset_id))) adsets.push({ id: String(a.adset_id), name: a.adset_name ?? null, campaign_id: a.campaign_id ? String(a.campaign_id) : null, spend: sAd[a.adset_id] ?? 0 });
    if (a.campaign_id && !campaigns.some((c) => c.id === String(a.campaign_id))) campaigns.push({ id: String(a.campaign_id), name: a.campaign_name ?? null, spend: cAd[a.campaign_id] ?? 0 });
  }
  const map = (l) => new Map(l.map((x) => [x.id, x]));
  const byName = new Map();
  for (const c of campaigns) if (c.name) { const k = c.name.trim().toLowerCase(); byName.set(k, byName.has(k) ? null : c.id); } // ambiguous names match nothing
  return { currency: meta.account?.currency ?? meta.currency ?? null, ads: map(ads), adsets: map(adsets), campaigns: map(campaigns), campaignByName: byName };
}

// Where one order came from (see the header). Pure: the same order always gets the same answer.
export function attribute(o, idx = null) {
  const t = tagsOf(o);
  const out = (level, ids = {}) => ({ level, campaign_id: ids.campaign_id ?? null, adset_id: ids.adset_id ?? null, ad_id: ids.ad_id ?? null, platform: t.src ?? null });
  if (isId(t.content)) {
    const ad = idx?.ads.get(t.content);
    return out('ad', { ad_id: t.content, adset_id: ad?.adset_id ?? (isId(t.term) ? t.term : null), campaign_id: ad?.campaign_id ?? (isId(t.campaign) ? t.campaign : null) });
  }
  if (isId(t.term)) {
    const s = idx?.adsets.get(t.term);
    return out('adset', { adset_id: t.term, campaign_id: s?.campaign_id ?? (isId(t.campaign) ? t.campaign : null) });
  }
  if (isId(t.campaign)) return out('campaign', { campaign_id: t.campaign });
  if (t.campaign && idx) { const id = idx.campaignByName.get(t.campaign.toLowerCase()); if (id) return out('campaign', { campaign_id: id }); }
  let ref = null; try { ref = o.referrer ? new URL(o.referrer).hostname : null; } catch { ref = null; }
  if (o.fbc || t.fbclid || (t.source && META_SOURCE.test(t.source)) || (ref && META_REFERRER.test(ref))) return out('meta');
  if (o.source === 'manual') return out('manual');
  return out('unknown');
}

const blank = () => ({ orders: 0, delivered: 0, cancelled: 0, returned: 0, open: 0, revenue: {}, ordered_value: {}, customers: new Set(), delivered_customers: new Set(), repeat_customers: new Set() });
function add(row, o, repeaters) {
  row.orders += 1;
  const k = { delivered: 'delivered', cancelled: 'cancelled', returned: 'returned' }[o.status] ?? 'open';
  row[k] += 1;
  const amt = Number(o.total_minor) / 100;
  if (o.status !== 'cancelled' && o.status !== 'returned') row.ordered_value[o.currency] = (row.ordered_value[o.currency] ?? 0) + amt;
  row.customers.add(o.phone);
  if (o.status === 'delivered') {
    row.revenue[o.currency] = (row.revenue[o.currency] ?? 0) + amt;
    row.delivered_customers.add(o.phone);
    if (repeaters.has(o.phone)) row.repeat_customers.add(o.phone);
  }
}
const round = (v) => (v == null ? null : Math.round(v * 100) / 100);
const roundMap = (m) => Object.fromEntries(Object.entries(m).map(([c, v]) => [c, round(v)]));
function finish(row, spend, currency) {
  const delivered = row.delivered_customers.size;
  const closed = row.delivered + row.cancelled + row.returned;
  const rev = currency ? row.revenue[currency] ?? 0 : null;
  const otherCurrency = Object.keys(row.revenue).some((c) => c !== currency);
  return {
    orders: row.orders, delivered: row.delivered, cancelled: row.cancelled, returned: row.returned, open: row.open,
    delivery_rate: closed ? round(row.delivered / closed) : null, // delivered out of orders that are finished (not still open)
    customers: row.customers.size, delivered_customers: delivered, repeat_customers: row.repeat_customers.size,
    revenue: roundMap(row.revenue), ordered_value: roundMap(row.ordered_value),
    spend: spend == null ? null : round(spend),
    cost_per_order: spend != null && row.orders ? round(spend / row.orders) : null,
    cost_per_delivered_customer: spend != null && delivered ? round(spend / delivered) : null,
    // Return on spend from delivered revenue only, and only when the revenue is in the ad account's currency.
    delivered_roas: spend && currency && !otherCurrency && rev ? round(rev / spend) : null,
  };
}

// The report for one business and date range (UTC dates, inclusive). `meta` is optional (analysisData or
// spendByAd output for one of THIS business's own ad accounts); without it the report has no spend.
export async function buyerQuality(pool, businessId, { since, until, meta = null, metaError = null }) {
  const [{ rows: orders }, { rows: rep }] = await Promise.all([
    pool.query(`SELECT id, status, currency, total_minor, phone, source, fbc, referrer, source_url, utm_source, utm_medium, utm_campaign, utm_content, utm_term, created_at
      FROM orders WHERE business_id = $1 AND NOT is_test AND created_at::date BETWEEN $2::date AND $3::date ORDER BY id`, [businessId, since, until]),
    // Repeat customer: a phone number with 2 or more delivered orders in this business, up to the end date.
    pool.query(`SELECT phone FROM orders WHERE business_id = $1 AND NOT is_test AND status = 'delivered' AND created_at::date <= $2::date
      GROUP BY phone HAVING count(*) >= 2`, [businessId, until]),
  ]);
  const repeaters = new Set(rep.map((r) => r.phone));
  const idx = metaIndex(meta);
  const total = blank(); const fromMeta = blank();
  const levels = Object.fromEntries(Object.keys(LEVELS).map((k) => [k, 0]));
  const rows = { campaign: new Map(), adset: new Map(), ad: new Map() };
  const rowOf = (level, id) => { if (!rows[level].has(id)) rows[level].set(id, blank()); return rows[level].get(id); };
  for (const o of orders) {
    const a = attribute(o, idx);
    levels[a.level] += 1;
    add(total, o, repeaters);
    if (['ad', 'adset', 'campaign', 'meta'].includes(a.level)) add(fromMeta, o, repeaters);
    if (a.ad_id) add(rowOf('ad', a.ad_id), o, repeaters);
    if (a.adset_id) add(rowOf('adset', a.adset_id), o, repeaters);
    if (a.campaign_id) add(rowOf('campaign', a.campaign_id), o, repeaters);
  }
  // Every ad, ad set and campaign that SPENT money appears, even with no buyers (spend without buyers matters).
  if (idx) for (const level of ['campaign', 'adset', 'ad']) for (const [id, x] of idx[`${level}s`]) if (x.spend > 0) rowOf(level, id);
  const cur = idx?.currency ?? null;
  const out = (level) => [...rows[level]].map(([id, r]) => {
    const m = idx?.[`${level}s`].get(id) ?? null;
    return { level, id, name: m?.name ?? null, campaign_id: m?.campaign_id ?? null, adset_id: m?.adset_id ?? null, ...finish(r, idx ? m?.spend ?? 0 : null, cur) };
  }).sort((x, y) => (y.delivered_customers - x.delivered_customers) || ((y.spend ?? 0) - (x.spend ?? 0)) || (y.orders - x.orders));
  const spend = idx ? [...idx.campaigns.values()].reduce((s, c) => s + c.spend, 0) : null;
  const tagged = levels.ad + levels.adset + levels.campaign;
  const notes = [
    'Real, non-test Skyfly orders by order date (UTC). Revenue counts DELIVERED orders only, per currency (never added across currencies).',
    'Repeat customer: the same phone number has 2 or more delivered orders with this business.',
    `${orders.length - tagged} of ${orders.length} order(s) cannot be tied to a specific campaign, ad set or ad (no ad tag). Ads built by Skyfly carry tags from now on; older and hand-made ads only if they used UTM tags.`,
    ...(idx ? [`Spend is from Meta for the same dates in ${cur}. Cost per delivered customer = spend ÷ delivered customers tied to that row.`] : ['No Meta spend in this view, so costs are not shown.']),
    ...(metaError ? [`Meta spend could not be read: ${metaError}`] : []),
    ...(meta?.truncated ? ['Very large account: Meta returned only the first page of ads, so some spend may be missing.'] : []),
  ];
  return {
    window: { since, until }, currency: cur,
    totals: finish(total, null, null),
    from_meta: { ...finish(fromMeta, spend, cur), note: 'Orders with any Facebook/Instagram evidence (tagged or not), against all Meta spend.' },
    attribution: Object.entries(LEVELS).map(([level, label]) => ({ level, label, orders: levels[level] })),
    campaigns: out('campaign'), adsets: out('adset'), ads: out('ad'),
    notes,
  };
}

// A compact version for the AI (Cloudy, the analysis engines and the plan writer): no phone numbers, no
// order IDs; only counts, money and the IDs/names of this business's own campaigns, ad sets and ads.
export function buyerQualityForAI(r, limit = 15) {
  const slim = (x) => Object.fromEntries(Object.entries(x).filter(([k, v]) => v != null && !(typeof v === 'object' && !Object.keys(v).length) && k !== 'level' && k !== 'ordered_value'));
  return {
    what_this_is: 'Actual buyers from this business\'s own Skyfly orders, tied to its Meta campaigns/ad sets/ads where tags allow. Judge audiences and ads by delivered customers, cost per delivered customer, delivery rate (cancelled/returned orders are not buyers) and repeat customers, not by clicks or cheap leads. Never assume an untagged order came from a particular ad.',
    dates: `${r.window.since} to ${r.window.until}`, currency_of_spend: r.currency,
    totals: slim(r.totals), from_meta: slim(r.from_meta), attribution: r.attribution.filter((a) => a.orders),
    campaigns: r.campaigns.slice(0, limit).map(slim), adsets: r.adsets.slice(0, limit).map(slim), ads: r.ads.slice(0, limit).map(slim),
    notes: r.notes,
  };
}

// UTC date n days before today, YYYY-MM-DD.
export const daysAgo = (n) => new Date(Date.now() - n * 86400000).toISOString().slice(0, 10);
