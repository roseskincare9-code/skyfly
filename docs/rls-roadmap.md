# Roadmap: PostgreSQL row-level security (RLS) as a second tenant-isolation layer

Status: **planned, not started.** Owner decision of 9 Dec 2026: RLS is wanted as an additional layer, but must not
delay the current production verification (#152 → live Phase 1 test → two-business isolation audit).

## Why
Today isolation is enforced by the application: every business-owned query filters by the business taken from the
signed-in membership, never from the request (`workspaceAccess`, `src/services/tenancy.js`), and the tests sweep all
231 workspace routes, the APIs, the mobile API and the AI tools. The database adds structural guards (every
business-owned table has `business_id NOT NULL` with a foreign key; triggers refuse links between two businesses'
records; one account per business; append-only Super Admin view log). What the database does **not** do today is stop
a query that forgets its `WHERE business_id = …`. RLS closes that: such a query would return nothing instead of
another business's rows.

## Proposed implementation (phased)
1. **Inventory.** The tenant-schema test already classifies every table as business-owned, child of a business-owned
   row, or platform. That list is the RLS scope (business-owned and child tables).
2. **Request context.** One helper runs each request's queries in a transaction that first does
   `SELECT set_config('skyfly.business_id', $1, true)` (transaction-local, so a pooled connection cannot leak it to
   the next request). Routes keep using the same queries; the helper replaces direct `pool.query` in workspace,
   API, mobile API, MCP and AI-tool code paths (about 27 files use `pool.connect()` today; many more use `pool.query`).
3. **Policies.** For each scoped table: `ALTER TABLE … ENABLE ROW LEVEL SECURITY; … FORCE ROW LEVEL SECURITY;` and
   `CREATE POLICY tenant ON … USING (business_id = current_setting('skyfly.business_id', true)::bigint)
   WITH CHECK (same)`. Child tables use `EXISTS` on their parent, or get a denormalised `business_id` (the
   cross-business triggers already guarantee it matches).
4. **Roles.** The web app connects as a new role **without** `BYPASSRLS` and not the table owner. Platform jobs that
   legitimately work across businesses (subscription expiry, email automations, Google Sheets copies, backups,
   Super Admin pages, migrations) use a separate role or an explicit, audited `skyfly.platform = on` setting that a
   policy allows only for that role.
5. **Roll-out.** Start in "shadow" mode in staging (policies on, app role still able to bypass; log every query that
   would have been refused), fix the code paths, then switch tables over a few at a time, most sensitive first
   (orders, customers, ad finance, AI conversations, integrations' encrypted keys).

## Compatibility risks
- **Connection pooling:** a session-level setting would leak between requests; only transaction-local
  `set_config(..., true)` inside an explicit transaction is safe. Every scoped query must run inside that
  transaction, which changes how many routes use the pool.
- **Background jobs and Super Admin pages** read across businesses; without a platform role they would silently see
  nothing (empty pages, emails not sent) rather than fail loudly.
- **Render Postgres:** the role setup (non-owner app role, `FORCE ROW LEVEL SECURITY`) must be done by the database
  owner; check the plan allows creating roles, or use `SET ROLE` within one login.
- **Performance:** policies add a predicate per row; the existing `business_id` indexes cover it, but `EXISTS`
  policies on child tables need checking with `EXPLAIN` on large tables (orders, events).
- **Migrations and backups** must run as the owner role (bypasses RLS) and stay that way.
- **Public pages and webhooks** (landing pages, checkout, payment webhooks) find the business from a slug, token or
  signature first; they must set the context from that lookup, not skip it.

## Testing requirements
- The existing isolation sweep, tenancy, mobile API, AI-tool and MCP tests must pass unchanged with RLS on.
- New: for every scoped table, a query run with business A's context returns none of B's rows and cannot insert,
  update or delete B's rows (generated from the tenant-schema classification, so a new table without a policy fails).
- New: a query run with **no** context returns nothing (fails closed).
- New: the app's database role has no `BYPASSRLS` and does not own the tables (checked in a test against
  `pg_roles` / `pg_class`).
- Background jobs and Super Admin pages: tests that they still see all businesses through the platform role, and
  that this access is audited.
- Load check on the largest tables with `EXPLAIN ANALYZE` before and after.
- Browser journey and live checks re-run after each roll-out step; production roll-out only with owner approval.

## Size
A multi-PR project (helper and context, then tables in groups, then the role switch). It does not change any
customer-facing behaviour when correct, which is exactly what the tests above must prove.
