// A drive that belongs to an account. It extends the drive Durable Object with:
// - keys: the person's sessions and agent keys, stored as SHA-256 hashes in the drive's own SQLite, so the
//   key check on every request needs no extra hop. An agent key can be limited to one folder, made
//   read-only, set to expire (5 min to 12 h) and turned off on its own.
// - metering: every request that reaches the drive and passes the key check counts once per
//   calendar month (UTC), including a big-file read, which is one request. Change-feed messages never count.
//   Over the plan's monthly limit every operation is refused with HTTP 429 EQUOTA.
// - storage: a running total of file bytes, current files plus kept history, checked against the plan on
//   every save (HTTP 507 ENOSPC).
// The Worker (app.js) hashes the bearer key and passes { h, op, method } as the third argument of op().
import { RemotessdDrive as BaseDrive } from "./drive.js";
import { limitsFor } from "./plans.js";
import { cloneOp, cloneInternal } from "./clone.js";

const err = (status, errno, error, extra) => ({ status, errno, error, ...extra });
const month = () => new Date().toISOString().slice(0, 7);
const nextMonth = () => { const d = new Date(); return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1)).toISOString().slice(0, 10); };
const b64url = (b) => btoa(String.fromCharCode(...b)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
export const sha = async (s) => hex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)));
const norm = (p) => "/" + String(p || "").split("/").filter(Boolean).join("/");
const inScope = (scope, p) => !scope || p === scope || p.startsWith(scope + "/");
const ancestorOf = (p, scope) => !!scope && p !== scope && (p === "/" || scope.startsWith(p + "/"));
const MIN_TTL = 300, MAX_TTL = 12 * 3600;
const SESSION_TTL = 30 * 24 * 3600 * 1000;
// Operations that only read. Every other operation is treated as a write (fail-safe for new ops).
const READ_OPS = new Set(["stat", "list", "tree", "read", "readmany", "search", "stats", "versions", "deleted", "clonestatus"]);
// Operations only the Worker's own code or a dev key may use: "where" reports the drive's location,
// "chunkstored" records a chunk the Worker has just put in R2 (part of a chunk upload or a write),
// "cleanup" runs the history and chunk cleanup now instead of at its next alarm.
const DEV_OPS = new Set(["where", "cleanup"]);
const WORKER_OPS = new Set(["chunkstored"]);
const isWrite = (name, auth) => (name === "tick" ? auth.method === "PUT" : !READ_OPS.has(name));
// Account operations: called by the Worker, never counted as billed operations.
const ACCOUNT_OPS = new Set(["signin", "set_plan", "reapply", "meter", "join_key", "keys_create", "keys_list", "keys_revoke", "link_create", "usage", "whoami", "logout", "clone_apply", "clone_end"]);
const INTERNAL_OPS = new Set(["signin", "set_plan", "reapply", "meter", "join_key", "clone_apply", "clone_end"]);
const publicKey = (k) => ({ id: k.id, kind: k.kind, name: k.name, folder: k.scope || "/", readOnly: !!k.ro, expires: k.expires || null,
  revoked: k.revoked || null, created: k.created, active: !k.revoked && !(k.expires && Date.now() >= k.expires) });

