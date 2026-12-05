// Skyfly's MCP server (Model Context Protocol, Streamable HTTP transport, JSON responses): outside AI clients
// (Claude, ChatGPT and other MCP clients) can use the SAME Cloudy tools as the Command Center, for ONE business.
//   POST /mcp  Authorization: Bearer sky_…   (an API key of that business created with "Allow MCP access")
// Only read and prepare tools are offered; execute tools stay inside Skyfly. The business's Cloudy permissions,
// connection checks and the activity log apply to every call. The business comes from the key, never from input.
import { Router } from 'express';
import { asyncHandler } from '../lib/http.js';
import { hashApiKey } from '../lib/apiKeys.js';
import { subscriptionState } from '../services/tenancy.js';
import { toolList, callTool, AGENTS } from '../services/director.js';

const VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'];
const PER_MINUTE = 60;

export function mcpRoutes({ pool, config }) {
  const router = Router();

  async function authenticate(req) {
    const m = (req.get('authorization') || '').match(/^Bearer\s+(sky_[A-Za-z0-9_-]{20,})$/);
    if (!m) return null;
    const { rows: [k] } = await pool.query(
      `UPDATE api_keys k SET last_used_at = now() FROM businesses b
        WHERE k.key_hash = $1 AND k.revoked_at IS NULL AND k.allow_mcp AND b.id = k.business_id
        RETURNING k.business_id, b.subscription_status, b.subscription_expires_on::text, (now() AT TIME ZONE b.timezone)::date::text AS local_today`, [hashApiKey(m[1])]);
    return k ?? null;
  }
  const rpcError = (id, code, message) => ({ jsonrpc: '2.0', id: id ?? null, error: { code, message } });

  async function handle(msg, businessId) {
    if (!msg || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') return rpcError(msg?.id, -32600, 'Invalid request');
    const isNotification = msg.id === undefined;
    const ok = (result) => (isNotification ? null : { jsonrpc: '2.0', id: msg.id, result });
    switch (msg.method) {
      case 'initialize': {
        const asked = msg.params?.protocolVersion;
        return ok({ protocolVersion: VERSIONS.includes(asked) ? asked : VERSIONS[0], capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'skyfly-cloudy', title: 'Skyfly (Cloudy tools)', version: '1.0.0' },
          instructions: 'Tools for ONE Skyfly business: orders, customers, abandoned checkouts, Meta advertising and profitability, approved research and strategy, tasks. Prepare tools create drafts and proposals that wait for the owner\'s approval in Skyfly; nothing spends money or sends messages.' });
      }
      case 'notifications/initialized': case 'notifications/cancelled': return null;
      case 'ping': return ok({});
      case 'tools/list':
        return ok({ tools: toolList({ mcp: true }).map((t) => ({ name: t.name, title: t.name.replace(/_/g, ' '), description: `[${t.level} · ${AGENTS[t.agent].name}] ${t.description}`, inputSchema: t.inputSchema,
          annotations: { readOnlyHint: t.level === 'read', destructiveHint: false, idempotentHint: t.level === 'read', openWorldHint: t.connector !== 'skyfly' } })) });
      case 'tools/call': {
        const name = msg.params?.name;
        if (!toolList({ mcp: true }).some((t) => t.name === name)) return rpcError(msg.id, -32602, `Unknown tool: ${String(name).slice(0, 60)}`);
        const out = await callTool({ pool, config, businessId, userId: null, source: 'mcp' }, name, msg.params?.arguments ?? {});
        return ok({ content: [{ type: 'text', text: JSON.stringify(out.ok ? out.result : { error: out.error }) }], isError: !out.ok });
      }
      default: return isNotification ? null : rpcError(msg.id, -32601, `Method not found: ${msg.method.slice(0, 60)}`);
    }
  }

  router.post('/', asyncHandler(async (req, res) => {
    const key = await authenticate(req);
    if (!key) {
      res.set('WWW-Authenticate', 'Bearer realm="skyfly-mcp"');
      return res.status(401).json(rpcError(null, -32001, 'Use an API key of your business created with "Allow MCP access" (Settings → API Keys).'));
    }
    if (!subscriptionState(key).open) return res.status(402).json(rpcError(null, -32002, 'This business\'s Skyfly subscription is not active.'));
    const { rows: [rate] } = await pool.query("SELECT count(*)::int AS n FROM cloudy_activity WHERE business_id = $1 AND source = 'mcp' AND created_at > now() - interval '1 minute'", [key.business_id]);
    if (rate.n >= PER_MINUTE) return res.status(429).json(rpcError(null, -32003, 'Too many tool calls; wait a minute.'));
    const body = req.body;
    if (Array.isArray(body)) {
      const out = (await Promise.all(body.slice(0, 20).map((m) => handle(m, key.business_id)))).filter(Boolean);
      return out.length ? res.json(out) : res.status(202).end();
    }
    const out = await handle(body, key.business_id);
    return out ? res.json(out) : res.status(202).end();
  }));
  // No server-initiated stream and no sessions in this server.
  router.get('/', (req, res) => res.set('Allow', 'POST').status(405).json(rpcError(null, -32000, 'Use POST.')));
  router.delete('/', (req, res) => res.set('Allow', 'POST').status(405).end());
  return router;
}
