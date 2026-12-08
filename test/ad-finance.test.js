// Ad Finance Center, phase F1: each business's OWN saved advertising amounts per Meta ad account.
// Owner only for changes; managers read only when the owner allows; staff, other businesses and Super Admin
// visits refused. Amounts in minor units, never mixed across currencies or businesses. Records only: no call
// to Meta is ever made from these pages.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import request from 'supertest';
import { setup, resetDatabase, signUp, openClientSignup, csrfToken } from './helpers.js';
import { hashPassword } from '../src/lib/passwords.js';
import { distribute, parseAmount, FinanceError } from '../src/services/adFinance.js';

const { pool, app } = setup({});
let founder; let ada; let ben; let manager; let staff; let A; let B; let managerId; let staffId;
const one = async (q, p) => (await pool.query(q, p)).rows[0];
const all = async (q, p) => (await pool.query(q, p)).rows;
const fin = (b) => `/businesses/${b}/media-buyer/finance`;
const post = async (agent, b, path, form) => {
  const page = await agent.get(fin(b));
  const _csrf = (page.text.match(/name="_csrf" value="([^"]+)"/) ?? [])[1] ?? await csrfToken(agent, `/businesses/${b}`);
  return agent.post(`${fin(b)}${path}`).type('form').send({ _csrf, ...form });
};
const stampOn = async (agent, b) => (await agent.get(fin(b))).text.match(/name="stamp" value="([^"]+)"/)[1];
const allocations = (b) => all('SELECT ad_account_id, amount_minor::int AS amount, currency, period, min_minor::int AS min, max_minor::int AS max FROM ad_finance_allocations WHERE business_id = $1 ORDER BY ad_account_id', [b]);
const auditOf = (b, action) => all('SELECT * FROM audit_log WHERE business_id = $1 AND action = $2 ORDER BY id', [b, action]);
const member = async (email, b, role) => {
  const { rows: [u] } = await pool.query('INSERT INTO users (email, password_hash, name, email_verified_at) VALUES ($1, $2, $3, now()) RETURNING id', [email, await hashPassword('correct-horse-battery'), email.split('@')[0]]);
  await pool.query('INSERT INTO business_members (business_id, user_id, role) VALUES ($1, $2, $3)', [b, u.id, role]);
  const agent = request.agent(app);
  const c = await csrfToken(agent, '/login');
  await agent.post('/login').type('form').send({ _csrf: c, email, password: 'correct-horse-battery' }).expect(302);
  return [agent, u.id];
};
const connect = (b, act, name, { currency = 'NGN', accountStatus = 1, status = 'verified' } = {}) => pool.query(
  "INSERT INTO ad_connections (business_id, ad_account_id, ad_account_name, currency, account_status, token_enc, status) VALUES ($1, $2, $3, $4, $5, 'enc', $6)",
  [b, act, name, currency, accountStatus, status]);

// Every request Skyfly makes to another service while these tests run (the finance pages must make none).
const outbound = [];
const realFetch = globalThis.fetch;
globalThis.fetch = (url, opts) => { outbound.push(String(url)); return realFetch(url, opts); };

before(async () => {
  await resetDatabase(pool);
  founder = await signUp(app, { name: 'Founder', email: 'founder@skyfly.test' });
  await openClientSignup(pool);
  ada = await signUp(app, { name: 'Ada', email: 'ada@larose.test', business: 'Larose Skincare' });
  ben = await signUp(app, { name: 'Ben', email: 'ben@skillforge.test', business: 'Skillforge' });
  A = (await one("SELECT id FROM businesses WHERE name = 'Larose Skincare'")).id;
  B = (await one("SELECT id FROM businesses WHERE name = 'Skillforge'")).id;
  [manager, managerId] = await member('mgr@larose.test', A, 'manager');
  [staff, staffId] = await member('staff@larose.test', A, 'staff');
  await connect(A, '1000000001', 'Larose One');
  await connect(A, '1000000002', 'Larose Two');
  await connect(A, '1000000003', 'Larose Three');
  await connect(A, '1000000004', 'Larose Four');
  await connect(A, '1000000005', 'Larose Old', { accountStatus: 2 }); // disabled by Meta
  await connect(A, '1000000006', 'Larose USD', { currency: 'USD' });
  // The same Meta ad account connected to BOTH businesses (possible on Meta): its records must stay separate.
  await connect(A, '7777777777', 'Shared Account');
  await connect(B, '7777777777', 'Shared Account');
  await connect(B, '2000000001', 'Skillforge Main');
  outbound.length = 0;
});
after(() => { globalThis.fetch = realFetch; return pool.end(); });

