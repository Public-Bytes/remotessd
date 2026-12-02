// Metering tests against a dev deployment (wrangler.dev.jsonc): operations weighted by what they cost,
// change-feed limits, the over-limit allowance for account calls, and the email guards.
// Usage: BASE=https://... DRIVE_KEY=<dev KEY> ADMIN_KEY=... TEST_KEY=... node worker/test/test-metering.mjs
// Needs DRIVES to include "main", and accounts may be created (MAX_ACCOUNTS of at least 3).
import { createHash, randomBytes } from "node:crypto";

const { BASE, DRIVE_KEY, ADMIN_KEY, TEST_KEY } = process.env;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let fails = 0;
const ok = (c, m, extra) => { console.log(`${c ? "ok  " : "FAIL"} ${m}${extra !== undefined ? "  " + JSON.stringify(extra) : ""}`); if (!c) fails++; };
const run = Date.now().toString(36);
const W = { rowWritten: 2, rowRead: 1 / 500, r2Write: 10, r2Read: 1, alarm: 1, mb: 0.5, upMb: 2 };
const near = (a, b) => Math.abs(a - b) < 1e-6;

async function d(op, q = {}, init = {}, key) {
  const headers = { "x-cost": "1", ...(key ? { authorization: "Bearer " + key } : { "x-key": DRIVE_KEY }), ...(init.headers || {}) };
  const r = await fetch(`${BASE}/d/${key ? "-" : "main"}/${op}?` + new URLSearchParams(q), { method: init.method || "GET", headers, body: init.body });
  const raw = Buffer.from(await r.arrayBuffer());
  let j = null;
  try { j = op === "read" && r.headers.get("x-meta") ? JSON.parse(r.headers.get("x-meta")) : JSON.parse(raw.toString()); } catch {}
  return { status: r.status, j: j || {}, cost: (j && j._cost) || null };
}
const api = async (method, path, { key, body, headers = {} } = {}) => {
  const r = await fetch(BASE + path, { method, headers: { ...headers, ...(key ? { authorization: "Bearer " + key } : {}), ...(body ? { "content-type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined });
  let j = null; try { j = await r.json(); } catch {}
  return { status: r.status, j };
};
const monthOps = async () => (await (await fetch(`${BASE}/__stats`, { headers: { "x-admin-key": ADMIN_KEY } })).json()).drives.main.monthOps;
// The operations a _cost record should come to, from its counters.
const expected = (c) => 1 + c.rowsWritten * W.rowWritten + c.rowsRead * W.rowRead + c.r2Write * W.r2Write + c.r2Read * W.r2Read + c.alarms * W.alarm + c.mb * W.mb + c.upMb * W.upMb;
async function account(email) {
  const r = await api("POST", "/api/auth/request", { body: { email }, headers: { "x-test-key": TEST_KEY } });
  const token = new URL(r.j.testLink).searchParams.get("token");
  return (await api("POST", "/api/auth/verify", { body: { token } })).j;
}

const P = "/metering-" + run;
// 1. A stat is one operation; a save adds two per SQLite row written.
await d("stat", { path: "/" }); // may carry the alarm that writes usage
const s = await d("stat", { path: "/" });
ok(s.status === 200 && s.cost && s.cost.ops >= 1 && s.cost.ops < 1.1 && s.cost.rowsWritten === 0, "a stat counts one operation", s.cost);
const w = await d("write", { path: P + "/a.txt" }, { method: "POST", body: "hello" });
ok(w.status === 200 && w.cost.rowsWritten > 0 && near(w.cost.ops, expected(w.cost)), "a small save counts 1 + 2 per row written + 1 per 500 rows read", w.cost);
const w2 = await d("write", { path: P + "/a.txt" }, { method: "POST", body: "hello again" });
ok(w2.cost.ops > 5 && near(w2.cost.ops, expected(w2.cost)), "an overwrite (which keeps history) counts more than 5", w2.cost);
// A client's inode number costs no extra row: the new entry's id becomes ino - 1.
const ino = 2 ** 52 + Math.floor(Math.random() * 2 ** 40);
const w3 = await d("write", { path: P + "/b.txt" }, { method: "POST", body: "hello" });
const w4 = await d("write", { path: P + "/c.txt", ino }, { method: "POST", body: "hello" });
ok(w4.status === 200 && w4.j.id + 1 === ino && w4.cost.rowsWritten === w3.cost.rowsWritten, "a new file with the client's inode number keeps it and writes no extra row", { plain: w3.cost.rowsWritten, ino: w4.cost.rowsWritten });
const w5 = await d("write", { path: P + "/d.txt", ino }, { method: "POST", body: "hello" });
ok(w5.status === 200 && w5.j.id + 1 !== ino, "an inode number already taken is not given twice", w5.j.id);

// 2. A big file read counts one operation per R2 object it streams.
const big = randomBytes(3 * 1024 * 1024);
ok((await d("write", { path: P + "/big.bin" }, { method: "POST", body: big })).status === 200, "wrote a 3 MB file");
const st = await d("stat", { path: P + "/big.bin" });
const n = st.j.chunks.length;
const rAll = await d("read", { path: P + "/big.bin" });
ok(rAll.cost && rAll.cost.r2Read === n && rAll.cost.ops >= 1 + n, `a full read of ${n} chunks counts 1 + ${n}`, rAll.cost);
const rOne = await d("read", { path: P + "/big.bin" }, { headers: { range: "bytes=10-20" } });
ok(rOne.status === 206 && rOne.cost.r2Read === 1, "a range inside one chunk counts one R2 read", rOne.cost);

// 3. An uploaded chunk: 1 + 10 for the R2 write + 2 per MB; the same chunk again: 1 + 2 per MB; a chunk
// read: 1 + 1. Measured on a fresh drive with /api/usage, whose deltas include the usage call (1), rows,
// fractions rounded up and possibly the alarm that writes usage (about 7).
const a = await account(`metering-a-${run}@example.com`);
const usage = async () => (await api("GET", "/api/usage", { key: a.session })).j.ops;
const chunk = (init, q = "") => fetch(`${BASE}/d/-/chunk${q}`, { ...init, headers: { authorization: "Bearer " + a.session } });
const c = randomBytes(1024 * 1024);
let m0 = await usage();
const stored = (await (await chunk({ method: "PUT", body: c })).json()).stored;
let m1 = await usage();
ok(stored && m1 - m0 >= 1 + 10 + 2, "a new 1 MB chunk counts at least 13 operations", { delta: m1 - m0 });
const again = (await (await chunk({ method: "PUT", body: c })).json()).stored;
const m2 = await usage();
ok(!again && m2 - m1 >= 3 && m2 - m1 < 16, "the same chunk again counts about 4 (no R2 write)", { delta: m2 - m1 });
const key = `${a.drive}/c/${createHash("sha256").update(c).digest("hex")}`;
m0 = await usage();
await (await chunk({}, `?k=${encodeURIComponent(key)}`)).arrayBuffer();
m1 = await usage();
ok(m1 - m0 >= 3 && m1 - m0 < 12, "a chunk read counts 2 (request + R2 read)", { delta: m1 - m0 });

// 4. A batch counts what its items write.
const items = [], datas = [];
for (let i = 0; i < 20; i++) { const b = Buffer.from("file " + i); items.push({ op: "commit", path: `${P}/b/${i}`, f: { len: b.length } }); datas.push(b); }
const hdr = Buffer.from(JSON.stringify({ items })), hl = Buffer.alloc(4); hl.writeUInt32BE(hdr.length);
const bt = await d("batch", {}, { method: "POST", body: Buffer.concat([hl, hdr, ...datas]) });
ok(bt.status === 200 && bt.cost.ops > 20 * 5 && near(bt.cost.ops, expected(bt.cost)), "a batch of 20 new files counts by rows written (> 100)", bt.cost);
const mv = await d("mv", { path: P + "/b", to: P + "/b2" }, { method: "POST" });
ok(mv.status === 200 && mv.cost.ops > 20 * 2, "renaming a folder of 20 counts per entry moved", mv.cost);

// 5. Change feed: anything but "ping" closes the socket; at most 20 sockets per key.
const open = () => new Promise((res) => { const ws = new WebSocket(`${BASE.replace("https", "wss")}/d/-/watch?key=${a.session}`); ws.onopen = () => res(ws); ws.onerror = () => res(null); setTimeout(() => res(null), 10000); });
const first = await open();
ok(!!first, "a change-feed socket opens");
first.send("ping");
const pong = await new Promise((res) => { first.onmessage = (e) => res(String(e.data)); setTimeout(() => res(null), 5000); });
ok(pong === "pong", "ping is answered");
const closed = new Promise((res) => { first.onclose = (e) => res(e.code); setTimeout(() => res(null), 5000); });
first.send("hello");
ok((await closed) === 1008, "any other message closes the socket (1008)");
const socks = [];
for (let i = 0; i < 21; i++) socks.push(await open());
ok(socks.slice(0, 20).every(Boolean) && !socks[20], "the 21st socket for one key is refused", socks.map(Boolean).filter(Boolean).length);
for (const x of socks) if (x) x.close();

// 6. Over the limit: drive operations refused, account calls still answered; the index limit follows the plan.
const b = await account(`metering-b-${run}@example.com`);
await api("POST", "/api/admin/plan", { headers: { "x-admin-key": ADMIN_KEY }, body: { email: `metering-b-${run}@example.com`, plan: "tiny" } });
let last;
for (let i = 0; i < 300; i++) { last = await d("stat", { path: "/" }, {}, b.session); if (last.status !== 200) break; }
ok(last.status === 429 && last.j.errno === "EQUOTA", "drive operations are refused over the limit", last.j);
const u = await api("GET", "/api/usage", { key: b.session });
ok(u.status === 200 && u.j.ops >= 200 && u.j.sqliteLimit === 4 * 1024 * 1024, "usage still answers over the limit, with the plan's index limit", u.j);
await api("POST", "/api/admin/plan", { headers: { "x-admin-key": ADMIN_KEY }, body: { email: `metering-b-${run}@example.com`, plan: "personal" } });
const u2 = await api("GET", "/api/usage", { key: b.session });
ok(u2.j.sqliteLimit === 1e9, "Personal's index limit is 1 GB", u2.j.sqliteLimit);
ok((await d("stat", { path: "/" }, {}, b.session)).status === 200, "after an upgrade it works again at once");

// 7. Emails: at most 5 a day per address.
const e = `metering-c-${run}@example.com`;
let er;
for (let i = 0; i < 6; i++) er = await api("POST", "/api/auth/request", { body: { email: e }, headers: { "x-test-key": TEST_KEY } });
ok(er.status === 429 && er.j.errno === "ERATE", "the 6th sign-in email for one address is refused", er.j);

console.log(fails ? `${fails} FAILED` : "all passed");
process.exit(fails ? 1 : 0);
