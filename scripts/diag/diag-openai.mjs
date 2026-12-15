// DIAGNOSTIC BRANCH ONLY. Read-only OpenAI model check approved by the owner (15 Dec 2026):
// is MODEL available to the existing Skyfly API account, and does it accept the exact request shapes Skyfly
// sends (src/services/cloudy.js, analyst.js, research.js, director.js)? Changes nothing anywhere.
// The key is read from the Render service, masked at once, used only in the Authorization header to
// api.openai.com, and never printed. OpenAI error texts are redacted of anything key-like.
const MODEL = process.env.MODEL || 'gpt-6.2-sol';
const API = 'https://api.render.com/v1';
async function render(path) {
  const res = await fetch(`${API}${path}`, { headers: { Authorization: `Bearer ${process.env.RENDER_API_KEY}`, Accept: 'application/json' }, signal: AbortSignal.timeout(30000) });
  if (!res.ok) throw new Error(`Render API GET ${path.replace(/\/env-vars\/.*/, '/env-vars/…')} → HTTP ${res.status}`);
  return res.json();
}
let svc;
for (const o of (await render('/owners?limit=20')).map((x) => x.owner ?? x)) {
  svc = (await render(`/services?ownerId=${encodeURIComponent(o.id)}&limit=100`)).map((x) => x.service ?? x).find((x) => x.name === 'skyfly');
  if (svc) break;
}
if (!svc) throw new Error('skyfly web service not found');
const ev = (await render(`/services/${svc.id}/env-vars?limit=100`)).map((x) => x.envVar ?? x);
const keyVar = ev.find((e) => e.key === 'OPENAI_API_KEY');
if (!keyVar?.value) throw new Error('OPENAI_API_KEY is not set on the service');
const KEY = keyVar.value;
console.log(`::add-mask::${KEY}`);
console.log(`Service: ${svc.name}. OPENAI_MODEL set: ${ev.some((e) => e.key === 'OPENAI_MODEL')}; OPENAI_REASONING_EFFORT set: ${ev.some((e) => e.key === 'OPENAI_REASONING_EFFORT')}; env var count: ${ev.length}`);

