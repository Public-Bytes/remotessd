// The Worker's entry point: the app (src/app.js) with operator features around it (docs/operations.md):
// - GET /__health                 no auth, no data: 200 {"ok":true} when the Worker and D1 answer, else 503
// - GET /__synthetic              the real-path check (src/synthetic.js): stat, a read from R2 and the change feed, as a test drive
// - /api/admin/metrics            hourly counters, storage totals and busiest drives (x-admin-key)
// - /api/admin/alerts/check       evaluates the alert rules now, optionally sending the alert email
// - /api/admin/accounts/...       lookup, suspend, unsuspend, revoke-keys, session, delete (erasure)
// - DELETE /api/account           the same erasure, asked for by the person with a fresh session
// - scheduled()                   the alert check and the retention purge, on the cron in wrangler.jsonc
// - structured logs and counters (src/obs.js) for every answer: errors, refusals, quota, webhooks, clones
import app, { harden } from "./app.js";
import { withDbRetry } from "./d1retry.js";
import { AccountDrive, sha, testKeyOk } from "./account-drive.js";
import { CloneJob } from "./clone.js";
import { signIn } from "./signin.js";
import { synthetic } from "./synthetic.js";
import { chunkJobs } from "./chunkcheck.js";
import { stripe } from "./billing.js";
import { sendEmail, trustClientIp } from "./email.js";
import { unforward } from "./forwarded.js";
import { WorkerEntrypoint } from "cloudflare:workers";
import { log, logLimited, count, maybeFlush, addHourly, emailId, hourOf, COUNTERS } from "./obs.js";

export * from "./app.js";

const J = (body, status = 200) => Response.json(body, { status, headers: { "cache-control": "no-store" } });
const err = (status, errno, error, extra) => ({ status, errno, error, ...extra });
const DRIVE_RE = /^[0-9a-f]{20}$/;
const TOKEN_DRIVE = /^Bearer\s+rssd_([0-9a-f]{20})_/i;

// ---------- the drive and the clone job, with operator hooks ----------

