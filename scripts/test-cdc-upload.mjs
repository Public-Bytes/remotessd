#!/usr/bin/env node
// Uploads a 50 MB file with the CLI, the Python SDK and the web app, and counts the chunk PUT requests
// each one sends. The first client sends every chunk, the others find the same chunks already stored and send
// none, and an edit in the middle of the file sends only the chunks around the edit.
//   BASE=http://localhost:8787 TEST_KEY=... [CHROME=/path/to/chrome] node scripts/test-cdc-upload.mjs   (Playwright from web/ for the web part)
import { createServer, request } from "node:http";
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const BASE = process.env.BASE, TEST_KEY = process.env.TEST_KEY;
if (!BASE || !TEST_KEY) { console.error("set BASE and TEST_KEY"); process.exit(2); }
const tmp = mkdtempSync(join(tmpdir(), "cdcup-"));
let fails = 0;
const ok = (name, cond) => { console.log(`${cond ? "PASS" : "FAIL"} ${name}`); if (!cond) fails++; };

// A proxy in front of the Worker that counts chunk uploads.
let puts = 0, putBytes = 0;
const proxy = createServer((req, res) => {
  const u = new URL(BASE);
  const up = request({ host: u.hostname, port: u.port, path: req.url, method: req.method, headers: req.headers }, (r) => { res.writeHead(r.statusCode, r.headers); r.pipe(res); });
  if (req.method === "PUT" && req.url.startsWith("/d/") && req.url.includes("/chunk")) { puts++; req.on("data", (d) => { putBytes += d.length; }); }
  req.pipe(up);
});
await new Promise((r) => proxy.listen(0, r));
const URL_ = `http://localhost:${proxy.address().port}`;

const signup = async () => {
  const email = `cdc${Date.now()}@example.com`;
  const post = async (p, b, h = {}) => (await fetch(BASE + p, { method: "POST", headers: { "content-type": "application/json", ...h }, body: JSON.stringify(b) })).json();
  const t = (await post("/api/auth/request", { email }, { "x-test-key": TEST_KEY })).testLink;
  return post("/api/auth/verify", { token: new URL(t).searchParams.get("token") });
};
const { session: KEY } = await signup();

function random(n, seed) {
  const b = Buffer.alloc(n);
  let x = seed;
  for (let i = 0; i < n; i++) { x ^= x << 13; x >>>= 0; x ^= x >>> 17; x ^= x << 5; x >>>= 0; b[i] = x >>> 8; }
  return b;
}
const big = random(50 << 20, 99);
const mid = big.length / 2;
const edited = Buffer.concat([big.subarray(0, mid), Buffer.from("an edit in the middle, 40 bytes"), big.subarray(mid + 100)]);
const third = Math.floor(big.length / 3);
const edited2 = Buffer.concat([big.subarray(0, third), Buffer.from("another edit, a third of the way in"), big.subarray(third + 7)]);
const sha = (b) => createHash("sha256").update(b).digest("hex");
const A = join(tmp, "a.bin"), E = join(tmp, "e.bin"), E2 = join(tmp, "e2.bin");
writeFileSync(A, big); writeFileSync(E, edited); writeFileSync(E2, edited2);
const env = { ...process.env, REMOTESSD_URL: URL_, REMOTESSD_KEY: KEY, REMOTESSD_CONFIG_DIR: join(tmp, "cfg") };
const download = async (path) => sha(Buffer.from(await (await fetch(`${BASE}/d/-/read?path=${encodeURIComponent(path)}`, { headers: { authorization: `Bearer ${KEY}` } })).arrayBuffer()));
const run = promisify(execFile); // async, because the proxy runs in this process
const cli = (src, dst) => run("node", [join(root, "cli/remotessd.mjs"), "cp", src, ":" + dst], { env });
const py = (src, dst) => run("python3", ["-I", "-c", "import sys; sys.path.insert(0, sys.argv[1]); from remotessd import Drive; Drive().upload(sys.argv[2], sys.argv[3])", join(root, "python"), src, dst], { env });

const step = async (name, f, path, file, want) => {
  puts = 0; putBytes = 0;
  await f();
  ok(`${name}: ${puts} chunk uploads, ${(putBytes / 1e6).toFixed(1)} MB sent; stored file matches`, want(puts) && (await download(path)) === sha(readFileSync(file)));
};
await step("CLI, new 50 MB file", () => cli(A, "/cli.bin"), "/cli.bin", A, (n) => n > 40);
await step("Python, same file", () => py(A, "/py.bin"), "/py.bin", A, (n) => n === 0);
await step("Python, edited in the middle", () => py(E, "/py2.bin"), "/py2.bin", E, (n) => n >= 1 && n <= 3);
await step("CLI, edited in the middle", () => cli(E, "/cli2.bin"), "/cli2.bin", E, (n) => n === 0);

try {
  const { chromium } = await import(pathToFileURL(join(root, "web/node_modules/playwright/index.mjs")));
  const browser = await chromium.launch({ executablePath: process.env.CHROME, args: ["--no-sandbox"] });
  const page = await browser.newPage();
  await page.goto(URL_ + "/");
  await page.evaluate((k) => localStorage.setItem("remotessd_session", k), KEY);
  await page.goto(URL_ + "/");
  const send = async (name, file, remote, want) => {
    puts = 0; putBytes = 0;
    const named = join(tmp, remote); // the drive file takes the local file's name
    writeFileSync(named, readFileSync(file));
    await page.getByTestId("file-input").setInputFiles(named);
    await page.getByText(remote).first().waitFor({ timeout: 120000 });
    await new Promise((r) => setTimeout(r, 2000));
    ok(`${name}: ${puts} chunk uploads, ${(putBytes / 1e6).toFixed(1)} MB sent; stored file matches`, want(puts) && (await download("/" + remote)) === sha(readFileSync(file)));
  };
  await send("web, edited a third of the way in", E2, "web-edit.bin", (n) => n >= 1 && n <= 3);
  await send("web, original file", A, "web.bin", (n) => n === 0);
  await browser.close();
} catch (e) { ok("web part ran: " + String(e).slice(0, 200), false); }
proxy.close(); rmSync(tmp, { recursive: true, force: true });
process.exit(fails ? 1 : 0);
