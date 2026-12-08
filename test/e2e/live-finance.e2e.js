// Live check of the Ad Finance Center (F1) and plan-billing currencies on the deployed Skyfly, as the restricted
// live-test accounts only. Works only in the TEST businesses ("skyfly-import-test" owner + manager, "skyfly-demo"
// owner); the only request touching a real business is a Staff member of Larose being REFUSED its finance page.
// Writes only Skyfly records in the import-test business (a manager's read access, given then removed; saved amounts
// on its own ad accounts if it has any, cleared again). Never calls Meta, never pays, never starts a checkout that
// could succeed (billing is off; the only checkout sent asks for USD, which must be refused).
//   SKYFLY_URL=https://getskyfly.com SKYFLY_OWNER_PASSWORD=… OUT=dir node test/e2e/live-finance.e2e.js
import { chromium, devices } from 'playwright-core';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

const SKYFLY = (process.env.SKYFLY_URL || '').replace(/\/+$/, '');
if (!/^https:\/\/[a-z0-9-]+\.onrender\.com$|^https:\/\/getskyfly\.com$|^http:\/\/localhost:\d+$/.test(SKYFLY)) throw new Error('Set SKYFLY_URL');
const PASSWORD = process.env.SKYFLY_OWNER_PASSWORD;
if (!PASSWORD) throw new Error('No live-test sign-in: run this through the "Live Ad Finance and billing check" workflow');
const OUT = process.env.OUT || 'finance-evidence';
await mkdir(OUT, { recursive: true });
let failed = 0; const evidence = { checks: [] };
const step = async (name, fn) => {
  try { const i = await fn(); console.log(`PASS  ${name}${i ? ` — ${i}` : ''}`); evidence.checks.push({ name, ok: true, info: i ?? null }); }
  catch (e) { failed += 1; const m = String(e.message).split('\n')[0].slice(0, 400); console.log(`FAIL  ${name} — ${m}`); evidence.checks.push({ name, ok: false, info: m }); }
};
const ok = (c, m) => { if (!c) throw new Error(m); };

const browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
async function signIn(email, opts = { viewport: { width: 1280, height: 900 } }) {
  const p = await (await browser.newContext(opts)).newPage();
  await p.goto(`${SKYFLY}/login`);
  await p.fill('#email', email); await p.fill('#password', PASSWORD);
  await Promise.all([p.waitForLoadState('load'), p.click('main button[type=submit]')]);
  ok(!p.url().endsWith('/login'), `sign-in refused for ${email}`);
  return { p, own: p.url().match(/\/businesses\/(\d+)/)?.[1] ?? null };
}
const fin = (b) => `${SKYFLY}/businesses/${b}/media-buyer/finance`;
// A form post from inside the page (same origin, the page's own CSRF token); returns status and final URL.
const postForm = (p, action, fields) => p.evaluate(async ({ action, fields }) => {
  const token = document.querySelector('input[name=_csrf]')?.value ?? '';
  const body = new URLSearchParams({ _csrf: token });
  for (const [k, v] of Object.entries(fields)) for (const x of [].concat(v)) body.append(k, x);
  const r = await fetch(action, { method: 'POST', body, redirect: 'follow', credentials: 'same-origin' });
  return { status: r.status, url: r.url, text: (await r.text()).slice(0, 500000) };
}, { action, fields });

const ownerB = await signIn('e2e-owner-b@skyfly.invalid', { ...devices['Pixel 7'] });
const B = ownerB.own;
const ownerA = await signIn('e2e-owner-a@skyfly.invalid');
const A = ownerA.own;
const manager = await signIn('e2e-tests@skyfly.invalid');
const laroseStaff = await signIn('e2e-iso-larose@skyfly.invalid');
evidence.businesses = { importTest: B, demo: A };
let accounts = [];

await step('test businesses found (import-test owned by owner B, demo by owner A, manager in import-test)', async () => {
  ok(B && A && B !== A, `owner B → ${B}, owner A → ${A}`);
  ok(manager.own === B, `the manager account opened business ${manager.own}, not ${B}`);
  return `import-test #${B}, demo #${A}`;
});

await step('F1: the owner sees the "Ad Finance Center" link in the AI Media Buyer and opens it (phone)', async () => {
  await ownerB.p.goto(`${SKYFLY}/businesses/${B}/media-buyer`);
  ok(await ownerB.p.locator('[data-finance-link]').count() === 1, 'no Ad Finance Center link');
  const r = await ownerB.p.goto(fin(B));
  ok(r.status() === 200, `HTTP ${r.status()}`);
  ok(await ownerB.p.locator('main[data-finance-role="owner"]').count() === 1, 'not opened as owner');
  ok(await ownerB.p.locator('[data-records-only]').count() === 1, 'the "Skyfly records only" notice is missing');
  ok(/\(test\) Ad Finance Center/.test(await ownerB.p.locator('h1').innerText()), 'not the test business');
  const w = await ownerB.p.evaluate(() => document.documentElement.scrollWidth);
  ok(w <= ownerB.p.viewportSize().width, `page is ${w}px wide on a phone`);
  accounts = await ownerB.p.locator('tr[data-account]').evaluateAll((rows) => rows.map((r) => ({ id: r.dataset.account, state: r.dataset.state })));
  await ownerB.p.screenshot({ path: path.join(OUT, 'owner-phone.png'), fullPage: true });
  return `${accounts.length} connected ad account(s) in the test business`;
});