export class RemotessdDrive extends AccountDrive {
  constructor(ctx, env) {
    super(ctx, env);
    this.mx = {};
    this.mxAt = 0;
  }
  // Everything a drive uses passes through settle(); its totals feed the hourly counters.
  settle() {
    const s = super.settle();
    if (s.ops) {
      const m = this.mx, u = s.used;
      m.ops = (m.ops || 0) + s.ops;
      m.rows_written = (m.rows_written || 0) + u.rowsWritten; m.rows_read = (m.rows_read || 0) + u.rowsRead;
      m.r2_a = (m.r2_a || 0) + u.r2Write; m.r2_b = (m.r2_b || 0) + u.r2Read;
    }
    return s;
  }
  flushUsage() { super.flushUsage(); this.pushMetrics(); }
  // Adds this drive's counters to D1 and records its storage, at most every 15 s outside an alarm. Two D1
  // rows written, charged to the drive as operations without arming another flush.
  pushMetrics() {
    const db = this.env.DB, now = Date.now();
    if (!db || this.gone || !Object.keys(this.mx).length || (!this.inAlarm && now - this.mxAt < 15_000)) return;
    const c = this.mx;
    this.mx = {}; this.mxAt = now;
    const drive = this.acct.drive;
    const stmts = [];
    const keys = COUNTERS.filter((k) => c[k]);
    stmts.push(db.prepare(`INSERT INTO ops_hourly(hour,${keys.join(",")}) VALUES(?${",?".repeat(keys.length)})
      ON CONFLICT(hour) DO UPDATE SET ${keys.map((k) => `${k}=${k}+excluded.${k}`).join(",")}`).bind(hourOf(), ...keys.map((k) => c[k])));
    if (drive) stmts.push(db.prepare(`INSERT INTO drive_usage(drive,bytes,month,ops,updated) VALUES(?,?,?,?,?)
      ON CONFLICT(drive) DO UPDATE SET bytes=excluded.bytes,month=excluded.month,ops=excluded.ops,updated=excluded.updated`).bind(drive, this.bytes, this.month, this.monthOps, now));
    this.monthOps += 2 * stmts.length; // D1 rows written are priced like SQLite rows (WEIGHT.rowWritten)
    const p = db.batch(stmts).catch((e) => {
      for (const k of keys) this.mx[k] = (this.mx[k] || 0) + c[k];
      log("error", "metrics_flush_failed", { drive, error: String(e && e.message || e) });
    });
    try { this.ctx.waitUntil(p); } catch {}
  }
  check(auth, watch, dl, ul) {
    if (this.gone || this.acct.deleting) return err(410, "EGONE", "this account was deleted");
    if (this.acct.suspended === "1") return err(403, "ESUSPENDED", "this account is suspended; contact support");
    return super.check(auth, watch, dl, ul);
  }
  async op(name, a = {}, auth) {
    const no = this.badKeyOver(auth) || this.opened(auth);
    if (no) return this.badKeyCount(auth, no);
    if (name.startsWith("admin_")) {
      if (!auth || auth.internal !== true) return err(403, "EACCES", "internal operation");
      return this.admin(name, a);
    }
    if (this.gone || this.acct.deleting) return err(410, "EGONE", "this account was deleted");
    return super.op(name, a, auth);
  }
  async admin(name, a) {
    switch (name) {
      case "admin_info": {
        const keys = [...this.keys.values()];
        const active = keys.filter((k) => !k.revoked && !(k.expires && Date.now() >= k.expires));
        return { status: 200, drive: this.acct.drive || null, plan: this.acct.plan || null, suspended: this.acct.suspended === "1",
          deleting: !!this.acct.deleting, keys: keys.length, activeKeys: active.length, sockets: this.ctx.getWebSockets().length,
          month: this.month, monthOps: Math.ceil(this.monthOps), bytes: this.bytes };
      }
      case "admin_suspend":
        this.setAcct("suspended", a.on ? "1" : "0");
        if (a.on) this.revokeAll();
        return { status: 200, suspended: !!a.on };
      case "admin_chunk_check": { // a random sample of chunk rows: is the object in R2, with the recorded size?
        const rows = this.q("SELECT key,size FROM chunks WHERE dead=0 ORDER BY RANDOM() LIMIT ?", a.sample);
        const missing = [];
        for (const r of rows) { const h = await this.env.CHUNKS.head(r.key); if (!h || h.size !== r.size) missing.push(r.key); }
        return { status: 200, sampled: rows.length, missing };
      }
      case "admin_chunk_copy": { // copies the chunks stored or asked for since the last copy into CHUNKS_COPY
        const from = this.meterOf("copyat") || 0;
        const rows = this.q("SELECT key,at FROM chunks WHERE dead=0 AND at>=? ORDER BY at LIMIT ?", from, a.max);
        let copied = 0;
        for (const r of rows) {
          if (await this.env.CHUNKS_COPY.head(r.key)) continue;
          const o = await this.env.CHUNKS.get(r.key);
          if (o) { await this.env.CHUNKS_COPY.put(r.key, o.body); copied++; }
        }
        if (rows.length) this.setMeter("copyat", rows[rows.length - 1].at);
        return { status: 200, copied, more: rows.length === a.max && rows[rows.length - 1].at > from };
      }
      case "admin_revoke_all": return { status: 200, revoked: this.revokeAll() };
      case "admin_wipe": {
        if (!this.acct.drive) return err(404, "ENOENT", "no account on this drive");
        this.revokeAll();
        this.setAcct("deleting", String(Date.now()));
        await this.ctx.storage.setAlarm(Date.now() + 100);
        return { status: 202, drive: this.acct.drive, state: "deleting" };
      }
    }
    return err(400, "EINVAL", "bad admin op");
  }
  revokeAll() {
    let n = 0;
    for (const k of [...this.keys.values()]) if (!k.revoked) { this.revoke(k.id); n++; }
    for (const ws of this.ctx.getWebSockets()) { try { ws.close(4001, "key turned off"); } catch {} }
    return n;
  }
  async alarm() {
    if (this.acct.deleting) return this.wipeStep();
    try { await super.alarm(); } catch (e) {
      log("error", "alarm_failed", { drive: this.acct.drive || this.name || null, error: String(e && e.stack || e) });
      try { await addHourly(this.env.DB, { alarm_fail: 1 }); } catch {}
      throw e; // the runtime retries the alarm
    }
  }
  // Erasure, a slice per alarm run: every R2 object under the drive's prefix (chunks, packs, clone
  // checkpoints), the drive's clone jobs, then all of the Durable Object's storage.
  async wipeStep() {
    const drive = this.acct.drive, db = this.env.DB;
    let n = 0, more = false;
    for (const b of [this.env.CHUNKS, this.env.CHUNKS_COPY]) { // the second copy too, when there is one
      let left = !!b;
      for (let i = 0; i < 20 && left; i++) {
        const l = await b.list({ prefix: drive + "/", limit: 1000 });
        if (l.objects.length) { await b.delete(l.objects.map((o) => o.key)); n += l.objects.length; }
        left = l.truncated;
      }
      if (left) more = true;
    }
    if (db && n) await db.prepare("UPDATE deletions SET objects=objects+? WHERE drive=?").bind(n, drive).run().catch(() => {});
    if (more) { await this.ctx.storage.setAlarm(Date.now() + 1000); return; }
    let jobs = [];
    try { jobs = this.sql.exec("SELECT id FROM clone_jobs").toArray().map((r) => r.id); } catch {}
    for (const id of jobs) { try { await this.env.CLONE.get(this.env.CLONE.idFromName(id)).purge(); } catch {} }
    if (db) {
      await db.batch([db.prepare("UPDATE deletions SET finished=? WHERE drive=?").bind(Date.now(), drive),
        db.prepare("DELETE FROM drive_usage WHERE drive=?").bind(drive)]).catch(() => {});
    }
    this.gone = true;
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
    log("info", "account_erased", { drive, clones: jobs.length });
  }
}

