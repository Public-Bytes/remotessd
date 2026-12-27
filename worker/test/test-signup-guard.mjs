// Offline checks of the sign-up guard (src/email.js emailGuard, sign-in links in src/app.js, agent sign-ups
// in src/join.js), run through the Worker's entry point (src/ops.js) with D1 over node:sqlite:
// - addresses with an account never need Turnstile and never count toward the new-address limits
// - new addresses need a Turnstile token that siteverify accepts; siteverify unreachable fails closed
// - per-network cap on emails to new addresses (links and agent sign-ups together), with the wait in the message
// - NEW_EMAIL_HOURLY counts only new addresses
// - the client IP header is believed only through the McpBinding entrypoint
// - Email Sending quota errors and an overloaded D1 answer 503 with Retry-After, not "internal error"
// - sign-in requests don't delete expired rows (the cron does)
// Usage: node worker/test/test-signup-guard.mjs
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
const ops = await import("../src/ops.js");
const worker = ops.default;

let fails = 0;
const ok = (c, m) => { console.log(`${c ? "PASS" : "FAIL"} ${m}`); if (!c) fails++; };

// Worker logs (emails in log mode, structured events) are kept out of the test output.
const logs = [];
const realLog = console.log;
console.log = (...a) => logs.push(a.join(" "));
const say = (...a) => realLog(...a);
const okq = (c, m) => { say(`${c ? "PASS" : "FAIL"} ${m}`); if (!c) fails++; };

// A D1 stand-in over node:sqlite with the real migrations. `fail` makes every query throw that error.
const sql = new DatabaseSync(":memory:");
const dir = new URL("../migrations-accounts/", import.meta.url);
for (const f of readdirSync(dir).sort()) sql.exec(readFileSync(new URL(f, dir), "utf8"));
const seen = [];
let fail = null;
const stmt = (q, a = []) => ({
  bind: (...b) => stmt(q, b),
  first: async () => { if (fail) throw new Error(fail); seen.push(q); return sql.prepare(q).get(...a) ?? null; },
  run: async () => { if (fail) throw new Error(fail); seen.push(q); return { meta: { changes: Number(sql.prepare(q).run(...a).changes) } }; },
  all: async () => { if (fail) throw new Error(fail); seen.push(q); return { results: sql.prepare(q).all(...a) }; },
});
const DB = { prepare: (q) => stmt(q), batch: async (list) => Promise.all(list.map((s) => s.run())) };

// siteverify stand-in: tokens "pass" succeed, anything else fails; `siteverifyDown` makes it unreachable.
let siteverifyDown = false, siteverifyCalls = 0;
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, init) => {
  if (String(url).startsWith("https://challenges.cloudflare.com/turnstile/v0/siteverify")) {
    siteverifyCalls++;
    if (siteverifyDown) throw new TypeError("network error");
    const token = init.body.get("response");
    return Response.json(token === "pass" ? { success: true } : { success: false, "error-codes": ["invalid-input-response"] });
  }
  return realFetch(url, init);
};

const baseEnv = { DB, EMAIL_MODE: "log", NEW_EMAIL_HOURLY: "500", NEW_EMAIL_PER_IP_HOURLY: "3", TURNSTILE_SECRET: "test-secret", TURNSTILE_SITEKEY: "test-sitekey" };
const ctx = { waitUntil() {}, passThroughOnException() {} };
const post = (path, body, { ip = "198.51.100.1", headers = {} } = {}) => new Request("https://app.example.com" + path, {
  method: "POST", headers: { "content-type": "application/json", ...(ip ? { "cf-connecting-ip": ip } : {}), ...headers }, body: JSON.stringify(body) });
