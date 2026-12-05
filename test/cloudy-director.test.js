// Cloudy Command Center and Skyfly's MCP server, against a stand-in OpenAI Responses API that asks for tools:
// Cloudy runs the tools it is allowed to (every use logged), execute tools need the owner's "Execute" permission,
// a connection that is not verified is never used, only the owner changes permissions, everything stays inside
// one business, and outside MCP clients get read/prepare tools only, for the business of their own API key.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import request from 'supertest';
import { setup, resetDatabase, csrfToken, signUp, openClientSignup } from './helpers.js';
import { newApiKey } from '../src/lib/apiKeys.js';
import { callTool } from '../src/services/director.js';

const KEY = `sk-proj-${'d'.repeat(40)}`;
// Each request takes the next scripted reply: a list of tool calls, or a final text.
const ai = { requests: [], script: [] };
const server = createServer(async (req, res) => {
  let raw = ''; for await (const c of req) raw += c;
  const body = JSON.parse(raw || '{}');
  ai.requests.push(body);
  const next = ai.script.shift() ?? { text: 'Done.' };
  const output = next.calls
    ? next.calls.map(([name, args], i) => ({ type: 'function_call', id: `fc_${i}`, call_id: `call_${ai.requests.length}_${i}`, name, arguments: JSON.stringify(args ?? {}) }))
    : [{ type: 'message', content: [{ type: 'output_text', text: next.text }] }];
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ status: 'completed', output }));
});
await new Promise((r) => server.listen(0, r));

const analyst = { apiKey: KEY, model: 'gpt-test', apiBase: `http://127.0.0.1:${server.address().port}`, timeoutMs: 2000, dailyLimit: 50 };
const { pool, app, config } = setup({ encryptionKey: randomBytes(32), analyst, cloudy: null });
let owner; let other; let manager; let staff; let A; let B; let keyA; let keyNoMcp; let keyB;
const cloudy = (b) => `/businesses/${b}/cloudy`;
const post = async (agent, b, path, form = {}) => { const _csrf = await csrfToken(agent, cloudy(b)); return agent.post(`${cloudy(b)}${path}`).type('form').send({ _csrf, ...form }); };
const addMember = async (email, role) => {
  const agent = await signUp(app, { name: role, email });
  const { rows: [u] } = await pool.query('SELECT id FROM users WHERE email = $1', [email]);
  await pool.query('INSERT INTO business_members (business_id, user_id, role) VALUES ($1, $2, $3)', [A, u.id, role]);
  return agent;
};
const order = (b, ref, status, total) => pool.query(`INSERT INTO orders (business_id, reference, access_token, customer_name, phone, address, state, currency, total_minor, idempotency_key, request_fingerprint, status)
  VALUES ($1, $2, $3, 'Ngozi Private-Surname', '+2348011112222', '1 Private Road', 'Lagos', 'NGN', $4, $5, 'fp', $6)`, [b, ref, `tok-${ref}`, total, `idem-${ref}-${randomBytes(8).toString('hex')}`, status]);
const mkKey = async (b, allowMcp) => { const k = newApiKey(); await pool.query('INSERT INTO api_keys (business_id, name, key_prefix, key_hash, allow_mcp) VALUES ($1, $2, $3, $4, $5)', [b, 'mcp', k.prefix, k.hash, allowMcp]); return k.key; };
const mcp = (key, body) => { const r = request(app).post('/mcp').set('accept', 'application/json, text/event-stream'); if (key) r.set('authorization', `Bearer ${key}`); return r.send(body); };
const rpc = (method, params, id = 1) => ({ jsonrpc: '2.0', id, method, ...(params ? { params } : {}) });
const activity = async (b) => (await pool.query('SELECT source, tool, level, outcome, summary FROM cloudy_activity WHERE business_id = $1 ORDER BY id', [b])).rows;

before(async () => {
  await resetDatabase(pool);
  await signUp(app, { name: 'Founder', email: 'founder@skyfly.test' });
  await openClientSignup(pool);
  owner = await signUp(app, { name: 'Ada', email: 'ada@director.test', business: 'Director Shop' });
  other = await signUp(app, { name: 'Bo', email: 'bo@other.test', business: 'Other Shop' });
  [A, B] = await Promise.all(['Director Shop', 'Other Shop'].map(async (n) => (await pool.query('SELECT id FROM businesses WHERE name = $1', [n])).rows[0].id));
  manager = await addMember('manager@director.test', 'manager');
  staff = await addMember('staff@director.test', 'staff');
  await order(A, 'DS-1001', 'delivered', 2500000);
  await order(A, 'DS-1002', 'pending', 1500000);
  await order(B, 'OS-SECRET', 'delivered', 9900000);
  keyA = await mkKey(A, true); keyNoMcp = await mkKey(A, false); keyB = await mkKey(B, true);
});
after(async () => { server.close(); await pool.end(); });