export class RemotessdClone extends CloneJob {
  async fail(msg) {
    log("warn", "clone_failed", { job: this.cfg && this.cfg.job, drive: this.cfg && this.cfg.drive, error: msg });
    try { await addHourly(this.env.DB, { clone_fail: 1 }); } catch {}
    return super.fail(msg);
  }
  // Account erasure: the job's state (repository URL, folder, progress) is removed.
  async purge() { await this.ctx.storage.deleteAlarm(); await this.ctx.storage.deleteAll(); return true; }
}

// ---------- health ----------

async function health(env) {
  let ok = true;
  if (env.DB) { try { await env.DB.prepare("SELECT 1").first(); } catch { ok = false; } }
  return J({ ok }, ok ? 200 : 503);
}

// ---------- what every answer tells us ----------

async function observe(req, u, res, ms) {
  const status = res.status, path = u.pathname;
  const m = path.match(/^\/d\/([\w-]+)\/(\w+)$/);
  const op = m ? m[2] : null;
  let drive = m && m[1] !== "-" ? m[1] : null;
  if (!drive) { const t = TOKEN_DRIVE.exec(req.headers.get("authorization") || ""); if (t) drive = t[1]; }
  const where = m ? `/d/${op}` : path.startsWith("/api/") ? path.replace(/[0-9a-f]{12,}/g, ":id") : path.slice(0, 40);
  if (path === "/api/billing/webhook") {
    count("webhooks");
    if (status >= 400) { count("webhook_fail"); log("error", "stripe_webhook_failed", { status }); }
  }
  if (status >= 500) {
    count("errors");
    log("error", "server_error", { status, where, method: req.method, drive, ms });
    return;
  }
  if (op === "clone" && req.method === "POST" && status === 202) {
    count("clones");
    let job = null; try { job = (await res.clone().json()).job; } catch {}
    log("info", "clone_started", { drive, job });
  }
  if (status < 400 || status === 404 && !m && !path.startsWith("/api/")) return;
  count("refusals");
  let errno = null;
  if ((res.headers.get("content-type") || "").includes("json")) { try { errno = (await res.clone().json()).errno || null; } catch {} }
  if (errno === "ECONFLICT" || errno === "EBUSY") count("busy");
  if (errno === "EQUOTA" || errno === "ENOSPC" || errno === "ELIMIT") {
    count("quota");
    logLimited("warn", "quota", `${drive}:${errno}`, { status, errno, where, drive });
  } else {
    const ip = req.headers.get("cf-connecting-ip") || "";
    logLimited("info", "refusal", `${drive || ip}:${status}:${errno}`, { status, errno, where, method: req.method, drive });
  }
}

