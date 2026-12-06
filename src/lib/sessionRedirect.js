// A redirect must never reach the browser before the session it depends on is stored.
//
// express-session saves a changed session when the response ends, but it sends the response headers first
// (status, Location, Set-Cookie) and only then writes to the store. Browsers follow a redirect as soon as the
// headers arrive, so the next request can reach Skyfly before the session row exists: Skyfly then finds no
// session, starts a fresh signed-out one and replaces the cookie. On a slower database this signed people out
// right after signing up or signing in (seen in CI; reproduced by delaying the session store write).
//
// This wraps res.redirect: when the session changed or was replaced during this request, it is saved first,
// then the redirect is sent. Unchanged sessions redirect as before (no extra database write).
export function saveSessionBeforeRedirect(req, res, next) {
  const startId = req.sessionID;
  const startState = req.session ? JSON.stringify(req.session) : null;
  const redirect = res.redirect.bind(res);
  res.redirect = (...args) => {
    const s = req.session;
    if (!s || (req.sessionID === startId && JSON.stringify(s) === startState)) return redirect(...args);
    return s.save((err) => (err ? next(err) : redirect(...args)));
  };
  next();
}