test('the Command Center shows only verified connections as connected, the planned ones as not available, and no AI key', async () => {
  const page = await owner.get(cloudy(A)).expect(200);
  assert.match(page.text, /data-connector="skyfly" data-connector-status="connected"/);
  for (const k of ['meta_ads', 'email', 'google_sheets', 'payments']) assert.match(page.text, new RegExp(`data-connector="${k}" data-connector-status="not_connected"`));
  assert.match(page.text, /data-planned>[\s\S]*WhatsApp Business[\s\S]*Shopify/);
  assert.ok(!page.text.includes(KEY));
  assert.match(page.text, /Engine: ChatGPT/);
});

test('an instruction runs the tools Cloudy asks for, shows the steps and logs each one for this business', async () => {
  ai.requests.length = 0;
  ai.script = [{ calls: [['sales_summary', { days: 30 }], ['list_orders', { days: 30 }]] }, { text: 'You had 2 orders; 1 is delivered.' }];
  const r = await post(owner, A, '/ask', { message: 'How are sales this month?' });
  assert.equal(r.status, 200, r.text.slice(0, 300));
  assert.match(r.text, /You had 2 orders; 1 is delivered\./);
  assert.match(r.text, /data-step="sales_summary" data-step-ok="true"/);
  assert.match(r.text, /data-step="list_orders" data-step-ok="true"/);
  // Round 2 carried the tool results back to the model; this business's orders only, first names only.
  const outputs = ai.requests[1].input.filter((i) => i.type === 'function_call_output').map((i) => i.output).join('\n');
  assert.match(outputs, /DS-1001/); assert.doesNotMatch(outputs, /OS-SECRET|Private-Surname|\+2348011112222|Private Road/);
  assert.ok(ai.requests[0].tools.some((t) => t.name === 'update_order_status'));
  assert.match(ai.requests[0].instructions, /Director Shop/); assert.doesNotMatch(ai.requests[0].instructions, /Other Shop/);
  const log = await activity(A);
  assert.deepEqual(log.map((x) => [x.source, x.tool, x.outcome]), [['chat', 'sales_summary', 'ok'], ['chat', 'list_orders', 'ok']]);
  assert.deepEqual(await activity(B), []);
});

test('execute tools are refused until the owner sets Execute, then work and are recorded in the order history', async () => {
  ai.script = [{ calls: [['update_order_status', { reference: 'DS-1002', status: 'confirmed', note: 'phoned' }]] }, { text: 'I could not change it.' }];
  let r = await post(owner, A, '/ask', { message: 'Confirm order DS-1002' });
  assert.match(r.text, /data-step="update_order_status" data-step-ok="false"/);
  assert.equal((await pool.query("SELECT status FROM orders WHERE reference = 'DS-1002'")).rows[0].status, 'pending');
  assert.equal((await activity(A)).at(-1).outcome, 'refused');

  // A manager can use Cloudy but cannot raise its permissions.
  r = await post(manager, A, '/permissions', { connector: 'skyfly', level: 'execute' });
  assert.equal(r.status, 403);
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM cloudy_permissions')).rows[0].n, 0);

  r = await post(owner, A, '/permissions', { connector: 'skyfly', level: 'execute' });
  assert.equal(r.status, 302);
  ai.script = [{ calls: [['update_order_status', { reference: 'DS-1002', status: 'confirmed', note: 'phoned' }]] }, { text: 'DS-1002 is confirmed.' }];
  r = await post(owner, A, '/ask', { message: 'Confirm order DS-1002' });
  assert.match(r.text, /data-step="update_order_status" data-step-ok="true"/);
  assert.equal((await pool.query("SELECT status FROM orders WHERE reference = 'DS-1002'")).rows[0].status, 'confirmed');
  const { rows: [h] } = await pool.query("SELECT h.note FROM order_status_history h JOIN orders o ON o.id = h.order_id WHERE o.reference = 'DS-1002' ORDER BY h.id DESC LIMIT 1");
  assert.equal(h.note, 'Cloudy: phoned');
  // Execute never reaches another business's order.
  const out = await callTool({ pool, config, businessId: A, userId: null, source: 'chat' }, 'update_order_status', { reference: 'OS-SECRET', status: 'cancelled' });
  assert.equal(out.ok, false);
  assert.equal((await pool.query("SELECT status FROM orders WHERE reference = 'OS-SECRET'")).rows[0].status, 'delivered');
  await post(owner, A, '/permissions', { connector: 'skyfly', level: 'prepare' });
});

test('Meta tools are refused while no Meta account is verified; Off blocks even read tools', async () => {
  const ctx = { pool, config, businessId: A, userId: null, source: 'chat' };
  const meta = await callTool(ctx, 'ad_profitability', { days: 30 });
  assert.equal(meta.ok, false); assert.match(meta.error, /not connected/);
  await post(owner, A, '/permissions', { connector: 'skyfly', level: 'off' });
  const off = await callTool(ctx, 'sales_summary', {});
  assert.equal(off.ok, false); assert.match(off.error, /"off"/);
  await post(owner, A, '/permissions', { connector: 'skyfly', level: 'prepare' });
});