// ---------- admin API ----------

const admin = (req, env) => {
  const k = req.headers.get("x-admin-key") || "";
  if (!env.ADMIN_KEY || k.length !== env.ADMIN_KEY.length) return false;
  let d = 0;
  for (let i = 0; i < k.length; i++) d |= k.charCodeAt(i) ^ env.ADMIN_KEY.charCodeAt(i);
  return d === 0;
};
const stubOf = (env, drive) => env.DRIVE.get(env.DRIVE.idFromName(drive));
const out = (r) => { const { status, ...rest } = r; return J(rest, status || 200); };

async function findAccount(env, b) {
  if (b.drive && DRIVE_RE.test(String(b.drive))) return env.DB.prepare("SELECT * FROM accounts WHERE drive=?").bind(String(b.drive)).first();
  if (b.email) return env.DB.prepare("SELECT * FROM accounts WHERE email=?").bind(String(b.email).trim().toLowerCase()).first();
  return null;
}

export async function metrics(env, hours = 24) {
  const db = env.DB, from = hourOf() - Math.min(Math.max(1, hours), 24 * 90) + 1;
  const rows = (await db.prepare("SELECT * FROM ops_hourly WHERE hour>=? ORDER BY hour").bind(from).all()).results.map((r) => ({
    ...r, start: new Date(r.hour * 3600_000).toISOString(),
    errorRate: r.requests ? +(r.errors / r.requests).toFixed(5) : 0, busyRate: r.requests ? +(r.busy / r.requests).toFixed(5) : 0,
  }));
  const sum = {};
  for (const r of rows) for (const k of COUNTERS) sum[k] = (sum[k] || 0) + (r[k] || 0);
  const st = await db.prepare("SELECT COUNT(*) AS drives, COALESCE(SUM(bytes),0) AS bytes FROM drive_usage").first();
  const acc = await db.prepare("SELECT COUNT(*) AS n, SUM(plan!='free') AS paid FROM accounts").first();
  const top = (await db.prepare("SELECT drive,ops,bytes,month,updated FROM drive_usage ORDER BY ops DESC LIMIT 10").all()).results;
  // List-price estimate of what the counted work cost (docs/billing.md has the prices).
  const usd = (sum.requests || 0) * 0.30e-6 + (sum.rows_written || 0) * 1e-6 + (sum.rows_read || 0) * 0.001e-6
    + (sum.r2_a || 0) * 4.5e-6 + (sum.r2_b || 0) * 0.36e-6 + (sum.emails || 0) * 0.35e-3;
  return { hours: rows.length, from: new Date(from * 3600_000).toISOString(), totals: sum, estimatedUsd: +usd.toFixed(4),
    storage: { drives: st.drives, bytes: st.bytes }, accounts: { total: acc.n, paid: acc.paid || 0 }, topDrives: top, hourly: rows };
}