const call = async (req, env = baseEnv) => { const r = await worker.fetch(req, env, ctx); let j = {}; try { j = await r.clone().json(); } catch {} return { status: r.status, j, h: r.headers }; };
const signin = (email, captcha, opts, env) => call(post("/api/auth/request", { email, captcha }, opts), env);
const join = (email, opts, env) => call(post("/api/join", { email, agent: "Test agent" }, opts), env);
const reset = () => sql.exec("DELETE FROM links; DELETE FROM joins; DELETE FROM signup_counts;");
const now = Date.now();
sql.prepare("INSERT INTO accounts(id,email,drive,plan,seats,created) VALUES(?,?,?,'free',1,?)").run("a1", "old@example.com", "d".repeat(20), now);

// ---- config
{
  const r = await call(new Request("https://app.example.com/api/config"));
  okq(r.j.turnstileSiteKey === "test-sitekey", "/api/config gives the Turnstile sitekey when a secret is set");
  const r2 = await call(new Request("https://app.example.com/api/config"), { ...baseEnv, TURNSTILE_SECRET: "" });
  okq(r2.j.turnstileSiteKey === null, "/api/config gives no sitekey when the check is off");
}

// ---- Turnstile
reset();
{
  siteverifyCalls = 0;
  let r = await signin("old@example.com");
  okq(r.status === 200 && siteverifyCalls === 0, "existing account signs in without a token, siteverify not called");
  r = await signin("old@example.com", "garbage");
  okq(r.status === 200 && siteverifyCalls === 0, "existing account with a bad token still signs in");
  r = await signin("new1@example.com");
  okq(r.status === 400 && r.j.errno === "ECAPTCHA", "new address without a token: 400 ECAPTCHA");
  r = await signin("new1@example.com", "garbage");
  okq(r.status === 400 && r.j.errno === "ECAPTCHA" && siteverifyCalls === 1, "new address with a failing token: 400 ECAPTCHA");
  r = await signin("new1@example.com", "pass");
  okq(r.status === 200, "new address with a passing token: link sent");
  siteverifyDown = true;
  r = await signin("new2@example.com", "pass", { ip: "198.51.100.9" });
  okq(r.status === 503 && r.j.errno === "EUNAVAIL" && r.h.get("retry-after") && /try again/.test(r.j.error), "siteverify unreachable: new address refused with 503 and a retry message");
  r = await signin("old@example.com", "pass", { ip: "198.51.100.9" });
  okq(r.status === 200, "siteverify unreachable: existing account still signs in");
  siteverifyDown = false;
  r = await signin("new3@example.com", undefined, {}, { ...baseEnv, TURNSTILE_SECRET: "" });
  okq(r.status === 200, "no TURNSTILE_SECRET: no check");
  const row = sql.prepare("SELECT new_addr, ip_hash FROM links WHERE email='new1@example.com'").get();
  const oldRow = sql.prepare("SELECT new_addr FROM links WHERE email='old@example.com' LIMIT 1").get();
  okq(row.new_addr === 1 && /^[0-9a-f]{64}$/.test(row.ip_hash) && oldRow.new_addr === 0, "links rows mark new addresses and store only an IP hash");
}

// ---- per-network cap on new addresses
reset();
{
  const ip = "203.0.113.5";
  for (let i = 1; i <= 3; i++) {
    const r = await signin(`cap${i}@example.com`, "pass", { ip });
    if (r.status !== 200) okq(false, `new address ${i} from one network: ${r.status} ${r.j.error}`);
  }
  let r = await signin("cap4@example.com", "pass", { ip });
  okq(r.status === 429 && /this network/.test(r.j.error) && /about (59|60) minutes/.test(r.j.error) && Number(r.h.get("retry-after")) > 3500,
    `4th new address from one network: 429 with the wait (${r.j.error})`);
  r = await join("cap5@example.com", { ip });
  okq(r.status === 429 && /this network/.test(r.j.error), "the cap covers agent sign-ups from the same network too");
  r = await signin("old@example.com", undefined, { ip });
  okq(r.status === 200, "existing account from a capped network still signs in");
  r = await signin("cap6@example.com", "pass", { ip: "203.0.113.6" });
  okq(r.status === 200, "another network is not affected");
  // Rows older than an hour no longer count.
  sql.prepare("UPDATE links SET created=created-3601000 WHERE email LIKE 'cap%'").run();
  r = await signin("cap7@example.com", "pass", { ip });
  okq(r.status === 200, "after an hour the network may sign up again");
}

