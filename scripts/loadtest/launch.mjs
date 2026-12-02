#!/usr/bin/env node
// Launch-day load test for a remoteSSD test deployment (never production): sign-up bursts, many first
// sessions at once, and one heavy drive next to a light one. Plain Node 22, no dependencies.
//
//   APP_URL=https://<app worker> MCP_URL=https://<mcp worker> TEST_KEY=... node launch.mjs <command> [json options]
//
// Commands (options are JSON, all optional):
//   signup  {"rate":5,"secs":20,"prefix":"a"}   open-loop sign-ups (request a link, then verify it) at `rate`/s;
//                                                new accounts are appended to $STATE
//   session {"users":50,"files":20,"from":0,"tag":"s1","par":4}
//                                                `users` accounts from $STATE start a first session at once:
//                                                list /, write `files` small files, read them, MCP initialize,
//                                                whoami and list_files
//   heavy   {"rate":200,"secs":20,"heavy":0,"light":1,"lightRate":2}   (or "conc":N for a closed loop)
//                                                open-loop traffic at `rate`/s on one drive (70 % stat/read,
//                                                30 % small writes) while a second drive gets `lightRate`/s
//   probe   {"rate":4,"secs":20,"acct":1}         light steady traffic on one drive, to run beside another command
//   stats                                        GET /__stats (needs ADMIN_KEY)
// Every command prints one JSON summary: per operation count, p50/p95/p99/max in ms, statuses and errors.
// TEST_KEY is the deployment's x-test-key secret: sign-in answers then carry the link instead of emailing it.
// State (accounts with their session keys) goes to $STATE (default ./loadtest-state.json); keep it private.
import fs from "node:fs";

const APP = (process.env.APP_URL || "").replace(/\/+$/, "");
const MCP = (process.env.MCP_URL || "").replace(/\/+$/, "");
const TEST_KEY = process.env.TEST_KEY || "";
const STATE = process.env.STATE || "loadtest-state.json";
const TIMEOUT = Number(process.env.TIMEOUT_MS || 15000);
// Some workers.dev zones challenge clients without a browser-like User-Agent.
const UA = process.env.UA || "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36";
if (!APP) { console.error("set APP_URL"); process.exit(2); }

const [cmd, arg] = process.argv.slice(2);
const o = arg ? JSON.parse(arg) : {};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const st = fs.existsSync(STATE) ? JSON.parse(fs.readFileSync(STATE, "utf8")) : { accounts: [] };
const save = () => fs.writeFileSync(STATE, JSON.stringify(st), { mode: 0o600 });

// Per-operation latency samples and outcomes.
const ops = {};
let sent = 0;
function rec(op, ms, status, err) {
  const s = ops[op] || (ops[op] = { lat: [], status: {}, errs: {} });
  s.lat.push(ms);
  s.status[status] = (s.status[status] || 0) + 1;
  if (err) s.errs[err] = (s.errs[err] || 0) + 1;
}
const q = (a, p) => a.length ? Math.round(a[Math.min(a.length - 1, Math.ceil(a.length * p) - 1)]) : null;
function summary(extra = {}) {
  const out = { ...extra, requests: sent, ops: {} };
  let n = 0, bad = 0;
  for (const [k, s] of Object.entries(ops)) {
    const a = s.lat.slice().sort((x, y) => x - y);
    const b = Object.entries(s.status).filter(([c]) => c === "timeout" || c === "neterr" || c === "429" || +c >= 500).reduce((t, [, v]) => t + v, 0);
    n += a.length; bad += b;
    out.ops[k] = { n: a.length, p50: q(a, 0.5), p95: q(a, 0.95), p99: q(a, 0.99), max: a.length ? Math.round(a[a.length - 1]) : null,
      errRate: +(b / a.length).toFixed(4), status: s.status, ...(Object.keys(s.errs).length ? { errs: s.errs } : {}) };
  }
  out.errRate = n ? +(bad / n).toFixed(4) : 0;
  return out;
}