async function adminApi(req, env, u, ctx) {
  if (!admin(req, env)) {
    const ip = req.headers.get("cf-connecting-ip") || "";
    if (env.AUTH_RL && ip) { try { if (!(await env.AUTH_RL.limit({ key: "badkey:" + ip })).success) return J({ errno: "ERATE", error: "too many requests" }, 429); } catch {} }
    return J({ errno: "EAUTH", error: "admin only" }, 401);
  }
  const path = u.pathname.replace(/\/+$/, "");
  const b = req.method === "POST" ? await req.json().catch(() => ({})) : Object.fromEntries(u.searchParams);
  if (path === "/api/admin/metrics" && req.method === "GET") return J(await metrics(env, Number(u.searchParams.get("hours")) || 24));
  if (path === "/api/admin/alerts/check" && req.method === "POST") return J(await checkAlerts(env, { send: !!b.send }));

  if (!path.startsWith("/api/admin/accounts/")) return null;
  const action = path.slice("/api/admin/accounts/".length);
  if (action === "delete" && req.method === "GET") { // progress of an erasure
    if (!DRIVE_RE.test(String(b.drive || ""))) return J({ errno: "EINVAL", error: "drive required" }, 400);
    const row = await env.DB.prepare("SELECT drive,requested,objects,finished FROM deletions WHERE drive=?").bind(b.drive).first();
    if (!row) return J({ errno: "ENOENT", error: "no deletion for this drive" }, 404);
    const left = env.CHUNKS ? (await env.CHUNKS.list({ prefix: b.drive + "/", limit: 1 })).objects.length : 0;
    const acct = await env.DB.prepare("SELECT 1 FROM accounts WHERE drive=?").bind(b.drive).first();
    return J({ ...row, state: row.finished ? "done" : "deleting", r2ObjectsLeft: left, accountRow: !!acct });
  }
  if (req.method !== "POST") return J({ errno: "ENOENT", error: "no such admin API" }, 404);
  const acct = await findAccount(env, b);
  if (!acct) return J({ errno: "ENOENT", error: "no such account" }, 404);
  const stub = stubOf(env, acct.drive);
  const audit = (extra) => log("warn", "admin_action", { action, account: acct.id, drive: acct.drive, ...extra });
  switch (action) {
    case "lookup": {
      const bill = await env.DB.prepare("SELECT status,plan,seats,period_end,payment_failed,cancel_at_period_end FROM billing WHERE account=?").bind(acct.id).first();
      const info = await stub.op("admin_info", {}, { internal: true });
      const { status, ...drive } = info;
      return J({ account: { id: acct.id, drive: acct.drive, plan: acct.plan, seats: acct.seats, region: acct.region, created: acct.created,
        emailId: await emailId(env, acct.email) }, billing: bill || null, drive });
    }
    case "suspend": case "unsuspend": {
      const r = await stub.op("admin_suspend", { on: action === "suspend" }, { internal: true });
      audit({});
      return out(r);
    }
    case "revoke-keys": {
      const r = await stub.op("admin_revoke_all", {}, { internal: true });
      audit({ revoked: r.revoked });
      return out(r);
    }
    case "session": { // a short session for support work on this account (for example a restore); audited
      const ttl = Math.min(Math.max(Number(b.ttl) || 900, 300), 3600);
      const r = await signIn(env, acct.email, null, ttl, { drive: acct.drive });
      audit({ ttl });
      return r.status === 200 ? J({ session: r.session, drive: r.drive, expiresIn: ttl }) : out(r);
    }
    case "delete": {
      if (b.confirm !== acct.drive) return J({ errno: "EINVAL", error: "confirm must equal the account's drive id", drive: acct.drive }, 400);
      const r = await eraseAccount(env, acct);
      const { emailId: eid, ...rest } = r;
      if (r.status === 202) audit({ emailId: eid, stripeCustomer: r.stripeCustomer });
      return out(rest);
    }
  }
  return J({ errno: "ENOENT", error: "no such admin API" }, 404);
}

// ---------- account erasure ----------

// Deletes an account and all its data; used by the admin API and by the person's own DELETE /api/account.
// Stripe first: if the customer can't be deleted, nothing is deleted and the request can be repeated.
// Deleting the customer also cancels its subscriptions at once. Then every key is turned off, the D1 rows
// go, and the drive erases its R2 objects and storage in the background (RemotessdDrive.wipeStep).
export async function eraseAccount(env, acct) {
  const bill = await env.DB.prepare("SELECT customer FROM billing WHERE account=?").bind(acct.id).first();
  let stripeCustomer = "none";
  if (bill && bill.customer) {
    if (!env.STRIPE_SECRET_KEY) return err(503, "EUNAVAIL", "this account has a Stripe customer but STRIPE_SECRET_KEY is not set");
    try { await stripe(env, "DELETE", `customers/${bill.customer}`); stripeCustomer = "deleted"; } catch (e) {
      if (e.status !== 404) return err(502, "EIO", "deleting the Stripe customer failed: " + String(e.message).slice(0, 200));
      stripeCustomer = "already gone";
    }
  }
  const eid = await emailId(env, acct.email);
  await env.DB.prepare("INSERT INTO deletions(drive,account,email_id,requested) VALUES(?,?,?,?) ON CONFLICT(drive) DO NOTHING").bind(acct.drive, acct.id, eid, Date.now()).run();
  const w = await stubOf(env, acct.drive).op("admin_wipe", {}, { internal: true });
  // 404: the drive's Durable Object was never set up (a sign-up that failed before its first sign-in reached
  // the drive), so it holds no keys, files or R2 objects, and only the D1 rows below remain to delete.
  if (w.status === 404) await env.DB.prepare("UPDATE deletions SET finished=? WHERE drive=?").bind(Date.now(), acct.drive).run();
  else if (w.status !== 202) return w;
  // Team drives this person was a member of: their sessions and keys there are turned off.
  for (const m of (await env.DB.prepare("SELECT drive FROM members WHERE email=?").bind(acct.email).all()).results)
    await stubOf(env, m.drive).op("member_revoke", { email: acct.email }, { internal: true });
  await env.DB.batch([
    env.DB.prepare("DELETE FROM members WHERE drive=? OR email=?").bind(acct.drive, acct.email),
    env.DB.prepare("DELETE FROM billing WHERE account=?").bind(acct.id),
    env.DB.prepare("DELETE FROM links WHERE email=?").bind(acct.email),
    env.DB.prepare("DELETE FROM joins WHERE email=? OR drive=?").bind(acct.email, acct.drive),
    env.DB.prepare("DELETE FROM accounts WHERE id=?").bind(acct.id),
  ]);
  return { status: 202, drive: acct.drive, account: acct.id, state: "deleting", stripeCustomer, emailId: eid };
}

