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
// Cloudflare's documented Turnstile test token: it passes on a deployment whose Turnstile secret is a test secret.
const r1 = await j("POST", "/api/auth/request", null, { email: `e2ee-cli-${randomBytes(4).toString("hex")}@example.com`, captcha: "XXXX.DUMMY.TOKEN.XXXX" }, { "x-test-key": tk });
const token = new URL(r1.testLink).searchParams.get("token");
const v = await j("POST", "/api/auth/verify", null, { token }, { "x-test-key": tk });
const key = (await j("POST", "/api/keys", v.session, { name: "Desktop: cli e2ee" })).key;
const keyB = (await j("POST", "/api/keys", v.session, { name: "Desktop: laptop B" })).key;
const drive = v.drive;

const dev = (name) => ({ dir: mkdtempSync(join(tmpdir(), `rssd-${name}-`)) });
const run = (d, args, input) => {
  const r = spawnSync(process.execPath, [cli, ...args], { input, env: { ...process.env, REMOTESSD_URL: base, REMOTESSD_KEY: d.key || key, REMOTESSD_CONFIG_DIR: d.dir, REMOTESSD_E2EE_KEY_FILE: "" }, maxBuffer: 1 << 28 });
  return { code: r.status, out: r.stdout, err: r.stderr.toString() };
};
const A = dev("a"), B = { ...dev("b"), key: keyB }, C = dev("c");

let r = run(A, ["e2ee", "init", "--end-to-end", "--label", "laptop A"]); // end-to-end mode: remoteSSD keeps no copy
const kit = (/\n {4}([A-Z2-7-]{60,})\n/.exec(r.out.toString()) || [])[1];
ok(r.code === 0 && kit, "e2ee init turns encryption on and prints a recovery kit");
// The key number the drive is on now: a drive that started encrypted with remoteSSD's copy is re-keyed when
// end-to-end mode removes that copy, so its key number is one higher than a drive turned on here.
const K0 = JSON.parse(run(A, ["e2ee", "status", "--json"]).out).epoch;
const X1 = { "x-e2ee": String(K0) };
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
ok((await j("GET", `/d/-/list?path=/&data=1`, key)).errno === "EE2EE", "a read without the key number is refused");
const raw = await j("GET", `/d/-/list?path=/&data=1`, key, null, X1);
ok(raw.entries?.length === 1 && !/Taxes/.test(raw.entries[0].path), "the drive stores the folder name encrypted" + (raw.entries ? "" : " " + JSON.stringify(raw)));
const rawIn = await j("GET", `/d/-/list?path=${encodeURIComponent(raw.entries[0].path)}&data=1`, key, null, X1);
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

// Search and clone run on this device.
r = run(A, ["search", "refund"]);
ok(r.code === 0 && /2026 return\.txt:1:tax return/.test(r.out), "search finds text inside a file " + r.err.trim());
r = run(A, ["search", "--in", "name", "scan"]);
ok(r.code === 0 && /\/Taxes\/scan\.bin/.test(r.out), "search finds a file by name");
const repo = join(A.dir, "src-repo");
const sh = (cmd) => spawnSync("bash", ["-c", cmd], { cwd: A.dir, encoding: "utf8" });
sh(`git init -q ${repo} && cd ${repo} && printf 'echo hi\n' > run.sh && chmod +x run.sh && echo readme > README.md && ln -s README.md link && git add -A && git -c user.name=t -c user.email=t@example.com commit -qm one`);
r = run(A, ["clone", `file://${repo}`, "/code/demo"]);
ok(r.code === 0 && /uploaded \d+ files encrypted/.test(r.out), "clone into an encrypted drive runs git here and uploads encrypted " + r.err.trim());
ok(run(A, ["cat", "/code/demo/README.md"]).out.toString() === "readme\n", "the cloned file reads back");
r = run(A, ["stat", "--json", "/code/demo/run.sh"]);
ok(r.code === 0 && (JSON.parse(r.out).mode & 0o111) !== 0, "the executable bit is kept");
ok(/link/.test(run(A, ["ls", "-l", "/code/demo"]).out), "the link is cloned");

// A device without a key file gets a clear message, not ciphertext.
r = run(dev("d"), ["ls", "/"]);
ok(r.code === 5 && /e2ee link/.test(r.err), "a device without a key is told to link");

// Removing B turns off its access key and re-keys the drive; A and C keep working.
const names1 = raw.entries.map((e) => e.path).join();
r = run(A, ["e2ee", "status"]);
const bCode = (new RegExp("([0-9A-F-]{24})  laptop B").exec(r.out) || [])[1];
r = run(A, ["e2ee", "remove", bCode]);
ok(r.code === 0 && /turned off its access key/.test(r.out) && new RegExp(`Done: the drive uses key ${K0 + 1}`).test(r.out), "remove B re-keys the drive " + r.err.trim().split("\n").slice(-2).join(" | "));
r = run(B, ["cat", "/Taxes/2026 return.txt"]);
ok(r.code === 5, "B is locked out after removal");
ok(run(A, ["cat", "/Taxes/2026 return.txt"]).out.equals(small) && run(A, ["cat", "/Taxes/scan.bin"]).out.equals(big), "A reads every file after the re-key");
ok(run(C, ["cat", "/Taxes/from-b.txt"]).out.toString() === "written by B", "C (recovered) reads after the re-key");
ok(run(A, ["cat", "/code/demo/README.md"]).out.toString() === "readme\n" && (JSON.parse(run(A, ["stat", "--json", "/code/demo/run.sh"]).out).mode & 0o111) !== 0, "modes survive the re-key");
const raw2 = await j("GET", `/d/-/list?path=/&data=1`, key, null, { "x-e2ee": String(K0 + 1) });
ok(raw2.entries.length === 2 && !raw2.entries.some((e) => names1.includes(e.path)), "every name is encrypted with the new key");
ok((await j("GET", `/d/-/list?path=/`, key, null, X1)).errno === "EE2EEKEY", "the old key number is refused");
r = run(A, ["e2ee", "status", "--json"]);
ok(JSON.parse(r.out).recipients.length === 3, "A, C and the recovery kit hold the new key");
ok(run(A, ["put", "/after-rekey.txt", "-"], Buffer.from("new")).code === 0 && run(C, ["cat", "/after-rekey.txt"]).out.toString() === "new", "writes work after the re-key");

// Hand off to the Go mount code.
writeFileSync("/workspace/tmp-shots/rssd-e2ee/cross.json", JSON.stringify({ url: base, key, keyFile: join(A.dir, `e2ee-${drive}.json`), path: "/Taxes/scan.bin", sha: createHash("sha256").update(big).digest("hex"), size: big.length }));
console.log(fails ? `${fails} failed` : "all passed");
process.exit(fails ? 1 : 0);
