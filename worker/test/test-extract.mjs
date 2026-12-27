// Offline checks of extract (POST /d/<drive>/extract?path=<archive>&to=<folder>), through the Worker's entry
// point (src/ops.js) with D1 over node:sqlite, real drive and clone-job Durable Objects over in-memory SQLite
// and an in-memory R2. Archives are built here: a small zip (kept inline in the drive), a tar.gz with a file
// over the inline size (stored in chunks), a zip with a ../ entry, and a tar with a path above the folder.
// - the tree, file bytes, empty file, nested folders and folder-less entries come out as in the archive; the
//   job reports its state like a clone; a symlink inside the folder is kept and one that climbs out is skipped
// - a ../ or absolute entry fails the job and leaves nothing behind; a non-empty folder is refused unless
//   merge=1, which keeps files that exist; delete_archive=1 removes the archive after a good run
// - a folder key can't use an archive or a folder outside its folder (EACCES), a read-only key gets EROFS,
//   an exhausted month gets EQUOTA, an unknown format fails the job
// - on a drive encrypted with the server's key, the same archive unpacks and reads back as plaintext
// Usage: node worker/test/test-extract.mjs   (Node 22.13+ for node:sqlite)
import { register } from "node:module";
import { readFileSync, readdirSync } from "node:fs";
import zlib from "node:zlib";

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
const { RemotessdDrive, RemotessdClone, default: worker } = await import("../src/ops.js");
const { newSeed, b64 } = await import("../../cli/e2ee.mjs");

const print = console.log;
console.log = console.warn = console.error = process.env.V ? console.log : () => {};
let fails = 0;
const ok = (c, m) => { print(`${c ? "PASS" : "FAIL"} ${m}`); if (!c) fails++; };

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

function storage(db) {
  const exec = (q, ...b) => {
    let rows = [];
    if (!b.length && /;\s*\S/.test(q.trim().replace(/;\s*$/, ""))) db.exec(q);
    else { const st = db.prepare(q); rows = st.columns().length ? st.all(...b) : (st.run(...b), []); }
    return { toArray: () => rows, rowsRead: rows.length, rowsWritten: 0, [Symbol.iterator]: () => rows[Symbol.iterator]() };
  };
  return { sql: { exec, get databaseSize() { return 0; } }, transactionSync: (f) => f(), getAlarm: async () => null, setAlarm: async () => {}, deleteAlarm: async () => {} };
}
const objs = new Map(), jobs = new Map();
const env = { DB, EMAIL_MODE: "log", TEST_KEY: "tk", ADMIN_KEY: "ak", DRIVES: "" };
env.DRIVE = {
  idFromName: (n) => n,
  get: (n) => {
    if (!objs.has(n)) objs.set(n, new RemotessdDrive({ storage: storage(new DatabaseSync(":memory:")), getWebSockets: () => [], waitUntil() {}, acceptWebSocket() {} }, env));
    const d = objs.get(n);
    return { op: (name, a, auth) => { if (name === "clone_apply" && slow) skew += 30_000; if (name === "clone_apply" && boom && !--boom) throw new Error("the drive was restarted"); return d.op(name, a, auth); }, fetch: (r) => d.fetch(r) };
  },
};
// With `slow` set, every batch a job sends makes it run past its slice, so it stops there and the next run continues.
// A tar.gz is one stream and takes no slices, so a failure of the second batch (boom = 2) makes it run again.
let slow = false, boom = 0, skew = 0;
const realNow = Date.now;
Date.now = () => realNow() + skew;
// Clone jobs: the test runs a job's alarms itself, as the runtime would.
env.CLONE = {
  idFromName: (n) => n,
  get: (n) => { if (!jobs.has(n)) jobs.set(n, new RemotessdClone({ storage: storage(new DatabaseSync(":memory:")) }, env)); return jobs.get(n); },
};
globalThis.fetch = async () => new Response("colo=TST\n");
globalThis.FixedLengthStream ??= class extends TransformStream { constructor() { super(); } };
const r2 = new Map();
env.CHUNKS = {
  put: async (k, v) => { r2.set(k, new Uint8Array(v)); return {}; },
  get: async (k, o) => { const v = r2.get(k); if (!v) return null; const b = o && o.range ? v.slice(o.range.offset, o.range.offset + o.range.length) : v; return { body: new Response(b).body, size: v.length, arrayBuffer: async () => b.buffer.slice(b.byteOffset, b.byteOffset + b.length) }; },
  head: async (k) => (r2.has(k) ? { size: r2.get(k).length } : null),
  delete: async (k) => { for (const x of [].concat(k)) r2.delete(x); },
  list: async () => ({ objects: [...r2.keys()].map((key) => ({ key, size: r2.get(key).length })), truncated: false }),
};

