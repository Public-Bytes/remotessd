// A drive that belongs to an account. It extends the drive Durable Object with:
// - keys: the person's sessions and agent keys, stored as SHA-256 hashes in the drive's own SQLite, so the
//   key check on every request needs no extra hop. An agent key can be limited to one folder, made
//   read-only, set to expire (5 min to 12 h) and turned off on its own.
// - metering: operations per calendar month (UTC), weighted by what a request costs to serve (see WEIGHT
//   and docs/billing.md). Every request that reaches the drive and passes the key check counts one
//   operation; the SQLite rows it writes and reads, the R2 objects it writes and reads and the bytes it
//   uploads add fractions of an operation on top, measured, not estimated. Background work a drive does
//   for its files (moving history to R2, cleanup) is added the same way when it runs.
//   Over the plan's monthly limit every operation is refused with HTTP 429 EQUOTA.
// - storage: a running total of file bytes, current files plus kept history, checked against the plan on
//   every save (HTTP 507 ENOSPC).
// The Worker (app.js) hashes the bearer key and passes { h, op, method } as the third argument of op().
import { RemotessdDrive as BaseDrive } from "./drive.js";
import { limitsFor } from "./plans.js";
import { cloneOp, cloneInternal } from "./clone.js";
import { folders, inScope, ancestorOf, below, scopeOf, mapScope, scopeLabel } from "./scope.js";
import { serverKey, serverCrypt } from "./e2ee-server.js";
import { sealEnvelope, openEnvelope, newDriveKey } from "../../cli/e2ee.mjs";

const err = (status, errno, error, extra) => ({ status, errno, error, ...extra });
const month = () => new Date().toISOString().slice(0, 7);
const nextMonth = () => { const d = new Date(); return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1)).toISOString().slice(0, 10); };
const b64url = (b) => btoa(String.fromCharCode(...b)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
export const sha = async (s) => hex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)));
// Constant-time comparison of a secret sent by a client with the configured one. Both are hashed first so
// the comparison runs over equal lengths and doesn't reveal the secret's length either.
export async function safeEq(given, secret) {
  if (!secret || typeof given !== "string" || !given) return false;
  const d = async (s) => new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)));
  const [a, b] = await Promise.all([d(given), d(secret)]);
  if (crypto.subtle.timingSafeEqual) return crypto.subtle.timingSafeEqual(a, b);
  let x = 0; for (let i = 0; i < a.length; i++) x |= a[i] ^ b[i];
  return x === 0;
}
// TEST_KEY makes sign-in answers carry the link, which would let anyone holding it sign in as anyone.
// A deployment marked ENV=production ignores it, and says so in the log.
let testKeyWarned = false;
export async function testKeyOk(env, req) {
  if (!env.TEST_KEY) return false;
  if (env.ENV === "production") {
    if (!testKeyWarned) { testKeyWarned = true; console.error(JSON.stringify({ alert: "TEST_KEY is set on a production deployment (ENV=production); it is ignored. Delete it: wrangler secret delete TEST_KEY" })); }
    return false;
  }
  return safeEq(req.headers.get("x-test-key"), env.TEST_KEY);
}
const norm = (p) => "/" + String(p || "").split("/").filter(Boolean).join("/");
const MIN_TTL = 300, MAX_TTL = 12 * 3600;
const SESSION_TTL = 30 * 24 * 3600 * 1000;
// Operations that only read. Every other operation is treated as a write (fail-safe for new ops).
export const READ_OPS = new Set(["stat", "list", "tree", "read", "readmany", "search", "stats", "versions", "deleted", "clonestatus"]);
// Operations only the Worker's own code or a dev key may use: "where" reports the drive's location,
// "chunkstored" records a chunk the Worker has just put in R2 (part of a chunk upload or a write),
// "cleanup" runs the history and chunk cleanup now instead of at its next alarm.
const DEV_OPS = new Set(["where", "cleanup"]);
const WORKER_OPS = new Set(["chunkstored"]);
// A re-key writes its re-encrypted copy of the drive here (see e2ee_rekey); clients hide it.
export const REKEY_DIR = "/.rssd-rekey";
const UL_TTL = 15 * 60_000; // an upload ticket's lifetime; each chunk uploaded with it starts the time again
const isWrite = (name, auth) => (name === "tick" ? auth.method === "PUT" : !READ_OPS.has(name));
// Account operations: called by the Worker. Internal ones are never counted; the rest count one each.
// clone_apply, clone_end and clone_charge come from a clone or extract job (src/clone.js), which reports its own usage.
// The label of the server's own envelope, as the CLI and web app write it.
const SERVER_LABEL = "remoteSSD (for web apps and AI connectors)";
const ACCOUNT_OPS = new Set(["signin", "set_plan", "reapply", "meter", "join_key", "widen_key", "member_revoke", "keys_create", "keys_list", "keys_revoke", "link_create", "ul_ticket", "ul_claim", "watch_ticket", "usage", "size", "whoami", "logout", "clone_apply", "clone_end", "clone_charge",
  "e2ee_get", "e2ee_enable", "e2ee_put", "e2ee_del", "e2ee_request", "e2ee_requests", "e2ee_rekey", "e2ee_srv", "e2ee_grant"]);
const INTERNAL_OPS = new Set(["signin", "set_plan", "reapply", "meter", "join_key", "widen_key", "member_revoke", "clone_apply", "clone_end", "clone_charge"]);
// What one operation is worth: 0.5 millionths of a dollar, the Worker request and Durable Object request
// every call makes ($0.30 + $0.15 per million) plus some CPU time. The rest of a request's cost is
// counted in operations at list prices (docs/billing.md has the sources):
//   SQLite row written $1.00/M -> 2; row read $0.001/M -> 1/500; R2 write (class A) $4.50/M -> 10
//   (with the time the object waits for it); R2 read (class B) $0.36/M -> 1; an alarm run (a Durable
//   Object request and its wait) -> 1; a MB hashed, chunked or base64-encoded (about 10 ms of CPU at
//   $0.02 per CPU-second) -> 0.5; a MB uploaded as a chunk, which also holds R2 space before any commit
//   counts it (up to about 1.3 days until cleanup, $0.015 per GB-month) -> 2; a second of a clone job's
//   Durable Object duration ($12.50 per million GB-s at 128 MB, rounded up to 0.128 GB) -> 3.2.
export const WEIGHT = { rowWritten: 2, rowRead: 1 / 500, r2Write: 10, r2Read: 1, alarm: 1, mb: 0.5, upMb: 2, doSec: 3.2 };
// Account calls (/api: usage, keys, whoami) count one operation each and are still answered over the
// limit, up to this many a day, so a person can always see their usage and upgrade.
const OVER_LIMIT_ACCOUNT_CALLS = 2000;
// Change-feed connections: per key and per drive (times seats on Team).
const SOCKETS_PER_KEY = 20, SOCKETS_PER_DRIVE = 200;
const FEED_TICK = 25; // ms a batch socket's changes wait to be sent together
const MB = 1024 * 1024;
const b64len = (s) => (typeof s === "string" ? Math.floor(s.length * 3 / 4) : 0);
// The byte range a read asks for, as drive.js serves it: Range: bytes=a-b|a-|-n, or ?off=&len=.
export function span(size, rng = {}) {
  let start = 0, end = size;
  const rh = String(rng.range || "").match(/^bytes=(\d*)-(\d*)$/);
  if (rh && (rh[1] || rh[2])) {
    if (rh[1]) { start = Number(rh[1]); if (rh[2]) end = Math.min(Number(rh[2]) + 1, size); } else start = Math.max(size - Number(rh[2]), 0);
  } else if (rng.off != null) { start = Number(rng.off); if (rng.len != null) end = Math.min(start + Number(rng.len), size); }
  return [start, end];
}
// R2 objects a big-file read streams for [start, end).
export function segments(chunks, start, end) {
  let n = 0;
  for (let i = 0, cs = 0; i < chunks.length && cs < end; cs += chunks[i][1], i++) if (Math.min(end, cs + chunks[i][1]) > Math.max(start, cs)) n++;
  return n;
}
const isActive = (k) => !k.revoked && !(k.expires && Date.now() >= k.expires);
const KEY_KEEP = 24 * 3600 * 1000; // a revoked or expired key stays listed this long, then its row is deleted
// member: the team member's email for a key made by (or for) a member of a Team drive; null for the owner's keys.
// folder: the key's folder, or its folders joined with ", " ("/" is the whole drive); folders: the same as a list.
const publicKey = (k) => ({ id: k.id, kind: k.kind, name: k.name, folder: scopeLabel(k.scope), folders: folders(k.scope) || ["/"], readOnly: !!k.ro, expires: k.expires || null,
  revoked: k.revoked || null, created: k.created, active: isActive(k), member: k.member || null });