test('the calculator splits exactly, respects minimums and maximums, and refuses impossible totals', () => {
  const eq = distribute(150000000, ['a', 'b', 'c', 'd'].map((key) => ({ key, weight: 1 })));
  assert.deepEqual([...eq.values()], [37500000, 37500000, 37500000, 37500000], '₦1,500,000 over four accounts');
  const odd = distribute(10000000, ['a', 'b', 'c'].map((key) => ({ key, weight: 1 })));
  assert.deepEqual([...odd.values()], [3333400, 3333300, 3333300], 'whole naira, remainder to the first; sums exactly');
  const kobo = distribute(100, ['a', 'b', 'c'].map((key) => ({ key, weight: 1 })));
  assert.equal([...kobo.values()].reduce((x, y) => x + y, 0), 100);
  const pct = distribute(1000000, [{ key: 'a', weight: 5000 }, { key: 'b', weight: 3000 }, { key: 'c', weight: 2000 }]);
  assert.deepEqual([...pct.values()], [500000, 300000, 200000]);
  const clamped = distribute(9000000, [{ key: 'a', weight: 1, max: 2000000 }, { key: 'b', weight: 1 }, { key: 'c', weight: 1, min: 4000000 }]);
  assert.deepEqual(Object.fromEntries(clamped), { a: 2000000, b: 3000000, c: 4000000 });
  assert.throws(() => distribute(1000000, [{ key: 'a', weight: 1, min: 800000 }, { key: 'b', weight: 1, min: 800000 }]), (e) => e instanceof FinanceError && /Insufficient allocation/.test(e.message));
  assert.throws(() => distribute(1000000, [{ key: 'a', weight: 1, max: 100000 }, { key: 'b', weight: 1, max: 100000 }]), /more than the accounts' maximums/);
  assert.throws(() => distribute(0, [{ key: 'a', weight: 1 }]), /above zero/);
  assert.equal(parseAmount('₦20,000.50'), 2000050);
  assert.equal(parseAmount(''), null);
  for (const bad of ['-5', '1e6', 'abc', '10.123', '1,000,000,000,000,000']) assert.throws(() => parseAmount(bad), FinanceError, bad);
});

test('only the owner opens it: staff, managers without access, another business and Super Admin visits are refused', async () => {
  const page = await ada.get(fin(A)).expect(200);
  assert.match(page.text, /Larose Skincare Ad Finance Center/);
  assert.match(page.text, /data-records-only/);
  for (const name of ['Larose One', 'Larose Old', 'Shared Account']) assert.match(page.text, new RegExp(name));
  assert.doesNotMatch(page.text, /Skillforge Main/, 'never another business\'s accounts');
  assert.match((await ada.get(`/businesses/${A}/media-buyer`).expect(200)).text, /data-finance-link/);

  assert.equal((await staff.get(fin(A))).status, 403, 'staff');
  assert.equal((await manager.get(fin(A))).status, 403, 'a manager without the owner\'s permission');
  assert.doesNotMatch((await manager.get(`/businesses/${A}/media-buyer`).expect(200)).text, /data-finance-link/);
  assert.equal((await ben.get(fin(A))).status, 404, 'another business\'s owner does not even learn it exists');
  const visit = await founder.get(fin(A));
  assert.equal(visit.status, 403, 'a Super Admin support visit cannot open a business\'s finance');
  assert.match(visit.text, /private to the business owner/);
  assert.equal((await request(app).get(fin(A))).status, 302, 'signed out: to the sign-in page');
});

test('the owner saves an amount per account; totals per currency; the audit records every change', async () => {
  const stamp = await stampOn(ada, A);
  const r = await post(ada, A, '/allocations', {
    stamp, amount_1000000001: '20,000', period_1000000001: 'daily', amount_1000000002: '30000', period_1000000002: 'daily',
    amount_1000000003: '50,000', period_1000000003: 'daily', amount_1000000004: '20000', period_1000000004: 'daily',
    amount_1000000005: '10000', period_1000000005: 'daily', amount_1000000006: '100', period_1000000006: 'daily',
  });
  assert.equal(r.status, 302, r.text.slice(0, 300));
  const rows = await allocations(A);
  assert.deepEqual(rows.map((x) => [x.ad_account_id, x.amount, x.currency]), [
    ['1000000001', 2000000, 'NGN'], ['1000000002', 3000000, 'NGN'], ['1000000003', 5000000, 'NGN'], ['1000000004', 2000000, 'NGN'],
    ['1000000005', 1000000, 'NGN'], ['1000000006', 10000, 'USD']]);
  const page = await ada.get(fin(A)).expect(200);
  assert.match(page.text, /data-total="NGN-daily" data-total-minor="13000000" data-eligible-minor="12000000"/, '₦130,000 saved; the disabled account excluded from what is usable');
  assert.match(page.text, /data-total="USD-daily" data-total-minor="10000"/, 'USD kept apart');
  assert.match(page.text, /data-account="1000000005" data-state="restricted" data-eligible="false"/);
  assert.match(page.text, /Skyfly never works around a Meta restriction/);
  const [log] = await auditOf(A, 'ad_finance.allocations_saved');
  assert.equal(log.details.changes.length, 6);
  assert.deepEqual(log.details.changes.find((c) => c.ad_account_id === '1000000003'), { ad_account_id: '1000000003', name: 'Larose Three', before: null, after: { amount: 5000000, currency: 'NGN', period: 'daily', min: null, max: null } });
  assert.match(page.text, /data-history-row="ad_finance.allocations_saved"/);

  // The same form again changes nothing and adds no audit noise.
  const again = await post(ada, A, '/allocations', { stamp: await stampOn(ada, A), amount_1000000001: '20000', period_1000000001: 'daily' });
  assert.equal(again.headers.location, `${fin(A)}?done=unchanged`);
  assert.equal((await auditOf(A, 'ad_finance.allocations_saved')).length, 1);
  assert.deepEqual(outbound, [], 'no request to Meta or anyone else');
});

test('one bad line saves nothing; limits are enforced; a stale page cannot overwrite newer amounts', async () => {
  const before = await allocations(A);
  for (const [form, msg] of [
    [{ amount_1000000001: '25000', amount_1000000002: '-3' }, /no minus sign/],
    [{ amount_1000000001: '25000', amount_1000000002: 'lots' }, /enter a number/],
    [{ amount_1000000001: '25000', min_1000000001: '30000' }, /below its minimum/],
    [{ amount_1000000001: '25000', max_1000000001: '10000' }, /above its maximum/],
    [{ amount_1000000001: '25000', period_1000000001: 'hourly' }, /how often/],
  ]) {
    const r = await post(ada, A, '/allocations', { stamp: await stampOn(ada, A), ...form });
    assert.equal(r.status, 400); assert.match(r.text, msg);
  }
  assert.deepEqual(await allocations(A), before, 'all or nothing');

  const stale = await stampOn(ada, A);
  await post(ada, A, '/allocations', { stamp: stale, amount_1000000001: '21000', period_1000000001: 'daily' });
  const r = await post(ada, A, '/allocations', { stamp: stale, amount_1000000001: '99000', period_1000000001: 'daily' });
  assert.equal(r.status, 409); assert.match(r.text, /changed .* since you opened this page/);
  assert.equal((await allocations(A)).find((x) => x.ad_account_id === '1000000001').amount, 2100000);
});

test('businesses stay financially separate, even for the same Meta ad account', async () => {
  await post(ada, A, '/allocations', { stamp: await stampOn(ada, A), amount_7777777777: '40000', period_7777777777: 'weekly' });
  await post(ben, B, '/allocations', { stamp: await stampOn(ben, B), amount_7777777777: '5000', period_7777777777: 'daily', amount_2000000001: '15000', period_2000000001: 'daily' });
  assert.deepEqual((await allocations(A)).find((x) => x.ad_account_id === '7777777777'), { ad_account_id: '7777777777', amount: 4000000, currency: 'NGN', period: 'weekly', min: null, max: null });
  assert.deepEqual((await allocations(B)).map((x) => [x.ad_account_id, x.amount]), [['2000000001', 1500000], ['7777777777', 500000]]);

  // Ben cannot reach Larose's records by any route, nor attach Larose's accounts to Skillforge.
  const csrfB = await csrfToken(ben, fin(B));
  for (const path of ['/allocations', '/split', '/templates', '/viewers', '/allocations/1000000001/remove']) {
    assert.equal((await ben.post(`${fin(A)}${path}`).type('form').send({ _csrf: csrfB, amount_1000000001: '1' })).status, 404, path);
  }
  await post(ben, B, '/allocations', { stamp: await stampOn(ben, B), amount_1000000001: '999999' });
  assert.equal((await allocations(B)).some((x) => x.ad_account_id === '1000000001'), false, 'a field for another business\'s account is ignored');
  const split = await post(ben, B, '/split', { total: '1000', period: 'daily', method: 'equal', account: ['2000000001', '1000000001'] });
  assert.equal(split.status, 404); assert.match(split.text, /not connected to this business/);
  const benPage = await ben.get(fin(B)).expect(200);
  assert.doesNotMatch(benPage.text, /Larose/);
  assert.equal((await financeHistoryOf(B)).every((h) => h.business_id === B), true);
  assert.equal((await auditOf(B, 'ad_finance.allocations_saved')).every((h) => !JSON.stringify(h.details).includes('1000000001')), true);
  // Larose clearing its amount for the shared account leaves Skillforge's amount for it untouched (and back).
  await post(ada, A, '/allocations', { stamp: await stampOn(ada, A), amount_7777777777: '' });
  assert.equal((await allocations(A)).some((x) => x.ad_account_id === '7777777777'), false);
  assert.equal((await allocations(B)).find((x) => x.ad_account_id === '7777777777').amount, 500000, 'Skillforge untouched');
  await post(ada, A, '/allocations', { stamp: await stampOn(ada, A), amount_7777777777: '40000', period_7777777777: 'weekly' });
  assert.equal((await allocations(B)).find((x) => x.ad_account_id === '7777777777').amount, 500000);
});
const financeHistoryOf = (b) => all("SELECT business_id FROM audit_log WHERE business_id = $1 AND action LIKE 'ad_finance.%'", [b]);

test('split a total: shown first, saved only on request; percentages must add to 100; currencies never mixed', async () => {
  const before = await allocations(A);
  let r = await post(ada, A, '/split', { total: '1,500,000', period: 'daily', method: 'equal', account: ['1000000001', '1000000002', '1000000003', '1000000004'] });
  assert.equal(r.status, 200);
  for (const id of ['1000000001', '1000000002', '1000000003', '1000000004']) assert.match(r.text, new RegExp(`data-split-row="${id}" data-split-minor="37500000"`));
  assert.match(r.text, /data-split-total="150000000"/);
  assert.deepEqual(await allocations(A), before, 'showing a split saves nothing');

  r = await post(ada, A, '/split', { total: '100000', period: 'monthly', method: 'percent', account: ['1000000001', '1000000002', '1000000003'], pct_1000000001: '50', pct_1000000002: '30', pct_1000000003: '20' });
  assert.match(r.text, /data-split-row="1000000001" data-split-minor="5000000"/);
  assert.match(r.text, /data-split-row="1000000003" data-split-minor="2000000"/);
  r = await post(ada, A, '/split', { total: '100000', period: 'daily', method: 'percent', account: ['1000000001', '1000000002'], pct_1000000001: '50', pct_1000000002: '30' });
  assert.equal(r.status, 400); assert.match(r.text, /add up to 80%/);
  r = await post(ada, A, '/split', { total: '1000', period: 'daily', method: 'equal', account: ['1000000001', '1000000006'] });
  assert.equal(r.status, 400); assert.match(r.text, /different currencies \(NGN, USD\)/);
  r = await post(ada, A, '/split', { total: '1000', period: 'daily', method: 'equal' });
  assert.equal(r.status, 400); assert.match(r.text, /at least one ad account/);

  // Minimums and maximums saved on the accounts are respected; too small a total is refused.
  await post(ada, A, '/allocations', { stamp: await stampOn(ada, A), amount_1000000001: '30000', min_1000000001: '30000', period_1000000001: 'daily', amount_1000000002: '20000', max_1000000002: '20000', period_1000000002: 'daily' });
  r = await post(ada, A, '/split', { total: '90000', period: 'daily', method: 'equal', account: ['1000000001', '1000000002', '1000000003'] });
  assert.match(r.text, /data-split-row="1000000001" data-split-minor="3500000"/);
  assert.match(r.text, /data-split-row="1000000002" data-split-minor="2000000"/, 'capped at its maximum');
  assert.match(r.text, /data-split-row="1000000003" data-split-minor="3500000"/);
  r = await post(ada, A, '/split', { total: '20000', period: 'daily', method: 'equal', account: ['1000000001', '1000000002'] });
  assert.equal(r.status, 400); assert.match(r.text, /Insufficient allocation/);

  // "Save these amounts" posts exactly what was shown.
  r = await post(ada, A, '/split', { total: '120000', period: 'daily', method: 'equal', account: ['1000000003', '1000000004'] });
  const form = Object.fromEntries([...r.text.split('data-split-result')[1].matchAll(/name="([^"]+)" value="([^"]*)"/g)].map((m) => [m[1], m[2]]));
  const saved = await ada.post(`${fin(A)}/allocations`).type('form').send(form);
  assert.equal(saved.status, 302);
  const rows = await allocations(A);
  assert.equal(rows.find((x) => x.ad_account_id === '1000000003').amount, 6000000);
  assert.equal(rows.find((x) => x.ad_account_id === '1000000004').amount, 6000000);
  assert.equal((await auditOf(A, 'ad_finance.allocations_saved')).at(-1).details.source, 'split');
});

test('templates: saved per business, reviewed before applying, skip accounts that are gone, never cross businesses', async () => {
  let r = await post(ada, A, '/templates', { name: 'Normal week' });
  assert.equal(r.status, 302);
  const t = await one('SELECT * FROM ad_finance_templates WHERE business_id = $1', [A]);
  assert.equal(t.name, 'Normal week');
  const snapshot = await allocations(A);
  await post(ada, A, '/allocations', { stamp: await stampOn(ada, A), amount_1000000003: '1000', period_1000000003: 'daily' });
  await pool.query("DELETE FROM ad_connections WHERE business_id = $1 AND ad_account_id = '1000000004'", [A]); // disconnected on Skyfly

  r = await post(ada, A, `/templates/${t.id}/apply`, {});
  assert.equal(r.status, 200);
  assert.match(r.text, /data-review-row="1000000003" data-review-action="set"/);
  assert.match(r.text, /data-review-row="1000000004" data-review-action="skip"/);
  assert.equal((await allocations(A)).find((x) => x.ad_account_id === '1000000003').amount, 100000, 'the review saves nothing');
  r = await post(ada, A, `/templates/${t.id}/apply`, { confirm: 'yes', stamp: await stampOn(ada, A) });
  assert.equal(r.status, 302);
  assert.equal((await allocations(A)).find((x) => x.ad_account_id === '1000000003').amount, snapshot.find((x) => x.ad_account_id === '1000000003').amount);
  const [applied] = await auditOf(A, 'ad_finance.template_applied');
  assert.deepEqual(applied.details.skipped.map((s) => s.ad_account_id), ['1000000004']);

  assert.equal((await post(ben, B, `/templates/${t.id}/apply`, { confirm: 'yes' })).status, 404, 'Larose\'s template does not exist in Skillforge');
  assert.equal((await post(ben, B, `/templates/${t.id}/delete`, {})).status, 404);
  r = await post(ada, A, '/templates', { name: '  normal   WEEK ' });
  assert.equal(r.headers.location, `${fin(A)}?done=template_replaced`, 'same name (any case) updates it');
  assert.equal((await one('SELECT count(*)::int AS n FROM ad_finance_templates WHERE business_id = $1', [A])).n, 1);
  r = await post(ada, A, `/templates/${t.id}/delete`, {});
  assert.equal(r.status, 302);
  assert.equal((await one('SELECT count(*)::int AS n FROM ad_finance_templates')).n, 0);
});

test('a disconnected account keeps its saved amount but is excluded; the owner can remove it', async () => {
  const page = await ada.get(fin(A)).expect(200);
  assert.match(page.text, /data-account="1000000004" data-state="disconnected"/);
  assert.doesNotMatch(page.text, /name="amount_1000000004"/, 'not editable while disconnected');
  const r = await post(ada, A, '/allocations/1000000004/remove', {});
  assert.equal(r.status, 302);
  assert.equal((await allocations(A)).some((x) => x.ad_account_id === '1000000004'), false);
  assert.equal((await post(ada, A, '/allocations/1000000001/remove', {})).status, 404, 'a connected account is cleared on the form instead');
  assert.equal((await auditOf(A, 'ad_finance.allocation_removed')).length, 1);
});

test('an account renamed or moved to another currency on Meta is blocked until the owner checks it', async () => {
  await pool.query("UPDATE ad_connections SET ad_account_name = 'Someone Else Ads' WHERE business_id = $1 AND ad_account_id = '1000000002'", [A]);
  await pool.query("UPDATE ad_connections SET currency = 'USD' WHERE business_id = $1 AND ad_account_id = '1000000003'", [A]);
  let page = await ada.get(fin(A)).expect(200);
  assert.match(page.text, /data-account="1000000002" data-state="check" data-eligible="false"/);
  assert.match(page.text, /name on Meta changed from &#34;Larose Two&#34; to &#34;Someone Else Ads&#34;/);
  assert.match(page.text, /data-account="1000000003" data-state="check"/);
  assert.match(page.text, /currency on Meta is now USD/);
  // Saving again (after checking) records the new name and currency.
  await post(ada, A, '/allocations', { stamp: await stampOn(ada, A), amount_1000000002: '20000', max_1000000002: '20000', period_1000000002: 'daily', amount_1000000003: '50', period_1000000003: 'daily' });
  page = await ada.get(fin(A)).expect(200);
  assert.match(page.text, /data-account="1000000002" data-state="active"/);
  assert.match(page.text, /data-account="1000000003" data-state="active"/);
  assert.equal((await allocations(A)).find((x) => x.ad_account_id === '1000000003').currency, 'USD');
});

test('managers: read only when the owner allows; staff can never be given access; every refusal is recorded', async () => {
  const before = await allocations(A);
  let r = await post(ada, A, '/viewers', { viewer: String(staffId) });
  assert.equal(r.status, 400); assert.match(r.text, /only be given to managers/);
  r = await post(ada, A, '/viewers', { viewer: String(managerId) });
  assert.equal(r.status, 302);
  const page = await manager.get(fin(A)).expect(200);
  assert.match(page.text, /data-finance-role="viewer"/);
  assert.match(page.text, /data-read-only/);
  assert.doesNotMatch(page.text, /name="amount_|data-run-split|data-template-save|data-viewers/);
  assert.match((await manager.get(`/businesses/${A}/media-buyer`).expect(200)).text, /data-finance-link/);

  const csrf = await csrfToken(manager, fin(A));
  for (const path of ['/allocations', '/split', '/templates', '/viewers']) {
    const w = await manager.post(`${fin(A)}${path}`).type('form').send({ _csrf: csrf, stamp: 'x', amount_1000000001: '1', viewer: String(managerId), name: 'x', total: '1' });
    assert.equal(w.status, 403, path); assert.match(w.text, /read-only access/);
  }
  assert.deepEqual(await allocations(A), before);
  assert.equal((await auditOf(A, 'ad_finance.denied')).filter((d) => d.user_id === managerId).length, 4);
  assert.ok((await auditOf(A, 'ad_finance.viewers_changed')).length >= 1);

  // A manager moved to staff loses access at once; removing the access works too.
  await pool.query("UPDATE business_members SET role = 'staff' WHERE business_id = $1 AND user_id = $2", [A, managerId]);
  assert.equal((await manager.get(fin(A))).status, 403);
  await pool.query("UPDATE business_members SET role = 'manager' WHERE business_id = $1 AND user_id = $2", [A, managerId]);
  await post(ada, A, '/viewers', {});
  assert.equal((await manager.get(fin(A))).status, 403);
  assert.equal((await post(staff, A, '/allocations', { amount_1000000001: '1' })).status, 403);
  assert.deepEqual(outbound, [], 'still no request to Meta or anyone else');
});

test('the database refuses invalid records even if code tried to write them', async () => {
  const bad = (sql, params) => assert.rejects(pool.query(sql, params));
  await bad("INSERT INTO ad_finance_allocations (business_id, ad_account_id, currency, amount_minor, period) VALUES ($1, '1000000001', 'NGN', -1, 'daily')", [B]);
  await bad("INSERT INTO ad_finance_allocations (business_id, ad_account_id, currency, amount_minor, period, min_minor) VALUES ($1, '2000000009', 'NGN', 100, 'daily', 500)", [B]);
  await bad("INSERT INTO ad_finance_allocations (business_id, ad_account_id, currency, amount_minor, period) VALUES ($1, 'act_1', 'NGN', 1, 'daily')", [B]);
  await bad("INSERT INTO ad_finance_allocations (business_id, ad_account_id, currency, amount_minor, period) VALUES ($1, '2000000009', 'naira', 1, 'daily')", [B]);
  await bad('INSERT INTO ad_finance_viewers (business_id, user_id) VALUES ($1, $2)', [B, managerId]); // not a member of Skillforge
});
