// Accounts, keys and limits tests against a drive Worker deployed in dev mode (wrangler.dev.jsonc).
// Usage: BASE=https://... TEST_KEY=... ADMIN_KEY=... DRIVE_KEY=<dev x-key> node worker/test/test-accounts.mjs [all|signup|revoke|limited|quota|agentundo|ticket|restore|expiry]
// Sign-in links come back in the answer with the Worker's TEST_KEY (x-test-key). Without TEST_KEY they are read
// from the Worker log (`wrangler tail --format json > $TAIL`), where the dev email sender writes them.
// VERIFY_SSH=<host> clicks the link for the first account from that host, so its drive is placed near that host.
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { execFileSync } from "node:child_process";

const BASE = process.env.BASE, TAIL = process.env.TAIL, TEST_KEY = process.env.TEST_KEY, ADMIN = process.env.ADMIN_KEY, DEVKEY = process.env.DRIVE_KEY;
const STATE = process.env.STATE || "accounts-test-state.json";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let fails = 0;
const ok = (c, m, extra) => { console.log(`${c ? "ok  " : "FAIL"} ${m}${extra !== undefined ? "  " + JSON.stringify(extra) : ""}`); if (!c) fails++; };
const run = Date.now().toString(36);

async function http(method, path, { key, body, raw, headers = {} } = {}) {
  const h = { ...headers };
  if (key) h.authorization = "Bearer " + key;
  if (body !== undefined && !raw) h["content-type"] = "application/json";
  const r = await fetch(BASE + path, { method, headers: h, body: raw ? body : body !== undefined ? JSON.stringify(body) : undefined });
  const t = await r.text();
  let j = null; try { j = JSON.parse(t); } catch {}
  return { status: r.status, j, t, meta: r.headers.get("x-meta") };
}
const d = (key, op, q = {}, init = {}) => http(init.method || "GET", `/d/-/${op}?` + new URLSearchParams(q), { key, ...init });
const write = (key, path, data) => d(key, "write", { path }, { method: "POST", body: data, raw: true });
const read = (key, path) => d(key, "read", { path });

async function linkFor(email, after) {
  for (let i = 0; i < 40; i++) {
    const lines = existsSync(TAIL) ? readFileSync(TAIL, "utf8") : "";
    const re = new RegExp(`"to\\\\?":\\\\?"${email.replace(/[.+]/g, "\\$&")}[\\s\\S]*?token=([A-Za-z0-9_-]{43})`, "g");
    const all = [...lines.matchAll(re)].map((m) => m[1]).filter((t) => !after.includes(t));
    if (all.length) return all[all.length - 1];
    await sleep(1500);
  }
  throw new Error("no sign-in link in the log for " + email);
}
const seen = [];
async function signIn(email, viaSsh) {
  const r = await http("POST", "/api/auth/request", { body: { email }, headers: TEST_KEY ? { "x-test-key": TEST_KEY } : {} });
  ok(r.status === 200, `request link for ${email}`, r.j && { ok: r.j.ok, expiresIn: r.j.expiresIn });
  const token = r.j && r.j.testLink ? new URL(r.j.testLink).searchParams.get("token") : await linkFor(email, seen);
  seen.push(token);
  let v;
  if (viaSsh) {
    const outp = execFileSync("timeout", ["30", "ssh", viaSsh, `curl -s -XPOST ${BASE}/api/auth/verify -H 'content-type: application/json' -d '{"token":"${token}"}'`]).toString();
    v = { status: 200, j: JSON.parse(outp) };
  } else v = await http("POST", "/api/auth/verify", { body: { token } });
  ok(v.j && v.j.session, `verify link for ${email} (created=${v.j && v.j.created}, region=${v.j && v.j.region}, drive colo=${v.j && v.j.colo})`);
  const again = await http("POST", "/api/auth/verify", { body: { token } });
  ok(again.status === 401, "the same link is refused a second time", again.j);
  return { ...v.j, token };
}
const state = existsSync(STATE) ? JSON.parse(readFileSync(STATE, "utf8")) : {};
const save = () => writeFileSync(STATE, JSON.stringify(state, null, 1));
const usage = async (s) => (await http("GET", "/api/usage", { key: s })).j;

