// File history, single-file undo, merging of concurrent saves, and the 30-day cleanup, over HTTP.
// Usage: BASE=https://... TEST_KEY=... [DEV_KEY=...] [RETENTION_MS=...] node worker/test/test-versions.mjs
// The cleanup part runs only with DEV_KEY (the deployment's dev KEY) and a short VERSION_RETENTION_MS on the
// deployment (RETENTION_MS here, at most 10 minutes); it waits for the retention to pass.
// The part on old small-file versions moved to R2 needs DEV_KEY, a short OFFLOAD_DELAY_MS (a few seconds) and
// a short PACK_WAIT_MS (e.g. 15000). The check that both packers store identical content once runs when the
// deployment has a small HOT_BYTES (e.g. 200000), so current files are packed too.
// The SQLite soft limit is checked by test-capacity.mjs (GUARD=1).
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
const dk = (op, q = {}, init = {}) => http(init.method || "GET", `/d/${drive}/${op}?` + new URLSearchParams(q), { headers: { "x-key": DEV_KEY }, ...init });
const sleep = (ms) => new Promise((res) => setTimeout(res, ms));
const blob = (seed, n) => { const b = Buffer.alloc(n); let x = seed; for (let i = 0; i < n; i++) { x = (x * 1103515245 + 12345) >>> 0; b[i] = x >>> 24; } return b; };
// Waits until the alarm has moved every old inline version out of SQLite.
const offloaded = async (x = { dk }) => { for (let i = 0; i < 40; i++) { const s = (await x.dk("stats")).j; if (s.versionsInSqlite === 0) return s; await sleep(2000); } return (await x.dk("stats")).j; };
// A drive of its own (a new account): its key and its dev-key ops.
async function fresh(tag) {
  const em = `versions-${tag}-${Date.now().toString(36)}@example.com`;
  const l = (await http("POST", "/api/auth/request", { body: { email: em }, headers: { "x-test-key": TEST_KEY } })).j.testLink;
  const s = (await http("POST", "/api/auth/verify", { body: { token: new URL(l).searchParams.get("token") } })).j.session;
  const key = (await http("POST", "/api/keys", { key: s, body: { name: tag } })).j.key;
  const dr = (await http("GET", "/api/me", { key: s })).j.drive;
  return { key, dk: (op, q = {}, init = {}) => http(init.method || "GET", `/d/${dr}/${op}?` + new URLSearchParams(q), { headers: { "x-key": DEV_KEY }, ...init }) };
}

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

// A merge the storage limit has no room for: the save itself is applied, so the answer is last save wins
// (200, overwrote), not an error for a save that took effect. The dev-only "tiny" plan has 100,000 bytes;
// three versions of a 30,000-byte file fit, the merged fourth doesn't.
if (process.env.ADMIN_KEY) {
  const em = `versions-full-${Date.now().toString(36)}@example.com`;
  const l = (await http("POST", "/api/auth/request", { body: { email: em }, headers: { "x-test-key": TEST_KEY } })).j.testLink;
  const s = (await http("POST", "/api/auth/verify", { body: { token: new URL(l).searchParams.get("token") } })).j.session;
  const p = await http("POST", "/api/admin/plan", { headers: { "x-admin-key": process.env.ADMIN_KEY }, body: { email: em, plan: "tiny" } });
  const txt = lines(600, (i) => `line ${i} `.padEnd(49, "."));
  const f1 = (await put(s, "/full.txt", txt)).j.version;
  const mineF = txt.replace("line 2 ", "line 2 by the laptop "), theirsF = txt.replace("line 590 ", "line 590 by the agent ");
  await put(s, "/full.txt", mineF, { base: f1 });
  r = await put(s, "/full.txt", theirsF, { base: f1 });
  ok(p.status === 200 && r.status === 200 && !r.j.merged && r.j.overwrote === f1 + 1 && r.j.mergeRefused === "ENOSPC", "merge refused by the storage limit: the applied save answers 200, last save wins", { plan: p.status, r: r.j });
  ok((await cat(s, "/full.txt")) === theirsF && (await cat(s, "/full.txt", { version: f1 + 1 })) === mineF, "the file holds the last save and the other is in history");
}

