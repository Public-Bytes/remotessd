// A file over 200 MB stored as 1 MB chunks (the size the clients' chunker makes) downloads with the CLI.
// The drive once listed every chunk in the x-meta answer header, which passed the header size limit at about 190 MB.
// Needs REMOTESSD_URL and REMOTESSD_KEY. Usage: node cli/test/big-download.mjs
import { createHash, randomBytes } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const URL_ = process.env.REMOTESSD_URL, KEY = process.env.REMOTESSD_KEY;
const cli = join(dirname(fileURLToPath(import.meta.url)), "..", "remotessd.mjs");
const path = `/bigdl-${Date.now()}.bin`, N = 210, MB = 1024 * 1024;
const call = (op, q, init = {}) => fetch(`${URL_}/d/-/${op}?` + new URLSearchParams(q), { ...init, headers: { authorization: `Bearer ${KEY}`, ...init.headers } });
const all = createHash("sha256"), list = [];
for (let i = 0; i < N; i++) {
  const part = randomBytes(MB); all.update(part);
  const r = await (await call("chunk", { path }, { method: "PUT", body: part })).json();
  list.push([r.key, MB]);
}
const c = await call("commit", { path }, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ size: N * MB, chunks: list }) });
if (!c.ok) { console.log("FAIL commit", c.status, await c.text()); process.exit(1); }
const dir = mkdtempSync(join(tmpdir(), "bigdl-"));
let ok = false;
try {
  execFileSync("node", [cli, "cp", `:${path}`, join(dir, "out.bin")], { stdio: ["ignore", "inherit", "inherit"], env: { ...process.env, REMOTESSD_CONFIG_DIR: dir } });
  ok = createHash("sha256").update(readFileSync(join(dir, "out.bin"))).digest("hex") === all.digest("hex");
} catch (e) { console.log(String(e.message).slice(0, 300)); }
await call("rm", { path }, { method: "POST" });
rmSync(dir, { recursive: true, force: true });
console.log(ok ? `PASS a ${N} MB file in ${N} chunks downloads with the CLI` : "FAIL the download failed or differs");
process.exit(ok ? 0 : 1);
