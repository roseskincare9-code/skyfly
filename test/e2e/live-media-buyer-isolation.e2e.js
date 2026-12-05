// Live check that one business cannot reach another business's Meta ad account, campaign plan, campaign build
// or results in the AI Media Buyer. Runs on the deployed Skyfly as the restricted live-test accounts only
// (owners of the two test businesses, the newest test business, and a Staff member of the target business),
// against the IDs of a real connection / plan / build in the target business (passed in; not secret).
// Every request here must be REFUSED. None can create, launch, spend or change anything even if a check
// failed: launch is sent with a wrong budget and no LAUNCH, and nothing is ever disconnected.
// Prints no secrets.  SKYFLY_URL=… SKYFLY_OWNER_PASSWORD=… TARGET_BUSINESS=2 AD_ACCOUNT=… ITEM_ID=… BUILD_ID=…
//                     node test/e2e/live-media-buyer-isolation.e2e.js
import { chromium } from 'playwright-core';

const SKYFLY = (process.env.SKYFLY_URL || '').replace(/\/+$/, '');
if (!/^https:\/\/[a-z0-9-]+\.onrender\.com$|^https:\/\/getskyfly\.com$|^http:\/\/localhost:\d+$/.test(SKYFLY)) throw new Error('Set SKYFLY_URL');
const PASSWORD = process.env.SKYFLY_OWNER_PASSWORD;
if (!PASSWORD) throw new Error('No live-test sign-in: run this through the "Live Media Buyer isolation" workflow');
const T = String(process.env.TARGET_BUSINESS || '');
const ACCT = String(process.env.AD_ACCOUNT || '').replace(/^act_/, '');
const ITEM = String(process.env.ITEM_ID || '');
const BUILD = String(process.env.BUILD_ID || '');
for (const [k, v] of Object.entries({ TARGET_BUSINESS: T, AD_ACCOUNT: ACCT })) if (!/^\d+$/.test(v)) throw new Error(`Set ${k} (digits)`);
let failed = 0;
const step = async (name, fn) => { try { const i = await fn(); console.log(`PASS  ${name}${i ? ` — ${i}` : ''}`); } catch (e) { failed += 1; console.log(`FAIL  ${name} — ${String(e.message).split('\n')[0].slice(0, 400)}`); } };
const ok = (c, m) => { if (!c) throw new Error(m); };
const refused = (s) => [403, 404].includes(s);

const browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
async function signIn(email) {
  const p = await (await browser.newContext()).newPage();
  await p.goto(`${SKYFLY}/login`);
  await p.fill('#email', email); await p.fill('#password', PASSWORD);
  await Promise.all([p.waitForLoadState('load'), p.click('main button[type=submit]')]);
  ok(!p.url().endsWith('/login'), `sign-in refused for ${email}`);
  return { p, own: p.url().match(/\/businesses\/(\d+)/)?.[1] ?? null };
}
const csrf = async (p, own) => { await p.goto(`${SKYFLY}/businesses/${own}/orders`); return p.locator('input[name=_csrf]').first().inputValue().catch(() => ''); };

const USERS = [
  ['e2e-owner-a@skyfly.invalid', 'owner of the demo test business'],
  ['e2e-owner-b@skyfly.invalid', 'owner of the import test business'],
  ['e2e-iso-new@skyfly.invalid', 'owner of the newest test business'],
  ['e2e-iso-larose@skyfly.invalid', 'Staff member of the target business'],
];
for (const [email, who] of USERS) {
  let s;
  try { s = await signIn(email); } catch (e) { failed += 1; console.log(`FAIL  sign-in ${who} — ${e.message}`); continue; }
  const { p, own } = s;
  const staffOfTarget = own === T;
  const target = `${SKYFLY}/businesses/${T}/media-buyer`;
  await step(`${who}: cannot open the target business's Media Buyer, plan, build or account pages`, async () => {
    const urls = [target, `${target}?tab=settings`, `${target}?tab=approvals`, ...(ITEM ? [`${target}/items/${ITEM}`] : []), `${target}/analysis`, `${target}/buyers`];
    const res = [];
    for (const u of urls) {
      const r = await p.request.get(u, { maxRedirects: 0 });
      const body = r.status() === 200 ? await r.text() : '';
      ok(refused(r.status()) || (r.status() === 302 && !/media-buyer/.test(r.headers().location ?? '')), `${u.replace(SKYFLY, '')} → HTTP ${r.status()}`);
      ok(!body.includes(ACCT), `${u.replace(SKYFLY, '')} shows act_${ACCT}`);
      res.push(r.status());
    }
    return `HTTP ${[...new Set(res)].join('/')} for ${urls.length} pages`;
  });
  const token = own ? await csrf(p, own) : '';
  await step(`${who}: cannot act on the target's account, plan or build (identity, health, select, sync, approve, launch)`, async () => {
    const posts = [
      [`/accounts/${ACCT}/identity`, { page_id: '1', pixel_id: '', instagram_id: 'none' }],
      [`/accounts/${ACCT}/health`, {}],
      [`/accounts/${ACCT}/select`, {}],
      ...(BUILD ? [[`/builds/${BUILD}/sync`, {}], [`/builds/${BUILD}/launch`, { authorised_daily: '0', confirm: 'NO' }]] : []),
      ...(ITEM ? [[`/items/${ITEM}/approve`, {}], [`/items/${ITEM}/plan`, { budget_0: '1' }]] : []),
    ];
    const out = [];
    // Directly in the target business, and through the user's OWN business with the target's IDs.
    for (const base of [target, ...(own && !staffOfTarget ? [`${SKYFLY}/businesses/${own}/media-buyer`] : [])]) {
      for (const [path, form] of posts) {
        const r = await p.request.post(`${base}${path}`, { form: { _csrf: token, ...form }, maxRedirects: 0 });
        const loc = r.headers().location ?? '';
        ok(refused(r.status()) || (r.status() === 302 && !/media-buyer/.test(loc)),
          `POST ${base.replace(SKYFLY, '')}${path} → HTTP ${r.status()} ${loc}`);
        out.push(r.status());
      }
    }
    return `${out.length} requests refused (HTTP ${[...new Set(out)].join('/')})`;
  });
  if (own && !staffOfTarget) {
    await step(`${who}: own Media Buyer shows none of the target's account, plan or build`, async () => {
      for (const tab of ['overview', 'settings', 'approvals', 'campaigns']) {
        const r = await p.request.get(`${SKYFLY}/businesses/${own}/media-buyer?tab=${tab}`, { maxRedirects: 0 });
        const body = await r.text();
        ok(!body.includes(ACCT), `tab ${tab} shows act_${ACCT}`);
        if (ITEM) ok(!body.includes(`/items/${ITEM}"`), `tab ${tab} links plan #${ITEM}`);
      }
      const bq = await p.request.get(`${SKYFLY}/businesses/${own}/media-buyer/buyers`, { maxRedirects: 0 });
      ok(bq.status() === 200 && (await bq.text()).includes('data-buyer-quality'), `own Buyer quality page → HTTP ${bq.status()}`);
      ok(!(await bq.text()).includes(ACCT), 'own Buyer quality page shows the target account');
      return `4 tabs and Buyer quality of business #${own}: no act_${ACCT}${ITEM ? `, no plan #${ITEM}` : ''}`;
    });
  }
  await p.context().close();
}
await browser.close();
console.log(failed ? `\n${failed} check(s) FAILED` : '\nAll Media Buyer isolation checks passed');
process.exit(failed ? 1 : 0);