// ---- agent sign-ups: no Turnstile, per-network cap applies
reset();
{
  siteverifyCalls = 0;
  const ip = "203.0.113.20";
  let r;
  for (let i = 1; i <= 3; i++) r = await join(`agent${i}@example.com`, { ip });
  okq(r.status === 200 && r.j.join_id && siteverifyCalls === 0, "agent sign-up for a new address needs no Turnstile");
  r = await join("agent4@example.com", { ip });
  okq(r.status === 429 && /this network/.test(r.j.error) && r.j.retry_after > 3500, "4th agent sign-up for a new address from one network: 429");
  r = await join("old@example.com", { ip });
  okq(r.status === 200, "agent sign-up for an existing account is not capped");
  okq(sql.prepare("SELECT new_addr FROM joins WHERE email='old@example.com'").get().new_addr === 0, "joins rows mark existing accounts as not new");
}

// ---- NEW_EMAIL_HOURLY counts only new addresses
reset();
{
  const env = { ...baseEnv, NEW_EMAIL_HOURLY: "2", NEW_EMAIL_PER_IP_HOURLY: "0" };
  for (let i = 0; i < 4; i++) await signin("old@example.com", undefined, { ip: `192.0.2.${i}` }, env);
  let r = await signin("b1@example.com", "pass", { ip: "192.0.2.10" }, env);
  okq(r.status === 200, "existing accounts' sign-ins don't use up the hourly budget");
  r = await signin("b2@example.com", "pass", { ip: "192.0.2.11" }, env);
  okq(r.status === 200, "second new address within the budget");
  r = await signin("b3@example.com", "pass", { ip: "192.0.2.12" }, env);
  okq(r.status === 429 && /sign-ups are busy/.test(r.j.error) && /minute|hour/.test(r.j.error) && r.h.get("retry-after"),
    `budget spent: 429 with the wait (${r.j.error})`);
  r = await signin("old@example.com", undefined, { ip: "192.0.2.13" }, env);
  okq(r.status === 200, "budget spent: existing account still signs in");
  r = await join("b4@example.com", { ip: "192.0.2.14" }, env);
  okq(r.status === 200, "agent sign-ups have their own hourly budget");
}

// ---- EMAIL_RL (all emails per network) still applies to everyone
reset();
{
  const hits = {};
  const EMAIL_RL = { limit: async ({ key }) => ({ success: (hits[key] = (hits[key] || 0) + 1) <= 20 }) };
  let last;
  const env = { ...baseEnv, EMAIL_RL, NEW_EMAIL_PER_IP_HOURLY: "0", TURNSTILE_SECRET: "" };
  for (let i = 0; i < 21; i++) last = await signin(`rl${i}@example.com`, undefined, { ip: "192.0.2.50" }, env);
  okq(last.status === 429 && /too many emails requested from this network/.test(last.j.error) && Object.keys(hits).includes("email:192.0.2.50"), "EMAIL_RL: 21st email in a minute from one network is refused");
}

// ---- client IP over the MCP service binding
reset();
{
  const hits = [];
  const EMAIL_RL = { limit: async ({ key }) => { hits.push(key); return { success: true }; } };
  const env = { ...baseEnv, EMAIL_RL };
  await signin("old@example.com", undefined, { ip: "192.0.2.60", headers: { "x-rssd-client-ip": "10.9.9.9" } }, env);
  okq(hits.pop() === "email:192.0.2.60", "from the internet, x-rssd-client-ip is ignored");
  const viaBinding = new ops.McpBinding(ctx, env);
  const r = await viaBinding.fetch(post("/api/auth/request", { email: "old@example.com" }, { ip: null, headers: { "x-rssd-client-ip": "192.0.2.61" } }));
  okq(r.status === 200 && hits.pop() === "email:192.0.2.61", "through the McpBinding entrypoint, x-rssd-client-ip is the client IP");
  // The per-network cap applies to MCP sign-ins.
  for (let i = 1; i <= 3; i++) await viaBinding.fetch(post("/api/auth/request", { email: `mcp${i}@example.com`, captcha: "pass" }, { ip: null, headers: { "x-rssd-client-ip": "192.0.2.62" } }));
  const r4 = await viaBinding.fetch(post("/api/auth/request", { email: "mcp4@example.com", captcha: "pass" }, { ip: null, headers: { "x-rssd-client-ip": "192.0.2.62" } }));
  okq(r4.status === 429, "per-network cap applies to sign-ins through the MCP server");
}