// How recent a sign-in must be to delete the account. An older session asks for a confirmation link by
// email (POST /api/account/delete-link), which signs in afresh.
const FRESH_MS = 10 * 60_000;

// DELETE /api/account {confirm: "<the account's email>"}, with a session signed in within FRESH_MS.
async function deleteOwnAccount(req, env) {
  const tok = ((req.headers.get("authorization") || "").match(/^Bearer\s+(rssd_([0-9a-f]{20})_[A-Za-z0-9_-]{43})$/i) || []);
  if (!tok[1]) return J({ errno: "EAUTH", error: "missing or malformed key (Authorization: Bearer rssd_...)" }, 401);
  const drive = tok[2];
  const who = await stubOf(env, drive).op("whoami", {}, { h: await sha(tok[1]) });
  if (who.status !== 200) return out(who);
  if (who.key.kind !== "session") return J({ errno: "EACCES", error: "deleting the account needs a signed-in session, not an agent key" }, 403);
  if (who.key.member) return J({ errno: "EACCES", error: "only the team's owner can delete this account; switch to your own drive to delete yours" }, 403);
  const acct = await env.DB.prepare("SELECT * FROM accounts WHERE drive=?").bind(drive).first();
  if (!acct) return J({ errno: "ENOENT", error: "no account for this drive" }, 404);
  const b = await req.json().catch(() => ({}));
  if (String(b.confirm || "").trim().toLowerCase() !== acct.email) return J({ errno: "EINVAL", error: "confirm must be the account's email address" }, 400);
  // Tests (TEST_KEY deployments only) can shorten the window to see the refusal without waiting.
  const fresh = req.headers.get("x-test-fresh-ms") && await testKeyOk(env, req)
    ? Number(req.headers.get("x-test-fresh-ms")) : FRESH_MS;
  if (!(Date.now() - who.key.created < fresh)) {
    return J({ errno: "ESTALE", error: "sign in again first: deleting the account needs a sign-in from the last 10 minutes (POST /api/account/delete-link emails a link)" }, 403);
  }
  const r = await eraseAccount(env, acct);
  if (r.status === 202) log("warn", "account_self_delete", { account: acct.id, drive, emailId: r.emailId, stripeCustomer: r.stripeCustomer });
  const { emailId: _, ...rest } = r;
  return out(rest);
}

// ---------- alerts ----------

