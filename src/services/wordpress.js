// WordPress / WooCommerce connector: each business authorises its OWN site, with a WooCommerce REST key
// (consumer key + secret) or a WordPress Application Password (user name + password). Both are sent as HTTP
// Basic authentication over https and stored encrypted (AES-256-GCM).
//
// Safety:
//   - https only, public addresses only (checked at every connection, so a name can't point at a private
//     network), no redirects (credentials are never sent to another address), 20 s timeout, 2 MB answers.
//   - The connection is "verified" only after the site itself answered with the saved credentials. When the
//     site later refuses them (revoked, changed, expired), the connection becomes "needs attention" at once
//     and Cloudy stops using it until the owner reconnects.
//   - Customer data from the store is reduced before anyone sees it: first names only, never e-mail
//     addresses, phone numbers or street addresses.
//   - Nothing changes in the store unless the owner applies a prepared change. Changes are re-checked against
//     the store just before they are applied ("stale" when the store changed in between) and read back after.
import http from 'node:http';
import https from 'node:https';
import { createHash, randomUUID } from 'node:crypto';
import { CREDENTIALS, sealCredential, openCredential } from '../lib/credentials.js';
import { checkPageUrl, safeLookup } from '../hosting/urlImport.js';

export class WordPressError extends Error {
  constructor(message, status = 400, code = 'error') { super(message); this.status = status; this.code = code; }
}

const LIMIT_BYTES = 2 * 1024 * 1024;
const TIMEOUT_MS = 20000;
export const AUTH_KINDS = { woocommerce_key: 'WooCommerce REST API key', application_password: 'WordPress Application Password' };
export const PRODUCT_STATUSES = ['publish', 'draft', 'pending', 'private'];
// Order statuses Skyfly may set in WooCommerce. "refunded" and "failed" are never set from Skyfly (refunds move money).
export const ORDER_STATUSES = ['pending', 'processing', 'on-hold', 'completed', 'cancelled'];
// Order statuses Cloudy may apply by itself when the owner gave it "Execute" (no money, no stock effect).
export const LOW_IMPACT_ORDER_STATUSES = ['processing', 'on-hold', 'completed'];
export const CHANGE_KINDS = {
  regular_price: 'Regular price', sale_price: 'Sale price', stock_quantity: 'Stock quantity', product_status: 'Product status', order_status: 'Order status',
};
const PAID_STATUSES = ['processing', 'completed'];

// ---------- address and HTTP
// Production: https and public addresses only. Tests may allow http://127.0.0.1 (never in production).
export function normaliseSite(input, config = {}) {
  const raw = String(input ?? '').trim().replace(/\/+$/, '').replace(/\/wp-json$/i, '');
  if (config.wordpress?.allowLocalHttp && !config.isProduction && /^http:\/\/127\.0\.0\.1:\d+(\/[\w./-]*)?$/.test(raw)) return raw;
  let u;
  try { u = checkPageUrl(raw); } catch (err) { throw new WordPressError(err.message.replace('imported', 'connected'), 400, 'address'); }
  u.search = '';
  return `${u.origin}${u.pathname.replace(/\/+$/, '')}`;
}

function rawRequest(urlText, { method = 'GET', headers = {}, body = null }) {
  const u = new URL(urlText);
  const lib = u.protocol === 'http:' ? http : https;
  return new Promise((resolve, reject) => {
    const req = lib.request(u, {
      method, timeout: TIMEOUT_MS, ...(u.protocol === 'https:' ? { lookup: safeLookup } : {}),
      headers: { 'User-Agent': 'Skyfly WordPress connector', Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers },
    }, (res) => {
      const chunks = []; let size = 0;
      res.on('data', (c) => { size += c.length; if (size > LIMIT_BYTES) req.destroy(new WordPressError('The site sent too much data.', 502, 'too_large')); else chunks.push(c); });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString('utf8') }));
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new WordPressError('The site took too long to answer.', 504, 'timeout')));
    req.on('error', (err) => reject(err instanceof WordPressError ? err
      : new WordPressError(err.code === 'SKYFLY_PRIVATE' ? 'That address is not a public website.' : 'The site could not be reached. Check the address and that the site is online.', 502, 'unreachable')));
    if (body) req.write(JSON.stringify(body));
    req.end();
  });
}