const ctx = { waitUntil() {}, passThroughOnException() {} };
const raw = async (method, path, { key, body, headers = {} } = {}) => {
  const h = { "x-test-key": "tk", "cf-connecting-ip": "198.51.100.7", ...headers };
  if (key) h.authorization = "Bearer " + key;
  if (body != null) h["content-length"] = String(Buffer.byteLength(body)); // a real request carries it; the Worker keeps small bodies to translate them
  return worker.fetch(new Request("https://app.example.com" + path, { method, headers: h, body }), env, ctx);
};
const call = async (method, path, { key, body } = {}) => {
  const r = await raw(method, path, { key, body: body === undefined ? undefined : JSON.stringify(body), headers: { "content-type": "application/json" } });
  let j = {}; try { j = await r.json(); } catch {}
  return { status: r.status, ...j };
};
const signIn = async (email) => {
  const r = await call("POST", "/api/auth/request", { body: { email } });
  return call("POST", "/api/auth/verify", { body: { token: new URL(r.testLink).searchParams.get("token") } });
};
const q = (o) => "?" + new URLSearchParams(o);
const put = async (key, path, bytes) => (await raw("POST", "/d/-/write" + q({ path }), { key, body: bytes })).status;
const readBack = async (key, path) => { const r = await raw("GET", "/d/-/read" + q({ path }), { key }); return { status: r.status, text: Buffer.from(await r.arrayBuffer()).toString() }; };
const listing = async (key, path) => { const r = await call("GET", "/d/-/tree" + q({ path, limit: 1000 }), { key }); return (r.entries || []).map((e) => e.path.slice(path.length + 1) + (e.kind === "d" ? "/" : e.kind === "l" ? "@" : "")).sort(); };
// Starts a job and runs its alarms until it ends.
const extract = async (key, o) => {
  const r = await call("POST", "/d/-/extract" + q(o), { key });
  if (r.status !== 202) return r;
  const job = jobs.get(r.job);
  for (let i = 0; i < 50; i++) { await job.alarm(); const s = await call("GET", "/d/-/extract/" + r.job, { key }); if (s.state === "done" || s.state === "failed") return { status: 200, runs: i + 1, ...s }; }
  return { status: 500, error: "the job didn't end" };
};

