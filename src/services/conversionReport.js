// Conversion tracking report for ONE landing page (e.g. Larose "UK Advertising → Conversion Tracking"): which
// tracking IDs the page sends to, their Pixel / Conversions API health, Skyfly's own order figures, and Meta's own
// event counts when the business's Meta connection can read the dataset. Skyfly's figures and Meta-reported figures
// are always kept apart (`skyfly` vs `meta`). Read-only: nothing is sent to Meta and nothing is changed.
// Never returns an access token.
import { pagePixels, trackingStatus, tracksPage } from './pixels.js';
import { withAccount } from './metaAds.js';

const DAYS = [7, 28];
export const MARKETS = { GBP: 'UK Advertising', NGN: 'Nigeria Advertising', USD: 'US Advertising' };
export const marketOf = (currency) => MARKETS[currency] ?? (currency ? `${currency} Advertising` : 'Advertising');
const META_EVENTS = ['PageView', 'ViewContent', 'AddToCart', 'InitiateCheckout', 'Purchase'];

// Business pages grouped by market (page currency, else the business's).
export async function pagesByMarket(pool, business) {
  const { rows } = await pool.query(
    `SELECT id, name, slug, status, coalesce(currency, $2) AS currency FROM landing_pages
      WHERE business_id = $1 AND status <> 'archived' ORDER BY name`, [business.id, business.currency]);
  const out = new Map();
  for (const p of rows) {
    const k = marketOf(p.currency);
    if (!out.has(k)) out.set(k, []);
    out.get(k).push(p);
  }
  return [...out.entries()].map(([market, pages]) => ({ market, pages }));
}

// Meta's own counts for a dataset, through any of the business's verified ad-account connections that can read it.
// Returns { ok, events: {PageView: n, …}, last_fired_time, server_last_fired_time } or { ok: false, reason }.
export async function metaDatasetFigures(pool, config, businessId, datasetId, days) {
  const { rows } = await pool.query("SELECT ad_account_id FROM ad_connections WHERE business_id = $1 AND status = 'verified' ORDER BY selected DESC, created_at", [businessId]);
  if (!rows.length) return { ok: false, reason: 'No Meta ad account is connected to this business in Skyfly (AI Media Buyer → Connect). Connect the UK ad account to see Meta\'s own counts here.' };
  const since = Math.floor(Date.now() / 1000) - days * 86400;
  let last = null;
  for (const r of rows) {
    try {
      const a = await withAccount(pool, config, businessId, r.ad_account_id);
      const info = await a.get(String(datasetId), { fields: 'id,name,last_fired_time' });
      const stats = await a.get(`${datasetId}/stats`, { aggregation: 'event', start_time: String(since) });
      const events = Object.fromEntries(META_EVENTS.map((e) => [e, 0]));
      for (const bucket of stats.data ?? []) for (const d of bucket.data ?? []) if (d.value in events) events[d.value] += Number(d.count) || 0;
      return { ok: true, via: `act_${r.ad_account_id}`, name: info.name ?? null, last_fired_time: info.last_fired_time ?? null, events };
    } catch (err) { last = err.message; }
  }
  return { ok: false, reason: `None of the connected ad accounts can read dataset ${datasetId} (${String(last).slice(0, 200)}). Connect the UK ad account, or give the connected token access to the dataset in Business Settings.` };
}

