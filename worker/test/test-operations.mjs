// Operator features against a deployed Worker (src/ops.js): health, metrics, alerts, suspend and key
// revocation, and account erasure.
// Usage: BASE=https://... ADMIN_KEY=... TEST_KEY=... node worker/test/test-operations.mjs [all|health|metrics|alerts|abuse|delete|selfdelete]
// alerts: evaluates the rules without sending. With SEND_ALERT=1 it also sends one alert email to the
// deployment's ALERT_EMAIL (deploy with a forced threshold, e.g. --var ALERT_REQUESTS_HOURLY:1).
const BASE = process.env.BASE, ADMIN = process.env.ADMIN_KEY, TEST_KEY = process.env.TEST_KEY;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let fails = 0;
const ok = (c, m, extra) => { console.log(`${c ? "ok  " : "FAIL"} ${m}${extra !== undefined ? "  " + JSON.stringify(extra) : ""}`); if (!c) fails++; };
const run = Date.now().toString(36);

async function http(method, path, { key, body, raw, admin, headers = {} } = {}) {
  const h = { ...headers };
  if (key) h.authorization = "Bearer " + key;
  if (admin) h["x-admin-key"] = ADMIN;
  if (body !== undefined && !raw) h["content-type"] = "application/json";
  const r = await fetch(BASE + path, { method, headers: h, body: raw ? body : body !== undefined ? JSON.stringify(body) : undefined });
  const t = await r.text();
  let j = null; try { j = JSON.parse(t); } catch {}
  return { status: r.status, j, t };
}
const write = (key, path, data) => http("POST", "/d/-/write?" + new URLSearchParams({ path }), { key, body: data, raw: true });
const read = (key, path) => http("GET", "/d/-/read?" + new URLSearchParams({ path }), { key });

async function signUp(email) {
  const r = await http("POST", "/api/auth/request", { body: { email }, headers: { "x-test-key": TEST_KEY } });
  const token = new URL(r.j.testLink).searchParams.get("token");
  const v = await http("POST", "/api/auth/verify", { body: { token } });
  ok(!!(v.j && v.j.session), `sign up ${email.replace(/@.*/, "@...")}`);
  return v.j;
}

