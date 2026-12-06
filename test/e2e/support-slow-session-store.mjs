// Experiment only: makes the session store's write slow (like a slower database disk), nothing else.
import pg from 'pg';
const orig = pg.Pool.prototype.query;
pg.Pool.prototype.query = function (text, ...rest) {
  const sql = typeof text === 'string' ? text : text?.text;
  if (typeof sql === 'string' && sql.startsWith('INSERT INTO "public"."user_sessions"') || (typeof sql === 'string' && /INSERT INTO .*user_sessions.*ON CONFLICT \(sid\)/.test(sql))) {
    const cb = typeof rest.at(-1) === 'function' ? rest.pop() : null;
    const p = new Promise((r) => setTimeout(r, 400)).then(() => orig.call(this, text, ...rest));
    if (cb) { p.then((r) => cb(null, r), (e) => cb(e)); return undefined; }
    return p;
  }
  return orig.call(this, text, ...rest);
};