// One HTTP request, timed. Returns { status, body, ms }; status is "timeout" or "neterr" when there was no answer.
async function req(op, url, { method = "GET", headers = {}, body, json = true } = {}) {
  const t0 = performance.now();
  sent++;
  let status, data = null, err = null, timer;
  try {
    // A manual timer as well as the abort signal: a stalled response body was seen to outlive the signal.
    const ac = new AbortController();
    const r = await Promise.race([
      fetch(url, { method, body, headers: { "user-agent": UA, ...headers }, signal: ac.signal }),
      new Promise((_, rej) => { timer = setTimeout(() => { ac.abort(); const e = new Error("timeout"); e.name = "TimeoutError"; rej(e); }, TIMEOUT); }),
    ]);
    status = r.status;
    const text = await Promise.race([r.text(), new Promise((_, rej) => { clearTimeout(timer); timer = setTimeout(() => { ac.abort(); const e = new Error("timeout"); e.name = "TimeoutError"; rej(e); }, TIMEOUT); })]);
    clearTimeout(timer);
    if (json) { try { data = JSON.parse(text); } catch { data = { raw: text.slice(0, 120) }; } } else data = text;
    if (status >= 400) err = `${status} ${(data && (data.errno || data.error && data.error.message)) || ""} ${String((data && (data.error && data.error.message || data.error)) || (data && data.raw) || "").slice(0, 80)}`.trim();
  } catch (e) {
    status = e.name === "TimeoutError" ? "timeout" : "neterr";
    err = `${status} ${String(e.cause && e.cause.code || e.message).slice(0, 80)}`;
  } finally {
    clearTimeout(timer);
  }
  const ms = performance.now() - t0;
  rec(op, ms, status, err);
  return { status, body: data, ms };
}
const post = (op, path, b, h = {}) => req(op, APP + path, { method: "POST", headers: { "content-type": "application/json", ...h }, body: JSON.stringify(b) });

// Open loop: start `fn(i)` `rate` times a second for `secs` seconds, without waiting for answers.
async function openLoop(rate, secs, fn) {
  const total = Math.round(rate * secs), t0 = performance.now(), running = [];
  for (let i = 0; i < total; i++) {
    const due = t0 + (i * 1000) / rate - performance.now();
    if (due > 1) await sleep(due);
    running.push(fn(i));
  }
  await Promise.allSettled(running);
  return (performance.now() - t0) / 1000;
}

async function signupOne(email) {
  const t0 = performance.now();
  const a = await post("auth_request", "/api/auth/request", { email }, TEST_KEY ? { "x-test-key": TEST_KEY } : {});
  const link = a.body && a.body.testLink;
  if (!link) { rec("signup_total", performance.now() - t0, a.status, "request failed"); return null; }
  const token = new URL(link).searchParams.get("token");
  const v = await post("auth_verify", "/api/auth/verify", { token });
  rec("signup_total", performance.now() - t0, v.status, v.status === 200 ? null : "verify failed");
  return v.status === 200 && v.body.session ? { email, key: v.body.session, drive: v.body.drive } : null;
}

async function firstSession(a, files, tag, par) {
  const H = { authorization: `Bearer ${a.key}` };
  const D = `${APP}/d/${a.drive}`;
  const t0 = performance.now();
  await req("list_root", `${D}/list?path=/`, { headers: H });
  const paths = Array.from({ length: files }, (_, i) => `/${tag}/notes-${i}.md`);
  const pool = async (fn) => { const q = paths.slice(); await Promise.all(Array.from({ length: par }, async () => { while (q.length) await fn(q.shift()); })); };
  await pool((p) => req("write", `${D}/write?path=${encodeURIComponent(p)}`, { method: "POST", headers: H, body: `# ${p}\n${"hello from the load test\n".repeat(20)}` }));
  await pool((p) => req("read", `${D}/read?path=${encodeURIComponent(p)}`, { headers: H, json: false }));
  if (MCP) {
    const M = { ...H, "content-type": "application/json", accept: "application/json, text/event-stream" };
    const rpc = (op, id, method, params) => req(op, `${MCP}/mcp`, { method: "POST", headers: M, body: JSON.stringify({ jsonrpc: "2.0", id, method, params }) });
    await rpc("mcp_initialize", 1, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "loadtest", version: "1" } });
    const w = await rpc("mcp_whoami", 2, "tools/call", { name: "whoami", arguments: {} });
    if (w.status === 200 && w.body && (w.body.error || (w.body.result && w.body.result.isError))) rec("mcp_tool_error", 0, "tool_error", JSON.stringify(w.body.error || w.body.result.content).slice(0, 100));
    await rpc("mcp_list_files", 3, "tools/call", { name: "list_files", arguments: { path: `/${tag}` } });
  }
  rec("session_total", performance.now() - t0, 200);
}

