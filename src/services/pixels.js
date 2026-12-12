// Tracking & Pixels: any number of tracking IDs per business and platform (Meta, TikTok, X), each
// assigned to all of the business's landing pages or to chosen ones (tracking_pixels,
// tracking_pixel_pages). The browser gets only enabled IDs for its page, without secrets; the
// server sends Purchase (Meta Conversions API, TikTok Events API) once per order and ID, when the
// order is saved or marked Paid (per ID); test orders go only to Test events.
import { createHash } from 'node:crypto';
import { CREDENTIALS, openCredential } from '../lib/credentials.js';

export const PLATFORMS = ['meta', 'tiktok', 'x'];
export const PLATFORM_LABELS = { meta: 'Meta (Facebook & Instagram)', tiktok: 'TikTok', x: 'X (Twitter)' };
export const SHORT_LABELS = { meta: 'Meta', tiktok: 'TikTok', x: 'X' };
// Platforms Skyfly can send server-side Purchase to (X's Conversions API needs an X developer app: not supported).
export const PROVIDERS = ['meta', 'tiktok'];
// Skyfly's events. Purchase (browser) fires once per order, only after Skyfly has saved it (never for test orders).
export const EVENTS = ['PageView', 'ViewContent', 'AddToCart', 'InitiateCheckout', 'Lead', 'Purchase'];
export const BROWSER_EVENTS = EVENTS;
// With Purchase on, Purchase means "order saved"; otherwise (Meta/TikTok server) it means "marked Paid".
export const purchaseOnSave = (s) => Array.isArray(s?.events) && s.events.includes('Purchase');
export const PIXEL_ID_RULES = {
  meta: { re: /^\d{10,20}$/, hint: 'a number of 10–20 digits, e.g. 123456789012345' },
  tiktok: { re: /^[A-Z0-9]{10,40}$/, hint: '10–40 letters and digits, e.g. C4ABCDEFGH1234567890' },
  x: { re: /^[a-z0-9]{4,12}$/, hint: '4–12 letters and digits, e.g. o1abc (from twq(\'config\', \'o1abc\'))' },
};
export const normalizePixelId = (platform, raw) => {
  const v = String(raw ?? '').replace(/\s/g, '');
  return platform === 'tiktok' ? v.toUpperCase() : platform === 'x' ? v.toLowerCase() : v;
};
// X: each conversion event has its own event ID from X Events Manager (the part after the pixel ID
// in tw-<pixel>-<event>). PageView needs none: twq('config', pixel) records the page view.
export const X_EVENT_RE = /^[a-z0-9]{4,12}$/;
export const X_EVENTS = ['ViewContent', 'InitiateCheckout', 'Lead', 'Purchase'];
// TikTok's name for a completed purchase: CompletePayment (long-standing) or Purchase (newer accounts).
export const TIKTOK_PURCHASE_EVENTS = ['CompletePayment', 'Purchase'];
export const tiktokPurchaseEvent = (s, config = null) => (TIKTOK_PURCHASE_EVENTS.includes(s?.settings?.purchaseEvent) ? s.settings.purchaseEvent : (config?.tiktokPurchaseEvent || 'CompletePayment'));

// Skyfly's own pixel, for the businesses named in config.skyflyPixel.businesses only (used when such a
// business has no Meta pixel of its own on the page). Lives in the server config; nothing is stored.
export async function platformPixel(pool, config, businessId) {
  const p = config?.skyflyPixel;
  if (!p?.id || !PIXEL_ID_RULES.meta.re.test(p.id) || !p.businesses?.length) return null;
  const { rows: [b] } = await pool.query('SELECT slug FROM businesses WHERE id = $1', [businessId]);
  if (!b || !p.businesses.includes(b.slug)) return null;
  // Its token stays in the server config (it is never stored or encrypted per business): deliver() reads it there.
  const hasToken = Boolean(p.accessToken);
  return {
    id: null, platform: 'meta', provider: 'meta', skyfly: true, name: 'Skyfly pixel', enabled: true, pixel_id: p.id, events: [...EVENTS], settings: {},
    server_purchase: hasToken, access_token_enc: hasToken ? 'server-config' : null, test_event_code: p.testEventCode,
  };
}

