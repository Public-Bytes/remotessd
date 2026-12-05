// Offline checks of end-to-end encrypted drives (docs/e2ee.md), through the Worker's entry point (src/ops.js) with
// D1 over node:sqlite, real drive Durable Objects over in-memory SQLite and an in-memory R2:
// - only an empty drive can be made encrypted; envelopes are stored per public key fingerprint, readable by any key
//   of the drive, written only by keys for the whole drive that can write; a restore keeps today's envelopes
// - on an encrypted drive, writes need x-e2ee: 1, the server refuses search, clone and splitting big files, and
//   never merges; the client names its chunks (k) and inline hashes (f.hash)
// - on a plain drive, client-chosen chunk keys and hashes are refused
// Usage: node worker/test/test-e2ee.mjs   (Node 22.13+ for node:sqlite)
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
console.log = console.warn = console.error = () => {};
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

// In-memory R2 for the chunk bucket.
const r2 = new Map();
env.CHUNKS = {
  put: async (k, v) => { r2.set(k, new Uint8Array(v)); return {}; },
  get: async (k, o) => { const v = r2.get(k); if (!v) return null; const b = o && o.range ? v.slice(o.range.offset, o.range.offset + o.range.length) : v; return { body: new Response(b).body, size: v.length, arrayBuffer: async () => b.buffer }; },
  head: async (k) => (r2.has(k) ? { size: r2.get(k).length } : null),
  delete: async (k) => { for (const x of [].concat(k)) r2.delete(x); },
  list: async () => ({ objects: [...r2.keys()].map((key) => ({ key, size: r2.get(key).length })), truncated: false }),
};
const raw = async (method, path, { key, body, headers = {} } = {}) => {
  const h = { "cf-connecting-ip": "198.51.100.7", authorization: "Bearer " + key, ...headers };
  const r = await worker.fetch(new Request("https://app.example.com" + path, { method, headers: h, body }), env, ctx);
  let j = {}; try { j = await r.clone().json(); } catch {}
  return { status: r.status, ...j };
};
const E = { "x-e2ee": "1" };
const batch = (key, items, datas, headers = E) => {
  const hj = new TextEncoder().encode(JSON.stringify({ items }));
  const len = new Uint8Array(4); new DataView(len.buffer).setUint32(0, hj.length);
  const body = new Uint8Array([...len, ...hj, ...datas.flatMap((d) => [...d])]);
  return raw("POST", "/d/-/batch", { key, body, headers });
};
const H = (c) => c.repeat(64);
const env1 = { v: 1, alg: "X-Wing(ML-KEM-768,X25519)+AES-256-GCM", ct: "Y3Q", n: "bg", w: "dw" };

// ---- a plain drive
const plain = await signIn("plain@example.com");
const P = plain.session;
let r = await raw("PUT", `/d/-/chunk?k=${plain.drive}/c/${H("a")}`, { key: P, body: new Uint8Array(100) });
ok(r.status === 400, "a plain drive refuses a client-chosen chunk key");
r = await batch(P, [{ op: "commit", path: "/a.txt", f: { len: 3, hash: H("b") } }], [new Uint8Array([1, 2, 3])], {});
ok(r.status === 400, "a plain drive refuses a client-chosen inline hash");
r = await batch(P, [{ op: "commit", path: "/a.txt", f: { len: 3 } }], [new Uint8Array([1, 2, 3])], {});
ok(r.status === 200 && r.results[0].status === 200, "a plain drive takes ordinary writes without x-e2ee");
r = await call("POST", "/api/e2ee/enable", { key: P, body: { envelopes: [{ fp: "0".repeat(32), envelope: env1 }] } });
ok(r.status === 409 && r.errno === "ENOTEMPTY", "a drive with files can't be made encrypted");
r = await call("GET", "/api/e2ee", { key: P });
ok(r.status === 200 && r.enabled === false, "a plain drive reports encryption off");

