// Offline checks of upload links (POST /api/upload-links, then PUT /d/-/upload?ticket=), through the Worker's
// entry point (src/ops.js) with D1 over node:sqlite and real drive Durable Objects over in-memory SQLite:
// - an agent key gets a ticket; one PUT writes exactly the ticket's path and the file reads back byte for byte
// - a read-only key is refused, a folder key can't ask for a path outside its folder
// - a ticket works once, expires after 15 minutes, and is stored only as a hash
// - ifVersion makes a safe write (409 on a conflict, nothing written)
// - a ticket is no key: it can't read, write another path or open the change feed
// - a download link works for an agent key too, and only inside its folder
// Usage: node worker/test/test-upload-links.mjs   (Node 22.13+ for node:sqlite)
import { register } from "node:module";
import { readFileSync, readdirSync } from "node:fs";

register("data:text/javascript," + encodeURIComponent(`
export async function resolve(s, c, next) {
  if (s === "cloudflare:workers") return { url: "data:text/javascript,export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } } export class WorkerEntrypoint { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }", shortCircuit: true };
  return next(s, c);
}
export async function load(url, c, next) {
  if (url.endsWith(".txt")) return { format: "module", source: "export default ''", shortCircuit: true };
  return next(url, c);
}`));
process.removeAllListeners("warning");
const { DatabaseSync } = await import("node:sqlite");
const { RemotessdDrive, default: worker } = await import("../src/ops.js");

const print = console.log;
console.log = console.warn = console.error = process.env.V ? console.log : () => {};
let fails = 0;
const ok = (c, m) => { print(`${c ? "PASS" : "FAIL"} ${m}`); if (!c) fails++; };

// D1 over node:sqlite with the real migrations.
const sql = new DatabaseSync(":memory:");
const dir = new URL("../migrations-accounts/", import.meta.url);
for (const f of readdirSync(dir).sort()) sql.exec(readFileSync(new URL(f, dir), "utf8"));
const stmt = (q, a = []) => ({
  bind: (...b) => stmt(q, b),
  first: async () => sql.prepare(q).get(...a) ?? null,
  run: async () => ({ meta: { changes: Number(sql.prepare(q).run(...a).changes) } }),
  all: async () => ({ results: sql.prepare(q).all(...a) }),
});
const DB = { prepare: (q) => stmt(q), batch: async (list) => Promise.all(list.map((s) => s.run())) };

// Drive Durable Objects: one RemotessdDrive per name, storage in memory.
function storage(db) {
  const exec = (q, ...b) => {
    let rows = [];
    if (!b.length && /;\s*\S/.test(q.trim().replace(/;\s*$/, ""))) db.exec(q);
    else { const st = db.prepare(q); rows = st.columns().length ? st.all(...b) : (st.run(...b), []); }
    return { toArray: () => rows, rowsRead: rows.length, rowsWritten: 0, [Symbol.iterator]: () => rows[Symbol.iterator]() };
  };
  return { sql: { exec, get databaseSize() { return 0; } }, transactionSync: (f) => f(), getAlarm: async () => null, setAlarm: async () => {}, deleteAlarm: async () => {} };
}
const objs = new Map();
const env = { DB, EMAIL_MODE: "log", TEST_KEY: "tk", ADMIN_KEY: "ak", DRIVES: "" };
env.DRIVE = {
  idFromName: (n) => n,
  get: (n) => {
    if (!objs.has(n)) objs.set(n, new RemotessdDrive({ storage: storage(new DatabaseSync(":memory:")), getWebSockets: () => [], waitUntil() {}, acceptWebSocket() {} }, env));
    const d = objs.get(n);
    return { op: (name, a, auth) => d.op(name, a, auth), fetch: (r) => d.fetch(r) };
  },
};
globalThis.fetch = async () => new Response("colo=TST\n");

const ctx = { waitUntil() {}, passThroughOnException() {} };
const call = async (method, path, { body, key, headers = {} } = {}) => {
  const h = { "content-type": "application/json", "x-test-key": "tk", "cf-connecting-ip": "198.51.100.7", ...headers };
  if (key) h.authorization = "Bearer " + key;
  const r = await worker.fetch(new Request("https://app.example.com" + path, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) }), env, ctx);
  let j = {}; try { j = await r.json(); } catch {}
  return { status: r.status, ...j };
};
const signIn = async (email) => {
  const r = await call("POST", "/api/auth/request", { body: { email } });
  const token = new URL(r.testLink).searchParams.get("token");
  return call("POST", "/api/auth/verify", { body: { token } });
};