// ---------- archives ----------
const crc = (b) => zlib.crc32(b);
const u16 = (n) => { const b = Buffer.alloc(2); b.writeUInt16LE(n); return b; }, u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b; };
// entries: [name, bytes | null (a folder), { store, mode }]
function zip(entries) {
  const out = [], cd = [];
  let off = 0;
  for (const [name, data, o = {}] of entries) {
    const d = data || Buffer.alloc(0), n = Buffer.from(name), c = o.store || !d.length ? d : zlib.deflateRawSync(d), m = o.store || !d.length ? 0 : 8;
    const lh = Buffer.concat([u32(0x04034b50), u16(20), u16(0), u16(m), u16(0), u16(0), u32(crc(d)), u32(c.length), u32(d.length), u16(n.length), u16(0), n]);
    cd.push(Buffer.concat([u32(0x02014b50), u16(0x031e), u16(20), u16(0), u16(m), u16(0), u16(0), u32(crc(d)), u32(c.length), u32(d.length), u16(n.length), u16(0), u16(0), u16(0), u16(0), u32((o.mode ?? (data ? 0o100644 : 0o040755)) * 65536), u32(off), n]));
    out.push(lh, c); off += lh.length + c.length;
  }
  const c = Buffer.concat(cd);
  return Buffer.concat([...out, c, u32(0x06054b50), u16(0), u16(0), u16(entries.length), u16(entries.length), u32(c.length), u32(off), u16(0)]);
}
// entries: [name, bytes | null (a folder) | { link }]
function tar(entries) {
  const blocks = [];
  for (const [name, data] of entries) {
    const link = data && data.link, body = link || !data ? Buffer.alloc(0) : data, h = Buffer.alloc(512);
    h.write(name); h.write((link ? "0000777" : data ? "0000644" : "0000755") + "\0", 100); h.write("0000000\0" + "0000000\0", 108);
    h.write(body.length.toString(8).padStart(11, "0") + "\0", 124); h.write("00000000000\0", 136);
    h.write("        ", 148); h.write(link ? "2" : data ? "0" : "5", 156); if (link) h.write(link, 157); h.write("ustar\0" + "00", 257);
    h.write(h.reduce((t, x) => t + x, 0).toString(8).padStart(6, "0") + "\0 ", 148);
    blocks.push(h, body, Buffer.alloc((512 - (body.length % 512)) % 512));
  }
  return Buffer.concat([...blocks, Buffer.alloc(1024)]);
}
const big = Buffer.alloc(70 * 1024); for (let i = 0; i < big.length; i++) big[i] = (i * 2654435761 >>> 7) & 255; // over the inline size, hard to compress
const files = [["a.txt", Buffer.from("hello")], ["docs/b.txt", Buffer.from("stored bytes"), { store: true }], ["docs/deep/empty.txt", Buffer.alloc(0)], ["docs/deep/c.txt", Buffer.from("deep ".repeat(200))], ["empty-dir/", null]];
const zipOk = zip(files);
const tgz = zlib.gzipSync(tar([["pkg/", null], ["pkg/a.txt", Buffer.from("hello")], ["pkg/docs/big.bin", big], ["pkg/docs/e.txt", Buffer.alloc(0)], ["pkg/ln", { link: "a.txt" }], ["pkg/out", { link: "../../etc/passwd" }]]));
const tarPlain = tar([["x/one.txt", Buffer.from("1")], ["two.txt", Buffer.from("2")]]);

// ---------- plain drive ----------
const own = await signIn("ex@example.com");
const O = own.session;
const agent = (await call("POST", "/api/keys", { key: O, body: { name: "agent" } })).key;
const ro = (await call("POST", "/api/keys", { key: O, body: { name: "ro", readOnly: true } })).key;
const inX = (await call("POST", "/api/keys", { key: O, body: { name: "x", folder: "/x" } })).key;
for (const [p, b] of [["/up/site.zip", zipOk], ["/up/pkg.tgz", tgz], ["/up/p.tar", tarPlain], ["/up/slip.zip", zip([["ok.txt", Buffer.from("ok")], ["../evil.txt", Buffer.from("evil")]])],
  ["/up/abs.tar", tar([["/etc/evil.txt", Buffer.from("evil")]])], ["/up/notes.txt", Buffer.from("just text")], ["/x/in.zip", zipOk]]) await put(agent, p, b);

let r = await extract(agent, { path: "/up/site.zip", to: "/site" });
ok(r.state === "done" && r.kind === "extract" && r.files === 4, `a zip unpacks (${r.state} ${r.error || ""} files ${r.files})`);
ok((await listing(agent, "/site")).join() === "a.txt,docs/,docs/b.txt,docs/deep/,docs/deep/c.txt,docs/deep/empty.txt,empty-dir/", "the tree has the files, the nested folders made from file names, and the empty folder");
ok((await readBack(agent, "/site/docs/b.txt")).text === "stored bytes" && (await readBack(agent, "/site/docs/deep/c.txt")).text === "deep ".repeat(200) && (await readBack(agent, "/site/docs/deep/empty.txt")).text === "", "stored, deflated and empty entries read back");
const st = await call("GET", "/d/-/stat" + q({ path: "/site" }), { key: agent });
ok(st.status === 200 && st.kind === "d", "the destination folder exists");