export class AccountDrive extends BaseDrive {
  constructor(ctx, env) {
    super(ctx, env);
    // Every SQLite statement and R2 call of this object goes through these wrappers, which keep the
    // cursors (their rowsRead/rowsWritten counters are what Cloudflare bills) and count R2 calls.
    const raw = ctx.storage.sql, self = this;
    this.cursors = [];
    this.used = { rowsRead: 0, rowsWritten: 0, r2Write: 0, r2Read: 0, alarms: 0, mb: 0, upMb: 0, doSec: 0 };
    this.sql = { exec(...a) { const c = raw.exec(...a); self.cursors.push(c); return c; }, get databaseSize() { return raw.databaseSize; } };
    const b = env.CHUNKS;
    this.env = b ? { ...env, CHUNKS: {
      put: (...a) => { this.used.r2Write++; this.used.mb += (a[1] && a[1].byteLength || 0) / MB; return b.put(...a); },
      // Bytes read back (packs of small files, old versions, merges) are processed here: charged per MB.
      get: async (...a) => { this.used.r2Read++; const o = await b.get(...a); if (o) this.used.mb += (o.range && o.range.length != null ? o.range.length : o.size) / MB; return o; },
      head: (...a) => { this.used.r2Read++; return b.head(...a); },
      list: (...a) => { this.used.r2Write++; return b.list(...a); },
      delete: (...a) => b.delete(...a), // free
    } } : env;
    this.sqliteHard = this.sqliteMax;
    this.acctCalls = { day: "", n: 0 };
    this.attached = new WeakMap();
    this.badKeys = new Map();
    if (this.empty) { this.acct = {}; this.keys = new Map(); this.keysById = new Map(); } else this.openAccount();
  }
  // A drive's tables are created by its first call from the service itself (signing in creates the account's
  // drive) or with the dev key, never by a request with a key: a key with a made-up drive id finds an empty
  // object, is refused like any unknown key, and leaves nothing stored.
  deferTables(ctx) { return !ctx.storage.sql.exec("SELECT 1 FROM sqlite_master WHERE type='table' AND name='files'").toArray().length; }
  // Returns null when this call may run (creating the tables if it is the first allowed one), else the refusal.
  opened(auth) {
    if (!this.empty) return null;
    if (!auth || !(auth.internal === true || (auth.dev && this.env.DEV === "1"))) return err(401, "EAUTH", "unknown key");
    this.openTables();
    this.openAccount();
    return null;
  }
  // Wrong keys per network (the client IP the Worker passes in auth.ip), in memory only. The Worker's own
  // counts (src/badkey.js) are per isolate, and a client opening new connections reaches many isolates;
  // this object sees every request for its drive, so past 20 wrong keys a minute from one network it
  // refuses every key from that network until the minute is over (429 ERATE, so a guess that happens to be
  // right is refused too), and the Worker then answers that network and drive itself.
  badKeyCount(auth, r) {
    if (!r || r.status !== 401 || !auth || !auth.ip) return r;
    const now = Date.now();
    let c = this.badKeys.get(auth.ip);
    if (!c || c.until <= now) { c = { n: 0, until: now + 60_000 }; this.badKeys.set(auth.ip, c); if (this.badKeys.size > 1000) this.badKeys.clear(); }
    return ++c.n > 20 ? this.badKeyOver(auth) : r;
  }
  badKeyOver(auth) {
    const c = auth && auth.ip && this.badKeys.get(auth.ip), now = Date.now();
    if (!c || c.n <= 20 || c.until <= now) return null;
    return err(429, "ERATE", "too many requests with a wrong key for this drive from your network; wait a minute", { retry_after: Math.ceil((c.until - now) / 1000) });
  }
  openAccount() {
    this.sql.exec(`CREATE TABLE IF NOT EXISTS keys(id TEXT PRIMARY KEY, hash TEXT NOT NULL UNIQUE, kind TEXT NOT NULL, name TEXT,
      scope TEXT, ro INTEGER NOT NULL DEFAULT 0, expires INTEGER, revoked INTEGER, created INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS acct(k TEXT PRIMARY KEY, v TEXT);
      CREATE TABLE IF NOT EXISTS e2ee(fp TEXT PRIMARY KEY, label TEXT, env TEXT NOT NULL, created INTEGER NOT NULL, by TEXT);
      CREATE TABLE IF NOT EXISTS e2ee_req(fp TEXT PRIMARY KEY, pk TEXT NOT NULL, label TEXT, created INTEGER NOT NULL, by TEXT);
      CREATE TABLE IF NOT EXISTS e2ee_next(fp TEXT PRIMARY KEY, label TEXT, env TEXT NOT NULL, created INTEGER NOT NULL, by TEXT, pk TEXT, key_id TEXT);`);
    // pk: the recipient's public key, so a re-key can seal the new drive key for it; key_id: the access key
    // that device uses, turned off when its envelope is removed.
    const ecols = this.sql.exec("PRAGMA table_info(e2ee)").toArray().map((c) => c.name);
    for (const c of ["pk", "key_id"]) if (!ecols.includes(c)) this.sql.exec(`ALTER TABLE e2ee ADD COLUMN ${c} TEXT`);
    // Drives created before team members existed have no member column.
    if (!this.sql.exec("PRAGMA table_info(keys)").toArray().some((c) => c.name === "member")) this.sql.exec("ALTER TABLE keys ADD COLUMN member TEXT");
    this.load();
  }
  load() {
    this.keys = new Map();
    this.keysById = new Map();
    for (const k of this.sql.exec("SELECT * FROM keys").toArray()) { this.keys.set(k.hash, k); this.keysById.set(k.id, k); }
    this.acct = Object.fromEntries(this.sql.exec("SELECT k,v FROM acct").toArray().map((r) => [r.k, r.v]));
    // Like the hot set's count (drive.js), the stored total is written with the usage; after a stop before
    // that write it is counted again.
    const b = this.sql.exec("SELECT v FROM meter WHERE k='bytes'").toArray()[0];
    this.bytes = b && !this.countsLost ? b.v : this.recountBytes();
    this.month = month();
    const m = this.sql.exec("SELECT v FROM meter WHERE k=?", "ops:" + this.month).toArray()[0];
    this.monthOps = m ? m.v : 0;
    this.applyIndexLimit();
  }
  // The plan's limit on the drive's SQLite index (names, folders, small files), below the hard guard.
  // The hot set of small files kept in SQLite is held to half of it, so content moves to R2 packs before
  // the index fills up.
  applyIndexLimit() {
    const index = this.limits().index || Infinity;
    this.sqliteMax = Math.min(this.sqliteHard, index);
    if (this.hotHard == null) this.hotHard = this.hotMax;
    if (this.hotHard != null) this.hotMax = Math.min(this.hotHard, index / 2);
  }
  // Adds what this object used since the last call (rows, R2 calls, alarm runs, bytes) to the month's
  // operations. Returns the operations added.
  settle() {
    const u = this.used;
    for (const c of this.cursors) { u.rowsRead += c.rowsRead; u.rowsWritten += c.rowsWritten; }
    this.cursors = [];
    const ops = u.rowsWritten * WEIGHT.rowWritten + u.rowsRead * WEIGHT.rowRead + u.r2Write * WEIGHT.r2Write
      + u.r2Read * WEIGHT.r2Read + u.alarms * WEIGHT.alarm + u.mb * WEIGHT.mb + u.upMb * WEIGHT.upMb + u.doSec * WEIGHT.doSec;
    const used = { ...u };
    for (const k in u) u[k] = 0;
    if (ops) { this.rollMonth(); this.monthOps += ops; this.scheduleFlush(); }
    return { ops, used };
  }
  // Setting up a new account (its tables, settings and first session key) is the service's cost, not the
  // person's: a fresh account starts at zero operations. About 50 operations, once per account.
  forgiveUsage() {
    this.cursors = [];
    for (const k in this.used) this.used[k] = 0;
  }
  rollMonth() { const m = month(); if (m !== this.month) { this.flushUsage(); this.month = m; this.monthOps = 0; } }
  // Usage not yet written is written by an alarm 30 s later (or with every 200 operations). Not a timer:
  // a pending timer keeps the object from hibernating, and its idle time is billed. Nor on every request:
  // a write costs two rows. The alarm's own cost (about 7 operations) is charged like any other.
  scheduleFlush() {
    if (this.inAlarm || this.flushDue) return;
    this.flushDue = true;
    const at = Date.now() + 30_000;
    if (this.alarmAt == null || this.alarmAt > at) this.setAlarmAt(at).catch(() => { this.flushDue = false; });
  }
  // The request total of drive.js is written only under a test cap, every 200 requests and with usage.
  tick(op) {
    if (this.requests >= this.cap()) return false;
    this.requests++;
    this.st.ops[op] = (this.st.ops[op] || 0) + 1;
    if (this.requests % 200 === 0 && Number.isFinite(this.cap())) this.flushMeter();
    return true;
  }
  // Setting an alarm is billed as one row written; an alarm run is a request with its own wait.
  arm(soon) { const before = this.alarmAt; super.arm(soon); if (this.alarmAt !== before && this.alarmAt != null) this.used.rowsWritten++; }
  setAlarmAt(at) { this.used.rowsWritten++; return super.setAlarmAt(at); }
  async alarm() {
    if (this.empty) return;
    this.mark("alarm");
    this.used.alarms++;
    this.inAlarm = true;
    try { await super.alarm(); this.pruneKeys(); } finally { this.settle(); this.flushUsage(); this.inAlarm = false; }
  }
  recountBytes() {
    const n = this.sql.exec("SELECT COALESCE(SUM(size),0) AS n FROM files WHERE kind='f'").toArray()[0].n
      + this.sql.exec("SELECT COALESCE(SUM(bytes),0) AS n FROM versions").toArray()[0].n;
    this.sql.exec("INSERT INTO meter(k,v) VALUES('bytes',?) ON CONFLICT(k) DO UPDATE SET v=excluded.v", n);
    return n;
  }
  setAcct(k, v) { this.sql.exec("INSERT INTO acct(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v", k, String(v)); this.acct[k] = String(v); }
  readLimit(lim) { const [fm, fops] = String(this.acct.readFloor || "").split(":"); return fm === month() ? Math.max(lim.ops, Number(fops) || 0) : lim.ops; }
  limits() { return limitsFor(this.env, this.acct.plan || "free", Number(this.acct.seats || 1)); }
  // Lifetime request cap per drive, only when DRIVE_CAP is set: a safety valve for test deployments.
  // Production leaves it unset; plan limits (monthly operations, storage) are the only limits there.
  cap() { return Number(this.env.DRIVE_CAP) || Infinity; }