// One REST call. path is under /wp-json (e.g. /wc/v3/products). Returns { data, total }.
export async function wpRequest(config, site, path, { auth = null, method = 'GET', query = {}, body = null, request = rawRequest } = {}) {
  const qs = new URLSearchParams(Object.entries(query).filter(([, v]) => v !== undefined && v !== null && v !== '').map(([k, v]) => [k, String(v)])).toString();
  const headers = auth ? { Authorization: `Basic ${Buffer.from(`${auth.login}:${auth.secret}`).toString('base64')}` } : {};
  const res = await request(`${site}/wp-json${path}${qs ? `?${qs}` : ''}`, { method, headers, body });
  if (res.status >= 300 && res.status < 400) {
    throw new WordPressError(`The site redirects to ${String(res.headers.location ?? 'another address').slice(0, 120)}. Connect with the final address (credentials are never sent to a redirect).`, 502, 'redirect');
  }
  let data = null;
  try { data = res.text ? JSON.parse(res.text) : null; } catch { data = null; }
  if (res.status === 401) throw new WordPressError('The site refused the saved credentials (revoked, changed or wrong). Reconnect with a new key or Application Password.', 401, 'auth');
  if (res.status === 403) throw new WordPressError(`The site refused this request: the credentials do not have permission${data?.message ? ` (${String(data.message).slice(0, 120)})` : ''}.`, 403, 'forbidden');
  if (res.status === 404) throw new WordPressError(data?.code === 'rest_no_route' ? 'This feature is not available on the site (REST route not found).' : 'Not found on the site.', 404, 'not_found');
  if (res.status === 429) throw new WordPressError('The site is limiting requests; try again in a few minutes.', 503, 'rate_limited');
  if (res.status >= 500) throw new WordPressError(`The site had an error (HTTP ${res.status}); try again later.`, 502, 'site_error');
  if (res.status >= 400) throw new WordPressError(`The site refused the request: ${String(data?.message ?? `HTTP ${res.status}`).slice(0, 200)}`, 400, 'refused');
  if (data === null) throw new WordPressError('The site did not answer with WordPress REST data. Check that this is the WordPress address.', 502, 'not_json');
  return { data, total: Number.parseInt(res.headers['x-wp-total'] ?? '', 10) || null };
}

// ---------- connecting
const CK = /^ck_[a-f0-9]{40}$/;
const CS = /^cs_[a-f0-9]{40}$/;
function checkCredentials(kind, login, secret) {
  if (!AUTH_KINDS[kind]) throw new WordPressError('Choose a WooCommerce REST API key or a WordPress Application Password.');
  if (kind === 'woocommerce_key') {
    if (!CK.test(login) || !CS.test(secret)) throw new WordPressError('Paste the consumer key (starts ck_) and consumer secret (starts cs_) from WooCommerce → Settings → Advanced → REST API.');
    return { login, secret };
  }
  const user = login.trim();
  const pass = secret.replace(/\s+/g, '');
  if (!user || user.length > 60) throw new WordPressError('Enter the WordPress user name the Application Password belongs to.');
  if (!/^[A-Za-z0-9]{16,64}$/.test(pass)) throw new WordPressError('Paste the Application Password from WordPress → Users → Profile → Application Passwords (24 letters and numbers).');
  return { login: user, secret: pass };
}

// Asks the site, with these credentials, what it is and what they may do.
export async function inspectSite(config, site, kind, auth, opts = {}) {
  const { data: index } = await wpRequest(config, site, '/', opts);
  if (!Array.isArray(index?.namespaces)) throw new WordPressError('This address does not look like a WordPress site (no REST API at /wp-json).', 400, 'not_wordpress');
  const hasWoo = index.namespaces.includes('wc/v3');
  if (kind === 'woocommerce_key' && !hasWoo) throw new WordPressError('WooCommerce is not active on this site (no wc/v3 REST API). Use a WordPress Application Password instead.', 400, 'no_woocommerce');
  let canWrite = 'unknown';
  if (kind === 'application_password') {
    const { data: me } = await wpRequest(config, site, '/wp/v2/users/me', { ...opts, auth, query: { context: 'edit' } });
    const caps = me?.capabilities ?? {};
    canWrite = (hasWoo ? caps.manage_woocommerce || caps.edit_products : caps.edit_posts) ? 'yes' : 'no';
  }
  // The credentials must open the store data itself (WooCommerce) or at least the site's own account.
  if (hasWoo) await wpRequest(config, site, '/wc/v3/products', { ...opts, auth, query: { per_page: 1 } });
  return { siteName: String(index.name ?? '').slice(0, 200) || null, hasWoo, canWrite };
}

