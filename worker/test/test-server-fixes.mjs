// Emptying "recently deleted", x-meta without the chunk list, key cleanup and paging, and the admin routes, over HTTP.
// Usage: BASE=http://localhost:8787 TEST_KEY=... [KEY_KEEP_MS=3000] node worker/test/test-server-fixes.mjs
// KEY_KEEP_MS must match the deployment's KEY_KEEP_MS variable (a few seconds) for the key cleanup part to run.
import { randomBytes } from "node:crypto";

const BASE = process.env.BASE, TEST_KEY = process.env.TEST_KEY, KEEP = Number(process.env.KEY_KEEP_MS) || 0;
let fails = 0;
const ok = (c, m, extra) => { console.log(`${c ? "PASS" : "FAIL"} ${m}${extra !== undefined && !c ? "  " + JSON.stringify(extra).slice(0, 300) : ""}`); if (!c) fails++; };
async function http(method, path, { key, body, raw, headers = {} } = {}) {
  const h = { ...headers };
  if (key) h.authorization = "Bearer " + key;
  if (body !== undefined && !raw) h["content-type"] = "application/json";
  const r = await fetch(BASE + path, { method, headers: h, body: raw ? body : body !== undefined ? JSON.stringify(body) : undefined });
  const b = Buffer.from(await r.arrayBuffer());
  let j = null; try { j = JSON.parse(b.toString()); } catch {}
  return { status: r.status, j, b, h: r.headers };
}
const d = (key, op, q = {}, init = {}) => http(init.method || "GET", `/d/-/${op}?` + new URLSearchParams(q), { key, ...init });
const put = (key, path, data) => d(key, "write", { path }, { method: "PUT", body: Buffer.from(data), raw: true });
const rm = (key, path) => d(key, "rm", { path }, { method: "POST" });
const empty = (key, path) => d(key, "emptydeleted", path == null ? {} : { path }, { method: "POST" });
const stored = async (s) => (await http("GET", "/api/usage", { key: s })).j.storageBytes;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const em = `fixes-${Date.now().toString(36)}@example.com`;
const link = (await http("POST", "/api/auth/request", { body: { email: em }, headers: { "x-test-key": TEST_KEY } })).j.testLink;
const S = (await http("POST", "/api/auth/verify", { body: { token: new URL(link).searchParams.get("token") } })).j.session;
const mk = async (body) => (await http("POST", "/api/keys", { key: S, body })).j;
const A = (await mk({ name: "agent" })).key, RO = (await mk({ name: "ro", readOnly: true })).key, SC = (await mk({ name: "scoped", folder: "/team" })).key;

// ---- x-meta ----
const big = randomBytes(30 * 1024 * 1024);
await put(A, "/big.bin", big);
const rd = await d(A, "read", { path: "/big.bin" });
const md = JSON.parse(rd.h.get("x-meta"));
ok(rd.b.equals(big) && md.size === big.length && md.version === 1 && !("chunks" in md) && rd.h.get("x-meta").length < 600, "a read answer's x-meta has version and size but no chunk list", rd.h.get("x-meta").length);
const part = await d(A, "read", { path: "/big.bin" }, { headers: { range: "bytes=5000000-5000099" } });
ok(part.status === 206 && part.b.equals(big.subarray(5000000, 5000100)), "a range of a chunked file still reads");