const tests = {
  // Sign up with a fresh email, create a key, land with an empty drive.
  async signup() {
    const a = await signIn(`a-${run}@example.com`, process.env.VERIFY_SSH);
    ok(a.created === true && /^rssd_[0-9a-f]{20}_/.test(a.session), "fresh email creates an account, a drive and a session");
    state.a = a; save();
    // Setting up the account is not charged to it: the first usage call counts itself and little else.
    const u0 = await usage(a.session);
    ok(u0 && u0.ops <= 5, "a fresh account starts near zero operations (sign-up writes are not charged)", { ops: u0 && u0.ops });
    const l = await d(a.session, "list", { path: "/" });
    ok(l.status === 200 && l.j.entries.length === 0, "the new drive is empty", l.j);
    const k = await http("POST", "/api/keys", { key: a.session, body: { name: "agent-1" } });
    ok(k.status === 200 && k.j.key.startsWith("rssd_" + a.drive + "_"), "created an agent key to copy", { id: k.j.id, folder: k.j.folder });
    state.k1 = k.j; save();
    const w = await write(k.j.key, "/notes.md", "hello from agent-1\n");
    const r = await read(k.j.key, "/notes.md");
    ok(w.status === 200 && r.t === "hello from agent-1\n", "the agent key writes and reads");
    const list = await http("GET", "/api/keys", { key: a.session });
    ok(list.j.keys.some((x) => x.id === k.j.id && x.active) && !list.j.keys.some((x) => "hash" in x || "key" in x), "key list shows the key without any secret");
    // Signing in again opens the same account.
    const a2 = await signIn(`a-${run}@example.com`);
    ok(a2.created === false && a2.drive === a.drive, "a second sign-in opens the same account and drive");
    // Wrong or missing keys.
    ok((await d(undefined, "stat", { path: "/" })).status === 401, "no key: refused");
    ok((await http("GET", `/d/${a.drive}/stat?path=/`, { key: "rssd_" + "0".repeat(20) + "_" + "A".repeat(43) })).status === 403, "a key for another drive: refused");
    ok((await d("rssd_" + a.drive + "_" + "A".repeat(43), "stat", { path: "/" })).status === 401, "unknown key: refused");
    ok((await http("GET", `/d/${a.drive}/stat?path=/notes.md`, { headers: { "x-key": DEVKEY } })).status === 200, "dev mode: x-key still works");
    ok((await d(k.j.key, "list", { path: "/" }, { headers: { "x-key": "wrong" } })).status === 200, "Bearer wins over a stray x-key");
    ok((await http("GET", "/api/keys", { key: k.j.key })).status === 403, "an agent key can't manage keys");
  },
  // Turning one key off stops that key and nothing else (including its change feed).
  async revoke() {
    const a = state.a;
    const k2 = (await http("POST", "/api/keys", { key: a.session, body: { name: "agent-2" } })).j;
    const ws = new WebSocket(`${BASE.replace(/^http/, "ws")}/d/-/watch?key=${state.k1.key}`);
    let closed = null, after = 0, revoked = false; ws.onclose = (e) => { closed = e.code; }; ws.onmessage = () => { if (revoked) after++; };
    await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
    revoked = true;
    const rv = await http("DELETE", `/api/keys/${state.k1.id}`, { key: a.session });
    ok(rv.status === 200 && rv.j.revoked && !rv.j.active, "turned key agent-1 off", { id: rv.j.id });
    const r1 = await read(state.k1.key, "/notes.md");
    ok(r1.status === 401, "agent-1 is refused", r1.j);
    ok((await read(k2.key, "/notes.md")).status === 200, "agent-2 still works");
    ok((await read(a.session, "/notes.md")).status === 200, "the person's session still works");
    await write(k2.key, "/poke.txt", "x"); await sleep(1500);
    // The server sends the close frame at once (code 4001); Node's client may stay in CLOSING (2).
    ok(ws.readyState >= 2 && after === 0, "agent-1's change feed was closed and got no more changes", { readyState: ws.readyState, code: closed, msgsAfter: after });
    try { ws.close(); } catch {}
    state.k2 = k2; save();
  },
  // A limited key: read-only, folder reports, ends after 5 minutes.
  async limited() {
    const a = state.a;
    await write(a.session, "/reports/q3.txt", "q3 numbers\n");
    await write(a.session, "/other/secret.txt", "not for agents\n");
    const k = (await http("POST", "/api/keys", { key: a.session, body: { name: "report-reader", folder: "reports", readOnly: true, ttl: 300 } })).j;
    ok(k.folder === "/reports" && k.readOnly && k.expires - k.created === 300_000, "created read-only key for /reports ending in 5 minutes", { expires: new Date(k.expires).toISOString() });
    state.lim = k; save();
    const r1 = await read(k.key, "/reports/q3.txt");
    ok(r1.status === 200 && r1.t === "q3 numbers\n", "read in reports: works");
    const w1 = await write(k.key, "/reports/new.txt", "nope");
    ok(w1.status === 403 && w1.j.errno === "EROFS", "save in reports: refused", w1.j);
    const r2 = await read(k.key, "/other/secret.txt");
    ok(r2.status === 403 && r2.j.errno === "EACCES", "read outside reports: refused", r2.j);
    // More scope checks.
    const ls = await d(k.key, "list", { path: "/" });
    ok(ls.status === 200 && ls.j.entries.map((e) => e.path).join() === "/reports", "listing / shows only the way to reports", ls.j.entries.map((e) => e.path));
    ok((await d(k.key, "list", { path: "/other" })).status === 403, "listing /other: refused");
    ok((await d(k.key, "readmany", {}, { method: "POST", body: { paths: ["/reports/q3.txt", "/other/secret.txt"] } })).status === 403, "readmany that includes a file outside: refused");
    ok((await d(k.key, "chunk", {}, { method: "PUT", body: "x", raw: true })).status === 403, "chunk upload with a read-only key: refused");
    ok((await d(k.key, "rm", { path: "/reports/q3.txt" }, { method: "POST" })).status === 403, "delete with read-only key: refused");
    ok((await d(k.key, "mv", { path: "/reports/q3.txt", to: "/reports/q4.txt" }, { method: "POST" })).status === 403, "rename with read-only key: refused");
    const s = await d(k.key, "search", { path: "/", q: "numbers" });
    if (s.status === 400 && /bad op/.test(s.t)) console.log("skip search: this branch's drive has no search op yet (scope rule is in AccountDrive.allow)");
    else ok(s.status === 200 && s.j.results.every((x) => x.path.startsWith("/reports/")), "search from / is narrowed to reports", s.j);
    // A writable key for reports: rename across the folder boundary.
    const kw = (await http("POST", "/api/keys", { key: a.session, body: { name: "report-writer", folder: "/reports" } })).j;
    ok((await write(kw.key, "/reports/w.txt", "w")).status === 200, "writable reports key saves in reports");
    const mvOut = await d(kw.key, "mv", { path: "/reports/w.txt", to: "/other/w.txt" }, { method: "POST" });
    ok(mvOut.status === 403, "rename from reports to outside: refused", mvOut.j);
    const mvIn = await d(kw.key, "mv", { path: "/other/secret.txt", to: "/reports/stolen.txt" }, { method: "POST" });
    ok(mvIn.status === 403, "rename from outside into reports: refused", mvIn.j);
    ok((await d(kw.key, "mv", { path: "/reports", to: "/reports2" }, { method: "POST" })).status === 403, "renaming the reports folder itself away: refused");
    ok((await d(kw.key, "mv", { path: "/reports/w.txt", to: "/reports/w2.txt" }, { method: "POST" })).status === 200, "rename inside reports: works");
    ok((await d(kw.key, "restore", { t: Date.now() - 60000 }, { method: "POST" })).status === 403, "restore with a folder key: refused");
    ok((await http("POST", "/api/keys", { key: a.session, body: { ttl: 60 } })).status === 400, "ttl under 5 minutes: refused");
    ok((await http("POST", "/api/keys", { key: a.session, body: { ttl: 13 * 3600 } })).status === 400, "ttl over 12 hours: refused");
    state.limCreated = Date.now(); save();
  },
  // After 5 minutes the limited key is refused for everything.
  async expiry() {
    const k = state.lim;
    const wait = k.expires - Date.now() + 2000;
    if (wait > 0) { console.log(`waiting ${Math.round(wait / 1000)} s for the key to expire`); await sleep(wait); }
    const r = await read(k.key, "/reports/q3.txt");
    ok(r.status === 401 && r.j.error === "key expired", "after 5 minutes the read in reports is refused", r.j);
    ok((await d(k.key, "list", { path: "/reports" })).status === 401, "and listing is refused too");
    ok((await read(state.k2.key, "/reports/q3.txt")).status === 200, "other keys still work");
  },
  // Refused requests: with a valid key, a request refused for folder scope or read-only reached the drive
  // and counts as one operation (a refused batch too, whatever its size). A bad, turned-off or expired key
  // is stopped before the drive and never counts.
  async refused() {
    const a = state.a, s = a.session;
    const k = (await http("POST", "/api/keys", { key: s, body: { name: "ro-meter", folder: "reports", readOnly: true, ttl: 300 } })).j;
    await usage(s);
    // Deltas include the usage call itself (1). A background alarm of the drive (the usage flush, about 7
    // operations) can land inside a window; a refused request changes nothing, so it is measured again once.
    const cost = async (fn) => {
      for (let i = 0; ; i++) {
        const u = (await usage(s)).ops, r = await fn(), delta = (await usage(s)).ops - u;
        if (delta <= 3 || i) return { r, delta };
      }
    };
    const w = await cost(() => write(k.key, "/reports/x.txt", "nope"));
    ok(w.r.status === 403, "save with a read-only key: refused");
    ok(w.delta >= 2 && w.delta <= 3, "a refused save (read-only) = 1 operation", { delta: w.delta });
    const rd = await cost(() => read(k.key, "/other/secret.txt"));
    ok(rd.r.status === 403, "read outside the key's folder: refused");
    ok(rd.delta >= 2 && rd.delta <= 3, "a refused read (scope) = 1 operation", { delta: rd.delta });
    const items = [0, 1, 2, 3, 4].map((i) => ({ op: "mkdir", path: `/reports/b${i}` }));
    const hj = Buffer.from(JSON.stringify({ items })); const hb = Buffer.alloc(4); hb.writeUInt32BE(hj.length);
    const b = await cost(() => d(k.key, "batch", {}, { method: "POST", body: Buffer.concat([hb, hj]), raw: true }));
    ok(b.r.status === 403 && b.delta >= 2 && b.delta <= 3, "a refused batch of 5 changes = 1 operation", { status: b.r.status, delta: b.delta });
    const u3 = (await usage(s)).ops;
    ok((await read("rssd_" + a.drive + "_" + "A".repeat(43), "/reports/q3.txt")).status === 401, "unknown key: refused");
    const rv = await http("DELETE", `/api/keys/${k.id}`, { key: s });
    ok((await read(k.key, "/reports/q3.txt")).status === 401, "turned-off key: refused", rv.j && rv.j.id);
    const u4 = (await usage(s)).ops;
    // The revoke counts 1 plus the SQLite row it writes (2), the usage call 1.
    // Plus 2 for the restore point recorded after the last change, when it lands in this window.
    ok(u4 - u3 >= 2 && u4 - u3 <= 7, "bad and turned-off keys = 0 operations (the delta is the revoke and usage calls)", { delta: u4 - u3 });
  },
  // Metering: weighted by cost (docs/billing.md); a big-file read counts per chunk; feed messages don't count.
  async metering() {
    const s = state.a.session;
    await usage(s);
    const u0 = (await usage(s)).ops;
    ok((await usage(s)).ops - u0 === 1, "a usage call counts one operation");
    const big = Buffer.alloc(9 * 1024 * 1024, 1);
    // 3 new 4 MB chunks: 1 + 10 + 8 each (plus rows), then the commit; a read of the 3 chunks: 1 + 3.
    const ks = [];
    for (let off = 0; off < big.length; off += 4 * 1024 * 1024) { const part = big.subarray(off, off + 4 * 1024 * 1024); ks.push([(await d(s, "chunk", {}, { method: "PUT", body: part, raw: true })).j.key, part.length]); }
    await d(s, "commit", { path: "/big.bin" }, { method: "POST", body: { size: big.length, chunks: ks } });
    const u1 = (await usage(s)).ops;
    ok(u1 - u0 >= 3 * 19 + 1, "3 chunk uploads + 1 commit = at least 58 operations", { delta: u1 - u0 });
    const r = await fetch(`${BASE}/d/-/read?path=/big.bin`, { headers: { authorization: "Bearer " + s } });
    const n = (await r.arrayBuffer()).byteLength;
    const u2 = (await usage(s)).ops;
    // Plus 2 for the restore point recorded after the commit, charged with the next request.
    ok(n === big.length && u2 - u1 >= 5 && u2 - u1 <= 8, "reading the 9 MB file (3 chunks) = 4 operations", { bytes: n, delta: u2 - u1 });
    const ws = new WebSocket(`${BASE.replace(/^http/, "ws")}/d/-/watch?key=${s}`);
    let msgs = 0; ws.onmessage = () => msgs++;
    await new Promise((res, j) => { ws.onopen = res; ws.onerror = j; });
    const u3 = (await usage(s)).ops;
    for (let i = 0; i < 5; i++) await write(state.k2.key, `/feed/${i}.txt`, "x");
    await sleep(1500);
    const u4 = (await usage(s)).ops;
    ws.close();
    ok(u3 - u2 >= 2 && u3 - u2 <= 3 && u4 - u3 < 5 * 40 && msgs >= 5, "opening the feed = 1 operation; 5 saves; their feed messages = 0", { open: u3 - u2, saves: u4 - u3, msgs });
    const us = await usage(s);
    ok(us.storageBytes >= big.length && us.storageLimit === 10e9 && us.opsLimit === 1e6 && us.plan === "free", "usage shows ops and storage against the Free plan", us);
  },
  // Going over a tiny test limit is refused with a clear error. Storage limit too.
  async quota() {
    const b = await signIn(`b-${run}@example.com`);
    state.b = b; save();
    const p = await http("POST", "/api/admin/plan", { headers: { "x-admin-key": ADMIN }, body: { email: `b-${run}@example.com`, plan: "tiny" } });
    ok(p.status === 200 && p.j.ops === 200, "set plan to the dev test plan (200 operations, 100 KB)", p.j);
    const sp = await write(b.session, "/big.txt", "x".repeat(150_000));
    ok(sp.status === 507 && sp.j.errno === "ENOSPC", "a 150 KB save over the 100 KB storage limit is refused", sp.j);
    let n = 0, last;
    for (let i = 0; i < 300; i++) { last = await d(b.session, "stat", { path: "/" }); if (last.status !== 200) break; n++; }
    ok(last.status === 429 && last.j.errno === "EQUOTA", `operations refused after the limit (${n} worked)`, last.j);
    const k = (await http("POST", "/api/keys", { key: b.session, body: { name: "x" } })).j;
    ok((await read(k.key, "/x")).status === 429, "every key of the account is refused over the limit");
    const u = await usage(b.session);
    // A request is checked against the limit before it runs, so the last one allowed can go a little
    // over; the key created over the limit, the usage call and the alarm that writes usage add a few more.
    ok(u.ops >= 200 && u.ops <= 240 && u.opsLimit === 200, "usage shows the limit reached (account calls over the limit count too)", u);
    ok((await d(state.a.session, "stat", { path: "/" })).status === 200, "another account is not affected");
    await http("POST", "/api/admin/plan", { headers: { "x-admin-key": ADMIN }, body: { email: `b-${run}@example.com`, plan: "personal" } });
    ok((await d(b.session, "stat", { path: "/" })).status === 200, "after an upgrade to Personal (10M) it works again");
  },
  // Whole-drive restore is for people only; agents undo single files. Watch tickets keep keys out of URLs.
  async agentundo() {
    const s = state.a.session;
    const k = (await http("POST", "/api/keys", { key: s, body: { name: "undo-test" } })).j;
    const r = await d(k.key, "restore", { t: Date.now() - 60000 }, { method: "POST" });
    ok(r.status === 403 && r.j && r.j.errno === "EACCES" && /session/.test(r.j.error), "whole-drive restore with a whole-drive read-write agent key: refused", r.j);
    const p = `/u/file-${run}.txt`;
    await write(k.key, p, "one");
    await write(k.key, p, "two");
    const vs = (await d(k.key, "versions", { path: p })).j;
    const old = vs.versions.find((v) => v.version === 1);
    const rv = await d(k.key, "revert", { path: p, vid: old.vid }, { method: "POST" });
    ok(rv.status === 200 && (await read(k.key, p)).t === "one", "an agent key reverts a file", rv.j);
    await d(k.key, "rm", { path: p }, { method: "POST" });
    const ud = await d(k.key, "undelete", { path: p }, { method: "POST" });
    ok(ud.status === 200 && (await read(k.key, p)).t === "one", "an agent key undeletes a file", ud.j);
    await http("DELETE", `/api/keys/${k.id}`, { key: s });
  },
  async ticket() {
    const s = state.a.session;
    const k = (await http("POST", "/api/keys", { key: s, body: { name: "feed-test", folder: "/feed" } })).j;
    const t = await http("POST", "/api/watch-ticket", { key: k.key });
    ok(t.status === 200 && /^rssd_/.test(t.j.ticket) && t.j.expires - Date.now() <= 61000, "an agent key gets a watch ticket", { expires: t.j && t.j.expires });
    ok((await read(t.j.ticket, "/feed/x")).status === 401, "a ticket can't be used as a key");
    ok(!(await http("GET", "/api/keys", { key: s })).j.keys.some((x) => x.kind === "ticket"), "tickets don't show in the key list");
    const wsu = (q) => BASE.replace(/^http/, "ws") + "/d/-/watch?" + q;
    const open = (u) => new Promise((res) => {
      const ws = new WebSocket(u), got = [];
      ws.onopen = () => res({ ws, got, open: true });
      ws.onmessage = (m) => got.push(JSON.parse(m.data));
      ws.onerror = () => res({ open: false });
    });
    const a = await open(wsu("ticket=" + encodeURIComponent(t.j.ticket)));
    ok(a.open, "the change feed opens with the ticket");
    await write(s, `/feed/in-${run}.txt`, "x"); await write(s, `/elsewhere-${run}.txt`, "x");
    await sleep(1500);
    ok(a.open && a.got.some((e) => e.path === `/feed/in-${run}.txt`) && !a.got.some((e) => e.path === `/elsewhere-${run}.txt`), "the feed has the key's folder scope", a.got);
    const b = await open(wsu("ticket=" + encodeURIComponent(t.j.ticket)));
    ok(!b.open, "the same ticket is refused a second time");
    const t2 = (await http("POST", "/api/watch-ticket", { key: k.key })).j;
    await http("DELETE", `/api/keys/${k.id}`, { key: s });
    const c = await open(wsu("ticket=" + encodeURIComponent(t2.ticket)));
    ok(!c.open, "a ticket stops working when its key is turned off");
    await sleep(500); await write(s, `/feed/after-${run}.txt`, "x"); await sleep(1500);
    ok(!a.got.some((e) => e.path === `/feed/after-${run}.txt`), "the open feed is cut off with its key");
    const old = await open(wsu("key=" + encodeURIComponent(s)));
    ok(old.open, "?key= still works for older clients");
    for (const x of [a, b, c, old]) try { x.ws && x.ws.close(); } catch {}
  },
  // A restore must not bring back a turned-off key or roll back usage, and its undo bookmark works.
  async restore() {
    const s = state.a.session;
    const k = (await http("POST", "/api/keys", { key: s, body: { name: "restore-test" } })).j;
    const w = await write(k.key, `/r/before-${run}.txt`, "before");
    await sleep(500);
    const t = w.j.mtime + 500; // on the drive's clock
    await sleep(1500);
    await http("DELETE", `/api/keys/${k.id}`, { key: s });
    await write(s, `/r/after-${run}.txt`, "after");
    const u0 = (await usage(s)).ops;
    const r = await d(s, "restore", { t }, { method: "POST" });
    ok(r.status === 200 && r.j.how === "recorded" && r.j.exact === true, "restored the drive to 2 s before the key was turned off", r.j);
    await sleep(1000);
    ok((await read(s, `/r/before-${run}.txt`)).status === 200 && (await read(s, `/r/after-${run}.txt`)).status === 404, "files are back to that time");
    ok((await read(k.key, `/r/before-${run}.txt`)).status === 401, "the turned-off key stays off after the restore");
    ok((await usage(s)).ops >= u0, "usage was not rolled back", { before: u0, after: (await usage(s)).ops });
    const u = await d(s, "restore", { bookmark: r.j.undo }, { method: "POST" });
    ok(u.status === 200, "undo with the bookmark the restore returned", u.j);
    await sleep(1000);
    ok((await read(s, `/r/after-${run}.txt`)).status === 200, "the undo brings the later file back");
    ok((await read(k.key, `/r/before-${run}.txt`)).status === 401, "the turned-off key stays off after the undo");
    const ag = (await http("POST", "/api/keys", { key: s, body: { name: "restore-agent" } })).j;
    const ra = await d(ag.key, "restore", { bookmark: r.j.undo }, { method: "POST" });
    ok(ra.status === 403 && ra.j && ra.j.errno === "EACCES", "an agent key can't restore by bookmark either", ra.j);
  },
};

const which = process.argv[2] || "all";
const order = ["signup", "revoke", "limited", "refused", "metering", "quota", "agentundo", "ticket", "restore", "expiry"];
for (const t of which === "all" ? order : which.split(",")) { console.log(`== ${t}`); try { await tests[t](); } catch (e) { ok(false, `${t} threw ${e.stack}`); } }
console.log(fails ? `${fails} FAILED` : "all passed");
process.exitCode = fails ? 1 : 0;
