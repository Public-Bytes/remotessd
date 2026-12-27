// Offline checks of Team members, through the Worker's entry point (src/ops.js) with D1 over node:sqlite and
// real drive Durable Objects over in-memory SQLite:
// - the owner adds members up to seats - 1, and only on the Team plan; members get no billing or member list
// - a member signs in with their own email and lands in the team drive; no account of their own is made
// - a member's keys carry their email; they list and revoke only their own; the owner sees all
// - an agent sign-up approved by a member goes to the team drive with the member's label
// - removing a member, or leaving the Team plan, turns off their sessions and keys at once
// - a member who also has their own drive can switch between the two
// Usage: node worker/test/test-members.mjs   (Node 22.13+ for node:sqlite)
import { register } from "node:module";
import { readFileSync, readdirSync } from "node:fs";

register("data:text/javascript," + encodeURIComponent(`
export async function resolve(s, c, next) {
  if (s === "cloudflare:workers") return { url: "data:text/javascript,export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } } export class WorkerEntrypoint { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }", shortCircuit: true };
  return next(s, c);
}
export async function load(url, c, next) {
  if (url.endsWith(".txt")) return { format: "module", source: "export default ''", shortCircuit: true };
  return next(url, c);
}`));
process.removeAllListeners("warning");
const { DatabaseSync } = await import("node:sqlite");
const { RemotessdDrive, default: worker } = await import("../src/ops.js");

const print = console.log;
console.log = console.warn = console.error = () => {};
let fails = 0;
const ok = (c, m) => { print(`${c ? "PASS" : "FAIL"} ${m}`); if (!c) fails++; };

// D1 over node:sqlite with the real migrations.
const sql = new DatabaseSync(":memory:");
const dir = new URL("../migrations-accounts/", import.meta.url);
for (const f of readdirSync(dir).sort()) sql.exec(readFileSync(new URL(f, dir), "utf8"));
const stmt = (q, a = []) => ({
  bind: (...b) => stmt(q, b),
  first: async () => sql.prepare(q).get(...a) ?? null,
  run: async () => ({ meta: { changes: Number(sql.prepare(q).run(...a).changes) } }),
  all: async () => ({ results: sql.prepare(q).all(...a) }),
});
const DB = { prepare: (q) => stmt(q), batch: async (list) => Promise.all(list.map((s) => s.run())) };

// Drive Durable Objects: one RemotessdDrive per name, storage in memory.
function storage(db) {
  const exec = (q, ...b) => {
    let rows = [];
    if (!b.length && /;\s*\S/.test(q.trim().replace(/;\s*$/, ""))) db.exec(q);
    else { const st = db.prepare(q); rows = st.columns().length ? st.all(...b) : (st.run(...b), []); }
    return { toArray: () => rows, rowsRead: rows.length, rowsWritten: 0, [Symbol.iterator]: () => rows[Symbol.iterator]() };
  };
  return { sql: { exec, get databaseSize() { return 0; } }, transactionSync: (f) => f(), getAlarm: async () => null, setAlarm: async () => {}, deleteAlarm: async () => {} };
}
const objs = new Map();
const env = { DB, EMAIL_MODE: "log", TEST_KEY: "tk", ADMIN_KEY: "ak", DRIVES: "" };
env.DRIVE = {
  idFromName: (n) => n,
  get: (n) => {
    if (!objs.has(n)) objs.set(n, new RemotessdDrive({ storage: storage(new DatabaseSync(":memory:")), getWebSockets: () => [], waitUntil() {}, acceptWebSocket() {} }, env));
    const d = objs.get(n);
    return { op: (name, a, auth) => d.op(name, a, auth), fetch: (r) => d.fetch(r) };
  },
};
globalThis.fetch = async () => new Response("colo=TST\n");

