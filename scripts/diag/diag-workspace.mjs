// Read-only: what Render's API exposes about the Skyfly workspace (plan/billing fields, if any). Prints field NAMES
// for objects that could hold personal data, and values only for plan/status/suspension fields. Changes nothing.
const API = 'https://api.render.com/v1';
const H = { Authorization: `Bearer ${process.env.RENDER_API_KEY}`, Accept: 'application/json' };
const get = async (p) => { const r = await fetch(API + p, { headers: H }); let b = null; try { b = await r.json(); } catch {} return { s: r.status, b }; };
const WS = 'tea-db72nh8m7kps73br4dg0';
const safe = (o) => Object.fromEntries(Object.entries(o || {}).filter(([k]) => /plan|tier|status|suspend|billing|subscription|type|created|updated/i.test(k)));
const own = await get(`/owners/${WS}`);
console.log('owner', WS, 'HTTP', own.s, 'fields:', Object.keys(own.b || {}).join(','), 'plan/status values:', JSON.stringify(safe(own.b)));
for (const p of [`/owners/${WS}/billing`, `/owners/${WS}/subscription`, `/owners/${WS}/invoices`, `/owners/${WS}/payment-methods`, `/workspaces/${WS}`, `/teams/${WS}`, '/billing/invoices', '/subscriptions']) {
  const r = await get(p); console.log('endpoint', p, 'HTTP', r.s);
}
for (const id of ['srv-db8dgdhsrm7s73e959qg', 'srv-dcasm3ivcj2c73b4onag']) {
  const r = await get(`/services/${id}`); const s = r.b || {};
  console.log('service', s.name, '| ownerId', s.ownerId, '| type', s.type, '| plan', s.serviceDetails?.plan, '| suspended', s.suspended, '| suspenders', JSON.stringify(s.suspenders || []), '| region', s.serviceDetails?.region);
}
const db = await get('/postgres/dpg-db8dfggm7kps73e0es10-a'); const d = db.b || {};
console.log('postgres', d.name, '| owner', d.owner?.id, '| plan', d.plan, '| status', d.status, '| suspended', d.suspended, '| suspenders', JSON.stringify(d.suspenders || []));
