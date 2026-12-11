// Live business-isolation audit against the deployed service, with two ordinary test businesses (A and B) whose
// owners a person created beforehand (Super Admin → Businesses → New with an owner invitation, or a one-time test
// registration link). The audit signs in with the normal business login only; no Super Admin account is used and no
// Super Admin credential is read. A invites a staff member (link shown on the page; nothing is emailed). Then:
//   1. signed out: every workspace route of A (GET and POST) — sign-in required, nothing of A shown;
//   2. B inside A's workspace and A inside B's: every route (GET and POST) — 404, nothing of the other shown;
//   3. B in its own workspace with A's record IDs in the URL: every ID route (GET and POST);
//   4. tampered requests: business_id in forms, B's API key on A's page, role / admin fields;
//   5. search, exports, analytics and activity as B; 6. the Super Admin area as A, B and A's staff;
//   7. A's staff member outside their role and in B; 8. files: drafts, previews, order links;
//   9. A's records unchanged and still visible to A; 10. one browser: A signs out, B signs in;
//  11. signed-in pages are not stored (Cache-Control: no-store); 12. mobile API (/api/v1) with the other business's
//      IDs; 13. MCP (Cloudy tools) with each business's own key: only its own data, execute tools refused;
//  14. background jobs: after the workers' next cycle, B still sees nothing of A;
//  15. clean-up: the three test passwords are replaced, and the original passwords are refused.
// Route lists are read from the route files, so new routes are swept automatically. Uses only made-up test data
// (run tag, "(test)", @skyfly.invalid); creates one test order (marked test) in each business. Makes no AI call, sends
// no email or message, connects no Meta, payment or other external account. Prints no secrets.
//
//   SKYFLY_URL=https://getskyfly.com SKYFLY_ISO_A_EMAIL=… SKYFLY_ISO_A_PASSWORD=… SKYFLY_ISO_B_EMAIL=… SKYFLY_ISO_B_PASSWORD=… \
//     node test/e2e/live-isolation.e2e.js
import { randomBytes } from 'node:crypto';
import { routesOf, workspaceRoutes, ruleOf } from '../lib/workspace-routes.js';

const SKYFLY = (process.env.SKYFLY_URL || '').replace(/\/+$/, '');
if (!/^https:\/\/[a-z0-9-]+\.onrender\.com$|^https:\/\/getskyfly\.com$|^http:\/\/localhost:\d+$/.test(SKYFLY)) throw new Error('Set SKYFLY_URL');
const RUN = String(process.env.GITHUB_RUN_ID || Date.now()).slice(-8);
const PASSWORD = `Iso-${randomBytes(9).toString('base64url')}`;
const TAG = { A: `SkillForge${RUN}`, B: `Beta${RUN}` };
// Business names: A is "Skill Forge", B a separate test business. All labelled "(test)".
const bizName = (tag) => (tag === TAG.A ? `Skill Forge ${tag} (test)` : `Isolation ${tag} (test)`);

let failed = 0; let passed = 0;
const stats = { requests: 0, crossTenant: 0, blocked: 0, leaks: 0, unauth: 0 };
async function step(name, fn) {
  try { const info = await fn(); passed += 1; console.log(`PASS  ${name}${info ? ` — ${info}` : ''}`); }
  catch (err) { failed += 1; console.log(`FAIL  ${name} — ${String(err.message).split('\n')[0].slice(0, 600)}`); }
}
const assert = (c, m) => { if (!c) throw new Error(m); };

// A browser-like session: cookies, CSRF token, no automatic redirects.
class Session {
  constructor() { this.cookies = new Map(); }
  async req(method, path, { form = null, body = null, headers = {} } = {}) {
    const h = { ...headers, cookie: [...this.cookies].map(([k, v]) => `${k}=${v}`).join('; ') };
    let payload;
    if (form) { h['content-type'] = 'application/x-www-form-urlencoded'; payload = new URLSearchParams(Object.entries(form).flatMap(([k, v]) => (Array.isArray(v) ? v.map((x) => [k, x]) : [[k, String(v)]]))).toString(); }
    if (body) payload = body;
    stats.requests += 1;
    for (let attempt = 0; ; attempt += 1) {
      try {
        const res = await fetch(SKYFLY + path, { method, headers: h, body: payload, redirect: 'manual' });
        for (const c of res.headers.getSetCookie?.() ?? []) { const [kv] = c.split(';'); const i = kv.indexOf('='); this.cookies.set(kv.slice(0, i), kv.slice(i + 1)); }
        const text = await res.text();
        if (res.status === 429 && attempt < 3) { await new Promise((r) => setTimeout(r, 20000)); continue; }
        return { status: res.status, location: res.headers.get('location') || '', text, type: res.headers.get('content-type') || '', cacheControl: res.headers.get('cache-control') || '' };
      } catch (err) { if (attempt >= 2) throw err; await new Promise((r) => setTimeout(r, 3000)); }
    }
  }
  get(path) { return this.req('GET', path); }
  async csrf(path = '/login') {
    const r = await this.get(path);
    const m = r.text.match(/name="_csrf" value="([^"]+)"/);
    if (m) this.token = m[1];
    if (!this.token) throw new Error(`no CSRF token on ${path} (HTTP ${r.status})`);
    return this.token;
  }
  async post(path, form = {}, csrfFrom = null) {
    if (csrfFrom || !this.token) await this.csrf(csrfFrom || '/login');
    return this.req('POST', path, { form: { _csrf: this.token, ...form } });
  }
}

// ---- routes: every workspace section, read from workspace.js (shared with test/isolation-sweep.test.js)
const adminRoutes = () => routesOf('admin.js').filter(([, p]) => (p === '/admin' || p.startsWith('/admin/')) && p !== '/admin/login' && p !== '/admin/logout');
const PLACEHOLDER = 2147480000; // an ID no record has (for record types this run cannot create)
const fill = (path, prefix, ids) => path.replace(/:(\w+)(\([^)]*\))?/g, (_, name, choice) => {
  if (choice) return choice.slice(1, -1).split('|')[0];
  const byId = { '/checkouts': ids.checkout, '/google-sheets': ids.sheet, '/pixels': ids.pixel };
  return String((name === 'id' ? byId[prefix] : ids[name]) ?? PLACEHOLDER);
});

