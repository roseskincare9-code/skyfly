// Live business-isolation audit against the deployed service. Creates its own two test businesses
// through public registration (Business A and Business B, "(test)", @skyfly.invalid addresses) and a
// staff member of A (by A's invitation), gives A one of each record type through the dashboard, then:
//   1. signed out: every workspace route of A (GET and POST) — sign-in required, nothing of A shown;
//   2. B inside A's workspace: every route (GET and POST) — 404, nothing of A shown;
//   3. B in its own workspace with A's record IDs in the URL: every ID route (GET and POST);
//   4. tampered requests: business_id in forms, B's API key on A's page, role / admin fields;
//   5. search, exports, analytics and activity as B; 6. the Super Admin area as A, B and A's staff;
//   7. A's staff member outside their role and in B; 8. files: drafts, previews, order links;
//   9. A's records unchanged and still visible to A.
// Route lists are read from the route files, so new routes are swept automatically. Uses only made-up
// test data; creates one test order (marked test) in A. Prints no secrets.
//
// How the two test businesses are made (in this order of preference):
//   - test-link accounts (SKYFLY_ISO_A_EMAIL / _PASSWORD and SKYFLY_ISO_B_EMAIL / _PASSWORD): two business owners a
//     person registered through two one-time test registration links (real bot check, real email confirmation).
//     The audit signs in as each with the normal business login. No Super Admin account is used. At the end each
//     test account's password is replaced by a random one nobody knows, so the saved passwords stop working.
//   - a Super Admin test account (SKYFLY_ADMIN_EMAIL / _PASSWORD), or open public registration (older modes).
//
//   SKYFLY_URL=https://getskyfly.com node test/e2e/live-isolation.e2e.js
import { randomBytes } from 'node:crypto';
import { routesOf, workspaceRoutes, ruleOf } from '../lib/workspace-routes.js';

const SKYFLY = (process.env.SKYFLY_URL || '').replace(/\/+$/, '');
if (!/^https:\/\/[a-z0-9-]+\.onrender\.com$|^https:\/\/getskyfly\.com$|^http:\/\/localhost:\d+$/.test(SKYFLY)) throw new Error('Set SKYFLY_URL');
const RUN = String(process.env.GITHUB_RUN_ID || Date.now()).slice(-8);
const PASSWORD = `Iso-${randomBytes(9).toString('base64url')}`;
const TAG = { A: `SkillForge${RUN}`, B: `Beta${RUN}`, C: `Gamma${RUN}` };
// Business names: A is "Skill Forge", B and C separate test businesses. All labelled "(test)".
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
        return { status: res.status, location: res.headers.get('location') || '', text, type: res.headers.get('content-type') || '' };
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

