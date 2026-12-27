// Offline checks of two guards on the drive path:
// - a drive's Durable Object creates its tables only on a call from the service itself (sign-in) or the dev
//   key: a request with a well-formed key for a drive that doesn't exist is refused and stores nothing;
// - wrong-key refusals are counted per network and drive (AUTH_RL), so a stale key blocks only its own drive
//   from that network, and per network over different drives; in each isolate, and with AUTH_RL and AUTH_IP_RL
//   across the location.
// Usage: node worker/test/test-drive-guard.mjs   (Node 22.13+ for node:sqlite)
import { register } from "node:module";

register("data:text/javascript," + encodeURIComponent(`
export async function resolve(s, c, next) {
  if (s === "cloudflare:workers") return { url: "data:text/javascript,export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } } export class WorkerEntrypoint { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }", shortCircuit: true };
  return next(s, c);
}
export async function load(url, c, next) {
  if (url.endsWith(".txt")) return { format: "module", source: "export default ''", shortCircuit: true };
  return next(url, c);
}`));
process.removeAllListeners("warning"); // node:sqlite's experimental warning
const { DatabaseSync } = await import("node:sqlite");
const { RemotessdDrive, default: worker } = await import("../src/ops.js");
const { sha } = await import("../src/account-drive.js");

const print = console.log;
console.log = console.warn = console.error = () => {}; // the Worker's structured logs
let fails = 0;
const ok = (c, m) => { print(`${c ? "PASS" : "FAIL"} ${m}`); if (!c) fails++; };

// A Durable Object's storage over an in-memory SQLite database, with what the drive uses of the API.
function storage(db) {
  const exec = (q, ...b) => {
    let rows = [];
    if (!b.length && /;\s*\S/.test(q.trim().replace(/;\s*$/, ""))) db.exec(q);
    else { const st = db.prepare(q); rows = st.columns().length ? st.all(...b) : (st.run(...b), []); }
    return { toArray: () => rows, rowsRead: rows.length, rowsWritten: 0, [Symbol.iterator]: () => rows[Symbol.iterator]() };
  };
  return {
    sql: { exec, get databaseSize() { return 0; } },
    transactionSync: (f) => f(),
    getAlarm: async () => null, setAlarm: async () => {}, deleteAlarm: async () => {},
  };
}
const tables = (db) => db.prepare("SELECT COUNT(*) AS n FROM sqlite_master").get().n;
const ctxFor = (db) => ({ storage: storage(db), getWebSockets: () => [], waitUntil() {}, acceptWebSocket() {} });
const env = { DRIVES: "" };
globalThis.fetch = async () => new Response("colo=TST\n"); // the drive's colo lookup on its first sign-in