export async function connectSite(pool, config, { businessId, userId, siteUrl, authKind, login, secret }, opts = {}) {
  if (!config.encryptionKey) throw new WordPressError('Saving credentials is not switched on (the server has no encryption key).', 503);
  const site = normaliseSite(siteUrl, config);
  const auth = checkCredentials(String(authKind ?? ''), String(login ?? '').trim(), String(secret ?? '').trim());
  const info = await inspectSite(config, site, authKind, auth, opts);
  const rec = { business_id: businessId, cred_id: randomUUID() }; // a new credential record each time (the old one is revoked)
  await pool.query(
    `INSERT INTO wordpress_connections (business_id, site_url, auth_kind, login_enc, secret_enc, secret_hint, site_name, has_woocommerce, can_write, status, last_error, verified_at, checked_at, connected_by, cred_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'verified', NULL, now(), now(), $10, $11)
     ON CONFLICT (business_id) DO UPDATE SET cred_id = EXCLUDED.cred_id, site_url = EXCLUDED.site_url, auth_kind = EXCLUDED.auth_kind, login_enc = EXCLUDED.login_enc, secret_enc = EXCLUDED.secret_enc,
       secret_hint = EXCLUDED.secret_hint, site_name = EXCLUDED.site_name, has_woocommerce = EXCLUDED.has_woocommerce, can_write = EXCLUDED.can_write, status = 'verified',
       last_error = NULL, verified_at = now(), checked_at = now(), connected_by = EXCLUDED.connected_by, updated_at = now()`,
    [businessId, site, authKind, sealCredential(config, CREDENTIALS.wordpress_login, rec, auth.login), sealCredential(config, CREDENTIALS.wordpress_secret, rec, auth.secret), `…${auth.secret.slice(-4)}`, info.siteName, info.hasWoo, info.canWrite, userId ?? null, rec.cred_id]);
  return { site, ...info };
}

export async function getConnection(pool, businessId) {
  const { rows: [c] } = await pool.query(
    'SELECT business_id, site_url, auth_kind, secret_hint, site_name, has_woocommerce, can_write, status, last_error, verified_at, checked_at, updated_at FROM wordpress_connections WHERE business_id = $1', [businessId]);
  return c ?? null;
}

export async function disconnectSite(pool, businessId) {
  const { rowCount } = await pool.query('DELETE FROM wordpress_connections WHERE business_id = $1', [businessId]);
  await pool.query("UPDATE wordpress_changes SET status = 'stale', result = 'The site was disconnected before this was applied.' WHERE business_id = $1 AND status = 'proposed'", [businessId]);
  return rowCount > 0;
}

async function markFailure(pool, businessId, err) {
  if (err.code === 'auth') {
    await pool.query("UPDATE wordpress_connections SET status = 'error', last_error = $2, checked_at = now(), updated_at = now() WHERE business_id = $1", [businessId, err.message]);
  } else if (err.code === 'forbidden') {
    await pool.query('UPDATE wordpress_connections SET last_error = $2, checked_at = now() WHERE business_id = $1', [businessId, err.message]);
  }
}

// A client for this business's own site only. It refuses to run on a connection that needs attention, and a
// refused credential marks the connection at once.
export async function siteClient(pool, config, businessId, opts = {}) {
  const { rows: [c] } = await pool.query('SELECT * FROM wordpress_connections WHERE business_id = $1', [businessId]);
  if (!c) throw new WordPressError('No WordPress site is connected (Integrations → WordPress / WooCommerce).', 409, 'not_connected');
  if (c.status !== 'verified') throw new WordPressError(`The WordPress connection needs attention: ${c.last_error ?? 'reconnect it'}.`, 409, 'needs_attention');
  let auth;
  try { auth = { login: openCredential(config, CREDENTIALS.wordpress_login, c, { businessId }), secret: openCredential(config, CREDENTIALS.wordpress_secret, c, { businessId }) }; } catch {
    throw new WordPressError('The saved WordPress credentials can no longer be read; reconnect the site.', 409, 'needs_attention');
  }
  const call = async (path, o = {}) => {
    try { return await wpRequest(config, c.site_url, path, { ...opts, ...o, auth }); } catch (err) {
      if (err instanceof WordPressError) await markFailure(pool, businessId, err);
      throw err;
    }
  };
  return { conn: c, call, woo: () => { if (!c.has_woocommerce) throw new WordPressError('WooCommerce is not active on the connected site.', 409, 'no_woocommerce'); } };
}

