// The Meta app credential check (scripts/check-meta-app.mjs) against a local mock of Meta's Graph API:
// a valid App ID + App Secret pair is confirmed with the app's name; a wrong pair is refused; the secret and
// the app token are never printed. No database needed.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { execFile } from 'node:child_process';

const SECRET = 'app-secret-value-123';
const server = createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  res.setHeader('content-type', 'application/json');
  if (u.pathname === '/oauth/access_token') {
    if (u.searchParams.get('client_id') === '1234567890' && u.searchParams.get('client_secret') === SECRET) return res.end(JSON.stringify({ access_token: 'APPTOKEN-xyz', token_type: 'bearer' }));
    res.statusCode = 400; return res.end(JSON.stringify({ error: { message: 'Error validating client secret.', code: 1 } }));
  }
  if (u.pathname === '/1234567890') return res.end(JSON.stringify({ id: '1234567890', name: 'Skyfly' }));
  res.statusCode = 404; res.end('{}');
});
await new Promise((r) => server.listen(0, r));
test.after(() => server.close());
const run = (env) => new Promise((resolve) => execFile('node', ['scripts/check-meta-app.mjs'], { env: { PATH: process.env.PATH, META_CHECK_TEST_GRAPH: `http://127.0.0.1:${server.address().port}`, ...env } }, (err, out) => resolve({ code: err?.code ?? 0, out })));

test('a valid App ID + App Secret is confirmed with the app name; nothing secret is printed', async () => {
  const r = await run({ META_APP_ID: '1234567890', META_APP_SECRET: SECRET });
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /OK {2}Meta accepted the App ID \+ App Secret: app "Skyfly" \(1234567890\)/);
  assert.ok(!r.out.includes(SECRET) && !r.out.includes('APPTOKEN'));
});
test('a wrong secret is refused with Meta\'s reason; missing values are named', async () => {
  const bad = await run({ META_APP_ID: '1234567890', META_APP_SECRET: 'wrong' });
  assert.equal(bad.code, 1); assert.match(bad.out, /REJECTED .*Error validating client secret/);
  const none = await run({ META_APP_ID: '1234567890' });
  assert.equal(none.code, 2); assert.match(none.out, /MISSING {2}META_APP_SECRET/);
  const word = await run({ META_APP_ID: 'my-app', META_APP_SECRET: SECRET });
  assert.equal(word.code, 1); assert.match(word.out, /numeric App ID/);
});
