// Offline check that the history cleanup (drive.js cleanup(), step 1) lets waiting requests run between
// slices instead of holding the Durable Object until every expired version is deleted.
// Usage: node worker/test/test-cleanup.mjs
import { register } from "node:module";

register("data:text/javascript," + encodeURIComponent(`
export async function resolve(s, c, next) {
  if (s === "cloudflare:workers") return { url: "data:text/javascript,export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } } export class WorkerEntrypoint { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }", shortCircuit: true };
  return next(s, c);
}`));
const { RemotessdDrive } = await import("../src/drive.js");

let fails = 0;
const ok = (c, m) => { console.log(`${c ? "PASS" : "FAIL"} ${m}`); if (!c) fails++; };

// A stand-in for the drive: versions in an array, and the few statements cleanup() runs.
const N = 3000, now = Date.now();
let versions = Array.from({ length: N }, (_, i) => ({ vid: i + 1, bytes: 10, chunks: "[]", ended: now - 2 * 86400_000 }));
const fake = {
  retention: 86400_000, grace: 86400_000, sweepDelay: 600_000, env: {}, billedTotal: 0,
  q(sql, ...a) {
    if (sql.startsWith("SELECT vid,bytes,chunks,ended")) return versions.slice(0, a[0]);
    if (sql.startsWith("SELECT MIN(vid) AS m FROM versions")) return [{ m: versions.length ? versions[0].vid : null }];
    if (sql.startsWith("DELETE FROM vrefs") || sql.startsWith("DELETE FROM packs")) return [];
    if (sql.startsWith("DELETE FROM versions WHERE vid=?")) { versions = versions.filter((v) => v.vid !== a[0]); return []; }
    if (sql.startsWith("SELECT key FROM chunks")) return [];
    throw new Error("unexpected statement: " + sql);
  },
  dropVersion: RemotessdDrive.prototype.dropVersion,
  billed(d) { this.billedTotal += d; },
  meterOf() { return 0; },
  setMeter() {},
  mark() {},
  pendingOldest() {},
  vpend: 0,
};

const seen = [];
const tick = setInterval(() => seen.push(versions.length), 0); // a request waiting for its turn
const r = await RemotessdDrive.prototype.cleanup.call(fake);
clearInterval(tick);
ok(r.expired === N && versions.length === 0, `all ${N} expired versions deleted (${r.expired})`);
ok(fake.billedTotal === -N * 10, "the freed bytes are counted once");
ok(seen.some((n) => n > 0 && n < N), "other work ran while the cleanup was part way through");

// Two cleanups at once (an alarm and a cleanup request) delete each version once.
versions = Array.from({ length: N }, (_, i) => ({ vid: i + 1, bytes: 10, chunks: "[]", ended: now - 2 * 86400_000 }));
fake.billedTotal = 0;
const [a, b] = await Promise.all([RemotessdDrive.prototype.cleanup.call(fake), RemotessdDrive.prototype.cleanup.call(fake)]);
ok(a.expired + b.expired === N && fake.billedTotal === -N * 10, `two runs together expire ${N} versions once (${a.expired} + ${b.expired})`);

// Versions inside the retention window stay.
versions = [{ vid: 1, bytes: 5, chunks: "[]", ended: now - 1000 }];
const c = await RemotessdDrive.prototype.cleanup.call(fake);
ok(c.expired === 0 && versions.length === 1, "a version inside the retention window is kept");

// Step 2, the scan for used chunks, yields between slices. A chunk that a commit starts using in a row the
// scan has already passed (while the row that used it before, not scanned yet, changes) must stay live.
async function markRun(report) {
  const K = "d/c/" + "k".repeat(64), old = now - 2 * 86400_000;
  const files = Array.from({ length: 12000 }, (_, i) => ({ i: i + 1, inline: 0, chunks: JSON.stringify([["d/c/f" + i, 10]]) }));
  files[8999].chunks = JSON.stringify([[K, 10]]);
  const chunks = [{ key: K, at: old }, ...files.map((f) => ({ key: JSON.parse(f.chunks)[0][0], at: old })), { key: "d/c/unused", at: old }];
  const marked = new Set();
  let slices = 0, keySlices = 0;
  const d = Object.assign(Object.create(RemotessdDrive.prototype), {
    retention: 86400_000, grace: 86400_000, sweepDelay: 600_000, env: {}, vpend: 0, gcScan: null,
    q(sql, ...a) {
      if (sql.startsWith("SELECT vid,bytes,chunks,ended")) return [];
      if (sql.startsWith("SELECT id AS i,inline,chunks FROM files")) { slices++; return files.filter((f) => f.i > a[0] && f.chunks !== "[]").slice(0, a[1]); }
      if (sql.startsWith("SELECT vid AS i")) return [];
      if (sql.startsWith("SELECT refs FROM vrefs")) return [];
      if (sql.startsWith("SELECT key,at FROM chunks WHERE dead=0")) { keySlices++; return chunks.filter((c) => c.key > a[0]).sort((x, y) => (x.key < y.key ? -1 : 1)).slice(0, a[1]); }
      if (sql.startsWith("UPDATE chunks SET dead=1")) { marked.add(a[1]); return []; }
      if (sql.startsWith("DELETE FROM packs") || sql.startsWith("SELECT key FROM chunks WHERE dead=1")) return [];
      throw new Error("unexpected statement: " + sql);
    },
    billed() {}, meterOf: (k) => (k === "gc" ? 1 : 0), setMeter() {}, mark() {}, pendingOldest() {},
  });
  // A commit that lands after the first slice: file 5 (scanned) now lists K, file 9000 (not scanned) no longer.
  let moved = false;
  const t = setInterval(() => { if (!moved && slices === 1) { moved = true; files[4].chunks = JSON.stringify([[K, 10]]); files[8999].chunks = "[]"; if (report) d.gcRef([K]); } }, 0);
  await d.cleanup();
  clearInterval(t);
  return { moved, slices, keySlices, marked };
}
let m = await markRun(true);
ok(m.moved && m.slices >= 3 && !m.marked.has(K0()) && m.marked.has("d/c/unused") && m.marked.size === 1, `the used-chunk scan yields (${m.slices} slices) and a chunk a commit started using meanwhile stays live`);
ok(m.keySlices >= 3, `the chunk table is read in slices of keys, not all at once (${m.keySlices} slices)`);
m = await markRun(false);
ok(m.marked.has(K0()), "without that report the same chunk would be marked (the check above is not vacuous)");
function K0() { return "d/c/" + "k".repeat(64); }

console.log(fails ? `${fails} failed` : "all passed");
process.exit(fails ? 1 : 0);