// Rename over a file with history: both version chains end up at one path. A version number means the
// file now at the path (its reads and a merge's base), and the replaced file's versions stay readable by vid.
{
  const a1 = lines(10), a2 = a1.replace("line 1\n", "line 1 edited\n"), a3 = a2.replace("line 10\n", "line 10 edited\n");
  for (const t of [a1, a2, a3]) await put(A, "/mv/a.txt", t);
  for (const t of ["b one\n", "b two\n"]) await put(A, "/mv/b.txt", t);
  r = await d(A, "mv", { path: "/mv/a.txt", to: "/mv/b.txt" }, { method: "POST" });
  ok(r.status === 200 && r.j.version === 3, "rename over a file keeps the moved file's version", r.j);
  ok((await cat(A, "/mv/b.txt", { version: 1 })) === a1 && (await cat(A, "/mv/b.txt", { version: 2 })) === a2, "version N of the path reads the moved file's history");
  const hv = (await d(A, "versions", { path: "/mv/b.txt" })).j.versions;
  const olds = await Promise.all(hv.map((v) => cat(A, "/mv/b.txt", { vid: v.vid })));
  ok(olds.includes("b one\n") && olds.includes("b two\n") && olds.includes(a1), "the replaced file's versions are still in the history (by vid)", olds);
  r = await put(A, "/mv/b.txt", a2.replace("line 5\n", "line 5 edited\n"), { base: 2 });
  ok(r.status === 200 && r.j.merged && (await cat(A, "/mv/b.txt")) === a3.replace("line 5\n", "line 5 edited\n"), "a save based on the moved file's old version merges against that version", r.j);
}

// x-meta is ASCII (non-ASCII as \u escapes), so a client that decodes header bytes as Latin-1, such as
// Node's fetch, still gets the file's name right.
{
  const p = "/naïve 日本 😀.txt";
  await put(A, p, "hi\n");
  const h = (await d(A, "read", { path: p })).h.get("x-meta");
  ok(/^[\x20-\x7e]*$/.test(h) && JSON.parse(h).path === p, "x-meta carries a non-ASCII name intact", h);
}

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
// Dev deployments answer with what each request cost (x-cost: 1); the month's total must include it.
const C = { headers: { "x-cost": "1" } };
const costOf = (x) => (x.j && x.j._cost) || (x.h.get("x-meta") && JSON.parse(x.h.get("x-meta"))._cost) || null;
const costs = [];
let u0 = (await usage(S)).ops;
r = await d(A, "read", { path: "/notes/a.txt", vid: firstVid }, C); costs.push(["read old", costOf(r)]);
ok(r.b.toString() === "first\n", "read an old version by vid");
r = await d(A, "revert", { path: "/notes/a.txt", vid: firstVid }, { method: "POST", ...C }); costs.push(["revert", costOf(r)]);
const rc = await d(A, "read", { path: "/notes/a.txt" }, C); costs.push(["read", costOf(rc)]);
ok(r.status === 200 && r.j.version === 4 && rc.b.toString() === "first\n", "restore an old version: it becomes version 4", r.j);
const vr = await d(A, "versions", { path: "/notes/a.txt" }, C); costs.push(["versions", costOf(vr)]);
vs = vr.j;
ok(vs.current.how === "restore" && vs.versions.length === 3, "restore is recorded and keeps everything", vs.current);
r = await d(A, "revert", { path: "/notes/a.txt", vid: firstVid, ifVersion: 2 }, { method: "POST", ...C }); costs.push(["stale revert", costOf(r)]);
ok(r.status === 409, "restore with a stale ifVersion is refused", r.j);
const vd = (await usage(S)).ops - u0, cs = Object.fromEntries(costs.map(([k, c]) => [k, c && c.ops]));
const own = costs.reduce((t, [, c]) => t + (c ? c.ops : Infinity), 0);
// Reads, the listing and a refused restore cost one operation (plus a little for rows read, or the drive's
// background work charged with them: an alarm run, or rows that packing wrote while the request waited);
// a restore adds two per SQLite row it writes. The usage counter also counts its own calls and any
// background work, so it is at least the sum.
const one = (k) => { const c = costs.find(([n]) => n === k)[1]; return cs[k] >= 1 && cs[k] < 1.5 || cs[k] >= 1 && (c.alarms > 0 || c.rowsWritten > 1); };
ok(["read old", "read", "versions", "stale revert"].every(one) && cs.revert > 3 && cs.revert < 20 && own < 30 && vd >= Math.floor(own),
  "version reads, lists and restores are metered by what they cost (5 requests)", { cs, own, vd });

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

