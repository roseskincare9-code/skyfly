// Guided onboarding (/businesses/:id/welcome): a new business is sent there after sign-up; each step saves real
// data (the advertising profile the AI Media Buyer uses, Cloudy's permission level), validates input, and only
// the business's own owner can use it. The dashboard shows "Finish setting up" until it is done; businesses
// that existed before are never prompted.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import request from 'supertest';
import { setup, resetDatabase, csrfToken, signUp, openClientSignup, adminSignIn } from './helpers.js';
import { hashPassword } from '../src/lib/passwords.js';
import { onboardingState } from '../src/services/mbOnboarding.js';

const { pool, config, app } = setup({});
let owner; let other; let staff; let admin; let A; let B;
const W = (id = A) => `/businesses/${id}/welcome`;
const post = async (agent, path, form = {}) => { const _csrf = await csrfToken(agent, `/businesses/${A}/welcome`); return agent.post(path).type('form').send({ _csrf, ...form }); };
const one = async (q, p) => (await pool.query(q, p)).rows[0];

before(async () => {
  await resetDatabase(pool);
  admin = await signUp(app, { name: 'Founder', email: 'founder@skyfly.test' });
  await adminSignIn(admin, { email: 'founder@skyfly.test' });
  await openClientSignup(pool);
  // Sign-up by hand to see where the new owner is sent.
  owner = request.agent(app);
  const page = await owner.get('/signup');
  const _csrf = page.text.match(/name="_csrf" value="([^"]+)"/)[1];
  const r = await owner.post('/signup').type('form').send({ _csrf, name: 'Ada Glow', email: 'ada@glow.test', password: 'correct-horse-battery', confirm: 'correct-horse-battery', business_name: 'Glow Naturals', phone: '+234 803 000 0000', accept_terms: 'on' });
  assert.equal(r.status, 302);
  A = (await one("SELECT id FROM businesses WHERE name = 'Glow Naturals'")).id;
  assert.equal(r.headers.location, `/businesses/${A}/welcome`, 'a new business goes straight to the guided setup');
  other = await signUp(app, { name: 'Other', email: 'o@other.test', business: 'Other Shop' });
  B = (await one("SELECT id FROM businesses WHERE name = 'Other Shop'")).id;
  const { rows: [s] } = await pool.query("INSERT INTO users (email, password_hash, name, email_verified_at) VALUES ('staff@glow.test', $1, 'Staff', now()) RETURNING id", [await hashPassword('correct-horse-battery')]);
  await pool.query("INSERT INTO business_members (business_id, user_id, role) VALUES ($1, $2, 'staff')", [A, s.id]);
  staff = request.agent(app);
  const c = await csrfToken(staff, '/login');
  await staff.post('/login').type('form').send({ _csrf: c, email: 'staff@glow.test', password: 'correct-horse-battery' }).expect(302);
});
after(async () => { await pool.end(); });

test('sign-up creates the onboarding record; the dashboard shows "Finish setting up"; step 1 opens first', async () => {
  assert.ok(await one('SELECT 1 FROM business_onboarding WHERE business_id = $1', [A]));
  const dash = await owner.get(`/businesses/${A}`).expect(200);
  assert.match(dash.text, /data-welcome-card/);
  const p = await owner.get(W()).expect(200);
  assert.match(p.text, /data-step="business"/);
  assert.match(p.text, /Step 1 of 7/);
});

