// Live check of an encrypted drive whose key the server holds (docs/e2ee.md), against a test deployment:
//   E2EE_TEST_URL=... E2EE_TEST_KEY=... node cli/test/e2ee-server-live.mjs
// The CLI turns encryption on (the server gets a copy of the key by default). Then plain requests, as the
// remote MCP server, the Python SDK and the web app send them, read and write the drive while it stores
// only ciphertext: small and big writes, ranged reads, chunk uploads with a commit, search, versions, a
// download link, the change feed, a folder-limited key and a server clone. Last, end-to-end mode removes
// the server's copy (plain requests are refused, the CLI still reads), and server-copy gives it back.
import { spawnSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";

const base = process.env.E2EE_TEST_URL, tk = process.env.E2EE_TEST_KEY;
if (!base || !tk) { console.log("SKIP: E2EE_TEST_URL and E2EE_TEST_KEY not set"); process.exit(0); }
const here = dirname(fileURLToPath(import.meta.url)), cli = join(here, "..", "remotessd.mjs");
let fails = 0;
const ok = (c, m) => { console.log(`${c ? "PASS" : "FAIL"} ${m}`); if (!c) fails++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const j = async (method, path, auth, body, extra = {}) => {
  const r = await fetch(base + path, { method, headers: { "content-type": "application/json", ...(auth ? { authorization: `Bearer ${auth}` } : {}), ...extra }, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, ...(await r.json().catch(() => ({}))) };
};
// A plain drive request (no x-e2ee), as an agent or SDK sends it.
const P = (op, q = {}, init = {}, k) => fetch(`${base}/d/-/${op}?${new URLSearchParams(q)}`, { ...init, headers: { authorization: `Bearer ${k || agent}`, ...(init.headers || {}) } });
const PJ = async (op, q, init, k) => { const r = await P(op, q, init, k); return { status: r.status, ...(await r.json().catch(() => ({}))) }; };
const PB = async (op, q, init, k) => { const r = await P(op, q, init, k); return { status: r.status, body: Buffer.from(await r.arrayBuffer()), headers: r.headers }; };
// Cloudflare's documented Turnstile test token: it passes on a deployment whose Turnstile secret is a test secret.
const TURNSTILE_TEST_TOKEN = "XXXX.DUMMY.TOKEN.XXXX";
const sha = (b) => createHash("sha256").update(b).digest("hex");

const r1 = await j("POST", "/api/auth/request", null, { email: `e2ee-srv-${randomBytes(4).toString("hex")}@example.com`, captcha: TURNSTILE_TEST_TOKEN }, { "x-test-key": tk });
const v = await j("POST", "/api/auth/verify", null, { token: new URL(r1.testLink).searchParams.get("token") }, { "x-test-key": tk });
const key = (await j("POST", "/api/keys", v.session, { name: "Desktop: cli" })).key;
const agent = (await j("POST", "/api/keys", v.session, { name: "agent" })).key;
const drive = v.drive;
const A = { dir: mkdtempSync(join(tmpdir(), "rssd-srv-")) };
const run = (args, input) => {
  const r = spawnSync(process.execPath, [cli, ...args], { input, env: { ...process.env, REMOTESSD_URL: base, REMOTESSD_KEY: key, REMOTESSD_CONFIG_DIR: A.dir, REMOTESSD_E2EE_KEY_FILE: "" }, maxBuffer: 1 << 28 });
  return { code: r.status, out: r.stdout, err: r.stderr.toString() };
};
const status = () => JSON.parse(run(["e2ee", "status", "--json"]).out);

let r = run(["e2ee", "init", "--label", "laptop"]);
ok(r.code === 0 && /holds a copy of the key/.test(r.out), "e2ee init turns encryption on, with the server's copy of the key " + r.err.trim());
let st = status();
ok(st.serverHoldsKey && !st.endToEnd && st.recipients.length === 3, "status: the server holds a copy (this device, the kit and remoteSSD)");

// Writes and reads without a key of their own.
const small = Buffer.from("meeting notes: the quick brown fox\n");
const big = Buffer.concat([randomBytes(2 << 20), Buffer.alloc(1 << 20, "PLAIN-MARKER ")]);
ok((await PJ("mkdir", { path: "/Notes" }, { method: "POST" })).status === 200, "plain mkdir");
let w = await PJ("write", { path: "/Notes/hello.txt" }, { method: "POST", body: small });
ok(w.status === 200, "plain write of a small file " + JSON.stringify(w).slice(0, 200));
w = await PJ("write", { path: "/Notes/big.bin" }, { method: "POST", body: big });
ok(w.status === 200, "plain write of a 3 MB file (the Worker chunks and encrypts it) " + JSON.stringify(w).slice(0, 200));
const ls = await PJ("list", { path: "/Notes" });
const names = (ls.entries || []).map((e) => e.path).sort();
ok(names.join() === "/Notes/big.bin,/Notes/hello.txt", "plain list shows plaintext names " + names.join());
ok((ls.entries || []).find((e) => e.path === "/Notes/big.bin")?.size === big.length, "plain list shows the plaintext size");
ok((await PB("read", { path: "/Notes/hello.txt" })).body.equals(small), "plain read of the small file");
ok((await PB("read", { path: "/Notes/big.bin" })).body.equals(big), "plain read of the big file");
let rg = await PB("read", { path: "/Notes/big.bin" }, { headers: { range: "bytes=2097000-2098999" } });
ok(rg.status === 206 && rg.body.equals(big.subarray(2097000, 2099000)) && rg.headers.get("content-range") === `bytes 2097000-2098999/${big.length}`, "plain ranged read across a chunk boundary (206)");
const stt = await PJ("stat", { path: "/Notes/hello.txt" });
ok(stt.size === small.length && stt.hash === sha(small), "plain stat shows the plaintext size and hash");

// What the drive stores.
const raw = await j("GET", "/d/-/list?path=/&data=1", key, null, { "x-e2ee": "1" });
ok(raw.entries?.length === 1 && !JSON.stringify(raw).includes("Notes"), "the drive stores the names encrypted");
const rawRead = await fetch(`${base}/d/-/read?path=${encodeURIComponent(raw.entries[0].path)}`, { headers: { authorization: `Bearer ${key}`, "x-e2ee": "1" } });
ok(rawRead.status === 400 || rawRead.status === 200, "raw read of the encrypted folder answers");

// The CLI (with its own key) and plain clients read each other's files.
ok(run(["cat", "/Notes/big.bin"]).out.equals(big), "the CLI reads the file a plain client wrote");
ok(run(["put", "/Notes/from-cli.txt", "-"], Buffer.from("from the CLI\n")).code === 0, "the CLI writes");
ok((await PB("read", { path: "/Notes/from-cli.txt" })).body.toString() === "from the CLI\n", "a plain client reads the CLI's file");

// Python SDK style: chunk uploads with plaintext keys, then a commit.
const p1 = randomBytes(700 * 1024), p2 = randomBytes(500 * 1024);
const k1 = `${drive}/c/${sha(p1)}`, k2 = `${drive}/c/${sha(p2)}`;
let c1 = await PJ("chunk", { k: k1 }, { method: "PUT", body: p1 });
ok(c1.status === 200 && c1.key === k1 && c1.size === p1.length, "plain chunk PUT answers with the plaintext key and size");
await PJ("chunk", { k: k2 }, { method: "PUT", body: p2 });
const cm = await PJ("commit", { path: "/Notes/sdk.bin" }, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ size: p1.length + p2.length, chunks: [[k1, p1.length], [k2, p2.length]] }) });
ok(cm.status === 200, "plain commit of uploaded chunks " + JSON.stringify(cm).slice(0, 200));
ok((await PB("read", { path: "/Notes/sdk.bin" })).body.equals(Buffer.concat([p1, p2])), "plain read of the committed file");
ok((await PB("chunk", { k: k1 })).body.equals(p1), "plain chunk GET returns the plaintext chunk");

