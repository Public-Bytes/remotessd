// withDbRetry (src/d1retry.js): D1 "overloaded" refusals are retried, other errors are not.
import assert from "node:assert/strict";
import { withDbRetry } from "../src/d1retry.js";
let calls = 0, fails = 2, msg = "D1_ERROR: D1 DB is overloaded. Too many resources consumed within a 10 second window.";
const stmt = { bind() { return stmt; }, async first() { calls++; if (fails-- > 0) throw new Error(msg); return { n: 1 }; }, async run() { return this.first(); } };
const env = { DB: { prepare: () => stmt, batch: async (l) => { calls++; if (fails-- > 0) throw new Error(msg); return l.map(() => ({ ok: 1 })); } }, OTHER: 7 };
const w = withDbRetry(env, [1, 1, 1]);
assert.deepEqual(await w.DB.prepare("x").bind(1).first(), { n: 1 }); assert.equal(calls, 3);
console.log("PASS an overloaded query is retried until it works");
fails = 5; calls = 0;
await assert.rejects(() => w.DB.prepare("x").first(), /overloaded/); assert.equal(calls, 4);
console.log("PASS after the last wait the overloaded error is thrown");
fails = 1; calls = 0; msg = "D1_ERROR: UNIQUE constraint failed";
await assert.rejects(() => w.DB.prepare("x").run(), /UNIQUE/); assert.equal(calls, 1);
console.log("PASS other errors are not retried");
fails = 1; calls = 0; msg = "D1 DB is overloaded";
assert.equal((await w.DB.batch([w.DB.prepare("a"), w.DB.prepare("b")])).length, 2); assert.equal(calls, 2);
assert.equal(w.OTHER, 7); assert.equal(withDbRetry(w), w); assert.equal(withDbRetry(env, [1]), w);
console.log("PASS batch is retried, other bindings pass through, and wrapping twice is a no-op");
