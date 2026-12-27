// Offline checks of the scale limits: a long folder is listed in pages, a folder tree is deleted on the server
// in a few requests, a folder rename moves everything below it, and a search covers many files per request
// and uses a regular expression's literal to skip files.
// Usage: node worker/test/test-scale.mjs   (Node 22.13+ for node:sqlite)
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


const session = "rssd_" + "1".repeat(20) + "_" + "B".repeat(43);
const db = new DatabaseSync(":memory:");
const d = new RemotessdDrive(ctxFor(db), env);
await d.op("signin", { drive: "1".repeat(20), account: "acc", plan: "team", seats: 1, h: await sha(session) }, { internal: true });
const A = { h: await sha(session), method: "POST" };
const call = (name, a = {}) => d.op(name, a, { ...A, op: name });
const enc = (s) => new TextEncoder().encode(s);
async function fill(paths, text = (p) => "file " + p) {
  for (let i = 0; i < paths.length; i += 500) {
    const items = paths.slice(i, i + 500).map((path) => { const data = enc(text(path)); return { op: "commit", path, f: { size: data.length, data } }; });
    const r = await call("batch", { items });
    if (r.results.some((x) => x.status !== 200)) throw new Error("fill failed: " + JSON.stringify(r.results.find((x) => x.status !== 200)));
  }
}

// ---------- list pages ----------
const names = Array.from({ length: 25 }, (_, i) => `/big/f${String(i).padStart(2, "0")}.txt`);
await fill(names);
{
  const all = await call("list", { path: "/big" });
  ok(all.entries.length === 25 && all.next === undefined, "a list without a limit still returns the whole folder");
  const seen = [];
  let r = await call("list", { path: "/big", limit: 10 });
  const sizes = [r.entries.length];
  for (; ;) {
    seen.push(...r.entries.map((e) => e.path));
    if (!r.next) break;
    r = await call("list", { path: "/big", limit: 10, cursor: r.next });
    sizes.push(r.entries.length);
  }
  ok(sizes.join() === "10,10,5" && seen.join() === names.join(), `pages of 10 cover the folder once, in path order (${sizes})`);
  ok((await call("list", { path: "/big", limit: 25 })).next === null, "a page that ends exactly at the last entry has no cursor");
  const key = await call("keys_create", { folder: "/big/inner" });
  await fill(["/big/inner/x.txt"]);
  const scoped = await d.op("list", { path: "/", limit: 1 }, { h: await sha(key.key), op: "list", method: "GET" });
  ok(scoped.status === 200 && scoped.entries.length === 1 && scoped.entries[0].path === "/big" && !scoped.next, "a folder key listing above its folder sees only the way down, with no cursor to a name outside it");
}

// ---------- rename ----------
{
  await fill(["/src/a.txt", "/src/sub/b.txt", "/src/sub/deep/c.txt", "/src2/keep.txt"]);
  await fill(["/src/a.txt"], () => "second version"); // history to move with it
  const r = await call("mv", { path: "/src", to: "/dst" });
  ok(r.status === 200 && r.moved === 6, `a folder rename reports every entry moved (${r.moved})`);
  const t = await call("tree", { path: "/dst" });
  ok(t.entries.map((e) => `${e.parent}|${e.path}`).join() === "/dst|/dst/a.txt,/dst|/dst/sub,/dst/sub|/dst/sub/b.txt,/dst/sub|/dst/sub/deep,/dst/sub/deep|/dst/sub/deep/c.txt", "paths and parents below the folder follow it");
  ok((await call("stat", { path: "/src" })).status === 404 && (await call("stat", { path: "/src/sub/b.txt" })).status === 404 && (await call("stat", { path: "/src2/keep.txt" })).status === 200, "nothing is left at the old path, and a folder with the same prefix is untouched");
  const v = await call("versions", { path: "/dst/a.txt" });
  ok(v.versions.length === 1, "a file's history moves with it");
}

// ---------- rmtree ----------
{
  const files = Array.from({ length: 2105 }, (_, i) => `/tree/d${i % 7}/e${i % 3}/f${i}.txt`);
  await fill(files);
  const ro = await call("keys_create", { folder: "/", readOnly: true });
  ok((await d.op("rmtree", { path: "/tree" }, { h: await sha(ro.key), op: "rmtree", method: "POST" })).status === 403, "a read-only key can't delete a tree");
  ok((await call("rmtree", { path: "/" })).status === 400 && (await call("rmtree", { path: "/tree/d0/e0/f0.txt" })).errno === "ENOTDIR" && (await call("rmtree", { path: "/nope" })).status === 404, "the root, a file and a missing path are refused");
  const first = await call("rmtree", { path: "/tree" });
  ok(first.status === 200 && first.more === true && first.removed === 2000, `one request deletes at most 2000 entries and says there is more (${first.removed})`);
  const second = await call("rmtree", { path: "/tree" });
  ok(second.more === false && first.removed + second.removed === 2105 + 7 + 21 + 1, `the next request finishes the folder (${first.removed + second.removed} entries in all)`);
  ok((await call("stat", { path: "/tree" })).status === 404 && (await call("list", { path: "/" })).entries.every((e) => e.path !== "/tree"), "the folder and everything in it are gone");
  const del = await call("deleted", { path: "/tree", limit: 1000 });
  ok(del.files.length === 1000, "deleted files are in history like any delete");
  const back = await call("undelete", { path: files[5] });
  ok(back.status === 200, "and one comes back with undelete");
  ok((await call("rmtree", { path: "/dst" })).more === false && (await call("stat", { path: "/dst" })).status === 404, "a small tree goes in one request");
}

// ---------- search ----------
{
  const many = Array.from({ length: 700 }, (_, i) => `/docs/n${i}.txt`);
  await fill(many, (p) => "plain notes about " + p);
  await fill(["/docs/hit.txt"], () => "line one\nneedle zzzfind here\n");
  for (let i = 0; i < 50 && (await d.alarm(), db.prepare("SELECT 1 FROM files WHERE search_bits IS NULL AND kind='f' LIMIT 1").get()); i++);
  let reads = 0;
  const bytesOf = d.bytesOf.bind(d);
  d.bytesOf = (r) => { reads++; return bytesOf(r); };
  const s1 = await call("search", { path: "/docs", q: "nomatchanywhere", mode: "content" });
  ok(s1.results.length === 0 && s1.cursor === null && s1.searched >= 701 && reads === 0, `a search with no match covers 700 files in one request, reading none (${s1.searched} searched, ${reads} read)`);
  reads = 0;
  const s2 = await call("search", { path: "/docs", q: "zzz.*here", mode: "content", regex: true });
  ok(s2.results.length === 1 && s2.results[0].path === "/docs/hit.txt" && reads < 50 && s2.cursor === null, `a regular expression with a literal reads only the files whose filter may hold it (${reads} of 701)`);
  reads = 0;
  await call("search", { path: "/docs", q: "(zzz|qqq).*", mode: "content", regex: true });
  ok(reads > 600, `a pattern with alternatives can't be prefiltered, so it reads every file (${reads})`);
  const s3 = await call("search", { path: "/docs", q: "n69", mode: "name", limit: 5 });
  ok(s3.results.length === 5 && s3.cursor && s3.searched < 701, "a search stops at its result limit and gives a cursor");
}

if (fails) { print(`${fails} failed`); process.exit(1); }
print("all scale checks passed");