// Search, versions, rename, delete.
const s = await PJ("search", { q: "quick brown", path: "/" });
ok((s.results || s.hits || s.matches || []).some((h) => h.path === "/Notes/hello.txt"), "plain search finds text inside an encrypted file " + JSON.stringify(s).slice(0, 200));
await PJ("write", { path: "/Notes/hello.txt" }, { method: "POST", body: Buffer.from("second version\n") });
const vs = await PJ("versions", { path: "/Notes/hello.txt" });
ok(vs.current?.size === 15 && (vs.versions || []).some((x) => x.size === small.length), "plain versions show plaintext sizes " + JSON.stringify(vs).slice(0, 200));
ok((await PB("read", { path: "/Notes/hello.txt", version: String((vs.versions || [])[0]?.version) })).body.equals(small), "plain read of an older version");
ok((await PJ("mv", { path: "/Notes/from-cli.txt", to: "/Notes/renamed.txt" }, { method: "POST" })).status === 200, "plain mv");
ok((await PJ("rm", { path: "/Notes/renamed.txt" }, { method: "POST" })).status === 200, "plain rm");

// A download link (no key in the URL) for one file.
const link = await j("POST", "/api/links", v.session, { path: "/Notes/big.bin" });
const dl = await fetch(link.url);
ok(dl.status === 200 && Buffer.from(await dl.arrayBuffer()).equals(big), "a download link streams the decrypted file");
const dlOther = await fetch(link.url.replace(encodeURIComponent("/Notes/big.bin"), encodeURIComponent("/Notes/sdk.bin")));
ok(dlOther.status === 403, "the link opens only its own file");

