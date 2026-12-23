// Application logs and deployment checks never expose order data. Their output is public: Render's logs
// are read by the deployment check, whose GitHub Actions run logs anyone can open in this repository.
// These tests fail if an order reference, amount, product name or customer detail appears in:
//   1. the start-up and background logs (Google Sheets check, held-order comparison and sheet evidence,
//      copies, tenancy map, test-order summary, notification readiness), with real orders in the database;
//   2. the deployment check (scripts/verify-deploy.mjs) and the sheet report (scripts/sheet-evidence.mjs),
//      run against a stand-in Render API whose logs are full of order data (as older logs were);
//   3. the process-wide redaction filter (src/lib/logSafety.js) that guards every console line.
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { randomBytes, generateKeyPairSync, createVerify } from 'node:crypto';
import { execFile } from 'node:child_process';
import { writeFileSync, mkdtempSync, rmSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import request from 'supertest';
import { setup, resetDatabase, csrfToken, signUp, ORIGIN } from './helpers.js';
import { seedLarose } from '../src/scripts/seed-larose.js';
import { syncDue, compareHeldGoogleConnections } from '../src/services/sheets.js';
import { logTenancyMap } from '../src/services/tenancyReport.js';
import { testOrderSummary } from '../src/services/orders.js';
import { notificationReadiness } from '../src/services/orderNotifications.js';
import { redactSensitive, installLogRedaction, ORDER_REFERENCE } from '../src/lib/logSafety.js';
import { summariseRequests, summariseApp, formatRequests, formatApp, safeLine } from '../scripts/lib/logSummary.mjs';

const run = promisify(execFile);

// Every console line written while fn runs (the lines still reach the terminal).
async function capture(fn) {
  const lines = [];
  const saved = {};
  for (const level of ['log', 'info', 'warn', 'error']) {
    saved[level] = console[level];
    console[level] = (...args) => { lines.push(args.map((a) => (a instanceof Error ? a.stack : typeof a === 'string' ? a : JSON.stringify(a))).join(' ')); };
  }
  try { await fn(); } finally { Object.assign(console, saved); }
  return lines;
}

// Fails naming the kind of value found, never echoing the value's context beyond the line itself.
function assertNoOrderData(lines, sensitive, where) {
  const text = lines.join('\n');
  for (const [kind, values] of Object.entries(sensitive)) {
    for (const v of values) assert.ok(!text.includes(v), `${where}: ${kind} found in the output`);
  }
  assert.doesNotMatch(text, ORDER_REFERENCE, `${where}: something shaped like an order reference`);
  assert.doesNotMatch(text, /₦|\bNGN\s*[\d,]+|[\d,]+\s*NGN\b/, `${where}: an amount`);
}

// ---- stand-in for Google (sign-in and the Sheets API, read and append) ----
const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const EMAIL = 'skyfly-sheets@privacy-test.iam.gserviceaccount.com';
const SHEET_ID = '1PrivacyTestSheet0123456789abcdefghijklmnop';
const google = { tabs: [{ title: 'Laroseorders', values: [['Date', 'Name', 'Phone', 'Package', 'Total', 'source']] }] };
const google$ = createServer((req, res) => {
  let body = '';
  req.on('data', (c) => { body += c; });
  req.on('end', () => {
    const u = new URL(req.url, 'http://x');
    const send = (status, o) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(o)); };
    if (u.pathname === '/token') {
      const [h, p, sig] = new URLSearchParams(body).get('assertion').split('.');
      const ok = createVerify('RSA-SHA256').update(`${h}.${p}`).verify(publicKey, Buffer.from(sig, 'base64url'));
      return ok ? send(200, { access_token: 'privacy-token', expires_in: 3600 }) : send(400, { error: 'invalid_grant' });
    }
    if (req.headers.authorization !== 'Bearer privacy-token') return send(401, { error: { message: 'no token' } });
    const m = u.pathname.match(/^\/v4\/spreadsheets\/([^/:]+)(.*)$/);
    if (!m || m[1] !== SHEET_ID) return send(403, { error: { message: 'The caller does not have permission' } });
    const tab = (range) => google.tabs.find((t) => t.title === decodeURIComponent(range).match(/^'((?:[^']|'')+)'/)[1].replace(/''/g, "'"));
    if (req.method === 'GET' && m[2] === '') return send(200, { properties: { title: 'Privacy test orders' }, sheets: google.tabs.map((t) => ({ properties: { title: t.title } })) });
    if (req.method === 'GET' && m[2] === '/values:batchGet') return send(200, { valueRanges: u.searchParams.getAll('ranges').map((r) => ({ range: r, values: tab(r).values.map((row) => row.map(String)) })) });
    if (req.method === 'POST' && m[2] === ':batchUpdate') { for (const r of JSON.parse(body).requests) google.tabs.push({ title: r.addSheet.properties.title, values: [] }); return send(200, {}); }
    const v = m[2].match(/^\/values\/([^:]+)(:append)?$/);
    if (v && req.method === 'PUT') { const t = tab(v[1]); t.values[0] = JSON.parse(body).values[0]; return send(200, {}); }
    if (v && v[2] && req.method === 'POST') { tab(v[1]).values.push(JSON.parse(body).values[0]); return send(200, { updates: { updatedRows: 1 } }); }
    return send(400, { error: { message: `unexpected ${req.method} ${u.pathname}` } });
  });
});
await new Promise((r) => google$.listen(0, r));
const g0 = `http://127.0.0.1:${google$.address().port}`;
const key = randomBytes(32);
const { pool, app } = setup({ encryptionKey: key, google: { serviceAccount: { client_email: EMAIL, private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }) }, apiBase: g0, tokenUrl: `${g0}/token` } });

