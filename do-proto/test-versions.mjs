// File history, single-file undo, merging of concurrent saves, and the 30-day cleanup, over HTTP.
// Usage: BASE=https://... TEST_KEY=... [DEV_KEY=...] [RETENTION_MS=...] node test-versions.mjs
// The cleanup part runs only with DEV_KEY (the deployment's dev KEY) and a short VERSION_RETENTION_MS on the
// deployment (RETENTION_MS here, at most 10 minutes); it waits for the retention to pass.
import { createHash } from "node:crypto";

const BASE = process.env.BASE, TEST_KEY = process.env.TEST_KEY, DEV_KEY = process.env.DEV_KEY;
const RETENTION_MS = Number(process.env.RETENTION_MS) || 0;
let fails = 0, passes = 0;
const ok = (c, m, extra) => { console.log(`${c ? "PASS" : "FAIL"} ${m}${extra !== undefined && !c ? "  " + JSON.stringify(extra).slice(0, 400) : ""}`); c ? passes++ : fails++; };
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
const put = (key, path, data, q = {}) => d(key, "write", { path, ...q }, { method: "PUT", body: Buffer.from(data), raw: true });
const cat = async (key, path, q = {}) => (await d(key, "read", { path, ...q })).b.toString();
const sha = (b) => createHash("sha256").update(b).digest("hex");
const usage = async (s) => (await http("GET", "/api/usage", { key: s })).j;

const email = `versions-${Date.now().toString(36)}@example.com`;
const link = (await http("POST", "/api/auth/request", { body: { email }, headers: { "x-test-key": TEST_KEY } })).j.testLink;
const S = (await http("POST", "/api/auth/verify", { body: { token: new URL(link).searchParams.get("token") } })).j.session;
ok(/^rssd_/.test(S), "signed in a fresh account");
const mk = async (body) => (await http("POST", "/api/keys", { key: S, body })).j.key;
const A = await mk({ name: "laptop" }), B = await mk({ name: "agent" });
const RO = await mk({ name: "ro", readOnly: true }), SC = await mk({ name: "scoped", folder: "/team" });
const drive = (await http("GET", "/api/me", { key: S })).j.drive;

// ---- merging (ordinary saves that started from an older version: base=N) ----
const lines = (n, f = (i) => `line ${i}`) => Array.from({ length: n }, (_, i) => f(i + 1)).join("\n") + "\n";
const plan = lines(20);
let r = await put(A, "/plan.md", plan);
const v1 = r.j.version;
const top = plan.replace("line 2\n", "line 2 edited at the top\n"), bottom = plan.replace("line 19\n", "line 19 edited at the bottom\n");
r = await put(A, "/plan.md", top, { base: v1 });
ok(r.status === 200 && !r.j.merged, "first save from the same base is a plain save", r.j);
r = await put(B, "/plan.md", bottom, { base: v1 });
ok(r.status === 200 && r.j.merged === true && r.j.saved === v1 + 2 && r.j.version === v1 + 3, "second save is merged; the save itself is kept as its own version", r.j);
let both = await cat(A, "/plan.md");
ok(both === plan.replace("line 2\n", "line 2 edited at the top\n").replace("line 19\n", "line 19 edited at the bottom\n"), "top and bottom edits are both kept", both);
let vs = (await d(A, "versions", { path: "/plan.md" })).j;
ok(vs.current.how === "merge" && vs.versions.length === 3 && vs.versions[0].byName === "agent" && vs.versions[1].byName === "laptop", "history: merged current, the agent's save, the laptop's save, the first version", vs);
ok((await cat(A, "/plan.md", { vid: vs.versions[0].vid })) === bottom, "the agent's own save is readable from history");

// Same line on both: the last save wins and the first is in history.
const v4 = vs.current.version;
const mineL = both.replace("line 10\n", "line 10 by the laptop\n"), theirsL = both.replace("line 10\n", "line 10 by the agent\n");
await put(A, "/plan.md", mineL, { base: v4 });
r = await put(B, "/plan.md", theirsL, { base: v4 });
ok(r.status === 200 && !r.j.merged && r.j.overwrote === v4 + 1, "overlapping edit: last save wins, response names the version it replaced", r.j);
ok((await cat(A, "/plan.md")) === theirsL, "file holds exactly the last save");
ok((await cat(A, "/plan.md", { version: v4 + 1 })) === mineL, "the losing save is in history (read by version)");