// ---- Email Sending quota and an overloaded D1
reset();
{
  const quota = Object.assign(new Error("daily sending limit exceeded"), { code: "E_DAILY_LIMIT_EXCEEDED" });
  const env = { ...baseEnv, EMAIL_MODE: "cloudflare", EMAIL_FROM: "remoteSSD <signin@example.com>", EMAIL: { send: async () => { throw quota; } } };
  let r = await signin("old@example.com", undefined, {}, env);
  okq(r.status === 503 && r.j.error === "We can't send sign-in emails right now; please try again later." && Number(r.h.get("retry-after")) > 0,
    "Email Sending daily limit: 503 with a plain message and Retry-After");
  okq(sql.prepare("SELECT COUNT(*) AS n FROM links").get().n === 0, "the unsent link is removed, so it counts toward no limit");
  r = await join("new-agent@example.com", {}, env);
  okq(r.status === 503 && /can't send/.test(r.j.error) && sql.prepare("SELECT COUNT(*) AS n FROM joins").get().n === 0, "agent sign-up: same 503, row removed");
  const other = { ...env, EMAIL: { send: async () => { throw new Error("recipient rejected"); } } };
  r = await signin("old@example.com", undefined, {}, other);
  okq(r.status === 500, "other send errors stay internal errors");
  r = await signin("old@example.com", undefined, {}, { ...baseEnv, EMAIL_SIMULATE_ERROR: "E_DAILY_LIMIT_EXCEEDED" });
  okq(r.status === 503, "EMAIL_SIMULATE_ERROR simulates the quota on test deployments");
  r = await signin("old@example.com", undefined, {}, { ...baseEnv, ENV: "production", EMAIL_SIMULATE_ERROR: "E_DAILY_LIMIT_EXCEEDED" });
  okq(r.status === 200, "EMAIL_SIMULATE_ERROR is ignored in production");
  fail = "D1_ERROR: D1 DB is overloaded. Too many requests queued.";
  r = await signin("old@example.com");
  const v = await call(post("/api/auth/verify", { token: "x" }));
  fail = null;
  okq(r.status === 503 && r.j.errno === "EBUSY" && /busy/.test(r.j.error) && r.h.get("retry-after"), "D1 overloaded on sign-in: 503 busy with Retry-After");
  okq(v.status === 503 && v.j.errno === "EBUSY", "D1 overloaded on verify: 503 busy");
}

// ---- per-address hourly limit says how long to wait
reset();
{
  let r;
  for (let i = 0; i < 6; i++) r = await signin("old@example.com", undefined, { ip: `192.0.2.${100 + i}` });
  okq(r.status === 429 && /about (59|60) minutes/.test(r.j.error) && Number(r.h.get("retry-after")) > 3500, `6th link for one address in an hour: 429 with the wait (${r.j.error})`);
}

// ---- no cleanup on the hot path
{
  seen.length = 0;
  await signin("old@example.com");
  await join("old@example.com");
  okq(!seen.some((q) => /^\s*DELETE/i.test(q)), "sign-in and agent sign-up run no DELETE (expired rows go on the cron)");
}

globalThis.fetch = realFetch;
console.log = realLog;
console.log(fails ? `${fails} signup-guard checks FAILED` : "all signup-guard checks passed");
process.exit(fails ? 1 : 0);
