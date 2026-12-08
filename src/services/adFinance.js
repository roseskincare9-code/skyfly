// Ad Finance Center, phase F1: each business's OWN saved advertising allocations per Meta ad account.
// These are Skyfly's internal records ("what the owner plans to put into each account"), NOT money: nothing here
// calls Meta, pays Meta, changes a campaign budget or an account spending limit. Every query is scoped to one
// business; the owner alone changes anything; managers may only read, and only when the owner allows it.
import { formatMoney } from '../lib/money.js';

export class FinanceError extends Error {
  constructor(message, status = 400) { super(message); this.status = status; }
}

export const PERIODS = { once: 'One-off', daily: 'Per day', weekly: 'Per week', monthly: 'Per month' };
export const MAX_MINOR = 10_000_000_000_000; // 100 billion in major units: far above any real allocation

// Meta's ad account status codes, as stored on the business's connection when it was last read from Meta.
const RESTRICTED = new Set([2, 7, 100, 101]); // disabled, pending risk review, pending closure, closed
const PAYMENT_PROBLEM = new Set([3, 8, 9]); // unsettled, pending settlement, in grace period
const META_STATUS = { 1: 'Active', 2: 'Disabled by Meta', 3: 'Unsettled (unpaid balance)', 7: 'Pending risk review', 8: 'Pending settlement', 9: 'In grace period', 100: 'Pending closure', 101: 'Closed' };

// "20,000", "₦20,000.50", "20000" → minor units (kobo, cents). Blank → null. Anything else → FinanceError.
export function parseAmount(input, label = 'Amount') {
  const raw = String(input ?? '').trim();
  if (raw === '') return null;
  const cleaned = raw.replace(/[,\s₦£$€]/g, '').replace(/^NGN|^USD|^GBP|^EUR/i, '');
  if (!/^\d{1,14}(\.\d{1,2})?$/.test(cleaned)) throw new FinanceError(`${label}: enter a number such as 20000 or 20,000.50 (no minus sign).`);
  const [whole, frac = ''] = cleaned.split('.');
  const minor = Number(whole) * 100 + Number(frac.padEnd(2, '0'));
  if (!Number.isSafeInteger(minor) || minor > MAX_MINOR) throw new FinanceError(`${label}: the amount is too large.`);
  return minor;
}

// "33.5" → 3350 basis points (hundredths of a percent).
export function parsePercent(input, label) {
  const cleaned = String(input ?? '').trim().replace(/%$/, '');
  if (!/^\d{1,3}(\.\d{1,2})?$/.test(cleaned)) throw new FinanceError(`${label}: enter a percentage such as 25 or 12.5.`);
  const [whole, frac = ''] = cleaned.split('.');
  const bp = Number(whole) * 100 + Number(frac.padEnd(2, '0'));
  if (bp <= 0 || bp > 10000) throw new FinanceError(`${label}: the percentage must be above 0 and at most 100.`);
  return bp;
}

// Splits `total` (integer) between items by weight, exactly (largest remainder; ties go to the earlier item).
function byWeight(total, items, unit) {
  const units = Math.floor(total / unit);
  const W = items.reduce((a, i) => a + i.weight, 0);
  const raw = items.map((i) => ({ key: i.key, q: Math.floor((units * i.weight) / W), r: (units * i.weight) % W }));
  let left = units - raw.reduce((a, x) => a + x.q, 0);
  const order = raw.map((x, idx) => ({ idx, r: x.r })).sort((a, b) => b.r - a.r || a.idx - b.idx);
  for (const { idx } of order) { if (left <= 0) break; raw[idx].q += 1; left -= 1; }
  const out = new Map(raw.map((x) => [x.key, x.q * unit]));
  // Anything below one unit (only when the total is not a whole number of units) goes to the first item.
  const rest = total - units * unit;
  if (rest) out.set(items[0].key, out.get(items[0].key) + rest);
  return out;
}