const ctx = { waitUntil() {}, passThroughOnException() {} };
const call = async (method, path, { body, key, headers = {} } = {}) => {
  const h = { "content-type": "application/json", "x-test-key": "tk", "cf-connecting-ip": "198.51.100.7", ...headers };
  if (key) h.authorization = "Bearer " + key;
  const r = await worker.fetch(new Request("https://app.example.com" + path, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) }), env, ctx);
  let j = {}; try { j = await r.json(); } catch {}
  return { status: r.status, ...j };
};
const signIn = async (email) => {
  const r = await call("POST", "/api/auth/request", { body: { email } });
  const token = new URL(r.testLink).searchParams.get("token");
  return call("POST", "/api/auth/verify", { body: { token } });
};
const setPlan = (email, plan, seats) => call("POST", "/api/admin/plan", { body: { email, plan, seats }, headers: { "x-admin-key": "ak" } });
const accounts = () => sql.prepare("SELECT COUNT(*) AS n FROM accounts").get().n;

// ---- adding members
const own = await signIn("owner@example.com");
ok(own.status === 200 && own.account.role === "owner", "the owner signs in to their own drive");
const O = own.session, drive = own.drive;
let r = await call("POST", "/api/members", { key: O, body: { email: "bob@example.com" } });
ok(r.status === 403 && /Team plan/.test(r.error), "members need the Team plan");
await setPlan("owner@example.com", "team", 3);
r = await call("POST", "/api/members", { key: O, body: { email: "Bob@Example.com" } });
ok(r.status === 200 && r.members.length === 1 && r.members[0].email === "bob@example.com", "the owner adds a member (email lowercased)");
r = await call("POST", "/api/members", { key: O, body: { email: "bob@example.com" } });
ok(r.status === 409 && r.errno === "EEXIST", "adding the same person twice is refused");
r = await call("POST", "/api/members", { key: O, body: { email: "owner@example.com" } });
ok(r.status === 400, "the owner can't add themselves");
r = await call("POST", "/api/members", { key: O, body: { email: "carol@example.com" } });
ok(r.status === 200 && r.members.length === 2, "a second member fits in 3 seats");
r = await call("POST", "/api/members", { key: O, body: { email: "dave@example.com" } });
ok(r.status === 409 && r.errno === "ESEATS", "a third member doesn't fit: the owner has one of the 3 seats");
r = await call("GET", "/api/members", { key: O });
ok(r.status === 200 && r.room === 2 && r.members.every((m) => m.active), "the owner lists members and seats");

// ---- an agent asks to add people; the owner confirms the list
{
  const agent = await call("POST", "/api/keys", { key: O, body: { name: "Owner's agent" } });
  const ro = await call("POST", "/api/keys", { key: O, body: { name: "ro", readOnly: true } });
  const folder = await call("POST", "/api/keys", { key: O, body: { name: "f", folder: "/x" } });
  for (const [kk, what] of [[ro.key, "a read-only key"], [folder.key, "a key limited to one folder"]]) {
    r = await call("POST", "/api/members/request", { key: kk, body: { emails: ["x1@example.com"] } });
    ok(r.status === 403, `${what} can't ask to add members (${r.status})`);
  }
  r = await call("POST", "/api/members/request", { key: agent.key, body: { emails: "Eve@example.com, eve@example.com\nfrank@example.com bad owner@example.com" } });
  ok(r.status === 200 && r.emails.join() === "eve@example.com,frank@example.com" && r.invalid.join() === "bad,owner@example.com" && /\/members\?confirm=[0-9a-f]{32}$/.test(r.confirm_url),
    "the owner's agent asks to add a list: duplicates merged, bad addresses reported, a confirm link returned");
  const id = r.request_id;
  ok(!sql.prepare("SELECT 1 FROM members WHERE email='eve@example.com'").get(), "nobody is added before the owner confirms");
  r = await call("GET", "/api/members/request/" + id, { key: agent.key });
  ok(r.status === 403, "the agent can't read or confirm its own request");
  r = await call("POST", "/api/members/request/" + id, { key: agent.key, body: { confirm: true } });
  ok(r.status === 403, "the agent can't confirm it either");
  r = await call("GET", "/api/members/request/" + id, { key: O });
  ok(r.status === "pending" && r.by === "Owner's agent" && r.emails.length === 2, "the owner sees the list and which agent asked");
  // 2 members already (bob, carol) of room 2: raise to 5 seats so both fit.
  await setPlan("owner@example.com", "team", 5);
  r = await call("POST", "/api/members/request/" + id, { key: O, body: { confirm: true } });
  ok(r.status === "confirmed" && r.added.join() === "eve@example.com,frank@example.com", "confirming adds everyone on the list");
  r = await call("POST", "/api/members/request/" + id, { key: O, body: { confirm: true } });
  ok(r.errno === "EEXPIRED" && r.status === "confirmed", "a request is used once");
  r = await call("POST", "/api/members/request", { key: agent.key, body: { emails: ["gina@example.com", "hal@example.com"] } });
  ok(r.seats_free === 0, "the answer says when no seats are free");
  const r2 = await call("POST", "/api/members/request/" + r.request_id, { key: O, body: { confirm: true } });
  ok(r2.added.length === 0 && r2.skipped.every((x) => x.errno === "ESEATS"), "with no seats free, confirming adds nobody and says why");
  const r3 = await call("POST", "/api/members/request", { key: agent.key, body: { emails: ["ivy@example.com"] } });
  const r4 = await call("POST", "/api/members/request/" + r3.request_id, { key: O, body: { confirm: false } });
  ok(r4.status === "dismissed" && !sql.prepare("SELECT 1 FROM members WHERE email='ivy@example.com'").get(), "dismissing adds nobody");
  for (const e of ["eve@example.com", "frank@example.com"]) await call("DELETE", "/api/members/" + encodeURIComponent(e), { key: O });
  await setPlan("owner@example.com", "team", 3);
}