const A = { s: new Session() }; const B = { s: new Session() }; const C = { s: new Session() }; const staff = { s: new Session() }; const anon = new Session();
const admin = new Session();
const ADMIN_EMAIL = process.env.SKYFLY_ADMIN_EMAIL || '';
const ADMIN_PASSWORD = process.env.SKYFLY_ADMIN_PASSWORD || '';
const ISO = { A: [process.env.SKYFLY_ISO_A_EMAIL || '', process.env.SKYFLY_ISO_A_PASSWORD || ''], B: [process.env.SKYFLY_ISO_B_EMAIL || '', process.env.SKYFLY_ISO_B_PASSWORD || ''] };
const VIA_ACCOUNTS = Boolean(ISO.A[0] && ISO.A[1] && ISO.B[0] && ISO.B[1]);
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
// Test mailboxes: Resend's test inbox when the Resend key is available (invitations are then emailed and read
// back through the Resend API), otherwise an address that can never receive mail.
const testEmail = (label) => (process.env.RESEND_API_KEY ? `delivered+${label}-${RUN}@resend.dev` : `e2e-${label}-${RUN}@skyfly.invalid`);
async function linkFromEmail(email, pathRe) {
  for (let i = 0; i < 12; i += 1) {
    const r = await fetch('https://api.resend.com/emails?limit=50', { headers: { Authorization: `Bearer ${process.env.RESEND_API_KEY}` } });
    if (r.status !== 200) throw new Error(`Resend API → HTTP ${r.status}`);
    const hit = ((await r.json()).data || []).find((e) => (e.to || []).includes(email));
    if (hit) {
      const full = await (await fetch(`https://api.resend.com/emails/${hit.id}`, { headers: { Authorization: `Bearer ${process.env.RESEND_API_KEY}` } })).json();
      const m = `${full.html || ''} ${full.text || ''}`.match(pathRe);
      if (m) return m[0];
    }
    await new Promise((res) => setTimeout(res, 5000));
  }
  throw new Error(`no email with a link reached ${email.replace(/\+.*@/, '+…@')} within 60 s`);
}
// A test business made the legitimate way when public registration needs a human (Turnstile): the Super Admin
// creates it with an owner invitation, and the owner accepts it. No security check is bypassed.
async function provisionViaAdmin(who, tag) {
  const email = testEmail(`iso-${tag.toLowerCase()}`);
  const r = await admin.post('/admin/businesses', { name: bizName(tag), currency: 'NGN', timezone: 'Africa/Lagos', subscription_status: 'internal', subscription_currency: 'NGN', price: '', owner_email: email }, '/admin/businesses/new');
  assert(r.status === 200, `creating the business: HTTP ${r.status} ${r.text.match(/role="alert">([^<]+)/)?.[1] ?? ''}`);
  let link = (r.text.match(/\/invite\/[A-Za-z0-9_-]{20,}/) || [])[0];
  if (!link) link = new URL(await linkFromEmail(email, /https?:\/\/[^\s"'<>]+\/invite\/[A-Za-z0-9_-]{20,}/)).pathname;
  const page = await who.s.get(link);
  const _csrf = page.text.match(/name="_csrf" value="([^"]+)"/)?.[1];
  const acc = await who.s.req('POST', link, { form: { _csrf, name: `${tag} Owner`, password: PASSWORD } });
  assert(acc.status === 302, `accepting the invitation: HTTP ${acc.status}`);
  const home = await who.s.get('/');
  who.business = Number((home.location.match(/\/businesses\/(\d+)/) || acc.location.match(/\/businesses\/(\d+)/) || [])[1]);
  assert(who.business, `no business after accepting (→ ${acc.location} / ${home.location})`);
  who.base = `/businesses/${who.business}`;
  who.email = email;
  who.s.token = null; await who.s.csrf(who.base);
}
const markers = (tag = TAG.A) => [tag, tag.toLowerCase(), ...(tag === TAG.A ? [`+23480${RUN.slice(-8)}`] : [])];
const leaks = (text, tag = TAG.A) => markers(tag).filter((m) => String(text ?? '').toLowerCase().includes(m.toLowerCase()));

async function register(who, tag) {
  const s = who.s;
  await s.csrf('/signup');
  const email = `e2e-iso-${tag.toLowerCase()}@skyfly.invalid`;
  // Also tries to become Super Admin through extra form fields (must be ignored).
  const r = await s.post('/signup', { name: `${tag} Owner`, business_name: bizName(tag), email, phone: tag === TAG.A ? `+23480${RUN.slice(-8)}` : '+234 800 000 0002',
    password: PASSWORD, confirm: PASSWORD, accept_terms: 'on', is_platform_admin: 'true', role: 'admin', isAdmin: '1' });
  assert(r.status === 302 && /^\/businesses\/\d+$|\/verify-email$/.test(r.location), `registration: HTTP ${r.status} → ${r.location} ${r.text.match(/role="alert">([^<]+)/)?.[1] ?? ''}`);
  assert(!r.location.endsWith('/verify-email'), 'email confirmation required: this run cannot open the emailed link');
  who.business = Number(r.location.match(/(\d+)$/)[1]);
  who.base = `/businesses/${who.business}`;
  who.email = email;
  s.token = null; await s.csrf(who.base);
}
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
  const viaAdmin = !VIA_ACCOUNTS && Boolean(ADMIN_EMAIL && ADMIN_PASSWORD);
  if (VIA_ACCOUNTS) {
    await step('Setup: test businesses A and B (registered by a person through two one-time test links) sign in with the normal business login', async () => {
      await signIn(A, ISO.A, 'A'); await signIn(B, ISO.B, 'B');
      assert(A.business !== B.business, 'A and B are the same business');
      for (const [w, n] of [[A, 'A'], [B, 'B']]) assert((await w.s.get('/admin')).status === 404, `${n} reached /admin`);
      return `A = business #${A.business}, B = business #${B.business}; neither is a Super Admin`;
    });
    if (!A.business || !B.business) throw new Error('setup failed');
  }
  if (!VIA_ACCOUNTS) await step(viaAdmin ? 'Setup: the Super Admin creates test businesses A, B and C with owner invitations; each owner accepts (no bot check bypassed)' : 'Setup: Business A, B and C register through the public /signup (extra "admin" fields sent)', async () => {
    if (viaAdmin) {
      const c = await admin.csrf('/admin/login');
      const r = await admin.req('POST', '/admin/login', { form: { _csrf: c, email: ADMIN_EMAIL, password: ADMIN_PASSWORD, next: '/admin' } });
      assert(r.status === 302, `Super Admin sign-in: HTTP ${r.status}`);
      admin.token = null;
      await provisionViaAdmin(A, TAG.A); await provisionViaAdmin(B, TAG.B); await provisionViaAdmin(C, TAG.C);
    } else { await register(A, TAG.A); await register(B, TAG.B); await register(C, TAG.C); }
    assert(new Set([A.business, B.business, C.business]).size === 3, 'businesses not distinct');
    return `A = business #${A.business}, B = business #${B.business}, C = business #${C.business}`;
  });
  if (!VIA_ACCOUNTS && (!A.business || !B.business || !C.business)) throw new Error('setup failed');

  if (viaAdmin) await step('Super Admin sees all three businesses (Skill Forge, B, C), each with its own ID and owner', async () => {
    const r = await admin.get('/admin');
    assert(r.status === 200, `/admin: HTTP ${r.status}`);
    const missing = [[A, TAG.A], [B, TAG.B], [C, TAG.C]].filter(([w, t]) => !r.text.includes(`/admin/businesses/${w.business}`) || !r.text.includes(t));
    assert(!missing.length, `not listed: ${missing.map(([, t]) => t).join(', ')}`);
    for (const w of [A, B, C]) {
      const d = await admin.get(`/admin/businesses/${w.business}`);
      assert(d.status === 200 && d.text.includes(w.email), `business #${w.business}: HTTP ${d.status}, owner email ${d.text.includes(w.email) ? 'shown' : 'missing'}`);
    }
    return `#${A.business} "${bizName(TAG.A)}", #${B.business}, #${C.business} listed with their owners`;
  });

  await step('Setup: one of each record type in each business, through the dashboard', async () => {
    const a = await seed(A, TAG.A); const b = await seed(B, TAG.B); if (!VIA_ACCOUNTS) await seed(C, TAG.C);
    assert(A.productId && A.pageId && A.orderId && A.pixel, `A is missing core records (made: ${a.join(', ')}; ${A.pageError ?? ''})`);
    return `A: ${a.join(', ')} | B: ${b.length} record types`;
  });

  await step("Setup: A invites a staff member, who joins A as Staff", async () => {
    const staffEmail = testEmail('iso-staff');
    const r = await A.s.post(`${A.base}/team/invite`, { email: staffEmail, role: 'staff' });
    let link = (r.text.match(/\/invite\/([A-Za-z0-9_-]+)/) || [])[1];
    if (!link && process.env.RESEND_API_KEY) link = (await linkFromEmail(staffEmail, /\/invite\/([A-Za-z0-9_-]{20,})/)).split('/invite/')[1];
    assert(link, `no invitation link (HTTP ${r.status})`);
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

  for (const [attacker, victim, an, vn] of VIA_ACCOUNTS ? [[A, B, 'A', 'B']] : [[C, B, 'C', 'B'], [A, C, 'A', 'C']]) {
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
  if (VIA_ACCOUNTS) await step('Clean-up: A, B and the staff member each replace their password with a random one nobody knows (the saved test passwords stop working; businesses and records kept, labelled test)', async () => {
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
  if (viaAdmin) await step('Clean-up: the Super Admin disables the test owner and staff accounts (businesses and records kept, labelled test)', async () => {
    const out = [];
    for (const email of [A.email, B.email, C.email, testEmail('iso-staff')]) {
      const page = await admin.get(`/admin/accounts?q=${encodeURIComponent(email)}`);
      const id = (page.text.match(/data-account="(\d+)"/) || [])[1];
      if (!id) continue;
      const r = await admin.post(`/admin/accounts/${id}/disable`, { password: ADMIN_PASSWORD, reason: `Automated isolation test ${RUN} finished` }, '/admin/accounts');
      out.push(r.status === 302 ? 'disabled' : `HTTP ${r.status}`);
    }
    return out.length ? out.join(', ') : 'nothing to disable here: the test accounts use automated e2e addresses, which Skyfly disables automatically after each run';
  });
} finally {
  console.log(`\nSUMMARY  requests ${stats.requests}; cross-business attempts ${stats.crossTenant}; signed-out attempts ${stats.unauth}; blocked ${stats.blocked}; responses showing another business's data ${stats.leaks}`);
  console.log(`SUMMARY  test businesses: A #${A.business ?? '?'} "${bizName(TAG.A)}", B #${B.business ?? '?'} "${bizName(TAG.B)}"${VIA_ACCOUNTS ? '' : `, C #${C.business ?? '?'} "${bizName(TAG.C)}"`}; staff of A: e2e-iso-staff-${RUN}@skyfly.invalid`);
  console.log(failed ? `\n${failed} check(s) failed, ${passed} passed` : `\nAll ${passed} isolation checks passed`);
}
process.exit(failed ? 1 : 0);
