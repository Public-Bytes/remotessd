// Drive capacity: current small files move from SQLite to R2 packs once they are cold, and everything
// still works on packed files. Runs with the deployment's dev key on a drive of its own.
// Usage: BASE=https://... DRIVE_KEY=<dev x-key> [DRIVE=capN] [N=20000] node worker/test/test-capacity.mjs
// The deployment needs a small HOT_BYTES (e.g. 200000) and OFFLOAD_DELAY_MS (e.g. 2000), and short
// CHUNK_GRACE_MS / CHUNK_SWEEP_MS so cleanup runs within the test.
// GUARD=1 runs only the soft-limit check, against a deployment with SQLITE_SOFT_MAX about 3000000.
import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";

const BASE = process.env.BASE, KEY = process.env.DRIVE_KEY;
const DRIVE = process.env.DRIVE || "cap" + Date.now().toString(36);
const N = Number(process.env.N) || 20000;
let fails = 0, passes = 0;
const ok = (c, m, extra) => { console.log(`${c ? "PASS" : "FAIL"} ${m}${extra !== undefined && !c ? "  " + JSON.stringify(extra).slice(0, 500) : ""}`); c ? passes++ : fails++; };
const info = (m) => console.log("  info: " + m);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function d(op, q = {}, { method = "GET", body, raw, headers = {} } = {}) {
  const h = { "x-key": KEY, ...headers };
  if (body !== undefined && !raw) h["content-type"] = "application/json";
  const r = await fetch(`${BASE}/d/${DRIVE}/${op}?` + new URLSearchParams(q), { method, headers: h, body: raw ? body : body !== undefined ? JSON.stringify(body) : undefined });
  const b = Buffer.from(await r.arrayBuffer());
  let j = null; try { j = JSON.parse(b.toString()); } catch {}
  return { status: r.status, j, b, h: r.headers };
}
const put = (path, data, q = {}) => d("write", { path, ...q }, { method: "POST", body: Buffer.from(data), raw: true });
const read = (path, q = {}) => d("read", { path, ...q });
const meta = (r) => JSON.parse(r.h.get("x-meta") || "{}");
const stats = async () => (await d("stats")).j;
const sha = (b) => createHash("sha256").update(b).digest("hex");
// Source-like text, different per file, 200 to 6000 bytes.
const content = (i) => {
  const n = 200 + ((i * 7919) % 5800);
  let s = `// file ${i}\n`;
  for (let k = 0; s.length < n; k++) s += `export const v${i}_${k} = "${((i + 1) * 2654435761 * (k + 1) >>> 0).toString(36)}";\n`;
  return Buffer.from(s.slice(0, n));
};
const fpath = (i) => `/repo/pkg${String(Math.floor(i / 50)).padStart(5, "0")}/f${i % 50}.js`;
async function batch(items, datas) {
  const hdr = Buffer.from(JSON.stringify({ items })), hl = Buffer.alloc(4); hl.writeUInt32BE(hdr.length);
  return d("batch", {}, { method: "POST", body: gzipSync(Buffer.concat([hl, hdr, ...datas])), raw: true, headers: { "x-gz": "1" } });
}
// Runs the alarm's work now (dev op) until the hot set is within its budget and no old version waits.
async function packed() {
  let s;
  for (let i = 0; i < 400; i++) {
    const c = (await d("cleanup", {}, { method: "POST" })).j;
    s = await stats();
    if (!c.offloadMore && s.hotBytes <= s.hotLimit && s.versionsInSqlite === 0) return s;
    if (!c.offloadMore) await sleep(1500);
  }
  return s;
}