// Customers with distinctive names, phones and addresses, so any leak is unambiguous.
const CUSTOMERS = [
  { name: 'Zebedee Quillfeather', phone: '08057654321', address: '17 Marigold Crescent, Lekki' },
  { name: 'Ophelia Brightwater', phone: '08069988776', address: '4 Tamarind Close, Yaba' },
  { name: 'Ignatius Pemberton', phone: '08071122334', address: '9 Baobab Avenue, Ikeja' },
];
let n = 0;
const order = (c, product = 'package-1', quantity = 2) => request(app).post('/api/public/orders').set('Origin', ORIGIN).send({
  landingPage: 'larosenigeria', idempotencyKey: `privacy-key-${String(n += 1).padStart(6, '0')}`,
  customer: { name: c.name, phone: c.phone, address: c.address, state: 'Lagos' }, items: [{ product, quantity }],
}).expect(201);

let owner; let base; let bizId;
before(async () => {
  await resetDatabase(pool);
  owner = await signUp(app, { email: 'owner@larose.test' });
  bizId = await seedLarose(pool, 'owner@larose.test');
  base = `/businesses/${bizId}`;
  await pool.query('UPDATE businesses SET sheet_backup_url = NULL WHERE id = $1', [bizId]);
});
after(async () => { await pool.end(); google$.close(); });

// Everything in the database that must never reach a log line.
async function sensitiveValues() {
  const { rows: orders } = await pool.query('SELECT reference, total_minor, customer_name, phone, address FROM orders');
  const { rows: items } = await pool.query('SELECT DISTINCT product_name FROM order_items');
  const amounts = orders.flatMap((o) => { const v = Number(o.total_minor) / 100; return [v.toLocaleString('en-NG'), `NGN ${v}`, `${v} NGN`]; });
  return {
    'an order reference': orders.map((o) => o.reference),
    'an amount': [...new Set(amounts)].filter((a) => a.includes(',') || a.includes('NGN')),
    'a product name': items.map((i) => i.product_name).concat(items.map((i) => i.product_name.split('–').pop().trim())),
    'a customer name': CUSTOMERS.flatMap((c) => [c.name, c.name.split(' ')[0], c.name.split(' ')[1]]),
    'a phone number': CUSTOMERS.flatMap((c) => [c.phone, c.phone.slice(-7), `…${c.phone.slice(-4)}`]),
    'an address': CUSTOMERS.map((c) => c.address.split(',')[0]),
  };
}

