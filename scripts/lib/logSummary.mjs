// Summaries of Render log entries for the deployment check. The check's output is public (GitHub
// Actions run logs of a public repository), so it NEVER prints a log line, not even masked: only
// counts, HTTP status codes and timestamps. Every value below is a number, a fixed label or a
// timestamp re-formatted from a parsed date, so no text from a log line can reach the output.

import { redactSensitive } from '../../src/lib/logSafety.js';

const iso = (t) => { const ms = Date.parse(t ?? ''); return Number.isNaN(ms) ? null : new Date(ms).toISOString(); };
const label = (l, n) => (l?.labels || []).find((x) => x.name === n)?.value;
const latest = (entries) => entries.map((l) => iso(l.timestamp)).filter(Boolean).sort().pop() ?? null;

// HTTP status of a request log entry: from Render's label, else from the line itself.
export function statusOf(l) {
  const fromLabel = Number(label(l, 'statusCode'));
  if (fromLabel >= 100 && fromLabel <= 599) return fromLabel;
  const m = String(l?.message ?? '').match(/"statusCode":\s*(\d{3})\b|status[=:]\s*(\d{3})\b|\s([1-5]\d\d)\s/);
  const n = m ? Number(m[1] || m[2] || m[3]) : NaN;
  return n >= 100 && n <= 599 ? n : null;
}
const pathOf = (l) => String(label(l, 'path') ?? l?.message ?? '');

// Request logs: totals by status class, 5xx count and time, and requests to "Set up Larose".
export function summariseRequests(logs) {
  const classes = {};
  for (const l of logs) { const s = statusOf(l); const k = s ? `${String(s)[0]}xx` : 'unknown'; classes[k] = (classes[k] ?? 0) + 1; }
  const errors = logs.filter((l) => statusOf(l) >= 500);
  const setup = logs.filter((l) => pathOf(l).includes('/setup/larose'));
  const setupCodes = {};
  for (const l of setup) { const s = statusOf(l) ?? 'unknown'; setupCodes[s] = (setupCodes[s] ?? 0) + 1; }
  return { total: logs.length, classes, serverErrors: errors.length, latestServerError: latest(errors), setupLarose: setup.length, setupCodes };
}

// Application logs: counts of the start-up and job reports by kind, and error lines (count and time).
const KINDS = [
  // Errors outside the start-up reports (whose lines can say "copy failed" about an order's sheet copy).
  ['errors', (m) => /error|failed|exception|unhandled|crash/i.test(m) && !/^(Sheet evidence|Tenancy map|Account health|Access trace|Orders check|Order notifications:)/.test(m)],
  ['crashes', (m) => /uncaught|unhandled (promise )?rejection|fatal|out of memory|ELIFECYCLE|exited with/i.test(m)],
  ['startups', (m) => /^Skyfly listening on port/.test(m)],
  ['googleSheetsChecks', (m) => /^Google Sheets: connection \d+ check/.test(m)],
  ['googleSheetsCopies', (m) => /^Google Sheets: order #\d+ /.test(m) || /^Google Sheets: \S+ (copied|already present)/.test(m)],
  ['googleSheetsReconciliations', (m) => /^Google Sheets: reconciliation/.test(m)],
  ['sheetEvidence', (m) => m.startsWith('Sheet evidence')],
  ['importTestSite', (m) => m.startsWith('Import test site')],
  ['packagedPages', (m) => m.startsWith('Packaged page:')],
  ['orderNotifications', (m) => m.startsWith('Order notifications:')],
  ['testOrderChecks', (m) => m.startsWith('Orders check')],
  ['tenancyMap', (m) => m.startsWith('Tenancy map')],
];
export function summariseApp(logs) {
  const out = { total: logs.length, latest: latest(logs) };
  for (const [k, match] of KINDS) {
    const hits = logs.filter((l) => match(String(l?.message ?? '')));
    out[k] = { n: hits.length, latest: latest(hits) };
  }
  return out;
}

const join = (o) => Object.entries(o).sort().map(([k, v]) => `${k}: ${v}`).join(', ') || 'none';
const at = (n, t) => `${n}${n && t ? ` (latest ${t})` : ''}`;

export function formatRequests(s) {
  return `${s.total} requests read; status ${join(s.classes)}; server errors (5xx) ${at(s.serverErrors, s.latestServerError)}; "Set up Larose" requests ${s.setupLarose}${s.setupLarose ? ` (status ${join(s.setupCodes)})` : ''}`;
}
export function formatApp(s) {
  const k = (name, key) => `${name} ${at(s[key].n, s[key].latest)}`;
  return [`${s.total} app lines read${s.latest ? `, latest ${s.latest}` : ''}`, k('error lines (outside start-up reports)', 'errors'), k('crash lines', 'crashes'), k('start-ups', 'startups'),
    k('Google Sheets checks', 'googleSheetsChecks'), k('Google Sheets copies', 'googleSheetsCopies'), k('Google Sheets reconciliations', 'googleSheetsReconciliations'),
    k('sheet evidence lines', 'sheetEvidence'), k('import test site lines', 'importTestSite'), k('packaged page lines', 'packagedPages'),
    k('order notification lines', 'orderNotifications'), k('test order check lines', 'testOrderChecks'), k('tenancy map lines', 'tenancyMap')].join('; ');
}

// The counts-only formats a public run may print (numbers, fixed words, dates). Anything else is withheld.
export function safeLine(match, message) {
  const m = String(message).replace(/^.*?(Sheet evidence \(read-only\) |Tenancy map \(read-only\): )/, '');
  const D = '\\d{4}-\\d\\d-\\d\\d(?:T[\\d:.]+Z)?';
  const formats = {
    'Sheet evidence': [
      /^connection \d+: \d+ tabs, \d+ data rows; \d+ waiting orders = \d+ real \+ \d+ test \(test orders are never copied\)$/,
      new RegExp(`^connection \\d+: COPY REASON (pending|failed) (none|held for comparison|quota|no access|not found|columns|api disabled|network|no sheet set|other) x\\d+ \\(${D} → ${D}\\)$`),
      new RegExp(`^connection \\d+: DEFAULT SHEET for this business: (none set|connection \\d+ \\([a-z_]+\\), check [a-z_]+; last success (never|${D})(; last error: [a-z ]+)?)$`),
      /^connection \d+: SUMMARY real waiting \d+: by Skyfly ID \d+, likely in sheet \(same phone, within 3 h\) \d+, same phone other time \d+, possible \(same name and time\) \d+, not found \d+; sheet rows matching no Skyfly order \d+; customers with more than one waiting order \d+ \(\d+ with the same items\)$/,
    ],
    'Tenancy map': [/^DATABASE size \d+ [kMGT]?B$/, /^BEGIN \d+ businesses, \d+ accounts \(\d+ Super Admin, \d+ automated test account\)$/, /^END accounts with no workspace: \d+$/],
  };
  const list = formats[match];
  if (!list) return null; // other reports: counted only
  return list.some((re) => re.test(m)) ? redactSensitive(m) : null;
}