// ---- a member signs in
const before = accounts();
const bob = await signIn("bob@example.com");
ok(bob.status === 200 && bob.drive === drive && bob.account.role === "member" && bob.account.owner === "owner@example.com" && bob.account.email === "bob@example.com",
  "a member signs in and lands in the team drive");
ok(accounts() === before, "no account of their own is made");
ok(sql.prepare("SELECT new_addr FROM links WHERE email='bob@example.com'").get().new_addr === 0, "a member's address doesn't count as a new sign-up");
const B = bob.session;
r = await call("GET", "/api/me", { key: B });
ok(r.key.member === "bob@example.com", "the member's session carries their email");
for (const [m, p, what] of [["GET", "/api/members", "the member list"], ["GET", "/api/billing", "billing"], ["POST", "/api/account/delete-link", "the delete link"], ["DELETE", "/api/account", "deleting the account"]]) {
  r = await call(m, p, { key: B, body: m === "GET" ? undefined : { confirm: "owner@example.com" } });
  ok(r.status === 403, `a member is refused ${what} (${r.status})`);
}
r = await call("GET", "/api/drives", { key: B });
ok(r.role === "member" && r.drives.length === 1 && r.drives[0].owner === "owner@example.com", "the member's drive list has the team drive");

// ---- keys
const ok1 = await call("POST", "/api/keys", { key: O, body: { name: "owner agent" } });
const bk = await call("POST", "/api/keys", { key: B, body: { name: "bob agent" } });
ok(bk.status === 200 && bk.member === "bob@example.com" && ok1.member === null, "a member's key carries their email, the owner's doesn't");
r = await call("GET", "/api/keys", { key: B });
ok(r.keys.every((x) => x.member === "bob@example.com") && r.keys.some((x) => x.id === bk.id), "a member lists only their own keys");
r = await call("POST", `/api/keys/${ok1.id}/revoke`, { key: B });
ok(r.status === 404, "a member can't turn off the owner's key");
r = await call("GET", "/api/keys", { key: O });
ok(r.keys.some((x) => x.id === bk.id) && r.keys.some((x) => x.id === ok1.id), "the owner sees everyone's keys");
r = await call("POST", "/d/-/restore?t=" + (Date.now() - 1000), { key: B });
ok(r.status === 403 && /owner/.test(r.error), "a member can't restore the whole drive");

