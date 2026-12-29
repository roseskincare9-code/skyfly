// The workspace routes and who may use them, shared by the isolation tests (test/isolation-sweep.test.js, local)
// and the production isolation audit (test/e2e/live-isolation.e2e.js). The route list is read from workspace.js
// itself, so a new section or route is swept automatically; the access rules are written down here, independently
// of the code under test.
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';

export const routesDir = new URL('../../src/routes/', import.meta.url);

// Every route of a route file: [method, path] pairs, as written in the file. `obj` is the router's variable name.
export function routesOf(file, { from = 0, to = Infinity, obj = 'router' } = {}) {
  const src = readFileSync(new URL(file, routesDir), 'utf8').slice(from, to);
  const out = [];
  for (const m of src.matchAll(new RegExp(`\\b${obj}\\.(get|post)\\((\\[[^\\]]*\\]|'[^']*')`, 'g'))) {
    for (const p of m[2].match(/'[^']*'/g)) out.push([m[1], p.slice(1, -1)]);
  }
  return out;
}
// The part of a route file that belongs to one exported route function (a file can hold several).
export function functionSlice(file, fn) {
  const src = readFileSync(new URL(file, routesDir), 'utf8');
  const from = src.indexOf(`export function ${fn}(`);
  assert.ok(from >= 0, `${file} has no "export function ${fn}("`);
  const next = src.indexOf('\nexport ', from + 1);
  return { from, to: next < 0 ? Infinity : next };
}
// The workspace sections, read from workspace.js itself (every "scoped.use(...xxxRoutes(...))" line), so a section
// cannot be left out of the sweep: a new section is swept automatically, and an unreadable one fails the test.
// Each section: its address prefix, its route function and file, and the role permission its mount line requires.
export function workspaceMounts() {
  const src = readFileSync(new URL('workspace.js', routesDir), 'utf8');
  const files = Object.fromEntries([...src.matchAll(/^import \{([^}]*)\} from '\.\/(\w+\.js)';$/gm)]
    .flatMap(([, names, file]) => names.split(',').map((n) => [n.trim(), file])));
  const lines = src.split('\n').filter((l) => /^\s*scoped\.use\(/.test(l) && /\w+Routes\(/.test(l));
  return lines.map((line) => {
    const m = line.match(/scoped\.use\((?:'([^']*)',\s*)?(?:need\('(\w+)'\),\s*)?(\w+Routes)\(/);
    assert.ok(m, `workspace.js mount not understood by the sweep: ${line.trim()}`);
    const [, prefix = '', need = null, fn] = m;
    assert.ok(files[fn], `workspace.js: no import found for ${fn}`);
    return { prefix, need, fn, file: files[fn] };
  });
}
export function workspaceRoutes() {
  const list = [];
  for (const { prefix, need, fn, file } of workspaceMounts()) {
    for (const [m, p] of routesOf(file, functionSlice(file, fn))) list.push([m, prefix + (p === '/' ? '' : p), prefix, need]);
  }
  // Routes written directly in workspace.js (dashboard, activity, subscription, integrations, logo, old addresses).
  const ws = readFileSync(new URL('workspace.js', routesDir), 'utf8');
  for (const [m, p] of routesOf('workspace.js', { obj: 'scoped' })) {
    const line = ws.split('\n').find((l) => l.includes(`scoped.${m}(`) && l.includes(`'${p}'`)) ?? '';
    list.push([m, p === '/' ? '' : p, '', line.match(/need\('(\w+)'\)/)?.[1] ?? null]);
  }
  return list;
}
// Route files that are not workspace sections, each with where it is protected and tested instead. A route file
// in none of the lists fails the coverage test, so a new file must be classified (and swept, if it is a section).
export const NOT_WORKSPACE = {
  'admin.js': 'Super Admin area: swept below (every route, GET and POST, as business owners)',
  'auth.js': 'sign-in, registration, password recovery (self-signup, account-security, signup-test-link tests)',
  'businesses.js': 'the account\'s own business list and "new business" (tenancy tests)',
  'workspace.js': 'the workspace router itself: its own routes are swept with the sections',
  'api.js': 'mobile API: same membership check, no admin exception (mobile-api tests)',
  'mcp.js': 'MCP: a business\'s own API key only (wordpress / director tests)',
  'public.js': 'public pages and order API: API key of the page\'s business (swept below: "business API keys")',
  'paymentsPublic.js': 'payment webhooks and returns: signature and reference checks (payments tests)',
  'billing.js': 'Skyfly plan billing webhooks and returns (plan-billing tests)',
  'metaLogin.js': 'Facebook Login callback: signed state bound to the business (media-buyer-facebook-login tests)',
};
// Who may use each workspace route: the product's access rules, written here independently of the code under test
// (so weakening a check in the code cannot also weaken this test). "member" = any member of the business,
// "owner" = the owner only, otherwise the role permission needed (services/tenancy.js). Every swept route must have
// a rule here: a new section or route fails the coverage test until its rule is written down.
export const SECTION_RULES = {
  '/orders': 'orders', '/checkouts': 'orders', '/training': 'orders', '/google-sheets': 'integrations', '/products': 'catalog', '/landing-pages': 'catalog',
  '/branding': 'settings', '/settings': 'settings', '/payments': 'payments', '/api-keys': 'integrations', '/pixels': 'integrations', '/conversion-tracking': 'integrations',
  '/wordpress': 'integrations', '/telegram': 'integrations', '/team': 'team', '/email': 'marketing', '/media-buyer': 'marketing',
  '/cloudy': 'marketing', '/email-contacts': 'marketing', '/media-buyer/finance': 'owner', '/welcome': 'owner',
};
export const DIRECT_RULES = {
  '': 'member', '/activity': 'settings', '/sheet-backup': 'member', '/sheet-backup/*': 'member', '/branding/logo': 'member', '/subscription': 'member',
  '/subscription/checkout': 'owner', '/integrations': 'integrations', '/customers': 'orders', '/analytics': 'catalog',
};
export const ruleOf = (path, prefix) => (prefix === '' ? DIRECT_RULES[path] : SECTION_RULES[prefix]);