export async function pageReport(pool, config, business, pageId, { days = 28, withMeta = true } = {}) {
  days = DAYS.includes(Number(days)) ? Number(days) : 28;
  const { rows: [page] } = await pool.query(
    `SELECT id, name, slug, status, purchase_on_payment, pixel_allowlist, coalesce(currency, $3) AS currency
       FROM landing_pages WHERE id = $1 AND business_id = $2`, [pageId, business.id, business.currency]);
  if (!page) return null;
  const pixels = (await pagePixels(pool, business.id, page.id, config)).filter((p) => p.platform === 'meta' && p.id != null);
  // Other pages each ID also sends to, with their market: shows where UK and other markets would mix.
  const { rows: shared } = await pool.query(
    `SELECT tp.id AS pixel_row, lp.id, lp.name, coalesce(lp.currency, $3) AS currency FROM tracking_pixels tp
       JOIN landing_pages lp ON lp.business_id = tp.business_id AND lp.id <> $2 AND lp.status <> 'archived'
      WHERE tp.business_id = $1 AND tp.platform = 'meta' AND ${tracksPage('tp', 'lp.id')}`, [business.id, page.id, business.currency]);
  const since = `now() - interval '${days} days'`;
  const [{ rows: [orders] }, { rows: events }, { rows: [checkouts] }] = await Promise.all([
    pool.query(
      `SELECT count(*)::int AS saved,
              count(*) FILTER (WHERE payment_status = 'paid')::int AS paid,
              coalesce(sum(total_minor) FILTER (WHERE payment_status = 'paid' AND currency = $3), 0)::bigint AS paid_minor,
              count(*) FILTER (WHERE payment_status = 'paid' AND currency IS DISTINCT FROM $3)::int AS paid_other_currency
         FROM orders WHERE business_id = $1 AND landing_page_id = $2 AND NOT is_test AND created_at >= ${since}`,
      [business.id, page.id, page.currency]),
    pool.query(
      `SELECT ce.pixel_id, ce.status, ce.test_mode, count(*)::int AS n, max(ce.sent_at) AS last_sent,
              count(*) - count(DISTINCT ce.event_id) AS duplicate_ids
         FROM conversion_events ce JOIN orders o ON o.id = ce.order_id
        WHERE o.business_id = $1 AND o.landing_page_id = $2 AND ce.provider = 'meta' AND ce.event_name LIKE 'Purchase%' AND ce.created_at >= ${since}
        GROUP BY ce.pixel_id, ce.status, ce.test_mode`, [business.id, page.id]),
    pool.query(`SELECT count(*)::int AS started FROM checkout_sessions WHERE business_id = $1 AND landing_page_id = $2 AND NOT is_test AND started_at >= ${since}`, [business.id, page.id]),
  ]);
  const list = [];
  for (const p of pixels) {
    const ev = events.filter((e) => e.pixel_id === p.pixel_id && !e.test_mode);
    const sum = (s) => ev.filter((e) => e.status === s).reduce((a, e) => a + e.n, 0);
    const others = shared.filter((s) => s.pixel_row === p.id);
    const status = trackingStatus({ ...p, page_count: 1, live_pages: page.status === 'active' ? 1 : 0 });
    list.push({
      row: p.id, name: p.name, pixel_id: p.pixel_id, enabled: p.enabled, events: p.events,
      own: !p.all_pages && !others.length, all_pages: p.all_pages,
      browser: { seen_at: p.browser_seen_at, page: p.browser_seen_page, verified_at: p.browser_verified_at, status },
      capi: {
        configured: Boolean(p.server_purchase && p.access_token_enc), token_saved: Boolean(p.access_token_enc), purchase_on: p.events.includes('Purchase') ? 'paid' : 'off',
        test_event_at: p.test_event_at, verified_at: p.server_verified_at, failed_at: p.verification_failed_at ?? null, error: p.verification_error ?? null,
        sent: sum('sent'), failed: sum('failed'), pending: sum('pending'), duplicate_ids: ev.reduce((a, e) => a + Number(e.duplicate_ids), 0),
        last_sent: ev.map((e) => e.last_sent).filter(Boolean).sort().at(-1) ?? null,
      },
      other_pages: others.map((o) => ({ id: o.id, name: o.name, market: marketOf(o.currency) })),
      mixes_markets: others.some((o) => o.currency !== page.currency),
      meta: null,
    });
  }
  if (withMeta) {
    await Promise.all(list.map(async (x) => { x.meta = await metaDatasetFigures(pool, config, business.id, x.pixel_id, days).catch((e) => ({ ok: false, reason: e.message })); }));
  }
  return {
    page, market: marketOf(page.currency), days,
    skyfly: {
      orders_saved: orders.saved, purchases_paid: orders.paid, revenue_minor: Number(orders.paid_minor), revenue_currency: page.currency,
      paid_other_currency: orders.paid_other_currency, checkouts_started: checkouts.started,
    },
    pixels: list,
  };
}