// ---- agent sign-up approved by a member
const j = await call("POST", "/api/join", { body: { email: "bob@example.com", agent: "Bob laptop" } });
const jo = await call("POST", "/api/join/open", { body: { token: new URL(j.testLink).searchParams.get("token") } });
ok(jo.status === 200 && jo.drive === drive, "the agent approval page signs the member in to the team drive");
const again = await call("POST", "/api/join/open", { body: { token: new URL(j.testLink).searchParams.get("token") } });
ok(again.status === 409 && again.errno === "EUSED" && again.join_id === j.join_id && again.join_status === "pending" && !again.session,
  "opening the link again signs no one in but names the pending request");
r = await call("GET", "/api/join/info?id=" + again.join_id, { key: jo.session });
ok(r.status === "pending" && r.code === j.code, "the signed-in member can still open the request from a used link");
r = await call("POST", "/api/join/open", { body: { token: "not-a-real-token" } });
ok(r.status === 401 && !r.join_id, "an unknown link names no request");
r = await call("POST", "/api/join/decide", { key: jo.session, body: { join_id: j.join_id, approve: true } });
ok(r.status === "approved", `the member approves the agent (${r.status})`);
const pk = await call("POST", "/api/join/poll", { body: { join_id: j.join_id, poll_secret: j.poll_secret } });
ok(pk.status === "approved" && pk.drive === drive, "the agent gets a key for the team drive");
r = await call("GET", "/api/keys", { key: O });
ok(r.keys.find((x) => x.id === pk.key_id)?.member === "bob@example.com", "the agent's key is labeled with the member");
r = await call("GET", "/api/join/info?id=" + j.join_id, { key: O });
ok(r.status === 404, "the owner's session can't open a member's agent request");

// ---- removing a member
r = await call("DELETE", "/api/members/bob%40example.com", { key: O });
ok(r.status === 200 && r.revoked >= 3 && r.members.length === 1, `removing a member turns off their sessions and keys (${r.revoked})`);
r = await call("GET", "/api/me", { key: B });
ok(r.status === 401, "the removed member's session stops working");
r = await call("GET", "/d/-/list?path=/", { key: pk.key });
ok(r.status === 401, "the removed member's agent key stops working");
const bob2 = await signIn("bob@example.com");
ok(bob2.drive !== drive && bob2.account.role === "owner" && bob2.created, "signing in again gives them a drive of their own");

// ---- leaving the Team plan, and switching drives
const carol = await signIn("carol@example.com");
ok(carol.drive === drive, "carol signs in to the team drive");
await setPlan("owner@example.com", "personal", 1);
r = await call("GET", "/api/me", { key: carol.session });
ok(r.status === 401, "leaving the Team plan turns off every member's session");
const carolOwn = await signIn("carol@example.com");
ok(carolOwn.drive !== drive && carolOwn.created, "off the Team plan, a member signs in to their own drive");
await setPlan("owner@example.com", "team", 3);
const carol2 = await signIn("carol@example.com");
ok(carol2.drive === drive && carol2.drives.length === 2, "back on Team, carol lands in the team drive and has two drives");
r = await call("POST", "/api/drives/switch", { key: carol2.session, body: { drive: carolOwn.drive } });
ok(r.status === 200 && r.drive === carolOwn.drive && r.account.role === "owner", "carol switches to her own drive");
ok((await call("GET", "/api/me", { key: carol2.session })).status === 401, "switching ends the old session");
r = await call("POST", "/api/drives/switch", { key: r.session, body: { drive: bob2.drive } });
ok(r.status === 403, "switching to a drive she isn't a member of is refused");

// ---- fewer seats
await call("POST", "/api/members", { key: O, body: { email: "bob@example.com" } });
const carol3 = await signIn("carol@example.com");
await setPlan("owner@example.com", "team", 2);
r = await call("GET", "/api/members", { key: O });
ok(r.members[0].active && !r.members[1].active, "with fewer seats, members past the seats are shown as inactive");
ok((await call("GET", "/api/me", { key: carol3.session })).status === 200, "the first member keeps access");
const bob3 = await signIn("bob@example.com");
ok(bob3.drive === bob2.drive, "a member past the seats signs in to their own drive");