// SQL: tracking ID `tp` tracks page `page` (an expression): it is on all of its business's pages or assigned
// to that page, and the page is not limited to other IDs (landing_pages.pixel_allowlist; NULL = no limit).
export const tracksPage = (tp, page) => `(${tp}.all_pages OR EXISTS (SELECT 1 FROM tracking_pixel_pages pp WHERE pp.tracking_pixel_id = ${tp}.id AND pp.landing_page_id = ${page}))
        AND NOT EXISTS (SELECT 1 FROM landing_pages lpa WHERE lpa.id = ${page} AND lpa.pixel_allowlist IS NOT NULL AND NOT (${tp}.id = ANY(lpa.pixel_allowlist)))`;

// Every tracking ID of the business that tracks this page (on all pages, or assigned to it), in the
// order they were added. Only IDs of the page's own business are ever returned.
export async function pagePixels(pool, businessId, landingPageId, config = null) {
  // A page of another business never gets this business's tracking IDs (defence in depth: callers already pass
  // the page's own business).
  if (landingPageId) {
    const { rowCount } = await pool.query('SELECT 1 FROM landing_pages WHERE id = $1 AND business_id = $2', [landingPageId, businessId]);
    if (!rowCount) return [];
  }
  const { rows } = await pool.query(
    `SELECT tp.*, tp.platform AS provider FROM tracking_pixels tp
      WHERE tp.business_id = $1
        AND ${tracksPage('tp', '$2')}
      ORDER BY tp.id`, [businessId, landingPageId ?? 0]);
  // Skyfly's own pixel stands in only where the page is not limited to chosen tracking IDs.
  const { rows: [scope] } = landingPageId ? await pool.query('SELECT pixel_allowlist FROM landing_pages WHERE id = $1 AND business_id = $2', [landingPageId, businessId]) : { rows: [] };
  if (config && !scope?.pixel_allowlist && !rows.some((r) => r.platform === 'meta')) {
    const own = await platformPixel(pool, config, businessId);
    if (own) rows.push(own);
  }
  // A page paid elsewhere (purchase_on_payment): Purchase is never counted at save on it, by any tracking ID,
  // so its orders count only once marked Paid (server-side) and the browser never sends Purchase.
  const { rows: [page] } = landingPageId ? await pool.query('SELECT purchase_on_payment FROM landing_pages WHERE id = $1 AND business_id = $2', [landingPageId, businessId]) : { rows: [] };
  if (page?.purchase_on_payment) return rows.map((r) => ({ ...r, events: (r.events ?? []).filter((e) => e !== 'Purchase') }));
  return rows;
}

// What the browser needs: enabled IDs with valid IDs and their events. No tokens, no settings beyond
// the event names and X event IDs (both public: they are in the page's tracking calls anyway).
export async function browserConfig(pool, page, config = null) {
  const pixels = [];
  for (const s of await pagePixels(pool, page.business_id, page.id, config)) {
    if (!s.enabled || !PIXEL_ID_RULES[s.platform]?.re.test(s.pixel_id)) continue;
    const p = { provider: s.platform, id: s.pixel_id, events: s.events.filter((e) => EVENTS.includes(e)) };
    if (s.platform === 'tiktok') p.purchaseEvent = tiktokPurchaseEvent(s, config);
    if (s.platform === 'x') {
      p.eventIds = Object.fromEntries(X_EVENTS.filter((e) => X_EVENT_RE.test(s.settings?.eventIds?.[e] ?? '')).map((e) => [e, s.settings.eventIds[e]]));
    }
    pixels.push(p);
  }
  return { page: page.slug, pixels };
}

// A published page reports which tracking IDs' scripts loaded (the "Browser tag loaded" status).
// Only IDs of that page's business that track that page are updated, at most every 10 minutes.
export async function markBrowserSeen(pool, page, reported) {
  const ids = (Array.isArray(reported) ? reported : []).slice(0, 200)
    .filter((r) => PLATFORMS.includes(r?.provider) && typeof r.id === 'string' && r.id.length <= 40);
  if (!ids.length) return 0;
  const { rowCount } = await pool.query(
    `UPDATE tracking_pixels tp SET browser_seen_at = now(), browser_seen_page = $3
      WHERE tp.business_id = $1 AND tp.enabled
        AND (tp.platform, tp.pixel_id) IN (SELECT * FROM unnest($4::text[], $5::text[]))
        AND ${tracksPage('tp', '$2')}
        AND (tp.browser_seen_at IS NULL OR tp.browser_seen_at < now() - interval '10 minutes')`,
    [page.business_id, page.id, page.slug, ids.map((r) => r.provider), ids.map((r) => r.id)]);
  return rowCount;
}

const sha256 = (v) => createHash('sha256').update(v).digest('hex');

