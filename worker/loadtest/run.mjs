// Drives the load generator (gen.js) from a terminal. Only control calls leave this machine.
//   GEN_URL=https://<load generator> LOAD_KEY=... node run.mjs <command> [options as JSON]
// Commands:
//   signup  {"n":200,"seed":"a"}           -> state file: accounts with their session keys
//   seed    {"files":20}                    small files in every account's drive
//   accounts {"rate":1500,"secs":300,"clients":40,"sockets":3}   many-accounts run
//   hot     {"agents":300,"steps":[[400,30],[800,30]],"clients":30,"sockets":20}  one-drive run
//   results {"clients":40}                  merged results of the last run
//   call    {"path":"/d/<drive>/cleanup","dev":true}
// State (accounts, keys) is kept in $STATE (default ./loadtest-state.json); keep it out of the repository.
import fs from "node:fs";

const GEN = process.env.GEN_URL, KEY = process.env.LOAD_KEY, STATE = process.env.STATE || "loadtest-state.json";
if (!GEN || !KEY) { console.error("set GEN_URL and LOAD_KEY"); process.exit(2); }
const [cmd, arg] = process.argv.slice(2);
const o = arg ? JSON.parse(arg) : {};
const st = fs.existsSync(STATE) ? JSON.parse(fs.readFileSync(STATE, "utf8")) : {};
const save = () => fs.writeFileSync(STATE, JSON.stringify(st, null, 1), { mode: 0o600 });
const call = async (path, body, method = "POST") => {
  const r = await fetch(GEN + path, { method, headers: { "x-load-key": KEY, "content-type": "application/json" }, body: method === "POST" ? JSON.stringify(body || {}) : undefined });
  const t = await r.text();
  try { return JSON.parse(t); } catch { throw new Error(`${r.status} ${t.slice(0, 300)}`); }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function wait(clients, secs) {
  await sleep(secs * 1000);
  for (let i = 0; i < 120; i++) {
    const r = await call(`/results?clients=${clients}`, null, "GET");
    if (!r.pending) return r;
    await sleep(5000);
  }
  return call(`/results?clients=${clients}&partial=1`, null, "GET");
}

if (cmd === "signup") {
  st.accounts = st.accounts || [];
  const from = st.accounts.length;
  for (let i = 0; i < o.n; i += 50) {
    const r = await call("/signup", { from: from + i, n: Math.min(50, o.n - i), seed: o.seed || "x" });
    st.accounts.push(...r.accounts);
    if (r.nErr) console.error("signup errors", r.nErr, JSON.stringify(r.errs));
    save();
  }
  console.log("accounts", st.accounts.length);
} else if (cmd === "seed") {
  const list = o.only != null ? [st.accounts[o.only]] : st.accounts;
  let ok = 0, err = 0;
  for (let i = 0; i < list.length; i += 20) {
    const rs = await Promise.all(list.slice(i, i + 20).map((a) => call("/seed", { key: a.key, files: o.files || 20, folders: o.folders || 4, size: o.size || 1024, overwrite: o.overwrite, root: o.root || "/w", per: o.per })));
    for (const r of rs) { ok += r.ok; err += r.err; }
  }
  console.log(JSON.stringify({ ok, err }));
} else if (cmd === "accounts") {
  const n = o.accounts || st.accounts.length;
  const accts = st.accounts.slice(0, n);
  // Two agents per drive (a person and an agent sharing the session key), each starting with the seeded files.
  const agents = accts.flatMap((a) => [0, 1].map((j) => ({ key: a.key, drive: a.drive, home: `/w/d${j}`,
    files: Array.from({ length: 20 }, (_, i) => `/w/d${i % 4}/s${i}.txt`).filter((p) => p.startsWith(`/w/d${j}/`) || p.startsWith(`/w/d${j + 2}/`)) })));
  const sockets = accts.flatMap((a) => Array.from({ length: o.sockets ?? 3 }, () => ({ key: a.key, drive: a.drive })));
  const r = await call("/start", { run: Date.now(), clients: o.clients || 40, agents, sockets, mix: "accounts", steps: [{ rate: o.rate || 1500, secs: o.secs || 300 }], maxInflight: o.maxInflight || 400, perAgentInflight: o.perAgent || 4 });
  console.log(JSON.stringify(r));
  const res = await wait(o.clients || 40, o.secs || 300);
  fs.writeFileSync(o.out || "accounts-result.json", JSON.stringify(res, null, 1));
  const { timeline, drives, ...rest } = res;
  console.log(JSON.stringify(rest));
} else if (cmd === "hot") {
  const h = st.hot;
  const agents = h.keys.slice(0, o.agents || 300).map((key, i) => ({ key, drive: h.drive, home: `/agents/a${i}`, files: [] }));
  const sockets = h.keys.slice(0, o.sockets ?? 20).map((key) => ({ key, drive: h.drive }));
  const shared = Array.from({ length: 200 }, (_, i) => `/w/d${i % 20}/s${i}.txt`);
  const steps = (o.steps || [[400, 30]]).map(([rate, secs]) => ({ rate, secs }));
  const secs = steps.reduce((t, s) => t + s.secs, 0);
  const r = await call("/start", { run: Date.now(), clients: o.clients || 30, agents, sockets, mix: o.mix || "hot", batchFeed: o.batchFeed, steps, shared, sharedShare: o.sharedShare ?? 0.3, maxInflight: o.maxInflight || 300, perAgentInflight: o.perAgent || 2 });
  console.log(JSON.stringify(r));
  const res = await wait(o.clients || 30, secs);
  fs.writeFileSync(o.out || "hot-result.json", JSON.stringify(res, null, 1));
  const { timeline, drives, ...rest } = res;
  console.log(JSON.stringify(rest));
} else if (cmd === "hotsetup") {
  // One account on a team plan, agent keys, and a seeded tree with history.
  const a = st.accounts[o.account ?? st.accounts.length - 1];
  console.log(JSON.stringify(await call("/plan", { email: a.email, plan: "team", seats: o.seats || 3 })));
  const k = await call("/keys", { session: a.key, n: o.agents || 300, prefix: "agent" });
  st.hot = { drive: a.drive, email: a.email, session: a.key, keys: k.keys };
  save();
  console.log("keys", k.keys.length);
} else if (cmd === "results") {
  const r = await call(`/results?clients=${o.clients || 40}&partial=1`, null, "GET");
  const { timeline, ...rest } = r;
  console.log(JSON.stringify(o.timeline ? r : rest, null, 1));
} else if (cmd === "snap") { // per-drive meter (requests served, operations billed this month)
  const r = await call("/call", { path: "/__stats", admin: true });
  const d = Object.fromEntries(Object.entries(r.body.drives).map(([k, v]) => [k, [v.requests, v.monthOps]]));
  fs.writeFileSync(o.out, JSON.stringify({ at: Date.now(), drives: d }));
  console.log("snap", Object.keys(d).length, "drives", r.ms, "ms");
} else if (cmd === "call") {
  console.log(JSON.stringify(await call("/call", o), null, 1));
} else {
  console.error("unknown command"); process.exit(2);
}