  // Writes the month's usage, and the request total of drive.js when a test cap needs it.
  flushUsage() {
    this.flushDue = false;
    this.flushCounts();
    this.sql.exec("INSERT INTO meter(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v", "ops:" + this.month, this.monthOps);
    if (Number.isFinite(this.cap())) this.flushMeter();
  }
  // After a plan is lowered mid-month (a paid plan ending), reads keep the old plan's allowance until the month
  // ends, so existing data stays readable while writes are held to the new plan's limit.
  count(write, n = 1) {
    const m = month();
    if (m !== this.month) { this.flushUsage(); this.month = m; this.monthOps = 0; }
    const lim = this.limits();
    const readMax = this.readLimit(lim);
    if (this.monthOps >= (write ? lim.ops : readMax)) {
      const reads = write && this.monthOps < readMax ? " Reading existing files still works." : "";
      return err(429, "EQUOTA", `Monthly operation limit reached: ${lim.ops.toLocaleString("en-US")} operations on the ${lim.planName} plan for ${m}.${reads} ` +
        `Operations resume on ${nextMonth()}, or upgrade the plan.`, { limit: lim.ops, used: Math.ceil(this.monthOps), plan: lim.plan });
    }
    const before = this.monthOps;
    this.monthOps += n;
    if (Math.floor(this.monthOps / 200) !== Math.floor(before / 200)) this.flushUsage();
    else this.scheduleFlush();
    return null;
  }

  // Returns the key row for a valid auth, or an error.
  // watch: the change feed is opening, the one place a watch ticket is accepted.
  // dl: a download link is being read with ?ticket=, the one place a download ticket is accepted.
  // ul: an upload ticket is being redeemed (ul_claim).
  check(auth, watch, dl, ul) {
    if (!auth) return err(401, "EAUTH", "missing key");
    if (auth.dev) return this.env.DEV === "1" ? { id: null, kind: "dev", scope: null, ro: 0 } : err(401, "EAUTH", "dev key not allowed");
    const k = this.keys.get(auth.h);
    if (!k) return err(401, "EAUTH", "unknown key");
    if (k.revoked) return err(401, "EAUTH", "key turned off");
    if (k.expires && Date.now() >= k.expires) return err(401, "EAUTH", "key expired");
    if (k.kind === "ticket" && !watch) return err(401, "EAUTH", "a watch ticket only opens the change feed");
    if (k.kind === "dlticket" && !dl) return err(401, "EAUTH", "a download ticket only works in its download link");
    if (k.kind === "ulticket" && !ul) return err(401, "EAUTH", "an upload ticket only works in its upload link");
    return k;
  }
  // Folder scope and read-only rules. May narrow a search to the key's folder. Returns an error or null.
  allow(k, name, a, auth) {
    // Rolling the whole drive back undoes everyone's work, so only a person can do it. Agents undo single
    // files (revert, undelete).
    if (name === "restore" && k.kind !== "session" && k.kind !== "dev") return err(403, "EACCES", "restoring the whole drive needs a signed-in session; agent keys can revert or undelete single files");
    if (name === "restore" && k.member) return err(403, "EACCES", "only the team's owner can restore the whole drive; members can revert or undelete single files");
    const write = isWrite(name, auth);
    if (write && k.ro) return err(403, "EROFS", "this key is read-only");
    const no = this.e2eeRule(name, a, auth, write, k);
    if (no) return no;
    const s = k.scope;
    if (!s) return null;
    const deny = (p) => err(403, "EACCES", `this key is limited to ${scopeLabel(s)}`, p ? { path: p } : undefined);
    switch (name) {
      case "tick": case "stats": case "chunkhave": case "chunkstored": case "clonestatus": return null; // chunks are by content hash; a chunk key alone reveals nothing
      case "restore": return err(403, "EACCES", "restoring the drive needs a key for the whole drive");
      case "readmany": { const bad = (a.paths || []).map(norm).find((p) => !inScope(s, p)); return bad ? deny(bad) : null; }
      case "batch": { const bad = (a.items || []).map((it) => norm(it && it.path)).find((p) => !inScope(s, p)); return bad ? deny(bad) : null; }
      case "mv": case "extract": return !inScope(s, a.path) ? deny(a.path) : !inScope(s, a.to) ? deny(a.to) : null;
      case "stat": case "list": case "tree": return inScope(s, a.path) || ancestorOf(a.path, s) ? null : deny(a.path);
      case "search": case "deleted": { // from above the key's folders: searched in each of them (driveOp merges)
        const b = below(norm(a.path), s);
        if (b.length > 1) { a.where = a.path; a.each = b; a.path = b[0]; return null; }
        if (b.length === 1) { a.path = b[0]; return null; }
        return inScope(s, a.path) ? null : deny(a.path);
      }
      default: return inScope(s, a.path) ? null : deny(a.path);
    }
  }

  isE2EE() { return this.acct.e2ee === "1"; }
  e2eeEpoch() { return Number(this.acct.e2ee_epoch || 1); }
  // The drive key opened with the server's key, when the owner lets the server hold a copy (src/e2ee-server.js).
  srvCrypt() {
    const e = this.srvEnvelope();
    try { return e ? serverCrypt(this.env, this.acct.drive || this.name, this.e2eeEpoch(), e) : null; } catch { return null; }
  }
  srvEnvelope() {
    if (!this.isE2EE()) return null;
    const sk = serverKey(this.env);
    const row = sk && this.sql.exec("SELECT env FROM e2ee WHERE fp=?", sk.fp).toArray()[0];
    return row ? JSON.parse(row.env) : null;
  }
  // A new drive starts encrypted (docs/e2ee.md): a new drive key, sealed only to the server key, so every
  // client works through the Worker's translation. A device gets its own copy later with e2ee_grant.
  // Without E2EE_SERVER_SEED a new drive starts unencrypted.
  encryptAtStart() {
    const sk = serverKey(this.env);
    if (!sk || this.isE2EE()) return;
    const env = sealEnvelope(newDriveKey(), sk.pk, this.acct.drive || this.name);
    this.sql.exec("INSERT INTO e2ee(fp,label,env,created,by,pk,key_id) VALUES(?,?,?,?,NULL,?,NULL)", sk.fp, SERVER_LABEL, JSON.stringify(env), Date.now(), sk.pkB64);
    this.setAcct("e2ee", "1");
    this.setAcct("e2ee_epoch", "1");
  }
  // The drive key for the search index (src/search.js): null on an unencrypted drive, false when the server
  // can't read the drive (end-to-end mode, or a re-key running, whose new copies the current key can't open).
  searchCrypt() {
    if (!this.isE2EE()) return null;
    if (this.e2eeRekey()) return false;
    return this.srvCrypt() || false;
  }
  e2eeRekey() { try { return this.acct.e2ee_rekey ? JSON.parse(this.acct.e2ee_rekey) : null; } catch { return null; } }
  // Encrypted drives (docs/e2ee.md): the drive holds only ciphertext and encrypted names, so writes must come
  // from a client that encrypts (x-e2ee: 1). In end-to-end mode the server also can't search or clone, and a
  // big file can't be split on the server. Chunk keys and inline hashes chosen by the client (encrypted
  // forms of the plaintext hashes) are accepted only on such drives.
  e2eeRule(name, a, auth, write, k) {
    const clientHash = (it) => it && it.f && it.f.clientHash;
    if (!this.isE2EE()) {
      if (a.clientKey || clientHash(a) || (name === "batch" && (a.items || []).some(clientHash)))
        return err(400, "EINVAL", "client-chosen chunk keys and hashes are only for encrypted drives");
      return null;
    }
    const E = (m) => err(400, "EE2EE", m);
    // The drive searches its encrypted index only when it holds a copy of the key (src/search.js).
    if (name === "search" && this.searchCrypt() === false) return E("the server can't read this drive (end-to-end mode, or a re-key is running), so it doesn't search it; search on your device");
    if ((name === "clone" || name === "extract") && !this.srvCrypt()) return E(`this drive is in end-to-end mode, so the server can't ${name} into it; ${name} on your device into the mounted drive`);
    if (a.serverSplit) return E("this drive is in end-to-end mode: upload big files with the remoteSSD app or CLI, which encrypt each chunk");
    // Reading a chunk (an opaque blob), stats and internal bookkeeping work without the header.
    if (["tick", "stats", "chunkstored", "clonestatus"].includes(name)) return null;
    // x-e2ee carries the number of the drive key the client encrypts with. Without it a client would see
    // only ciphertext (reads) or put plaintext into the drive (writes), so both are refused.
    if (!auth.e2ee) return err(403, "EE2EE", "this drive is in end-to-end mode: open it with a remoteSSD app or CLI that has this device's key", { epoch: this.e2eeEpoch() });
    const sent = Number(auth.e2ee), rk = this.e2eeRekey();
    // During a re-key only the device running it uses the new key's number, for reading and for writing the
    // re-encrypted copy; everyone else keeps reading with the current key and can't write until it finishes.
    if (rk && sent === rk.epoch) return k && k.id === rk.by ? null : err(423, "ELOCKED", "another device is re-encrypting this drive");
    if (sent !== this.e2eeEpoch()) return err(409, "EE2EEKEY", "the drive key changed: fetch this device's envelope again", { epoch: this.e2eeEpoch() });
    if (rk && write) return err(423, "ELOCKED", "this drive is being re-encrypted after a device was removed; writes work again when it finishes", { retry_after: 30 });
    return null;
  }