test('step 1 validates, then saves the business type and the category / location / website into the advertising profile', async () => {
  let r = await post(owner, `${W()}/business`, { business_type: 'products', industry: 'Nonsense', location: 'Lagos' });
  assert.equal(r.status, 400); assert.match(r.text, /Choose your business category/);
  r = await post(owner, `${W()}/business`, { business_type: 'products', industry: 'Other', location: 'Lagos' });
  assert.match(r.text, /Type your business category/);
  r = await post(owner, `${W()}/business`, { business_type: 'products', industry: 'Beauty and skincare', location: 'Lagos', website: 'not a site' });
  assert.match(r.text, /website address/); assert.match(r.text, /value="Lagos"/, 'the typed answers are kept');
  r = await post(owner, `${W()}/business`, { business_type: 'both', industry: 'Beauty and skincare', location: 'Lagos, Nigeria', website: 'glownaturals.ng' });
  assert.equal(r.status, 302); assert.equal(r.headers.location, `${W()}?step=goals`);
  assert.equal((await one('SELECT business_type FROM business_onboarding WHERE business_id = $1', [A])).business_type, 'both');
  const p = await one('SELECT industry, business_location, website FROM ad_profiles WHERE business_id = $1', [A]);
  assert.deepEqual(p, { industry: 'Beauty and skincare', business_location: 'Lagos, Nigeria', website: 'glownaturals.ng' });
  const st = await onboardingState(pool, A);
  for (const k of ['industry', 'business_location', 'website']) assert.ok(!st.missing.includes(k), `the Media Buyer does not ask "${k}" again`);
});

test('step 2 requires a goal, keeps only known choices, and fills the advertising goal only if none was written', async () => {
  let r = await post(owner, `${W()}/goals`, { challenges: 'ads_cost' });
  assert.equal(r.status, 400); assert.match(r.text, /at least one goal/);
  r = await post(owner, `${W()}/goals`, { goals: ['online_sales', 'whatsapp', 'hack'], challenges: ['ads_cost', 'checkout', '<script>'] });
  assert.equal(r.status, 302);
  const w = await one('SELECT goals, challenges FROM business_onboarding WHERE business_id = $1', [A]);
  assert.deepEqual(w, { goals: ['online_sales', 'whatsapp'], challenges: ['ads_cost', 'checkout'] });
  assert.equal((await one('SELECT goals FROM ad_profiles WHERE business_id = $1', [A])).goals, 'More sales online; More orders on WhatsApp');
  await pool.query("UPDATE ad_profiles SET goals = 'Owner wrote this' WHERE business_id = $1", [A]);
  await post(owner, `${W()}/goals`, { goals: 'leads' });
  assert.equal((await one('SELECT goals FROM ad_profiles WHERE business_id = $1', [A])).goals, 'Owner wrote this');
});

test('step 3 (Cloudy): says plainly when the AI is off, lists what is still missing, and can be continued', async () => {
  const p = await owner.get(`${W()}?step=cloudy`).expect(200);
  assert.match(p.text, /data-ai-off/);
  assert.match(p.text, /Still to tell Cloudy:/);
  assert.doesNotMatch(p.text, /Still to tell Cloudy:[^<]*\bcategory\b/, 'the category was given in step 1');
  const r = await post(owner, `${W()}/cloudy/message`, { message: 'We sell serums' });
  assert.equal(r.status, 409); assert.match(r.text, /needs OPENAI_API_KEY or ANTHROPIC_API_KEY/);
  assert.equal((await post(owner, `${W()}/cloudy`)).headers.location, `${W()}?step=team`);
});

test('step 4 (team): introduces the agents and sets Cloudy\'s real permission level; "execute" cannot be chosen here', async () => {
  const p = await owner.get(`${W()}?step=team`).expect(200);
  for (const name of ['Cloudy', 'AI Media Buyer', 'AI Sales Agent', 'AI Financial Agent']) assert.match(p.text, new RegExp(name));
  assert.equal((await post(owner, `${W()}/team`, { level: 'execute' })).status, 400);
  assert.equal((await post(owner, `${W()}/team`, { level: 'read' })).status, 302);
  assert.equal((await one("SELECT level FROM cloudy_permissions WHERE business_id = $1 AND connector = 'skyfly'", [A])).level, 'read');
  const cc = await owner.get(`/businesses/${A}/cloudy`).expect(200);
  assert.match(cc.text, /data-connector="skyfly"/);
});