globalThis.FixedLengthStream ??= class extends TransformStream { constructor() { super(); } }; // the runtime's fixed-length body stream
// In-memory R2 for the chunk bucket.
const r2 = new Map();
env.CHUNKS = {
  put: async (k, v) => { r2.set(k, new Uint8Array(v)); return {}; },
  get: async (k, o) => { const v = r2.get(k); if (!v) return null; const b = o && o.range ? v.slice(o.range.offset, o.range.offset + o.range.length) : v; return { body: new Response(b).body, size: v.length, arrayBuffer: async () => b.buffer }; },
  head: async (k) => (r2.has(k) ? { size: r2.get(k).length } : null),
  delete: async (k) => { for (const x of [].concat(k)) r2.delete(x); },
  list: async () => ({ objects: [...r2.keys()].map((key) => ({ key, size: r2.get(key).length })), truncated: false }),
};
const { createHash } = await import("node:crypto");
const sha256 = (b) => createHash("sha256").update(b).digest("hex");
const putTo = async (url, bytes, method = "PUT") => {
  const r = await worker.fetch(new Request(url, { method, headers: { "cf-connecting-ip": "198.51.100.7" }, body: bytes }), env, ctx);
  let j = {}; try { j = await r.json(); } catch {}
  return { status: r.status, ...j };
};
const ticketOf = (url) => new URL(url).searchParams.get("ticket");
const readBack = async (key, path) => {
  const r = await worker.fetch(new Request("https://app.example.com/d/-/read?path=" + encodeURIComponent(path), { headers: { authorization: "Bearer " + key } }), env, ctx);
  return { status: r.status, bytes: new Uint8Array(await r.arrayBuffer()), meta: JSON.parse(r.headers.get("x-meta") || "{}") };
};

const own = await signIn("up@example.com");
const O = own.session, drive = own.drive;
const agent = (await call("POST", "/api/keys", { key: O, body: { name: "agent" } })).key;
const ro = (await call("POST", "/api/keys", { key: O, body: { name: "ro", readOnly: true } })).key;
const inX = (await call("POST", "/api/keys", { key: O, body: { name: "x", folder: "/x" } })).key;

// A 300 KB pseudo-random binary file (bigger than the inline size, so it takes the chunked path).
const bytes = new Uint8Array(300 * 1024); for (let i = 0; i < bytes.length; i++) bytes[i] = (i * 2654435761 >>> 7) & 255;

let r = await call("POST", "/api/upload-links", { key: agent, body: { path: "/img/a.png" } });
ok(r.status === 200 && r.path === "/img/a.png" && /^https:\/\/app\.example\.com\/d\/-\/upload\?ticket=rssd_/.test(r.url) && r.expires - Date.now() > 14 * 60_000 && r.expires - Date.now() <= 15 * 60_000,
  "an agent key gets an upload link that lasts 15 minutes");
const url = r.url;
let w = await putTo(url, bytes);
ok(w.status === 200 && w.path === "/img/a.png" && w.version === 1 && w.size === bytes.length, `one PUT writes the file (${w.status} ${w.error || ""})`);
let back = await readBack(agent, "/img/a.png");
ok(back.status === 200 && sha256(back.bytes) === sha256(bytes) && back.meta.version === 1, "the file reads back with the same sha256");
w = await putTo(url, bytes);
ok(w.status === 401, `the same ticket a second time is refused (${w.status})`);

