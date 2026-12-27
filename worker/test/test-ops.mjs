// Checks of the mount's drive operations behind accounts: metering of batch, tree and readmany;
// where is internal; read-only and folder-scope cover batch, tree, readmany, mknod, chunk and write;
// big API writes are split on the server; chunk lists are [key, size] and commits check their chunks.
// Usage: BASE=https://... TEST_KEY=... node worker/test/test-ops.mjs
import { createHash, randomBytes } from "node:crypto";
import { gzipSync } from "node:zlib";

const BASE = process.env.BASE, TEST_KEY = process.env.TEST_KEY;
let fails = 0, passes = 0;
const ok = (c, m, extra) => { console.log(`${c ? "PASS" : "FAIL"} ${m}${extra !== undefined ? "  " + JSON.stringify(extra).slice(0, 300) : ""}`); c ? passes++ : fails++; };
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
const ops = async (s) => (await http("GET", "/api/usage", { key: s })).j.ops;
function batchBody(items, datas) {
  const hj = Buffer.from(JSON.stringify({ items }));
  const hl = Buffer.alloc(4); hl.writeUInt32BE(hj.length);
  return Buffer.concat([hl, hj, ...datas]);
}

// Sign in a fresh account (TEST_KEY returns the link instead of emailing it).
const email = `ops-${Date.now().toString(36)}@example.com`;
const link = (await http("POST", "/api/auth/request", { body: { email }, headers: { "x-test-key": TEST_KEY } })).j.testLink;
const S = (await http("POST", "/api/auth/verify", { body: { token: new URL(link).searchParams.get("token") } })).j.session;
ok(/^rssd_/.test(S), "signed in a fresh account");
const mk = async (body) => (await http("POST", "/api/keys", { key: S, body })).j.key;
const RW = await mk({ name: "rw" }), RO = await mk({ name: "ro", readOnly: true }), SC = await mk({ name: "scoped", folder: "/proj/a" });

// Metering
let u0 = await ops(S);
const datas = [Buffer.from("one\n"), Buffer.from("two two\n"), Buffer.from("three\n")];
const items = [{ op: "mkdir", path: "/proj" }, { op: "mkdir", path: "/proj/a" }, { op: "mkdir", path: "/other" },
  ...datas.map((x, i) => ({ op: "commit", path: `/proj/a/f${i}.txt`, f: { len: x.length } })), { op: "commit", path: "/other/secret.txt", f: { len: 3 } }];
let r = await d(RW, "batch", {}, { method: "POST", body: batchBody(items, [...datas, Buffer.from("sss")]), raw: true });
let u1 = await ops(S);
ok(r.status === 200 && r.j.results.every((x) => x.status === 200), "batch of 7 items applied", r.j && r.j.results.map((x) => x.status));
// Deltas of usage include the usage call itself (1) and fractions rounded up (docs/billing.md).
ok(u1 - u0 > items.length * 5, `batch with ${items.length} items counts what they write (more than ${items.length * 5})`, { delta: u1 - u0 });
r = await d(RW, "tree", { path: "/" });
let u2 = await ops(S);
// Plus 2 when the restore point recorded after the batch is charged in this window.
ok(r.status === 200 && r.j.entries.length === 7 && u2 - u1 >= 2 && u2 - u1 <= 5, "tree of the drive = about 1 operation", { n: r.j && r.j.entries.length, delta: u2 - u1 });
r = await d(RW, "readmany", {}, { method: "POST", body: { paths: ["/proj/a/f0.txt", "/proj/a/f1.txt", "/proj/a/f2.txt"] } });
let u3 = await ops(S);
ok(r.status === 200 && r.j.files.length === 3 && u3 - u2 >= 2 && u3 - u2 <= 3, "readmany of 3 files = about 1 operation", { n: r.j && r.j.files.length, delta: u3 - u2 });

// where is internal
for (const [n, k] of [["session", S], ["agent", RW], ["read-only", RO], ["scoped", SC]]) {
  r = await d(k, "where");
  ok(r.status === 403, `where refused for a ${n} key`, r.status);
}

// Read-only key
r = await d(RO, "batch", {}, { method: "POST", body: batchBody([{ op: "mkdir", path: "/ro-x" }], []), raw: true });
ok(r.status === 403 && r.j.errno === "EROFS", "read-only: batch refused", r.j);
r = await d(RO, "mknod", { path: "/ro-fifo", kind: "p" }, { method: "POST" });
ok(r.status === 403 && r.j.errno === "EROFS", "read-only: mknod refused", r.j);
r = await d(RO, "chunk", {}, { method: "PUT", body: randomBytes(1000), raw: true });
ok(r.status === 403 && r.j.errno === "EROFS", "read-only: chunk upload refused", r.j);
r = await d(RO, "write", { path: "/ro.txt" }, { method: "POST", body: "x", raw: true });
ok(r.status === 403 && r.j.errno === "EROFS", "read-only: small write refused", r.j);
r = await d(RO, "write", { path: "/ro-big.bin" }, { method: "POST", body: randomBytes(300_000), raw: true });
ok(r.status === 403 && r.j.errno === "EROFS", "read-only: big write refused", r.j);
r = await d(RO, "tree", { path: "/" });
ok(r.status === 200, "read-only: tree works");