// name, the hourly value it reads, the threshold variable and its default, and the minimum count for rates.
const RULES = [
  { name: "error_rate", v: (r) => (r.requests ? r.errors / r.requests : 0), env: "ALERT_ERROR_RATE", def: 0.02, min: (r) => r.errors >= 20 },
  { name: "busy_rate", v: (r) => (r.requests ? r.busy / r.requests : 0), env: "ALERT_BUSY_RATE", def: 0.05, min: (r) => r.busy >= 50 },
  { name: "rows_written", v: (r) => r.rows_written, env: "ALERT_ROWS_WRITTEN_HOURLY", def: 5_000_000 },
  { name: "r2_class_a", v: (r) => r.r2_a, env: "ALERT_R2_CLASS_A_HOURLY", def: 500_000 },
  { name: "emails", v: (r) => r.emails, env: "ALERT_EMAILS_HOURLY", def: 300 },
  { name: "new_accounts", v: (r) => r.accounts, env: "ALERT_ACCOUNTS_HOURLY", def: 200 },
  { name: "requests", v: (r) => r.requests, env: "ALERT_REQUESTS_HOURLY", def: 0 },
  { name: "stripe_webhook_failures", v: (r) => r.webhook_fail, env: "ALERT_WEBHOOK_FAILURES", def: 1, gte: true },
  { name: "alarm_failures", v: (r) => r.alarm_fail, env: "ALERT_ALARM_FAILURES", def: 20, gte: true },
  { name: "clone_failures", v: (r) => r.clone_fail, env: "ALERT_CLONE_FAILURES", def: 20, gte: true },
];

// Reads the current and the previous hour; a rule fires when either hour is over its threshold (0 = off).
// Each alert is emailed at most once per ALERT_COOLDOWN_MIN (default 360) and at most ALERT_MAX_PER_DAY
// emails (default 6) go out a day.
export async function checkAlerts(env, { send = true } = {}) {
  const db = env.DB, h = hourOf();
  const rows = (await db.prepare("SELECT * FROM ops_hourly WHERE hour>=?").bind(h - 1).all()).results;
  const firing = [];
  for (const rule of RULES) {
    const limit = env[rule.env] != null && env[rule.env] !== "" ? Number(env[rule.env]) : rule.def;
    if (!limit) continue;
    for (const r of rows) {
      const v = rule.v(r) || 0;
      if ((rule.gte ? v >= limit : v > limit) && (!rule.min || rule.min(r))) {
        firing.push({ name: rule.name, value: +v.toFixed(5), limit, hour: new Date(r.hour * 3600_000).toISOString() });
        break;
      }
    }
  }
  for (const f of firing) log("warn", "alert", f);
  const result = { firing, sent: false };
  if (!send || !firing.length) return result;
  if (!env.ALERT_EMAIL) return { ...result, skipped: "ALERT_EMAIL is not set" };
  const now = Date.now(), cool = (Number(env.ALERT_COOLDOWN_MIN) || 360) * 60_000;
  const last = Object.fromEntries((await db.prepare("SELECT name,sent FROM ops_alerts").all()).results.map((r) => [r.name, r.sent]));
  const fresh = firing.filter((f) => !(last[f.name] > now - cool));
  if (!fresh.length) return { ...result, skipped: "cooldown" };
  const day = "_day:" + new Date().toISOString().slice(0, 10);
  const sentToday = (await db.prepare("SELECT value FROM ops_alerts WHERE name=?").bind(day).first()) || { value: 0 };
  if (sentToday.value >= (Number(env.ALERT_MAX_PER_DAY) || 6)) return { ...result, skipped: "daily email limit" };
  const where = env.PUBLIC_URL || "this deployment";
  const lines = fresh.map((f) => `- ${f.name}: ${f.value} (limit ${f.limit}) in the hour from ${f.hour}`);
  const text = `remoteSSD alert for ${where}\n\n${lines.join("\n")}\n\nDetails: GET /api/admin/metrics with the admin key. Runbook: docs/operations.md.\n`;
  try {
    await sendEmail(env, { to: env.ALERT_EMAIL, subject: `remoteSSD alert: ${fresh.map((f) => f.name).join(", ")}`, text, html: `<pre style="font:14px monospace">${text.replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[c])}</pre>` });
  } catch (e) {
    log("error", "alert_email_failed", { error: String(e && e.message || e) });
    return { ...result, error: "sending failed" };
  }
  await db.batch([
    ...fresh.map((f) => db.prepare("INSERT INTO ops_alerts(name,sent,value) VALUES(?,?,?) ON CONFLICT(name) DO UPDATE SET sent=excluded.sent,value=excluded.value").bind(f.name, now, f.value)),
    db.prepare("INSERT INTO ops_alerts(name,sent,value) VALUES(?,?,1) ON CONFLICT(name) DO UPDATE SET sent=excluded.sent,value=value+1").bind(day, now),
    db.prepare("DELETE FROM ops_alerts WHERE name LIKE '\\_day:%' ESCAPE '\\' AND sent<?").bind(now - 7 * 86400_000),
  ]);
  await addHourly(db, { alerts: 1 });
  return { ...result, sent: true, alerts: fresh.map((f) => f.name) };
}