// A ticket is no key.
r = await call("POST", "/api/upload-links", { key: agent, body: { path: "/img/b.png" } });
const t2 = ticketOf(r.url);
for (const [what, p, init] of [["read", "/d/-/read?path=/img/a.png&ticket=" + t2, {}], ["list", "/d/-/list?path=/", { headers: { authorization: "Bearer " + t2 } }],
  ["write", "/d/-/write?path=/img/b.png", { method: "POST", body: "x", headers: { authorization: "Bearer " + t2 } }], ["account call", "/api/me", { headers: { authorization: "Bearer " + t2 } }]]) {
  const x = await worker.fetch(new Request("https://app.example.com" + p, init), env, ctx);
  ok(x.status === 401, `an upload ticket can't be used for ${what} (${x.status})`);
}
w = await putTo(r.url, "hello", "POST");
ok(w.status === 200 && w.version === 1 && w.size === 5, "POST with the raw body works too, and the ticket was still unused after those refusals");
w = await putTo(url.replace(/ticket=.*/, "ticket=rssd_" + drive + "_" + "A".repeat(43)), "x");
ok(w.status === 401, "an unknown ticket is refused");
w = await putTo(url.replace("/upload?", "/write?path=/other&"), "x");
ok(w.status === 401, "the ticket is not accepted by another endpoint");
const gw = await worker.fetch(new Request(r.url, { method: "GET" }), env, ctx);
ok(gw.status === 405, "GET on an upload link is refused");

// Read-only and folder scope.
r = await call("POST", "/api/upload-links", { key: ro, body: { path: "/ro.bin" } });
ok(r.status === 403 && r.errno === "EROFS", "a read-only key is refused an upload link");
r = await call("POST", "/api/upload-links", { key: inX, body: { path: "/y/a.bin" } });
ok(r.status === 403 && r.errno === "EACCES", "a folder key can't ask for a path outside its folder");
r = await call("POST", "/api/upload-links", { key: inX, body: { path: "/x/a.bin" } });
w = await putTo(r.url, "in folder");
ok(r.status === 200 && w.status === 200 && w.path === "/x/a.bin", "a folder key's link writes inside its folder");
// The key that asked is turned off before the PUT: the write is refused.
const tmp = (await call("POST", "/api/keys", { key: O, body: { name: "tmp" } }));
r = await call("POST", "/api/upload-links", { key: tmp.key, body: { path: "/tmp.bin" } });
await call("DELETE", "/api/keys/" + tmp.id, { key: O });
w = await putTo(r.url, "x");
ok(w.status === 401, `a link whose key was turned off is refused (${w.status})`);

// Expiry.
{
  r = await call("POST", "/api/upload-links", { key: agent, body: { path: "/late.bin" } });
  const real = Date.now, t0 = real();
  Date.now = () => t0 + 15 * 60_000 + 1000;
  try { w = await putTo(r.url, "x"); } finally { Date.now = real; }
  ok(w.status === 401, `a ticket is refused after 15 minutes (${w.status})`);
  ok((await readBack(agent, "/late.bin")).status === 404, "nothing was written by the expired ticket");
}

// Safe write.
r = await call("POST", "/api/upload-links", { key: agent, body: { path: "/img/a.png", ifVersion: 1 } });
w = await putTo(r.url, "v2");
ok(w.status === 200 && w.version === 2, "ifVersion matching the current version writes version 2");
r = await call("POST", "/api/upload-links", { key: agent, body: { path: "/img/a.png", ifVersion: 1 } });
w = await putTo(r.url, "stale");
back = await readBack(agent, "/img/a.png");
ok(w.status === 409 && w.errno === "ECONFLICT" && w.version === 2 && new TextDecoder().decode(back.bytes) === "v2", "a stale ifVersion is refused with 409 and nothing is written");
r = await call("POST", "/api/upload-links", { key: agent, body: { path: "/img/a.png", ifVersion: 0 } });
w = await putTo(r.url, "again");
ok(w.status === 409 && w.errno === "EEXIST", "ifVersion 0 refuses an existing file");
r = await call("POST", "/api/upload-links", { key: agent, body: { path: "/img/a.png", ifVersion: "x" } });
ok(r.status === 400, "a bad ifVersion is refused");

// Stored only as a hash, and not listed as a key.
r = await call("POST", "/api/upload-links", { key: agent, body: { path: "/h.bin" } });
const tok = ticketOf(r.url), d = objs.get(drive);
ok(![...d.keys.values()].some((k) => JSON.stringify(k).includes(tok)) && [...d.keys.keys()].some((h) => /^[0-9a-f]{64}$/.test(h)), "the ticket is stored only as a hash");
const ks = await call("GET", "/api/keys", { key: O });
ok(ks.status === 200 && ks.keys.every((k) => !/ticket/.test(k.kind)), "tickets don't show up as keys");