// ---- erasing the owner's account removes its member rows
r = await call("POST", "/api/admin/accounts/delete", { body: { email: "carol@example.com", confirm: carolOwn.drive }, headers: { "x-admin-key": "ak" } });
ok(r.status === 202 && (await call("GET", "/api/me", { key: carol3.session })).status === 401 && !sql.prepare("SELECT 1 FROM members WHERE email='carol@example.com'").get(),
  "erasing a member's own account ends their team drive access and their member row");
r = await call("POST", "/api/admin/accounts/delete", { body: { email: "owner@example.com", confirm: drive }, headers: { "x-admin-key": "ak" } });
ok(r.status === 202 && sql.prepare("SELECT COUNT(*) AS n FROM members WHERE drive=?").get(drive).n === 0, `erasing the owner's account removes its members (${r.status})`);

// ---- an account whose drive was never set up can still be erased
sql.prepare("INSERT INTO accounts(id,email,drive,plan,seats,created) VALUES('e1','empty@example.com',?,'free',1,0)").run("e".repeat(20));
r = await call("POST", "/api/admin/accounts/delete", { body: { email: "empty@example.com", confirm: "e".repeat(20) }, headers: { "x-admin-key": "ak" } });
ok(r.status === 202 && !sql.prepare("SELECT 1 FROM accounts WHERE email='empty@example.com'").get() && sql.prepare("SELECT finished FROM deletions WHERE drive=?").get("e".repeat(20)).finished,
  `an account whose drive was never set up is erased (${r.status})`);