// The split calculator. items: [{ key, weight (positive integer), min (minor|null), max (minor|null) }].
// Returns Map key → amount (minor units) that sums EXACTLY to total and respects every minimum and maximum, or
// throws FinanceError when that is impossible (e.g. the total is below the sum of the minimums).
export function distribute(total, items) {
  if (!Number.isSafeInteger(total) || total <= 0) throw new FinanceError('Enter a total above zero.');
  if (!items.length) throw new FinanceError('Choose at least one ad account.');
  const mins = items.reduce((a, i) => a + (i.min ?? 0), 0);
  if (mins > total) throw new FinanceError(`Insufficient allocation: the total is less than the accounts' minimums added together (${mins / 100} needed).`);
  if (items.every((i) => i.max != null)) {
    const maxes = items.reduce((a, i) => a + i.max, 0);
    if (maxes < total) throw new FinanceError(`The total is more than the accounts' maximums added together (${maxes / 100} at most).`);
  }
  // Whole currency units (e.g. whole naira) whenever the total and every limit allow it.
  const unit = [total, ...items.flatMap((i) => [i.min ?? 0, i.max ?? 0])].every((v) => v % 100 === 0) ? 100 : 1;
  const fixed = new Map();
  let free = [...items];
  for (let guard = 0; guard <= items.length + 1; guard += 1) {
    const remaining = total - [...fixed.values()].reduce((a, v) => a + v, 0);
    if (!free.length) {
      if (remaining !== 0) throw new FinanceError('These minimums and maximums cannot add up to this total. Change the total or the limits.');
      return new Map(items.map((i) => [i.key, fixed.get(i.key)]));
    }
    const shares = byWeight(remaining, free, unit);
    const over = free.filter((i) => i.max != null && shares.get(i.key) > i.max);
    const under = free.filter((i) => i.min != null && shares.get(i.key) < i.min);
    if (!over.length && !under.length) {
      for (const i of free) fixed.set(i.key, shares.get(i.key));
      return new Map(items.map((i) => [i.key, fixed.get(i.key)]));
    }
    // Fix the side with the larger violation first (the classic clipping method: it always converges).
    const excess = over.reduce((a, i) => a + shares.get(i.key) - i.max, 0);
    const deficit = under.reduce((a, i) => a + i.min - shares.get(i.key), 0);
    const pin = excess >= deficit ? over.map((i) => [i.key, i.max]) : under.map((i) => [i.key, i.min]);
    for (const [k, v] of pin) fixed.set(k, v);
    free = free.filter((i) => !fixed.has(i.key));
  }
  throw new FinanceError('These minimums and maximums cannot add up to this total. Change the total or the limits.');
}

// Every ad account of THIS business: connected ones (with their saved amount, if any) and saved amounts whose
// account is no longer connected. `state` says whether the account could be included in a future funding run.
export async function financeAccounts(db, businessId, fallbackCurrency = 'NGN') {
  const { rows } = await db.query(
    `SELECT coalesce(c.ad_account_id, a.ad_account_id) AS ad_account_id, c.id AS connection_id, c.ad_account_name, c.currency AS meta_currency,
            c.account_status, c.status AS connection_status, c.verified_at, c.selected,
            a.id AS allocation_id, a.verified_name, a.currency, a.amount_minor, a.period, a.min_minor, a.max_minor, a.updated_at, u.name AS updated_by_name
       FROM (SELECT * FROM ad_connections WHERE business_id = $1) c
       FULL JOIN (SELECT * FROM ad_finance_allocations WHERE business_id = $1) a ON a.ad_account_id = c.ad_account_id
       LEFT JOIN users u ON u.id = a.updated_by
      ORDER BY coalesce(c.ad_account_name, a.verified_name, '') , 1`, [businessId]);
  return rows.map((r) => ({ ...r, currency: r.currency ?? r.meta_currency ?? fallbackCurrency, ...stateOf(r) }));
}