const A = { s: new Session() }; const B = { s: new Session() }; const staff = { s: new Session() }; const anon = new Session();
const ISO = { A: [process.env.SKYFLY_ISO_A_EMAIL || '', process.env.SKYFLY_ISO_A_PASSWORD || ''], B: [process.env.SKYFLY_ISO_B_EMAIL || '', process.env.SKYFLY_ISO_B_PASSWORD || ''] };
// Only this mode exists: two ordinary owner accounts made by a person. (The older Super Admin and public-registration
// modes were removed: no Super Admin credential is ever given to this audit.)
if (!(ISO.A[0] && ISO.A[1] && ISO.B[0] && ISO.B[1])) {
  console.log('NOT RUN  Set SKYFLY_ISO_A_EMAIL / _PASSWORD and SKYFLY_ISO_B_EMAIL / _PASSWORD (two ordinary test business owners).');
  process.exit(1);
}
const STAFF_EMAIL = `e2e-iso-staff-${RUN}@skyfly.invalid`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// A business owner registered by a person through a one-time test link signs in with the normal business login.
async function signIn(who, [email, password], label) {
  await who.s.csrf('/login');
  const r = await who.s.req('POST', '/login', { form: { _csrf: who.s.token, email, password } });
  assert(r.status === 302 && !/\/login/.test(r.location), `${label} sign-in: HTTP ${r.status} → ${r.location || '(no redirect)'}`);
  const home = await who.s.get('/');
  const to = home.location || r.location;
  assert(!/verify-email/.test(to), `${label}: the email address is not confirmed yet (open the confirmation email first)`);
  who.business = Number((to.match(/\/businesses\/(\d+)/) || [])[1]);
  assert(who.business, `${label}: no business after sign-in (→ ${to})`);
  who.base = `/businesses/${who.business}`;
  who.email = email; who.password = password;
  who.s.token = null; await who.s.csrf(who.base);
}
const markers = (tag = TAG.A) => [tag, tag.toLowerCase(), ...(tag === TAG.A ? [`+23480${RUN.slice(-8)}`] : [])];
const leaks = (text, tag = TAG.A) => markers(tag).filter((m) => String(text ?? '').toLowerCase().includes(m.toLowerCase()));

const idFrom = (r, re) => { const m = (r.location + r.text).match(re); return m ? Number(m[1]) : undefined; };

