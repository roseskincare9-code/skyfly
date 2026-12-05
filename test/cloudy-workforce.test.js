// The six-agent workforce together, through Cloudy's real instruction loop (direct()) with a scripted stand-in
// model that picks tools, and stand-in WooCommerce and Telegram services. One business instruction makes Cloudy
// use every specialist: the Financial, Operations, Sales, Researcher and Media Buyer agents, with the connected
// store and bot, and the Meta account that is NOT connected. It checks that each tool result reaches the model,
// the refused step is reported honestly, store changes and customer messages wait for the owner, only the team
// note (Execute) is sent, everything is logged, and no other business's data ever reaches the AI.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import request from 'supertest';
import { setup, resetDatabase, csrfToken, signUp, openClientSignup } from './helpers.js';

const json = (res, status, body, headers = {}) => { res.writeHead(status, { 'content-type': 'application/json', ...headers }); res.end(JSON.stringify(body)); };
const listen = async (handler) => { const s = createServer(async (req, res) => { let raw = ''; for await (const c of req) raw += c; handler(req, res, raw); }); await new Promise((r) => s.listen(0, '127.0.0.1', r)); return s; };

// Stand-in model: each request takes the next scripted round.
const ai = { requests: [], script: [] };
const aiServer = await listen((req, res, raw) => {
  ai.requests.push(JSON.parse(raw));
  const next = ai.script.shift() ?? { text: 'Done.' };
  json(res, 200, { status: 'completed', output: next.calls
    ? next.calls.map(([name, args], i) => ({ type: 'function_call', id: `fc_${i}`, call_id: `call_${ai.requests.length}_${i}`, name, arguments: JSON.stringify(args ?? {}) }))
    : [{ type: 'message', content: [{ type: 'output_text', text: next.text }] }] });
});

// Stand-in WooCommerce store.
const CK = `ck_${'1'.repeat(40)}`; const CS = `cs_${'2'.repeat(40)}`;
const woo = { puts: 0 };
const product = { id: 21, name: 'Glow Serum', sku: 'GS', type: 'simple', status: 'publish', price: '15000', regular_price: '15000', sale_price: '', manage_stock: true, stock_quantity: 2, stock_status: 'instock' };
const night = { id: 22, name: 'Night Cream', sku: 'NC', type: 'simple', status: 'publish', price: '9000', regular_price: '9000', sale_price: '', manage_stock: true, stock_quantity: 0, stock_status: 'outofstock' };
const wooServer = await listen((req, res) => {
  const path = new URL(req.url, 'http://x').pathname.replace(/^\/shop/, '');
  if (path === '/wp-json/') return json(res, 200, { name: 'Glow Store', namespaces: ['wc/v3'] });
  if (Buffer.from(String(req.headers.authorization ?? '').slice(6), 'base64').toString() !== `${CK}:${CS}`) return json(res, 401, {});
  if (req.method === 'PUT') { woo.puts += 1; return json(res, 200, product); }
  if (path === '/wp-json/wc/v3/products') return json(res, 200, [product, night], { 'x-wp-total': '2' });
  if (path === '/wp-json/wc/v3/products/21') return json(res, 200, product);
  if (path === '/wp-json/wc/v3/orders') return json(res, 200, [{ id: 9, number: '9', status: 'completed', currency: 'NGN', total: '45000', date_created: new Date().toISOString(), customer_id: 3, billing: { first_name: 'Amaka', email: 'amaka@private.test', phone: '+2348000000009' }, line_items: [{ name: 'Glow Serum', quantity: 3 }], refunds: [] }]);
  return json(res, 404, { code: 'rest_no_route' });
});

// Stand-in Telegram Bot API.
const TOKEN = `5555555:${'T'.repeat(35)}`;
const tg = { hook: null, sends: [] };
const tgServer = await listen((req, res, raw) => {
  const body = JSON.parse(raw || '{}');
  const method = req.url.split('/').pop();
  if (method === 'getMe') return json(res, 200, { ok: true, result: { id: 5555555, is_bot: true, username: 'glow_bot', first_name: 'Glow' } });
  if (method === 'setWebhook') { tg.hook = body; return json(res, 200, { ok: true, result: true }); }
  if (method === 'sendMessage') { tg.sends.push(body); return json(res, 200, { ok: true, result: { message_id: tg.sends.length } }); }
  return json(res, 200, { ok: true, result: true });
});