export async function recheckSite(pool, config, businessId, opts = {}) {
  const { rows: [c] } = await pool.query('SELECT * FROM wordpress_connections WHERE business_id = $1', [businessId]);
  if (!c) throw new WordPressError('No WordPress site is connected.', 404, 'not_connected');
  try {
    const auth = { login: openCredential(config, CREDENTIALS.wordpress_login, c, { businessId }), secret: openCredential(config, CREDENTIALS.wordpress_secret, c, { businessId }) };
    const info = await inspectSite(config, c.site_url, c.auth_kind, auth, opts);
    await pool.query("UPDATE wordpress_connections SET status = 'verified', last_error = NULL, site_name = $2, has_woocommerce = $3, can_write = CASE WHEN $4 = 'unknown' THEN can_write ELSE $4 END, verified_at = now(), checked_at = now(), updated_at = now() WHERE business_id = $1",
      [businessId, info.siteName, info.hasWoo, info.canWrite]);
    return { ok: true, ...info };
  } catch (err) {
    const message = err instanceof WordPressError ? err.message : 'The saved credentials can no longer be read; reconnect the site.';
    // Only a refusal of the credentials (or unreadable credentials) makes the connection unusable; a site that is
    // briefly offline keeps its verified status, with the error shown.
    const broken = !(err instanceof WordPressError) || ['auth', 'not_wordpress', 'no_woocommerce'].includes(err.code);
    await pool.query(`UPDATE wordpress_connections SET ${broken ? "status = 'error', " : ''}last_error = $2, checked_at = now(), updated_at = now() WHERE business_id = $1`, [businessId, message]);
    return { ok: false, error: message };
  }
}

// ---------- reading (customer data reduced to first names)
const first = (n) => String(n ?? '').trim().split(/\s+/)[0] || null;
const num = (v) => (v === '' || v == null ? null : Number(v));
const product = (p) => ({
  id: p.id, name: p.name, sku: p.sku || null, type: p.type, status: p.status, price: num(p.price), regular_price: num(p.regular_price), sale_price: num(p.sale_price),
  on_sale: Boolean(p.on_sale), stock_status: p.stock_status, manages_stock: Boolean(p.manage_stock), stock_quantity: p.manage_stock ? p.stock_quantity : null,
  total_sales: p.total_sales == null ? null : Number(p.total_sales), categories: (p.categories ?? []).map((x) => x.name).slice(0, 5), link: /^https?:\/\//i.test(String(p.permalink ?? '')) ? p.permalink : null,
});

export async function listProducts(pool, config, businessId, { search = '', status = 'any', limit = 20 } = {}, opts = {}) {
  const c = await siteClient(pool, config, businessId, opts); c.woo();
  const { data, total } = await c.call('/wc/v3/products', { query: { per_page: Math.min(100, Math.max(1, limit)), search: String(search).slice(0, 80), status: ['any', ...PRODUCT_STATUSES].includes(status) ? status : 'any', orderby: 'date', order: 'desc' } });
  return { site: c.conn.site_name ?? c.conn.site_url, total_products: total, products: (Array.isArray(data) ? data : []).map(product) };
}

export async function inventory(pool, config, businessId, { threshold = 5 } = {}, opts = {}) {
  const c = await siteClient(pool, config, businessId, opts); c.woo();
  const items = [];
  for (let page = 1; page <= 3; page += 1) {
    const { data } = await c.call('/wc/v3/products', { query: { per_page: 100, page, status: 'publish' } });
    if (!Array.isArray(data) || !data.length) break;
    items.push(...data);
    if (data.length < 100) break;
  }
  const ps = items.map(product);
  const out = ps.filter((p) => p.stock_status === 'outofstock');
  const low = ps.filter((p) => p.stock_status !== 'outofstock' && p.manages_stock && p.stock_quantity != null && p.stock_quantity <= threshold);
  return {
    published_products_checked: ps.length, tracked_stock: ps.filter((p) => p.manages_stock).length, not_tracked: ps.filter((p) => !p.manages_stock).length,
    out_of_stock: out.map((p) => ({ id: p.id, name: p.name, sku: p.sku })), low_stock: low.map((p) => ({ id: p.id, name: p.name, sku: p.sku, stock_quantity: p.stock_quantity })),
    on_backorder: ps.filter((p) => p.stock_status === 'onbackorder').map((p) => ({ id: p.id, name: p.name })), low_stock_threshold: threshold,
    note: ps.length >= 300 ? 'Only the 300 most recent published products were checked.' : undefined,
  };
}

