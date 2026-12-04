// OpenAI check from INSIDE the deployed Skyfly service (Render one-off job): same build, same settings as the
// live app. Proves the backend can use the key for the Media Buyer, at the smallest possible cost:
//   1. the key is present on the server (length and prefix only; the value is never printed);
//   2. GET /v1/models/<configured model>: key accepted and the model available to this account (free);
//   3. ONE tiny request through Skyfly's own engine call (callEngine 'chatgpt': /v1/responses, strict JSON
//      schema: the exact path that writes Media Buyer plans), with minimal reasoning effort. This is what
//      reveals quota / billing problems. Prints status, model and token usage.
// Prints only lines starting with "aic ".   node scripts/ai-check.mjs
import { loadConfig } from '../src/config.js';
import { callEngine, ENGINES } from '../src/services/analyst.js';

const out = (s) => console.log(`aic ${s}`);
const config = loadConfig();
const a = config.analyst;
let failed = false;
if (!a?.apiKey) { out('FAIL OPENAI_API_KEY is not set on this server (Media Buyer AI is off).'); process.exit(1); }
out(`key: present on the server, ${a.apiKey.length} characters, ${a.apiKey.startsWith('sk-') ? 'starts with "sk-"' : 'does NOT start with "sk-"'}`);
out(`settings: model ${a.model}${process.env.OPENAI_MODEL ? ' (OPENAI_MODEL)' : ' (default)'}, reasoning ${a.reasoningEffort}, endpoint ${new URL(a.apiBase).host}, ChatGPT engine ${ENGINES.chatgpt.ready(config) ? 'ON' : 'off'}`);

const m = await fetch(`${a.apiBase}/v1/models/${encodeURIComponent(a.model)}`, { headers: { authorization: `Bearer ${a.apiKey}` }, signal: AbortSignal.timeout(20000) }).catch((e) => ({ status: `error ${e.name}` }));
const mj = typeof m.json === 'function' ? await m.json().catch(() => ({})) : {};
if (m.status === 200) out(`PASS key accepted; model ${mj.id ?? a.model} is available to this OpenAI account`);
else { failed = true; out(`FAIL model check: HTTP ${m.status}${mj.error ? ` (${mj.error.code ?? mj.error.type ?? ''}: ${String(mj.error.message ?? '').slice(0, 160)})` : ''}`); }

if (!failed) {
  try {
    const t = Date.now();
    const r = await callEngine({ ...config, analyst: { ...a, reasoningEffort: 'minimal', timeoutMs: 60000 } }, 'chatgpt', {
      name: 'skyfly_check', instructions: 'Answer with ok set to true.', input: 'Configuration check.',
      schema: { type: 'object', additionalProperties: false, required: ['ok'], properties: { ok: { type: 'boolean' } } },
    });
    if (r.json?.ok !== true) throw new Error('unexpected answer');
    out(`PASS one request through the Media Buyer's engine call answered correctly in ${Date.now() - t} ms (tokens: ${r.usage?.input_tokens ?? '?'} in, ${r.usage?.output_tokens ?? '?'} out); no auth, quota or billing error`);
  } catch (e) { failed = true; out(`FAIL request through the Media Buyer's engine call: ${String(e.message).slice(0, 300)}`); }
}
out(failed ? 'RESULT: OpenAI is NOT usable by the Media Buyer yet' : 'RESULT: OpenAI is connected and usable by the Media Buyer');
process.exit(failed ? 1 : 0);
