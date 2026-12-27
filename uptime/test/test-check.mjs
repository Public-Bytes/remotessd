// Offline tests of the uptime monitor's probe and state logic: node uptime/test/test-check.mjs
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { probe, step, message, parse } from "../src/check.js";

const fake = (status, body) => async () => new Response(body, { status });
const failing = async () => { throw Object.assign(new Error("x"), { name: "TimeoutError" }); };

// probe: status and body both have to match
assert.equal((await probe({ url: "https://a/" }, fake(200, '{"ok":true}'))).ok, true);
assert.equal((await probe({ url: "https://a/", body: '"ok":true' }, fake(200, '{"ok":false}'))).ok, false);
assert.equal((await probe({ url: "https://a/", status: 401, body: "missing_credentials" }, fake(401, '{"reason":"missing_credentials"}'))).ok, true);
assert.equal((await probe({ url: "https://a/" }, fake(503, "{}"))).ok, false);
const t = await probe({ url: "https://a/" }, failing);
assert.equal(t.ok, false); assert.equal(t.code, 0); assert.equal(t.error, "TimeoutError");

// step: down only after FAIL_RUNS failed runs in a row, reported once; up reported once
const ok = (name) => ({ name, ok: true, code: 200, ms: 1 });
const bad = (name) => ({ name, ok: false, code: 503, ms: 1 });
let s = {}, c;
({ next: s, changes: c } = step(s, [ok("A"), bad("B")], 2, 1000)); assert.equal(c.length, 0); assert.equal(s.B.fails, 1);
({ next: s, changes: c } = step(s, [ok("A"), bad("B")], 2, 2000)); assert.deepEqual(c.map((x) => x.change), ["down"]); assert.equal(s.B.since, 2000);
({ next: s, changes: c } = step(s, [ok("A"), bad("B")], 2, 3000)); assert.equal(c.length, 0);
({ next: s, changes: c } = step(s, [ok("A"), ok("B")], 2, 4000)); assert.deepEqual(c.map((x) => x.change), ["up"]); assert.equal(c[0].downSince, 2000);
assert.deepEqual(s.B, { fails: 0, down: false });
// a single failure between successes never reports
({ next: s, changes: c } = step(s, [bad("A"), ok("B")], 2, 5000));
({ next: s, changes: c } = step(s, [ok("A"), ok("B")], 2, 6000)); assert.equal(c.length, 0);

// message
const m = message([{ name: "B", change: "down" }], [{ ...ok("A"), url: "https://a" }, { ...bad("B"), url: "https://b" }], 0);
assert.equal(m.subject, "remoteSSD DOWN: B");
assert.match(m.text, /DOWN {2}B {2}https:\/\/b {2}HTTP 503/);

// the shipped TARGETS parse and each has a name and url
const cfg = readFileSync(new URL("../wrangler.jsonc", import.meta.url), "utf8");
const vars = JSON.parse(cfg.replace(/^\s*\/\/.*$/gm, "")).vars;
const targets = parse(vars.TARGETS, null);
assert.ok(Array.isArray(targets) && targets.length >= 4 && targets.every((x) => x.name && /^https:\/\//.test(x.url)));
assert.ok(!targets.some((x) => x.url.endsWith("/__synthetic")), "/__synthetic is not a target: it needs SYNTH_KEY, which production doesn't have");

console.log("PASS uptime check logic");