const tests = {
  async health() {
    const r = await http("GET", "/__health");
    ok(r.status === 200 && r.j && r.j.ok === true && Object.keys(r.j).length === 1, "/__health answers {ok:true} with no other data", r.j);
    const s = await http("GET", "/__stats");
    ok(s.status === 401, "/__stats still needs the admin key");
  },
  async metrics() {
    ok((await http("GET", "/api/admin/metrics")).status === 401, "metrics without the admin key: 401");
    ok((await http("GET", "/api/admin/metrics", { headers: { "x-admin-key": "wrong" } })).status === 401, "metrics with a wrong key: 401");
    const a = await signUp(`ops-metrics-${run}@example.com`);
    for (let i = 0; i < 5; i++) await write(a.session, `/m/f${i}.txt`, "hello " + i);
    await read(a.session, "/m/nope.txt"); // a 404 refusal
    await http("GET", "/d/-/stat?path=/", { key: a.session.slice(0, -3) + "AAA" }); // a 401 refusal
    console.log("     waiting 45 s for counters to be flushed (isolates every 30 s, drives 30 s after activity)...");
    await sleep(45_000);
    for (let i = 0; i < 3; i++) await http("GET", "/api/me", { key: a.session }); // flush this isolate
    await sleep(3000);
    const m = await http("GET", "/api/admin/metrics?hours=2", { admin: true });
    ok(m.status === 200 && Array.isArray(m.j.hourly), "metrics answer with hourly rows", m.j && m.j.totals);
    const t = (m.j && m.j.totals) || {};
    ok(t.requests > 0 && t.refusals > 0 && t.accounts >= 1, "requests, refusals and new accounts are counted (requests approximately)");
    ok(t.ops > 0 && t.rows_written > 0, "operations billed and SQLite rows written are counted");
    ok(m.j.storage && m.j.storage.bytes > 0 && m.j.storage.drives >= 1, "storage totals", m.j.storage);
    ok(!JSON.stringify(m.j).includes("@"), "no email address in the metrics");
  },
  async alerts() {
    const r = await http("POST", "/api/admin/alerts/check", { admin: true, body: { send: false } });
    ok(r.status === 200 && Array.isArray(r.j.firing), "alert rules evaluate", r.j);
    if (process.env.SEND_ALERT === "1") {
      ok(r.j.firing.length > 0, "the forced threshold fires");
      const s = await http("POST", "/api/admin/alerts/check", { admin: true, body: { send: true } });
      ok(s.j && (s.j.sent === true || s.j.skipped === "cooldown"), "alert email sent (or already sent by the cron)", s.j);
      const again = await http("POST", "/api/admin/alerts/check", { admin: true, body: { send: true } });
      ok(again.j && again.j.sent === false && !!again.j.skipped, "a second alert is held back by the rate limit", again.j);
    }
  },
  async abuse() {
    const a = await signUp(`ops-abuse-${run}@example.com`);
    const k = await http("POST", "/api/keys", { key: a.session, body: { name: "agent" } });
    ok(k.status === 200, "agent key created");
    const look = await http("POST", "/api/admin/accounts/lookup", { admin: true, body: { drive: a.drive } });
    ok(look.status === 200 && look.j.drive.activeKeys === 2 && !JSON.stringify(look.j).includes("@"), "lookup by drive, no email in the answer", look.j && look.j.drive);
    const rv = await http("POST", "/api/admin/accounts/revoke-keys", { admin: true, body: { drive: a.drive } });
    ok(rv.status === 200 && rv.j.revoked === 2, "revoke-keys turns off every key", rv.j);
    ok((await http("GET", "/api/me", { key: k.j.key })).status === 401, "the agent key is refused");
    ok((await http("GET", "/api/me", { key: a.session })).status === 401, "the session is refused");
    const sus = await http("POST", "/api/admin/accounts/suspend", { admin: true, body: { drive: a.drive } });
    ok(sus.status === 200, "suspend");
    const again = await signUp(`ops-abuse-${run}@example.com`);
    const me = await http("GET", "/api/me", { key: again.session });
    ok(me.status === 403 && me.j.errno === "ESUSPENDED", "a suspended account can't use a new sign-in", me.j);
    await http("POST", "/api/admin/accounts/unsuspend", { admin: true, body: { drive: a.drive } });
    ok((await http("GET", "/api/me", { key: again.session })).status === 200, "unsuspend lets the new session in");
  },
  async delete() {
    const email = `ops-delete-${run}@example.com`;
    const a = await signUp(email);
    const big = Buffer.alloc(300 * 1024, 7); // stored in R2 (over 64 KB)
    ok((await write(a.session, "/big.bin", big)).status === 200, "big file written");
    ok((await write(a.session, "/small.txt", "personal data")).status === 200, "small file written");
    const k = await http("POST", "/api/keys", { key: a.session, body: { name: "agent" } });
    const bad = await http("POST", "/api/admin/accounts/delete", { admin: true, body: { email, confirm: "nope" } });
    ok(bad.status === 400, "delete needs confirm = drive id");
    const d = await http("POST", "/api/admin/accounts/delete", { admin: true, body: { email, confirm: a.drive } });
    ok(d.status === 202 && d.j.state === "deleting", "delete accepted", d.j);
    ok((await read(k.j.key, "/small.txt")).status >= 401, "keys stop working at once");
    let s;
    for (let i = 0; i < 20; i++) {
      await sleep(2000);
      s = await http("GET", "/api/admin/accounts/delete?drive=" + a.drive, { admin: true });
      if (s.j && s.j.state === "done") break;
    }
    ok(s.j && s.j.state === "done" && s.j.r2ObjectsLeft === 0 && s.j.accountRow === false && s.j.objects >= 1, "erasure finished: R2 objects and account row gone", s.j);
    ok(!JSON.stringify(s.j).includes("@"), "the deletion record holds no email address");
    const look = await http("POST", "/api/admin/accounts/lookup", { admin: true, body: { email } });
    ok(look.status === 404, "the account can't be found any more");
    const re = await signUp(email);
    ok(re.created === true && re.drive !== a.drive, "signing up again makes a new, empty account");
    const l = await http("GET", "/d/-/list?path=/", { key: re.session });
    ok(l.status === 200 && (l.j.entries || []).length === 0, "the new drive is empty");
    await http("POST", "/api/admin/accounts/delete", { admin: true, body: { email, confirm: re.drive } });
  },
  // DELETE /api/account: the person deletes their own account (same erasure as the admin delete).
  async selfdelete() {
    const email = `ops-self-${run}@example.com`;
    const a = await signUp(email);
    ok((await write(a.session, "/big.bin", Buffer.alloc(300 * 1024, 9))).status === 200, "big file written");
    const k = await http("POST", "/api/keys", { key: a.session, body: { name: "agent" } });
    const del = (key, confirm, headers) => http("DELETE", "/api/account", { key, body: { confirm }, headers });
    ok((await http("DELETE", "/api/account", { body: { confirm: email } })).status === 401, "needs a key");
    const ag = await del(k.j.key, email);
    ok(ag.status === 403 && ag.j.errno === "EACCES", "an agent key can't delete the account", ag.j);
    const wrong = await del(a.session, "someone@example.com");
    ok(wrong.status === 400 && wrong.j.errno === "EINVAL", "confirm must be the account's email", wrong.j);
    // A session signed in more than 10 minutes ago; with TEST_KEY the window can be shortened to show it.
    const stale = await del(a.session, email, { "x-test-key": TEST_KEY, "x-test-fresh-ms": "1" });
    ok(stale.status === 403 && stale.j.errno === "ESTALE", "an old sign-in is refused with ESTALE", stale.j);
    ok((await http("GET", "/api/me", { key: a.session })).status === 200, "nothing was deleted");
    ok((await http("POST", "/api/account/delete-link", { key: k.j.key, headers: { "x-test-key": TEST_KEY } })).status === 403, "an agent key can't ask for a confirmation link");
    const dl = await http("POST", "/api/account/delete-link", { key: a.session, headers: { "x-test-key": TEST_KEY } });
    const u = dl.j && dl.j.testLink ? new URL(dl.j.testLink) : null;
    ok(u && u.searchParams.get("then") === "delete", "a confirmation link is sent to the account's address", dl.j);
    const v = await http("POST", "/api/auth/verify", { body: { token: u.searchParams.get("token") } });
    ok(v.j && v.j.session && v.j.drive === a.drive, "the link signs in afresh");
    const d = await del(v.j.session, " " + email.toUpperCase() + " ");
    ok(d.status === 202 && d.j.state === "deleting" && d.j.stripeCustomer === "none" && !("emailId" in d.j), "a fresh session deletes the account", d.j);
    ok((await read(k.j.key, "/big.bin")).status >= 401, "agent keys stop working at once");
    ok((await http("GET", "/api/me", { key: a.session })).status >= 401, "other sessions stop working");
    const again = await del(v.j.session, email);
    ok(again.status >= 401, "a second delete is refused", again.status);
    let s;
    for (let i = 0; i < 20; i++) {
      await sleep(2000);
      s = await http("GET", "/api/admin/accounts/delete?drive=" + a.drive, { admin: true });
      if (s.j && s.j.state === "done") break;
    }
    ok(s.j && s.j.state === "done" && s.j.r2ObjectsLeft === 0 && s.j.accountRow === false, "erasure finished", s.j);
    ok((await http("POST", "/api/admin/accounts/lookup", { admin: true, body: { email } })).status === 404, "the account can't be found any more");
  },
};

const which = process.argv[2] || "all";
for (const [name, fn] of Object.entries(tests)) {
  if (which !== "all" && which !== name) continue;
  console.log(`--- ${name}`);
  try { await fn(); } catch (e) { ok(false, `${name} threw`, String(e && e.stack || e)); }
}
console.log(fails ? `${fails} FAILED` : "all passed");
process.exit(fails ? 1 : 0);
