// Live check of the CLI on an end-to-end encrypted drive, against a test deployment (TEST_KEY):
//   E2EE_TEST_URL=... E2EE_TEST_KEY=... node cli/test/e2ee-live.mjs
// Three "devices" are three config folders. A turns encryption on and writes, B links and is approved by A,
// C recovers with the recovery kit, and a plain request shows the drive holds only ciphertext. Finally the
// Go mount code reads what the CLI wrote (mount/e2ee_live_test.go, TestE2EECrossClient).
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";

const base = process.env.E2EE_TEST_URL, tk = process.env.E2EE_TEST_KEY;
if (!base || !tk) { console.log("SKIP: E2EE_TEST_URL and E2EE_TEST_KEY not set"); process.exit(0); }
const here = dirname(fileURLToPath(import.meta.url)), cli = join(here, "..", "remotessd.mjs");
let fails = 0;
const ok = (c, m) => { console.log(`${c ? "PASS" : "FAIL"} ${m}`); if (!c) fails++; };
const j = async (method, path, auth, body, extra = {}) => {
  const r = await fetch(base + path, { method, headers: { "content-type": "application/json", ...(auth ? { authorization: `Bearer ${auth}` } : {}), ...extra }, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, ...(await r.json().catch(() => ({}))) };
};
const r1 = await j("POST", "/api/auth/request", null, { email: `e2ee-cli-${randomBytes(4).toString("hex")}@example.com` }, { "x-test-key": tk });
const token = new URL(r1.testLink).searchParams.get("token");
const v = await j("POST", "/api/auth/verify", null, { token }, { "x-test-key": tk });
const key = (await j("POST", "/api/keys", v.session, { name: "Desktop: cli e2ee" })).key;
const drive = v.drive;

const dev = (name) => ({ dir: mkdtempSync(join(tmpdir(), `rssd-${name}-`)) });
const run = (d, args, input) => {
  const r = spawnSync(process.execPath, [cli, ...args], { input, env: { ...process.env, REMOTESSD_URL: base, REMOTESSD_KEY: key, REMOTESSD_CONFIG_DIR: d.dir, REMOTESSD_E2EE_KEY_FILE: "" }, maxBuffer: 1 << 28 });
  return { code: r.status, out: r.stdout, err: r.stderr.toString() };
};
const A = dev("a"), B = dev("b"), C = dev("c");

let r = run(A, ["e2ee", "init", "--label", "laptop A"]);
const kit = (/\n {4}([A-Z2-7-]{60,})\n/.exec(r.out.toString()) || [])[1];
ok(r.code === 0 && kit, "e2ee init turns encryption on and prints a recovery kit");
const small = Buffer.from("tax return 2026: refund 4,212.55\n");
const big = Buffer.concat([randomBytes(3 << 20), Buffer.alloc(3 << 20, "BIG-PLAINTEXT-MARKER ")]);
const bigFile = join(A.dir, "big.bin"); writeFileSync(bigFile, big);
ok(run(A, ["mkdir", "/Taxes"]).code === 0, "mkdir");
ok(run(A, ["put", "/Taxes/return.txt", "-"], small).code === 0, "put a small file");
r = run(A, ["cp", bigFile, ":/Taxes/scan.bin"]);
ok(r.code === 0, "cp a 6 MB file up (chunked) " + r.err.trim());
r = run(A, ["ls", "-l", "/Taxes"]);
ok(r.code === 0 && /return\.txt/.test(r.out) && new RegExp(`\\b${big.length}\\b`).test(r.out) && new RegExp(`\\b${small.length}\\b`).test(r.out), "ls shows plaintext names and sizes");
ok(run(A, ["cat", "/Taxes/return.txt"]).out.equals(small), "cat the small file");
r = run(A, ["cat", "/Taxes/scan.bin"]);
ok(r.out.equals(big), "cat the big file");
ok(run(A, ["cat", "--range", "10-19", "/Taxes/return.txt"]).out.equals(small.subarray(10, 20)), "cat --range");
ok(run(A, ["mv", "/Taxes/return.txt", "/Taxes/2026 return.txt"]).code === 0, "mv");
r = run(A, ["e2ee", "status", "--json"]);
ok(JSON.parse(r.out).recipients.length === 2, "status lists this device and the recovery kit");

// The server's view: names, contents and hashes are ciphertext.
const raw = await j("GET", `/d/-/list?path=/&data=1`, key);
ok(raw.entries.length === 1 && !/Taxes/.test(raw.entries[0].path), "the drive stores the folder name encrypted");
const rawIn = await j("GET", `/d/-/list?path=${encodeURIComponent(raw.entries[0].path)}&data=1`, key);
ok(rawIn.entries.every((e) => !/return|scan/.test(e.path) && !Buffer.from(e.data || "", "base64").includes("refund")), "names and inline bytes in the drive are encrypted");
const scan = rawIn.entries.find((e) => e.chunks && e.chunks.length);
let leaked = false;
for (const [k] of scan.chunks) { const b = Buffer.from(await (await fetch(`${base}/d/-/chunk?k=${encodeURIComponent(k)}`, { headers: { authorization: `Bearer ${key}` } })).arrayBuffer()); if (b.includes("BIG-PLAINTEXT-MARKER")) leaked = true; }
ok(!leaked && scan.chunks.length >= 2, "stored chunks hold no plaintext");
const plainHash = createHash("sha256").update(big.subarray(0, 100)).digest("hex");
ok(!JSON.stringify(rawIn).includes(plainHash), "no plaintext hash on the drive");
ok((await j("POST", `/d/-/mkdir?path=/x`, key)).status >= 400, "a write without encryption is refused");

// B links; A approves by the code; B reads.
r = run(B, ["cat", "/Taxes/2026 return.txt"]);
ok(r.code !== 0 && /e2ee link/.test(r.err), "a device without a key is told to link");
r = run(B, ["e2ee", "link", "--label", "laptop B"]);
const code = (/approve ([0-9A-F-]{24})/.exec(r.out) || [])[1];
ok(r.code === 0 && code, "e2ee link prints a code");
ok(run(B, ["cat", "/Taxes/2026 return.txt"]).code !== 0, "B can't read before approval");
ok(run(A, ["e2ee", "approve", "0000-0000-0000-0000-0000"]).code !== 0, "a wrong code approves nothing");
r = run(A, ["e2ee", "approve", code]);
ok(r.code === 0, "A approves B " + r.err.trim());
ok(run(B, ["cat", "/Taxes/2026 return.txt"]).out.equals(small), "B reads after approval");
ok(run(B, ["put", "/Taxes/from-b.txt", "-"], Buffer.from("written by B")).code === 0 && run(A, ["cat", "/Taxes/from-b.txt"]).out.toString() === "written by B", "B writes, A reads");

// C recovers with the kit.
r = run(C, ["e2ee", "recover"], Buffer.from(kit.toLowerCase() + "\n"));
ok(r.code === 0, "e2ee recover with the kit " + r.err.trim());
ok(run(C, ["cat", "/Taxes/scan.bin"]).out.equals(big), "the recovered device reads the big file");

// Hand off to the Go mount code.
writeFileSync("/workspace/tmp-shots/rssd-e2ee/cross.json", JSON.stringify({ url: base, key, keyFile: join(A.dir, `e2ee-${drive}.json`), path: "/Taxes/scan.bin", sha: createHash("sha256").update(big).digest("hex"), size: big.length }));
console.log(fails ? `${fails} failed` : "all passed");
process.exit(fails ? 1 : 0);
