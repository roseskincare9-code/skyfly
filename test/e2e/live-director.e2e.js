// Live check of the Cloudy Command Center and Skyfly's MCP server on the deployed Skyfly.
// Uses only the restricted live-test accounts: the owner of the demo TEST business creates a temporary API key
// with "Allow MCP access", calls the MCP server with it (read tools only), checks the call appears in the
// Command Center's activity log, then revokes the key. Staff of Larose and test owner B check access rules.
// One short AI instruction (read tool only); nothing executed, nothing sent, nothing in Meta. The key is never printed.
//   SKYFLY_URL=… SKYFLY_OWNER_PASSWORD=… node test/e2e/live-director.e2e.js
import { chromium } from 'playwright-core';

const SKYFLY = (process.env.SKYFLY_URL || '').replace(/\/+$/, '');
if (!/^https:\/\/[a-z0-9-]+\.onrender\.com$|^https:\/\/getskyfly\.com$|^http:\/\/localhost:\d+$/.test(SKYFLY)) throw new Error('Set SKYFLY_URL');
if (!process.env.SKYFLY_OWNER_PASSWORD) throw new Error('No live-test sign-in: run this through the "Live Buyer Research" workflow (check: director)');
let failed = 0;
const step = async (name, fn) => { try { const i = await fn(); console.log(`PASS  ${name}${i ? ` — ${i}` : ''}`); } catch (e) { failed += 1; console.log(`FAIL  ${name} — ${String(e.message).split('\n')[0].slice(0, 400)}`); } };
const ok = (c, m) => { if (!c) throw new Error(m); };
const browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
const signIn = async (email) => {
  const p = await (await browser.newContext()).newPage();
  await p.goto(`${SKYFLY}/login`);
  await p.fill('#email', email); await p.fill('#password', process.env.SKYFLY_OWNER_PASSWORD);
  await Promise.all([p.waitForLoadState('load'), p.click('main button[type=submit]')]);
  return p;
};
let id = 0;
const mcp = async (key, method, params) => {
  const headers = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
  if (key) headers.authorization = `Bearer ${key}`;
  const r = await fetch(`${SKYFLY}/mcp`, { method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, ...(params ? { params } : {}) }) });
  return { status: r.status, body: await r.json().catch(() => null) };
};