// Retention: deletion records are kept DELETION_RETENTION_DAYS (365), then removed. Expired sign-in links
// and agent sign-ups are also removed here a day after they expire, so they don't wait for the next request.
const DELETION_RETENTION_DAYS = 365;
export async function purgeExpired(env, now = Date.now()) {
  const db = env.DB;
  const r = await db.batch([
    db.prepare("DELETE FROM deletions WHERE COALESCE(finished, requested)<?").bind(now - DELETION_RETENTION_DAYS * 86400_000),
    db.prepare("DELETE FROM links WHERE expires<?").bind(now - 86400_000),
    db.prepare("DELETE FROM joins WHERE expires<?").bind(now - 86400_000),
    db.prepare("DELETE FROM member_requests WHERE expires<?").bind(now - 86400_000),
  ]);
  const [deletions, links, joins] = r.map((x) => (x && x.meta && x.meta.changes) || 0);
  if (deletions) log("info", "deletions_purged", { n: deletions });
  return { deletions, links, joins };
}

// ---------- the Worker ----------

const worker = {
  async fetch(req, env, ctx) {
    env = withDbRetry(env); // retry D1 queries it refused as overloaded (src/d1retry.js)
    req = await unforward(req, env);
    const u = new URL(req.url);
    if (u.pathname === "/__health") return health(env);
    if (u.pathname === "/__synthetic") return synthetic(env, u.origin, (r) => app.fetch(r, env, ctx));
    const t0 = Date.now();
    count("requests");
    let res;
    try {
      if (u.pathname.startsWith("/api/admin/") && u.pathname !== "/api/admin/plan") res = await adminApi(req, env, u, ctx);
      else if (u.pathname.replace(/\/+$/, "") === "/api/account" && req.method === "DELETE") res = await deleteOwnAccount(req, env);
      if (!res) res = await app.fetch(req, env, ctx);
    } catch (e) {
      log("error", "uncaught", { where: u.pathname.slice(0, 60), error: String(e && e.stack || e) });
      res = J({ errno: "EIO", error: "internal error" }, 500);
    }
    if (u.pathname.startsWith("/api/admin/") || u.pathname === "/__stats" || u.pathname === "/_purge") log("warn", "admin_call", { path: u.pathname, method: req.method, status: res.status });
    // Every drive answer is inert content, including refusals made before the drive (see harden in app.js).
    if (u.pathname.startsWith("/d/") && res.status !== 101 && !res.headers.has("content-security-policy")) res = harden(res);
    try { await observe(req, u, res, Date.now() - t0); } catch {}
    maybeFlush(env, ctx);
    return res;
  },
  async scheduled(event, env, ctx) {
    env = withDbRetry(env);
    try { await maybeFlush(env, ctx, true); } catch {}
    try { await checkAlerts(env, { send: true }); } catch (e) { log("error", "alert_check_failed", { error: String(e && e.stack || e) }); }
    try { await purgeExpired(env); } catch (e) { log("error", "purge_failed", { error: String(e && e.stack || e) }); }
    try { await chunkJobs(env); } catch (e) { log("error", "chunk_jobs_failed", { error: String(e && e.stack || e) }); }
    try { await maybeFlush(env, ctx, true); } catch {}
  },
};
export default worker;

// The entrypoint the MCP server's service binding uses ("entrypoint": "McpBinding" in mcp/wrangler.jsonc).
// Only a service binding in this account can reach it, so here, and only here, the client IP the MCP server
// passes along (CLIENT_IP_HEADER in src/email.js) is believed, and the per-network email limits apply to
// people signing in through an MCP client too.
export class McpBinding extends WorkerEntrypoint {
  fetch(req) { return worker.fetch(trustClientIp(req), this.env, this.ctx); }
}