  async op(name, a = {}, auth) {
    this.mark(name);
    const no = this.badKeyOver(auth) || this.opened(auth);
    if (no) return this.badKeyCount(auth, no);
    if (ACCOUNT_OPS.has(name)) {
      const r = await this.account(name, a, auth);
      if (name === "signin" && r.fresh) this.forgiveUsage();
      if (!INTERNAL_OPS.has(name) && name !== "e2ee_srv" && r.status !== 401) { // internal calls (sign-in, billing, monitoring) are charged with the next request
        const s = this.settle();
        if (this.lastCost) this.lastCost = { ops: this.lastCost.ops + s.ops, ...s.used };
      }
      return this.cost(this.badKeyCount(auth, r), auth);
    }
    const r = await this.driveOp(name, a, auth);
    return this.cost(this.badKeyCount(auth, r), auth);
  }
  // Dev deployments return what a request used (_cost), for the cost measurements in docs/billing.md.
  cost(r, auth) {
    if (this.env.DEV === "1" && auth && auth.cost && this.lastCost) r._cost = this.lastCost;
    this.lastCost = null;
    return r;
  }
  async driveOp(name, a, auth) {
    this.settle(); // anything used since the last request (an alarm, another request's await) is charged first
    // A download on an encrypted drive whose key the server holds is opened by the Worker (src/e2ee-proxy.js):
    // it also reads the file's chunk list (stat) and its chunks (tick).
    const dl = !!(auth && auth.dl) && (name === "read" || (auth.proxy && (name === "stat" || name === "tick")));
    let k = this.check(auth, false, dl);
    if (k.status) return k;
    if (k.kind === "dlticket") { // for the current version of its one file, until it expires (a resumed Range download reads again)
      const c = auth.proxy && this.isE2EE() ? this.srvCrypt() : null; // a translated request's path is encrypted
      if ((name !== "tick" && norm(a.path) !== (c ? c.encPath(k.scope) : k.scope)) || a.vid != null || a.version != null) return err(403, "EACCES", "this download ticket is for another file");
      const by = this.check({ h: (this.keysById.get(k.name) || {}).hash }); // the session that asked for it
      if (by.status) return by;
    }
    if (DEV_OPS.has(name) && k.kind !== "dev") return err(403, "EACCES", "internal operation");
    if (WORKER_OPS.has(name) && !a.uncounted) return err(403, "EACCES", "internal operation");
    // On an encrypted drive paths arrive encrypted. Names are encrypted one part at a time, always the same
    // way, so a key's folder (kept in plaintext) is compared in its encrypted form. Without the server's copy
    // of the drive key it can't be encrypted, and such a key reaches nothing.
    if (k.scope && (k.kind !== "dlticket" || auth.proxy) && this.isE2EE()) { const c = this.srvCrypt(); k = { ...k, scope: c ? mapScope(k.scope, (f) => c.encPath(f)) : "/\u0000" }; }
    const d = this.allow(k, name, a, auth);
    // Metering: every request counts one operation here, and what it uses is added by settle() after it
    // ran (a batch thus counts what its items write). The Worker marks the follow-up steps of a request
    // it already counted (a write's second commit, recording its chunks) with `uncounted`, which no
    // client can set. A request refused for folder scope or a read-only key, with a valid key, reached
    // the drive and counts as one operation; a bad or expired key is stopped above and never counts.
    if (!a.uncounted) {
      const q = this.count(d ? false : isWrite(name, auth), 1);
      if (q) return q;
    }
    if (d) { this.lastCost = { ops: 1, ...this.settle().used }; return d; }
    a.by = k.id || k.kind;
    const down = (name === "tree" || name === "list") && k.scope && ancestorOf(norm(a.path), k.scope);
    const r = down && name === "tree" ? await this.treeDown(norm(a.path), k.scope, a)
      : down ? this.listDown(norm(a.path), k.scope)
      : a.each ? await this.eachFolder(name, a)
      : name === "clone" || name === "extract" || name === "clonestatus" ? await cloneOp(this, name, a, k) : await super.op(name, a); // clone and extract: src/clone.js
    this.extra(name, a, auth, r);
    const s = this.settle();
    this.lastCost = { ops: (a.uncounted ? 0 : 1) + s.ops, ...s.used };
    if (r.status === 200 && (name === "versions" || name === "deleted")) {
      for (const v of [r.current, ...(r.versions || []), ...(r.files || [])]) if (v && v.by) v.byName = this.keyName(v.by);
    }
    // A packed small file's pack also holds other files' bytes: a key limited to a folder never learns its name.
    if (k.scope && r && r.pack) delete r.pack;
    // A listing of a folder above the key's folder shows only the way down to it.
    if (name === "list" && k.scope && r.status === 200 && ancestorOf(norm(a.path), k.scope)) {
      r.entries = r.entries.filter((e) => inScope(k.scope, e.path) || ancestorOf(e.path, k.scope));
    }
    if (name === "stats") Object.assign(r, { month: this.month, monthOps: this.monthOps, bytes: this.bytes });
    return r;
  }

  // Work a request causes outside this object: R2 reads the Worker streams for a big file, chunks it
  // stores, and bytes it hashes and chunks (uploads) or encodes (base64 in a listing or readmany).
  extra(name, a, auth, r) {
    if (!r || r.status !== 200) return;
    const u = this.used;
    switch (name) {
      case "read":
        if (r.kind === "f" && !r.inline && Array.isArray(r.chunks)) { const [s, e] = span(r.size, auth && auth.rng); u.r2Read += segments(r.chunks, s, e); }
        break;
      case "tick": if (auth && auth.method !== "PUT") u.r2Read++; break; // a chunk read
      case "chunkhave": if (!a.uncounted) u.upMb += (Number(a.size) || 0) / MB; break; // the chunk the Worker received and hashed
      case "chunkstored": u.r2Write++; break; // stored in R2 by the Worker
      case "commit": if (!a.uncounted) u.mb += (Number(a.f && a.f.size) || 0) / MB; break;
      case "batch": for (const it of a.items || []) if (it && it.f && it.f.data) u.mb += it.f.data.length / MB; break;
      case "list": for (const e of r.entries || []) u.mb += b64len(e.data) / MB; break;
      case "readmany": for (const f of r.files || []) u.mb += b64len(f.data) / MB; break;
    }
  }
  // A tree walk from a folder above a scoped key's folder: the folders on the way down to it, then the
  // tree of the key's folder, paged by its own cursor. Walking the whole drive and filtering would page by
  // (and so reveal) paths outside the folder.
  // A key with several folders walks them one after the other: the cursor is inside the folder it is in
  // (["", folder] starts that folder from its top).
  async treeDown(dir, scope, a) {
    const fs = below(dir, scope);
    if (fs.length > 1) {
      const top = this.row(dir);
      if (!top) return { status: 404, errno: "ENOENT" };
      if (top.kind !== "d") return { status: 400, errno: "ENOTDIR" };
      const at = Array.isArray(a.after) && typeof a.after[0] === "string" ? a.after : null;
      const inF = (f) => at && (at[0] === "" ? at[1] === f : at[0] === f || at[0].startsWith(f + "/"));
      let i = at ? Math.max(0, fs.findIndex(inF)) : 0;
      const n = Math.max(1, Math.min(Number(a.limit) || 1000, 1000)), entries = [];
      if (!at) { // the folders on the way down to each folder, once
        const seen = new Set();
        for (const f of fs) for (let p = f; p !== dir && p !== "/"; p = p.slice(0, p.lastIndexOf("/")) || "/") {
          if (seen.has(p)) continue;
          seen.add(p);
          const e = this.row(p);
          if (e && e.kind === "d") entries.push({ ...e, parent: p.slice(0, p.lastIndexOf("/")) || "/" });
        }
        entries.sort((x, y) => (x.parent < y.parent ? -1 : x.parent > y.parent ? 1 : x.path < y.path ? -1 : 1));
      }
      for (let first = true; i < fs.length; i++, first = false) {
        if (!this.row(fs[i])) continue;
        const sub = await this.tree(fs[i], first && at && at[0] !== "" ? at : null, n - entries.length, a.data);
        if (sub.status !== 200) return sub;
        entries.push(...sub.entries);
        if (sub.next) return { status: 200, dir: top, entries, next: sub.next };
        if (entries.length >= n) return { status: 200, dir: top, entries, next: i + 1 < fs.length ? ["", fs[i + 1]] : null };
      }
      return { status: 200, dir: top, entries, next: null };
    }
    if (fs.length === 1) scope = fs[0];
    const top = this.row(dir);
    if (!top) return { status: 404, errno: "ENOENT" };
    if (top.kind !== "d") return { status: 400, errno: "ENOTDIR" };
    const after = Array.isArray(a.after) && typeof a.after[0] === "string" && (a.after[0] === scope || a.after[0].startsWith(scope + "/")) ? a.after : null;
    const way = [];
    if (!after) {
      for (let p = scope; p !== dir && p !== "/"; p = p.slice(0, p.lastIndexOf("/")) || "/") way.unshift(p);
      for (let i = 0; i < way.length; i++) { const e = this.row(way[i]); if (!e || e.kind !== "d") { way.length = i; break; } way[i] = { ...e, parent: way[i].slice(0, way[i].lastIndexOf("/")) || "/" }; }
    }
    const sub = way.length && way[way.length - 1].path === scope ? await this.tree(scope, after, a.limit, a.data) : { status: 200, entries: [], next: null };
    if (sub.status !== 200) return sub;
    return { status: 200, dir: top, entries: [...way, ...sub.entries], next: sub.next };
  }
  // A listing of a folder above a scoped key's folder shows only the folder on the way down to it, so it
  // reads that one entry (a page of the whole folder would also give away, in its cursor, a name outside the scope).
  listDown(dir, scope) {
    const top = this.row(dir);
    if (!top) return { status: 404, errno: "ENOENT" };
    if (top.kind !== "d") return { status: 400, errno: "ENOTDIR" };
    const names = [...new Set(below(dir, scope).map((f) => f.slice(dir === "/" ? 1 : dir.length + 1).split("/")[0]))].sort();
    const entries = names.map((nm) => this.row((dir === "/" ? "" : dir) + "/" + nm)).filter(Boolean);
    return { status: 200, dir: top, entries };
  }
  // search or deleted from above a key's several folders: run in each folder and merged. The answer has no
  // cursor (a cursor belongs to one folder); truncated says when a folder had more.
  async eachFolder(name, a) {
    const out = name === "search" ? { results: [], truncated: false } : { files: [] };
    let first = null;
    for (const f of a.each) {
      if (!this.row(f)) continue;
      const r = await super.op(name, { ...a, path: f, each: undefined, cursor: undefined });
      if (r.status !== 200) continue;
      if (!first) first = r;
      if (name === "search") { out.results.push(...(r.results || [])); out.truncated = out.truncated || !!r.truncated; }
      else out.files.push(...(r.files || []));
    }
    return { ...(first || {}), status: 200, ...out, path: norm(a.where || "/"), cursor: null };
  }
  // Clients send only "ping", which the runtime answers without waking the object. Anything else wakes
  // it (billed), so the socket is closed instead.
  webSocketMessage(ws, msg) { try { ws.close(1008, "only ping is accepted"); } catch {} }