async function recentOrders(c, days, status, maxPages = 3) {
  const after = new Date(Date.now() - days * 864e5).toISOString();
  const all = [];
  for (let page = 1; page <= maxPages; page += 1) {
    const { data } = await c.call('/wc/v3/orders', { query: { per_page: 100, page, after, status: ORDER_STATUSES.includes(status) || status === 'refunded' || status === 'failed' ? status : 'any', orderby: 'date', order: 'desc' } });
    if (!Array.isArray(data) || !data.length) break;
    all.push(...data);
    if (data.length < 100) break;
  }
  return all;
}
const orderView = (o) => ({
  id: o.id, number: o.number ?? String(o.id), date: o.date_created, status: o.status, currency: o.currency, total: num(o.total),
  refunded: (o.refunds ?? []).reduce((s, r) => s + Math.abs(Number(r.total) || 0), 0) || 0, payment_method: o.payment_method_title || null,
  items: (o.line_items ?? []).map((i) => `${i.name} x${i.quantity}`).join(', '), customer: first(o.billing?.first_name), country: o.billing?.country || null,
});

export async function orders(pool, config, businessId, { days = 30, status = 'any', limit = 20 } = {}, opts = {}) {
  const c = await siteClient(pool, config, businessId, opts); c.woo();
  const all = (await recentOrders(c, Math.min(365, Math.max(1, days)), status)).map(orderView);
  const byStatus = {};
  const revenue = {};
  for (const o of all) {
    byStatus[o.status] = (byStatus[o.status] ?? 0) + 1;
    if (PAID_STATUSES.includes(o.status)) revenue[o.currency] = Math.round(((revenue[o.currency] ?? 0) + (o.total ?? 0) - o.refunded) * 100) / 100;
  }
  const paid = all.filter((o) => PAID_STATUSES.includes(o.status));
  return {
    days, orders: all.length, by_status: byStatus, revenue_processing_and_completed: revenue,
    average_paid_order: paid.length ? Object.fromEntries(Object.entries(revenue).map(([cur, v]) => [cur, Math.round((v / paid.filter((o) => o.currency === cur).length) * 100) / 100])) : {},
    recent: all.slice(0, Math.min(50, Math.max(1, limit))), note: all.length >= 300 ? 'Only the 300 most recent orders in the period were counted.' : undefined,
    definitions: 'Revenue counts processing and completed orders minus refunds; pending, on-hold, cancelled and failed orders are not revenue.',
  };
}

// Customers from the store's orders: counts, repeat buyers and the top buyers by first name (no contact details).
export async function customers(pool, config, businessId, { days = 90 } = {}, opts = {}) {
  const c = await siteClient(pool, config, businessId, opts); c.woo();
  const all = await recentOrders(c, Math.min(365, Math.max(1, days)), 'any');
  const by = new Map();
  for (const o of all.filter((x) => PAID_STATUSES.includes(x.status))) {
    // A guest has no customer id: they are told apart by a one-way hash of their e-mail (never stored or shown).
    const key = o.customer_id ? `c${o.customer_id}` : `g${createHash('sha256').update(String(o.billing?.email ?? o.id).toLowerCase()).digest('hex').slice(0, 16)}`;
    const v = by.get(key) ?? { first_name: first(o.billing?.first_name), orders: 0, spent: 0, currency: o.currency, registered: Boolean(o.customer_id) };
    v.orders += 1; v.spent = Math.round((v.spent + Number(o.total || 0)) * 100) / 100;
    by.set(key, v);
  }
  const list = [...by.values()];
  let registered = null;
  try { registered = (await c.call('/wc/v3/customers', { query: { per_page: 1 } })).total; } catch (err) { if (err.code === 'auth') throw err; }
  return {
    days, paying_customers: list.length, repeat_customers: list.filter((x) => x.orders > 1).length,
    repeat_rate_percent: list.length ? Math.round((list.filter((x) => x.orders > 1).length / list.length) * 1000) / 10 : 0,
    guest_customers: list.filter((x) => !x.registered).length, registered_accounts_total: registered,
    top_customers: list.sort((a, b) => b.spent - a.spent).slice(0, 10).map(({ registered: r, ...x }) => x),
  };
}