// Download link for an agent key.
r = await call("POST", "/api/links", { key: agent, body: { path: "/img/a.png" } });
ok(r.status === 200 && /^https:\/\/app\.example\.com\/d\/-\/read\?path=/.test(r.url), "an agent key gets a download link");
let dl = await worker.fetch(new Request(r.url), env, ctx);
ok(dl.status === 200 && new TextDecoder().decode(new Uint8Array(await dl.arrayBuffer())) === "v2", "the download link reads the file");
r = await call("POST", "/api/links", { key: inX, body: { path: "/img/a.png" } });
ok(r.status === 403, "a folder key can't get a download link outside its folder");

// Chunked upload through one ticket: every chunk PUT keeps it valid and restarts its time, the commit spends it.
{
  const big = new Uint8Array(3 * 1024 * 1024 + 123); for (let i = 0; i < big.length; i++) big[i] = (i * 40503 >>> 5) & 255;
  r = await call("POST", "/api/upload-links", { key: agent, body: { path: "/big/c.bin" } });
  const base = r.url, list = [];
  const real = Date.now, t0 = real();
  for (let off = 0, n = 0; off < big.length; off += 1 << 20, n++) {
    const part = big.subarray(off, off + (1 << 20));
    // Each chunk comes 10 minutes after the last: past 15 minutes in all, so only a restarted time lets the last ones in.
    Date.now = () => t0 + n * 10 * 60_000;
    try { w = await putTo(base + "&op=chunk", part); } finally { Date.now = real; }
    list.push([`${r.drive}/c/${sha256(part)}`, part.length]);
    ok(w.status === 200 && w.key === list[n][0] && w.size === part.length, `chunk ${n + 1} is stored through the ticket (${w.status})`);
  }
  let c = await putTo(base + "&op=commit&path=/elsewhere", JSON.stringify({ size: big.length, chunks: list }), "PUT");
  ok(c.status === 405, "commit needs POST");
  Date.now = () => t0 + 3 * 10 * 60_000;
  try { c = await putTo(base + "&op=commit&path=/elsewhere", JSON.stringify({ size: big.length, chunks: list }), "POST"); } finally { Date.now = real; }
  ok(c.status === 200 && c.path === "/big/c.bin" && c.size === big.length, `the commit writes the ticket's path, not the one in the query (${c.status} ${c.error || ""})`);
  back = await readBack(agent, "/big/c.bin");
  ok(sha256(back.bytes) === sha256(big) && (await readBack(agent, "/elsewhere")).status === 404, "the chunked file reads back with the same sha256");
  c = await putTo(base + "&op=chunk", big.subarray(0, 100));
  ok(c.status === 401, "the commit spent the ticket: no more chunks");
  r = await call("POST", "/api/upload-links", { key: ro, body: { path: "/big/ro.bin" } });
  ok(r.status === 403, "a read-only key gets no link for a chunked upload either");
  r = await call("POST", "/api/upload-links", { key: agent, body: { path: "/big/d.bin", ifVersion: 5 } });
  w = await putTo(r.url + "&op=chunk", big.subarray(0, 100)); const k1 = `${r.drive}/c/${sha256(big.subarray(0, 100))}`;
  c = await putTo(r.url + "&op=commit", JSON.stringify({ size: 100, chunks: [[k1, 100]] }), "POST");
  ok(c.status === 409 && c.errno === "ECONFLICT", "ifVersion applies to the chunked commit");
}

// The drive's size: any key that can read the drive gets the two numbers and nothing else; tickets get nothing.
{
  const u = await call("GET", "/api/usage", { key: O });
  for (const [what, key] of [["agent", agent], ["read-only", ro], ["folder", inX], ["session", O]]) {
    const z = await call("GET", "/api/size", { key });
    ok(z.status === 200 && Object.keys(z).sort().join() === "status,storageBytes,storageLimit" && z.storageBytes === u.storageBytes && z.storageLimit === u.storageLimit, `a ${what} key gets only the drive's storageBytes and storageLimit`);
  }
  const t = ticketOf((await call("POST", "/api/upload-links", { key: agent, body: { path: "/sz.bin" } })).url);
  ok((await call("GET", "/api/size", { key: t })).status === 401, "an upload ticket is refused the size");
  ok((await call("GET", "/api/usage", { key: agent })).status === 403, "usage stays session-only");
}

print(fails ? `${fails} FAILED` : "all passed");
process.exit(fails ? 1 : 0);