if (process.env.GUARD) {
  // Content does not count toward the soft limit: 10 MB of small files saves fine.
  const s0 = await stats();
  info(`limit ${s0.sqliteLimit}, metadata ${s0.metadataBytes}`);
  let bad = null;
  for (let b = 0; b < 10 && !bad; b++) {
    const items = [], datas = [];
    for (let i = 0; i < 32; i++) { const x = Buffer.alloc(32_000, 97 + ((b * 32 + i) % 26)); items.push({ op: "commit", path: `/big/b${b}-${i}.txt`, f: { len: x.length } }); datas.push(x); }
    const r = await batch(items, datas);
    bad = r.j.results.find((x) => x.status !== 200);
    await packed();
  }
  const s1 = await stats();
  ok(!bad && s1.sqliteBytes + 10e6 > s1.sqliteLimit, "10 MB of small files save over a 3 MB limit: their bytes don't count", { bad, s1 });
  // Metadata does: empty files until refused.
  let refused = null, n = 0;
  for (let b = 0; b < 60 && !refused; b++) {
    const items = Array.from({ length: 500 }, (_, i) => ({ op: "commit", path: `/meta/d${b}/${String(i).padStart(4, "0")}-${"n".repeat(29)}`, f: { len: 0 } }));
    const r = await batch(items, []);
    for (const x of r.j.results) { if (x.status === 200) n++; else { refused = x; break; } }
  }
  const s2 = await stats();
  ok(refused && refused.status === 507 && refused.errno === "ENOSPC" && refused.index === true && /file index is full/.test(refused.error), `metadata trips the soft limit (after ${n} empty files)`, { refused, s2 });
  info(`at the limit: SQLite ${s2.sqliteBytes}, metadata ${s2.metadataBytes}, hot ${s2.hotBytes}`);
  ok((await read("/big/b0-0.txt")).b.equals(Buffer.alloc(32_000, 97)), "reads still work at the limit");
  console.log(`\n${passes} passed, ${fails} failed`);
  process.exit(fails ? 1 : 0);
}

// ---- files whose history and merges are checked once they are packed (written first, so coldest) ----
const lines = (n) => Array.from({ length: n }, (_, i) => `line ${i + 1}`).join("\n") + "\n";
const mp = lines(40);
const m1 = (await put("/m/merge.md", mp)).j.version;
const m2 = (await put("/m/merge.md", mp.replace("line 2\n", "line 2 top\n"), { base: m1 })).j.version;
await put("/m/ver.txt", "version one\n");
await put("/m/ver.txt", "version two\n");
await put("/m/del.txt", "bring me back\n");
await put("/m/keep.txt", "as it was\n");
await put("/m/gone.txt", "deleted after the restore point\n");
await put("/m/needle.txt", "nothing\nthe zebrafish-quokka line\nend\n");

// ---- fill: N small files through batch (1000 per request) ----
const s0 = await stats();
let t0 = Date.now(), bytes = 0;
for (let b = 0; b < N; b += 1000) {
  const items = [], datas = [];
  for (let i = b; i < Math.min(b + 1000, N); i++) { const x = content(i); items.push({ op: "commit", path: fpath(i), f: { len: x.length } }); datas.push(x); bytes += x.length; }
  const r = await batch(items, datas);
  if (r.status !== 200 || r.j.results.some((x) => x.status !== 200)) { ok(false, `batch at ${b}`, r.j); break; }
  if (b % 20000 === 0) info(`${b + items.length} files written`);
}
const s1 = await stats();
info(`${N} files, ${bytes} bytes, in ${((Date.now() - t0) / 1000).toFixed(0)} s; SQLite ${s0.sqliteBytes} -> ${s1.sqliteBytes}; rows written ${s1.rowsWritten - s0.rowsWritten} (${((s1.rowsWritten - s0.rowsWritten) / N).toFixed(1)} per file)`);
t0 = Date.now();
const s2 = await packed();
info(`packed in ${((Date.now() - t0) / 1000).toFixed(0)} s: SQLite ${s1.sqliteBytes} -> ${s2.sqliteBytes} (metadata ${s2.metadataBytes}, hot ${s2.hotBytes}); ` +
  `R2 puts ${s2.r2Puts - s1.r2Puts} (${(N / Math.max(1, s2.r2Puts - s1.r2Puts)).toFixed(0)} files per pack); rows written ${s2.rowsWritten - s1.rowsWritten} (${((s2.rowsWritten - s1.rowsWritten) / N).toFixed(1)} per file)`);