const redact = (s) => String(s ?? '').replace(/sk-[A-Za-z0-9_\-*.]{4,}/g, 'sk-…').replace(KEY, '…').slice(0, 300);
async function oa(path, body) {
  const res = await fetch(`https://api.openai.com${path}`, {
    method: body ? 'POST' : 'GET', signal: AbortSignal.timeout(180000),
    headers: { authorization: `Bearer ${KEY}`, ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined,
  });
  const j = await res.json().catch(() => ({}));
  return { status: res.status, j };
}
const textOf = (j) => (j.output_text ?? (j.output ?? []).flatMap((o) => o.content ?? []).filter((c) => c.type === 'output_text').map((c) => c.text).join('')).trim();
const reasoningParams = /^(gpt-5|o\d)/.test(MODEL); // what Skyfly's code would add for this name
const results = [];
const rec = (name, ok, detail) => { results.push({ name, ok }); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name} — ${detail}`); };

// 1. availability
const one = await oa(`/v1/models/${encodeURIComponent(MODEL)}`);
rec(`model ${MODEL} is available to this account`, one.status === 200, one.status === 200 ? `id ${one.j.id}, owned_by ${one.j.owned_by}` : `HTTP ${one.status}: ${redact(one.j.error?.message)}`);
const list = await oa('/v1/models');
const ids = (list.j.data ?? []).map((m) => m.id).filter((id) => /^(gpt|o\d|chatgpt)/.test(id)).sort();
console.log(`Models on this account (gpt/o families, ${ids.length}): ${ids.join(', ')}`);

const base = { model: MODEL, store: false };
const chk = (name, r, extra = () => true) => {
  const t = r.status === 200 ? textOf(r.j) : '';
  const ok = r.status === 200 && r.j.status !== 'incomplete' && !!t && extra(r.j, t);
  rec(name, ok, r.status === 200 ? `status ${r.j.status}, model ${r.j.model}, ${r.j.usage?.input_tokens ?? '?'} in/${r.j.usage?.output_tokens ?? '?'} out tokens, reply: ${JSON.stringify(t.slice(0, 80))}` : `HTTP ${r.status}: ${redact(r.j.error?.message)}`);
  return r;
};
if (one.status === 200) {
  console.log(`Skyfly's code would ${reasoningParams ? '' : 'NOT '}add reasoning parameters for this model name.`);
  // 2. Cloudy chat shape (cloudy.js): instructions + history with assistant output_text, store false
  chk('Cloudy chat request shape (instructions, history, store:false)', await oa('/v1/responses', { ...base, instructions: 'You are a test. Answer in one short sentence.', max_output_tokens: 8000,
    input: [{ role: 'user', content: [{ type: 'input_text', text: 'Say hello.' }] }, { role: 'assistant', content: [{ type: 'output_text', text: 'Hello.' }] }, { role: 'user', content: [{ type: 'input_text', text: 'Now reply with exactly: OK' }] }] }));
  // 3. Analyst shape (analyst.js): strict JSON schema
  const schema = { type: 'object', additionalProperties: false, required: ['verdict', 'score'], properties: { verdict: { type: 'string' }, score: { type: 'integer' } } };
  chk('Analyst strict JSON schema output', await oa('/v1/responses', { ...base, instructions: 'Return the JSON requested.', input: 'Rate the word "test" from 1 to 5.', max_output_tokens: 16000,
    text: { format: { type: 'json_schema', name: 'probe', schema, strict: true } } }), (j, t) => { try { const o = JSON.parse(t); return typeof o.score === 'number'; } catch { return false; } });
  // 4. Research shape (research.js): web_search tool + strict JSON
  chk('Research: web_search tool with strict JSON', await oa('/v1/responses', { ...base, instructions: 'Use web search once, then return the JSON.', input: 'What is the capital of Nigeria? verdict = the city.', max_output_tokens: 24000,
    tools: [{ type: 'web_search', search_context_size: 'low' }], max_tool_calls: 2, include: ['web_search_call.action.sources'], text: { format: { type: 'json_schema', name: 'probe', schema, strict: true } } }),
    (j, t) => { try { JSON.parse(t); return true; } catch { return false; } });
  // 5. Director shape (director.js): function call, then a second round passing back the output items (store:false)
  const tools = [{ type: 'function', name: 'get_order_count', description: 'Returns the number of orders today.', parameters: { type: 'object', properties: {}, additionalProperties: false } }];
  const input = [{ role: 'user', content: 'How many orders today? Use the tool.' }];
  const r1 = await oa('/v1/responses', { ...base, instructions: 'Use tools to answer.', input, tools, max_output_tokens: 12000 });
  const calls = (r1.j.output ?? []).filter((o) => o.type === 'function_call');
  rec('Director round 1: the model calls a tool', r1.status === 200 && calls.length > 0, r1.status === 200 ? `${calls.length} call(s); output item types: ${(r1.j.output ?? []).map((o) => o.type).join(',')}` : `HTTP ${r1.status}: ${redact(r1.j.error?.message)}`);
  if (calls.length) {
    chk('Director round 2: tool result returned with the previous output items (store:false)', await oa('/v1/responses', { ...base, instructions: 'Use tools to answer.', tools, max_output_tokens: 12000,
      input: [...input, ...r1.j.output, ...calls.map((c) => ({ type: 'function_call_output', call_id: c.call_id, output: '{"orders":7}' }))] }), (j, t) => /7/.test(t));
  }
}
const failed = results.filter((r) => !r.ok).length;
console.log(failed ? `${failed} check(s) FAILED` : 'All checks passed: the model is available and compatible with Skyfly\'s requests');
if (failed) process.exitCode = 1;