// Safe writes are still refused.
r = await put(A, "/plan.md", "x\n", { ifVersion: v4 });
ok(r.status === 409 && r.j.errno === "ECONFLICT", "safe write (ifVersion) on a changed file is still refused", r.j);

// CRLF file: merged, CRLF kept, no mixed endings.
const crlf = lines(12).replace(/\n/g, "\r\n");
const c1 = (await put(A, "/win.txt", crlf)).j.version;
await put(A, "/win.txt", crlf.replace("line 1\r\n", "first\r\n"), { base: c1 });
r = await put(B, "/win.txt", crlf.replace("line 12\r\n", "last\r\n").replace(/\r\n/g, "\n").replace(/\n/g, "\r\n"), { base: c1 });
let w = await cat(A, "/win.txt");
ok(r.j.merged && w === crlf.replace("line 1\r\n", "first\r\n").replace("line 12\r\n", "last\r\n"), "CRLF file merged with CRLF endings", w);
// An editor that saves the same file with LF endings and one line changed still merges, and the
// result has one line ending throughout.
const cv = r.j.version;
await put(A, "/win.txt", w.replace("line 5\r\n", "five\r\n"), { base: cv });
r = await put(B, "/win.txt", w.replace(/\r\n/g, "\n").replace("line 8\n", "eight\n"), { base: cv });
w = await cat(A, "/win.txt");
ok(r.j.merged && w.includes("five") && w.includes("eight") && !/\r\n/.test(w) === /\n/.test(w) && !(w.includes("\r\n") && /[^\r]\n/.test(w)), "mixed CRLF/LF saves merge without mixed endings", w);

// Three saves at once from the same base.
const t1 = (await put(A, "/three.md", plan)).j.version;
const rs = await Promise.all([
  put(A, "/three.md", plan.replace("line 1\n", "one\n"), { base: t1 }),
  put(B, "/three.md", plan.replace("line 10\n", "ten\n"), { base: t1 }),
  put(A, "/three.md", plan.replace("line 20\n", "twenty\n"), { base: t1 }),
]);
const t = await cat(A, "/three.md");
ok(rs.every((x) => x.status === 200) && t === plan.replace("line 1\n", "one\n").replace("line 10\n", "ten\n").replace("line 20\n", "twenty\n"), "three concurrent saves all kept", { t, rs: rs.map((x) => x.j) });

// Binary file: last save wins, the other is in history.
const bin = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 3, 10, 4, 5, 6, 10]);
const b1 = (await put(A, "/pic.png", bin)).j.version;
const bA = Buffer.concat([bin, Buffer.from([7])]), bB = Buffer.concat([Buffer.from([9]), bin]);
await put(A, "/pic.png", bA, { base: b1 });
r = await put(B, "/pic.png", bB, { base: b1 });
ok(r.j.overwrote === b1 + 1 && !r.j.merged && (await d(A, "read", { path: "/pic.png" })).b.equals(bB), "binary file: last save wins", r.j);
ok((await d(A, "read", { path: "/pic.png", version: b1 + 1 })).b.equals(bA), "binary file: the other save is in history");

// Whole-file rewrite that changes one line, on a big (chunked) text file.
const big = lines(12000, (i) => `row ${i} ${"x".repeat(i % 40)}`);
const g1 = (await put(A, "/big.csv", big)).j.version;
ok(Buffer.byteLength(big) > 64 * 1024, "big text file is stored in chunks");
await put(A, "/big.csv", big.replace("row 3 xxx\n", "row 3 changed\n"), { base: g1 });
r = await put(B, "/big.csv", big.replace("row 11000 ", "row 11000 changed "), { base: g1 });
const bg = await cat(A, "/big.csv");
ok(r.j.merged && bg === big.replace("row 3 xxx\n", "row 3 changed\n").replace("row 11000 ", "row 11000 changed "), "big chunked text file merged", r.j);

