// Sign-in must survive a browser that follows the redirect the moment its headers arrive, even when the
// session store is slow. Regression test for the intermittent CI browser failures of 5–6 Dec 2026: the
// redirect (with the new session cookie) reached the browser before the session row was written, so the
// next request found no session and the person was signed out again.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { setup, resetDatabase, signUp } from './helpers.js';
import { saveSessionBeforeRedirect } from '../src/lib/sessionRedirect.js';

const { pool, app } = setup();
let server; let port;
before(async () => {
  await resetDatabase(pool);
  await signUp(app, { email: 'race@example.com', password: 'correct-horse-battery' });
  server = app.listen(0); port = server.address().port;
});
after(async () => { server.close(); await pool.end(); });

// Every session write waits 400 ms (a slow database disk), nothing else changes.
function slowSessionWrites() {
  const orig = pool.query;
  pool.query = function slowed(text, ...rest) {
    const sql = typeof text === 'string' ? text : text?.text;
    if (!/user_sessions.*ON CONFLICT \(sid\)/s.test(String(sql))) return orig.call(this, text, ...rest);
    const cb = typeof rest.at(-1) === 'function' ? rest.pop() : null;
    const p = new Promise((r) => setTimeout(r, 400)).then(() => orig.call(this, text, ...rest));
    if (!cb) return p;
    p.then((r) => cb(null, r), (e) => cb(e));
    return undefined;
  };
  return () => { pool.query = orig; };
}
const cookieOf = (res) => (res.headers['set-cookie'] ?? []).map((c) => c.split(';')[0]).find((c) => c.startsWith('skyfly.sid=')) ?? null;
const get = (path, cookie) => new Promise((resolve, reject) => {
  http.get({ port, path, headers: cookie ? { cookie } : {} }, (res) => {
    let body = ''; res.on('data', (d) => { body += d; }); res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
  }).on('error', reject);
});

test('a browser that follows the sign-in redirect immediately is signed in, even with a slow session store', async () => {
  const page = await get('/login');
  const cookie1 = cookieOf(page);
  const csrf = page.body.match(/name="_csrf" value="([^"]+)"/)[1];
  const restore = slowSessionWrites();
  try {
    const form = new URLSearchParams({ _csrf: csrf, email: 'race@example.com', password: 'correct-horse-battery' }).toString();
    const followUp = await new Promise((resolve, reject) => {
      const req = http.request({ port, path: '/login', method: 'POST', headers: { cookie: cookie1, 'content-type': 'application/x-www-form-urlencoded', 'content-length': Buffer.byteLength(form) } }, (res) => {
        // Like Chromium: follow as soon as the status line and headers arrive, without waiting for the body.
        assert.equal(res.statusCode, 302);
        assert.equal(res.headers.location, '/');
        const cookie2 = cookieOf(res) ?? cookie1;
        // The next page needs the signed-in session (signed out, /account redirects to /login).
        get('/account', cookie2).then(resolve, reject);
        res.resume();
      });
      req.on('error', reject);
      req.end(form);
    });
    assert.equal(followUp.status, 200, `the follow-up request was signed out (HTTP ${followUp.status} → ${followUp.headers.location})`);
    assert.match(followUp.body, /race@example\.com/, "the account page shows the signed-in person's address");
  } finally {
    restore();
  }
});

test('the middleware saves only changed or replaced sessions before redirecting', async () => {
  const fakeSession = (data) => { const s = { ...data, saves: 0 }; Object.defineProperty(s, 'save', { value(cb) { s.saves += 1; setImmediate(cb); } }); return s; };
  const run = (mutate) => new Promise((resolve) => {
    const req = { sessionID: 'a', session: fakeSession({ userId: 1 }) };
    const res = { redirect: (to) => resolve({ to, saves: req.session.saves }) };
    saveSessionBeforeRedirect(req, res, () => {});
    mutate(req);
    res.redirect('/next');
  });
  assert.deepEqual(await run(() => {}), { to: '/next', saves: 0 }, 'unchanged: no extra write');
  assert.deepEqual(await run((req) => { req.session.userId = 2; }), { to: '/next', saves: 1 }, 'changed: saved first');
  assert.deepEqual(await run((req) => { req.sessionID = 'b'; }), { to: '/next', saves: 1 }, 'replaced (regenerate): saved first');
  // A failed save is an error, never a redirect without the session.
  const err = await new Promise((resolve) => {
    const s = { userId: 1 }; Object.defineProperty(s, 'save', { value(cb) { cb(new Error('store down')); } });
    const req = { sessionID: 'a', session: s };
    const res = { redirect: () => resolve('redirected') };
    saveSessionBeforeRedirect(req, res, (e) => { if (e) resolve(e.message); });
    req.session.userId = 2;
    res.redirect('/next');
  });
  assert.equal(err, 'store down');
});