// ---- an encrypted drive
const me = await signIn("enc@example.com");
const S = me.session, drive = me.drive;
const A = (await call("POST", "/api/keys", { key: S, body: { name: "agent" } })).key;
const F = (await call("POST", "/api/keys", { key: S, body: { name: "folder", folder: "/x" } })).key;
const R = (await call("POST", "/api/keys", { key: S, body: { name: "ro", readOnly: true } })).key;
r = await call("POST", "/api/e2ee/enable", { key: A, body: { envelopes: [{ fp: "nothex", envelope: env1 }] } });
ok(r.status === 400, "envelopes need a 32-hex fingerprint");
r = await call("POST", "/api/e2ee/enable", { key: F, body: { envelopes: [{ fp: "1".repeat(32), envelope: env1 }] } });
ok(r.status === 403, "a key limited to a folder can't turn encryption on");
r = await call("POST", "/api/e2ee/enable", { key: A, body: { envelopes: [{ fp: "1".repeat(32), label: "laptop", envelope: env1 }, { fp: "2".repeat(32), label: "recovery kit", envelope: env1 }] } });
ok(r.status === 200 && r.enabled && r.recipients.length === 2, "an empty drive is made encrypted with its first envelopes");
r = await call("POST", "/api/e2ee/enable", { key: A, body: { envelopes: [{ fp: "1".repeat(32), envelope: env1 }] } });
ok(r.status === 409, "turning it on twice is refused");
for (const [k, who] of [[F, "a folder key"], [R, "a read-only key"], [S, "the session"]]) {
  r = await call("GET", "/api/e2ee?fp=" + "1".repeat(32), { key: k });
  ok(r.status === 200 && r.enabled && r.envelope && r.envelope.ct === "Y3Q", `${who} reads its envelope`);
}
r = await call("GET", "/api/e2ee?fp=" + "9".repeat(32), { key: A });
ok(r.status === 200 && r.envelope === null, "an unknown fingerprint has no envelope");
r = await call("PUT", "/api/e2ee/envelopes", { key: F, body: { fp: "3".repeat(32), envelope: env1 } });
ok(r.status === 403, "a folder key can't add an envelope");
r = await call("PUT", "/api/e2ee/envelopes", { key: R, body: { fp: "3".repeat(32), envelope: env1 } });
ok(r.status === 403, "a read-only key can't add an envelope");
r = await call("PUT", "/api/e2ee/envelopes", { key: A, body: { fp: "3".repeat(32), label: "agent", envelope: env1 } });
ok(r.status === 200 && r.recipients.length === 3, "a whole-drive key adds an envelope for a new device or agent");
r = await call("DELETE", "/api/e2ee/envelopes/" + "3".repeat(32), { key: A });
ok(r.status === 200 && r.recipients.length === 2, "and removes it");