// ---- history and single-file undo ----
await put(A, "/notes/a.txt", "first\n");
await put(A, "/notes/a.txt", "second\n");
await put(A, "/notes/a.txt", "third\n");
vs = (await d(A, "versions", { path: "/notes/a.txt" })).j;
ok(vs.current.version === 3 && vs.versions.length === 2 && vs.versions.every((v) => v.saved && v.ended && v.by && v.size), "versions list: current plus 2 older, with time, size and who", vs);
const firstVid = vs.versions[1].vid;
let u0 = (await usage(S)).ops;
ok((await cat(A, "/notes/a.txt", { vid: firstVid })) === "first\n", "read an old version by vid");
r = await d(A, "revert", { path: "/notes/a.txt", vid: firstVid }, { method: "POST" });
ok(r.status === 200 && r.j.version === 4 && (await cat(A, "/notes/a.txt")) === "first\n", "restore an old version: it becomes version 4", r.j);
vs = (await d(A, "versions", { path: "/notes/a.txt" })).j;
ok(vs.current.how === "restore" && vs.versions.length === 3, "restore is recorded and keeps everything", vs.current);
r = await d(A, "revert", { path: "/notes/a.txt", vid: firstVid, ifVersion: 2 }, { method: "POST" });
ok(r.status === 409, "restore with a stale ifVersion is refused", r.j);
ok((await usage(S)).ops - u0 === 5, "version reads, lists and restores each count as one operation (5 requests)", (await usage(S)).ops - u0);

await d(B, "rm", { path: "/notes/a.txt" }, { method: "POST" });
let del = (await d(A, "deleted", { path: "/" })).j;
ok(del.files.length === 1 && del.files[0].path === "/notes/a.txt" && del.files[0].byName === "agent" && del.files[0].size === 6, "recently deleted lists the file and who deleted it", del);
vs = (await d(A, "versions", { path: "/notes/a.txt" })).j;
ok(vs.current === null && vs.versions[0].deleted === true, "versions of a deleted file show the delete", vs.versions[0]);
r = await d(A, "undelete", { path: "/notes/a.txt" }, { method: "POST" });
ok(r.status === 200 && (await cat(A, "/notes/a.txt")) === "first\n", "undelete brings the file back with its last content", r.j);
ok(r.j.version === 5, "the undeleted file continues its version numbers", r.j.version);
ok((await d(A, "deleted", { path: "/" })).j.files.length === 0, "it is no longer in recently deleted");
r = await d(A, "undelete", { path: "/notes/a.txt" }, { method: "POST" });
ok(r.status === 409 && r.j.errno === "EEXIST", "undelete of an existing file is refused", r.j);
// A deleted file whose folder is gone too comes back with its folder.
await put(A, "/gone/deep/f.txt", "deep\n");
await d(A, "rm", { path: "/gone/deep/f.txt" }, { method: "POST" });
await d(A, "rmdir", { path: "/gone/deep" }, { method: "POST" });
r = await d(A, "undelete", { path: "/gone/deep/f.txt" }, { method: "POST" });
ok(r.status === 200 && (await cat(A, "/gone/deep/f.txt")) === "deep\n", "undelete recreates missing folders", r.j);
// History follows a rename.
await d(A, "mv", { path: "/notes/a.txt", to: "/notes/b.txt" }, { method: "POST" });
vs = (await d(A, "versions", { path: "/notes/b.txt" })).j;
ok(vs.versions.length >= 4, "history moves with a renamed file", vs.versions.length);
// Big file: an old version reads back, and restores.
r = await d(A, "versions", { path: "/big.csv" });
const bigV1 = r.j.versions.find((v) => v.version === g1);
ok(sha((await d(A, "read", { path: "/big.csv", vid: bigV1.vid })).b) === sha(Buffer.from(big)), "an old version of a chunked file reads back");
r = await d(A, "revert", { path: "/big.csv", vid: bigV1.vid }, { method: "POST" });
ok(r.status === 200 && (await cat(A, "/big.csv")) === big, "a chunked file restores", r.j);

// Keys: read-only can look but not restore; a folder key sees only its folder.
ok((await d(RO, "versions", { path: "/plan.md" })).status === 200, "read-only key can list versions");
ok((await d(RO, "revert", { path: "/plan.md", vid: 1 }, { method: "POST" })).status === 403, "read-only key cannot restore");
ok((await d(SC, "versions", { path: "/plan.md" })).status === 403, "folder key cannot see history outside its folder");
await put(SC, "/team/x.txt", "x\n"); await d(SC, "rm", { path: "/team/x.txt" }, { method: "POST" });
del = (await d(SC, "deleted", { path: "/" })).j;
ok(del.files.length === 1 && del.files[0].path === "/team/x.txt", "folder key's recently deleted shows only its folder", del);

