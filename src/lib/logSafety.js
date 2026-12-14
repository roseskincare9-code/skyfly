import { format } from 'node:util';
// What may be written to application logs (and printed by deployment checks, whose output is public
// in GitHub Actions): health, counts, IDs of Skyfly's own records, statuses, timestamps and HTTP codes.
// Never: order references, amounts, product names, customer names, phone numbers, emails or addresses.
//
// Log lines are built from counts in the first place; redactSensitive() is the second line of defence
// for text that comes from elsewhere (error messages from Google, stored error text, Render log lines).

// Order references: `${prefix}-${7 chars}` (src/lib/reference.js; prefix 2–5 letters A–Z) and
// subscription payments `SKY-SUB-<id>-<hex>`.
export const ORDER_REFERENCE = /\b[A-Z]{2,5}-[2-9A-HJKMNP-TV-Z]{7}\b/g;
const SUBSCRIPTION_REFERENCE = /\bSKY-SUB-\d+-[0-9a-f]+\b/gi;
// Money: a currency code or symbol next to a number, either way round.
const MONEY = /(?:\b(?:NGN|GBP|USD|EUR|GHS|KES|ZAR)\b|[₦£$€])\s*-?\d[\d,]*(?:\.\d+)?|\b\d[\d,]*(?:\.\d+)?\s*(?:NGN|GBP|USD|EUR|GHS|KES|ZAR)\b/g;
const EMAIL = /[^\s"'<>()@,;:]+@[^\s"'<>()@,;:]+\.[a-z]{2,}/gi;
// Phone-like: 7 or more digits, allowing single spaces and a leading + (dates such as 2026-12-14 are kept).
const PHONE = /\+?\d(?: ?\d){6,}/g;

export function redactSensitive(text) {
  return String(text ?? '')
    .replace(SUBSCRIPTION_REFERENCE, '[reference]')
    .replace(ORDER_REFERENCE, '[reference]')
    .replace(MONEY, '[amount]')
    .replace(EMAIL, '[email]')
    .replace(PHONE, '[number]');
}

// An error as a fixed category, never its text: stored errors and Google's messages can quote spreadsheet
// content or customer names, which no pattern can recognise.
export function errorCategory(text) {
  const t = String(text ?? '').toLowerCase();
  if (!t) return 'none';
  if (/held|waiting/.test(t)) return 'held for comparison';
  if (/quota|rate ?limit|429/.test(t)) return 'quota';
  if (/permission|not shared|forbidden|403|caller does not have/.test(t)) return 'no access';
  if (/not found|404|does not exist/.test(t)) return 'not found';
  if (/empty|no column|columns/.test(t)) return 'columns';
  if (/disabled|has not been used/.test(t)) return 'api disabled';
  if (/timeout|timed out|econn|enotfound|network|fetch failed|socket/.test(t)) return 'network';
  if (/no sheet|not set|no default/.test(t)) return 'no sheet set';
  return 'other';
}

// A short, safe form of an error for the logs: redacted and capped.
export const safeError = (err, max = 200) => redactSensitive(err?.message ?? err).slice(0, max);

// Second line of defence for the server and worker processes: every console line is redacted before
// it is written, so a line someone adds later cannot leak an order reference, amount, email or phone
// number into the logs. Installed once, from the entry points (src/server.js, src/worker.js).
export function installLogRedaction(target = console) {
  if (target.__skyflyRedaction) return;
  for (const level of ['log', 'info', 'warn', 'error', 'debug']) {
    const original = target[level].bind(target);
    target[level] = (...args) => {
      const line = format(...args);
      // GitHub Actions masking commands must reach the runner unchanged, or the secret would not be masked.
      original(line.startsWith('::add-mask::') ? line : redactSensitive(line));
    };
  }
  Object.defineProperty(target, '__skyflyRedaction', { value: true });
}