describe('start-up and background logs (application logs)', () => {
  test('Sheets check, held-order comparison, sheet evidence, copies, tenancy map, test-order summary: counts only', async () => {
    // Real orders that waited before the Google connection (held), one of them already in the sheet by phone,
    // plus a sheet row matching no order, and test orders.
    const refs = [];
    for (const c of CUSTOMERS) refs.push((await order(c)).body.reference);
    refs.push((await order(CUSTOMERS[0], 'package-3', 1)).body.reference); // same customer twice
    await pool.query("UPDATE orders SET sheet_sync_status = 'failed', sheet_sync_attempts = 3, sheet_sync_error = $2, created_at = now() - interval '1 day' WHERE reference = ANY($1)",
      [refs, `Google said: row for ${refs[0]} (${CUSTOMERS[0].name}, NGN 53,000) rejected`]);
    google.tabs[0].values.push([new Date(Date.now() - 86400000).toISOString(), CUSTOMERS[1].name, `+234${CUSTOMERS[1].phone.slice(1)}`, 'Package 1 – Starter Glow Soap (1kg Soap)', '53,000', 'Website']);
    google.tabs[0].values.push(['2026-10-01', 'Walk-in Shopper', '08030000001', 'Package 2 – Starter Glow Combo', '36,500', 'Instagram']);
    for (let i = 0; i < 2; i += 1) await order({ name: `TEST ORDER privacy ${i}`, phone: '08000000000', address: '1 Test Road' });

    const lines = await capture(async () => {
      const _csrf = await csrfToken(owner, `${base}/google-sheets`);
      await owner.post(`${base}/google-sheets/connections`).type('form').send({ _csrf, kind: 'google_api', name: 'Privacy sheet', spreadsheet_url: SHEET_ID, make_default: 'on' }).expect(302);
      await pool.query("UPDATE orders SET sheet_sync_next_at = now() WHERE sheet_sync_status IN ('pending', 'failed')");
      await syncDue(pool, { key });
      // The start-up path (src/server.js): comparison of held orders, then the sheet evidence report.
      assert.equal(await compareHeldGoogleConnections(pool, key), 1);
      // Copies: released, then sent (each copy is logged).
      const { rows: [c] } = await pool.query("SELECT id FROM sheet_connections WHERE provider = 'google_api' AND business_id = $1", [bizId]);
      const csrf2 = await csrfToken(owner, `${base}/google-sheets`);
      await owner.post(`${base}/google-sheets/connections/${c.id}/release`).type('form').send({ _csrf: csrf2 }).expect(302);
      await pool.query("UPDATE orders SET sheet_sync_next_at = now() WHERE sheet_sync_status IN ('pending', 'failed')");
      await syncDue(pool, { key });
      // Tenancy map, with Larose labelled as a test business so its real orders are reported as such.
      await pool.query("UPDATE businesses SET name = name || ' (test)' WHERE id = $1", [bizId]);
      try { await logTenancyMap(pool); } finally { await pool.query("UPDATE businesses SET name = regexp_replace(name, ' \\(test\\)$', '') WHERE id = $1", [bizId]); }
      (await testOrderSummary(pool, 8)).forEach((l) => console.log(l));
      (await notificationReadiness(pool, { encryptionKey: key })).forEach((l) => console.log(l));
    });

    // Nothing identifying an order or customer is in the logs, and the reports ran (their counts are there).
    assertNoOrderData(lines, await sensitiveValues(), 'start-up logs');
    const text = lines.join('\n');
    assert.match(text, /Sheet evidence \(read-only\) connection \d+: SUMMARY real waiting 4: /);
    assert.match(text, /customers with more than one waiting order 1 /);
    assert.match(text, /Google Sheets: reconciliation \(read-only\) for connection \d+ — .* 6 waiting \(2 test orders\): 0 already in the spreadsheet, 6 missing/);
    assert.match(text, /Google Sheets: order #\d+ copied/);
    assert.match(text, /Tenancy map \(read-only\): TEST-BUSINESS ORDER not marked test: order id \d+ in business #\d+/);
    assert.match(text, /Orders check \(test orders, read-only\): order #\d+ — business larose-nigeria, 1 item line\(s\)/);
    // Every line that reaches the public deployment check is in a counts-only format.
    const evidence = lines.filter((l) => l.startsWith('Sheet evidence'));
    assert.ok(evidence.length >= 3);
    for (const l of evidence) assert.ok(safeLine('Sheet evidence', l), 'a sheet evidence line is not in a counts-only format');
  });
});

describe('process-wide redaction (second line of defence)', () => {
  test('every console line is redacted; ::add-mask:: commands pass unchanged so secrets stay masked', () => {
    const out = [];
    const fake = { log: (l) => out.push(l), info: (l) => out.push(l), warn: (l) => out.push(l), error: (l) => out.push(l), debug: (l) => out.push(l) };
    installLogRedaction(fake);
    installLogRedaction(fake); // once only
    fake.log('Google Sheets: %s copied for %s', 'LR-7HQ4XKP', 'Zebedee');
    fake.error(new Error('Paystack refused SKY-SUB-12-9f3a2b1c (NGN 199,000) for zeb@example.com, +234 805 765 4321'));
    fake.warn('total ₦58,000 and £75.50 and 116000 NGN');
    fake.log('::add-mask::12345678901234');
    fake.log('connection 12 check ok at 2026-12-14T16:07:45.000Z, commit 615b70b');
    assert.equal(out[0], 'Google Sheets: [reference] copied for Zebedee');
    assert.doesNotMatch(out[1], /LR-|SKY-SUB|199,000|zeb@|765 4321/);
    assert.equal(out[2], 'total [amount] and [amount] and [amount]');
    assert.equal(out[3], '::add-mask::12345678901234');
    assert.equal(out[4], 'connection 12 check ok at 2026-12-14T16:07:45.000Z, commit 615b70b', 'dates, IDs and commits are kept');
    assert.equal(redactSensitive('AB-2345678 / ABCDE-ZZZZ999 / SKY-SUB-4-ab'), '[reference] / [reference] / [reference]');
  });
});

// ---- the deployment check and the sheet report, against a stand-in Render API full of order data ----
const LEAKY = {
  references: ['LR-7HQ4XKP', 'SKY-K2M9PQR', 'SKY-SUB-3-a1b2c3d4'],
  amounts: ['58,000', '₦116,000', '199000'],
  products: ['Power Glow', 'Starter Glow Soap'],
  customers: ['Zebedee', 'Quillfeather', '7654321', '…4321', 'zeb@example.com'],
};
const leakyApp = [
  'Sheet evidence (read-only) connection 3 "Larose orders": LR-7HQ4XKP | 2026-11-02T10:00:00.000Z | NGN 58,000 | Package 3 – Power Glow x1 | website | status new | copy failed | customer Z. …4321 | NOT_FOUND_IN_SHEET',
  'Sheet evidence (read-only) connection 3 "Larose orders": SAME CUSTOMER …4321: LR-7HQ4XKP (2026-11-02T10:00Z, Package 3 – Power Glow x1) / SKY-K2M9PQR',
  'Sheet evidence (read-only) connection 3: SUMMARY real waiting 2: by Skyfly ID 0, likely in sheet (same phone, within 3 h) 1, same phone other time 0, possible (same name and time) 0, not found 1; sheet rows matching no Skyfly order 4; customers with more than one waiting order 1 (0 with the same items)',
  'Google Sheets: LR-7HQ4XKP copied (connection 3, tab "Skyfly Orders")',
  'Google Sheets: connection 3 check — ok: Tabs: Laroseorders (40 rows below row 1, not changed)',
  'Orders check (test orders, read-only): SKY-K2M9PQR — business larose-nigeria, page larosenigeria, Package 1 – Starter Glow Soap (1kg Soap) x2, total 116,000 NGN',
  'Tenancy map (read-only): TEST-BUSINESS ORDER not marked test: order id 9 LR-7HQ4XKP in business #2 "Larose" | NGN 58000 | customer first word "Zebedee"',
  'Payment check failed: Paystack SKY-SUB-3-a1b2c3d4 amount 199000 for zeb@example.com',
  'Error: order LR-7HQ4XKP failed for Zebedee Quillfeather 08057654321',
  'Packaged page: larose-uk installed in business #2',
];
const leakyRequests = [
  { message: 'GET /o/LR-7HQ4XKP?t=secret-token 200', labels: [{ name: 'statusCode', value: '200' }, { name: 'path', value: '/o/LR-7HQ4XKP' }] },
  { message: 'POST /setup/larose 500', labels: [{ name: 'statusCode', value: '500' }, { name: 'path', value: '/setup/larose' }] },
  { message: 'POST /api/public/orders {"customer":"Zebedee Quillfeather","total":58000} 201', labels: [{ name: 'statusCode', value: '201' }] },
];
const stamp = (m, i) => ({ timestamp: new Date(Date.UTC(2026, 11, 14, 9, i)).toISOString(), ...(typeof m === 'string' ? { message: m } : m) });

const STUB = `
const app = ${JSON.stringify(leakyApp.map(stamp))};
const reqs = ${JSON.stringify(leakyRequests.map(stamp))};
const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'Content-Type': 'application/json' } });
globalThis.fetch = async (input) => {
  const u = new URL(String(input));
  if (u.hostname === 'api.render.com') {
    const p = u.pathname.replace('/v1', '');
    if (p === '/owners') return json([{ owner: { id: 'own-1', name: 'Skyfly workspace' } }]);
    if (p === '/services') return json([{ service: { id: 'srv-1', name: 'skyfly', type: 'web_service', ownerId: 'own-1', repo: 'x/skyfly', serviceDetails: { url: 'https://skyfly.example.test' } } }]);
    if (p === '/postgres') return json([{ postgres: { id: 'db-1', name: 'skyfly-db', status: 'available', plan: 'free', region: 'frankfurt' } }]);
    if (p === '/services/srv-1/deploys') return json([{ deploy: { status: 'live', commit: { id: '615b70b0000' }, createdAt: '2026-12-14T09:00:00Z', finishedAt: '2026-12-14T09:05:00Z' } }]);
    if (p === '/logs') {
      const type = u.searchParams.get('type');
      const text = u.searchParams.get('text');
      let logs = type === 'request' ? reqs : app;
      if (text) logs = logs.filter((l) => l.message.includes(text));
      return json({ logs, hasMore: false });
    }
    return json([]);
  }
  if (u.pathname === '/healthz') return json({ status: 'ok', migrations: { applied: 91, latest: '093_credential_binding.sql', pending: 0 },
    workers: { sheets: { lastRunAt: '2026-12-14T09:00:00Z', lastOkAt: null, lastError: 'Google refused LR-7HQ4XKP for Zebedee (NGN 58,000)' } } });
  return new Response('not found', { status: 404 });
};
`;

describe('deployment checks (public GitHub Actions output)', () => {
  let dir;
  before(() => { dir = mkdtempSync(join(tmpdir(), 'skyfly-log-privacy-')); writeFileSync(join(dir, 'render-stub.mjs'), STUB); });
  after(() => rmSync(dir, { recursive: true, force: true }));
  const runScript = async (script, env = {}) => {
    const { stdout, stderr } = await run(process.execPath, ['--import', join(dir, 'render-stub.mjs'), script], {
      env: { PATH: process.env.PATH, RENDER_API_KEY: 'stub-key-not-real', ...env }, maxBuffer: 1 << 22,
    }).catch((err) => err); // a FAIL check exits 1; the output is what is tested
    return `${stdout}\n${stderr}`;
  };
  const noLeaks = (out, where) => {
    for (const [kind, values] of Object.entries(LEAKY)) for (const v of values) assert.ok(!out.includes(v), `${where}: ${kind} found in the output`);
    assert.doesNotMatch(out, ORDER_REFERENCE, `${where}: something shaped like an order reference`);
  };

  test('verify-deploy prints health, counts, status codes and timestamps, never a log line', async () => {
    const out = await runScript('scripts/verify-deploy.mjs');
    noLeaks(out, 'verify-deploy');
    assert.match(out, /GET \/healthz \(app up, database connected\) — HTTP 200 status ok/);
    assert.match(out, /Render logs: requests \(latest 100, counts only\) — 3 requests read; status 2xx: 2, 5xx: 1; server errors \(5xx\) 1 \(latest 2026-12-14T09:01:00\.000Z\); "Set up Larose" requests 1 \(status 500: 1\)/);
    assert.match(out, /Render logs: application \(latest 100 lines, counts only\) — 10 app lines read, latest 2026-12-14T09:09:00\.000Z; error lines \(outside start-up reports\) 2 /);
    assert.match(out, /Google Sheets copies 1 /);
    assert.match(out, /packaged owner pages \(start-up, last 24 h, count only\) — 1/);
  });

  test('sheet-evidence prints only counts-only lines; older lines with order details are withheld', async () => {
    const out = await runScript('scripts/sheet-evidence.mjs', { MATCH: 'Sheet evidence', HOURS: '87600' });
    noLeaks(out, 'sheet-evidence');
    assert.match(out, /SUMMARY real waiting 2: /);
    assert.match(out, /\d+ withheld \(not in a counts-only format\)/);
    const tenancy = await runScript('scripts/sheet-evidence.mjs', { MATCH: 'Tenancy map', HOURS: '87600' });
    noLeaks(tenancy, 'sheet-evidence (tenancy map)');
  });

  test('the log summaries are built from counts and parsed timestamps only', () => {
    const app = leakyApp.map(stamp);
    const out = `${formatRequests(summariseRequests(leakyRequests.map(stamp)))}\n${formatApp(summariseApp(app))}`;
    noLeaks(out, 'log summary');
    assert.equal(summariseApp([{ timestamp: 'LR-7HQ4XKP', message: 'x' }]).latest, null, 'a timestamp that does not parse is dropped, not printed');
  });
});

// Workflows whose run logs are public: every Node command loads the redaction filter itself. GitHub refuses
// NODE_OPTIONS set through $GITHUB_ENV ("Can't store NODE_OPTIONS"), so that route must never be relied on.
describe('public workflow runs load the redaction filter', () => {
  const DIR = '.github/workflows';
  const LOCAL_ONLY = new Set(['test.yml', 'e2e-local.yml', 'mobile-ci.yml']); // no production data
  const files = readdirSync(DIR).filter((f) => f.endsWith('.yml') && !LOCAL_ONLY.has(f));

  test('every node command in a workflow that checks out the code uses --import ./scripts/lib/redact-output.mjs', () => {
    let checked = 0;
    for (const f of files) {
      const text = readFileSync(join(DIR, f), 'utf8');
      assert.ok(!/NODE_OPTIONS=.*GITHUB_ENV/.test(text), `${f}: NODE_OPTIONS through $GITHUB_ENV is refused by GitHub`);
      if (!text.includes('actions/checkout')) continue;
      for (const [i, line] of text.split('\n').entries()) {
        if (/node-version|^\s*#/.test(line)) continue;
        for (const m of line.matchAll(/(?<![\w-])node (\S+)/g)) {
          checked += 1;
          assert.equal(m[1], '--import', `${f}:${i + 1}: node runs without the redaction filter`);
          assert.ok(line.slice(m.index).startsWith('node --import ./scripts/lib/redact-output.mjs '), `${f}:${i + 1}: wrong filter`);
        }
      }
    }
    assert.ok(checked >= 90, `only ${checked} node commands found`);
  });

  test('the filter loaded that way redacts output and leaves ::add-mask:: alone', async () => {
    const { stdout } = await run(process.execPath, ['--import', './scripts/lib/redact-output.mjs', '-e',
      "console.log('PASS order LR-7HQ4XKP ₦48,500 for zeb@example.com'); console.log('::add-mask::12345678901')"]);
    assert.equal(stdout, 'PASS order [reference] [amount] for [email]\n::add-mask::12345678901\n');
  });
});
