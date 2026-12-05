// WordPress / WooCommerce connector, against a stand-in WordPress site that checks credentials like the real
// REST API: each business connects its own site (verified, credentials encrypted), Cloudy reads products,
// stock, orders and customers (first names only), store changes are prepared and applied only by the owner
// (re-checked before, read back after), revoked or read-only credentials are reported honestly, and nothing
// crosses from one business to another.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import request from 'supertest';
import { setup, resetDatabase, csrfToken, signUp, openClientSignup } from './helpers.js';
import { newApiKey } from '../src/lib/apiKeys.js';
import { callTool } from '../src/services/director.js';
import { normaliseSite } from '../src/services/wordpress.js';

const CK = `ck_${'a'.repeat(40)}`; const CS = `cs_${'b'.repeat(40)}`;
const CK_RO = `ck_${'c'.repeat(40)}`; const CS_RO = `cs_${'d'.repeat(40)}`;
const APP_USER = 'editor'; const APP_PASS = 'abcd EFGH ijkl MNOP qrst UVWX';
const site = { revoked: false, requests: [], puts: [] };
const days = (n) => new Date(Date.now() - n * 864e5).toISOString();
const products = new Map([
  [11, { id: 11, name: 'Glow Serum', sku: 'GS-1', type: 'simple', status: 'publish', price: '15000', regular_price: '15000', sale_price: '', on_sale: false, manage_stock: true, stock_quantity: 3, stock_status: 'instock', total_sales: 40, categories: [{ name: 'Serums' }] }],
  [12, { id: 12, name: 'Night Cream', sku: 'NC-1', type: 'simple', status: 'publish', price: '9000', regular_price: '9000', sale_price: '', on_sale: false, manage_stock: true, stock_quantity: 0, stock_status: 'outofstock', total_sales: 12, categories: [] }],
  [13, { id: 13, name: 'Gift Box', sku: '', type: 'variable', status: 'publish', price: '20000', regular_price: '', sale_price: '', on_sale: false, manage_stock: false, stock_quantity: null, stock_status: 'instock', total_sales: 3, categories: [] }],
]);
const billing = (first, email) => ({ first_name: first, last_name: 'Secret-Surname', email, phone: '+2348099990000', address_1: '5 Hidden Street', city: 'Lagos', country: 'NG' });
const orders = new Map([
  [501, { id: 501, number: '501', status: 'completed', currency: 'NGN', total: '30000.00', date_created: days(2), customer_id: 7, billing: billing('Amaka Obi', 'amaka@private.test'), line_items: [{ name: 'Glow Serum', quantity: 2 }], refunds: [], payment_method_title: 'Card' }],
  [502, { id: 502, number: '502', status: 'processing', currency: 'NGN', total: '15000.00', date_created: days(3), customer_id: 7, billing: billing('Amaka Obi', 'amaka@private.test'), line_items: [{ name: 'Glow Serum', quantity: 1 }], refunds: [{ total: '-5000.00' }], payment_method_title: 'Card' }],
  [503, { id: 503, number: '503', status: 'pending', currency: 'NGN', total: '9000.00', date_created: days(1), customer_id: 0, billing: billing('Tunde', 'tunde@private.test'), line_items: [{ name: 'Night Cream', quantity: 1 }], refunds: [] }],
  [504, { id: 504, number: '504', status: 'cancelled', currency: 'NGN', total: '9000.00', date_created: days(4), customer_id: 0, billing: billing('Ife', 'ife@private.test'), line_items: [{ name: 'Night Cream', quantity: 1 }], refunds: [] }],
  [505, { id: 505, number: '505', status: 'completed', currency: 'NGN', total: '20000.00', date_created: days(5), customer_id: 0, billing: billing('Bisi', 'bisi@private.test'), line_items: [{ name: 'Gift Box', quantity: 1 }], refunds: [] }],
]);
const json = (res, status, body, headers = {}) => { res.writeHead(status, { 'content-type': 'application/json', ...headers }); res.end(JSON.stringify(body)); };
const server = createServer(async (req, res) => {
  let raw = ''; for await (const c of req) raw += c;
  const u = new URL(req.url, 'http://x');
  const auth = Buffer.from(String(req.headers.authorization ?? '').replace(/^Basic /, ''), 'base64').toString();
  site.requests.push({ method: req.method, path: u.pathname, auth: Boolean(req.headers.authorization) });
  const [, siteName, ...rest] = u.pathname.split('/');
  const path = `/${rest.join('/')}`;
  if (siteName === 'redirect') { res.writeHead(301, { location: 'https://elsewhere.example/wp-json/' }); return res.end(); }
  if (path === '/wp-json/' || path === '/wp-json') return json(res, 200, { name: siteName === 'plain' ? 'Plain Blog' : 'Glow Store', namespaces: siteName === 'plain' ? ['wp/v2'] : ['wp/v2', 'wc/v3'] });
  const okWoo = auth === `${CK}:${CS}` || auth === `${CK_RO}:${CS_RO}`;
  const okApp = auth === `${APP_USER}:${APP_PASS.replace(/\s/g, '')}`;
  if (site.revoked || !(okWoo || okApp)) return json(res, 401, { code: 'woocommerce_rest_cannot_view', message: 'Sorry, you cannot list resources.' });
  if (siteName === 'plain') {
    if (path === '/wp-json/wp/v2/users/me') return json(res, 200, { id: 2, capabilities: { edit_posts: true } });
    if (path === '/wp-json/wp/v2/pages') return json(res, 200, [{ id: 1, title: { rendered: 'About <b>us</b>' }, link: 'https://plain.example/about', modified: days(1) }], { 'x-wp-total': '4' });
    if (path === '/wp-json/wp/v2/posts') return json(res, 200, [{ id: 9, title: { rendered: 'Spring tips' }, link: 'https://plain.example/tips', modified: days(2) }, { id: 10, title: { rendered: 'Odd link' }, link: 'javascript:alert(1)', modified: days(3) }], { 'x-wp-total': '12' });
    return json(res, 404, { code: 'rest_no_route' });
  }
  const m = path.match(/^\/wp-json\/wc\/v3\/(products|orders|customers)(?:\/(\d+))?$/);
  if (!m) return json(res, 404, { code: 'rest_no_route' });
  const store = m[1] === 'products' ? products : m[1] === 'orders' ? orders : null;
  if (m[1] === 'customers') return json(res, 200, [], { 'x-wp-total': '42' });
  if (m[2]) {
    const item = store.get(Number(m[2]));
    if (!item) return json(res, 404, { code: 'woocommerce_rest_invalid_id' });
    if (req.method === 'PUT') {
      if (auth === `${CK_RO}:${CS_RO}`) return json(res, 403, { code: 'woocommerce_rest_cannot_edit', message: 'Sorry, you are not allowed to edit this resource.' });
      const body = JSON.parse(raw);
      site.puts.push({ path, body });
      Object.assign(item, body);
      if ('stock_quantity' in body) item.stock_status = body.stock_quantity > 0 ? 'instock' : 'outofstock';
      if ('regular_price' in body || 'sale_price' in body) item.price = item.sale_price || item.regular_price;
    }
    return json(res, 200, item);
  }
  let list = [...store.values()];
  if (m[1] === 'orders' && u.searchParams.get('after')) list = list.filter((o) => o.date_created >= u.searchParams.get('after'));
  const per = Number(u.searchParams.get('per_page') ?? 10); const page = Number(u.searchParams.get('page') ?? 1);
  return json(res, 200, list.slice((page - 1) * per, page * per), { 'x-wp-total': String(list.length) });
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const SITE = `http://127.0.0.1:${server.address().port}/glow`;
const PLAIN = `http://127.0.0.1:${server.address().port}/plain`;

const { pool, app, config } = setup({ encryptionKey: randomBytes(32), wordpress: { allowLocalHttp: true }, analyst: null, cloudy: null });
let owner; let other; let manager; let A; let B;
const page = (b) => `/businesses/${b}/wordpress`;
const post = async (agent, b, path, form = {}) => { const _csrf = await csrfToken(agent, page(b)); return agent.post(`${page(b)}${path}`).type('form').send({ _csrf, ...form }); };
const setLevel = async (b, connector, level) => { const _csrf = await csrfToken(owner, `/businesses/${b}/cloudy`); return owner.post(`/businesses/${b}/cloudy/permissions`).type('form').send({ _csrf, connector, level }); };
const tool = (b, name, args = {}, source = 'chat') => callTool({ pool, config, businessId: b, userId: null, source }, name, args);
const conn = async (b) => (await pool.query('SELECT * FROM wordpress_connections WHERE business_id = $1', [b])).rows[0];

before(async () => {
  await resetDatabase(pool);
  await signUp(app, { name: 'Founder', email: 'founder@skyfly.test' });
  await openClientSignup(pool);
  owner = await signUp(app, { name: 'Ada', email: 'ada@wp.test', business: 'Glow Shop' });
  other = await signUp(app, { name: 'Bo', email: 'bo@wp.test', business: 'Other Shop' });
  [A, B] = await Promise.all(['Glow Shop', 'Other Shop'].map(async (n) => (await pool.query('SELECT id FROM businesses WHERE name = $1', [n])).rows[0].id));
  manager = await signUp(app, { name: 'Mo', email: 'mo@wp.test' });
  const { rows: [u] } = await pool.query("SELECT id FROM users WHERE email = 'mo@wp.test'");
  await pool.query("INSERT INTO business_members (business_id, user_id, role) VALUES ($1, $2, 'manager')", [A, u.id]);
});
after(async () => { server.close(); await pool.end(); });

test('site addresses: https and public only (http, private addresses and local names are refused)', () => {
  const prod = { isProduction: true };
  assert.equal(normaliseSite('https://shop.example.com/', prod), 'https://shop.example.com');
  assert.equal(normaliseSite('https://shop.example.com/store/wp-json', prod), 'https://shop.example.com/store');
  for (const bad of ['http://shop.example.com', 'https://127.0.0.1', 'https://10.0.0.5', 'https://localhost', 'https://intranet.local', 'ftp://x.example', 'https://user:pw@shop.example.com', 'https://shop.example.com:8443']) {
    assert.throws(() => normaliseSite(bad, prod), /public website|https|user name|port/i, bad);
  }
  // The test-only local allowance never applies in production.
  assert.throws(() => normaliseSite(SITE, { isProduction: true, wordpress: { allowLocalHttp: true } }));
});

test('connecting: bad formats and wrong credentials are refused and nothing is saved; a redirecting site is refused', async () => {
  let r = await post(owner, A, '/connect', { site_url: SITE, auth_kind: 'woocommerce_key', login: 'nope', secret: 'nope' });
  assert.equal(r.status, 400); assert.match(r.text, /consumer key \(starts ck_\)/);
  r = await post(owner, A, '/connect', { site_url: SITE, auth_kind: 'woocommerce_key', login: `ck_${'f'.repeat(40)}`, secret: `cs_${'f'.repeat(40)}` });
  assert.equal(r.status, 401); assert.match(r.text, /refused the saved credentials/);
  r = await post(owner, A, '/connect', { site_url: SITE.replace('/glow', '/redirect'), auth_kind: 'woocommerce_key', login: CK, secret: CS });
  assert.equal(r.status, 502); assert.match(r.text, /redirects to https:\/\/elsewhere\.example/);
  assert.equal(await conn(A), undefined);
  const { rows } = await pool.query("SELECT action FROM audit_log WHERE business_id = $1 AND action = 'wordpress.connect_failed'", [A]);
  assert.equal(rows.length, 3);
});

test('connecting a WooCommerce key: verified against the site, stored encrypted, shown as connected to Cloudy', async () => {
  const r = await post(owner, A, '/connect', { site_url: `${SITE}/`, auth_kind: 'woocommerce_key', login: CK, secret: CS });
  assert.equal(r.status, 302, r.text.slice(0, 300));
  const c = await conn(A);
  assert.equal(c.status, 'verified'); assert.equal(c.has_woocommerce, true); assert.equal(c.site_name, 'Glow Store'); assert.equal(c.site_url, SITE);
  assert.ok(!c.login_enc.includes(CK) && !c.secret_enc.includes(CS));
  const view = await owner.get(page(A)).expect(200);
  assert.match(view.text, /data-wp-connection="verified"/); assert.ok(!view.text.includes(CS) && !view.text.includes(CK));
  const cc = await owner.get(`/businesses/${A}/cloudy`).expect(200);
  assert.match(cc.text, /data-connector="wordpress" data-connector-status="connected"/);
  assert.doesNotMatch(cc.text, /data-planned>[\s\S]*WordPress \/ WooCommerce/);
});

test('Cloudy reads products, stock, orders and customers — first names only, never contact details', async () => {
  const cat = await tool(A, 'store_catalog', { search: 'Glow' });
  assert.equal(cat.ok, true, cat.error); assert.equal(cat.result.products[0].name, 'Glow Serum'); assert.equal(cat.result.products[0].stock_quantity, 3);
  const inv = await tool(A, 'store_inventory', { threshold: 5 });
  assert.deepEqual(inv.result.out_of_stock.map((p) => p.id), [12]);
  assert.deepEqual(inv.result.low_stock.map((p) => [p.id, p.stock_quantity]), [[11, 3]]);
  assert.equal(inv.result.not_tracked, 1);
  const ord = await tool(A, 'store_orders', { days: 30 });
  assert.equal(ord.result.orders, 5);
  // processing + completed (30000 + 15000 + 20000) minus the 5000 refund; pending and cancelled are not revenue.
  assert.deepEqual(ord.result.revenue_processing_and_completed, { NGN: 60000 });
  assert.equal(ord.result.by_status.cancelled, 1);
  const cust = await tool(A, 'store_customers', { days: 90 });
  assert.equal(cust.result.paying_customers, 2); assert.equal(cust.result.repeat_customers, 1); assert.equal(cust.result.registered_accounts_total, 42);
  assert.equal(cust.result.top_customers[0].first_name, 'Amaka');
  for (const out of [ord, cust]) {
    const text = JSON.stringify(out.result);
    for (const secret of ['@private.test', '2348099990000', 'Hidden Street', 'Secret-Surname']) assert.ok(!text.includes(secret), `${secret} leaked`);
  }
  const { rows } = await pool.query("SELECT tool, connector, outcome FROM cloudy_activity WHERE business_id = $1 AND connector = 'wordpress' ORDER BY id", [A]);
  assert.deepEqual(rows.map((x) => `${x.tool}:${x.outcome}`), ['store_catalog:ok', 'store_inventory:ok', 'store_orders:ok', 'store_customers:ok']);
});

test('store changes: refused at Read; at Prepare they wait for the owner; a manager cannot apply; the owner applies and it is read back', async () => {
  let r = await tool(A, 'prepare_store_update', { kind: 'regular_price', target_id: 11, value: '16500', reasoning: 'Costs went up' });
  assert.equal(r.ok, false); assert.match(r.error, /permission for WordPress \/ WooCommerce is "read"/);
  assert.equal((await setLevel(A, 'wordpress', 'prepare')).status, 302);
  r = await tool(A, 'prepare_store_update', { kind: 'regular_price', target_id: 11, value: '16500', reasoning: 'Costs went up' });
  assert.equal(r.ok, true, r.error); assert.match(r.result.summary, /15000 → 16500.*nothing changed in the store/);
  assert.equal(site.puts.length, 0);
  // Variable products and sale prices above the regular price are refused up front.
  assert.match((await tool(A, 'prepare_store_update', { kind: 'regular_price', target_id: 13, value: '1', reasoning: 'x' })).error, /has variations/);
  assert.match((await tool(A, 'prepare_store_update', { kind: 'sale_price', target_id: 11, value: '99999', reasoning: 'x' })).error, /lower than the regular price/);
  const cc = await owner.get(`/businesses/${A}/cloudy`).expect(200);
  assert.match(cc.text, /data-pending-store>[\s\S]*Glow Serum: 15000 → 16500/);
  const id = r.result.change_id;
  const denied = await post(manager, A, `/changes/${id}/apply`);
  assert.equal(denied.status, 403); assert.equal(site.puts.length, 0);
  const ok = await post(owner, A, `/changes/${id}/apply`);
  assert.equal(ok.status, 302, ok.text.slice(0, 300));
  assert.deepEqual(site.puts.at(-1), { path: '/wp-json/wc/v3/products/11', body: { regular_price: '16500' } });
  const { rows: [ch] } = await pool.query('SELECT status, result, source FROM wordpress_changes WHERE id = $1', [id]);
  assert.equal(ch.status, 'applied'); assert.equal(ch.source, 'cloudy'); assert.match(ch.result, /read back/);
  assert.equal((await conn(A)).can_write, 'yes');
  // Applying twice does nothing more.
  assert.equal((await post(owner, A, `/changes/${id}/apply`)).status, 409);
  assert.equal(site.puts.length, 1);
});

test('a change that the store no longer matches is "stale" and never written', async () => {
  const r = await tool(A, 'prepare_store_update', { kind: 'stock_quantity', target_id: 11, value: '50', reasoning: 'Restocked' });
  products.get(11).stock_quantity = 7; // someone changed it in WooCommerce meanwhile
  const res = await post(owner, A, `/changes/${r.result.change_id}/apply`);
  assert.equal(res.status, 409); assert.match(res.text, /store changed since this was prepared/);
  assert.equal(site.puts.length, 1);
  const rej = await tool(A, 'prepare_store_update', { kind: 'product_status', target_id: 12, value: 'draft', reasoning: 'Out of stock' });
  assert.equal((await post(owner, A, `/changes/${rej.result.change_id}/reject`)).status, 302);
  assert.equal((await pool.query('SELECT status FROM wordpress_changes WHERE id = $1', [rej.result.change_id])).rows[0].status, 'rejected');
});

test('Execute: Cloudy may set low-impact order statuses only after the owner allows it; MCP never gets execute tools', async () => {
  let r = await tool(A, 'apply_store_order_status', { order_id: 502, status: 'completed' });
  assert.equal(r.ok, false); assert.match(r.error, /this needs "execute"/);
  await setLevel(A, 'wordpress', 'execute');
  r = await tool(A, 'apply_store_order_status', { order_id: 502, status: 'completed' });
  assert.equal(r.ok, true, r.error); assert.match(r.result.summary, /processing → completed/);
  assert.equal(orders.get(502).status, 'completed');
  r = await tool(A, 'apply_store_order_status', { order_id: 503, status: 'cancelled' });
  assert.equal(r.ok, false); assert.match(r.error, /needs the owner/);
  // MCP: execute tools are not listed and are refused; prepared work is marked as from an MCP client.
  const k = newApiKey();
  await pool.query("INSERT INTO api_keys (business_id, name, key_prefix, key_hash, allow_mcp) VALUES ($1, 'mcp', $2, $3, true)", [A, k.prefix, k.hash]);
  const list = await request(app).post('/mcp').set('authorization', `Bearer ${k.key}`).set('accept', 'application/json, text/event-stream').send({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
  const names = list.body.result.tools.map((t) => t.name);
  assert.ok(names.includes('store_orders') && names.includes('prepare_store_update') && !names.includes('apply_store_order_status'));
  r = await tool(A, 'apply_store_order_status', { order_id: 501, status: 'on-hold' }, 'mcp');
  assert.equal(r.ok, false); assert.match(r.error, /not available to outside MCP clients/);
  r = await tool(A, 'prepare_store_update', { kind: 'order_status', target_id: 503, value: 'cancelled', reasoning: 'Customer asked' }, 'mcp');
  assert.equal(r.ok, true, r.error);
  assert.equal((await pool.query('SELECT source FROM wordpress_changes WHERE id = $1', [r.result.change_id])).rows[0].source, 'mcp');
});

test('read-only credentials: applying fails honestly and the connection shows read-only', async () => {
  const r = await post(owner, A, '/connect', { site_url: SITE, auth_kind: 'woocommerce_key', login: CK_RO, secret: CS_RO });
  assert.equal(r.status, 302);
  const p = await tool(A, 'prepare_store_update', { kind: 'sale_price', target_id: 11, value: '14000', reasoning: 'Promo' });
  const res = await post(owner, A, `/changes/${p.result.change_id}/apply`);
  assert.equal(res.status, 409); assert.match(res.text, /do not have permission/);
  assert.equal((await conn(A)).can_write, 'no');
  assert.equal((await conn(A)).status, 'verified'); // reading still works
  await post(owner, A, '/connect', { site_url: SITE, auth_kind: 'woocommerce_key', login: CK, secret: CS });
});

test('revoked credentials: the connection needs attention at once, Cloudy stops using it, a re-check restores it', async () => {
  site.revoked = true;
  let r = await tool(A, 'store_orders', {});
  assert.equal(r.ok, false); assert.match(r.error, /refused the saved credentials/);
  assert.equal((await conn(A)).status, 'error');
  r = await tool(A, 'store_catalog', {});
  assert.equal(r.ok, false); assert.match(r.error, /is not connected/);
  const cc = await owner.get(`/businesses/${A}/cloudy`).expect(200);
  assert.match(cc.text, /data-connector="wordpress" data-connector-status="needs_attention"/);
  assert.match(cc.text, /data-integration-errors>[\s\S]*refused the saved credentials/);
  site.revoked = false;
  assert.equal((await post(owner, A, '/check')).status, 302);
  assert.equal((await conn(A)).status, 'verified');
  assert.equal((await tool(A, 'store_catalog', {})).ok, true);
});

test('a WordPress-only site (Application Password): pages and posts readable, store tools say WooCommerce is missing', async () => {
  await setLevel(B, 'wordpress', 'read').catch(() => {});
  const r = await post(other, B, '/connect', { site_url: PLAIN, auth_kind: 'application_password', login: APP_USER, secret: APP_PASS });
  assert.equal(r.status, 302, r.text.slice(0, 300));
  const c = await conn(B);
  assert.equal(c.has_woocommerce, false); assert.equal(c.can_write, 'yes');
  const content = await tool(B, 'site_content', {});
  assert.equal(content.ok, true, content.error); assert.equal(content.result.pages[0].title, 'About us'); assert.equal(content.result.posts_total, 12);
  assert.equal(content.result.posts[1].link, null); // only http(s) links are kept
  const cat = await tool(B, 'store_catalog', {});
  assert.equal(cat.ok, false); assert.match(cat.error, /WooCommerce is not active/);
  // A WooCommerce key needs WooCommerce.
  const bad = await post(other, B, '/connect', { site_url: PLAIN, auth_kind: 'woocommerce_key', login: CK, secret: CS });
  assert.equal(bad.status, 400); assert.match(bad.text, /WooCommerce is not active/);
});

test('isolation: another business cannot open, read, apply or reach this business\'s site', async () => {
  for (const path of ['', '/check', '/disconnect']) {
    const _csrf = await csrfToken(other, page(B));
    const res = path ? await other.post(`${page(A)}${path}`).type('form').send({ _csrf }) : await other.get(page(A));
    assert.ok([403, 404].includes(res.status), `${path}: ${res.status}`);
  }
  const { rows: [ch] } = await pool.query("SELECT id FROM wordpress_changes WHERE business_id = $1 AND status = 'proposed' LIMIT 1", [A]);
  // B's owner, on B's own page, with A's change number: not found (changes are looked up inside B only).
  assert.equal((await post(other, B, `/changes/${ch.id}/apply`)).status, 404);
  assert.equal((await post(other, B, `/changes/${ch.id}/reject`)).status, 404);
  assert.equal((await pool.query('SELECT status FROM wordpress_changes WHERE id = $1', [ch.id])).rows[0].status, 'proposed');
  // B's Cloudy reads B's site (WordPress only) and never A's store.
  const before = site.requests.length;
  await tool(B, 'store_orders', {});
  assert.ok(site.requests.slice(before).every((x) => !x.path.startsWith('/glow')));
});

test('disconnecting removes the credentials and marks waiting changes stale', async () => {
  assert.equal((await post(owner, A, '/disconnect')).status, 302);
  assert.equal(await conn(A), undefined);
  const { rows } = await pool.query("SELECT count(*)::int AS n FROM wordpress_changes WHERE business_id = $1 AND status = 'proposed'", [A]);
  assert.equal(rows[0].n, 0);
  const r = await tool(A, 'store_catalog', {});
  assert.equal(r.ok, false); assert.match(r.error, /not connected/);
  const { rows: audit } = await pool.query("SELECT action FROM audit_log WHERE business_id = $1 AND action LIKE 'wordpress.%' ORDER BY id", [A]);
  assert.ok(['wordpress.connected', 'wordpress.change_applied', 'wordpress.change_stale', 'wordpress.change_rejected', 'wordpress.checked', 'wordpress.disconnected'].every((a) => audit.some((x) => x.action === a)));
});