const { pool, app } = setup({
  encryptionKey: randomBytes(32), publicBaseUrl: 'https://skyfly.test', wordpress: { allowLocalHttp: true }, cloudy: null,
  telegram: { apiBase: `http://127.0.0.1:${tgServer.address().port}` },
  analyst: { apiKey: `sk-proj-${'w'.repeat(40)}`, model: 'gpt-test', apiBase: `http://127.0.0.1:${aiServer.address().port}`, timeoutMs: 3000, dailyLimit: 50 },
});
let owner; let other; let A; let B;
const form = async (agent, path, body = {}, from = path) => { const _csrf = await csrfToken(agent, from); return agent.post(path).type('form').send({ _csrf, ...body }); };

before(async () => {
  await resetDatabase(pool);
  await signUp(app, { name: 'Founder', email: 'founder@skyfly.test' });
  await openClientSignup(pool);
  owner = await signUp(app, { name: 'Ada', email: 'ada@crew.test', business: 'Glow Shop' });
  other = await signUp(app, { name: 'Bo', email: 'bo@crew.test', business: 'Secret Rival' });
  [A, B] = await Promise.all(['Glow Shop', 'Secret Rival'].map(async (n) => (await pool.query('SELECT id FROM businesses WHERE name = $1', [n])).rows[0].id));
  const order = (b, ref, name, total) => pool.query(`INSERT INTO orders (business_id, reference, access_token, customer_name, phone, address, state, currency, total_minor, idempotency_key, request_fingerprint, status)
    VALUES ($1, $2, $3, $4, '+2348011112222', '1 Private Road', 'Lagos', 'NGN', $5, $6, 'fp', 'delivered')`, [b, ref, `tok-${ref}`, name, total, `idem-${ref}-${randomBytes(8).toString('hex')}`]);
  await order(A, 'GS-2001', 'Ngozi Private-Surname', 3000000);
  await order(B, 'RIVAL-777', 'Rival Customer', 7770000);
  // The owner connects the store and the bot, links the team chat, a customer subscribes.
  const base = `/businesses/${A}`;
  assert.equal((await form(owner, `${base}/wordpress/connect`, { site_url: `http://127.0.0.1:${wooServer.address().port}/shop`, auth_kind: 'woocommerce_key', login: CK, secret: CS }, `${base}/wordpress`)).status, 302);
  assert.equal((await form(owner, `${base}/telegram/connect`, { token: TOKEN }, `${base}/telegram`)).status, 302);
  const link = await form(owner, `${base}/telegram/link`, {}, `${base}/telegram`);
  const code = link.text.match(/start=([A-Za-z0-9_-]+)/)[1];
  const hook = (text, chatId, type = 'private') => request(app).post(new URL(tg.hook.url).pathname).set('x-telegram-bot-api-secret-token', tg.hook.secret_token)
    .send({ message: { text, chat: { id: chatId, type }, from: { id: chatId, first_name: 'Kemi' } } }).expect(200);
  await hook(`/start ${code}`, -4001, 'group');
  await hook('/start', 501);
  // Owner's permissions: store changes may be prepared; team notes may be sent.
  for (const [connector, level] of [['wordpress', 'prepare'], ['telegram', 'execute']]) assert.equal((await form(owner, `${base}/cloudy/permissions`, { connector, level }, `${base}/cloudy`)).status, 302);
  tg.sends.length = 0;
});
after(async () => { for (const s of [aiServer, wooServer, tgServer]) s.close(); await pool.end(); });