// ---- old versions of small files move from SQLite to R2 ----
let packKey = null, packPath = null;
if (DEV_KEY) {
  ok(typeof (await usage(S)).sqliteBytes === "number", "usage reports the drive's SQLite size");
  const N = 120, SZ = 32_000; // per round: 3 files saved 40 times each, 32 KB each save
  const round = async (k) => { for (let i = 0; i < N; i++) { const r = await put(A, `/small/f${i % 3}.bin`, blob(k * 10_000 + i, SZ)); if (r.status !== 200) return r; } return null; };
  await round(0); let st = await offloaded();
  const size0 = st.sqliteBytes;
  const nv = async () => { let n = 0; for (let i = 0; i < 3; i++) n += (await d(A, "versions", { path: `/small/f${i}.bin`, limit: 1000 })).j.versions.length; return n; };
  const v0 = await nv();
  const e1 = await round(1); st = await offloaded(); const size1 = st.sqliteBytes; const v1 = await nv();
  const e2 = await round(2); st = await offloaded(); const size2 = st.sqliteBytes; const v2 = await nv();
  ok(!e1 && !e2 && v1 === v0 + N && v2 === v1 + N, "every save of a small file is kept as a version", { v0, v1, v2, e1: e1 && e1.j, e2: e2 && e2.j });
  ok(st.versionsInSqlite === 0, "the alarm moved every old version's bytes out of SQLite", st);
  const grow = Math.max(size1, size2) - size0;
  ok(grow < N * SZ * 0.15, `SQLite stays flat while versions grow (${size0} -> ${size1} -> ${size2} bytes after ${2 * N} saves of ${SZ} bytes)`, { size0, size1, size2 });
  console.log(`  info: SQLite ${size0} -> ${size1} -> ${size2} bytes; ${((size2 - size0) / (2 * N)).toFixed(0)} bytes per kept version`);
  // Metadata cost of a file: 500 empty files with 40-character paths in one batch.
  const items = Array.from({ length: 500 }, (_, i) => ({ op: "commit", path: `/meta/${String(i).padStart(4, "0")}-${"n".repeat(29)}`, f: { len: 0 } }));
  const hdr = Buffer.from(JSON.stringify({ items })), hl = Buffer.alloc(4); hl.writeUInt32BE(hdr.length);
  const fm0 = (await dk("stats")).j.sqliteBytes;
  r = await d(A, "batch", {}, { method: "POST", body: Buffer.concat([hl, hdr]), raw: true });
  const fm1 = (await dk("stats")).j.sqliteBytes;
  ok(r.status === 200 && r.j.results.every((x) => x.status === 200) && (fm1 - fm0) / 500 < 1500, "500 empty files take little SQLite each", { per: (fm1 - fm0) / 500 });
  console.log(`  info: ${((fm1 - fm0) / 500).toFixed(0)} bytes of SQLite per file (metadata, 40-character path)`);
  // Read, restore, merge and undelete of moved versions.
  let vl = (await d(A, "versions", { path: "/small/f0.bin", limit: 1000 })).j.versions;
  const oldest = vl[vl.length - 1];
  let rd = await d(A, "read", { path: "/small/f0.bin", vid: oldest.vid });
  const md = JSON.parse(rd.h.get("x-meta"));
  ok(rd.b.equals(blob(0, SZ)) && md.inline === true && /\/c\/[0-9a-f]{64}$/.test(md.pack || ""), "an old version moved to R2 reads back (inline as before)", md);
  packKey = md.pack; packPath = "/small/f0.bin";
  ok((await d(A, "chunk", { k: packKey })).status === 200, "its pack is in R2 under the drive's chunk prefix");
  r = await d(A, "revert", { path: "/small/f0.bin", vid: oldest.vid }, { method: "POST" });
  ok(r.status === 200 && r.j.inline === true && (await d(A, "read", { path: "/small/f0.bin" })).b.equals(blob(0, SZ)), "restoring a moved version brings back its bytes as an inline file", r.j);
  const mp = lines(40); // over 256 bytes: smaller old versions keep their bytes in SQLite
  const m1 = (await put(A, "/small/merge.md", mp)).j.version;
  await put(A, "/small/merge.md", mp.replace("line 2\n", "line 2 top\n"), { base: m1 });
  await offloaded();
  rd = await d(A, "read", { path: "/small/merge.md", version: m1 });
  ok(!!JSON.parse(rd.h.get("x-meta")).pack, "the merge base is in R2 now");
  r = await put(B, "/small/merge.md", mp.replace("line 29\n", "line 29 bottom\n"), { base: m1 });
  ok(r.j.merged === true && (await cat(A, "/small/merge.md")) === mp.replace("line 2\n", "line 2 top\n").replace("line 29\n", "line 29 bottom\n"), "a merge whose base was moved to R2 still merges", r.j);
  await put(A, "/small/del.txt", "keep me\n");
  await d(A, "rm", { path: "/small/del.txt" }, { method: "POST" });
  await offloaded();
  r = await d(A, "undelete", { path: "/small/del.txt" }, { method: "POST" });
  ok(r.status === 200 && (await cat(A, "/small/del.txt")) === "keep me\n", "undelete of a file whose content was moved to R2", r.j);
  // A light user's old versions wait in SQLite until PACK_MIN bytes are waiting or the oldest has waited
  // PACK_WAIT, so tiny saves don't each cost an R2 write.
  const W = await fresh("wait");
  const kb = (c) => c.repeat(1000) + "\n";
  await put(W.key, "/w.txt", kb("1")); await put(W.key, "/w.txt", kb("2")); await put(W.key, "/w.txt", kb("3"));
  let ws = (await W.dk("stats")).j;
  await sleep(Math.min(8000, ws.packWait / 2));
  ws = (await W.dk("stats")).j;
  ok(ws.versionsInSqlite === 2 && ws.r2Puts === 0, "two small old versions wait in SQLite (no pack yet)", ws);
  if (ws.packWait <= 60_000) {
    const t0 = Date.now(); ws = await offloaded(W);
    ok(ws.versionsInSqlite === 0 && ws.r2Puts === 1, `after PACK_WAIT they are packed together, in one R2 write (${Math.round((Date.now() - t0) / 1000)} s later)`, ws);
    ok((await cat(W.key, "/w.txt", { version: 1 })) === kb("1") && (await cat(W.key, "/w.txt", { version: 2 })) === kb("2"), "both read back from the pack");
  }
  // An old version of up to 256 bytes keeps its bytes in SQLite and is never packed.
  await put(W.key, "/tiny.txt", "one\n"); await put(W.key, "/tiny.txt", "two\n");
  const tv = (await d(W.key, "read", { path: "/tiny.txt", version: 1 }));
  ok(tv.b.toString() === "one\n" && !JSON.parse(tv.h.get("x-meta")).pack && (await W.dk("stats")).j.versionsInSqlite === 0, "a tiny old version stays in its row (nothing waits to be packed)");
  // Identical content is stored once: 40 files whose replaced versions are all the same bytes. On a drive of
  // its own, so R2 writes for other cold files (hot-set packing on a deployment with a small HOT_BYTES)
  // don't count here.
  const X = await fresh("dup");
  const same = blob(77, SZ);
  for (let i = 0; i < 40; i++) await put(X.key, `/dup/f${i}.bin`, same);
  st = (await X.dk("stats")).j; const putBytes0 = st.r2PutBytes;
  for (let i = 0; i < 40; i++) await put(X.key, `/dup/f${i}.bin`, `new ${i}\n`);
  st = await offloaded(X);
  ok(st.r2PutBytes - putBytes0 <= SZ, "40 identical old versions take one copy in R2", { put: st.r2PutBytes - putBytes0, st });
  const pk = new Set();
  for (let i = 0; i < 40; i++) { const v = (await d(X.key, "versions", { path: `/dup/f${i}.bin` })).j.versions[0]; const x = await d(X.key, "read", { path: `/dup/f${i}.bin`, vid: v.vid }); pk.add(JSON.parse(x.h.get("x-meta")).pack); if (i % 13 === 0) ok(x.b.equals(same), `dup file ${i}'s old version reads back`); }
  ok(pk.size === 1, "all 40 point into the same pack", [...pk]);
  // Both packers, both orders, with the drive's in-memory list of recent packs dropped in between (as after a
  // restart): content packed by one packer is found by the other. Needs hot-set packing (a small HOT_BYTES).
  if (st.hotLimit < 10e6) {
    const packOf = async (k, path, q = {}) => JSON.parse((await d(k, "read", { path, ...q })).h.get("x-meta")).pack || null;
    // The hot set is packed down to 90% of its budget, so some of the files stay; returns the packs of the
    // packed ones once at least half are.
    const waitPacked = async (k, paths) => { let p = []; for (let t = 0; t < 60; t++) { p = (await Promise.all(paths.map((x) => packOf(k, x)))).filter(Boolean); if (p.length >= paths.length / 2) return p; await sleep(2000); } return p; };
    // Current files first: 20 files of A are packed by the hot set, then a version of A is packed.
    const Y = await fresh("order1"), A1 = blob(101, SZ);
    for (let i = 0; i < 20; i++) await put(Y.key, `/o/f${i}.bin`, A1);
    const fp = await waitPacked(Y.key, Array.from({ length: 20 }, (_, i) => `/o/f${i}.bin`));
    ok(fp.length >= 10 && fp.every((x) => x === fp[0]), "hot-set packing stores identical files once", fp);
    const y0 = (await Y.dk("cleanup", { forget: 1 })).j;
    let y1 = (await Y.dk("stats")).j.r2PutBytes;
    await put(Y.key, "/o/g.bin", A1); await put(Y.key, "/o/g.bin", "other\n");
    await Y.dk("cleanup");
    const gv = (await d(Y.key, "versions", { path: "/o/g.bin" })).j.versions[0];
    const gp = await packOf(Y.key, "/o/g.bin", { vid: gv.vid });
    let y2 = (await Y.dk("stats")).j.r2PutBytes;
    ok(gp === fp[0] && y2 - y1 < 1000, "a version with the same bytes, packed after a restart, points into the hot-set pack", { gp, fp: fp[0], put: y2 - y1, y0 });
    // Versions first: 20 versions of B are packed, then 20 current files of B are packed by the hot set.
    const Z = await fresh("order2"), B1 = blob(202, SZ);
    for (let i = 0; i < 20; i++) { await put(Z.key, `/o/v${i}.bin`, B1); await put(Z.key, `/o/v${i}.bin`, `v${i}\n`); }
    await Z.dk("cleanup");
    const vp = new Set();
    for (let i = 0; i < 20; i += 7) { const v = (await d(Z.key, "versions", { path: `/o/v${i}.bin` })).j.versions[0]; vp.add(await packOf(Z.key, `/o/v${i}.bin`, { vid: v.vid })); }
    await Z.dk("cleanup", { forget: 1 });
    const z1 = (await Z.dk("stats")).j.r2PutBytes;
    for (let i = 0; i < 20; i++) await put(Z.key, `/o/c${i}.bin`, B1);
    const cp = await waitPacked(Z.key, Array.from({ length: 20 }, (_, i) => `/o/c${i}.bin`));
    const z2 = (await Z.dk("stats")).j.r2PutBytes;
    ok(vp.size === 1 && cp.length >= 10 && cp.every((x) => x === [...vp][0]), "current files with the bytes of a packed version, packed after a restart, point into the version pack", { vp: [...vp], cp });
    ok(z2 - z1 < 1000, "and add no copy to R2", { put: z2 - z1 });
    ok((await d(Z.key, "readmany", {}, { method: "POST", body: { paths: ["/o/c0.bin", "/o/c19.bin"] } })).status === 200 && (await d(Z.key, "read", { path: "/o/c0.bin" })).b.equals(B1), "the packed current files read back");
  } else console.log("SKIP dedupe across packers (needs a small HOT_BYTES)");
} else console.log("SKIP moving old versions to R2 (set DEV_KEY)");