ok(s2.hotBytes <= s2.hotLimit, "the hot set is within its budget after packing", s2);
const perFile = (s2.sqliteBytes - s0.sqliteBytes) / N;
ok(perFile < 600, `SQLite holds metadata only: ${perFile.toFixed(0)} bytes per file for files of ${(bytes / N).toFixed(0)} bytes on average`, { s0: s0.sqliteBytes, s2: s2.sqliteBytes });
ok(s2.r2Puts - s1.r2Puts <= Math.ceil(bytes / 3e6) + 5, "packs are written in batches, not one R2 write per file", { puts: s2.r2Puts - s1.r2Puts });

// ---- reads of packed files ----
let s = await stats();
let r = await read(fpath(123));
let st = await stats();
ok(r.b.equals(content(123)) && meta(r).inline === true && /\/c\/[0-9a-f]{64}$/.test(meta(r).pack || "") && meta(r).chunks.length === 0, "a packed file reads back, inline to the client", meta(r));
ok(st.r2Gets - s.r2Gets === 1, `a packed read is one R2 range read (${st.r2Gets - s.r2Gets})`);
r = await read(fpath(123), { off: 10, len: 20 });
ok(r.status === 206 && r.b.equals(content(123).subarray(10, 30)), "a range of a packed file");
// Cold readmany over a packed folder.
const dir = Math.floor(N / 2 / 50), paths = Array.from({ length: 50 }, (_, i) => fpath(dir * 50 + i));
s = await stats();
r = await d("readmany", {}, { method: "POST", body: { paths } });
st = await stats();
const good = r.j.files.length === 50 && r.j.files.every((f) => { const i = dir * 50 + Number(f.path.match(/f(\d+)\.js$/)[1]); const b = Buffer.from(f.data, "base64"); return b.equals(content(i)) && f.hash === sha(b); });
ok(good, "readmany of a packed folder returns every file with the right bytes and hash", r.j.files.length);
ok(st.r2Gets - s.r2Gets <= 2, `cold readmany of 50 packed files: ${st.r2Gets - s.r2Gets} R2 request(s), ${st.r2GetBytes - s.r2GetBytes} bytes`);
info(`readmany: ${st.r2Gets - s.r2Gets} R2 GETs for 50 files; ${st.promoted - s.promoted} came back into the hot set`);
// 2000 paths spanning many folders (one request's worth, up to 4 MB).
const many = Array.from({ length: 1000 }, (_, i) => fpath((dir + 10) * 50 + i));
s = await stats();
r = await d("readmany", {}, { method: "POST", body: { paths: many } });
st = await stats();
ok(r.j.files.length > 500 && r.j.files.every((f) => Buffer.from(f.data, "base64").length > 0), `readmany of ${r.j.files.length} packed files in one request`);
info(`readmany of ${r.j.files.length} files (${r.j.files.reduce((t, f) => t + f.data.length * 0.75, 0).toFixed(0)} bytes): ${st.r2Gets - s.r2Gets} R2 GETs, ${st.r2GetBytes - s.r2GetBytes} bytes read`);
// tree with content.
const tdir = `/repo/pkg${String(dir + 5).padStart(5, "0")}`;
s = await stats();
r = await d("tree", { path: tdir, data: "1" });
st = await stats();
ok(r.j.entries.length === 50 && r.j.entries.every((e) => e.data && Buffer.from(e.data, "base64").equals(content((dir + 5) * 50 + Number(e.path.match(/f(\d+)\.js$/)[1])))), "tree with data carries the bytes of packed files");
ok(st.r2Gets - s.r2Gets <= 2, `tree with data over a packed folder: ${st.r2Gets - s.r2Gets} R2 request(s)`);
r = await d("list", { path: tdir });
ok(r.j.entries.length === 50, "list of a packed folder (bytes of packed files are left to readmany)");
r = await d("search", { path: "/m", q: "zebrafish-quokka", in: "content" });
ok(r.j.results.length === 1 && r.j.results[0].path === "/m/needle.txt" && r.j.results[0].lines[0].line === 2, "content search finds a word in a packed file", r.j);