// Storage: kept versions count.
const s0 = (await usage(S)).storageBytes;
await put(A, "/store.bin", Buffer.alloc(1000, 1));
await put(A, "/store.bin", Buffer.alloc(400, 2));
const s1 = (await usage(S)).storageBytes;
ok(s1 - s0 === 1400, "storage counts the current file plus the version it replaced", s1 - s0);
await d(A, "rm", { path: "/store.bin" }, { method: "POST" });
ok((await usage(S)).storageBytes === s1, "a deleted file still counts until its history expires");

// ---- cleanup (short retention on a test deployment) ----
if (DEV_KEY && RETENTION_MS && RETENTION_MS <= 600_000) {
  const dk = (op, q = {}, init = {}) => http(init.method || "GET", `/d/${drive}/${op}?` + new URLSearchParams(q), { headers: { "x-key": DEV_KEY }, ...init });
  const blob = (seed, n) => { const b = Buffer.alloc(n); let x = seed; for (let i = 0; i < n; i++) { x = (x * 1103515245 + 12345) >>> 0; b[i] = x >>> 24; } return b; };
  const old = blob(1, 300_000), mid = blob(3, 300_000), cur = blob(2, 300_000);
  await put(A, "/gc/f.bin", old);
  await put(A, "/gc/f.bin", mid);
  await put(A, "/gc/f.bin", cur);
  const chunksOf = async (version) => JSON.parse((await d(A, "read", { path: "/gc/f.bin", version })).h.get("x-meta")).chunks.map((c) => c[0]);
  const oldChunks = await chunksOf(1), midChunks = await chunksOf(2);
  ok((await d(A, "chunk", { k: midChunks[0] })).status === 200, "an old version's chunk is in R2 before cleanup");
  await put(A, "/gc/small.txt", "bye\n"); await d(A, "rm", { path: "/gc/small.txt" }, { method: "POST" });
  const before = (await usage(S)).storageBytes;
  console.log(`waiting ${Math.round(RETENTION_MS / 1000) + 20}s for the retention to pass`);
  await new Promise((res) => setTimeout(res, RETENTION_MS + 20_000));
  r = await dk("cleanup");
  ok(r.status === 200 && r.j.expired > 0, "cleanup expires old versions", r.j);
  vs = (await d(A, "versions", { path: "/gc/f.bin" })).j;
  ok(vs.current && vs.current.version === 3 && vs.versions.length === 0, "the current version is kept, older ones are gone", vs);
  ok((await d(A, "versions", { path: "/gc/small.txt" })).status === 404, "an expired deleted file is gone for good");
  ok((await cat(A, "/gc/f.bin")).length > 0 && sha((await d(A, "read", { path: "/gc/f.bin" })).b) === sha(cur), "current file still reads");
  const after = (await usage(S)).storageBytes;
  ok(after <= before - 600_000, "storage drops when history expires", { before, after });
  ok(r.j.marked >= oldChunks.length + midChunks.length, "unreferenced chunks are marked for deletion", r.j);
  // A chunk marked for deletion that an upload asks for again is kept.
  const again = blob(1, 300_000); // same bytes as the expired version
  r = await put(A, "/gc/again.bin", again);
  ok(r.status === 200, "re-uploading content whose chunks are marked dead works", r.j);
  await new Promise((res) => setTimeout(res, 45_000));
  r = await dk("cleanup");
  ok(r.status === 200, "second cleanup runs", r.j);
  ok((await d(A, "chunk", { k: midChunks[0] })).status === 404, "an expired version's chunk is gone from R2");
  ok(sha((await d(A, "read", { path: "/gc/again.bin" })).b) === sha(again), "chunks asked for during cleanup were not deleted");
  r = await dk("cleanup");
  ok(r.status === 200 && r.j.expired === 0 && r.j.deleted === 0, "cleanup again changes nothing (idempotent)", r.j);
  ok(sha((await d(A, "read", { path: "/gc/f.bin" })).b) === sha(cur) && sha((await d(A, "read", { path: "/gc/again.bin" })).b) === sha(again), "files still intact after repeated cleanup");
} else console.log("SKIP cleanup (set DEV_KEY and RETENTION_MS)");

console.log(`\n${passes} passed, ${fails} failed`);
process.exit(fails ? 1 : 0);
