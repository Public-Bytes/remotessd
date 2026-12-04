// The real-path check (src/synthetic.js). Offline: each step's failure is named. With BASE, against a dev Worker:
//   BASE=... TEST_KEY=... MAKE_KEY=1 node worker/test/test-synthetic.mjs    prints the key of a new test account, to start the Worker with as SYNTH_KEY
//   BASE=... TEST_KEY=... SYNTH_KEY=<that key> node worker/test/test-synthetic.mjs    checks GET /__synthetic and the canary file it wrote
import { check } from "../src/synthetic.js";

const { BASE, TEST_KEY, SYNTH_KEY, MAKE_KEY } = process.env;
let fails = 0;
const ok = (c, m, extra) => { console.log(`${c ? "ok  " : "FAIL"} ${m}${extra !== undefined && !c ? "  " + JSON.stringify(extra) : ""}`); if (!c) fails++; };

// Offline: each step's failure is named. Response can't be built with status 101, so the feed answer is a plain object.
const ws = { status: 101, webSocket: { accept() {}, close() {} } };
const good = { stat: () => Response.json({ size: 100000, inline: false }), read: () => new Response(new Uint8Array(16), { status: 206 }), watch: () => ws };
const run = (steps, key = "k") => check({ SYNTH_KEY: key }, "https://x", async (req) => steps[new URL(req.url).pathname.split("/").pop()]());
ok((await check({}, "https://x", null)).failed === "SYNTH_KEY is not set", "no key: fails and says why");
ok((await run(good)).ok === true, "all three steps pass");
for (const [step, bad] of [["stat", { stat: () => Response.json({ errno: "EAUTH" }, { status: 401 }) }], ["stat", { stat: () => Response.json({ size: 5, inline: true }) }], ["read", { read: () => new Response("x", { status: 206 }) }], ["watch", { watch: () => new Response("no", { status: 200 }) }]]) {
  const r = await run({ ...good, ...bad });
  ok(r.ok === false && r.failed === step, `a bad ${step} answer fails the check`, r);
}

if (!BASE) { console.log(fails ? `${fails} FAILED` : "all passed (offline only; set BASE for the Worker tests)"); process.exit(fails ? 1 : 0); }

const http = async (path, init = {}) => { const x = await fetch(BASE + path, init); return { status: x.status, j: await x.json().catch(() => null) }; };
const jsonInit = (body, headers = {}) => ({ method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
if (MAKE_KEY) {
  const link = (await http("/api/auth/request", jsonInit({ email: `synth-${Date.now().toString(36)}@example.com` }, { "x-test-key": TEST_KEY }))).j.testLink;
  const S = (await http("/api/auth/verify", jsonInit({ token: new URL(link).searchParams.get("token") }))).j.session;
  console.log((await http("/api/keys", jsonInit({ name: "synthetic" }, { authorization: "Bearer " + S }))).j.key);
  process.exit(0);
}
const r = await http("/__synthetic");
ok(r.status === 200 && r.j.ok === true, "the Worker's check passes with the test drive's key (writes the canary, stats, reads from R2, opens the feed)", r);
const st = await http("/d/-/stat?path=/.synthetic/canary.bin", { headers: { authorization: "Bearer " + SYNTH_KEY } });
ok(st.j && st.j.size === 100000 && st.j.inline === false, "the canary is 100,000 bytes and stored in R2, not inline", st.j);
console.log(fails ? `${fails} FAILED` : "all passed");
process.exit(fails ? 1 : 0);