export class AccountDrive extends BaseDrive {
  constructor(ctx, env) {
    super(ctx, env);
    this.env = env;
    this.sql.exec(`CREATE TABLE IF NOT EXISTS keys(id TEXT PRIMARY KEY, hash TEXT NOT NULL UNIQUE, kind TEXT NOT NULL, name TEXT,
      scope TEXT, ro INTEGER NOT NULL DEFAULT 0, expires INTEGER, revoked INTEGER, created INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS acct(k TEXT PRIMARY KEY, v TEXT);`);
    this.load();
  }
  load() {
    this.keys = new Map();
    this.keysById = new Map();
    for (const k of this.sql.exec("SELECT * FROM keys").toArray()) { this.keys.set(k.hash, k); this.keysById.set(k.id, k); }
    this.acct = Object.fromEntries(this.sql.exec("SELECT k,v FROM acct").toArray().map((r) => [r.k, r.v]));
    const b = this.sql.exec("SELECT v FROM meter WHERE k='bytes'").toArray()[0];
    this.bytes = b ? b.v : this.recountBytes();
    this.month = month();
    const m = this.sql.exec("SELECT v FROM meter WHERE k=?", "ops:" + this.month).toArray()[0];
    this.monthOps = m ? m.v : 0;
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

  // Usage is written at most every 2 s (one row write per burst), and on every 20th request.
  flushUsage() {
    clearTimeout(this.flushTimer); this.flushTimer = null;
    this.sql.exec("INSERT INTO meter(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v", "ops:" + this.month, this.monthOps);
    this.flushMeter();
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
        `Operations resume on ${nextMonth()}, or upgrade the plan.`, { limit: lim.ops, used: this.monthOps, plan: lim.plan });
    }
    const before = this.monthOps;
    this.monthOps += n;
    if (Math.floor(this.monthOps / 20) !== Math.floor(before / 20)) this.flushUsage();
    else if (!this.flushTimer) this.flushTimer = setTimeout(() => this.flushUsage(), 2000);
    return null;
  }

  // Returns the key row for a valid auth, or an error.
  check(auth) {
    if (!auth) return err(401, "EAUTH", "missing key");
    if (auth.dev) return this.env.DEV === "1" ? { id: null, kind: "dev", scope: null, ro: 0 } : err(401, "EAUTH", "dev key not allowed");
    const k = this.keys.get(auth.h);
    if (!k) return err(401, "EAUTH", "unknown key");
    if (k.revoked) return err(401, "EAUTH", "key turned off");
    if (k.expires && Date.now() >= k.expires) return err(401, "EAUTH", "key expired");
    return k;
  }
  // Folder scope and read-only rules. May narrow a search to the key's folder. Returns an error or null.
  allow(k, name, a, auth) {
    const write = isWrite(name, auth);
    if (write && k.ro) return err(403, "EROFS", "this key is read-only");
    const s = k.scope;
    if (!s) return null;
    const deny = (p) => err(403, "EACCES", `this key is limited to ${s}`, p ? { path: p } : undefined);
    switch (name) {
      case "tick": case "stats": case "chunkhave": case "chunkstored": case "clonestatus": return null; // chunks are by content hash; a chunk key alone reveals nothing
      case "restore": return err(403, "EACCES", "restoring the drive needs a key for the whole drive");
      case "readmany": { const bad = (a.paths || []).map(norm).find((p) => !inScope(s, p)); return bad ? deny(bad) : null; }
      case "batch": { const bad = (a.items || []).map((it) => norm(it && it.path)).find((p) => !inScope(s, p)); return bad ? deny(bad) : null; }
      case "mv": return !inScope(s, a.path) ? deny(a.path) : !inScope(s, a.to) ? deny(a.to) : null;
      case "stat": case "list": case "tree": return inScope(s, a.path) || ancestorOf(a.path, s) ? null : deny(a.path);
      case "search": case "deleted": if (ancestorOf(a.path, s)) { a.path = s; return null; } return inScope(s, a.path) ? null : deny(a.path);
      default: return inScope(s, a.path) ? null : deny(a.path);
    }
  }

  async op(name, a = {}, auth) {
    if (ACCOUNT_OPS.has(name)) return this.account(name, a, auth);
    const k = this.check(auth);
    if (k.status) return k;
    if (DEV_OPS.has(name) && k.kind !== "dev") return err(403, "EACCES", "internal operation");
    if (WORKER_OPS.has(name) && !a.uncounted) return err(403, "EACCES", "internal operation");
    const d = this.allow(k, name, a, auth);
    // Metering: a batch counts one operation per change in it (the same as sending them one by one);
    // every other request counts one. The Worker marks the follow-up steps of a request it already
    // counted (a write's second commit, recording its chunks) with `uncounted`, which no client can set.
    // A request refused for folder scope or a read-only key, with a valid key, reached the drive and
    // counts as one operation; a bad or expired key is stopped above and never counts.
    if (!a.uncounted) {
      const n = d ? 1 : name === "batch" ? Math.max(1, Math.min((a.items || []).length, 1000)) : 1;
      const q = this.count(d ? false : isWrite(name, auth), n);
      if (q) return q;
    }
    if (d) return d;
    a.by = k.id || k.kind;
    if (name === "clone" || name === "clonestatus") return cloneOp(this, name, a, k); // src/clone.js
    const r = await super.op(name, a);
    if (r.status === 200 && (name === "versions" || name === "deleted")) {
      for (const v of [r.current, ...(r.versions || []), ...(r.files || [])]) if (v && v.by) v.byName = this.keyName(v.by);
    }
    // A listing of a folder above the key's folder shows only the way down to it.
    if ((name === "list" || name === "tree") && k.scope && r.status === 200 && ancestorOf(a.path, k.scope)) {
      r.entries = r.entries.filter((e) => k.scope === e.path || k.scope.startsWith(e.path + "/") || e.path.startsWith(k.scope + "/"));
    }
    if (name === "stats") Object.assign(r, { month: this.month, monthOps: this.monthOps, bytes: this.bytes });
    return r;
  }

  // Change feed. The socket remembers its key, so a scoped key only hears about its folder, and a key that
  // is turned off or expires is disconnected at the next change.
  async fetch(req) {
    let auth = null;
    try { auth = JSON.parse(req.headers.get("x-rssd-auth")); } catch {}
    const k = this.check(auth);
    if (k.status) return Response.json(k, { status: k.status });
    const q = this.count(false);
    if (q) return Response.json(q, { status: 429 });
    if (!this.tick("watch")) return new Response("request cap reached", { status: 429 });
    const [client, server] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({ kid: k.id, scope: k.scope || null });
    return new Response(null, { status: 101, webSocket: client });
  }
  emit(ev) {
    const now = Date.now();
    const all = JSON.stringify({ ...ev, t: now });
    for (const ws of this.ctx.getWebSockets()) {
      try {
        const at = ws.deserializeAttachment() || {};
        if (at.kid) {
          const k = this.keysById.get(at.kid);
          if (!k || k.revoked || (k.expires && now >= k.expires)) { ws.close(4001, "key turned off or expired"); continue; }
        }
        let msg = all;
        if (at.scope) {
          const from = inScope(at.scope, ev.path), to = ev.to != null && inScope(at.scope, ev.to);
          if (!from && !to) continue;
          if (ev.type === "rename" && from && !to) msg = JSON.stringify({ type: "delete", path: ev.path, c: ev.c, t: now });
          else if (ev.type === "rename" && !from && to) msg = JSON.stringify({ type: ev.dir ? "mkdir" : "commit", path: ev.to, c: ev.c, t: now });
        }
        ws.send(msg); this.st.sent++;
      } catch {}
    }
  }
  closeKeySockets(kid) {
    for (const ws of this.ctx.getWebSockets()) { try { if ((ws.deserializeAttachment() || {}).kid === kid) ws.close(4001, "key turned off"); } catch {} }
  }

  keyName(id) { const k = this.keysById.get(id); return k ? (k.kind === "session" ? "signed-in session" : k.name) : id === "dev" ? "dev key" : null; }
  chunkPrefix() { return this.acct.drive || this.name; }

  // Storage accounting: the base drive reports every change in stored bytes (saves, history kept, history
  // expired) through billed().
  billed(d) { this.addBytes(d); }
  addBytes(d) { if (!d) return; this.bytes += d; this.sql.exec("INSERT INTO meter(k,v) VALUES('bytes',?) ON CONFLICT(k) DO UPDATE SET v=excluded.v", this.bytes); }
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
  async restore(ts) {
    this.flushUsage();
    const carry = {
      keys: this.sql.exec("SELECT * FROM keys").toArray(),
      // bytes and hot (small files' bytes in SQLite) describe the restored data, so they are not carried.
      meter: this.sql.exec("SELECT k,v FROM meter WHERE k NOT IN ('bytes','hot')").toArray(),
      acct: this.sql.exec("SELECT k,v FROM acct").toArray(),
    };
    const r = await super.restore(ts);
    return r.status === 200 ? { ...r, carry } : r;
  }

  async account(name, a, auth) {
    const internal = auth && auth.internal === true; // set only by app.js's own calls, never from a request
    if (INTERNAL_OPS.has(name) && !internal) return err(403, "EACCES", "internal operation");
    switch (name) {
      case "clone_apply": case "clone_end": return cloneInternal(this, name, a); // from a clone job (src/clone.js)
      case "signin": { // internal: first touch of a new drive, and every sign-in. Adds a session key.
        const fresh = !this.acct.drive;
        if (fresh) {
          this.setAcct("drive", a.drive); this.setAcct("account", a.account);
          this.setAcct("plan", a.plan || "free"); this.setAcct("seats", a.seats || 1);
          this.setAcct("created", Date.now()); if (a.hint) this.setAcct("hint", a.hint);
        }
        const id = hex(crypto.getRandomValues(new Uint8Array(6)));
        const row = { id, hash: a.h, kind: "session", name: "session", scope: null, ro: 0, expires: Date.now() + (a.ttl ? a.ttl * 1000 : SESSION_TTL), revoked: null, created: Date.now() };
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
        return { status: 200, ...this.limits() };
      }
      case "join_key": { // internal: the agent key an approved agent sign-up (/api/join) hands to the agent, once
        const token = `rssd_${this.acct.drive}_${b64url(crypto.getRandomValues(new Uint8Array(32)))}`;
        const folder = norm(a.folder || "/"), now = Date.now();
        const row = { id: hex(crypto.getRandomValues(new Uint8Array(6))), hash: await sha(token), kind: "agent", name: String(a.name || "agent").slice(0, 100),
          scope: folder === "/" ? null : folder, ro: a.readOnly ? 1 : 0, expires: null, revoked: null, created: now };
        this.insertKey(row);
        return { status: 200, key: token, drive: this.acct.drive, ...publicKey(row) };
      }
      case "meter": // internal: spending guard totals for /__stats
        this.flushUsage();
        return { status: 200, requests: this.requests, cap: Number.isFinite(this.cap()) ? this.cap() : null, month: this.month, monthOps: this.monthOps, bytes: this.bytes, ...this.sqliteUse() };
      case "reapply": { // internal: after a restore, see restore()
        this.sql.exec("DELETE FROM keys");
        for (const k of a.keys || []) this.insertKey(k, true);
        for (const m of a.meter || []) this.sql.exec("INSERT INTO meter(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v", m.k, m.v);
        for (const m of a.acct || []) this.setAcct(m.k, m.v);
        this.recountBytes();
        this.load();
        const r = this.sql.exec("SELECT v FROM meter WHERE k='requests'").toArray()[0];
        if (r) this.requests = r.v;
        return { status: 200, keys: this.keys.size };
      }
    }
    // The rest need a valid key; managing keys and usage needs the person's session.
    const k = this.check(auth);
    if (k.status) return k;
    if (name === "whoami") return { status: 200, drive: this.acct.drive, key: k.kind === "dev" ? { kind: "dev" } : publicKey(k) };
    if (k.kind !== "session" && k.kind !== "dev") return err(403, "EACCES", "this needs a signed-in session, not an agent key");
    switch (name) {
      case "logout": this.revoke(k.id); return { status: 200, ok: true };
      case "usage": {
        const lim = this.limits();
        return { status: 200, drive: this.acct.drive, plan: lim.plan, planName: lim.planName, seats: lim.seats, month: this.month,
          ops: this.monthOps, opsLimit: lim.ops, readOpsLimit: this.readLimit(lim), storageBytes: this.bytes, storageLimit: lim.storage, resets: nextMonth(),
          ...this.sqliteUse() }; // sqliteBytes/sqliteLimit: the drive's index size, for operators
      }
      case "keys_list":
        return { status: 200, keys: [...this.keys.values()].filter((x) => x.kind !== "link").sort((x, y) => x.created - y.created).map(publicKey) };
      case "link_create": { // short-lived read-only key for one file: a download link the web app opens in a browser
        const now = Date.now(), path = norm(a.path);
        for (const x of [...this.keys.values()]) if (x.kind === "link" && x.expires < now) this.deleteKey(x);
        const token = `rssd_${this.acct.drive}_${b64url(crypto.getRandomValues(new Uint8Array(32)))}`;
        this.insertKey({ id: hex(crypto.getRandomValues(new Uint8Array(6))), hash: await sha(token), kind: "link", name: "download link",
          scope: path, ro: 1, expires: now + 5 * 60 * 1000, revoked: null, created: now });
        return { status: 200, key: token, drive: this.acct.drive, path, expires: now + 5 * 60 * 1000 };
      }
      case "keys_create": {
        const folder = norm(a.folder || "/");
        const ttl = a.ttl == null || a.ttl === "" ? null : Number(a.ttl);
        if (ttl != null && !(ttl >= MIN_TTL && ttl <= MAX_TTL)) return err(400, "EINVAL", `ttl must be from ${MIN_TTL} to ${MAX_TTL} seconds (5 minutes to 12 hours)`);
        if (this.keys.size >= 1000) return err(400, "EINVAL", "too many keys; revoke some first");
        const token = `rssd_${this.acct.drive}_${b64url(crypto.getRandomValues(new Uint8Array(32)))}`;
        const now = Date.now();
        const row = { id: hex(crypto.getRandomValues(new Uint8Array(6))), hash: await sha(token), kind: "agent", name: String(a.name || "agent").slice(0, 100),
          scope: folder === "/" ? null : folder, ro: a.readOnly ? 1 : 0, expires: ttl ? now + ttl * 1000 : null, revoked: null, created: now };
        this.insertKey(row);
        return { status: 200, key: token, drive: this.acct.drive, ...publicKey(row) };
      }
      case "keys_revoke": {
        const t = this.keysById.get(String(a.id || ""));
        if (!t) return err(404, "ENOENT", "no such key");
        this.revoke(t.id);
        return { status: 200, ...publicKey(this.keysById.get(t.id)) };
      }
    }
    return err(400, "EINVAL", "bad op");
  }
  insertKey(r, replace) {
    this.sql.exec(`INSERT ${replace ? "OR REPLACE " : ""}INTO keys(id,hash,kind,name,scope,ro,expires,revoked,created) VALUES(?,?,?,?,?,?,?,?,?)`,
      r.id, r.hash, r.kind, r.name, r.scope, r.ro, r.expires, r.revoked, r.created);
    this.keys.set(r.hash, r); this.keysById.set(r.id, r);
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