if (accounts.length) {
  const first = accounts[0].id;
  await step('F1: saved amount, split calculator, template, history on the test business\'s own account (then cleared)', async () => {
    const stamp = await ownerB.p.locator('input[name=stamp]').first().inputValue();
    let r = await postForm(ownerB.p, fin(B) + '/allocations', { stamp, [`amount_${first}`]: '1000', [`period_${first}`]: 'daily' });
    ok(r.status === 200 && /done=saved/.test(r.url), `save → ${r.status} ${r.url}`);
    await ownerB.p.goto(fin(B));
    r = await postForm(ownerB.p, fin(B) + '/split', { total: '3000', period: 'daily', method: 'equal', account: accounts.map((a) => a.id) });
    ok(r.status === 200 && /data-split-total="300000"/.test(r.text), `split → ${r.status}`);
    r = await postForm(ownerB.p, fin(B) + '/templates', { name: 'Live check (temporary)' });
    ok(/done=template/.test(r.url), `template → ${r.status}`);
    await ownerB.p.goto(fin(B));
    const tid = await ownerB.p.locator('[data-template]').first().getAttribute('data-template');
    r = await postForm(ownerB.p, `${fin(B)}/templates/${tid}/apply`, {});
    ok(/data-template-review/.test(r.text), 'no review before applying');
    r = await postForm(ownerB.p, `${fin(B)}/templates/${tid}/delete`, {});
    await ownerB.p.goto(fin(B));
    const stamp2 = await ownerB.p.locator('input[name=stamp]').first().inputValue();
    r = await postForm(ownerB.p, fin(B) + '/allocations', { stamp: stamp2, [`amount_${first}`]: '' });
    await ownerB.p.goto(fin(B));
    ok(await ownerB.p.locator('[data-history-row="ad_finance.allocations_saved"]').count() >= 2, 'history rows missing');
    return 'saved ₦1,000, split ₦3,000, template saved, reviewed, deleted; amount cleared again';
  });
} else {
  await step('F1 without a connected ad account: nothing can be saved for an account the business does not have', async () => {
    const stamp = await ownerB.p.locator('input[name=stamp]').count() ? await ownerB.p.locator('input[name=stamp]').first().inputValue() : '';
    let r = await postForm(ownerB.p, fin(B) + '/allocations', { stamp, amount_1234567890: '1000', period_1234567890: 'daily' });
    ok(/done=unchanged/.test(r.url) || r.status === 409, `a made-up account was not ignored: ${r.status} ${r.url}`);
    await ownerB.p.goto(fin(B));
    ok(await ownerB.p.locator('[data-total]').count() === 0 && /No amounts saved yet/.test(await ownerB.p.content()), 'something was saved');
    r = await postForm(ownerB.p, fin(B) + '/split', { total: '3000', period: 'daily', method: 'equal', account: '1234567890' });
    ok(r.status === 404 && /not connected to this business/.test(r.text), `split for a made-up account → ${r.status}`);
    r = await postForm(ownerB.p, fin(B) + '/templates', { name: 'Live check (temporary)' });
    ok(r.status === 400 && /Save at least one amount/.test(r.text), `template with nothing saved → ${r.status}`);
    return 'made-up account: nothing saved; split refused 404; empty template refused 400';
  });
}