r = await extract(agent, { path: "/up/pkg.tgz", to: "/pkg" });
ok(r.state === "done" && r.skipped === 1, `a tar.gz unpacks and skips the symlink that climbs out (${r.state} ${r.error || ""})`);
ok((await listing(agent, "/pkg")).join() === "pkg/,pkg/a.txt,pkg/docs/,pkg/docs/big.bin,pkg/docs/e.txt,pkg/ln@", "the tar.gz tree has a folder entry, files, the inner symlink and no outer one");
const bb = await raw("GET", "/d/-/read" + q({ path: "/pkg/pkg/docs/big.bin" }), { key: agent });
ok(Buffer.from(await bb.arrayBuffer()).equals(big), "a file over the inline size read back byte for byte, from an archive stored in chunks");
ok((await readBack(agent, "/pkg/pkg/ln")).text === "a.txt", "the symlink keeps its target");

r = await extract(agent, { path: "/up/p.tar", to: "/plain" });
ok(r.state === "done" && (await listing(agent, "/plain")).join() === "two.txt,x/,x/one.txt", `a plain tar unpacks (${r.state} ${r.error || ""})`);

// Refusals.
r = await extract(agent, { path: "/up/site.zip", to: "/site" });
ok(r.status === 409 && r.errno === "ENOTEMPTY", `a folder with files is refused (${r.status} ${r.errno})`);
await put(agent, "/site/a.txt", "mine");
r = await extract(agent, { path: "/up/site.zip", to: "/site", merge: 1, delete_archive: 1 });
ok(r.state === "done" && (await readBack(agent, "/site/a.txt")).text === "mine", `merge=1 unpacks into it and keeps a file that exists (${r.state} ${r.error || ""})`);
ok((await call("GET", "/d/-/stat" + q({ path: "/up/site.zip" }), { key: agent })).status === 404, "delete_archive=1 removed the archive after the run");
for (const [p, why] of [["/up/slip.zip", "../"], ["/up/abs.tar", "absolute"]]) {
  r = await extract(agent, { path: p, to: "/slip" + why.length });
  ok(r.state === "failed" && /outside the folder/.test(r.error), `an entry with a ${why} path fails the job (${r.state} ${r.error || ""})`);
  ok((await call("GET", "/d/-/stat" + q({ path: "/slip" + why.length }), { key: agent })).status === 404 && (await readBack(agent, "/evil.txt")).status === 404 && (await readBack(agent, "/etc/evil.txt")).status === 404, `nothing from the ${why} archive was written`);
}
r = await extract(agent, { path: "/up/notes.txt", to: "/nope" });
ok(r.state === "failed" && /\.zip, \.tar or \.tar\.gz/.test(r.error), `a file that isn't an archive fails the job (${r.error})`);
r = await extract(agent, { path: "/up/none.zip", to: "/nope2" });
ok(r.status === 404 && r.errno === "ENOENT", "a missing archive is refused");
r = await extract(agent, { path: "/up/pkg.tgz", to: "/" });
ok(r.status === 400, "the drive's top is refused as the folder");
r = await call("POST", "/d/-/extract" + q({ path: "/up/pkg.tgz" }), { key: agent });
ok(r.status === 400 && /required/.test(r.error), "a missing to is refused");

// Key scope, read-only, quota.
r = await extract(inX, { path: "/up/pkg.tgz", to: "/x/out" });
ok(r.status === 403 && r.errno === "EACCES", "a folder key can't unpack an archive outside its folder");
r = await extract(inX, { path: "/x/in.zip", to: "/y/out" });
ok(r.status === 403 && r.errno === "EACCES", "a folder key can't unpack into a folder outside its folder");
r = await extract(inX, { path: "/x/in.zip", to: "/x/out" });
ok(r.state === "done" && (await listing(agent, "/x/out")).length === 7, `a folder key unpacks inside its folder (${r.state} ${r.error || ""})`);
r = await extract(ro, { path: "/up/pkg.tgz", to: "/ro" });
ok(r.status === 403 && r.errno === "EROFS", "a read-only key is refused");
{
  const d = objs.get(own.drive);
  d.monthOps = d.limits().ops;
  r = await extract(agent, { path: "/up/pkg.tgz", to: "/quota" });
  d.monthOps = 0;
  ok(r.status === 429 && r.errno === "EQUOTA", `a month over its operations is refused (${r.status} ${r.errno})`);
}