const t0 = Date.now();
if (cmd === "signup") {
  const rate = o.rate || 1, secs = o.secs || 10, prefix = o.prefix || "x";
  const base = st.accounts.length;
  const made = [];
  const wall = await openLoop(rate, secs, async (i) => { const a = await signupOne(`load-${prefix}-${base + i}@example.com`); if (a) made.push(a); });
  st.accounts.push(...made); save();
  console.log(JSON.stringify(summary({ cmd, rate, secs, wall: +wall.toFixed(1), created: made.length, attempted: Math.round(rate * secs) })));
} else if (cmd === "session") {
  const users = o.users || 10, from = o.from || 0, files = o.files ?? 20, tag = o.tag || `s${Date.now()}`, par = o.par || 4;
  const list = st.accounts.slice(from, from + users);
  if (list.length < users) { console.error(`only ${list.length} accounts in ${STATE}`); process.exit(2); }
  // Spread the starts over `spread` ms (default 1 s): a crowd arriving together, not one synchronized tick.
  const spread = o.spread ?? 1000;
  await Promise.all(list.map(async (a, i) => { await sleep((i * spread) / users); await firstSession(a, files, tag, par); }));
  const wall = (Date.now() - t0) / 1000;
  console.log(JSON.stringify(summary({ cmd, users, files, wall: +wall.toFixed(1), reqPerSec: Math.round(sent / wall) })));
} else if (cmd === "heavy") {
  const rate = o.rate || 100, secs = o.secs || 20, lightRate = o.lightRate ?? 2;
  const hv = st.accounts[o.heavy ?? 0], lt = st.accounts[o.light ?? 1];
  const H = { authorization: `Bearer ${hv.key}` }, L = { authorization: `Bearer ${lt.key}` };
  const D = `${APP}/d/${hv.drive}`, LD = `${APP}/d/${lt.drive}`;
  // A working set of 50 files on the heavy drive so reads hit real entries.
  if (!o.noSeed) await Promise.all(Array.from({ length: 50 }, (_, i) => req("seed", `${D}/write?path=/hot/f${i}.txt`, { method: "POST", headers: H, body: "x".repeat(512) })));
  for (const k of Object.keys(ops)) delete ops[k];
  const light = openLoop(lightRate, secs, (i) => i % 2
    ? req("light_stat", `${LD}/list?path=/`, { headers: L })
    : req("light_write", `${LD}/write?path=/light/l${i % 20}.txt`, { method: "POST", headers: L, body: "light " + i }));
  const one = (i) => {
    const f = `/hot/f${i % 50}.txt`, r = i % 10;
    if (r < 4) return req("heavy_stat", `${D}/stat?path=${f}`, { headers: H });
    if (r < 7) return req("heavy_read", `${D}/read?path=${f}`, { headers: H, json: false });
    return req("heavy_write", `${D}/write?path=${f}`, { method: "POST", headers: H, body: "y".repeat(512) + i });
  };
  // conc: closed loop with that many requests in flight (finds the drive's ceiling without piling up
  // connections on the load generator); otherwise open loop at `rate`.
  let wall;
  if (o.conc) {
    const end = performance.now() + secs * 1000, t1 = performance.now();
    let i = 0;
    await Promise.all(Array.from({ length: o.conc }, async () => { while (performance.now() < end) await one(i++); }));
    wall = (performance.now() - t1) / 1000;
  } else wall = await openLoop(rate, secs, one);
  await light;
  console.log(JSON.stringify(summary({ cmd, rate, secs, wall: +wall.toFixed(1), reqPerSec: Math.round(sent / wall) })));
} else if (cmd === "probe") {
  // A light, steady client on its own drive, run next to a load run (in another process) to tell a slow
  // service from a saturated load generator.
  const rate = o.rate || 4, secs = o.secs || 20, a = st.accounts[o.acct ?? 1];
  const H = { authorization: `Bearer ${a.key}` }, D = `${APP}/d/${a.drive}`;
  const wall = await openLoop(rate, secs, (i) => i % 2
    ? req("probe_list", `${D}/list?path=/`, { headers: H })
    : req("probe_write", `${D}/write?path=/probe/p${i % 20}.txt`, { method: "POST", headers: H, body: "probe " + i }));
  console.log(JSON.stringify(summary({ cmd, rate, secs, wall: +wall.toFixed(1) })));
} else if (cmd === "stats") {
  const r = await fetch(APP + "/__stats", { headers: { "user-agent": UA, "x-admin-key": process.env.ADMIN_KEY || "" } });
  const j = await r.json();
  console.log(JSON.stringify({ requests: j.requests, driveRequests: j.driveRequests, workerRequests: j.workerRequests, drives: Object.keys(j.drives || {}).length }));
} else {
  console.error("usage: node launch.mjs signup|session|heavy|stats [json options]");
  process.exit(2);
}