function stateOf(r) {
  const flags = [];
  if (!r.connection_id) return { state: 'disconnected', label: 'Disconnected', eligible: false, flags: ['This account is no longer connected to this business. It is excluded until it is reconnected.'] };
  if (r.connection_status !== 'verified') return { state: 'reconnect', label: 'Reconnect needed', eligible: false, flags: ['Skyfly could not verify this connection. Reconnect it in the AI Media Buyer.'] };
  if (RESTRICTED.has(r.account_status)) return { state: 'restricted', label: 'Restricted', eligible: false, flags: [`Meta reports: ${META_STATUS[r.account_status]}. Excluded; Skyfly never works around a Meta restriction.`] };
  if (PAYMENT_PROBLEM.has(r.account_status)) return { state: 'payment_problem', label: 'Payment problem', eligible: false, flags: [`Meta reports: ${META_STATUS[r.account_status]}. Settle it on Meta first.`] };
  if (r.allocation_id && r.verified_name != null && r.ad_account_name != null && r.verified_name !== r.ad_account_name) {
    flags.push(`The account's name on Meta changed from "${r.verified_name}" to "${r.ad_account_name}" since the amount was saved. Check it is the right account, then save again.`);
  }
  if (r.allocation_id && r.meta_currency && r.currency !== r.meta_currency) {
    flags.push(`The account's currency on Meta is now ${r.meta_currency}, but the saved amount is in ${r.currency}. Save the amount again in ${r.meta_currency}.`);
  }
  if (flags.length) return { state: 'check', label: 'Check needed', eligible: false, flags };
  return { state: 'active', label: r.account_status === 1 ? 'Active' : 'Connected', eligible: true, flags };
}

// Totals of the saved amounts, per currency and period (never added across currencies or periods).
export function totalsOf(accounts) {
  const map = new Map();
  for (const a of accounts.filter((x) => x.allocation_id)) {
    const k = `${a.currency}|${a.period}`;
    const t = map.get(k) ?? { currency: a.currency, period: a.period, total: 0, eligible: 0, accounts: 0, excluded: 0 };
    t.total += Number(a.amount_minor); t.accounts += 1;
    if (a.eligible) t.eligible += Number(a.amount_minor); else t.excluded += 1;
    map.set(k, t);
  }
  const order = Object.keys(PERIODS);
  return [...map.values()].sort((x, y) => x.currency.localeCompare(y.currency) || order.indexOf(x.period) - order.indexOf(y.period));
}

const snap = (a) => (a?.allocation_id || a?.amount_minor != null
  ? { amount: Number(a.amount_minor), currency: a.currency, period: a.period, min: a.min_minor == null ? null : Number(a.min_minor), max: a.max_minor == null ? null : Number(a.max_minor) }
  : null);
const lockBusiness = (client, businessId) => client.query('SELECT pg_advisory_xact_lock(860086, $1::int)', [businessId]);

// Reads the allocation form: amount_<id>, period_<id>, min_<id>, max_<id> for each connected account. Returns
// the rows to save (blank amount = no saved amount for that account). Validates everything before anything is
// written, so a form with one bad line saves nothing.
export function readAllocationForm(body, accounts) {
  const out = [];
  for (const a of accounts.filter((x) => x.connection_id)) {
    const id = a.ad_account_id;
    if (!(`amount_${id}` in body)) continue; // not on the form: left as it is
    const name = a.ad_account_name ?? `act_${id}`;
    const amount = parseAmount(body[`amount_${id}`], name);
    const min = parseAmount(body[`min_${id}`], `${name} minimum`);
    const max = parseAmount(body[`max_${id}`], `${name} maximum`);
    const period = String(body[`period_${id}`] ?? a.period ?? 'daily');
    if (!PERIODS[period]) throw new FinanceError(`${name}: choose how often the amount applies.`);
    if (amount == null) { out.push({ id, remove: true }); continue; }
    if (min != null && max != null && min > max) throw new FinanceError(`${name}: the minimum is above the maximum.`);
    if (min != null && amount < min) throw new FinanceError(`${name}: ${formatMoney(amount, a.currency)} is below its minimum of ${formatMoney(min, a.currency)}.`);
    if (max != null && amount > max) throw new FinanceError(`${name}: ${formatMoney(amount, a.currency)} is above its maximum of ${formatMoney(max, a.currency)}.`);
    out.push({ id, amount, min, max, period });
  }
  return out;
}