  // Change feed. The socket remembers its key, so a scoped key only hears about its folder, and a key that
  // is turned off or expires is disconnected at the next change.
  async fetch(req) {
    this.mark("watch");
    let auth = null;
    try { auth = JSON.parse(req.headers.get("x-rssd-auth")); } catch {}
    const no = this.badKeyCount(auth, this.badKeyOver(auth) || this.opened(auth));
    if (no) return Response.json(no, { status: no.status });
    let k = this.check(auth, true);
    if (k.status) { k = this.badKeyCount(auth, k); return Response.json(k, { status: k.status }); }
    if (k.kind === "ticket") { // one use: the feed then runs as the key that asked for the ticket
      this.deleteKey(k);
      k = this.check({ h: (this.keysById.get(k.name) || {}).hash });
      if (k.status) return Response.json(k, { status: k.status });
    }
    this.settle();
    const socks = this.ctx.getWebSockets();
    const mine = k.id ? socks.filter((w) => { try { return this.attachment(w).kid === k.id; } catch { return false; } }).length : 0;
    if (mine >= SOCKETS_PER_KEY || socks.length >= SOCKETS_PER_DRIVE * this.limits().seats) {
      return Response.json(err(429, "ELIMIT", `too many change-feed connections (${SOCKETS_PER_KEY} per key, ${SOCKETS_PER_DRIVE} per drive)`), { status: 429 });
    }
    const q = this.count(false);
    if (q) return Response.json(q, { status: 429 });
    if (!this.tick("watch")) return new Response("request cap reached", { status: 429 });
    const [client, server] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(server);
    // batch=1: the client takes several changes in one message (a JSON array), sent at most every FEED_TICK.
    const at = { kid: k.id, scope: k.scope || null, ...(new URL(req.url).searchParams.get("batch") === "1" ? { batch: 1 } : {}), ...(auth && auth.e2ee ? { enc: 1 } : {}) };
    server.serializeAttachment(at);
    this.attached.set(server, at);
    return new Response(null, { status: 101, webSocket: client });
  }
  // A socket's attachment is read from the runtime once (after a wake from hibernation) and kept in memory:
  // reading it for every socket on every change was a large share of a busy drive's time.
  attachment(ws) {
    let at = this.attached.get(ws);
    if (!at) { at = ws.deserializeAttachment() || {}; this.attached.set(ws, at); }
    return at;
  }
  emit(ev0) {
    const now = Date.now();
    // An encrypted drive: sockets that encrypt (x-e2ee or ?e2ee=) get the event as stored; the others get
    // plaintext paths when the server holds the drive key (not the re-key's own changes), and the event as
    // stored when it doesn't, as before the server could hold a key.
    let plain = ev0;
    const e2ee = this.isE2EE(), c = e2ee ? this.srvCrypt() : null;
    if (e2ee && c) {
      plain = null;
      if (c && ev0.type !== "rekey" && !(ev0.path === "/.rssd-rekey" || String(ev0.path).startsWith("/.rssd-rekey/"))) {
        try { plain = { ...ev0, path: c.decPath(ev0.path), ...(ev0.to != null ? { to: c.decPath(ev0.to) } : {}) }; } catch { plain = null; }
      }
    }
    const allOf = (ev) => JSON.stringify({ ...ev, t: now });
    const all = allOf(ev0), allPlain = e2ee && plain ? allOf(plain) : all;
    let shared = false;
    for (const ws of this.ctx.getWebSockets()) {
      try {
        const at = this.attachment(ws);
        const ev = e2ee && !at.enc ? plain : ev0;
        if (!ev) continue;
        if (at.kid) {
          const k = this.keysById.get(at.kid);
          if (!k || k.revoked || (k.expires && now >= k.expires)) { ws.close(4001, "key turned off or expired"); continue; }
        }
        let msg = ev === ev0 ? all : allPlain;
        if (at.scope) {
          const sc = e2ee && at.enc ? (c ? mapScope(at.scope, (f) => c.encPath(f)) : "/\u0000") : at.scope; // the folders in the form the socket's paths take
          const from = inScope(sc, ev.path), to = ev.to != null && inScope(sc, ev.to);
          if (!from && !to) continue;
          if (ev.type === "rename" && from && !to) msg = JSON.stringify({ type: "delete", path: ev.path, c: ev.c, t: now });
          else if (ev.type === "rename" && !from && to) msg = JSON.stringify({ type: ev.dir ? "mkdir" : "commit", path: ev.to, c: ev.c, t: now });
        }
        if (!at.batch) { ws.send(msg); this.st.sent++; continue; }
        const q = this.feedQueue();
        if (at.scope || e2ee) (q.own.get(ws) || q.own.set(ws, []).get(ws)).push(msg); // an encrypted drive's sockets differ in what they get
        else { q.allWs.add(ws); shared = true; }
      } catch {}
    }
    if (shared) this.feedQ.all.push(all);
  }
  // Changes for batch sockets wait up to FEED_TICK and go out together: on a busy drive one message per
  // change per socket was a large share of the drive's time. Sockets of whole-drive keys hear every change
  // and share one list; sockets of folder keys get their own.
  feedQueue() {
    if (!this.feedQ) { this.feedQ = { all: [], allWs: new Set(), own: new Map() }; setTimeout(() => this.flushFeed(), FEED_TICK); }
    return this.feedQ;
  }
  flushFeed() {
    const q = this.feedQ;
    this.feedQ = null;
    if (!q) return;
    const pack = (l) => (l.length === 1 ? l[0] : "[" + l.join(",") + "]");
    const all = q.all.length ? pack(q.all) : null;
    for (const ws of q.allWs) { try { ws.send(all); this.st.sent++; } catch {} }
    for (const [ws, l] of q.own) { try { ws.send(pack(l)); this.st.sent++; } catch {} }
  }
  closeKeySockets(kid) {
    for (const ws of this.ctx.getWebSockets()) { try { if (this.attachment(ws).kid === kid) ws.close(4001, "key turned off"); } catch {} }
  }

  keyName(id) { const k = this.keysById.get(id); return k ? (k.kind === "session" ? "signed-in session" : k.name) : id === "dev" ? "dev key" : null; }
  chunkPrefix() { return this.acct.drive || this.name; }

  // Storage accounting: the base drive reports every change in stored bytes (saves, history kept, history
  // expired) through billed().
  // The total is kept in memory and written with the usage (flushCounts()), not on every save.
  billed(d) { this.addBytes(d); }
  addBytes(d) { if (!d) return; this.bytes += d; this.countsChanged(); }
  flushCounts() {
    if (this.countsDirty) this.sql.exec("INSERT INTO meter(k,v) VALUES('bytes',?) ON CONFLICT(k) DO UPDATE SET v=excluded.v", this.bytes);
    super.flushCounts();
  }
  fileSize(path) { const r = this.q("SELECT size,kind FROM files WHERE path=?", path)[0]; return r && r.kind === "f" ? r.size : 0; }
  // A save adds its own size and keeps the old content in history, so overwriting needs room for both
  // (for a big file, only for the chunks that changed).
  commit(path, f, o) {
    const delta = (f.size || 0) - this.fileSize(path) + this.archiveCost(path, f.chunks || []);
    const lim = this.limits();
    if (delta > 0 && this.bytes + delta > lim.storage) {
      return err(507, "ENOSPC", `Storage limit reached: ${lim.storage.toLocaleString("en-US")} bytes on the ${lim.planName} plan (including file history kept for 30 days).`, { limit: lim.storage, used: this.bytes });
    }
    return super.commit(path, f, o);
  }
  // A restore rolls back the whole SQLite database, which would bring back turned-off keys and old usage.
  // So the current keys, usage and account settings are returned to the Worker, which writes them back
  // ("reapply") as soon as the drive restarts on the restored data.
  async restore(ts, bookmark) {
    this.flushUsage();
    const carry = {
      keys: this.sql.exec("SELECT * FROM keys").toArray(),
      // bytes, hot (small files' bytes in SQLite), the id marks and the offload mark describe the restored
      // data, so they are not carried.
      meter: this.sql.exec("SELECT k,v FROM meter WHERE k NOT IN ('bytes','hot','idnext','vidnext','offvid')").toArray(),
      acct: this.sql.exec("SELECT k,v FROM acct").toArray(),
      e2ee: this.sql.exec("SELECT * FROM e2ee").toArray(), // envelopes are keys, not data: a restore keeps today's
    };
    // After a re-key, older data is encrypted with a key the drive no longer has envelopes for, so the drive
    // can't go back to before it (by time, or by an undo bookmark made before it).
    if (this.isE2EE()) {
      if (this.e2eeRekey()) return err(423, "ELOCKED", "this drive is being re-encrypted; restore it after that finishes");
      const at = Number(this.acct.e2ee_rekeyed || 0);
      let marks = [];
      try { marks = JSON.parse(this.acct.e2ee_marks || "[]"); } catch {}
      if (at && bookmark == null && ts < at) return err(400, "EINVAL", "this drive was re-encrypted after that time, so it can't be restored to before then");
      if (at && bookmark != null && !marks.some((m) => m.b === bookmark && m.t >= at)) return err(400, "EINVAL", "this drive was re-encrypted after that bookmark was made, so it can't be restored to it");
      const r = await super.restore(ts, bookmark);
      if (r.status !== 200) return r;
      marks = [...marks, { b: r.undo, t: Date.now() }].slice(-20);
      carry.acct = carry.acct.filter((x) => x.k !== "e2ee_marks").concat({ k: "e2ee_marks", v: JSON.stringify(marks) });
      return { ...r, carry };
    }
    const r = await super.restore(ts, bookmark);
    return r.status === 200 ? { ...r, carry } : r;
  }