// One of each record type for a business, through the dashboard.
async function seed(who, tag) {
  const { s, base } = who; const made = [];
  const ok = (name, id) => { if (id) made.push(name); return id; };
  let r = await s.post(`${base}/settings`, { name: bizName(tag), whatsapp_number: tag === TAG.A ? `+23480${RUN.slice(-8)}` : '+234 800 000 0002', order_prefix: tag.slice(0, 2).toUpperCase(), currency: 'NGN' });
  if (r.status === 302) made.push('settings+WhatsApp');
  r = await s.post(`${base}/products`, { code: `${tag.toLowerCase()}-cream`, name: `${tag} Cream`, price: '5,000', description: `${tag} secret description` });
  r = await s.get(`${base}/products`);
  who.productId = ok('product', idFrom(r, new RegExp(`products/(\\d+)"[^>]*>(?:(?!</form>)[\\s\\S])*${tag.toLowerCase()}-cream`)) ?? idFrom(r, /action="[^"]*\/products\/(\d+)"/));
  r = await s.post(`${base}/landing-pages`, { name: `${tag} Page`, slug: `${tag.toLowerCase()}-page`, status: 'draft', products: who.productId ?? '', order_destination: 'skyfly' });
  const pageInList = async () => { const t = (await s.get(`${base}/landing-pages`)).text; const k = t.indexOf(`>${tag} Page `); return k < 0 ? undefined : Number((t.slice(k).match(/orders\?page=(\d+)"|landing-pages\/(\d+)"/) || []).slice(1).find(Boolean)) || undefined; };
  who.pageId = ok('landing page', idFrom(r, /landing-pages\/(\d+)/) ?? await pageInList());
  if (!who.pageId) who.pageError = `landing page: HTTP ${r.status} ${r.location} ${(r.text.match(/role="alert">([^<]+)/) || [])[1] ?? ''}`;
  // An active page (takes orders), for the API test: B's key must be refused on it.
  r = await s.post(`${base}/landing-pages`, { name: `${tag} Live`, slug: `${tag.toLowerCase()}-live`, status: 'active', products: who.productId ?? '', order_destination: 'skyfly' });
  who.livePageId = ok('active landing page', idFrom(r, /landing-pages\/(\d+)/) ?? (r.status === 302 ? -1 : undefined));
  // An uploaded page (files + version): HTML with a marker, as a draft.
  const fd = new FormData();
  fd.set('_csrf', s.token); fd.set('name', `${tag} Upload`);
  fd.set('file', new Blob([`<!doctype html><html><head><title>${tag} upload</title></head><body><h1>${tag} private draft</h1><form><input name="name"><button>Order</button></form></body></html>`], { type: 'text/html' }), `${tag.toLowerCase()}-upload.html`);
  r = await s.req('POST', `${base}/landing-pages/upload`, { body: fd });
  who.uploadPageId = idFrom(r, /landing-pages\/(\d+)/);
  if (who.uploadPageId) {
    const detail = await s.get(`${base}/landing-pages/${who.uploadPageId}`);
    who.versionId = ok('page version (uploaded files)', idFrom(detail, /versions\/(\d+)\/edit/) ?? idFrom(detail, /_(?:sandbox|preview)\/(\d+)\//));
    who.previewPath = (detail.text.match(/(\/_(?:sandbox|preview)\/\d+\/[A-Za-z0-9._-]+\/)/) || [])[1];
    who.uploadSlug = (detail.text.match(/\/p\/([a-z0-9-]+)\//) || [])[1] ?? `${tag.toLowerCase()}-upload`;
  }
  r = await s.post(`${base}/pixels`, { platform: 'meta', name: `${tag} Pixel`, pixel_id: `97${RUN.slice(-8)}${tag === TAG.A ? '01' : '02'}`.slice(0, 16), enabled: 'on', all_pages: 'on', events: ['PageView', 'Purchase'] });
  who.pixel = ok('Meta pixel', idFrom(r, /pixels\/(\d+)/) ?? idFrom(await s.get(`${base}/pixels`), /pixels\/(\d+)\/edit/));
  r = await s.post(`${base}/pixels`, { platform: 'tiktok', name: `${tag} TikTok`, pixel_id: `C${RUN}${tag === TAG.A ? 'AAAA' : 'BBBB'}ISO`.toUpperCase().slice(0, 20), enabled: 'on', all_pages: 'on', events: ['PageView'] });
  if (r.status === 302) made.push('TikTok pixel');
  r = await s.post(`${base}/email/templates`, { name: `${tag} Template`, subject: `${tag} subject`, body: 'Hello' });
  who.templateId = ok('email template', idFrom(r, /templates\/(\d+)/));
  r = await s.post(`${base}/email/automations`, { preset: 'post_purchase' });
  who.automationId = ok('email automation', idFrom(r, /automations\/(\d+)/));
  r = await s.post(`${base}/email-contacts`, { name: `${tag} Contact`, email: `${tag.toLowerCase()}-contact@skyfly.invalid`, marketing_consent: 'on', consent_source: 'test' });
  who.contactId = ok('customer contact', idFrom(await s.get(`${base}/email-contacts`), /email-contacts\/(\d+)"/));
  r = await s.post(`${base}/api-keys`, { name: `${tag} Key` });
  who.apiKey = (r.text.match(/\b(sky_[A-Za-z0-9_-]{20,})/) || [])[1];
  who.keyId = ok('API key', idFrom(r, /api-keys\/(\d+)\/revoke/));
  // A second key with "Allow MCP access" (Cloudy tools for outside AI clients; read and prepare tools only).
  r = await s.post(`${base}/api-keys`, { name: `${tag} MCP key`, allow_mcp: '1' });
  who.mcpKey = ok('MCP key', (r.text.match(/\b(sky_[A-Za-z0-9_-]{20,})/) || [])[1]);
  who.mcpKeyId = idFrom(r, /api-keys\/(\d+)\/revoke/); // the newest key is listed first
  r = await s.post(`${base}/orders/new`, { name: `${tag} Testcustomer`, phone: tag === TAG.A ? `+23480${RUN.slice(-8)}` : '+234 800 000 0002', address: `1 ${tag} Test Street`, state: 'Lagos',
    product_0: who.productId ?? '', quantity_0: 1, price_0: '5,000', status: 'pending', payment_status: 'unpaid' });
  who.orderId = ok('order (marked test)', idFrom(r, /orders\/(\d+)/));
  if (who.orderId) {
    await s.post(`${base}/orders/${who.orderId}/test`, { is_test: 'true' });
    const o = await s.get(`${base}/orders/${who.orderId}`);
    who.orderRef = (o.text.match(/\b([A-Z]{2,4}-[A-Z0-9]{6,8})\b/) || [])[1];
  }
  // Branding, guided setup answers (owner only), a Cloudy task and the AI Media Buyer business profile. None of
  // these call an AI service or Meta. (Ad Finance amounts need a connected Meta ad account, so the Ad Finance routes
  // are swept with placeholder IDs; no Meta account is connected by this audit.)
  r = await s.post(`${base}/branding`, { display_name: `${tag} Brand`, tagline: `${tag} tagline`, primary_color: '#123456', accent_color: '#654321' });
  if (r.status === 302) made.push('branding');
  r = await s.post(`${base}/welcome/business`, { business_type: 'products', industry: 'Beauty and skincare', location: `${tag} Town, Lagos`, website: '' });
  if (r.status === 302) made.push('guided setup answers');
  r = await s.post(`${base}/cloudy/tasks`, { title: `${tag} Cloudy task`, details: `${tag} task details`, due_in_days: '3' });
  who.taskId = idFrom(await s.get(`${base}/cloudy`), /cloudy\/tasks\/(\d+)\/done/);
  if (who.taskId) made.push('Cloudy task');
  r = await s.post(`${base}/media-buyer/profile`, { industry: `${tag} Industry`, business_location: `${tag} Town`, offer: `${tag} offer` });
  if (r.status === 302) made.push('AI Media Buyer profile');
  return made;
}

const BODY = (ids) => ({ status: 'cancelled', payment_status: 'paid', name: 'HACKED', role: 'owner', email: 'hacker@skyfly.invalid', price: '1', subject: 'x', body: 'x',
  enabled: 'on', delay_days: '1', template_id: String(ids.templateId ?? ''), version_id: String(ids.versionId ?? ''), product_ids: String(ids.productId ?? ''),
  products: String(ids.productId ?? ''), page_id: String(ids.pageId ?? ''), connection_id: String(ids.sheet ?? ''), business_id: String(ids.business), domain: 'hack.example.com', is_test: '0' });

async function aView() {
  // What A sees of its own records (to compare before/after).
  const parts = [];
  for (const p of ['/products', '/landing-pages', '/pixels', '/email', '/email-contacts', '/api-keys', '/team', '/settings', '/branding', '/cloudy', '/media-buyer', '/media-buyer/finance', A.orderId ? `/orders/${A.orderId}` : '/orders']) {
    const r = await A.s.get(A.base + p);
    // The Ad Finance history shows the owner every refused attempt ("Refused (no permission)"): a security record
    // added by the attacks, not a change to A's data, so those rows are left out of the comparison.
    if (p === '/media-buyer/finance') r.text = r.text.replace(/<tr\b(?:(?!<\/tr>)[\s\S])*Refused \(no permission\)(?:(?!<\/tr>)[\s\S])*<\/tr>/g, '');
    parts.push(`${p}:${r.status}:${(r.text.replace(/name="_csrf" value="[^"]+"|nonce="[^"]+"|\d{4}-\d\d-\d\dT[\d:.]+Z?|\b\d+ (?:seconds?|minutes?|hours?) ago\b/g, '').match(new RegExp(TAG.A, 'gi')) || []).length}`);
  }
  return parts.join(' ');
}

try {
  await step('Setup: test businesses A and B (ordinary owner accounts made by a person) sign in with the normal business login', async () => {
    await signIn(A, ISO.A, 'A'); await signIn(B, ISO.B, 'B');
    assert(A.business !== B.business, 'A and B are the same business');
    for (const [w, n] of [[A, 'A'], [B, 'B']]) assert((await w.s.get('/admin')).status === 404, `${n} reached /admin (it must be an ordinary account, never a Super Admin)`);
    return `A = business #${A.business}, B = business #${B.business}; neither is a Super Admin`;
  });
  if (!A.business || !B.business) throw new Error('setup failed');

  await step('Setup: one of each record type in each business, through the dashboard', async () => {
    const a = await seed(A, TAG.A); const b = await seed(B, TAG.B);
    assert(A.productId && A.pageId && A.orderId && A.pixel, `A is missing core records (made: ${a.join(', ')}; ${A.pageError ?? ''})`);
    return `A: ${a.join(', ')} | B: ${b.length} record types`;
  });

  await step("Setup: A invites a staff member, who joins A as Staff", async () => {
    // With an email sender switched on, Skyfly would email the invitation (to an address that cannot receive mail)
    // instead of showing the link. This audit never sends email, so it stops here in that case.
    const fp = await anon.get('/forgot-password');
    assert(/data-reset-unavailable/.test(fp.text), 'Skyfly\'s email sender is switched on: the invitation would be emailed. Run this audit while email is off (nothing was sent).');
    const r = await A.s.post(`${A.base}/team/invite`, { email: STAFF_EMAIL, role: 'staff' });
    const link = (r.text.match(/\/invite\/([A-Za-z0-9_-]+)/) || [])[1];
    assert(link, `no invitation link on the page (HTTP ${r.status})`);
    A.inviteId = idFrom(await A.s.get(`${A.base}/team`), /invites\/(\d+)\/revoke/);
    await staff.s.csrf(`/invite/${link}`);
    const j = await staff.s.post(`/invite/${link}`, { name: `${TAG.A} Staff`, password: PASSWORD });
    assert(j.status === 302, `joining: HTTP ${j.status}`);
    const team = await A.s.get(`${A.base}/team`);
    A.userId = idFrom(team, /members\/(\d+)\/role/);
    staff.s.token = null; await staff.s.csrf(`${A.base}/orders`);
    return `staff user #${A.userId ?? '?'} in business #${A.business}`;
  });

  const routes = workspaceRoutes();
  const beforeA = await aView();

  await step(`Signed out: all ${routes.length} workspace routes of A (GET and POST) require sign-in and show nothing of A`, async () => {
    const bad = [];
    for (const [m, p, prefix] of routes) {
      const url = A.base + fill(p, prefix, A);
      const r = m === 'get' ? await anon.get(url) : await anon.req('POST', url, { form: BODY(A) });
      stats.unauth += 1;
      const okStatus = m === 'get' ? r.status === 302 && /\/login/.test(r.location) : [302, 403, 404].includes(r.status) && (r.status !== 302 || /\/login/.test(r.location));
      if (okStatus) stats.blocked += 1;
      if (!okStatus || leaks(r.text).length) bad.push(`${m.toUpperCase()} ${url} → ${r.status} ${r.location}`);
    }
    assert(!bad.length, bad.slice(0, 5).join('; '));
    return `${routes.length} requests: GET → /login, POST → refused`;
  });

  await step(`B inside A's workspace: all ${routes.length} routes (GET and POST, A's real record IDs) → 404, nothing of A shown`, async () => {
    const bad = [];
    for (const [m, p, prefix] of routes) {
      const url = A.base + fill(p, prefix, A);
      const r = m === 'get' ? await B.s.get(url) : await B.s.req('POST', url, { form: { _csrf: B.s.token, ...BODY(A) } });
      stats.crossTenant += 1;
      if (r.status === 404) stats.blocked += 1;
      const l = leaks(r.text);
      if (l.length) stats.leaks += 1;
      if (r.status !== 404 || l.length) bad.push(`${m.toUpperCase()} ${url} → ${r.status}${l.length ? ' LEAK' : ''}`);
    }
    assert(!bad.length, bad.slice(0, 5).join('; '));
    return `${routes.length} requests, all 404`;
  });

  for (const [attacker, victim, an, vn] of [[A, B, 'A', 'B']]) {
    await step(`${an} inside ${vn}'s workspace: all ${routes.length} routes (GET and POST, ${vn}'s real record IDs) → 404, nothing of ${vn} shown`, async () => {
      const bad = [];
      for (const [m, p, prefix] of routes) {
        const url = victim.base + fill(p, prefix, victim);
        const r = m === 'get' ? await attacker.s.get(url) : await attacker.s.req('POST', url, { form: { _csrf: attacker.s.token, ...BODY(victim) } });
        stats.crossTenant += 1;
        if (r.status === 404) stats.blocked += 1;
        const l = leaks(r.text, TAG[vn]);
        if (l.length) stats.leaks += 1;
        if (r.status !== 404 || l.length) bad.push(`${m.toUpperCase()} ${url} → ${r.status}${l.length ? ' LEAK' : ''}`);
      }
      assert(!bad.length, bad.slice(0, 5).join('; '));
      return `${routes.length} requests, all 404`;
    });
  }

  await step("B in its own workspace with A's record IDs in the URL (every ID route, GET and POST): nothing of A shown or changed", async () => {
    const bad = []; let n = 0;
    for (const [m, p, prefix] of routes.filter(([, x]) => x.includes(':'))) {
      const url = B.base + fill(p, prefix, A);
      const r = m === 'get' ? await B.s.get(url) : await B.s.req('POST', url, { form: { _csrf: B.s.token, ...BODY(A) } });
      n += 1; stats.crossTenant += 1;
      const blockedOk = [302, 400, 403, 404, 409].includes(r.status) && !(m === 'post' && r.status === 302 && !/error|not.found/i.test(r.location) && r.location.includes(String(A.business)));
      const l = leaks(r.text);
      if (l.length) stats.leaks += 1;
      if (m === 'get' && r.status === 200) bad.push(`GET ${url} → 200`);
      else if (r.status >= 500) bad.push(`${m.toUpperCase()} ${url} → ${r.status}`);
      else if (l.length) bad.push(`${m.toUpperCase()} ${url} → ${r.status} LEAK ${l.join(',')}`);
      else if (blockedOk) stats.blocked += 1;
    }
    assert(!bad.length, bad.slice(0, 5).join('; '));
    return `${n} ID-based requests with A's IDs: none answered with A's data`;
  });

  await step("Tampered forms: B creates a landing page with business_id = A; B's product IDs → A's page", async () => {
    const before = (await A.s.get(`${A.base}/landing-pages`)).text.match(/Hijack/g)?.length ?? 0;
    const r = await B.s.post(`${B.base}/landing-pages`, { name: `Hijack ${RUN}`, slug: `hijack-${RUN}`, status: 'draft', business_id: String(A.business), products: String(A.productId) });
    const after = (await A.s.get(`${A.base}/landing-pages`)).text.match(/Hijack/g)?.length ?? 0;
    assert(after === before, 'a page appeared in A');
    stats.crossTenant += 1; stats.blocked += 1;
    return `HTTP ${r.status}; A's landing pages unchanged`;
  });

  await step("API: B's API key cannot place an order on A's page, and an unknown key is refused", async () => {
    stats.crossTenant += 1;
    assert(B.apiKey, "B's API key was not shown once after creation");
    assert(A.livePageId, "A's active page was not created");
    const order = { landingPage: `${TAG.A.toLowerCase()}-live`, customer: { name: 'Api Hijack', phone: '+2348000000009', address: '1 Test Street', state: 'Lagos' }, items: [{ product: `${TAG.A.toLowerCase()}-cream`, quantity: 1 }], idempotencyKey: `iso-${RUN}-hijack-0000` };
    const r = await fetch(`${SKYFLY}/api/public/orders`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${B.apiKey}` }, body: JSON.stringify(order) });
    const t = await r.text();
    assert(r.status === 403 && /FORBIDDEN/.test(t) && !/"reference"/.test(t), `B's key on A's active page: HTTP ${r.status} ${t.slice(0, 160)}`);
    stats.blocked += 1;
    const u = await fetch(`${SKYFLY}/api/public/orders`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer sky_000000000000000000000000000000000' }, body: JSON.stringify(order) });
    assert(u.status === 401, `unknown key: HTTP ${u.status}`);
    return `B's key on A's active page → HTTP 403 FORBIDDEN (no order); unknown key → 401`;
  });

  await step('Search, exports, reports and analytics as B: nothing of A', async () => {
    // Queries match both businesses' test records (A's would show its marker); they never contain the marker themselves.
    const paths = ['/orders?q=Testcustomer', '/orders?q=Test+Street', '/orders/export.csv', '/email-contacts?q=contact', '/email-contacts/export.csv', '/google-sheets/export.csv', '/customers?q=Testcustomer', '/analytics', '/activity', '/?days=90', '/checkouts', '/subscription', '/integrations'];
    const bad = [];
    for (const p of paths) {
      const r = await B.s.get(B.base + p);
      stats.crossTenant += 1;
      if (leaks(r.text).length) bad.push(`${p} LEAK`); else stats.blocked += 1;
      if (r.status >= 500) bad.push(`${p} → ${r.status}`);
    }
    assert(!bad.length, bad.join('; '));
    return `${paths.length} views/exports checked`;
  });

  await step(`Super Admin area: A, B and A's staff get 404 on all ${adminRoutes().length} Super Admin routes (GET and POST)`, async () => {
    const bad = [];
    for (const who of [A.s, B.s, staff.s]) for (const [m, p] of adminRoutes()) {
      const url = p.replace(/:(\w+)(\([^)]*\))?/g, (_, n, c) => (c ? c.slice(1, -1).split('|')[0] : String(n === 'id' ? A.business : PLACEHOLDER)));
      const r = m === 'get' ? await who.get(url) : await who.req('POST', url, { form: { _csrf: who.token, email: 'x@skyfly.invalid', password: PASSWORD, client_signup: 'open' } });
      stats.crossTenant += 1;
      if (r.status === 404) stats.blocked += 1; else bad.push(`${m.toUpperCase()} ${url} → ${r.status}`);
    }
    for (const who of [A.s, B.s]) { const r = await who.get('/admin/login'); if (r.status !== 404) bad.push(`/admin/login → ${r.status}`); }
    assert(!bad.length, bad.slice(0, 5).join('; '));
    return `${adminRoutes().length * 3} requests, all 404 (registration with "admin" fields gave no Super Admin)`;
  });

  await step('Role escalation: staff cannot make themself owner, A cannot gain Super Admin through settings or team forms', async () => {
    const bad = [];
    if (A.userId) {
      const r = await staff.s.req('POST', `${A.base}/team/members/${A.userId}/role`, { form: { _csrf: staff.s.token, role: 'owner' } });
      if (r.status !== 403) bad.push(`staff role change → ${r.status}`);
    }
    await A.s.post(`${A.base}/settings`, { name: bizName(TAG.A), whatsapp_number: `+23480${RUN.slice(-8)}`, order_prefix: 'AL', currency: 'NGN', is_platform_admin: 'true', role: 'admin' });
    await A.s.post(`${A.base}/team/invite`, { email: `e2e-iso-x-${RUN}@skyfly.invalid`, role: 'admin' });
    if ((await A.s.get('/admin')).status !== 404) bad.push('A reached /admin');
    const team = await A.s.get(`${A.base}/team`);
    if (/e2e-iso-x-/.test(team.text) && />\s*(Admin|Super Admin)\s*</.test(team.text)) bad.push('an "admin" role was accepted');
    stats.crossTenant += 3;
    assert(!bad.length, bad.join('; '));
    stats.blocked += 3;
    return 'staff → 403; /admin still 404 for A';
  });

  await step("Staff of A: every section outside the staff role (GET and POST) → 403, nothing of A changed; Business B → 404", async () => {
    const out = [];
    const o = await staff.s.get(`${A.base}/orders`);
    assert(o.status === 200, `orders → ${o.status}`);
    const refused = routes.filter(([, p, prefix]) => !['member', 'orders'].includes(ruleOf(p, prefix)));
    for (const [m, p, prefix] of refused) {
      const url = A.base + fill(p, prefix, A);
      const r = m === 'get' ? await staff.s.get(url) : await staff.s.req('POST', url, { form: { _csrf: staff.s.token, ...BODY(A) } });
      stats.crossTenant += 1;
      if (r.status === 403) stats.blocked += 1; else out.push(`${m.toUpperCase()} ${p} → ${r.status}`);
    }
    for (const p of ['', '/orders', B.orderId ? `/orders/${B.orderId}` : '/orders', '/branding', '/media-buyer/finance', '/welcome', '/cloudy']) {
      const r = await staff.s.get(B.base + p); stats.crossTenant += 1;
      if (r.status === 404) stats.blocked += 1; else out.push(`B${p} → ${r.status}`);
    }
    assert(!out.length, out.slice(0, 6).join('; '));
    // The owner sees the staff member's refused Ad Finance attempts in the Ad Finance history.
    const finPosts = refused.filter(([m, , prefix]) => m === 'post' && prefix === '/media-buyer/finance').length;
    const shown = ((await A.s.get(`${A.base}/media-buyer/finance`)).text.match(/Refused \(no permission\)/g) || []).length;
    assert(shown >= finPosts, `A's Ad Finance history shows ${shown} refused attempts, expected at least ${finPosts}`);
    return `orders 200; ${refused.length} requests outside the staff role → 403; ${finPosts} refused Ad Finance changes shown to the owner; Business B 404`;
  });

  await step('Files and public links: A\'s draft pages, uploaded files, previews and order page are not reachable without their secret', async () => {
    const out = [];
    // The URLs contain A's slug (and 404 pages may repeat it), so look for A's content, not its name.
    const content = (t) => [`${TAG.A} private draft`, `${TAG.A} Cream`, `${TAG.A} Testcustomer`, `${TAG.A} secret description`].filter((m) => String(t).includes(m));
    const refused = (r) => r.status === 404 || (r.status === 302 && /\/login/.test(r.location));
    for (const p of [`/p/${TAG.A.toLowerCase()}-page/`, `/p/${A.uploadSlug}/`, `/p/${A.uploadSlug}/index.html`, `/api/public/pages/${TAG.A.toLowerCase()}-page/catalog`, `/api/public/pages/${A.uploadSlug}/tracking`]) {
      const r = await anon.get(p);
      if (!refused(r) || content(r.text).length) out.push(`${p} → ${r.status}`);
    }
    if (A.versionId) for (const p of [`/_preview/${A.versionId}/0.bad/`, `/_sandbox/${A.versionId}/9999999999.bad/`, `/_preview/${A.versionId}/9999999999.${'0'.repeat(64)}/`]) {
      const r = await anon.get(p);
      if (!refused(r) || content(r.text).length) out.push(`${p} → ${r.status}`);
    }
    if (A.previewPath && B.versionId) {
      const swapped = A.previewPath.replace(/\/(\d+)\//, `/${B.versionId}/`);
      const r = await anon.get(swapped);
      if (!refused(r)) out.push(`A's preview token on B's version → ${r.status}`);
    }
    if (A.orderRef) for (const q of ['', '?t=', '?t=wrong-token-0000']) {
      const r = await anon.get(`/o/${A.orderRef}${q}`);
      if (r.status !== 404 || content(r.text).length) out.push(`/o/<A's order>${q} → ${r.status}`);
    }
    assert(!out.length, out.join('; '));
    return `drafts 404; tampered preview links 404; order page without token 404${A.previewPath ? '' : ' (no preview link shown on this deployment)'}`;
  });

  await step("A's records are unchanged after every attack, and A still sees them (the sweep did not pass because pages were broken)", async () => {
    const after = await aView();
    const was = beforeA.split(' '); const now = after.split(' ');
    assert(after === beforeA, `changed: ${now.filter((x) => !was.includes(x)).map((x) => `${x} (was ${was.find((y) => y.split(':')[0] === x.split(':')[0]) ?? '?'})`).join(', ')}`);
    assert(/\/products:200:[1-9]/.test(after) && /\/orders\/\d+:200:[1-9]/.test(after), `A cannot see its own records: ${after}`);
    return after;
  });
  await step('One browser: A signs out, B signs in on the same browser and sees only B (A\'s pages answer 404)', async () => {
    const shared = new Session();
    const signInOn = async ([email, password]) => {
      await shared.csrf('/login');
      const r = await shared.req('POST', '/login', { form: { _csrf: shared.token, email, password } });
      assert(r.status === 302 && !/\/login/.test(r.location), `sign-in: HTTP ${r.status}`);
      shared.token = null;
    };
    await signInOn(ISO.A);
    const own = await shared.get(`${A.base}/orders`);
    assert(own.status === 200 && leaks(own.text, TAG.A).length, `A cannot see its own orders on this browser (HTTP ${own.status})`);
    await shared.csrf(A.base);
    const out = await shared.req('POST', '/logout', { form: { _csrf: shared.token } });
    assert(out.status === 302, `sign-out: HTTP ${out.status}`);
    shared.token = null;
    const after = await shared.get(`${A.base}/orders`);
    assert(after.status === 302 && /\/login/.test(after.location), `after sign-out A's orders → ${after.status} ${after.location}`);
    await signInOn(ISO.B);
    const bad = [];
    for (const p of [A.base, `${A.base}/orders`, A.orderId ? `${A.base}/orders/${A.orderId}` : `${A.base}/products`, `${A.base}/settings`]) {
      stats.crossTenant += 1;
      const r = await shared.get(p);
      if (r.status !== 404 || leaks(r.text).length) bad.push(`${p} → ${r.status}`); else stats.blocked += 1;
    }
    const home = await shared.get(B.base);
    if (leaks(home.text).length) bad.push(`B's dashboard shows ${leaks(home.text).join(', ')}`);
    assert(!bad.length, bad.join('; '));
    return 'A\'s pages → sign-in after sign-out, then 404 for B on the same browser; B\'s dashboard shows nothing of A';
  });

  await step('Signed-in pages are never stored by the browser (Cache-Control: no-store) — dashboard, orders, an order, customers, settings', async () => {
    const out = [];
    for (const p of ['', '/orders', A.orderId ? `/orders/${A.orderId}` : '/orders', '/customers', '/settings']) {
      const r = await A.s.req('GET', A.base + p);
      const cc = r.cacheControl;
      if (!/(^|,\s*)no-store(,|$)/.test(cc)) out.push(`${p || '/'}: "${cc || '(none)'}"`);
    }
    assert(!out.length, `not marked no-store: ${out.join(', ')}`);
    return '5 pages: no-store';
  });

  await step('Mobile API (/api/v1): another business\'s IDs answer 404 and nothing of A is shown; each owner sees only its own business', async () => {
    const probe = await anon.req('GET', '/api/v1/');
    if (probe.status === 404) return 'switched off on this deployment (every /api/v1 route answers 404, so there is nothing to reach)';
    const login = async ([email, password]) => {
      const r = await anon.req('POST', '/api/v1/auth/login', { body: JSON.stringify({ email, password, device_name: `isolation audit ${RUN}` }), headers: { 'content-type': 'application/json' } });
      assert(r.status === 200, `app sign-in: HTTP ${r.status}`);
      return JSON.parse(r.text).access_token;
    };
    const api = (token, method, path, body) => anon.req(method, `/api/v1${path}`, { headers: { authorization: `Bearer ${token}`, ...(body ? { 'content-type': 'application/json' } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
    const tA = await login(ISO.A); const tB = await login(ISO.B);
    const bad = [];
    try {
      const ownA = await api(tA, 'GET', `/businesses/${A.business}`);
      if (ownA.status !== 200 || !leaks(ownA.text, TAG.A).length) bad.push(`A's own business → ${ownA.status}`);
      const ownB = await api(tB, 'GET', `/businesses/${B.business}`);
      if (ownB.status !== 200 || leaks(ownB.text).length) bad.push(`B's own business → ${ownB.status}${leaks(ownB.text).length ? ' (shows A)' : ''}`);
      const me = await api(tB, 'GET', '/me');
      if (leaks(me.text).length || me.text.includes(`"id":${A.business},`)) bad.push('B\'s /me lists A');
      const tries = [['GET', `/businesses/${A.business}`], ['GET', `/businesses/${A.business}/orders`], ['GET', `/businesses/${A.business}/orders/${A.orderId ?? PLACEHOLDER}`],
        ['GET', `/businesses/${A.business}/integrations`], ['GET', `/businesses/${A.business}/cloudy`], ['GET', `/businesses/${A.business}/subscription`], ['GET', `/businesses/${A.business}/logo`],
        ['GET', `/businesses/${B.business}/orders/${A.orderId ?? PLACEHOLDER}`], ['POST', `/businesses/${A.business}/orders/${A.orderId ?? PLACEHOLDER}/status`, { status: 'cancelled' }],
        ['POST', `/businesses/${B.business}/orders/${A.orderId ?? PLACEHOLDER}/status`, { status: 'cancelled' }]];
      for (const [m, p, body] of tries) {
        stats.crossTenant += 1;
        const r = await api(tB, m, p, body);
        if (r.status !== 404 || leaks(r.text).length) bad.push(`${m} ${p} → ${r.status}`); else stats.blocked += 1;
      }
    } finally {
      for (const t of [tA, tB]) await api(t, 'POST', '/auth/logout').catch(() => {});
    }
    assert(!bad.length, bad.join('; '));
    return 'each owner sees its own business; 10 requests with A\'s IDs as B → 404; the two app sessions were signed out';
  });

  await step('MCP (Cloudy tools for outside AI clients): each key sees only its own business; A\'s IDs and execute tools are refused', async () => {
    assert(A.mcpKey && B.mcpKey, 'no MCP key was created');
    const rpc = async (key, method, params = {}) => {
      const r = await anon.req('POST', '/mcp', { headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
      return { status: r.status, text: r.text, json: (() => { try { return JSON.parse(r.text); } catch { return null; } })() };
    };
    const bad = [];
    // Read tools that query Skyfly's own database only (no AI, no outside service).
    const reads = ['business_overview', 'sales_summary', 'list_orders', 'customer_insights', 'pending_work'];
    const list = await rpc(B.mcpKey, 'tools/list');
    const names = (list.json?.result?.tools ?? []).map((t) => t.name);
    if (list.status !== 200 || !reads.every((n) => names.includes(n))) bad.push(`tools/list → ${list.status}`);
    if (names.some((n) => ['update_order_status', 'complete_task', 'apply_store_order_status', 'notify_team_telegram'].includes(n))) bad.push('execute tools are offered to MCP clients');
    let aSeesOwn = false;
    for (const name of reads) {
      stats.crossTenant += 1;
      const rb = await rpc(B.mcpKey, 'tools/call', { name, arguments: {} });
      if (rb.status !== 200 || leaks(rb.text).length) bad.push(`B ${name} → ${rb.status}${leaks(rb.text).length ? ' (shows A)' : ''}`); else stats.blocked += 1;
      const ra = await rpc(A.mcpKey, 'tools/call', { name, arguments: {} });
      if (ra.status !== 200) bad.push(`A ${name} → ${ra.status}`);
      if (leaks(ra.text, TAG.A).length) aSeesOwn = true;
      if (leaks(ra.text, TAG.B).length) bad.push(`A ${name} shows B`);
    }
    if (!aSeesOwn) bad.push('A\'s own records do not appear in any of A\'s read tools');
    // Execute tools are refused to MCP clients, also with the other business's record IDs.
    for (const [name, args] of [['complete_task', { task_id: A.taskId ?? PLACEHOLDER }], ['update_order_status', { order_id: A.orderId ?? PLACEHOLDER, status: 'cancelled' }]]) {
      stats.crossTenant += 1;
      const r = await rpc(B.mcpKey, 'tools/call', { name, arguments: args });
      const refused = r.json?.error || r.json?.result?.isError;
      if (!refused) bad.push(`B ${name} with A's ID was not refused`); else stats.blocked += 1;
    }
    for (const key of ['sky_not-a-real-key-0000000000000000', A.apiKey ?? 'sky_none']) {
      const r = await rpc(key, 'tools/list');
      if (r.status !== 401) bad.push(`${key === A.apiKey ? 'a key without MCP access' : 'an unknown key'} → ${r.status}`);
    }
    assert(!bad.length, bad.join('; '));
    return `${reads.length} read tools per business: each sees only its own data; execute tools refused; unknown key and a key without MCP access → 401`;
  });

  await step('Background jobs: after the workers\' next cycle (70 s), B still sees nothing of A (orders, customers, email, activity, Cloudy, dashboard)', async () => {
    await sleep(70000);
    const bad = [];
    for (const p of ['', '/orders', '/customers', '/email', '/email-contacts', '/activity', '/cloudy', '/checkouts']) {
      stats.crossTenant += 1;
      const r = await B.s.get(B.base + p);
      if (leaks(r.text).length) bad.push(`${p || '/'} shows ${leaks(r.text).join(', ')}`); else stats.blocked += 1;
    }
    assert(!bad.length, bad.join('; '));
    return '8 of B\'s pages checked after the email, notification and copy workers ran';
  });

  await step('Clean-up: the four test API keys (A and B, normal and MCP) are revoked and then refused', async () => {
    const bad = [];
    for (const [w, n] of [[A, 'A'], [B, 'B']]) {
      for (const id of [w.keyId, w.mcpKeyId]) {
        if (!id) { bad.push(`${n}: a key ID is missing`); continue; }
        await w.s.csrf(`${w.base}/api-keys`);
        const r = await w.s.req('POST', `${w.base}/api-keys/${id}/revoke`, { form: { _csrf: w.s.token } });
        if (r.status !== 302) bad.push(`${n}: revoking key ${id} → HTTP ${r.status}`);
      }
    }
    // A revoked MCP key is refused like an unknown one.
    for (const [w, n] of [[A, 'A'], [B, 'B']]) {
      const r = await anon.req('POST', '/mcp', { headers: { authorization: `Bearer ${w.mcpKey}`, 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }) });
      if (r.status !== 401) bad.push(`${n}'s revoked MCP key → HTTP ${r.status}`);
    }
    // A revoked order key is refused before any order is looked at (401, not 403); nothing is created.
    for (const [w, n] of [[A, 'A'], [B, 'B']]) {
      const order = { landingPage: `${TAG.A.toLowerCase()}-live`, customer: { name: 'Revoked Key', phone: '+2348000000008', address: '1 Test Street', state: 'Lagos' }, items: [{ product: `${TAG.A.toLowerCase()}-cream`, quantity: 1 }], idempotencyKey: `iso-${RUN}-revoked-${n}00` };
      const r = await fetch(`${SKYFLY}/api/public/orders`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${w.apiKey}` }, body: JSON.stringify(order) });
      stats.requests += 1;
      if (r.status !== 401) bad.push(`${n}'s revoked API key → HTTP ${r.status}`);
    }
    assert(!bad.length, bad.join('; '));
    return 'A and B: 4 keys revoked; revoked MCP keys → 401; revoked order keys → 401';
  });
  await step('Clean-up: A, B and the staff member each replace their password with a random one nobody knows (the saved test passwords stop working; businesses and records kept, labelled test)', async () => {
    const out = [];
    for (const [w, current, n] of [[A, A.password, 'A'], [B, B.password, 'B'], [staff, PASSWORD, 'staff']]) {
      const fresh = `Gone-${randomBytes(18).toString('base64url')}`;
      await w.s.csrf('/account');
      const r = await w.s.req('POST', '/account/password', { form: { _csrf: w.s.token, current_password: current, password: fresh, confirm: fresh } });
      out.push(`${n}: ${r.status === 302 ? 'replaced' : `HTTP ${r.status}`}`);
    }
    assert(out.every((x) => x.endsWith('replaced')), out.join(', '));
    return out.join(', ');
  });
  await step('After clean-up: the original test passwords are refused (website and app), and neither account is a Super Admin', async () => {
    const bad = [];
    for (const [label, email, password] of [['A', ISO.A[0], ISO.A[1]], ['B', ISO.B[0], ISO.B[1]], ['staff', STAFF_EMAIL, PASSWORD]]) {
      const t = new Session();
      await t.csrf('/login');
      const r = await t.req('POST', '/login', { form: { _csrf: t.token, email, password } });
      if (r.status === 302 && !/\/login/.test(r.location)) bad.push(`${label}: the original password still signs in`);
      const app = await anon.req('POST', '/api/v1/auth/login', { body: JSON.stringify({ email, password }), headers: { 'content-type': 'application/json' } });
      if (app.status === 200) bad.push(`${label}: the original password still signs in to the app`);
    }
    for (const [w, n] of [[A, 'A'], [B, 'B']]) if ((await w.s.get('/admin')).status !== 404) bad.push(`${n} reaches /admin`);
    assert(!bad.length, bad.join('; '));
    return 'A, B and staff: original passwords refused; /admin 404 for A and B';
  });
} finally {
  console.log(`\nSUMMARY  requests ${stats.requests}; cross-business attempts ${stats.crossTenant}; signed-out attempts ${stats.unauth}; blocked ${stats.blocked}; responses showing another business's data ${stats.leaks}`);
  console.log(`SUMMARY  test businesses: A #${A.business ?? '?'}, B #${B.business ?? '?'}; staff of A: ${STAFF_EMAIL}`);
  console.log(failed ? `\n${failed} check(s) failed, ${passed} passed` : `\nAll ${passed} isolation checks passed`);
}
process.exit(failed ? 1 : 0);