// ---- cleanup (short retention on a test deployment) ----
if (DEV_KEY && RETENTION_MS && RETENTION_MS <= 600_000) {
  const old = blob(1, 300_000), mid = blob(3, 300_000), cur = blob(2, 300_000);
  // read's x-meta header no longer lists chunks, so take each version's chunk keys from stat while it is current
  const chunksOf = async () => (await d(A, "stat", { path: "/gc/f.bin" })).j.chunks.map((c) => c[0]);
  await put(A, "/gc/f.bin", old);
  const oldChunks = await chunksOf();
  await put(A, "/gc/f.bin", mid);
  const midChunks = await chunksOf();
  await put(A, "/gc/f.bin", cur);
  ok((await d(A, "chunk", { k: midChunks[0] })).status === 200, "an old version's chunk is in R2 before cleanup");
  await put(A, "/gc/small.txt", "bye\n"); await d(A, "rm", { path: "/gc/small.txt" }, { method: "POST" });
  const before = (await usage(S)).storageBytes;
  // The waits below are sized from RETENTION_MS, so it has to be the deployment's VERSION_RETENTION_MS.
  const ret = (await dk("stats")).j.retention;
  ok(ret === RETENTION_MS, `the deployment keeps history for RETENTION_MS (${RETENTION_MS} ms)`, { deployment: ret });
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
  if (packKey) {
    // The current content of packPath is that pack's first version (restored above). When the drive moved
    // the current file to R2 as well, it points into the same pack, which then has to stay.
    const curPack = JSON.parse((await d(A, "read", { path: packPath })).h.get("x-meta")).pack;
    const gone = (await d(A, "chunk", { k: packKey })).status === 404;
    ok(curPack === packKey ? !gone : gone, curPack === packKey ? "a pack still used by a current file is kept" : "a pack of expired small-file versions is gone from R2", { curPack, packKey });
    vs = (await d(A, "versions", { path: packPath })).j;
    ok(vs.current && vs.versions.length === 0 && (await d(A, "read", { path: packPath })).b.equals(blob(0, 32_000)), "the small file's current content is kept, its old versions are gone", vs);
    const s = await offloaded();
    ok(s.versionsInSqlite === 0, "nothing left waiting in SQLite", s);
  }
} else console.log("SKIP cleanup (set DEV_KEY and RETENTION_MS)");

console.log(`\n${passes} passed, ${fails} failed`);
process.exit(fails ? 1 : 0);