test('tasks: owner adds and completes them; Cloudy can propose one; other businesses cannot touch them', async () => {
  assert.equal((await post(owner, A, '/tasks', { title: 'Call supplier', due_in_days: '2' })).status, 302);
  const out = await callTool({ pool, config, businessId: A, userId: null, source: 'chat' }, 'create_task', { title: 'Review abandoned checkouts' });
  assert.equal(out.ok, true);
  const { rows } = await pool.query('SELECT id, title, proposed_by_cloudy FROM cloudy_tasks WHERE business_id = $1 ORDER BY id', [A]);
  assert.deepEqual(rows.map((t) => [t.title, t.proposed_by_cloudy]), [['Call supplier', false], ['Review abandoned checkouts', true]]);
  const page = await owner.get(cloudy(A)).expect(200);
  assert.match(page.text, /Call supplier/);
  // Business B cannot complete A's task through its own workspace.
  assert.equal((await post(other, B, `/tasks/${rows[0].id}/done`)).status, 404);
  assert.equal((await post(owner, A, `/tasks/${rows[0].id}/done`)).status, 302);
  assert.equal((await pool.query('SELECT status FROM cloudy_tasks WHERE id = $1', [rows[0].id])).rows[0].status, 'done');
});

test('access: staff (orders only) and other businesses cannot open the Command Center', async () => {
  await staff.get(cloudy(A)).expect(403);
  const r = await other.get(cloudy(A));
  assert.ok([403, 404].includes(r.status), String(r.status));
  assert.doesNotMatch((await other.get(cloudy(B)).expect(200)).text, /DS-1001|Call supplier|How are sales/);
});

test('MCP: only a key with "Allow MCP access" works, and the business comes from the key', async () => {
  assert.equal((await mcp(null, rpc('initialize', { protocolVersion: '2025-06-18' }))).status, 401);
  assert.equal((await mcp(keyNoMcp, rpc('initialize', {}))).status, 401);
  assert.equal((await mcp('sky_notarealkeynotarealkey123', rpc('initialize', {}))).status, 401);

  const init = await mcp(keyA, rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } })).expect(200);
  assert.equal(init.body.result.protocolVersion, '2025-06-18');
  assert.ok(init.body.result.capabilities.tools);
  assert.equal((await mcp(keyA, { jsonrpc: '2.0', method: 'notifications/initialized' })).status, 202);

  const list = await mcp(keyA, rpc('tools/list', {}, 2)).expect(200);
  const names = list.body.result.tools.map((t) => t.name);
  assert.ok(names.includes('sales_summary') && names.includes('prepare_ad_change'));
  assert.ok(!names.includes('update_order_status') && !names.includes('complete_task'));

  const call = await mcp(keyA, rpc('tools/call', { name: 'list_orders', arguments: { business_id: String(B), days: 365 } }, 3)).expect(200);
  assert.equal(call.body.result.isError, false);
  const text = call.body.result.content[0].text;
  assert.match(text, /DS-1001/); assert.doesNotMatch(text, /OS-SECRET/);
  const callB = await mcp(keyB, rpc('tools/call', { name: 'list_orders', arguments: { days: 365 } }, 4)).expect(200);
  assert.match(callB.body.result.content[0].text, /OS-SECRET/); assert.doesNotMatch(callB.body.result.content[0].text, /DS-100/);

  // Execute tools are not offered and a direct call is refused, even with Execute on.
  await post(owner, A, '/permissions', { connector: 'skyfly', level: 'execute' });
  const ex = await mcp(keyA, rpc('tools/call', { name: 'update_order_status', arguments: { reference: 'DS-1001', status: 'cancelled' } }, 5)).expect(200);
  assert.equal(ex.body.error.code, -32602);
  assert.equal((await pool.query("SELECT status FROM orders WHERE reference = 'DS-1001'")).rows[0].status, 'delivered');
  await post(owner, A, '/permissions', { connector: 'skyfly', level: 'prepare' });

  const meta = await mcp(keyA, rpc('tools/call', { name: 'ad_performance', arguments: {} }, 6)).expect(200);
  assert.equal(meta.body.result.isError, true); assert.match(meta.body.result.content[0].text, /not connected/);

  const log = (await activity(A)).filter((x) => x.source === 'mcp');
  assert.deepEqual(log.map((x) => [x.tool, x.outcome]), [['list_orders', 'ok'], ['ad_performance', 'refused']]);
  assert.equal((await mcp(keyA, rpc('nope', {}, 7))).body.error.code, -32601);
  assert.equal((await request(app).get('/mcp').set('authorization', `Bearer ${keyA}`)).status, 405);
});

test('MCP stops when the business subscription is not active', async () => {
  await pool.query("UPDATE businesses SET subscription_status = 'locked', subscription_expires_on = current_date - 10 WHERE id = $1", [B]);
  assert.equal((await mcp(keyB, rpc('tools/list', {}))).status, 402);
});