// Saves allocations for THIS business in one transaction and returns the list of real changes (for the audit).
// `stamp` (from the page the owner edited) refuses the save if someone changed the amounts in between.
export async function saveAllocations(pool, { businessId, userId, rows, stamp = null, fallbackCurrency }) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await lockBusiness(client, businessId);
    const accounts = await financeAccounts(client, businessId, fallbackCurrency);
    if (stamp != null && stamp !== stampOf(accounts)) throw new FinanceError('The saved amounts were changed (in another tab or by another session) since you opened this page. Nothing was saved: check the current amounts and try again.', 409);
    const byId = new Map(accounts.map((a) => [a.ad_account_id, a]));
    const changes = [];
    for (const r of rows) {
      const a = byId.get(r.id);
      // Only accounts connected to THIS business can receive an amount (server-side, whatever the form says).
      if (!a || (!r.remove && !a.connection_id)) throw new FinanceError(`Ad account act_${r.id} is not connected to this business.`, 404);
      const before = snap(a);
      if (r.remove) {
        if (!before) continue;
        await client.query('DELETE FROM ad_finance_allocations WHERE business_id = $1 AND ad_account_id = $2', [businessId, r.id]);
        changes.push({ ad_account_id: r.id, name: a.ad_account_name ?? a.verified_name, before, after: null });
        continue;
      }
      const currency = a.meta_currency ?? fallbackCurrency;
      const after = { amount: r.amount, currency, period: r.period, min: r.min, max: r.max };
      const nameChanged = a.allocation_id && a.verified_name !== a.ad_account_name;
      if (before && JSON.stringify(before) === JSON.stringify(after) && !nameChanged) continue;
      await client.query(
        `INSERT INTO ad_finance_allocations (business_id, ad_account_id, verified_name, currency, amount_minor, period, min_minor, max_minor, updated_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
         ON CONFLICT (business_id, ad_account_id) DO UPDATE SET verified_name = EXCLUDED.verified_name, currency = EXCLUDED.currency,
           amount_minor = EXCLUDED.amount_minor, period = EXCLUDED.period, min_minor = EXCLUDED.min_minor, max_minor = EXCLUDED.max_minor,
           updated_by = EXCLUDED.updated_by, updated_at = now()`,
        [businessId, r.id, a.ad_account_name, currency, r.amount, r.period, r.min, r.max, userId]);
      changes.push({ ad_account_id: r.id, name: a.ad_account_name, before, after });
    }
    await client.query('COMMIT');
    return changes;
  } catch (err) { await client.query('ROLLBACK'); throw err; } finally { client.release(); }
}

// A short fingerprint of the current saved amounts (detects a change made after the page was opened).
export function stampOf(accounts) {
  const s = accounts.filter((a) => a.allocation_id).map((a) => `${a.ad_account_id}:${a.amount_minor}:${a.currency}:${a.period}:${a.min_minor}:${a.max_minor}:${a.verified_name}`).sort().join('|');
  let h = 0;
  for (let i = 0; i < s.length; i += 1) h = (Math.imul(h, 31) + s.charCodeAt(i)) | 0;
  return `${accounts.filter((a) => a.allocation_id).length}-${(h >>> 0).toString(36)}`;
}

// ---------- Templates (per business).
export async function listTemplates(db, businessId) {
  const { rows } = await db.query('SELECT id, name, items, updated_at FROM ad_finance_templates WHERE business_id = $1 ORDER BY lower(name)', [businessId]);
  return rows;
}

export async function saveTemplate(pool, { businessId, userId, name, fallbackCurrency }) {
  const clean = String(name ?? '').trim().replace(/\s+/g, ' ');
  if (!clean || clean.length > 60) throw new FinanceError('Give the template a name of up to 60 characters.');
  const accounts = await financeAccounts(pool, businessId, fallbackCurrency);
  const items = accounts.filter((a) => a.allocation_id && a.connection_id).map((a) => ({
    ad_account_id: a.ad_account_id, name: a.verified_name, amount: Number(a.amount_minor), currency: a.currency, period: a.period,
    min: a.min_minor == null ? null : Number(a.min_minor), max: a.max_minor == null ? null : Number(a.max_minor),
  }));
  if (!items.length) throw new FinanceError('Save at least one amount for a connected account first; the template stores the current amounts.');
  const { rows: [t] } = await pool.query(
    `INSERT INTO ad_finance_templates (business_id, name, items, created_by) VALUES ($1, $2, $3, $4)
     ON CONFLICT (business_id, lower(btrim(name))) DO UPDATE SET items = EXCLUDED.items, updated_at = now()
     RETURNING id, name, (xmax <> 0) AS replaced`, [businessId, clean, JSON.stringify(items), userId]);
  return { ...t, items };
}