// Folder-scoped key (/proj/a)
r = await d(SC, "batch", {}, { method: "POST", body: batchBody([{ op: "commit", path: "/proj/a/ok.txt", f: { len: 1 } }, { op: "commit", path: "/other/x.txt", f: { len: 1 } }], [Buffer.from("a"), Buffer.from("b")]), raw: true });
ok(r.status === 403 && r.j.errno === "EACCES", "scoped: batch with one item outside the folder refused (whole batch)", r.j);
ok((await d(S, "stat", { path: "/proj/a/ok.txt" })).status === 404, "scoped: nothing of the refused batch was applied");
r = await d(SC, "batch", {}, { method: "POST", body: batchBody([{ op: "commit", path: "/proj/a/ok.txt", f: { len: 1 } }], [Buffer.from("a")]), raw: true });
ok(r.status === 200 && r.j.results[0].status === 200, "scoped: batch inside the folder works");
r = await d(SC, "tree", { path: "/other" });
ok(r.status === 403, "scoped: tree outside the folder refused", r.status);
r = await d(SC, "readmany", {}, { method: "POST", body: { paths: ["/proj/a/f0.txt", "/other/secret.txt"] } });
ok(r.status === 403, "scoped: readmany with a path outside refused", r.status);
r = await d(SC, "mknod", { path: "/other/fifo", kind: "p" }, { method: "POST" });
ok(r.status === 403, "scoped: mknod outside refused", r.status);
r = await d(SC, "mknod", { path: "/proj/a/fifo", kind: "p" }, { method: "POST" });
ok(r.status === 200 && r.j.kind === "p", "scoped: mknod inside works", r.j);
r = await d(SC, "tree", { path: "/" });
const paths = r.j ? r.j.entries.map((e) => e.path).sort() : [];
ok(r.status === 200 && paths.every((p) => p === "/proj" || p === "/proj/a" || p.startsWith("/proj/a/")) && paths.includes("/proj/a/f0.txt") && !paths.includes("/other"),
  "scoped: tree of / shows only the way down and the folder's contents", paths);

// Big API write: split on the server with content-defined chunks; reads back identical.
const big = randomBytes(5 * 1024 * 1024 + 777);
u0 = await ops(S);
r = await d(RW, "write", { path: "/big/b.bin" }, { method: "POST", body: big, raw: true });
u1 = await ops(S);
const sizes = r.j && r.j.chunks ? r.j.chunks.map((c) => c[1]) : [];
ok(r.status === 200 && sizes.length >= 2 && sizes.reduce((a, b) => a + b, 0) === big.length && sizes.every((n) => n <= 4 * 1024 * 1024), "5 MB write split on the server into [key, size] chunks", sizes);
ok(u1 - u0 >= 1 + 10 * sizes.length, "the big write counts 10 per chunk stored in R2", { delta: u1 - u0 });
r = await d(RW, "read", { path: "/big/b.bin" });
ok(r.status === 200 && r.b.equals(big), "big file reads back identical");
const edge = sizes[0];
r = await d(RW, "read", { path: "/big/b.bin" }, { headers: { range: `bytes=${edge - 100}-${edge + 99}` } });
ok(r.status === 206 && r.b.equals(big.subarray(edge - 100, edge + 100)), "range read across a chunk boundary", { status: r.status, len: r.b.length });
// Same content again: nothing new to store in R2.
u0 = await ops(S);
r = await d(RW, "write", { path: "/big/b2.bin" }, { method: "POST", body: big, raw: true });
const again = (await ops(S)) - u0;
ok(r.status === 200 && again < 10 * sizes.length, "writing the same 5 MB again stores nothing in R2: no 10 per chunk", { delta: again });

// Chunk upload + commit with a [key, size] list; a commit naming an unknown chunk is refused.
const p1 = randomBytes(300_000), p2 = randomBytes(200_000);
const k1 = (await d(RW, "chunk", {}, { method: "PUT", body: p1, raw: true })).j, k2 = (await d(RW, "chunk", {}, { method: "PUT", body: p2, raw: true })).j;
r = await d(RW, "commit", { path: "/c/joined.bin" }, { method: "POST", body: { size: p1.length + p2.length, chunks: [[k1.key, k1.size], [k2.key, k2.size]] } });
ok(r.status === 200, "commit of two uploaded chunks as [key, size]", r.j);
r = await d(RW, "read", { path: "/c/joined.bin" });
ok(r.b.equals(Buffer.concat([p1, p2])), "joined file reads back identical");
const fake = k1.key.replace(/\/c\/.*/, "/c/" + createHash("sha256").update("never uploaded").digest("hex"));
r = await d(RW, "commit", { path: "/c/bad.bin" }, { method: "POST", body: { size: 10, chunks: [[fake, 10]] } });
ok(r.status === 409 && r.j.errno === "EMISSING" && r.j.missing.includes(fake), "commit naming a chunk never uploaded: 409 EMISSING", r.j);
r = await d(RW, "commit", { path: "/c/bad2.bin" }, { method: "POST", body: { size: 5, chunks: [[k1.key, k1.size]] } });
ok(r.status === 400, "commit whose sizes don't add up: 400", r.j);
r = await d(RW, "commit", { path: "/c/old.bin" }, { method: "POST", body: { size: p1.length, chunks: [k1.key] } });
ok(r.status === 400, "old plain-key chunk list refused", r.status);

// A gzip body is refused once it inflates past the limit of its request (a chunk is at most 4 MiB), and a small one is accepted.
const gz = (b) => ({ method: "PUT", body: gzipSync(b), raw: true, headers: { "x-gz": "1" } });
r = await d(RW, "chunk", {}, gz(Buffer.alloc(20 * 1024 * 1024)));
ok(r.status === 413, "a 20 MB body that gzips to a few KB is refused for a chunk: 413", { status: r.status, j: r.j });
r = await d(RW, "chunk", {}, gz(randomBytes(3000)));
ok(r.status === 200, "a small gzip chunk is accepted", r.j);

console.log(fails ? `${passes} passed, ${fails} FAILED` : `${passes}/${passes} passed`);
process.exit(fails ? 1 : 0);