function metaPayload(order, items, eventId, testCode) {
  const userData = {
    ph: [sha256(order.phone.replace(/\D/g, ''))],
    country: [sha256('ng')],
  };
  if (order.email) userData.em = [sha256(order.email.trim().toLowerCase())];
  const first = order.customer_name.trim().split(/\s+/)[0]?.toLowerCase();
  if (first) userData.fn = [sha256(first)];
  if (order.client_ip) userData.client_ip_address = order.client_ip;
  if (order.user_agent) userData.client_user_agent = order.user_agent;
  if (order.fbp) userData.fbp = order.fbp;
  if (order.fbc) userData.fbc = order.fbc;
  const event = {
    event_name: 'Purchase',
    event_time: Math.floor(Date.now() / 1000),
    event_id: eventId,
    action_source: order.source_url ? 'website' : 'system_generated',
    user_data: userData,
    custom_data: {
      currency: order.currency,
      value: order.total_minor / 100,
      order_id: order.reference,
      content_type: 'product',
      contents: items.map((i) => ({ id: i.product_code, quantity: i.quantity, item_price: i.unit_price_minor / 100 })),
    },
  };
  if (order.source_url) event.event_source_url = order.source_url;
  return { data: [event], ...(testCode ? { test_event_code: testCode } : {}) };
}

function tiktokPayload(order, items, eventId, pixelId, eventName, testCode) {
  const user = { phone: sha256(order.phone) };
  if (order.email) user.email = sha256(order.email.trim().toLowerCase());
  if (order.client_ip) user.ip = order.client_ip;
  if (order.user_agent) user.user_agent = order.user_agent;
  if (order.ttp) user.ttp = order.ttp;
  if (order.ttclid) user.ttclid = order.ttclid;
  return {
    event_source: 'web',
    event_source_id: pixelId,
    ...(testCode ? { test_event_code: testCode } : {}),
    data: [{
      event: eventName,
      event_time: Math.floor(Date.now() / 1000),
      event_id: eventId,
      user,
      properties: {
        currency: order.currency,
        value: order.total_minor / 100,
        order_id: order.reference,
        content_type: 'product',
        contents: items.map((i) => ({ content_id: i.product_code, content_name: i.product_name, quantity: i.quantity, price: i.unit_price_minor / 100 })),
      },
      ...(order.source_url ? { page: { url: order.source_url } } : {}),
    }],
  };
}

async function post(url, headers, body) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(8000),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: res.status, json, text: text.slice(0, 500) };
}

// An error text from the platform (or the network) never keeps the access token: it is stored on
// the order and shown in the dashboard.
export function scrubToken(text, token) {
  let out = String(text ?? '');
  if (token) for (const t of new Set([token, encodeURIComponent(token)])) out = out.split(t).join('[access token]');
  return out.slice(0, 500);
}

// Sends one Purchase to one provider. Returns { ok, status, error }.
// businessId: the business the event belongs to (the order's, or the signed-in business for a test): the token
// opens only if it was saved for that business, this platform and this tracking ID's credential record.
async function deliver(config, provider, settings, order, items, eventId, { test = false, businessId } = {}) {
  let token;
  try {
    token = settings.skyfly ? config.skyflyPixel?.accessToken : openCredential(config, CREDENTIALS.tracking_access_token, settings, { businessId });
  } catch { token = null; }
  if (!token) return { ok: false, status: null, error: 'The saved access token can\'t be used. Enter it again.' };
  const result = await send(config, provider, settings, token, order, items, eventId, test);
  return result.error ? { ...result, error: scrubToken(result.error, token) } : result;
}

async function send(config, provider, settings, token, order, items, eventId, test) {
  const testCode = test ? settings.test_event_code : null;
  try {
    if (provider === 'meta') {
      const r = await post(`${config.metaGraphBase}/${settings.pixel_id}/events?access_token=${encodeURIComponent(token)}`, {},
        metaPayload(order, items, eventId, testCode));
      const ok = r.status === 200 && r.json?.events_received >= 1;
      return { ok, status: r.status, error: ok ? null : (r.json?.error?.message || r.text) };
    }
    const r = await post(`${config.tiktokApiBase}/event/track/`, { 'Access-Token': token },
      tiktokPayload(order, items, eventId, settings.pixel_id, tiktokPurchaseEvent(settings, config), testCode));
    const ok = r.status === 200 && r.json?.code === 0;
    return { ok, status: r.status, error: ok ? null : (r.json?.message || r.text) };
  } catch (err) {
    return { ok: false, status: null, error: err.name === 'TimeoutError' ? 'Timed out' : err.message };
  }
}