test('step 5 (tools): the checklist shows real states and changes when something is set up', async () => {
  let p = await owner.get(`${W()}?step=connect`).expect(200);
  assert.match(p.text, /data-check="products" data-done="false"/);
  assert.match(p.text, /data-check="meta" data-done="false"/);
  await pool.query("INSERT INTO products (business_id, code, name, price_minor, active) VALUES ($1, 'glow-serum', 'Glow serum', 1250000, true)", [A]);
  p = await owner.get(`${W()}?step=connect`).expect(200);
  assert.match(p.text, /data-check="products" data-done="true"/);
  assert.equal((await post(owner, `${W()}/connect`)).headers.location, `${W()}?step=plan`);
});

test('step 6 (plan): shows the trial and plans; offers payment only where online payment is open for this business', async () => {
  let p = await owner.get(`${W()}?step=plan`).expect(200);
  assert.match(p.text, /You are on a free trial until \d{4}-\d{2}-\d{2}/);
  assert.match(p.text, /data-plan-option="business_pro"/); assert.match(p.text, /data-billing-off/); assert.doesNotMatch(p.text, /data-pay=/);
  config.payments = { ...(config.payments ?? {}), paystack: { secretKey: 'sk_test_x', mode: 'test', apiBase: 'http://127.0.0.1:9' } };
  try {
    p = await owner.get(`${W()}?step=plan`).expect(200);
    assert.doesNotMatch(p.text, /data-pay=/, 'Paystack test mode never offers payment to a real business');
    config.payments.paystack.mode = 'live';
    p = await owner.get(`${W()}?step=plan`).expect(200);
    assert.match(p.text, new RegExp(`action="/businesses/${A}/subscription/checkout"[\\s\\S]*data-pay="business_pro"`));
  } finally { delete config.payments.paystack; }
  assert.equal((await post(owner, `${W()}/plan`)).headers.location, `${W()}?step=done`);
});

test('finish: marked complete once, the dashboard confirms and stops prompting', async () => {
  const p = await owner.get(`${W()}?step=done`).expect(200);
  assert.match(p.text, /data-done-step/);
  const r = await post(owner, `${W()}/finish`);
  assert.equal(r.headers.location, `/businesses/${A}?welcome=done`);
  const dash = await owner.get(r.headers.location).expect(200);
  assert.match(dash.text, /data-welcome-done/);
  assert.doesNotMatch(dash.text, /data-welcome-card/);
  const w = await one('SELECT completed_at, steps_done FROM business_onboarding WHERE business_id = $1', [A]);
  assert.ok(w.completed_at);
  assert.deepEqual([...w.steps_done].sort(), ['business', 'cloudy', 'connect', 'goals', 'plan', 'team']);
  assert.equal(Number((await one("SELECT count(*) AS n FROM audit_log WHERE action = 'onboarding.completed' AND business_id = $1", [A])).n), 1);
});

test('only the business\'s own owner: staff 403, another owner 404, a Super Admin visiting 403; unknown step 404', async () => {
  assert.equal((await staff.get(W())).status, 403);
  assert.equal((await other.get(W(A))).status, 404);
  const c = await csrfToken(other, `/businesses/${B}/welcome`);
  assert.equal((await other.post(`${W(A)}/business`).type('form').send({ _csrf: c, business_type: 'services', industry: 'Other', industry_other: 'x', location: 'y' })).status, 404);
  assert.equal((await one('SELECT business_type FROM business_onboarding WHERE business_id = $1', [A])).business_type, 'both', 'unchanged');
  assert.equal((await admin.get(W(A))).status, 403);
  assert.equal((await post(owner, `${W()}/nonsense`)).status, 404);
});

test('a business that existed before (no onboarding record) is never prompted', async () => {
  await pool.query('DELETE FROM business_onboarding WHERE business_id = $1', [B]);
  const dash = await other.get(`/businesses/${B}`).expect(200);
  assert.doesNotMatch(dash.text, /data-welcome-card/);
});