test('one instruction: Cloudy coordinates every specialist, reports honestly, and only prepares high-impact work', async () => {
  ai.script = [
    { calls: [['business_overview'], ['sales_summary', { days: 7 }], ['store_orders', { days: 7 }], ['store_inventory', { threshold: 5 }], ['customer_insights'], ['ad_performance', { period: 'last_7d' }], ['research_and_strategy']] },
    { calls: [
      ['prepare_store_update', { kind: 'stock_quantity', target_id: 21, value: '40', reasoning: 'Only 2 left; 3 sold this week' }],
      ['prepare_telegram_message', { text: 'Glow Serum is back in stock this week!', all_subscribers: true }],
      ['create_task', { title: 'Reorder Night Cream from the supplier', agent: 'operations', due_in_days: 2 }],
      ['notify_team_telegram', { text: 'Weekly review ready in Skyfly: 2 items wait for Ada\'s approval.' }],
    ] },
    { text: 'Weekly report — Financial: ... Operations: ... Sales: ... Researcher: ... Media Buyer: Meta is not connected. Waiting for you: 1 store change, 1 Telegram message.' },
  ];
  const r = await form(owner, `/businesses/${A}/cloudy/ask`, { message: 'Weekly review: sales on the website and in WooCommerce, stock, ads and customers. Prepare what we should do, tell the team, and give me one report.' }, `/businesses/${A}/cloudy`);
  assert.equal(r.status, 200, r.text.slice(0, 400));

  // 1. Which specialists worked, and the refused step.
  const steps = [...r.text.matchAll(/data-step="(\w+)" data-step-ok="(true|false)"/g)].map((m) => [m[1], m[2] === 'true']);
  assert.equal(steps.length, 11);
  assert.deepEqual(steps.filter(([, ok]) => !ok).map(([t]) => t), ['ad_performance']);
  const { rows: log } = await pool.query('SELECT agent, tool, connector, level, outcome, summary FROM cloudy_activity WHERE business_id = $1 ORDER BY id', [A]);
  assert.deepEqual([...new Set(log.map((x) => x.agent))].sort(), ['cloudy', 'finance', 'media_buyer', 'operations', 'researcher', 'sales']);
  assert.equal(log.find((x) => x.tool === 'ad_performance').outcome, 'refused');
  assert.match(log.find((x) => x.tool === 'ad_performance').summary, /Meta Ads Manager is not connected/);
  assert.ok(log.filter((x) => x.tool !== 'ad_performance').every((x) => x.outcome === 'ok'), JSON.stringify(log));

  // 2. The model was told the truth about connections and the rules, and saw every result.
  const [first, second, third] = ai.requests;
  assert.match(first.instructions, /"key":"wordpress","name":"WordPress \/ WooCommerce","status":"connected","permission":"prepare"/);
  assert.match(first.instructions, /"key":"telegram"[^}]*"status":"connected","permission":"execute"/);
  assert.match(first.instructions, /"key":"meta_ads"[^}]*"status":"not_connected"/);
  assert.match(first.instructions, /consolidated report/);
  assert.equal(first.tools.length, 25);
  assert.ok(first.tools.every((t) => /^\[(read|prepare|execute) · /.test(t.description)));
  const outputs = (req) => req.input.filter((i) => i.type === 'function_call_output').map((i) => i.output).join('\n');
  assert.match(outputs(second), /Night Cream/);
  assert.match(outputs(second), /"revenue_processing_and_completed":\{"NGN":45000\}/);
  assert.match(outputs(second), /not connected/);
  assert.match(outputs(third), /Prepared store change #\d+/);
  assert.match(outputs(third), /waiting for the owner's approval in Integrations → Telegram/);
  assert.match(outputs(third), /Sent to 1 of 1 team chat/);

  // 3. Side effects: prepared, not done — except the team note.
  assert.equal(woo.puts, 0);
  assert.equal((await pool.query("SELECT status FROM wordpress_changes WHERE business_id = $1", [A])).rows.map((x) => x.status).join(), 'proposed');
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM telegram_messages WHERE business_id = $1 AND kind = 'customer' AND status = 'proposed'", [A])).rows[0].n, 1);
  assert.deepEqual(tg.sends.map((s) => s.chat_id), [-4001]);
  assert.match(tg.sends[0].text, /Weekly review ready/);
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM cloudy_tasks WHERE business_id = $1 AND proposed_by_cloudy", [A])).rows[0].n, 1);

  // 4. The owner sees one answer, the steps, and what waits for approval.
  assert.match(r.text, /Weekly report — Financial/);
  const cc = await owner.get(`/businesses/${A}/cloudy`).expect(200);
  assert.match(cc.text, /data-pending-store>[\s\S]*Glow Serum: 2 → 40/);
  assert.match(cc.text, /data-pending-telegram>[\s\S]*1 recipient/);

  // 5. Nothing from another business, and no customer contact details, ever reached the model.
  const everything = JSON.stringify(ai.requests);
  for (const secret of ['Secret Rival', 'RIVAL-777', '7770000', '77700', 'Private-Surname', '+2348011112222', 'Private Road', 'amaka@private.test', '+2348000000009']) assert.ok(!everything.includes(secret), `${secret} reached the AI`);
});

test('the other business\'s Cloudy cannot see or act on this business\'s store, bot or prepared work', async () => {
  ai.script = [{ calls: [['store_orders'], ['telegram_overview'], ['pending_work']] }, { text: 'Nothing connected.' }];
  const r = await form(other, `/businesses/${B}/cloudy/ask`, { message: 'Show me my store and Telegram.' }, `/businesses/${B}/cloudy`);
  assert.equal(r.status, 200);
  const { rows } = await pool.query("SELECT tool, outcome FROM cloudy_activity WHERE business_id = $1 ORDER BY id", [B]);
  assert.deepEqual(rows.map((x) => `${x.tool}:${x.outcome}`), ['store_orders:refused', 'telegram_overview:refused', 'pending_work:ok']);
  const outputs = ai.requests.at(-1).input.filter((i) => i.type === 'function_call_output').map((i) => i.output).join();
  assert.ok(!outputs.includes('Glow') && !outputs.includes('Night Cream') && !outputs.includes('back in stock'));
});
