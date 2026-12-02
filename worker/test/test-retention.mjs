// Offline check of the retention purge (ops.js purgeExpired): deletion records older than 365 days and sign-in
// links and agent sign-ups more than a day past expiry are removed; newer rows stay.
// Usage: node worker/test/test-retention.mjs
import { register } from "node:module";
import { readFileSync, readdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

register("data:text/javascript," + encodeURIComponent(`
export async function resolve(s, c, next) {
  if (s === "cloudflare:workers") return { url: "data:text/javascript,export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } } export class WorkerEntrypoint { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }", shortCircuit: true };
  return next(s, c);
}
export async function load(url, c, next) {
  if (url.endsWith(".txt")) {
    const { readFileSync } = await import("node:fs");
    return { format: "module", source: "export default " + JSON.stringify(readFileSync(new URL(url), "utf8")), shortCircuit: true };
  }
  return next(url, c);
}`));
const { purgeExpired } = await import("../src/ops.js");

let fails = 0;
const ok = (c, m) => { console.log(`${c ? "PASS" : "FAIL"} ${m}`); if (!c) fails++; };

// A D1 stand-in over node:sqlite with the real migrations.
const sql = new DatabaseSync(":memory:");
const dir = new URL("../migrations-accounts/", import.meta.url);
for (const f of readdirSync(dir).sort()) sql.exec(readFileSync(new URL(f, dir), "utf8"));
const stmt = (q, a = []) => ({ bind: (...b) => stmt(q, b), run: async () => ({ meta: { changes: Number(sql.prepare(q).run(...a).changes) } }) });
const DB = { prepare: (q) => stmt(q), batch: async (list) => Promise.all(list.map((s) => s.run())) };

const now = Date.now(), day = 86400_000;
const del = sql.prepare("INSERT INTO deletions(drive,account,email_id,requested,finished) VALUES(?,?,?,?,?)");
del.run("d_old", "a1", "h1", now - 400 * day, now - 400 * day + 60_000);
del.run("d_edge", "a2", "h2", now - 364 * day, now - 364 * day + 60_000);
del.run("d_new", "a3", "h3", now - 10 * day, now - 10 * day + 60_000);
del.run("d_unfinished_old", "a4", "h4", now - 366 * day, null);
const link = sql.prepare("INSERT INTO links(hash,email,expires,used,created) VALUES(?,?,?,0,?)");
link.run("l_old", "a@example.com", now - 2 * day, now - 2 * day - 900_000);
link.run("l_live", "b@example.com", now + 900_000, now);
const join = sql.prepare("INSERT INTO joins(id,email,agent,code,link_hash,poll_hash,created,expires) VALUES(?,?,?,?,?,?,?,?)");
join.run("j_old", "a@example.com", "agent", "ABCD", "lh1", "ph1", now - 3 * day, now - 3 * day + 900_000);
join.run("j_live", "b@example.com", "agent", "EFGH", "lh2", "ph2", now, now + 900_000);

const r = await purgeExpired({ DB }, now);
const ids = (t, c) => sql.prepare(`SELECT ${c} AS id FROM ${t} ORDER BY ${c}`).all().map((x) => x.id).join(",");
ok(r.deletions === 2 && ids("deletions", "drive") === "d_edge,d_new", `deletion records older than 365 days removed (${ids("deletions", "drive")})`);
ok(r.links === 1 && ids("links", "hash") === "l_live", "expired sign-in links removed, live one kept");
ok(r.joins === 1 && ids("joins", "id") === "j_live", "expired agent sign-ups removed, live one kept");
const again = await purgeExpired({ DB }, now);
ok(again.deletions === 0 && again.links === 0 && again.joins === 0, "a second run removes nothing");

if (fails) { console.log(`${fails} failed`); process.exit(1); }
console.log("all retention checks passed");