// writes
r = await raw("POST", "/d/-/mkdir?path=/plain", { key: A });
ok(r.status === 403 && r.errno === "EE2EE", "a write without x-e2ee is refused on an encrypted drive");
r = await raw("POST", "/d/-/mkdir?path=/enc", { key: A, headers: E });
ok(r.status === 200, "a write with x-e2ee works");
const ct = new Uint8Array(200).map((_, i) => (i * 7) & 255);
const ck = `${drive}/c/${H("c")}`;
r = await raw("PUT", `/d/-/chunk?k=${encodeURIComponent(ck)}`, { key: A, body: ct, headers: E });
ok(r.status === 200 && r.key === ck && r2.has(ck), "the client names its chunk, and R2 stores it under that name");
r = await raw("PUT", `/d/-/chunk?k=${encodeURIComponent(ck)}`, { key: A, body: ct });
ok(r.status === 403, "a chunk upload without x-e2ee is refused");
r = await raw("PUT", `/d/-/chunk?k=${encodeURIComponent("otherdrive/c/" + H("d"))}`, { key: A, body: ct, headers: E });
ok(r.status === 400, "a chunk key for another drive is refused");
r = await batch(A, [{ op: "commit", path: "/enc/big", f: { size: 200, chunks: [[ck, 200]] } }, { op: "commit", path: "/enc/small", f: { len: 3, hash: H("e") } }], [new Uint8Array([9, 9, 9])]);
ok(r.status === 200 && r.results.every((x) => x.status === 200), "commits of a chunked file and an inline file work");
r = await raw("GET", "/d/-/stat?path=/enc/small", { key: A });
ok(r.hash === H("e"), "the inline file keeps the hash the client sent");
r = await raw("GET", "/d/-/search?q=x&path=/", { key: A });
ok(r.status === 400 && r.errno === "EE2EE", "the server refuses to search an encrypted drive");
r = await raw("POST", "/d/-/clone", { key: A, headers: { ...E, "content-type": "application/json" }, body: JSON.stringify({ url: "https://github.com/a/b", path: "/enc/b" }) });
ok(r.status === 400 && r.errno === "EE2EE", "the server refuses to clone into an encrypted drive");
r = await raw("PUT", "/d/-/write?path=/enc/huge", { key: A, headers: E, body: new Uint8Array(200 * 1024) });
ok(r.status === 400 && r.errno === "EE2EE", "the server refuses to split a big upload on an encrypted drive");
// two saves from the same base: no merge, the last save wins and the first stays in history
const t1 = new TextEncoder().encode("line one\nline two\n");
r = await raw("PUT", `/d/-/write?path=/enc/t.txt&hash=${H("1")}`, { key: A, headers: E, body: t1 });
const v1 = r.version;
await raw("PUT", `/d/-/write?path=/enc/t.txt&base=${v1}&hash=${H("2")}`, { key: A, headers: E, body: new TextEncoder().encode("line one CHANGED\nline two\n") });
r = await raw("PUT", `/d/-/write?path=/enc/t.txt&base=${v1}&hash=${H("3")}`, { key: A, headers: E, body: new TextEncoder().encode("line one\nline two CHANGED\n") });
ok(r.status === 200 && !r.merged && r.overwrote > 0, "an encrypted drive never merges: the last save wins and reports what it replaced");
r = await raw("GET", "/d/-/versions?path=/enc/t.txt", { key: A });
ok(r.versions && r.versions.length >= 2, "the replaced save stays in the file's history");

// linking a device or agent: it posts its public key, a whole-drive key lists requests and answers with an envelope
const pk = Buffer.alloc(1216, 5).toString("base64url"), fpq = "4".repeat(32);
r = await call("POST", "/api/e2ee/requests", { key: F, body: { fp: fpq, pk: "short", label: "agent" } });
ok(r.status === 400, "a request needs a full X-Wing public key");
r = await call("POST", "/api/e2ee/requests", { key: F, body: { fp: fpq, pk, label: "folder agent" } });
ok(r.status === 200, "any key of the drive, even one limited to a folder, can ask for the drive key");
r = await call("GET", "/api/e2ee/requests", { key: F });
ok(r.status === 403, "a folder key can't list requests");
r = await call("GET", "/api/e2ee/requests", { key: A });
ok(r.status === 200 && r.requests.length === 1 && r.requests[0].pk === pk && r.requests[0].label === "folder agent", "a whole-drive key lists the request with its public key");
await call("PUT", "/api/e2ee/envelopes", { key: A, body: { fp: fpq, label: "folder agent", envelope: env1 } });
r = await call("GET", "/api/e2ee/requests", { key: A });
ok(r.requests.length === 0, "answering with an envelope closes the request");
r = await call("POST", "/api/e2ee/requests", { key: P, body: { fp: fpq, pk } });
ok(r.status === 400, "a plain drive takes no requests");

if (fails) { print(fails + " failed"); process.exit(1); }