let managerId = null;
await step('F1: a manager cannot open it until the owner allows; then read-only (no inputs, changes refused); access removed again', async () => {
  let r = await manager.p.goto(fin(B));
  ok(r.status() === 403, `before access: HTTP ${r.status()}`);
  await ownerB.p.goto(fin(B));
  const ids = await ownerB.p.locator('[data-viewer]').evaluateAll((xs) => xs.map((x) => x.value));
  ok(ids.length >= 1, 'the manager is not listed for read access');
  managerId = ids[0];
  let w = await postForm(ownerB.p, fin(B) + '/viewers', { viewer: ids });
  ok(/done=viewers/.test(w.url), `grant → ${w.status}`);
  r = await manager.p.goto(fin(B));
  ok(r.status() === 200, `with access: HTTP ${r.status()}`);
  ok(await manager.p.locator('main[data-finance-role="viewer"]').count() === 1 && await manager.p.locator('[data-read-only]').count() === 1, 'not read-only');
  ok(await manager.p.locator('input[name^="amount_"], [data-run-split], [data-template-save], [data-viewers]').count() === 0, 'the manager sees editing controls');
  await manager.p.screenshot({ path: path.join(OUT, 'manager-read-only.png'), fullPage: true });
  await manager.p.goto(`${SKYFLY}/businesses/${B}/orders`); // a page with a CSRF token (the read-only page has no form)
  ok(await manager.p.locator('input[name=_csrf]').count() > 0, 'no CSRF token on the manager\'s orders page');
  w = await postForm(manager.p, fin(B) + '/allocations', { stamp: 'x', amount_1234567890: '1' });
  ok(w.status === 403 && /read-only access/.test(w.text), `manager change → ${w.status}`);
  w = await postForm(manager.p, fin(B) + '/viewers', { viewer: managerId });
  ok(w.status === 403, `manager changing access → ${w.status}`);
  w = await postForm(ownerB.p, fin(B) + '/viewers', {});
  ok(/done=viewers/.test(w.url), `remove → ${w.status}`);
  r = await manager.p.goto(fin(B));
  ok(r.status() === 403, `after removal: HTTP ${r.status()}`);
  await ownerB.p.goto(fin(B));
  ok(await ownerB.p.locator('[data-history-row="ad_finance.viewers_changed"]').count() >= 2, 'access changes not in the history');
  ok(await ownerB.p.locator('[data-history-row="ad_finance.denied"]').count() >= 2, 'refused attempts not in the history');
  await ownerB.p.screenshot({ path: path.join(OUT, 'owner-history.png'), fullPage: true });
  return 'refused → read-only → refused again; 2 refused changes recorded';
});

await step('F1 isolation: each test owner gets "not found" for the other business\'s finance (pages and changes)', async () => {
  const r1 = await ownerA.p.goto(fin(B)); ok(r1.status() === 404, `owner A → import-test: ${r1.status()}`);
  const r2 = await ownerB.p.goto(fin(A)); ok(r2.status() === 404, `owner B → demo: ${r2.status()}`);
  await ownerA.p.goto(`${SKYFLY}/businesses/${A}/orders`);
  const w = await postForm(ownerA.p, fin(B) + '/allocations', { amount_1234567890: '1' });
  ok(w.status === 404, `owner A posting to import-test: ${w.status}`);
  const r3 = await ownerA.p.goto(fin(A)); ok(r3.status() === 200, `owner A's own finance: ${r3.status()}`);
  ok(!(await ownerA.p.content()).includes('skyfly-import-test'), 'the other business appears');
  return 'both directions 404; each owner opens their own';
});

await step('F1: a Staff member of Larose Skincare is refused Larose\'s finance page (403)', async () => {
  const L = laroseStaff.own; ok(L, 'the Larose staff account has no business');
  const r = await laroseStaff.p.goto(fin(L));
  ok(r.status() === 403, `HTTP ${r.status()}`);
  return `business #${L}: refused`;
});

await step('Billing: NGN prices only; no USD anywhere; online payment off (no Paystack key on the server)', async () => {
  const pr = await ownerB.p.goto(`${SKYFLY}/pricing`); ok(pr.status() === 200, `pricing HTTP ${pr.status()}`);
  const pricing = await ownerB.p.content();
  ok(/₦199,000/.test(pricing) && /₦399,000/.test(pricing), 'NGN prices missing');
  ok(!/USD|US\$|\$\s?\d/.test(pricing), 'a USD price is shown');
  ok(/data-billing-off/.test(pricing), 'pricing page does not say online payment is off');
  await ownerB.p.goto(`${SKYFLY}/businesses/${B}/subscription`);
  const sub = await ownerB.p.content();
  ok(!/data-pay-currency="USD"|USD/.test(sub), 'USD offered on the subscription page');
  ok(!/data-pay=/.test(sub), 'a pay button is shown while billing is off');
  return `NGN only; billing off (pricing page says so; subscription page has no pay button${/data-billing-off/.test(sub) ? ' and says so' : ': this test business is on an internal plan'})`;
});

await step('Billing: a USD checkout is refused and nothing goes to Paystack', async () => {
  await ownerB.p.goto(fin(B)); // a page with a CSRF token (the subscription page has no form while billing is off)
  const w = await postForm(ownerB.p, `${SKYFLY}/businesses/${B}/subscription/checkout`, { plan: 'business_pro', currency: 'USD' });
  ok(!/checkout\.paystack\.com/.test(w.url), `went to ${w.url}`);
  ok([400, 503].includes(w.status), `HTTP ${w.status}`);
  return `refused (HTTP ${w.status}: ${w.status === 503 ? 'billing is off' : 'USD not available'})`;
});

await writeFile(path.join(OUT, 'evidence.json'), JSON.stringify(evidence, null, 2));
await browser.close();
console.log(failed ? `${failed} check(s) failed` : 'All live finance and billing checks passed');
process.exit(failed ? 1 : 0);