// A job out of time (or restarted) continues in its next run: every entry is written once.
{
  const many = Array.from({ length: 900 }, (_, i) => [`d${i % 7}/f${i}.txt`, Buffer.from("n" + i)]);
  await put(agent, "/up/many.zip", zip(many)); await put(agent, "/up/many.tar", tar(many)); await put(agent, "/up/many.tgz", zlib.gzipSync(tar(many)));
  slow = true;
  for (const f of ["zip", "tar", "tgz"]) {
    if (f === "tgz") { slow = false; boom = 2; }
    r = await extract(agent, { path: "/up/many." + f, to: "/many-" + f });
    const names = await listing(agent, "/many-" + f);
    ok(r.state === "done" && r.files === 900 && r.runs >= (f === "tgz" ? 2 : 3) && names.length === 907 && (await readBack(agent, "/many-" + f + "/d3/f899.txt")).text === "n899",
      `a ${f} of 900 files runs ${r.runs} times and writes each file once (${r.state} ${r.error || ""}, ${names.length} entries)`);
  }
  slow = false;
}

// ---------- a drive encrypted with the server's key ----------
env.E2EE_SERVER_SEED = b64.enc(newSeed());
const enc = await signIn("enc@example.com");
const E = (await call("POST", "/api/keys", { key: enc.session, body: { name: "agent" } })).key;
ok(objs.get(enc.drive).isE2EE(), "a new drive starts encrypted when the server holds a key");
await put(E, "/up/pkg.tgz", tgz); await put(E, "/up/site.zip", zipOk);
r = await extract(E, { path: "/up/pkg.tgz", to: "/pkg" });
ok(r.state === "done" && r.path === "/pkg", `a tar.gz unpacks on an encrypted drive (${r.state} ${r.error || ""})`);
ok((await listing(E, "/pkg")).join() === "pkg/,pkg/a.txt,pkg/docs/,pkg/docs/big.bin,pkg/docs/e.txt,pkg/ln@", "the encrypted drive lists the same tree");
const eb = await raw("GET", "/d/-/read" + q({ path: "/pkg/pkg/docs/big.bin" }), { key: E });
ok(Buffer.from(await eb.arrayBuffer()).equals(big) && (await readBack(E, "/pkg/pkg/a.txt")).text === "hello", "its files read back as plaintext");
r = await extract(E, { path: "/up/site.zip", to: "/site" });
ok(r.state === "done" && (await readBack(E, "/site/docs/b.txt")).text === "stored bytes", `a small zip unpacks on an encrypted drive (${r.state} ${r.error || ""})`);

// The mount compresses request bodies from 1 KB up, so a batch of small files arrives with x-gz: 1.
const inline = [...Array(40)].map((_, i) => [`/batch/f${i}.txt`, Buffer.from(`file ${i}`)]);
const head = Buffer.from(JSON.stringify({ items: inline.map(([path, d]) => ({ op: "commit", path, f: { len: d.length } })) }));
const headLen = Buffer.alloc(4); headLen.writeUInt32BE(head.length);
const gzBatch = await raw("POST", "/d/-/batch", { key: E, body: zlib.gzipSync(Buffer.concat([headLen, head, ...inline.map((x) => x[1])])), headers: { "x-gz": "1" } });
const gzResults = (await gzBatch.json()).results || [];
ok(gzBatch.status === 200 && gzResults.length === 40 && gzResults.every((x) => x.status === 200) && (await readBack(E, "/batch/f39.txt")).text === "file 39", `a compressed batch is stored on an encrypted drive (HTTP ${gzBatch.status})`);

print(fails ? `${fails} FAILED` : "all passed");
process.exit(fails ? 1 : 0);
