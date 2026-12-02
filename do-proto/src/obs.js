// Observability: structured logs and hourly counters for operators (docs/OPERATIONS.md).
//
// Logs are one JSON object per line: { level, event, ...fields }. They never carry file contents, keys,
// sign-in tokens or email addresses: an address is replaced by a salted hash (emailId) so one person's
// events can still be followed. Workers Logs (observability in wrangler.jsonc) or Logpush collect them.
//
// Counters are summed per isolate (Worker) or per Durable Object in memory and added to the D1 table
// ops_hourly, one upsert per flush. D1 was chosen over Analytics Engine because reading it needs no
// API token, totals are exact, and at launch volume the cost is a few cents a month: a Worker isolate
// flushes at most every FLUSH_MS (rare events at once), a drive with its usage (every 200 operations or
// 30 s after activity). Counts an isolate holds when it is evicted are lost, so request totals are
// approximate; billed operations are not affected (they live in each drive).

export const COUNTERS = ["requests", "errors", "refusals", "busy", "quota", "emails", "accounts", "clones", "clone_fail",
  "webhooks", "webhook_fail", "alarm_fail", "ops", "rows_written", "rows_read", "r2_a", "r2_b", "alerts"];
const FLUSH_MS = 30_000;
// Rare events, each already tied to a costlier action, are written at once, so an isolate that goes quiet
// doesn't hold them back.
const URGENT = ["emails", "accounts", "clones", "webhooks", "webhook_fail", "alerts"];

const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
export const hourOf = (t = Date.now()) => Math.floor(t / 3600_000);

// A stable, salted id for an email address (LOG_SALT secret), for logs and deletion records.
export async function emailId(env, email) {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${(env && env.LOG_SALT) || "remotessd"}:${String(email || "").trim().toLowerCase()}`));
  return "e_" + hex(d).slice(0, 16);
}

const SECRETISH = /rssd_[0-9a-f]{20}_[A-Za-z0-9_-]{43}|token=[A-Za-z0-9_-]{20,}|[^\s@"<>]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
// Free text (error messages) may quote a key, a link or an address; those are cut out.
export const scrub = (s, n = 500) => String(s == null ? "" : s).replace(SECRETISH, "[redacted]").slice(0, n);

export function log(level, event, fields = {}) {
  const o = { level, event };
  for (const [k, v] of Object.entries(fields)) o[k] = typeof v === "string" ? scrub(v) : v;
  try { console.log(JSON.stringify(o)); } catch {}
}

// Per-isolate counters of the Worker.
const pending = Object.create(null);
let lastFlush = Date.now();
export function count(k, n = 1) { pending[k] = (pending[k] || 0) + n; }

// Adds counters to the current hour. One D1 row written per call.
export async function addHourly(db, c) {
  const keys = COUNTERS.filter((k) => c[k]);
  if (!db || !keys.length) return;
  await db.prepare(`INSERT INTO ops_hourly(hour,${keys.join(",")}) VALUES(?${",?".repeat(keys.length)})
    ON CONFLICT(hour) DO UPDATE SET ${keys.map((k) => `${k}=${k}+excluded.${k}`).join(",")}`).bind(hourOf(), ...keys.map((k) => c[k])).run();
}

// Called after every request: writes the isolate's counters when FLUSH_MS has passed (or force).
export function maybeFlush(env, ctx, force = false) {
  const now = Date.now();
  if (!force && now - lastFlush < FLUSH_MS && !URGENT.some((k) => pending[k])) return;
  lastFlush = now;
  const c = {};
  for (const k of Object.keys(pending)) { c[k] = pending[k]; delete pending[k]; }
  const p = addHourly(env.DB, c).catch((e) => {
    for (const k of Object.keys(c)) count(k, c[k]); // kept for the next flush
    log("error", "metrics_flush_failed", { error: String(e && e.message || e) });
  });
  if (ctx && ctx.waitUntil) ctx.waitUntil(p);
  return p;
}

// Logs refusals at most once a minute per (drive, errno) per isolate, with how many were left out.
const seen = new Map();
export function logLimited(level, event, key, fields) {
  const now = Date.now(), s = seen.get(key);
  if (s && now - s.t < 60_000) { s.n++; return; }
  seen.set(key, { t: now, n: 0 });
  if (seen.size > 5000) seen.clear();
  log(level, event, { ...fields, suppressed: s ? s.n : 0 });
}