// The change feed for a client without a key.
{
  const t = await j("POST", "/api/watch-ticket", agent);
  const ws = new WebSocket(`${base.replace(/^http/, "ws")}/d/-/watch?ticket=${encodeURIComponent(t.ticket)}`);
  const got = [];
  ws.onmessage = (e) => got.push(String(e.data));
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  await sleep(500);
  await PJ("write", { path: "/Notes/feed.txt" }, { method: "POST", body: Buffer.from("feed") });
  ok(await (async () => { for (let i = 0; i < 40; i++) { if (got.some((m) => m.includes("/Notes/feed.txt"))) return true; await sleep(250); } return false; })(), "the change feed shows plaintext paths " + got.join(" ").slice(0, 200));
  ws.close();
}

// A key limited to one folder.
const fk = (await j("POST", "/api/keys", v.session, { name: "notes only", folder: "/Notes" })).key;
ok((await PB("read", { path: "/Notes/sdk.bin" }, {}, fk)).body.equals(Buffer.concat([p1, p2])), "a folder key reads inside its folder");
ok((await PJ("write", { path: "/Notes/by-folder-key.txt" }, { method: "POST", body: Buffer.from("x") }, fk)).status === 200, "a folder key writes inside its folder");
await PJ("write", { path: "/outside.txt" }, { method: "POST", body: Buffer.from("outside") });
const out = await PJ("read", { path: "/outside.txt" }, {}, fk);
ok(out.status === 403 || out.status === 404, "a folder key can't read outside its folder (" + out.status + ")");
const fl = await PJ("list", { path: "/Notes" }, {}, fk);
ok((fl.entries || []).length >= 3, "a folder key lists its folder");

// Server clone into the encrypted drive.
{
  const c = await PJ("clone", {}, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ path: "/repo", url: "https://github.com/octocat/Hello-World" }) });
  ok(c.status === 202 && c.job, "a server clone starts " + JSON.stringify(c).slice(0, 200));
  let js;
  for (let i = 0; i < 120 && c.job; i++) { js = await PJ("clone", { job: c.job }); if (js.state === "done" || js.state === "failed") break; await sleep(1000); }
  ok(js?.state === "done" && js.path === "/repo", "the clone finishes " + JSON.stringify(js).slice(0, 300));
  const readme = await PB("read", { path: "/repo/README" });
  ok(readme.status === 200 && /Hello World/i.test(readme.body.toString()), "a plain client reads the cloned file");
  ok(run(["cat", "/repo/README"]).out.equals(readme.body), "the CLI reads the cloned file with its own key");
  ok(run(["cat", "/repo/.git/HEAD"]).out.toString().startsWith("ref: refs/heads/"), "the clone's .git is there");
  const rawAll = await j("GET", "/d/-/tree?path=/", key, null, { "x-e2ee": "1" });
  ok(rawAll.entries?.length > 5 && !JSON.stringify(rawAll).includes("README") && !JSON.stringify(rawAll).includes(".git"), "the drive stores the cloned names encrypted");
}

// End-to-end mode: the server's copy is removed and the drive re-keyed.
r = run(["e2ee", "end-to-end"]);
ok(r.code === 0, "e2ee end-to-end " + r.err.trim().slice(-300));
st = status();
ok(st.endToEnd && !st.serverHoldsKey && st.recipients.length === 2, "status: end-to-end mode, two keys");
const refused = await PJ("read", { path: "/Notes/sdk.bin" });
ok(refused.status === 403 && refused.errno === "EE2EE", "a plain read is refused in end-to-end mode (" + refused.status + " " + refused.errno + ")");
ok(run(["cat", "/Notes/big.bin"]).out.equals(big), "the CLI still reads in end-to-end mode");
// Back to a server copy.
r = run(["e2ee", "server-copy"]);
ok(r.code === 0, "e2ee server-copy " + r.err.trim());
ok((await PB("read", { path: "/Notes/big.bin" })).body.equals(big), "plain reads work again with the server's copy of the new key");

console.log(fails ? `${fails} failed` : "all passed");
process.exit(fails ? 1 : 0);
