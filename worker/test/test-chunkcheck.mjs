// The weekly chunk check and the second copy (src/chunkcheck.js), against a local `wrangler dev` whose config has
// the CHUNKS_COPY bucket, CHUNK_CHECK_SAMPLE and ALERT_EMAIL set and EMAIL_MODE "log". It reads R2 and D1 through
// wrangler's Local Explorer API and the alert from the log.
// Usage: BASE=http://localhost:8787 TEST_KEY=... WRANGLER_LOG=<file wrangler dev writes to> node worker/test/test-chunkcheck.mjs
import { readFileSync } from "node:fs";
import { randomBytes } from "node:crypto";

const { BASE, TEST_KEY, WRANGLER_LOG } = process.env;
let fails = 0;
const ok = (c, m, extra) => { console.log(`${c ? "ok  " : "FAIL"} ${m}${extra !== undefined && !c ? "  " + JSON.stringify(extra) : ""}`); if (!c) fails++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const EX = BASE + "/cdn-cgi/local/explorer/api";
const json = async (method, url, init = {}) => { const r = await fetch(url, { method, ...init, headers: { "content-type": "application/json", ...init.headers } }); return { status: r.status, j: await r.json().catch(() => null) }; };
const list = async (bucket, prefix) => ((await json("GET", `${EX}/r2/buckets/${bucket}/objects?prefix=${prefix}`)).j.result || []).map((o) => o.key);
const cron = () => fetch(BASE + "/cdn-cgi/local/scheduled", { method: "POST" });
const logText = () => readFileSync(WRANGLER_LOG, "utf8");

const email = `cc-${Date.now().toString(36)}@example.com`;
const link = (await json("POST", BASE + "/api/auth/request", { body: JSON.stringify({ email }), headers: { "x-test-key": TEST_KEY } })).j.testLink;
const S = (await json("POST", BASE + "/api/auth/verify", { body: JSON.stringify({ token: new URL(link).searchParams.get("token") }) })).j.session;
const drive = S.split("_")[1];
const w = await fetch(BASE + "/d/-/write?path=/f.bin", { method: "POST", headers: { authorization: "Bearer " + S }, body: randomBytes(150_000) });
ok(w.status === 200, "wrote a 150 KB file (stored as R2 chunks)");

// The copy runs for drives with activity once their usage reaches D1 (a few seconds), so run the cron until it shows.
let copied = [];
for (let i = 0; i < 30 && !copied.length; i++) { await cron(); copied = await list("remotessd-test-copy", drive); if (!copied.length) await sleep(3000); }
const primary = await list("remotessd-test-chunks", drive);
ok(primary.length >= 1 && copied.length === primary.length && primary.every((k) => copied.includes(k)), "every chunk of the drive is copied to the second bucket", { primary, copied });
ok(!/chunks_missing/.test(logText().split("\n").filter((l) => l.includes(drive)).join("\n")), "the weekly check finds nothing missing while R2 has every object");

// Remove one object from R2 and run the check again (its weekly marker is cleared in D1).
const gone = primary[0];
await json("DELETE", `${EX}/r2/buckets/remotessd-test-chunks/objects/${encodeURIComponent(gone)}`);
await json("POST", `${EX}/d1/database/00000000-0000-0000-0000-000000000000/raw`, { body: JSON.stringify({ sql: "DELETE FROM ops_alerts WHERE name=?", params: ["_chunkcheck"] }) });
await cron();
let line = "";
for (let i = 0; i < 10 && !line; i++) { line = logText().split("\n").find((l) => l.includes('"chunks_missing"') && l.includes(gone)) || ""; if (!line) await sleep(500); }
ok(!!line, "a chunk row with no object in R2 is logged as chunks_missing");
ok(logText().split("\n").some((l) => l.includes('"email"') && l.includes("file contents missing from R2") && l.includes(gone)), "and emailed to ALERT_EMAIL");

// Deleting the account removes the copy too.
const del = await json("DELETE", BASE + "/api/account", { body: JSON.stringify({ confirm: email }), headers: { authorization: "Bearer " + S } });
ok(del.status === 202, "account deletion accepted", del);
let left = ["x"];
for (let i = 0; i < 20 && left.length; i++) { await sleep(1000); left = [...await list("remotessd-test-copy", drive), ...await list("remotessd-test-chunks", drive)]; }
ok(!left.length, "erasing the account also erases its objects in the second bucket", left);
console.log(fails ? `${fails} FAILED` : "all passed");
process.exit(fails ? 1 : 0);