  async account(name, a, auth) {
    const internal = auth && auth.internal === true; // set only by app.js's own calls, never from a request
    if (INTERNAL_OPS.has(name) && !internal) return err(403, "EACCES", "internal operation");
    switch (name) {
      case "clone_apply": case "clone_end": case "clone_charge": { // from a clone job (src/clone.js); its files get restore points like any change
        this.changing(1);
        try { return await cloneInternal(this, name, a, WEIGHT); } finally { this.changing(-1); }
      }
      case "signin": { // internal: first touch of a new drive, and every sign-in. Adds a session key.
        const fresh = !this.acct.drive;
        if (fresh) {
          this.setAcct("drive", a.drive); this.setAcct("account", a.account);
          this.setAcct("plan", a.plan || "free"); this.setAcct("seats", a.seats || 1);
          this.setAcct("created", Date.now()); if (a.hint) this.setAcct("hint", a.hint);
          this.encryptAtStart();
        }
        const id = hex(crypto.getRandomValues(new Uint8Array(6)));
        const row = { id, hash: a.h, kind: "session", name: "session", scope: null, ro: 0, expires: Date.now() + (a.ttl ? a.ttl * 1000 : SESSION_TTL), revoked: null, created: Date.now(),
          member: a.member || null };
        this.insertKey(row);
        let colo = null;
        if (fresh || a.where) { // where this Durable Object runs, from Cloudflare's trace endpoint
          try { const t = await (await fetch("https://cloudflare.com/cdn-cgi/trace")).text(); colo = (t.match(/colo=(\w+)/) || [])[1] || null; } catch {}
          if (colo) this.setAcct("colo", colo);
        }
        return { status: 200, fresh, sessionId: id, colo: colo || this.acct.colo || null };
      }
      case "set_plan": { // internal: billing sets plan and seats; keepReads when a paid plan ends
        const floor = this.readLimit(this.limits()); // the read allowance before the change
        this.setAcct("plan", a.plan); this.setAcct("seats", a.seats || 1);
        if (a.keepReads && this.limits().ops < floor) this.setAcct("readFloor", `${month()}:${floor}`);
        this.applyIndexLimit();
        return { status: 200, ...this.limits() };
      }
      case "join_key": { // internal: the agent key an approved agent sign-up (/api/join) hands to the agent, once
        const token = `rssd_${this.acct.drive}_${b64url(crypto.getRandomValues(new Uint8Array(32)))}`;
        const folder = norm(a.folder || "/"), now = Date.now();
        const row = { id: hex(crypto.getRandomValues(new Uint8Array(6))), hash: await sha(token), kind: "agent", name: String(a.name || "agent").slice(0, 100),
          scope: folder === "/" ? null : folder, ro: a.readOnly ? 1 : 0, expires: null, revoked: null, created: now, member: a.member || null };
        this.insertKey(row);
        return { status: 200, key: token, drive: this.acct.drive, ...publicKey(row) };
      }
      case "widen_key": { // internal: an approved request from an agent that has a key adds a folder to that key
        const t = this.keysById.get(String(a.id || ""));
        if (!t || t.kind !== "agent" || !isActive(t)) return err(404, "ENOENT", "that key is turned off or gone");
        const add = norm(a.folder || "/");
        const row = { ...t, scope: t.scope && add !== "/" ? scopeOf([...folders(t.scope), add]) : null, ro: a.readOnly == null ? t.ro : (a.readOnly ? 1 : 0) };
        this.insertKey(row, true);
        return { status: 200, drive: this.acct.drive, ...publicKey(row) };
      }
      case "member_revoke": { // internal: a member was removed (email), or the drive left the Team plan (all)
        let n = 0;
        for (const x of [...this.keys.values()]) if (x.member && isActive(x) && (a.all || x.member === a.email)) { this.revoke(x.id); n++; }
        return { status: 200, revoked: n };
      }
      case "meter": // internal: spending guard totals for /__stats
        this.flushUsage();
        return { status: 200, requests: this.requests, cap: Number.isFinite(this.cap()) ? this.cap() : null, month: this.month, monthOps: this.monthOps, bytes: this.bytes, ...this.sqliteUse() };
      case "reapply": { // internal: after a restore, see restore()
        this.sql.exec("DELETE FROM keys");
        for (const k of a.keys || []) this.insertKey(k, true);
        for (const m of a.meter || []) this.sql.exec("INSERT INTO meter(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v", m.k, m.v);
        for (const m of a.acct || []) this.setAcct(m.k, m.v);
        if (a.e2ee) { this.sql.exec("DELETE FROM e2ee"); for (const e of a.e2ee) this.sql.exec("INSERT INTO e2ee(fp,label,env,created,by,pk,key_id) VALUES(?,?,?,?,?,?,?)", e.fp, e.label, e.env, e.created, e.by, e.pk ?? null, e.key_id ?? null); }
        this.recountBytes();
        this.load();
        const r = this.sql.exec("SELECT v FROM meter WHERE k='requests'").toArray()[0];
        if (r) this.requests = r.v;
        return { status: 200, keys: this.keys.size };
      }
    }
    // The rest need a valid key; managing keys and usage needs the person's session.
    const k = this.check(auth, false, name === "e2ee_srv", name === "ul_claim"); // e2ee_srv: the Worker translating a download-link read on an encrypted drive
    if (k.status) return k;
    if (name === "ul_claim") { // redeems an upload ticket once (a chunk upload only extends it, a=keep);  the Worker then writes as the key that asked for it, so scope, read-only and drive rules apply
      if (k.kind !== "ulticket") return err(401, "EAUTH", "not an upload ticket");
      if (a.keep) { k.expires = Date.now() + UL_TTL; this.sql.exec("UPDATE keys SET expires=? WHERE id=?", k.expires, k.id); } else this.deleteKey(k);
      const [by, iv] = k.name.split("|");
      const from = this.keysById.get(by), ok = from && this.check({ h: from.hash });
      if (!ok || ok.status) return ok && ok.status ? ok : err(401, "EAUTH", "the key that made this upload link is gone");
      return { status: 200, path: k.scope, ifVersion: iv === "" ? null : iv, h: from.hash };
    }
    // Counted as one operation each; over the monthly limit still answered, up to a daily allowance.
    this.rollMonth();
    const lim = this.limits();
    if (this.monthOps >= this.readLimit(lim)) {
      const day = new Date().toISOString().slice(0, 10);
      if (this.acctCalls.day !== day) this.acctCalls = { day, n: 0 };
      if (++this.acctCalls.n > OVER_LIMIT_ACCOUNT_CALLS) return err(429, "EQUOTA", "Monthly operation limit reached, and today's allowance of account calls over the limit is used up.");
    }
    this.monthOps += 1; this.scheduleFlush();
    this.lastCost = { ops: 1 };
    // Only the drive's stored bytes and plan limit, for any key that can read the drive (the mount shows them as the drive's size).
    if (name === "size") return k.kind === "link" ? err(403, "EACCES", "a link key can't read the drive's size") : { status: 200, storageBytes: this.bytes, storageLimit: lim.storage };
    if (name === "whoami") return { status: 200, drive: this.acct.drive, key: k.kind === "dev" ? { kind: "dev" } : publicKey(k) };
    if (name === "watch_ticket") { // one-time, 60-second ticket for opening the change feed without a key in the URL
      if (k.kind !== "session" && k.kind !== "agent") return err(403, "EACCES", "this key can't open the change feed");
      const now = Date.now();
      for (const x of [...this.keys.values()]) if (x.kind === "ticket" && x.expires < now) this.deleteKey(x);
      const token = `rssd_${this.acct.drive}_${b64url(crypto.getRandomValues(new Uint8Array(32)))}`;
      this.insertKey({ id: hex(crypto.getRandomValues(new Uint8Array(6))), hash: await sha(token), kind: "ticket", name: k.id,
        scope: k.scope, ro: 1, expires: now + 60_000, revoked: null, created: now });
      return { status: 200, ticket: token, expires: now + 60_000 };
    }
    if (name === "link_create" || name === "ul_ticket") { // a one-file ticket for the key that asks: download (5 minutes) or upload (15 minutes)
      const up = name === "ul_ticket", path = norm(a.path), now = Date.now(), ttl = up ? UL_TTL : 5 * 60_000;
      if (up && k.ro) return err(403, "EROFS", "this key is read-only");
      if (!inScope(k.scope, path)) return err(403, "EACCES", `this key is limited to ${scopeLabel(k.scope)}`, { path });
      // Download links once carried a read-only key ("link"); those rows are cleaned up here too.
      for (const x of [...this.keys.values()]) if ((x.kind === "dlticket" || x.kind === "ulticket" || x.kind === "link") && x.expires < now) this.deleteKey(x);
      const token = `rssd_${this.acct.drive}_${b64url(crypto.getRandomValues(new Uint8Array(32)))}`;
      // An upload ticket's name is "<key id>|<ifVersion or empty>": the issuer and the version the write must start from.
      this.insertKey({ id: hex(crypto.getRandomValues(new Uint8Array(6))), hash: await sha(token), kind: up ? "ulticket" : "dlticket",
        name: up ? `${k.id}|${a.ifVersion == null ? "" : Number(a.ifVersion)}` : k.id, scope: path, ro: up ? 0 : 1, expires: now + ttl, revoked: null, created: now });
      return { status: 200, ticket: token, drive: this.acct.drive, path, expires: now + ttl };
    }
    if (name.startsWith("e2ee_")) return await this.e2eeOp(name, a, k);
    if (k.kind !== "session" && k.kind !== "dev") return err(403, "EACCES", "this needs a signed-in session, not an agent key");
    switch (name) {
      case "logout": this.revoke(k.id); return { status: 200, ok: true };
      case "usage": {
        const lim = this.limits();
        return { status: 200, drive: this.acct.drive, plan: lim.plan, planName: lim.planName, seats: lim.seats, month: this.month,
          ops: Math.ceil(this.monthOps), opsLimit: lim.ops, readOpsLimit: this.readLimit(lim), storageBytes: this.bytes, storageLimit: lim.storage, resets: nextMonth(),
          ...this.sqliteUse() }; // sqliteBytes/sqliteLimit: the drive's index size, for operators
      }
      case "keys_list": { // oldest first, a page of at most 1000 starting at offset; next is the offset of the following page
        const all = [...this.keys.values()].filter((x) => x.kind !== "link" && x.kind !== "ticket" && x.kind !== "dlticket" && x.kind !== "ulticket" && (!k.member || x.member === k.member)).sort((x, y) => x.created - y.created);
        const off = Math.max(Number(a.offset) || 0, 0), n = Math.min(Math.max(Number(a.limit) || 1000, 1), 1000);
        return { status: 200, keys: all.slice(off, off + n).map(publicKey), next: off + n < all.length ? off + n : null };
      }
      case "keys_create": {
        const folder = norm(a.folder || "/");
        const ttl = a.ttl == null || a.ttl === "" ? null : Number(a.ttl);
        if (ttl != null && !(ttl >= MIN_TTL && ttl <= MAX_TTL)) return err(400, "EINVAL", `ttl must be from ${MIN_TTL} to ${MAX_TTL} seconds (5 minutes to 12 hours)`);
        this.pruneKeys();
        if ([...this.keys.values()].filter(isActive).length >= 1000) return err(400, "EINVAL", "too many keys; revoke some first");
        const token = `rssd_${this.acct.drive}_${b64url(crypto.getRandomValues(new Uint8Array(32)))}`;
        const now = Date.now();
        const row = { id: hex(crypto.getRandomValues(new Uint8Array(6))), hash: await sha(token), kind: "agent", name: String(a.name || "agent").slice(0, 100),
          scope: folder === "/" ? null : folder, ro: a.readOnly ? 1 : 0, expires: ttl ? now + ttl * 1000 : null, revoked: null, created: now, member: k.member || null };
        this.insertKey(row);
        if (a.replaceSame) for (const x of [...this.keys.values()])
          if (x.id !== row.id && x.kind === "agent" && x.name === row.name && (x.member || null) === row.member && !x.scope && !x.ro && isActive(x)) this.revoke(x.id);
        return { status: 200, key: token, drive: this.acct.drive, ...publicKey(row) };
      }
      case "keys_revoke": {
        const t = this.keysById.get(String(a.id || ""));
        if (!t || (k.member && t.member !== k.member)) return err(404, "ENOENT", "no such key");
        this.revoke(t.id);
        return { status: 200, ...publicKey(this.keysById.get(t.id)) };
      }
    }
    return err(400, "EINVAL", "bad op");
  }
  // Envelopes: the drive key encrypted to one device's or agent's X-Wing public key, stored under that key's
  // fingerprint. Any key of the drive may read the envelopes (each opens only with its device's secret);
  // adding or removing one needs a key for the whole drive that can write.
  async e2eeOp(name, a, k) {
    const FP = /^[0-9a-f]{32}$/;
    const list = (t = "e2ee") => this.sql.exec(`SELECT fp,label,created,by,pk,key_id FROM ${t} ORDER BY created`).toArray();
    const rk = this.e2eeRekey();
    const pkBytes = (s) => { try { const b = Uint8Array.from(atob(String(s || "").replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0)); return b.length === 1216 ? b : null; } catch { return null; } };
    const fpOf = async (b) => [...new Uint8Array(await crypto.subtle.digest("SHA-256", b))].slice(0, 16).map((x) => x.toString(16).padStart(2, "0")).join("");
    // A recipient is {fp, pk, label, envelope}; the fingerprint must be the public key's, so a client sealing
    // a new drive key for every recipient (a re-key) uses exactly the keys the envelopes were made for.
    const recipientOk = async (e) => { const b = e && FP.test(String(e.fp)) && pkBytes(e.pk); return !!b && (await fpOf(b)) === e.fp && envOk(e.envelope); };
    const envOk = (e) => e && e.v === 1 && typeof e.ct === "string" && typeof e.n === "string" && typeof e.w === "string" && JSON.stringify(e).length < 4096;
    // A new device or agent asks for the drive key by posting its public key; a device that has the key
    // approves it by a code the requester shows (from its key's fingerprint), so the drive can't swap keys.
    const REQ_TTL = 86400_000;
    if (name === "e2ee_request") {
      if (!this.isE2EE()) return err(400, "EINVAL", "this drive isn't encrypted");
      const pk = pkBytes(a.pk);
      if (!pk) return err(400, "EINVAL", "pk must be an X-Wing public key (1216 bytes, base64url)");
      const fp = await fpOf(pk);
      if (a.fp && a.fp !== fp) return err(400, "EINVAL", "fp is not this public key's fingerprint");
      this.sql.exec("DELETE FROM e2ee_req WHERE created<?", Date.now() - REQ_TTL);
      if (this.sql.exec("SELECT COUNT(*) AS n FROM e2ee_req").toArray()[0].n >= 50) return err(429, "ERATE", "too many open requests on this drive; approve or wait a day");
      this.sql.exec("INSERT INTO e2ee_req(fp,pk,label,created,by) VALUES(?,?,?,?,?) ON CONFLICT(fp) DO UPDATE SET pk=excluded.pk, label=excluded.label, created=excluded.created, by=excluded.by",
        fp, String(a.pk), String(a.label || "").slice(0, 100) || null, Date.now(), k.id || null);
      return { status: 200, fp, expires: Date.now() + REQ_TTL };
    }
    if (name === "e2ee_srv") { // for the Worker: the server's envelope, to translate requests that don't encrypt
      const sk = serverKey(this.env);
      const row = sk && this.isE2EE() ? this.sql.exec("SELECT env FROM e2ee WHERE fp=?", sk.fp).toArray()[0] : null;
      return { status: 200, e2ee: this.isE2EE(), epoch: this.e2eeEpoch(), envelope: row ? JSON.parse(row.env) : null };
    }
    if (name === "e2ee_get") {
      const fp = String(a.fp || "");
      const one = (t) => { const r = FP.test(fp) ? this.sql.exec(`SELECT env FROM ${t} WHERE fp=?`, fp).toArray()[0] : null; return r ? JSON.parse(r.env) : null; };
      const sk = serverKey(this.env);
      // server: the key a client seals the drive key to, so the server can serve clients that don't encrypt.
      const server = sk ? { fp: sk.fp, pk: sk.pkB64, holds: this.isE2EE() && this.sql.exec("SELECT 1 FROM e2ee WHERE fp=?", sk.fp).toArray().length > 0 } : null;
      return { status: 200, enabled: this.isE2EE(), epoch: this.isE2EE() ? this.e2eeEpoch() : null, envelope: one("e2ee"), recipients: list(), server,
        rekey: rk ? { epoch: rk.epoch, phase: rk.phase, started: rk.started, mine: rk.by === k.id, envelope: one("e2ee_next") } : null };
    }
    if (k.ro || k.scope) return err(403, "EACCES", "managing a drive's encryption needs a key for the whole drive that can write");
    const put = (t, fp, label, env, pk, keyId) => this.sql.exec(`INSERT INTO ${t}(fp,label,env,created,by,pk,key_id) VALUES(?,?,?,?,?,?,?) ON CONFLICT(fp) DO UPDATE SET label=excluded.label, env=excluded.env, pk=excluded.pk, key_id=excluded.key_id`,
      fp, String(label || "").slice(0, 100) || null, JSON.stringify(env), Date.now(), k.id || null, pk, keyId || null);
    switch (name) {
      case "e2ee_requests":
        return { status: 200, requests: this.sql.exec("SELECT fp,pk,label,created FROM e2ee_req WHERE created>? ORDER BY created", Date.now() - REQ_TTL).toArray() };
      case "e2ee_enable": { // an empty drive becomes encrypted, with its first envelopes (this device and the recovery kit)
        if (this.isE2EE()) return err(409, "EEXIST", "this drive is already encrypted");
        if (this.sql.exec("SELECT 1 FROM files WHERE path != '/' LIMIT 1").toArray().length) return err(409, "ENOTEMPTY", "only an empty drive can be encrypted");
        const envs = Array.isArray(a.envelopes) ? a.envelopes : [];
        if (!envs.length || envs.length > 8) return err(400, "EINVAL", "envelopes: 1 to 8 of {fp, pk, label, envelope}");
        for (const e of envs) if (!(await recipientOk(e))) return err(400, "EINVAL", "each envelope needs fp, pk (X-Wing public key, base64url) and envelope, and fp must be the key's fingerprint");
        for (const e of envs) put("e2ee", e.fp, e.label, e.envelope, e.pk, e.self ? k.id : null);
        this.setAcct("e2ee", "1");
        this.setAcct("e2ee_epoch", "1");
        return { status: 200, enabled: true, epoch: 1, recipients: list() };
      }
      // The server seals the drive key it holds for new recipients of the caller: a device's own key, and a
      // recovery kit. The caller can already read every file through the Worker, so this gives it nothing more,
      // which is why a key limited to a folder is refused.
      case "e2ee_grant": {
        if (!this.isE2EE()) return err(400, "EINVAL", "this drive isn't encrypted");
        if (rk) return err(423, "ELOCKED", "this drive is being re-encrypted; try again after that finishes");
        if (k.scope) return err(403, "EACCES", "a key limited to a folder can't get the drive key");
        const sk = serverKey(this.env), srv = this.srvEnvelope();
        if (!sk || !srv) return err(409, "EE2EE", "remoteSSD doesn't hold this drive's key (end-to-end mode): approve this device from one that has the key");
        const rs = Array.isArray(a.recipients) ? a.recipients : [];
        if (!rs.length || rs.length > 4) return err(400, "EINVAL", "recipients: 1 to 4 of {fp, pk, label}");
        for (const r of rs) { const b = r && FP.test(String(r.fp)) && pkBytes(r.pk); if (!b || (await fpOf(b)) !== r.fp) return err(400, "EINVAL", "each recipient needs fp and pk (X-Wing public key, base64url), and fp must be the key's fingerprint"); }
        const drive = this.acct.drive || this.name, dk = openEnvelope(sk, srv, drive);
        for (const r of rs) put("e2ee", r.fp, r.label, sealEnvelope(dk, pkBytes(r.pk), drive), r.pk, r.self ? k.id : null);
        return { status: 200, epoch: this.e2eeEpoch(), recipients: list() };
      }
      case "e2ee_put": {
        if (!this.isE2EE()) return err(400, "EINVAL", "this drive isn't encrypted");
        if (rk) return err(423, "ELOCKED", "this drive is being re-encrypted; add devices after that finishes");
        if (!(await recipientOk(a))) return err(400, "EINVAL", "need fp, pk (X-Wing public key, base64url) and an envelope, with fp the key's fingerprint");
        if (this.sql.exec("SELECT COUNT(*) AS n FROM e2ee").toArray()[0].n >= 1000) return err(400, "EINVAL", "too many envelopes; remove some first");
        // The access key a device uses: the one that asked for access, or the caller's own (self: a recovery).
        const req = this.sql.exec("SELECT by FROM e2ee_req WHERE fp=?", a.fp).toArray()[0];
        put("e2ee", a.fp, a.label, a.envelope, a.pk, req ? req.by : a.self ? k.id : null);
        this.sql.exec("DELETE FROM e2ee_req WHERE fp=?", a.fp);
        return { status: 200, recipients: list() };
      }
      case "e2ee_del": { // removes a device: its envelope, and the access key it used is turned off
        if (rk) return err(423, "ELOCKED", "this drive is being re-encrypted; remove devices after that finishes");
        const row = this.sql.exec("DELETE FROM e2ee WHERE fp=? RETURNING fp,key_id", String(a.fp || "")).toArray()[0];
        if (!row) return err(404, "ENOENT", "no envelope with that fingerprint");
        let revoked = null;
        if (row.key_id && row.key_id !== k.id && this.keysById.get(row.key_id)) { this.revoke(row.key_id); revoked = row.key_id; }
        return { status: 200, revoked, recipients: list() };
      }
      // A re-key replaces the drive key: the device running it writes a re-encrypted copy of every file under
      // REKEY_DIR with the new key (phase copy), then deletes the old files and moves the copy into place
      // (phase swap), then finishes, which installs the new envelopes and the new key number.
      case "e2ee_rekey": {
        if (!this.isE2EE()) return err(400, "EINVAL", "this drive isn't encrypted");
        const save = (o) => this.setAcct("e2ee_rekey", o ? JSON.stringify(o) : "");
        const stageExists = () => this.sql.exec("SELECT 1 FROM files WHERE path=?", REKEY_DIR).toArray().length > 0;
        switch (a.action) {
          case "begin": {
            if (rk) return err(409, "EEXIST", "a re-key is already running; resume it", { rekey: { epoch: rk.epoch, phase: rk.phase } });
            if (Number(a.epoch) !== this.e2eeEpoch() + 1) return err(400, "EINVAL", `epoch must be ${this.e2eeEpoch() + 1}`);
            const cur = list(), envs = Array.isArray(a.envelopes) ? a.envelopes : [];
            const byFp = new Map(envs.map((e) => [e && e.fp, e]));
            // Every current recipient gets the new key, and nobody else: remove a device before re-keying.
            if (envs.length !== cur.length || !cur.every((r) => byFp.has(r.fp) && envOk(byFp.get(r.fp).envelope))) return err(400, "EINVAL", "give one new envelope for every current recipient (recipients lists them)");
            if (cur.some((r) => !r.pk)) return err(400, "EINVAL", "a recipient has no stored public key; remove it and add it again");
            this.sql.exec("DELETE FROM e2ee_next");
            for (const r of cur) put("e2ee_next", r.fp, r.label, byFp.get(r.fp).envelope, r.pk, r.key_id);
            save({ epoch: this.e2eeEpoch() + 1, by: k.id, phase: "copy", started: Date.now() });
            return { status: 200, epoch: this.e2eeEpoch() + 1, phase: "copy", dir: REKEY_DIR };
          }
          case "take": // another device of the owner continues a re-key whose device stopped
            if (!rk) return err(404, "ENOENT", "no re-key is running");
            save({ ...rk, by: k.id });
            return { status: 200, epoch: rk.epoch, phase: rk.phase, dir: REKEY_DIR };
          case "swap":
            if (!rk || rk.by !== k.id) return err(409, "EINVAL", "no re-key of yours is running");
            save({ ...rk, phase: "swap" });
            return { status: 200, epoch: rk.epoch, phase: "swap" };
          case "abort":
            if (!rk || rk.by !== k.id) return err(409, "EINVAL", "no re-key of yours is running");
            if (rk.phase !== "copy") return err(409, "EINVAL", "the old files are already being replaced; finish the re-key");
            if (stageExists()) return err(409, "ENOTEMPTY", `delete ${REKEY_DIR} first`);
            this.sql.exec("DELETE FROM e2ee_next");
            save(null);
            return { status: 200, aborted: true };
          case "finish": {
            if (!rk || rk.by !== k.id || rk.phase !== "swap") return err(409, "EINVAL", "no re-key of yours is in its last phase");
            if (stageExists()) return err(409, "ENOTEMPTY", `move everything out of ${REKEY_DIR} and remove it first`);
            this.sql.exec("DELETE FROM e2ee");
            this.sql.exec("INSERT INTO e2ee(fp,label,env,created,by,pk,key_id) SELECT fp,label,env,created,by,pk,key_id FROM e2ee_next");
            this.sql.exec("DELETE FROM e2ee_next");
            this.setAcct("e2ee_epoch", String(rk.epoch));
            this.setAcct("e2ee_rekeyed", String(Date.now()));
            save(null);
            this.emit({ type: "rekey", path: "/", epoch: rk.epoch });
            return { status: 200, epoch: rk.epoch, recipients: list() };
          }
        }
        return err(400, "EINVAL", "action: begin, take, swap, abort or finish");
      }
    }
    return err(400, "EINVAL", "bad op");
  }
  insertKey(r, replace) {
    r.member = r.member || null;
    this.sql.exec(`INSERT ${replace ? "OR REPLACE " : ""}INTO keys(id,hash,kind,name,scope,ro,expires,revoked,created,member) VALUES(?,?,?,?,?,?,?,?,?,?)`,
      r.id, r.hash, r.kind, r.name, r.scope, r.ro, r.expires, r.revoked, r.created, r.member);
    this.keys.set(r.hash, r); this.keysById.set(r.id, r);
  }
  // Deletes the rows of keys that were revoked or expired more than KEY_KEEP ago.
  pruneKeys() {
    const cut = Date.now() - (Number(this.env.KEY_KEEP_MS) || KEY_KEEP);
    for (const r of this.sql.exec("DELETE FROM keys WHERE revoked<? OR expires<? RETURNING id,hash", cut, cut).toArray()) { this.keys.delete(r.hash); this.keysById.delete(r.id); }
  }
  deleteKey(k) {
    this.sql.exec("DELETE FROM keys WHERE id=?", k.id); this.keys.delete(k.hash); this.keysById.delete(k.id);
  }
  revoke(id) {
    const k = this.keysById.get(id);
    if (!k || k.revoked) return;
    k.revoked = Date.now();
    this.sql.exec("UPDATE keys SET revoked=? WHERE id=?", k.revoked, id);
    this.closeKeySockets(id);
  }
}