let p; let base; let key = null; let keyName;
await step('sign in as the demo test business owner and open the Command Center', async () => {
  p = await signIn('e2e-owner-a@skyfly.invalid');
  const own = p.url().match(/\/businesses\/(\d+)/)?.[1];
  ok(own, 'no business after sign-in');
  base = `${SKYFLY}/businesses/${own}`;
  const r = await p.goto(`${base}/cloudy`);
  ok(r.status() === 200, `HTTP ${r.status()}`);
  const statuses = await p.locator('[data-connector]').evaluateAll((rows) => rows.map((x) => `${x.dataset.connector}=${x.dataset.connectorStatus}`));
  ok(statuses.includes('skyfly=connected'), `statuses: ${statuses.join(', ')}`);
  ok(await p.locator('[data-planned] li').count() >= 10, 'planned list missing');
  ok(await p.locator('[data-agent]').count() === 6, 'agents missing');
  ok(await p.locator('[data-director-form]').count(), 'no instruction form');
  return `business #${own} · ${statuses.join(', ')} · engine ${(await p.locator('[data-director-form]').innerText()).match(/Engine: (\w+)/)?.[1]}`;
});
// The one AI call of this check: a short read-only instruction, to prove the real model's tool loop works.
await step('one short instruction: Cloudy calls a read tool on the live AI engine and answers', async () => {
  await p.fill('[data-director-form] textarea', 'Use the sales_summary tool for the last 7 days, then answer in one short sentence.');
  await Promise.all([p.waitForLoadState('load', { timeout: 180000 }), p.click('[data-director-form] button[type=submit]')]);
  const err = await p.locator('[data-director-error]').count() ? (await p.locator('[data-director-error]').innerText()) : null;
  ok(!err, `error: ${err}`);
  const steps = await p.locator('[data-step]').evaluateAll((s) => s.map((x) => `${x.dataset.step}:${x.dataset.stepOk}`));
  ok(steps.includes('sales_summary:true'), `steps: ${steps.join(', ') || 'none'}`);
  const answer = (await p.locator('[data-msg="assistant"]').last().innerText()).trim();
  ok(answer.length > 10, 'no answer');
  return `steps ${steps.join(', ')} · answer ${answer.length} chars`;
});
await step('the MCP server refuses calls without a key', async () => {
  const r = await mcp(null, 'initialize', { protocolVersion: '2025-06-18' });
  ok(r.status === 401, `HTTP ${r.status}`);
  return '401';
});
await step('create a temporary API key with "Allow MCP access" (shown once, not printed)', async () => {
  await p.goto(`${base}/api-keys`);
  keyName = `Live MCP check ${new Date().toISOString().slice(0, 16)}`;
  await p.fill('#name', keyName);
  await p.check('[data-allow-mcp]');
  await Promise.all([p.waitForLoadState('load'), p.click('form.card button[type=submit]')]);
  key = (await p.locator('#new-key').textContent())?.trim();
  ok(/^sky_/.test(key || ''), 'no key shown');
  return 'created';
});
await step('MCP initialize, tools/list (no execute tools) and a read tool for this business', async () => {
  const init = await mcp(key, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'skyfly-live-check', version: '1' } });
  ok(init.status === 200 && init.body?.result?.protocolVersion === '2025-06-18', `initialize HTTP ${init.status}`);
  const list = await mcp(key, 'tools/list', {});
  const names = (list.body?.result?.tools ?? []).map((t) => t.name);
  ok(names.includes('sales_summary') && names.includes('list_orders'), `tools: ${names.join(',')}`);
  ok(!names.includes('update_order_status') && !names.includes('complete_task'), 'execute tools offered over MCP');
  const call = await mcp(key, 'tools/call', { name: 'sales_summary', arguments: { days: 30 } });
  ok(call.status === 200 && call.body?.result?.isError === false, `sales_summary: ${JSON.stringify(call.body).slice(0, 200)}`);
  const ex = await mcp(key, 'tools/call', { name: 'update_order_status', arguments: { reference: 'NONE', status: 'cancelled' } });
  ok(ex.body?.error?.code === -32602, 'execute tool not refused');
  const meta = await mcp(key, 'tools/call', { name: 'ad_performance', arguments: {} });
  const metaState = meta.body?.result?.isError ? 'refused (not connected)' : 'answered (Meta connected)';
  return `${names.length} tools offered · sales_summary ok · execute refused · ad_performance ${metaState}`;
});
await step('the MCP calls appear in the Command Center activity log', async () => {
  await p.goto(`${base}/cloudy`);
  const text = await p.locator('[data-activity]').innerText();
  ok(/sales_summary/.test(text) && /MCP client/.test(text), 'not logged');
  return 'logged as MCP client';
});
await step('revoke the temporary key; the MCP server refuses it afterwards', async () => {
  await p.goto(`${base}/api-keys`);
  const row = p.locator('li', { hasText: keyName });
  await Promise.all([p.waitForLoadState('load'), row.locator('button', { hasText: 'Revoke' }).click()]);
  const r = await mcp(key, 'tools/list', {});
  ok(r.status === 401, `HTTP ${r.status} after revoke`);
  key = null;
  return 'revoked · 401';
});
await step('Larose staff (orders only) cannot open the Command Center; owner B cannot open the demo business', async () => {
  const s = await signIn('e2e-iso-larose@skyfly.invalid');
  const own = s.url().match(/\/businesses\/(\d+)/)?.[1];
  const r = await s.goto(`${SKYFLY}/businesses/${own}/cloudy`);
  ok(r.status() === 403, `staff HTTP ${r.status()}`);
  const b = await signIn('e2e-owner-b@skyfly.invalid');
  const r2 = await b.goto(`${base}/cloudy`);
  ok([403, 404].includes(r2.status()), `owner B HTTP ${r2.status()}`);
  return `staff 403 · owner B ${r2.status()}`;
});
if (key) { // a failed step left the key active: revoke it
  try { await p.goto(`${base}/api-keys`); await p.locator('li', { hasText: keyName }).locator('button', { hasText: 'Revoke' }).click(); } catch { console.log('WARN  could not revoke the temporary key; revoke it under Settings → API keys'); }
}
await browser.close();
console.log(failed ? `${failed} check(s) failed` : 'All director checks passed');
process.exit(failed ? 1 : 0);
