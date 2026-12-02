// Offline check that the history cleanup (drive.js cleanup(), step 1) lets waiting requests run between
// slices instead of holding the Durable Object until every expired version is deleted.
// Usage: node test-cleanup.mjs
import { register } from "node:module";

register("data:text/javascript," + encodeURIComponent(`
export async function resolve(s, c, next) {
  if (s === "cloudflare:workers") return { url: "data:text/javascript,export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }", shortCircuit: true };
  return next(s, c);
}`));
const { RemotessdDrive } = await import("./src/drive.js");

let fails = 0;
const ok = (c, m) => { console.log(`${c ? "PASS" : "FAIL"} ${m}`); if (!c) fails++; };

// A stand-in for the drive: versions in an array, and the few statements cleanup() runs.
const N = 3000, now = Date.now();
let versions = Array.from({ length: N }, (_, i) => ({ vid: i + 1, bytes: 10, chunks: "[]", ended: now - 2 * 86400_000 }));
const fake = {
  retention: 86400_000, grace: 86400_000, sweepDelay: 600_000, env: {}, billedTotal: 0,
  q(sql, ...a) {
    if (sql.startsWith("SELECT vid,bytes,chunks,ended FROM versions")) return versions.slice(0, a[0]);
    if (sql.startsWith("DELETE FROM versions WHERE vid=?")) { versions = versions.filter((v) => v.vid !== a[0]); return []; }
    if (sql.startsWith("SELECT key FROM chunks")) return [];
    throw new Error("unexpected statement: " + sql);
  },
  billed(d) { this.billedTotal += d; },
  meterOf() { return 0; },
  setMeter() {},
  mark() {},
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

console.log(fails ? `${fails} failed` : "all passed");
process.exit(fails ? 1 : 0);