// ---- emptying recently deleted ----
const base = await stored(S);
const f1 = randomBytes(300_000), f2 = randomBytes(300_000), small = Buffer.from("tiny\n");
await put(A, "/trash/a/one.bin", f1); await put(A, "/trash/a/two.bin", f2); await put(A, "/trash/small.txt", small); await put(A, "/keep.txt", "keep\n");
const full = await stored(S);
for (const p of ["/trash/a/one.bin", "/trash/a/two.bin", "/trash/small.txt"]) await rm(A, p);
const afterRm = await stored(S);
ok(afterRm >= full - 5, "a delete frees no storage while the file is in history", { full, afterRm });
ok((await empty(A)).status === 400, "emptydeleted without a path is refused (it would empty the drive)");
ok((await d(A, "emptydeleted", { path: "/" })).status === 405, "emptydeleted needs POST");
ok((await empty(RO, "/")).status === 403, "a read-only key can't empty");
ok((await empty(SC, "/")).status === 403, "a key for /team can't empty the whole drive");
let r = await empty(A, "/trash/small.txt");
ok(r.status === 200 && r.j.removed === 2, "emptying one path removes that file's history (version and delete record)", r.j);
ok((await d(A, "versions", { path: "/trash/small.txt" })).status === 404 && (await d(A, "deleted", { path: "/trash" })).j.files.length === 2, "the other deleted files are still listed");
r = await empty(A, "/keep.txt");
ok(r.status === 200 && r.j.removed === 0 && (await d(A, "read", { path: "/keep.txt" })).status === 200, "a file that exists is not touched");
r = await empty(A, "/trash/a");
ok(r.status === 200 && r.j.removed === 4 && !r.j.more, "emptying a folder removes the history of every deleted file in it", r.j);
const freed = afterRm - (await stored(S));
ok(freed >= 600_000, "storage drops by the files' bytes at once", { freed });
ok((await d(A, "deleted", { path: "/" })).j.files.length === 0, "nothing is left to undelete");
ok((await d(A, "undelete", { path: "/trash/a/one.bin" }, { method: "POST" })).status === 404, "undelete of an emptied file answers 404");
await put(A, "/x.bin", f1); await rm(A, "/x.bin"); await put(A, "/y.txt", "y\n"); await rm(A, "/y.txt");
r = await empty(A, "/");
ok(r.status === 200 && r.j.removed >= 4, "emptying / removes every deleted file's history", r.j);
ok((await stored(S)) <= base + big.length + 10, "storage is back to what the live files use", { now: await stored(S), base, big: big.length });
ok((await d(A, "read", { path: "/keep.txt" })).b.toString() === "keep\n" && (await d(A, "read", { path: "/big.bin" })).b.equals(big), "live files are intact");
await put(A, "/old.txt", "one\n"); await put(A, "/old.txt", "two\n"); await rm(A, "/old.txt"); await put(A, "/old.txt", "three\n");
await empty(A, "/");
ok((await d(A, "versions", { path: "/old.txt" })).j.versions.length === 3, "the history of a file that exists again is kept");

// ---- keys: cleanup, cap on active keys, paging ----
const ids = [];
for (let i = 0; i < 5; i++) ids.push((await mk({ name: `k${i}` })).id);
const listAll = async (q = "") => (await http("GET", "/api/keys" + q, { key: S })).j;
let l = await listAll("?limit=3");
ok(l.keys.length === 3 && l.next === 3, "the key list pages (limit 3 -> next 3)", l);
const seen = new Set(); let off = 0;
for (let n = 0; n < 50 && off != null; n++) { const p = await listAll(`?limit=4&offset=${off}`); p.keys.forEach((k) => seen.add(k.id)); off = p.next; }
ok(seen.size === (await listAll()).keys.length && seen.has(ids[4]), "following next reaches every key once");
await http("POST", `/api/keys/${ids[0]}/revoke`, { key: S });
l = await listAll();
ok(l.keys.some((k) => k.id === ids[0] && !k.active), "a revoked key stays listed for a while");
if (KEEP) {
  await sleep(KEEP + 500);
  await mk({ name: "after" }); // creating a key deletes the old revoked rows
  ok(!(await listAll()).keys.some((k) => k.id === ids[0]), "its row is deleted after the keep time, on the next key creation");
  ok((await d(ids[0], "stat", { path: "/" })).status === 401, "and the key is still refused");
} else console.log("SKIP revoked key cleanup (set KEY_KEEP_MS)");
const have = (await listAll()).keys.filter((k) => k.active).length;
const made = [];
for (let i = have; i < 1000; i += 100) await Promise.all(Array.from({ length: Math.min(100, 1000 - i) }, (_, n) => mk({ name: `bulk${i + n}` }).then((k) => made.push(k.id))));
ok((await mk({ name: "one too many" })).errno === "EINVAL", "the 1001st active key is refused");
await http("POST", `/api/keys/${made[0]}/revoke`, { key: S });
ok((await mk({ name: "fits again" })).key, "a revoked key no longer counts toward the cap");
l = await listAll();
ok(l.keys.length === 1000 && l.next === 1000, "a page is at most 1000 keys", l.keys.length);
const rest = (await listAll("?offset=1000")).keys;
ok(l.keys.concat(rest).filter((k) => k.active).length === 1000, "1000 active keys, with the revoked one listed too");

// ---- admin routes ----
ok((await http("POST", "/_purge")).status === 401 && (await http("GET", "/__stats")).status === 401, "the admin routes refuse a call with no key");

console.log(fails ? `\n${fails} failed` : "\nall passed");
process.exit(fails ? 1 : 0);
