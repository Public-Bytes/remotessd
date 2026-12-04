// The real-path check (src/synthetic.js) against a local dev Worker that reads its secrets from a .dev.vars file.
// Usage: BASE=http://localhost:8787 TEST_KEY=... DEV_VARS=worker/.dev.vars node worker/test/test-synthetic.mjs
// Wrangler restarts the Worker when .dev.vars changes, so the test sets SYNTH_KEY there and polls for the answer.
import { readFileSync, writeFileSync } from "node:fs";
import { check } from "../src/synthetic.js";

const { BASE, TEST_KEY, DEV_VARS } = process.env;
let fails = 0;
const ok = (c, m, extra) => { console.log(`${c ? "ok  " : "FAIL"} ${m}${extra !== undefined && !c ? "  " + JSON.stringify(extra) : ""}`); if (!c) fails++; };

// Offline: each step's failure is named. Response can't be built with status 101, so the feed answer is a plain object.
const ws = { status: 101, webSocket: { accept() {}, close() {} } };
const good = { stat: () => Response.json({ size: 100000, inline: false }), read: () => new Response(new Uint8Array(16), { status: 206 }), watch: () => ws };
const run = (steps, key = "k") => check({ SYNTH_KEY: key }, "https://x", async (req) => steps[new URL(req.url).pathname.split("/").pop()]());
ok((await check({}, "https://x", null)).failed === "SYNTH_KEY is not set", "no key: fails and says why");
ok((await run(good)).ok === true, "all three steps pass");
for (const [step, bad] of [["stat", { stat: () => Response.json({ size: 5, inline: true }) }], ["read", { read: () => new Response("x", { status: 206 }) }], ["watch", { watch: () => new Response("no", { status: 200 }) }]]) {
  const r = await run({ ...good, ...bad });
  ok(r.ok === false && r.failed === step, `a bad ${step} answer fails the check`, r);
}

if (!BASE) { console.log(fails ? `${fails} FAILED` : "all passed (offline only; set BASE and DEV_VARS for the Worker tests)"); process.exit(fails ? 1 : 0); }

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const get = async () => { const x = await fetch(BASE + "/__synthetic"); return { status: x.status, ...(await x.json().catch(() => ({}))) }; };
async function until(f, what, ms = 90000) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(1000)) { const v = await get().catch(() => null); if (v && f(v)) return v; }
  return get().catch((e) => String(e));
}
const setKey = (k) => writeFileSync(DEV_VARS, readFileSync(DEV_VARS, "utf8").replace(/^SYNTH_KEY=.*\n?/m, "") + `SYNTH_KEY=${k}\n`);
const http = async (path, init = {}) => { const x = await fetch(BASE + path, init); return { status: x.status, j: await x.json().catch(() => null) }; };

const link = (await http("/api/auth/request", { method: "POST", headers: { "content-type": "application/json", "x-test-key": TEST_KEY }, body: JSON.stringify({ email: `synth-${Date.now().toString(36)}@example.com` }) })).j.testLink;
const S = (await http("/api/auth/verify", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ token: new URL(link).searchParams.get("token") }) })).j.session;
const key = (await http("/api/keys", { method: "POST", headers: { authorization: "Bearer " + S, "content-type": "application/json" }, body: JSON.stringify({ name: "synthetic" }) })).j.key;

ok((await get()).status === 503, "no SYNTH_KEY: the Worker answers 503");
setKey(key.replace(/.$/, key.endsWith("a") ? "b" : "a"));
let r = await until((v) => v.failed === "stat", "wrong key");
ok(r.status === 503 && r.failed === "stat", "a wrong key fails at stat", r);
setKey(key);
r = await until((v) => v.ok, "good key");
ok(r.status === 200 && r.ok === true, "the right key passes (writes the canary, stats, reads from R2, opens the feed)", r);
const st = await http("/d/-/stat?path=/.synthetic/canary.bin", { headers: { authorization: "Bearer " + key } });
ok(st.j && st.j.size === 100000 && st.j.inline === false, "the canary is 100,000 bytes and stored in R2, not inline", st.j);
console.log(fails ? `${fails} FAILED` : "all passed");
process.exit(fails ? 1 : 0);