async function loadOrder(pool, orderId) {
  const { rows: [order] } = await pool.query('SELECT * FROM orders WHERE id = $1', [orderId]);
  const { rows: items } = await pool.query('SELECT * FROM order_items WHERE order_id = $1 ORDER BY id', [orderId]);
  return { order, items };
}

function serverReady(config, s) {
  return Boolean(s?.enabled && PROVIDERS.includes(s.platform) && s.server_purchase && s.pixel_id && s.access_token_enc && config.encryptionKey);
}

// Server-side Purchase: when an order is saved (pixels counting Purchase at save) or when it is
// marked Paid (the others). Same event_id as the browser event, so the platform counts it once.
export async function recordPurchase(pool, config, orderId, { trigger = 'paid' } = {}) {
  const { order, items } = await loadOrder(pool, orderId);
  if (!order) return [];
  if (order.is_test) return trigger === 'saved' ? recordTestPurchase(pool, config, order, items) : [];
  if (trigger === 'paid' && order.payment_status !== 'paid') return [];
  const results = [];
  for (const s of await pagePixels(pool, order.business_id, order.landing_page_id, config)) {
    const { provider } = s;
    if (!serverReady(config, s)) continue;
    if ((trigger === 'saved') !== purchaseOnSave(s)) continue;
    const eventId = `purchase_${order.reference}`;
    // The unique key (order, provider, pixel, event) means a second "Paid" never sends twice.
    const { rows: [event] } = await pool.query(
      `INSERT INTO conversion_events (order_id, provider, pixel_id, event_name, event_id)
       VALUES ($1, $2, $3, 'Purchase', $4) ON CONFLICT DO NOTHING RETURNING id`,
      [order.id, provider, s.pixel_id, eventId],
    );
    if (!event) continue;
    results.push(await attempt(pool, config, event.id, provider, s, order, items, eventId));
  }
  return results;
}

// A test order ("TEST ORDER …" or a page in test mode) placed through the real checkout sends its
// server-side Purchase only with the pixel's test event code, so it shows in the platform's Test
// events screen and never in real reporting. No test event code: nothing is sent.
const TEST_PURCHASE = 'Purchase (test)';
async function recordTestPurchase(pool, config, order, items) {
  const results = [];
  for (const s of await pagePixels(pool, order.business_id, order.landing_page_id, config)) {
    const { provider } = s;
    if (!serverReady(config, s) || !s.test_event_code) continue;
    const eventId = `test_purchase_${order.reference}`;
    const { rows: [event] } = await pool.query(
      `INSERT INTO conversion_events (order_id, provider, pixel_id, event_name, event_id, test_mode)
       VALUES ($1, $2, $3, $4, $5, true) ON CONFLICT DO NOTHING RETURNING id`,
      [order.id, provider, s.pixel_id, TEST_PURCHASE, eventId],
    );
    if (!event) continue;
    results.push(await attempt(pool, config, event.id, provider, s, order, items, eventId, { test: true }));
  }
  return results;
}

// The platform accepting an event is what makes server-side Purchase "verified" (Skyfly's own pixel
// lives in the server config, not in tracking_pixels).
export async function markServerVerified(pool, trackingId, { test = false } = {}) {
  if (!trackingId) return;
  await pool.query(`UPDATE tracking_pixels SET server_verified_at = now()${test ? ', test_event_at = now()' : ''}, verification_failed_at = NULL, verification_error = NULL WHERE id = $1`, [trackingId]);
}

// The platform refused a test or server event: shown as "Verification failed" until one is accepted.
export async function markVerificationFailed(pool, trackingId, error) {
  if (!trackingId) return;
  await pool.query('UPDATE tracking_pixels SET verification_failed_at = now(), verification_error = $2 WHERE id = $1', [trackingId, String(error ?? 'refused').slice(0, 300)]);
}

