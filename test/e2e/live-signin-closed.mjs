// After a live check: proves the restricted live-test sign-in no longer works on the deployed Skyfly. Waits until the
// server's own sign-in window (E2E_WINDOW_MS after the sign-in was enabled) has ended, then tries this run's password
// on every live-test account; each attempt must be refused (HTTP 401, still on the sign-in page).
//   SKYFLY_URL=https://getskyfly.com SKYFLY_OWNER_PASSWORD=… SIGNIN_ENABLED_AT=<unix seconds> node test/e2e/live-signin-closed.mjs
import { request } from 'playwright-core';
import { E2E_WINDOW_MS } from '../../src/services/setup.js';

const SKYFLY = (process.env.SKYFLY_URL || '').replace(/\/+$/, '');
if (!/^https:\/\/[a-z0-9-]+\.onrender\.com$|^https:\/\/getskyfly\.com$|^http:\/\/localhost:\d+$/.test(SKYFLY)) throw new Error('Set SKYFLY_URL');
const PASSWORD = process.env.SKYFLY_OWNER_PASSWORD;
const enabledAt = Number(process.env.SIGNIN_ENABLED_AT) * 1000;
if (!PASSWORD || !enabledAt) throw new Error('Run this as the last step of a live-check workflow');
const ACCOUNTS = ['e2e-tests', 'e2e-owner-a', 'e2e-owner-b', 'e2e-iso-larose', 'e2e-iso-3in1', 'e2e-iso-new', 'e2e-video-owner'].map((n) => `${n}@skyfly.invalid`);

// The window starts when the redeployed server first sees the sign-in, which is before the "enable" step ends.
const wait = enabledAt + E2E_WINDOW_MS + 60000 - Date.now();
if (wait > 0) { console.log(`Waiting ${Math.ceil(wait / 60000)} min for the server's sign-in window to end…`); await new Promise((r) => setTimeout(r, wait)); }

// With the sign-in bot check on (Turnstile), Skyfly asks for it after 5 wrong passwords from one network in 15 minutes,
// before looking at the password. Such an answer proves nothing about the account, so it is never counted as
// refused: the attempt is repeated once the network's 15-minute window has passed.
const CHALLENGE = /complete the security check/;
async function attempt(email) {
  const ctx = await request.newContext({ baseURL: SKYFLY, maxRedirects: 0 });
  try {
    const page = await (await ctx.get('/login')).text();
    const csrf = /name="_csrf" value="([^"]+)"/.exec(page)?.[1] ?? '';
    const r = await ctx.post('/login', { form: { _csrf: csrf, email, password: PASSWORD } });
    return { status: r.status(), text: await r.text() };
  } finally { await ctx.dispose(); }
}
let failed = 0;
for (const email of ACCOUNTS) {
  let r = await attempt(email);
  for (let waited = 0; r.status === 400 && CHALLENGE.test(r.text) && waited < 17; waited += 1) {
    if (!waited) console.log(`      ${email}: the sign-in bot check is asked for this network; waiting for its 15-minute window…`);
    await new Promise((res) => setTimeout(res, 60000));
    r = await attempt(email);
  }
  const refused = r.status === 401 && /Invalid email or password/.test(r.text);
  console.log(`${refused ? 'PASS' : 'FAIL'}  ${email}: sign-in with this run's password → HTTP ${r.status}${refused ? ' (refused)' : CHALLENGE.test(r.text) ? ' (bot check still asked: not proven)' : ''}`);
  if (!refused) failed += 1;
}
console.log(failed ? `${failed} live-test account(s) can still sign in` : 'The live-test sign-in is closed: every account refused');
process.exit(failed ? 1 : 0);
