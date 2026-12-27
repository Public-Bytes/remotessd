// Load generator for a remoteSSD deployment, run on Cloudflare so the numbers aren't limited by the
// machine that starts the test. A Worker with a service binding (TARGET) to the drive Worker under test,
// and a Durable Object class (Client) whose instances are the virtual clients: each one drives a share
// of the agents, opens its share of change-feed sockets and keeps latency histograms.
//
// Control API (header x-load-key: LOAD_KEY):
//   POST /signup  {from, n, seed}        signs up accounts load-<i>@example.com through the test sign-in path
//   POST /plan    {email, plan, seats}   sets a plan (ADMIN_KEY)
//   POST /keys    {session, n, prefix}   creates n agent keys on one drive
//   POST /seed    {key, files, folders, size, overwrite}  fills a drive with small files (batches)
//   POST /start   {clients, agents, ...} starts a run on `clients` Client objects (see Client.run)
//   GET  /results?clients=N&run=ID       merged results of a run
//   POST /call    {path, method, key|dev} one request to the drive (cleanup, stats, usage)
// Results are kept in each Client's storage until the next run.

import { DurableObject } from "cloudflare:workers";

const B = 1.05; // histogram bucket ratio: about 2.5 % resolution
const NB = 260; // up to ~ 300 s
const bucket = (ms) => (ms < 1 ? 0 : Math.min(NB - 1, 1 + Math.floor(Math.log(ms) / Math.log(B))));
const bucketMs = (i) => (i === 0 ? 0.5 : Math.pow(B, i - 0.5));
const TB = 1.25, TNB = 50; // per-second timeline histograms, coarser
const tbucket = (ms) => (ms < 1 ? 0 : Math.min(TNB - 1, 1 + Math.floor(Math.log(ms) / Math.log(TB))));
export const pct = (h, p, bm = bucketMs) => {
  const n = h.reduce((a, b) => a + b, 0);
  if (!n) return null;
  let k = Math.ceil(n * p);
  for (let i = 0; i < h.length; i++) { k -= h[i]; if (k <= 0) return Math.round(bm(i) * 10) / 10; }
  return null;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const rnd = (n) => Math.floor(Math.random() * n);
const pick = (a) => a[rnd(a.length)];
const bytes = (n) => { const b = new Uint8Array(n); for (let i = 0; i < n; i += 65536) crypto.getRandomValues(b.subarray(i, Math.min(n, i + 65536))); return b; };
const text = (n) => { const s = "lorem ipsum dolor sit amet, consectetur adipiscing elit\n"; let o = ""; while (o.length < n) o += s; return o.slice(0, n); };

function batchBody(items) { // drive.js batch format: 4-byte header length, JSON header, inline bytes
  const datas = [];
  const hdr = { items: items.map((it) => { if (it.data) { datas.push(it.data); return { op: "commit", path: it.path, f: { len: it.data.length } }; } return it; }) };
  const h = new TextEncoder().encode(JSON.stringify(hdr));
  const total = 4 + h.length + datas.reduce((t, d) => t + d.length, 0);
  const out = new Uint8Array(total);
  new DataView(out.buffer).setUint32(0, h.length);
  out.set(h, 4);
  let o = 4 + h.length;
  for (const d of datas) { out.set(d, o); o += d.length; }
  return out;
}

// Operation mixes: weights per operation.
const MIXES = {
  // Many accounts: 70 % reads, stats and lists; 20 % small saves and batches; 5 % renames and deletes;
  // 5 % versions and undo.
  accounts: { stat: 25, list: 20, read: 15, readmany: 5, stats: 5, write: 14, batch: 6, mv: 2.5, rm: 2.5, versions: 3, revert: 1, undelete: 1 },
  // One hot drive: a team's agents, mostly reads, a quarter writes.
  hot: { stat: 30, list: 20, read: 15, readmany: 5, write: 18, batch: 5, mv: 2, rm: 2, versions: 2, revert: 0.5, undelete: 0.5 },
};

export class Client extends DurableObject {
  constructor(ctx, env) { super(ctx, env); this.env = env; }

  async fetch(req) {
    const u = new URL(req.url);
    if (u.pathname === "/start") {
      const cfg = await req.json();
      if (this.running) return Response.json({ error: "busy" }, { status: 409 });
      await this.ctx.storage.put("cfg", cfg);
      await this.ctx.storage.delete("res");
      await this.ctx.storage.setAlarm(Date.now() + 10);
      return Response.json({ ok: true });
    }
    if (u.pathname === "/results") return Response.json((await this.ctx.storage.get("res")) || { pending: true, running: !!this.running });
    return new Response("not found", { status: 404 });
  }

  async alarm() {
    const cfg = await this.ctx.storage.get("cfg");
    if (!cfg || this.running) return;
    this.running = true;
    try { await this.ctx.storage.put("res", await this.run(cfg)); }
    catch (e) { await this.ctx.storage.put("res", { error: String(e && e.stack || e).slice(0, 1000) }); }
    finally { this.running = false; await this.ctx.storage.delete("cfg"); }
  }

  // cfg: { run, agents: [{ key, drive, id }], sockets: [{ key }], mix, steps: [{ rate, secs }], maxInflight,
  //        perAgentInflight, shared: [paths], start }  (rate: requests/s for this client)
  async run(cfg) {
    const T = this.env.TARGET, mix = MIXES[cfg.mix] || cfg.mix;
    const ops = Object.keys(mix), wsum = ops.reduce((t, o) => t + mix[o], 0);
    const chooseOp = () => { let r = Math.random() * wsum; for (const o of ops) { r -= mix[o]; if (r <= 0) return o; } return ops[0]; };
    const st = { ops: {}, status: {}, errno: {}, overloaded: 0, thrown: 0, thrownMsgs: {}, skipped: 0, costOps: 0, costMissing: 0, sent: 0, ok: 0,
      ws: { opened: 0, failed: 0, msgs: 0, closed: 0, lag: new Array(NB).fill(0), failMsgs: {} }, timeline: [], drives: {} };
    const t0 = cfg.start && cfg.start > Date.now() ? cfg.start : Date.now();
    if (cfg.start && cfg.start > Date.now()) await sleep(cfg.start - Date.now());
    const opStat = (o) => (st.ops[o] ||= { n: 0, ok: 0, err: 0, h: new Array(NB).fill(0) });
    const sec = (t) => { const i = Math.floor((t - t0) / 1000); while (st.timeline.length <= i) st.timeline.push({ n: 0, e: 0, h: new Array(TNB).fill(0) }); return st.timeline[i]; };

    // Change-feed sockets, opened first and held for the run.
    const socks = [];
    for (const s of cfg.sockets || []) {
      try {
        const r = await T.fetch(`https://drive/d/-/watch${cfg.batchFeed === false ? "" : "?batch=1"}`, { headers: { upgrade: "websocket", authorization: `Bearer ${s.key}` } });
        if (r.webSocket) { const dv = (st.drives[s.drive] ||= [0, 0]); dv[0]++; dv[1]++; }
        if (!r.webSocket) { st.ws.failed++; st.ws.failMsgs[r.status] = (st.ws.failMsgs[r.status] || 0) + 1; continue; }
        const ws = r.webSocket; ws.accept(); st.ws.opened++;
        ws.addEventListener("message", (ev) => {
          try {
            const m = JSON.parse(ev.data);
            for (const x of Array.isArray(m) ? m : [m]) { st.ws.msgs++; if (x.t) st.ws.lag[bucket(Date.now() - x.t)]++; }
          } catch {}
        });
        ws.addEventListener("close", () => { st.ws.closed++; });
        socks.push(ws);
      } catch (e) { st.ws.failed++; const k = String(e).slice(0, 80); st.ws.failMsgs[k] = (st.ws.failMsgs[k] || 0) + 1; }
    }

    // Per-agent state: files it knows, files it deleted, versions seen.
    const agents = cfg.agents.map((a) => ({ ...a, files: [...(a.files || [])], gone: [], vids: new Map(), inflight: 0, n: 0 }));
    const H = (a, extra = {}) => ({ authorization: `Bearer ${a.key}`, "x-cost": "1", ...extra });
    const q = (p) => encodeURIComponent(p);
    const folderOf = (p) => p.slice(0, p.lastIndexOf("/")) || "/";
    const mine = (a) => `${a.home}/f${a.n++ % 400}-${rnd(1e9).toString(36)}.txt`;

    async function one(a, op) {
      // Returns [Response | null, body text]; turns the op into a request.
      const shared = cfg.shared && cfg.shared.length && Math.random() < (cfg.sharedShare || 0);
      const known = a.files.length ? pick(a.files) : null;
      const target = shared ? pick(cfg.shared) : known;
      switch (op) {
        case "stat": return T.fetch(`https://drive/d/-/stat?path=${q(target || a.home)}`, { headers: H(a) });
        case "list": return T.fetch(`https://drive/d/-/list?path=${q(target ? folderOf(target) : a.home)}`, { headers: H(a) });
        case "read": return T.fetch(`https://drive/d/-/read?path=${q(target || a.home + "/none")}`, { headers: H(a) });
        case "readmany": return T.fetch(`https://drive/d/-/readmany`, { method: "POST", headers: H(a, { "content-type": "application/json" }), body: JSON.stringify({ paths: [0, 1, 2, 3].map(() => (a.files.length ? pick(a.files) : a.home)) }) });
        case "stats": return T.fetch(`https://drive/d/-/stats`, { headers: H(a) });
        case "write": {
          // Half overwrite a known file, half create a new one in the agent's folder.
          const p = shared ? target : known && Math.random() < 0.5 ? known : mine(a);
          const r = await T.fetch(`https://drive/d/-/write?path=${q(p)}`, { method: "PUT", headers: H(a), body: text(512 + rnd(3584)) });
          if (r.status === 200 && !a.files.includes(p)) { a.files.push(p); if (a.files.length > 300) a.files.splice(rnd(200), 1); }
          return r;
        }
        case "batch": {
          const items = [0, 1, 2, 3].map(() => ({ path: known && Math.random() < 0.5 ? pick(a.files) : mine(a), data: new TextEncoder().encode(text(256 + rnd(2048))) }));
          const r = await T.fetch(`https://drive/d/-/batch`, { method: "POST", headers: H(a), body: batchBody(items) });
          if (r.status === 200) for (const it of items) if (!a.files.includes(it.path)) a.files.push(it.path);
          return r;
        }
        case "mv": {
          if (a.files.length < 5) return one(a, "write");
          const i = rnd(a.files.length), from = a.files[i], to = mine(a);
          const r = await T.fetch(`https://drive/d/-/mv?path=${q(from)}&to=${q(to)}`, { method: "POST", headers: H(a) });
          if (r.status === 200) a.files[i] = to;
          return r;
        }
        case "rm": {
          if (a.files.length < 5) return one(a, "write");
          const i = rnd(a.files.length), p = a.files[i];
          const r = await T.fetch(`https://drive/d/-/rm?path=${q(p)}`, { method: "POST", headers: H(a) });
          if (r.status === 200) { a.files.splice(i, 1); a.gone.push(p); if (a.gone.length > 50) a.gone.shift(); }
          return r;
        }
        case "versions": {
          const p = target || a.home;
          const r = await T.fetch(`https://drive/d/-/versions?path=${q(p)}&limit=10`, { headers: H(a) });
          if (r.status === 200) { const j = await r.clone().json(); if (j.versions && j.versions.length) a.vids.set(p, j.versions[0].vid); if (a.vids.size > 50) a.vids.delete(a.vids.keys().next().value); }
          return r;
        }
        case "revert": {
          if (!a.vids.size) return one(a, "versions");
          const [p, vid] = pick([...a.vids]);
          a.vids.delete(p);
          return T.fetch(`https://drive/d/-/revert?path=${q(p)}&vid=${vid}`, { method: "POST", headers: H(a) });
        }
        case "undelete": {
          if (!a.gone.length) return one(a, "versions");
          const p = a.gone.shift();
          const r = await T.fetch(`https://drive/d/-/undelete?path=${q(p)}`, { method: "POST", headers: H(a) });
          if (r.status === 200) a.files.push(p);
          return r;
        }
      }
    }

    let inflight = 0;
    const maxIn = cfg.maxInflight || 400, perAgent = cfg.perAgentInflight || 2;
    async function fire(a, op) {
      inflight++; a.inflight++; st.sent++;
      const t = Date.now();
      const s = opStat(op);
      s.n++;
      let ok = false, errKey = null;
      try {
        const r = await one(a, op);
        const body = await r.text();
        const ms = Date.now() - t;
        s.h[bucket(ms)]++;
        const tl = sec(t); tl.n++; tl.h[tbucket(ms)]++;
        st.status[r.status] = (st.status[r.status] || 0) + 1;
        let cost = null;
        if (r.headers.get("x-meta")) { try { cost = JSON.parse(r.headers.get("x-meta"))._cost; } catch {} }
        else if (body && body[0] === "{") {
          try { const j = JSON.parse(body); cost = j._cost; if (r.status >= 400 && j.errno) errKey = j.errno; } catch {}
        }
        const dv = (st.drives[a.drive] ||= [0, 0]);
        if (r.status !== 401) dv[0]++;
        if (cost && typeof cost.ops === "number") { st.costOps += cost.ops; dv[1] += cost.ops; } else if (r.status < 500 && r.status !== 401) st.costMissing++;
        if (/overloaded/i.test(body)) st.overloaded++;
        // ENOENT/EEXIST on files another agent just moved are expected outcomes, not failures.
        ok = r.status < 400 || (r.status === 404 || r.status === 409) && !/overloaded/i.test(body);
        if (!ok) { tl.e++; if (errKey) st.errno[errKey] = (st.errno[errKey] || 0) + 1; }
        if (r.status >= 500 && !errKey) { const k = body.slice(0, 120); st.thrownMsgs[k] = (st.thrownMsgs[k] || 0) + 1; }
      } catch (e) {
        const ms = Date.now() - t; s.h[bucket(ms)]++;
        const tl = sec(t); tl.n++; tl.e++;
        st.thrown++;
        const m = String(e && e.message || e).slice(0, 120);
        if (/overloaded/i.test(m)) st.overloaded++;
        st.thrownMsgs[m] = (st.thrownMsgs[m] || 0) + 1;
      } finally {
        if (ok) { s.ok++; st.ok++; } else s.err++;
        inflight--; a.inflight--;
      }
    }

    // Open loop: requests are started on a schedule. A request that would exceed the in-flight caps is
    // counted as skipped (the drive is not keeping up), not queued.
    const TICK = 10;
    let carry = 0;
    for (const step of cfg.steps) {
      const end = Date.now() + step.secs * 1000;
      while (Date.now() < end) {
        const t = Date.now();
        carry += step.rate * TICK / 1000;
        while (carry >= 1) {
          carry--;
          const a = agents[rnd(agents.length)];
          if (inflight >= maxIn || a.inflight >= perAgent) { st.skipped++; continue; }
          fire(a, chooseOp());
        }
        const left = TICK - (Date.now() - t);
        if (left > 0) await sleep(left);
      }
    }
    for (let i = 0; i < 600 && inflight > 0; i++) await sleep(100);
    await sleep(1500); // last change-feed messages
    for (const ws of socks) { try { ws.close(1000, "done"); } catch {} }
    st.inflightLeft = inflight;
    st.t0 = t0;
    return st;
  }
}

function merge(all) {
  const m = { ops: {}, status: {}, errno: {}, overloaded: 0, thrown: 0, thrownMsgs: {}, skipped: 0, costOps: 0, costMissing: 0, sent: 0, ok: 0,
    ws: { opened: 0, failed: 0, msgs: 0, closed: 0, lag: new Array(NB).fill(0), failMsgs: {} }, timeline: [], errors: [], t0: Infinity, drives: {} };
  const add = (a, b) => { for (const k in b) a[k] = (a[k] || 0) + b[k]; };
  for (const r of all) if (r.t0) m.t0 = Math.min(m.t0, r.t0);
  for (const r of all) {
    if (r.error) { m.errors.push(r.error); continue; }
    for (const k of ["overloaded", "thrown", "skipped", "costOps", "costMissing", "sent", "ok"]) m[k] += r[k] || 0;
    for (const [d, [n, c]] of Object.entries(r.drives || {})) { const x = (m.drives[d] ||= [0, 0]); x[0] += n; x[1] += c; }
    add(m.status, r.status); add(m.errno, r.errno); add(m.thrownMsgs, r.thrownMsgs);
    for (const [o, s] of Object.entries(r.ops)) {
      const x = (m.ops[o] ||= { n: 0, ok: 0, err: 0, h: new Array(NB).fill(0) });
      x.n += s.n; x.ok += s.ok; x.err += s.err; s.h.forEach((v, i) => (x.h[i] += v));
    }
    for (const k of ["opened", "failed", "msgs", "closed"]) m.ws[k] += r.ws[k];
    add(m.ws.failMsgs, r.ws.failMsgs); r.ws.lag.forEach((v, i) => (m.ws.lag[i] += v));
    const off = Math.round((r.t0 - m.t0) / 1000);
    r.timeline.forEach((s, i) => {
      while (m.timeline.length <= i + off) m.timeline.push({ n: 0, e: 0, h: new Array(TNB).fill(0) });
      const x = m.timeline[i + off]; x.n += s.n; x.e += s.e; s.h.forEach((v, j) => (x.h[j] += v));
    });
  }
  const tbm = (i) => (i === 0 ? 0.5 : Math.pow(TB, i));
  const all_h = new Array(NB).fill(0);
  const ops = {};
  for (const [o, s] of Object.entries(m.ops)) {
    s.h.forEach((v, i) => (all_h[i] += v));
    ops[o] = { n: s.n, ok: s.ok, err: s.err, p50: pct(s.h, 0.5), p95: pct(s.h, 0.95), p99: pct(s.h, 0.99), max: pct(s.h, 1) };
  }
  return { sent: m.sent, ok: m.ok, skipped: m.skipped, thrown: m.thrown, overloaded: m.overloaded, status: m.status, errno: m.errno, thrownMsgs: m.thrownMsgs,
    costOps: Math.round(m.costOps * 10) / 10, costMissing: m.costMissing, errors: m.errors,
    all: { p50: pct(all_h, 0.5), p95: pct(all_h, 0.95), p99: pct(all_h, 0.99), max: pct(all_h, 1) }, ops,
    ws: { opened: m.ws.opened, failed: m.ws.failed, failMsgs: m.ws.failMsgs, msgs: m.ws.msgs, closedEarly: m.ws.closed, lagP50: pct(m.ws.lag, 0.5), lagP95: pct(m.ws.lag, 0.95), lagP99: pct(m.ws.lag, 0.99) },
    t0: m.t0, drives: m.drives,
    timeline: m.timeline.map((s) => ({ n: s.n, e: s.e, p50: pct(s.h, 0.5, tbm), p99: pct(s.h, 0.99, tbm) })) };
}

const J = (b, s = 200) => Response.json(b, { status: s });

export default {
  async fetch(req, env) {
    if (!env.LOAD_KEY || req.headers.get("x-load-key") !== env.LOAD_KEY) return J({ error: "no" }, 401);
    const u = new URL(req.url), T = env.TARGET;
    const body = req.method === "POST" ? await req.json().catch(() => ({})) : {};
    const post = (path, b, h = {}) => T.fetch(`https://drive${path}`, { method: "POST", headers: { "content-type": "application/json", ...h }, body: JSON.stringify(b) }).then((r) => r.json());

    if (u.pathname === "/signup") {
      // body.conc: sign-ups at once (default 10); body.keep: return the accounts (else only counts and times);
      // body.captcha: a Turnstile token for deployments that ask for one. ms: each sign-up's time, request + verify.
      const out = [], errs = [], ms = [], msReq = [];
      const idx = Array.from({ length: body.n }, (_, i) => body.from + i);
      await Promise.all(Array.from({ length: body.conc || 10 }, async () => {
        for (let i; (i = idx.shift()) != null;) {
          const t = Date.now();
          try {
            const email = `load-${body.seed || "x"}-${i}@example.com`;
            const a = await post("/api/auth/request", { email, captcha: body.captcha }, { "x-test-key": env.TEST_KEY });
            if (!a.testLink) { errs.push({ step: "request", ...a }); continue; }
            msReq.push(Date.now() - t);
            const token = new URL(a.testLink).searchParams.get("token");
            const v = await post("/api/auth/verify", { token });
            if (!v.session) { errs.push({ step: "verify", ...v }); continue; }
            ms.push(Date.now() - t);
            out.push({ i, email, drive: v.drive, key: v.session });
          } catch (e) { errs.push(String(e)); }
        }
      }));
      return J({ ok: out.length, ms, msReq, accounts: body.keep === false ? undefined : out.sort((x, y) => x.i - y.i), errs: errs.slice(0, 5), nErr: errs.length });
    }
    if (u.pathname === "/plan") return J(await post("/api/admin/plan", body, { "x-admin-key": env.ADMIN_KEY }));
    if (u.pathname === "/keys") {
      const keys = [];
      for (let i = 0; i < body.n; i += 20) {
        const got = await Promise.all(Array.from({ length: Math.min(20, body.n - i) }, (_, j) =>
          post("/api/keys", { name: `${body.prefix || "agent"}-${i + j}` }, { authorization: `Bearer ${body.session}` })));
        for (const g of got) if (g.key) keys.push(g.key);
      }
      return J({ keys });
    }
    if (u.pathname === "/seed") {
      // files: how many; folders: spread over; overwrite: save each file again (makes history).
      const paths = Array.from({ length: body.files }, (_, i) => `${body.root || ""}/d${i % (body.folders || 1)}/s${i}.txt`);
      const rounds = body.overwrite ? 2 : 1, results = { ok: 0, err: 0, status: {} };
      for (let r = 0; r < rounds; r++) {
        const chunks = [];
        for (let i = 0; i < paths.length; i += body.per || 500) chunks.push(paths.slice(i, i + (body.per || 500)));
        await Promise.all(Array.from({ length: 4 }, async () => {
          for (let c; (c = chunks.shift());) {
            const res = await T.fetch(`https://drive/d/-/batch`, { method: "POST", headers: { authorization: `Bearer ${body.key}` },
              body: batchBody(c.map((p) => ({ path: p, data: new TextEncoder().encode(text((body.size || 1024) + r)) }))) });
            results.status[res.status] = (results.status[res.status] || 0) + 1;
            const j = await res.json().catch(() => ({}));
            for (const x of j.results || []) x.status === 200 ? results.ok++ : results.err++;
          }
        }));
      }
      return J({ ...results, sample: paths.slice(0, 3) });
    }
    if (u.pathname === "/start") {
      // body: { run, clients, agents: [...], sockets: [...], perClient: {...cfg}, rate (total) , steps: [{rate,secs}] }
      const n = body.clients, ns = env.CLIENT;
      const start = Date.now() + 3000 + n * 20;
      const res = await Promise.all(Array.from({ length: n }, (_, c) => {
        const agents = body.agents.filter((_, i) => i % n === c);
        const sockets = (body.sockets || []).filter((_, i) => i % n === c);
        const steps = body.steps.map((s) => ({ rate: s.rate / n, secs: s.secs }));
        const cfg = { run: body.run, agents, sockets, mix: body.mix, steps, batchFeed: body.batchFeed, maxInflight: body.maxInflight, perAgentInflight: body.perAgentInflight, shared: body.shared, sharedShare: body.sharedShare, start };
        return ns.get(ns.idFromName(`c${c}`)).fetch("https://c/start", { method: "POST", body: JSON.stringify(cfg) }).then((r) => r.json());
      }));
      return J({ started: res.filter((r) => r.ok).length, res: res.filter((r) => !r.ok).slice(0, 3), start });
    }
    if (u.pathname === "/results") {
      const n = Number(u.searchParams.get("clients")), ns = env.CLIENT;
      const all = await Promise.all(Array.from({ length: n }, (_, c) => ns.get(ns.idFromName(`c${c}`)).fetch("https://c/results").then((r) => r.json())));
      const pending = all.filter((r) => r.pending).length;
      if (pending && !u.searchParams.get("partial")) return J({ pending });
      return J({ pending, ...merge(all.filter((r) => !r.pending)) });
    }
    if (u.pathname === "/call") {
      const h = body.dev ? { "x-key": env.DEV_KEY } : body.admin ? { "x-admin-key": env.ADMIN_KEY } : { authorization: `Bearer ${body.key}` };
      const t = Date.now();
      const r = await T.fetch(`https://drive${body.path}`, { method: body.method || "GET", headers: h });
      const txt = await r.text();
      let j; try { j = JSON.parse(txt); } catch { j = txt.slice(0, 500); }
      return J({ status: r.status, ms: Date.now() - t, body: j });
    }
    return J({ error: "not found" }, 404);
  },
};