// ---------- lazy tables ----------
{
  const db = new DatabaseSync(":memory:");
  let d = new RemotessdDrive(ctxFor(db), env);
  ok(tables(db) === 0, "a new object creates no tables when it starts");
  const r = await d.op("list", { path: "/" }, { h: await sha("rssd_" + "0".repeat(20) + "_" + "A".repeat(43)), op: "list", method: "GET" });
  ok(r.status === 401 && r.errno === "EAUTH", `a key for a drive that doesn't exist gets 401 EAUTH (${r.status} ${r.errno})`);
  const w = await d.op("whoami", {}, { h: "x" });
  ok(w.status === 401, "an account call with such a key gets 401 too");
  const f = await d.fetch(new Request("https://x/d/-/watch", { headers: { "x-rssd-auth": JSON.stringify({ h: "x" }) } }));
  ok(f.status === 401, "and so does the change feed");
  const a = await d.op("admin_info", {}, { h: "x" });
  ok(a.status === 401, "an admin op without the internal flag is refused before anything is created");
  await d.alarm();
  ok(tables(db) === 0, "none of those stored anything (0 tables)");

  const session = "rssd_" + "1".repeat(20) + "_" + "B".repeat(43);
  const s = await d.op("signin", { drive: "1".repeat(20), account: "acc", plan: "free", seats: 1, h: await sha(session) }, { internal: true });
  ok(s.status === 200 && s.fresh === true, "the first sign-in creates the drive");
  ok(tables(db) > 10, `and its tables (${tables(db)})`);
  const l = await d.op("list", { path: "/" }, { h: await sha(session), op: "list", method: "GET" });
  ok(l.status === 200, `the session key works at once (${l.status})`);
  const c = await d.op("commit", { path: "/a.txt", f: { size: 2, data: new Uint8Array([104, 105]) } }, { h: await sha(session), op: "write", method: "PUT" });
  ok(c.status === 200, `a write works (${c.status} ${c.errno || ""})`);

  d = new RemotessdDrive(ctxFor(db), env); // the object starts again: an existing drive opens its tables as before
  ok(!d.empty, "an existing drive opens its tables when it starts");
  const l2 = await d.op("stat", { path: "/a.txt" }, { h: await sha(session), op: "stat", method: "GET" });
  ok(l2.status === 200 && l2.size === 2, `its keys and files are there after a restart (${l2.status})`);
  const bad = await d.op("stat", { path: "/a.txt" }, { h: "nope", op: "stat", method: "GET" });
  ok(bad.status === 401 && bad.error === "unknown key", "a wrong key for an existing drive gets the same answer as a made-up drive");

  const sessionAuth = { h: await sha(session) };
  const key = await d.op("keys_create", { folder: "/allowed", readOnly: true }, sessionAuth);
  const scoped = { h: await sha(key.key), op: "search", method: "GET" };
  const save = (path, str) => {
    const data = new TextEncoder().encode(str);
    return d.op("commit", { path, f: { size: data.length, data } }, { ...sessionAuth, op: "write", method: "PUT" });
  };
  await save("/allowed/a", "invoice_42");
  await save("/allowed/b", "invoice_74");
  await save("/private/file", "invoice_12");
  const search = (params = {}) => d.op("search", { path: "/", q: "invoice_[0-9]+", mode: "content", regex: true, limit: 1, ...params }, scoped);
  const first = await search();
  ok(first.results.length === 1 && first.results[0].path === "/allowed/a" && first.cursor, "regex page honors the key's folder and returns a cursor");
  const second = await search({ cursor: first.cursor });
  ok(second.results.length === 1 && second.results[0].path === "/allowed/b" && !second.cursor, "continuing a scoped page cannot return a sibling folder");
  ok((await search({ path: "/private" })).status === 403 && (await search({ cursor: '["content","/private/file"]' })).status === 400, "search scope also constrains supplied paths and cursors");
  await d.alarm();
  const indexed = await search({ q: "invoice_42", regex: false });
  ok(!indexed.indexing && indexed.results[0].lines[0].line === 1, "the alarm indexes current files and preserves line numbers");
  await save("/allowed/a", "changed");
  ok(!(await search({ q: "invoice_42", regex: false })).results.length && (await search({ q: "changed", regex: false })).results.length === 1, "an edit immediately replaces old search results");
  ok((await search({ q: "[" })).status === 400, "invalid regex is refused");

  // The drive's own count of wrong keys per network, which sees every request whatever isolate sent it.
  const st = [];
  for (let i = 0; i < 22; i++) st.push((await d.op("stat", { path: "/a.txt" }, { h: "nope" + i, ip: "198.51.100.1" })).status);
  ok(st.indexOf(429) === 20 && st.slice(0, 20).every((x) => x === 401), `the drive answers 429 after 20 wrong keys a minute from one network (${st.indexOf(429) + 1})`);
  const e = await d.op("stat", { path: "/a.txt" }, { h: "nope", ip: "198.51.100.1" });
  ok(e.errno === "ERATE" && e.retry_after > 0, "with ERATE and retry_after");
  ok((await d.op("stat", { path: "/a.txt" }, { h: "nope", ip: "203.0.113.1" })).status === 401, "another network still gets 401");
  ok((await d.op("stat", { path: "/a.txt" }, { h: await sha(session), ip: "198.51.100.1" })).status === 429, "then even the right key from that network is refused for the minute (a lucky guess learns nothing)");
  ok((await d.op("stat", { path: "/a.txt" }, { h: await sha(session), ip: "203.0.113.1" })).status === 200, "the right key from another network works");
  d.badKeys.get("198.51.100.1").until = Date.now() - 1; // the minute is over
  ok((await d.op("stat", { path: "/a.txt" }, { h: await sha(session), ip: "198.51.100.1" })).status === 200, "after the minute the right key works again from that network");
  for (let i = 0; i < 21; i++) await d.op("stat", { path: "/a.txt" }, { h: "nope" + i, ip: "198.51.100.1" });
  const ws = await d.fetch(new Request("https://x/d/-/watch", { headers: { "x-rssd-auth": JSON.stringify({ h: "nope", ip: "198.51.100.1" }) } }));
  ok(ws.status === 429, "and the change feed counts the same way");
}
{
  const db = new DatabaseSync(":memory:");
  const d = new RemotessdDrive(ctxFor(db), { DRIVES: "main", DEV: "1" });
  const r = await d.op("list", { path: "/" }, { dev: true, op: "list", method: "GET" });
  ok(r.status === 200 && tables(db) > 10, "the dev key opens a dev drive as before");
  const db2 = new DatabaseSync(":memory:");
  const p = await new RemotessdDrive(ctxFor(db2), { DRIVES: "main" }).op("list", { path: "/" }, { dev: true });
  ok(p.status === 401 && tables(db2) === 0, "a dev auth on a deployment without DEV=1 creates nothing");
}