// One headline status per tracking ID, from evidence only (never from "saved"):
//  Saved             - stored; not yet seen on a live page (with the reason: off, no pages, no published page, no visit yet)
//  Installed         - a published page reported the platform's script loaded with this ID
//  Receiving events  - the platform accepted an event from Skyfly (test or server), or the owner confirmed
//                      events in the platform's own tool (labelled as such)
//  Verification failed - the platform refused Skyfly's last test or server event
export function trackingStatus(p) {
  const accepted = [p.server_verified_at, p.test_event_at].filter(Boolean).map((d) => new Date(d).getTime());
  const lastOk = accepted.length ? Math.max(...accepted) : 0;
  if (p.verification_failed_at && new Date(p.verification_failed_at).getTime() >= lastOk) {
    return { key: 'failed', label: 'Verification failed', detail: `The platform refused Skyfly's last event: ${p.verification_error ?? 'no reason given'}. Check the ID and access token, then send a test again.` };
  }
  if (lastOk) return { key: 'receiving', label: 'Receiving events', detail: `The platform accepted an event from Skyfly (${p.test_event_at ? 'test event' : 'server event'}).` };
  if (p.browser_verified_at) return { key: 'receiving', label: 'Receiving events', detail: 'You confirmed events in the platform\'s own test tool (Skyfly cannot see the platform\'s reports).' };
  if (p.browser_seen_at) return { key: 'installed', label: 'Installed', detail: 'A published page reported this ID\'s script loaded. Events are not confirmed by the platform yet.' };
  const why = !p.enabled ? 'switched off' : !(p.all_pages || p.page_count) ? 'not assigned to any page'
    : !p.live_pages ? 'none of its pages is published yet' : 'waiting for the first visit to a published page';
  return { key: 'saved', label: 'Saved', detail: `Not installed yet: ${why}.` };
}

async function attempt(pool, config, eventRowId, provider, settings, order, items, eventId, { test = false } = {}) {
  const r = await deliver(config, provider, settings, order, items, eventId, { test, businessId: order.business_id });
  if (r.ok) await markServerVerified(pool, settings.id, { test });
  else await markVerificationFailed(pool, settings.id, r.error ?? `HTTP ${r.status}`);
  await pool.query(
    `UPDATE conversion_events SET attempts = attempts + 1, status = $2, response_code = $3, last_error = $4,
            sent_at = CASE WHEN $2 = 'sent' THEN now() ELSE sent_at END WHERE id = $1`,
    [eventRowId, r.ok ? 'sent' : 'failed', r.status, r.error ? String(r.error).slice(0, 500) : null],
  );
  return { provider, ...r };
}

// Retries a failed event (same event_id, so the platform de-duplicates if it did arrive).
export async function retryEvent(pool, config, eventRowId, businessId) {
  const { rows: [ev] } = await pool.query(
    `SELECT e.* FROM conversion_events e JOIN orders o ON o.id = e.order_id
      WHERE e.id = $1 AND o.business_id = $2 AND e.status = 'failed'`,
    [eventRowId, businessId],
  );
  if (!ev) return null;
  const { order, items } = await loadOrder(pool, ev.order_id);
  const settings = (await pagePixels(pool, order.business_id, order.landing_page_id, config))
    .find((s) => s.provider === ev.provider && s.pixel_id === ev.pixel_id);
  if (ev.test_mode) {
    if (!serverReady(config, settings) || !settings.test_event_code) return { ok: false, error: 'Add the access token and test event code again to resend this test event.' };
    return attempt(pool, config, ev.id, ev.provider, settings, order, items, ev.event_id, { test: true });
  }
  if (order.is_test) return null;
  // Purchase counted at save can be resent for any saved order; otherwise only once it is Paid.
  if (!purchaseOnSave(settings) && order.payment_status !== 'paid') return null;
  if (!serverReady(config, settings)) return { ok: false, error: 'Server-side Purchase is not set up for this pixel any more.' };
  return attempt(pool, config, ev.id, ev.provider, settings, order, items, ev.event_id);
}

// Sends a clearly-labelled test Purchase using the provider's test event code,
// so it shows in the platform's "Test events" screen and not in real reporting.
export async function sendTestEvent(config, provider, settings, businessCurrency, businessId) {
  if (!settings?.test_event_code) return { ok: false, error: 'Add a test event code first (from the platform\'s Test events screen).' };
  if (!serverReady(config, { ...settings, enabled: true, server_purchase: true })) return { ok: false, error: 'Save the pixel ID and access token first.' };
  const fake = {
    reference: `TEST-${Date.now().toString(36).toUpperCase()}`, phone: '+2348000000000', email: 'test@example.com',
    customer_name: 'Test Customer', currency: businessCurrency, total_minor: 100, source_url: null,
  };
  return deliver(config, provider, settings, fake, [{ product_code: 'test', product_name: 'Test', quantity: 1, unit_price_minor: 100 }],
    `test_${fake.reference}`, { test: true, businessId });
}