export async function templateOf(db, businessId, templateId) {
  if (!/^\d{1,18}$/.test(String(templateId))) return null;
  const { rows: [t] } = await db.query('SELECT id, name, items FROM ad_finance_templates WHERE business_id = $1 AND id = $2', [businessId, templateId]);
  return t ?? null;
}

// What applying a template would do, account by account (nothing is saved here).
export function templatePreview(template, accounts) {
  const byId = new Map(accounts.map((a) => [a.ad_account_id, a]));
  return template.items.map((i) => {
    const a = byId.get(i.ad_account_id);
    if (!a?.connection_id) return { ...i, action: 'skip', reason: 'No longer connected to this business.' };
    if (a.meta_currency && a.meta_currency !== i.currency) return { ...i, action: 'skip', reason: `The account's currency is now ${a.meta_currency}; the template has ${i.currency}.` };
    return { ...i, action: 'set', current: a.allocation_id ? Number(a.amount_minor) : null, currentName: a.ad_account_name };
  });
}

// ---------- Who may see and change finance: the business's owner (a member, never a Super Admin visiting), and
// read-only, managers the owner allowed. Staff never.
export async function financeRole(pool, { businessId, userId, role, viaAdmin }) {
  if (viaAdmin) return null;
  if (role === 'owner') return 'owner';
  if (role !== 'manager') return null;
  const { rows: [v] } = await pool.query(
    "SELECT 1 FROM ad_finance_viewers f JOIN business_members m ON m.business_id = f.business_id AND m.user_id = f.user_id AND m.role = 'manager' WHERE f.business_id = $1 AND f.user_id = $2",
    [businessId, userId]);
  return v ? 'viewer' : null;
}

export async function managersOf(db, businessId) {
  const { rows } = await db.query(
    `SELECT u.id, u.name, u.email, (f.user_id IS NOT NULL) AS can_view
       FROM business_members m JOIN users u ON u.id = m.user_id
       LEFT JOIN ad_finance_viewers f ON f.business_id = m.business_id AND f.user_id = m.user_id
      WHERE m.business_id = $1 AND m.role = 'manager' ORDER BY u.name`, [businessId]);
  return rows;
}

// Sets exactly which managers may view; returns { added, removed } user ids. Only managers of THIS business.
export async function setViewers(pool, { businessId, ownerId, userIds }) {
  const managers = await managersOf(pool, businessId);
  const wanted = new Set(userIds.map(String));
  const added = managers.filter((m) => wanted.has(String(m.id)) && !m.can_view).map((m) => m.id);
  const removed = managers.filter((m) => !wanted.has(String(m.id)) && m.can_view).map((m) => m.id);
  const unknown = [...wanted].filter((id) => !managers.some((m) => String(m.id) === id));
  if (unknown.length) throw new FinanceError('Read access can only be given to managers of this business.', 400);
  for (const id of added) await pool.query('INSERT INTO ad_finance_viewers (business_id, user_id, granted_by) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING', [businessId, id, ownerId]);
  if (removed.length) await pool.query('DELETE FROM ad_finance_viewers WHERE business_id = $1 AND user_id = ANY($2::bigint[])', [businessId, removed]);
  return { added, removed };
}

// The finance history of THIS business (from the audit log).
export async function financeHistory(db, businessId, limit = 50) {
  const { rows } = await db.query(
    `SELECT l.id, l.action, l.details, l.created_at, u.name AS user_name
       FROM audit_log l LEFT JOIN users u ON u.id = l.user_id
      WHERE l.business_id = $1 AND l.action LIKE 'ad_finance.%' ORDER BY l.id DESC LIMIT $2`, [businessId, limit]);
  return rows;
}