// ---------- wrong-key limits at the Worker ----------
// A fake drive namespace: drive "good..." knows the key "rssd_<good>_G...", every other key is unknown.
const GOOD = "a".repeat(20), STALE = "b".repeat(20);
const key = (drive, c) => `rssd_${drive}_${c.repeat(43)}`;
let doCalls = 0;
const goodHash = await sha(key(GOOD, "G"));
const ns = {
  idFromName: (n) => n,
  get: (n) => ({
    op: async (name, a, auth) => { doCalls++; return auth && auth.h === goodHash ? { status: 200, path: "/", entries: [] } : { status: 401, errno: "EAUTH", error: "unknown key" }; },
    fetch: async () => new Response("{}", { status: 401 }),
  }),
};
// Rate limits like Cloudflare's: a fixed count per key in a window.
const limiter = (limit) => { const n = new Map(); return { n, limit: async ({ key }) => { n.set(key, (n.get(key) || 0) + 1); return { success: n.get(key) <= limit }; } }; };
const wenv = { DRIVE: ns, AUTH_RL: limiter(20), AUTH_IP_RL: limiter(60), DRIVES: "" };
const call = (drive, k, ip) => worker.fetch(new Request(`https://app.example.com/d/${drive}/list?path=/`, { headers: { authorization: "Bearer " + k, "cf-connecting-ip": ip } }), wenv, { waitUntil() {} });