// ---- history on packed files ----
ok(!!meta(await read("/m/merge.md")).pack && !!meta(await read("/m/merge.md", { version: m1 })).pack, "the merge file and its base are packed");
r = await put("/m/merge.md", mp.replace("line 29\n", "line 29 bottom\n"), { base: m1 });
ok(r.j.merged === true && (await read("/m/merge.md")).b.toString() === mp.replace("line 2\n", "line 2 top\n").replace("line 29\n", "line 29 bottom\n"), "a save against a packed file and a packed base merges", r.j);
let vs = (await d("versions", { path: "/m/ver.txt" })).j;
ok(vs.current.version === 2 && vs.versions.length === 1, "versions of a packed file", vs);
ok((await read("/m/ver.txt", { vid: vs.versions[0].vid })).b.toString() === "version one\n", "an old version of a packed file reads back");
r = await d("revert", { path: "/m/ver.txt", vid: vs.versions[0].vid }, { method: "POST" });
ok(r.status === 200 && (await read("/m/ver.txt")).b.toString() === "version one\n", "revert to it", r.j);
ok(!!meta(await read("/m/del.txt")).pack, "del.txt is packed");
await d("rm", { path: "/m/del.txt" }, { method: "POST" });
r = await d("undelete", { path: "/m/del.txt" }, { method: "POST" });
ok(r.status === 200 && (await read("/m/del.txt")).b.toString() === "bring me back\n", "undelete of a packed file", r.j);
await d("mv", { path: "/m/keep.txt", to: "/m/kept.txt" }, { method: "POST" });
ok((await read("/m/kept.txt")).b.toString() === "as it was\n", "a renamed packed file reads back");
await d("mv", { path: "/m/kept.txt", to: "/m/keep.txt" }, { method: "POST" });

// ---- cleanup keeps packs that files use; whole-drive restore ----
await sleep(Number(process.env.GRACE_WAIT_MS) || 8000);
await d("cleanup", {}, { method: "POST" }); await sleep(3000);
const c2 = (await d("cleanup", {}, { method: "POST" })).j;
const spot = [0, 1, Math.floor(N / 3), N - 1];
ok((await Promise.all(spot.map(async (i) => (await read(fpath(i))).b.equals(content(i))))).every(Boolean), "after cleanup every packed file still reads", c2);
ok((await read("/m/keep.txt")).b.toString() === "as it was\n" && (await read("/m/gone.txt")).b.toString() === "deleted after the restore point\n", "files to restore are packed and readable");
const tr = Date.now();
await sleep(2000);
await put("/m/keep.txt", "changed after the restore point\n");
await d("rm", { path: "/m/gone.txt" }, { method: "POST" });
r = await d("restore", { t: tr }, { method: "POST" });
ok(r.status === 200, "whole-drive restore", r.j);
await sleep(3000);
let back = null;
for (let i = 0; i < 10 && !back; i++) { const x = await read("/m/keep.txt"); if (x.status === 200) back = x; else await sleep(1000); }
ok(back && back.b.toString() === "as it was\n" && (await read("/m/gone.txt")).b.toString() === "deleted after the restore point\n" && (await read(fpath(7))).b.equals(content(7)), "after the restore, packed files read back as they were");
const sEnd = await stats();
info(`final: SQLite ${sEnd.sqliteBytes} (metadata ${sEnd.metadataBytes}, hot ${sEnd.hotBytes}), files in SQLite ${sEnd.filesInSqlite}`);
console.log(`\n${passes} passed, ${fails} failed`);
process.exit(fails ? 1 : 0);
