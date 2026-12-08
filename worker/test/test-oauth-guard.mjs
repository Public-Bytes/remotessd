// The per-network limit on new accounts made through Google or GitHub (oauthGuard in src/email.js), on the real
// D1 migrations over node:sqlite.
import assert from "node:assert/strict";
import { register } from "node:module";
import { readFileSync, readdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
register("data:text/javascript," + encodeURIComponent(`
export async function resolve(s, c, next) {
  if (s === "cloudflare:workers") return { url: "data:text/javascript,export class DurableObject {} export class WorkerEntrypoint {}", shortCircuit: true };
  return next(s, c);
}`));
const { oauthGuard, emailGuard } = await import("../src/email.js");

const sql = new DatabaseSync(":memory:");
const dir = new URL("../migrations-accounts/", import.meta.url);
for (const f of readdirSync(dir).sort()) sql.exec(readFileSync(new URL(f, dir), "utf8"));
const stmt = (q, a = []) => ({ bind: (...b) => stmt(q, b), first: async () => sql.prepare(q).get(...a) ?? null,
  run: async () => ({ meta: { changes: Number(sql.prepare(q).run(...a).changes) } }) });
const DB = { prepare: (q) => stmt(q) };
const req = (ip) => new Request("https://app.example/api/auth/google/callback", { headers: { "cf-connecting-ip": ip } });
const env = { DB, NEW_OAUTH_PER_IP_HOURLY: "3", NEW_EMAIL_PER_IP_HOURLY: "3" };
const add = async (email, ip) => {
  const g = await oauthGuard(env, req(ip), email);
  if (g.status) return g;
  sql.prepare("INSERT INTO links(hash,email,expires,used,created,new_addr,ip_hash) VALUES(?,?,?,0,?,?,?)")
    .run(email + ip + Math.random(), email, Date.now() + 9e5, Date.now(), g.isNew ? 2 : 3, g.ipHash);
  return g;
};

for (let i = 0; i < 3; i++) assert.equal((await add(`n${i}@example.com`, "1.1.1.1")).isNew, true);
const r = await add("n3@example.com", "1.1.1.1");
assert.equal(r.status, 429); assert.equal(r.errno, "ERATE"); assert.match(r.error, /too many new accounts/);
console.log("PASS a network that made the limit of new accounts in an hour is refused");

assert.equal((await add("other@example.com", "2.2.2.2")).isNew, true);
console.log("PASS another network is not affected");

sql.prepare("INSERT INTO accounts(id,email,drive,plan,seats,created) VALUES('a1','old@example.com','d1','free',1,0)").run();
const o = await add("old@example.com", "1.1.1.1");
assert.equal(o.isNew, false); assert.equal(o.status, undefined);
console.log("PASS someone who already has an account is never limited");

const e = await emailGuard(env, req("1.1.1.1"), "mail@example.com", "links");
assert.equal(e.status, undefined); assert.equal(e.isNew, true);
console.log("PASS Google and GitHub sign-ups don't use up the email limits for that network");

assert.equal((await oauthGuard({ ...env, NEW_OAUTH_PER_IP_HOURLY: "0" }, req("1.1.1.1"), "n9@example.com")).isNew, true);
console.log("PASS NEW_OAUTH_PER_IP_HOURLY=0 turns the limit off");

// Google and GitHub sign-ins on an existing account (new_addr 3) are not emails sent, so they never lock out email sign-in.
const insertLink = (email, na) => sql.prepare("INSERT INTO links(hash,email,expires,used,created,new_addr,ip_hash) VALUES(?,?,?,0,?,?,?)")
  .run(Math.random() + email, email, Date.now() + 9e5, Date.now(), na, "h");
for (let i = 0; i < 7; i++) await add("old@example.com", "3.3.3.3");
const ok = await emailGuard(env, req("3.3.3.3"), "old@example.com", "links");
assert.equal(ok.status, undefined);
console.log("PASS 7 Google sign-ins on an existing account don't block an emailed code");

for (let i = 0; i < 5; i++) insertLink("sent@example.com", 0);
const capped = await emailGuard(env, req("4.4.4.4"), "sent@example.com", "links");
assert.equal(capped.status, 429); assert.match(capped.error, /too many emails.*or sign in with Google or GitHub/);
console.log("PASS 5 emailed codes still reach the daily limit");