// ---- an agent asks for more access on its key (POST /api/join/widen): the key gains the folder, keeps the old one
{
  const wf = (key, path, text) => worker.fetch(new Request("https://app.example.com/d/-/write?" + new URLSearchParams({ path }), { method: "POST", headers: { authorization: "Bearer " + key, "x-test-key": "tk" }, body: text }), env, ctx);
  const tok = (link) => new URL(link).searchParams.get("token");
  const w = await signIn("wide@example.com"), W = w.session;
  for (const [p, t] of [["/claude/a.txt", "alpha needle"], ["/codex/b.txt", "beta needle"], ["/other/c.txt", "gamma needle"], ["/claude/sub/d.txt", "delta"]]) await wf(W, p, t);
  const j1 = await call("POST", "/api/join", { body: { email: "wide@example.com", agent: "Wide agent" } });
  const o1 = await call("POST", "/api/join/open", { body: { token: tok(j1.testLink) } });
  await call("POST", "/api/join/decide", { key: o1.session, body: { join_id: j1.join_id, approve: true, folder: "/claude" } });
  const k1 = await call("POST", "/api/join/poll", { body: { join_id: j1.join_id, poll_secret: j1.poll_secret } });
  const K = k1.key;
  ok(k1.status === "approved" && k1.folder === "/claude", "the agent's first key reaches /claude");
  r = await call("GET", "/d/-/list?path=/codex", { key: K });
  ok(r.status === 403, "before widening, /codex is refused");

  r = await call("POST", "/api/join/widen", { key: W, body: { folder: "/codex" } });
  ok(r.status === 400, "a signed-in session can't ask to widen (only an agent key)");
  const j2 = await call("POST", "/api/join/widen", { key: K, body: { folder: "/codex" } });
  ok(j2.status === 200 && j2.join_id && j2.code && j2.testLink, "the agent asks for /codex with its own key");
  r = await call("GET", "/api/join/pending", { key: W });
  ok(r.status === 200 && r.requests.length === 1 && r.requests[0].id === j2.join_id && r.requests[0].code === j2.code && r.requests[0].widen_from === "/claude",
    "the owner's app lists the waiting request with its code, without the email");
  r = await call("GET", "/api/join/pending", { key: K });
  ok(r.status === 403, "an agent key can't list waiting requests");
  const o2 = await call("POST", "/api/join/open", { body: { token: tok(j2.testLink) } });
  ok(o2.status === 200 && o2.join.widen_from === "/claude" && o2.join.folder === "/codex", "the approval page shows what it reaches now and the folder it asks for");
  r = await call("POST", "/api/join/decide", { key: o2.session, body: { join_id: j2.join_id, approve: true, folder: "/codex" } });
  ok(r.status === "approved" && JSON.stringify(r.folders) === '["/claude","/codex"]', `approving adds /codex to the same key (${JSON.stringify(r.folders)})`);
  r = await call("GET", "/api/join/pending", { key: W });
  ok(r.status === 200 && r.requests.length === 0, "once approved, it's no longer listed as waiting");
  const p2 = await call("POST", "/api/join/poll", { body: { join_id: j2.join_id, poll_secret: j2.poll_secret } });
  ok(p2.status === "approved" && p2.key === null && p2.widened && p2.key_id === k1.key_id, "the agent's poll says approved, with no new key");
  r = await call("POST", "/api/join/poll", { body: { join_id: j2.join_id, poll_secret: j2.poll_secret } });
  ok(r.status === "approved" && r.widened, "polling again still says approved");

  r = await call("GET", "/api/me", { key: K });
  ok(JSON.stringify(r.key.folders) === '["/claude","/codex"]' && r.key.folder === "/claude, /codex", `the same key now lists both folders (${r.key.folder})`);
  r = await call("GET", "/d/-/list?path=/", { key: K });
  ok(r.status === 200 && r.entries.map((e) => e.path).sort().join() === "/claude,/codex", `listing the top shows both folders and not /other (${r.entries && r.entries.map((e) => e.path)})`);
  r = await call("GET", "/d/-/stat?path=/claude/a.txt", { key: K });
  const r2 = await call("GET", "/d/-/stat?path=/codex/b.txt", { key: K });
  const r3 = await call("GET", "/d/-/stat?path=/other/c.txt", { key: K });
  ok(r.status === 200 && r2.status === 200 && r3.status === 403 && /\/claude, \/codex/.test(r3.error), "both folders work, /other is refused and the error names both");
  r = await call("GET", "/d/-/search?path=/&q=needle", { key: K });
  ok(r.status === 200 && r.results.map((x) => x.path).sort().join() === "/claude/a.txt,/codex/b.txt", `search from the top finds files in both folders only (${r.results && r.results.map((x) => x.path)})`);
  r = await call("GET", "/d/-/tree?path=/", { key: K });
  const tp = (r.entries || []).map((e) => e.path);
  ok(r.status === 200 && tp.includes("/claude/sub/d.txt") && tp.includes("/codex/b.txt") && !tp.some((p) => p.startsWith("/other")), `a tree walk from the top covers both folders only (${tp.length} entries)`);
  r = await call("GET", "/d/-/tree?path=/&limit=2", { key: K });
  const seen = [...r.entries.map((e) => e.path)];
  for (let i = 0; r.next && i < 10; i++) { r = await call("GET", "/d/-/tree?path=/&limit=2&after=" + encodeURIComponent(JSON.stringify(r.next)), { key: K }); seen.push(...(r.entries || []).map((e) => e.path)); }
  ok(JSON.stringify([...new Set(seen)].sort()) === JSON.stringify([...new Set(tp)].sort()), `paging the tree 2 at a time gives the same entries (${seen.length})`);
  r = await wf(K, "/codex/new.txt", "x");
  ok(r.status === 200, "the key can write in the added folder");

  const j3 = await call("POST", "/api/join/widen", { key: K, body: {} });
  const o3 = await call("POST", "/api/join/open", { body: { token: tok(j3.testLink) } });
  r = await call("POST", "/api/join/decide", { key: o3.session, body: { join_id: j3.join_id, approve: true, folder: "/" } });
  ok(r.status === "approved" && JSON.stringify(r.folders) === '["/"]', "approving the whole drive makes it a whole-drive key");
  r = await call("POST", "/api/join/widen", { key: K, body: {} });
  ok(r.status === 409, "a key that reaches the whole drive and can write has nothing more to ask for");
}

print(fails ? `${fails} FAILED` : "all members checks passed");
process.exit(fails ? 1 : 0);