export async function siteContent(pool, config, businessId, { limit = 10 } = {}, opts = {}) {
  const c = await siteClient(pool, config, businessId, opts);
  const n = Math.min(20, Math.max(1, limit));
  const view = (x) => ({ id: x.id, title: String(x.title?.rendered ?? '').replace(/<[^>]*>/g, '').slice(0, 200), link: /^https?:\/\//i.test(String(x.link ?? '')) ? String(x.link).slice(0, 500) : null, modified: x.modified });
  const [pages, posts] = await Promise.all([
    c.call('/wp/v2/pages', { query: { per_page: n, orderby: 'modified', order: 'desc' } }),
    c.call('/wp/v2/posts', { query: { per_page: n, orderby: 'modified', order: 'desc' } }),
  ]);
  return { site: c.conn.site_name ?? c.conn.site_url, pages_total: pages.total, posts_total: posts.total, pages: (pages.data ?? []).map(view), posts: (posts.data ?? []).map(view) };
}

// ---------- changes: prepared, then applied only by the owner (or Cloudy with Execute, low-impact order statuses)
const PRICE = /^\d{1,9}(\.\d{1,2})?$/;
function checkValue(kind, value) {
  const v = String(value ?? '').trim();
  if (kind === 'regular_price') { if (!PRICE.test(v) || Number(v) <= 0) throw new WordPressError('Give the new regular price as a number, e.g. 15000 or 49.99.'); return v; }
  if (kind === 'sale_price') { if (v !== '' && !PRICE.test(v)) throw new WordPressError('Give the sale price as a number, or leave it empty to end the sale.'); return v; }
  if (kind === 'stock_quantity') { if (!/^\d{1,7}$/.test(v)) throw new WordPressError('Give the stock quantity as a whole number (0 or more).'); return String(Number(v)); }
  if (kind === 'product_status') { if (!PRODUCT_STATUSES.includes(v)) throw new WordPressError(`Product status must be one of: ${PRODUCT_STATUSES.join(', ')}.`); return v; }
  if (kind === 'order_status') { if (!ORDER_STATUSES.includes(v)) throw new WordPressError(`Order status must be one of: ${ORDER_STATUSES.join(', ')}. Refunds are never made from Skyfly.`); return v; }
  throw new WordPressError('Unknown kind of store change.');
}
const currentValue = (kind, x) => {
  if (kind === 'regular_price') return String(x.regular_price ?? '');
  if (kind === 'sale_price') return String(x.sale_price ?? '');
  if (kind === 'stock_quantity') return x.manage_stock ? String(x.stock_quantity ?? '') : '(not tracked)';
  return String(x.status ?? '');
};
const targetPath = (kind, id) => (kind === 'order_status' ? `/wc/v3/orders/${id}` : `/wc/v3/products/${id}`);

export async function prepareChange(pool, config, { businessId, userId = null, source = 'owner', kind, targetId, value, reasoning = '' }, opts = {}) {
  if (!CHANGE_KINDS[kind]) throw new WordPressError('Unknown kind of store change.');
  const id = Number.parseInt(targetId, 10);
  if (!Number.isSafeInteger(id) || id <= 0) throw new WordPressError(`Give the WooCommerce ${kind === 'order_status' ? 'order' : 'product'} ID (a number).`);
  const after = checkValue(kind, value);
  const c = await siteClient(pool, config, businessId, opts); c.woo();
  let x;
  try { ({ data: x } = await c.call(targetPath(kind, id))); } catch (err) {
    if (err.code === 'not_found') throw new WordPressError(`No ${kind === 'order_status' ? 'order' : 'product'} with ID ${id} in the connected store.`, 404, 'not_found');
    throw err;
  }
  if (kind === 'product_status' || kind.endsWith('price') || kind === 'stock_quantity') {
    if (x.type === 'variable' && kind !== 'product_status') throw new WordPressError(`${x.name} has variations: change prices and stock on each variation in WooCommerce.`, 409);
  }
  if (kind === 'sale_price' && after !== '' && Number(after) >= Number(x.regular_price || 0)) throw new WordPressError('A sale price must be lower than the regular price.');
  const before = currentValue(kind, x);
  if (before === after) throw new WordPressError(`Nothing to change: it is already ${after || 'empty'}.`, 409, 'unchanged');
  const name = kind === 'order_status' ? `Order #${x.number ?? id}` : String(x.name ?? `Product ${id}`).slice(0, 200);
  const { rows: [row] } = await pool.query(
    `INSERT INTO wordpress_changes (business_id, kind, target_type, target_id, target_name, before_value, after_value, reasoning, source, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING id`,
    [businessId, kind, kind === 'order_status' ? 'order' : 'product', id, name, before, after, String(reasoning ?? '').slice(0, 1500) || null, source, userId]);
  return { id: row.id, target: name, before, after };
}

// Applies one prepared change: re-reads the store first (stale if it changed), writes, then reads it back.
export async function applyChange(pool, config, { businessId, changeId, userId = null }, opts = {}) {
  const client = await pool.connect();
  let ch;
  try {
    await client.query('BEGIN');
    ({ rows: [ch] } = await client.query("SELECT * FROM wordpress_changes WHERE id = $1 AND business_id = $2 FOR UPDATE", [changeId, businessId]));
    if (!ch) { await client.query('ROLLBACK'); throw new WordPressError('Store change not found.', 404, 'not_found'); }
    if (ch.status !== 'proposed') { await client.query('ROLLBACK'); throw new WordPressError(`This change is already ${ch.status}.`, 409, 'decided'); }
    // Claimed while it is applied, so a double click can never apply it twice.
    await client.query("UPDATE wordpress_changes SET status = 'applying', result = NULL, decided_by = $2, decided_at = now() WHERE id = $1", [ch.id, userId]);
    await client.query('COMMIT');
  } catch (err) { await client.query('ROLLBACK').catch(() => {}); client.release(); throw err; }
  client.release();
  const finish = async (status, result) => {
    await pool.query('UPDATE wordpress_changes SET status = $2, result = $3 WHERE id = $1', [ch.id, status, String(result).slice(0, 500)]);
    return { id: ch.id, status, result, target: ch.target_name, before: ch.before_value, after: ch.after_value, kind: ch.kind };
  };
  let c;
  try { c = await siteClient(pool, config, businessId, opts); } catch (err) { return finish('failed', err.message); }
  try {
    const { data: x } = await c.call(targetPath(ch.kind, ch.target_id));
    const now = currentValue(ch.kind, x);
    if (now !== ch.before_value) return finish('stale', `The store changed since this was prepared (now ${now || 'empty'}, expected ${ch.before_value || 'empty'}). Nothing was changed; prepare it again.`);
    const body = ch.kind === 'order_status' ? { status: ch.after_value }
      : ch.kind === 'product_status' ? { status: ch.after_value }
        : ch.kind === 'stock_quantity' ? { manage_stock: true, stock_quantity: Number(ch.after_value) }
          : { [ch.kind]: ch.after_value };
    await c.call(targetPath(ch.kind, ch.target_id), { method: 'PUT', body });
    const { data: y } = await c.call(targetPath(ch.kind, ch.target_id));
    const got = currentValue(ch.kind, y);
    if (got !== ch.after_value) return finish('failed', `The store accepted the request but now shows ${got || 'empty'}, not ${ch.after_value || 'empty'}. Check it in WordPress.`);
    await pool.query("UPDATE wordpress_connections SET can_write = 'yes' WHERE business_id = $1", [businessId]);
    return finish('applied', `${CHANGE_KINDS[ch.kind]}: ${ch.before_value || 'empty'} → ${ch.after_value || 'empty'} (read back from the store).`);
  } catch (err) {
    if (err.code === 'forbidden') await pool.query("UPDATE wordpress_connections SET can_write = 'no' WHERE business_id = $1", [businessId]);
    return finish('failed', err instanceof WordPressError ? err.message : 'The change failed unexpectedly.');
  }
}

export async function rejectChange(pool, { businessId, changeId, userId }) {
  const { rowCount } = await pool.query("UPDATE wordpress_changes SET status = 'rejected', decided_by = $3, decided_at = now(), result = 'Rejected by the owner.' WHERE id = $1 AND business_id = $2 AND status = 'proposed'", [changeId, businessId, userId]);
  return rowCount > 0;
}

export async function listChanges(pool, businessId, { limit = 30 } = {}) {
  const { rows } = await pool.query('SELECT * FROM wordpress_changes WHERE business_id = $1 ORDER BY (status = \'proposed\') DESC, id DESC LIMIT $2', [businessId, limit]);
  return rows;
}