{
  const ip = "198.51.100.7";
  let first429 = 0;
  for (let i = 1; i <= 30 && !first429; i++) { const r = await call(STALE, key(STALE, "S"), ip); if (r.status === 429) first429 = i; }
  ok(first429 === 22, `a stale key is refused at the Worker after 20 wrong-key answers in a minute (429 on request ${first429})`);
  const r = await call(STALE, key(STALE, "S"), ip);
  const body = await r.json();
  ok(r.status === 429 && body.errno === "ERATE" && Number(r.headers.get("retry-after")) > 0 && body.retry_after > 0, `the 429 says ERATE with retry-after (${r.headers.get("retry-after")} s)`);
  ok(/this drive from your network/.test(body.error), "and says it is about this drive from this network");
  const before = doCalls;
  await call(STALE, key(STALE, "T"), ip);
  ok(doCalls === before, "while blocked, the drive isn't woken");
  const g = await call(GOOD, key(GOOD, "G"), ip);
  ok(g.status === 200, `another drive from the same network still works (${g.status})`);
  const o = await call(STALE, key(STALE, "S"), "203.0.113.9");
  ok(o.status === 401, `the stale drive from another network is still answered by the drive (${o.status})`);
}
{
  // Guessing across drives: each made-up drive fails once; the 61st different drive in a minute blocks the network.
  const ip = "192.0.2.44";
  let first429 = 0;
  for (let i = 1; i <= 70 && !first429; i++) {
    const d = i.toString(16).padStart(20, "c");
    const r = await call(d, key(d, "X"), ip);
    if (r.status === 429) first429 = i;
  }
  ok(first429 === 62, `wrong keys for 61 different drives in a minute block the network (429 on drive ${first429})`);
  const g = await call(GOOD, key(GOOD, "G"), ip);
  const b = await g.json();
  ok(g.status === 429 && /from your network/.test(b.error) && g.headers.get("retry-after"), "then every drive from that network gets 429 with retry-after for a minute");
  ok(wenv.AUTH_IP_RL.n.get("badkeyip:" + ip) === 60, `AUTH_IP_RL is asked once per drive, not per request (${wenv.AUTH_IP_RL.n.get("badkeyip:" + ip)})`);
}
{
  // Without the rate-limit bindings, each isolate's own count still blocks.
  const plain = { DRIVE: ns, DRIVES: "" };
  const statuses = [];
  for (let i = 0; i < 23; i++) statuses.push((await worker.fetch(new Request(`https://app.example.com/d/${STALE}/list?path=/`, { headers: { authorization: "Bearer " + key(STALE, "S"), "cf-connecting-ip": "198.51.100.200" } }), plain, { waitUntil() {} })).status);
  ok(statuses.indexOf(429) === 21, `without AUTH_RL the isolate blocks after 20 wrong keys too (429 on request ${statuses.indexOf(429) + 1})`);
}
{
  // A shared count that is over (another isolate saw the rest) blocks at once.
  const shared = { DRIVE: ns, DRIVES: "", AUTH_RL: { limit: async () => ({ success: false }) } };
  const ip = "198.51.100.201";
  const call2 = (k) => worker.fetch(new Request(`https://app.example.com/d/${STALE}/list?path=/`, { headers: { authorization: "Bearer " + k, "cf-connecting-ip": ip } }), shared, { waitUntil() {} });
  const a = await call2(key(STALE, "S")), b = await call2(key(STALE, "S"));
  ok(a.status === 401 && b.status === 429, `AUTH_RL over its limit blocks the drive for the network at once (${a.status}, ${b.status})`);
}

{
  // The drive's ERATE (its exact count) makes the Worker refuse that network and drive itself.
  let woke = 0;
  const erate = { idFromName: (n) => n, get: () => ({ op: async () => (woke++, { status: 429, errno: "ERATE", error: "too many requests with a wrong key for this drive from your network; wait a minute", retry_after: 42 }) }) };
  const e2 = { DRIVE: erate, DRIVES: "" };
  const ip = "198.51.100.202";
  const go = () => worker.fetch(new Request(`https://app.example.com/d/${STALE}/list?path=/`, { headers: { authorization: "Bearer " + key(STALE, "S"), "cf-connecting-ip": ip } }), e2, { waitUntil() {} });
  const r1 = await go();
  ok(r1.status === 429 && r1.headers.get("retry-after") === "42", `the drive's 429 ERATE gets a Retry-After header (${r1.headers.get("retry-after")})`);
  const r2 = await go();
  ok(r2.status === 429 && woke === 1, "and the Worker then answers that network and drive itself");
}

process.exit(fails ? 1 : 0);
