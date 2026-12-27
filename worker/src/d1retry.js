// D1 refuses a query with "D1 DB is overloaded" when the database has taken too much work in a short window
// (a burst of sign-ups, for example). The query did not run, so it is safe to send again. withDbRetry wraps
// env.DB so every first/run/all/raw/batch is retried on that error after a short, growing, random wait
// (about 0.1, 0.3, 0.7, 1.5 and 3 s), then the error is thrown as before. Other errors are never retried.
const OVERLOADED = /overloaded/i;
const WAITS = [100, 300, 700, 1500, 3000];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function retrying(fn, waits = WAITS) {
  for (let i = 0; ; i++) {
    try { return await fn(); } catch (e) {
      if (i >= waits.length || !OVERLOADED.test(String(e && e.message || e))) throw e;
      await sleep(waits[i] * (0.5 + Math.random()));
    }
  }
}

function wrapStmt(s, waits) {
  return {
    __stmt: s,
    bind: (...a) => wrapStmt(s.bind(...a), waits),
    first: (c) => retrying(() => s.first(c), waits),
    run: () => retrying(() => s.run(), waits),
    all: () => retrying(() => s.all(), waits),
    raw: (o) => retrying(() => s.raw(o), waits),
  };
}

const WRAPPED = new WeakMap();
export function withDbRetry(env, waits = WAITS) {
  if (!env || !env.DB || env.DB.__retrying) return env;
  let e = WRAPPED.get(env);
  if (e) return e;
  const db = env.DB;
  const DB = { __retrying: true,
    prepare: (q) => wrapStmt(db.prepare(q), waits),
    batch: (list) => retrying(() => db.batch(list.map((s) => s.__stmt || s)), waits),
    exec: (q) => retrying(() => db.exec(q), waits),
    withSession: db.withSession ? (...a) => db.withSession(...a) : undefined,
    dump: db.dump ? () => db.dump() : undefined };
  e = new Proxy(env, { get: (t, k) => (k === "DB" ? DB : t[k]) });
  WRAPPED.set(env, e);
  return e;
}
