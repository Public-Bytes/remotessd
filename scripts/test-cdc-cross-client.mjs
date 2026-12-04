#!/usr/bin/env node
// Every client must cut a file into the same chunks. This cuts several files with the Go mount
// (go test), the CLI, the web app, the Python SDK and the Worker and compares the lists, then checks that
// an edit in the middle of a 50 MB file changes only the chunks around it.
//   node scripts/test-cdc-cross-client.mjs        (needs go, python3 and Node 22.18 or later)
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, writeFileSync, readFileSync, openSync, readSync, closeSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const { split: cliSplit } = await import(pathToFileURL(join(root, "cli/cdc.mjs")));
const { split: webSplit } = await import(pathToFileURL(join(root, "web/src/cdc.ts")));
const { chunks: workerChunks } = await import(pathToFileURL(join(root, "worker/src/cdc.js")));
const tmp = mkdtempSync(join(tmpdir(), "cdc-"));
let fails = 0;
const ok = (name, cond) => { console.log(`${cond ? "PASS" : "FAIL"} ${name}`); if (!cond) fails++; };

function random(n, seed) { // xorshift32 bytes
  const b = Buffer.alloc(n);
  let x = seed;
  for (let i = 0; i < n; i++) { x ^= x << 13; x >>>= 0; x ^= x >>> 17; x ^= x << 5; x >>>= 0; b[i] = x >>> 8; }
  return b;
}
const line = (off, len, hash) => `${off},${len},${hash}`;
const sha = (b) => createHash("sha256").update(b).digest("hex");

const big = random(50 << 20, 1234567);
const mid = big.length / 2;
const edited = Buffer.concat([big.subarray(0, mid), Buffer.from("an edit in the middle, 40 bytes"), big.subarray(mid + 100)]);
const files = {
  empty: Buffer.alloc(0),
  tiny: random(1000, 7),
  "one min": random(256 << 10, 8),
  "mixed 9 MB": random(9 << 20, 9),
  zeros: Buffer.alloc(10 << 20),
  "50 MB": big,
  "50 MB edited": edited,
};

const lists = {};
for (const [name, buf] of Object.entries(files)) {
  const f = join(tmp, name.replace(/\W/g, "_")), dump = f + ".go";
  writeFileSync(f, buf);
  execFileSync("go", ["test", "-count=1", "-run", "^TestDumpChunks$", "."], { cwd: join(root, "mount"), env: { ...process.env, CDC_SAMPLE: f, CDC_DUMP: dump }, stdio: "pipe" });
  const go = readFileSync(dump, "utf8").trim().split("\n").filter(Boolean);
  const read = async (off, len) => buf.subarray(off, off + len);
  const cli = (await cliSplit(read, buf.length)).map((p) => line(p.off, p.len, p.hash));
  const web = (await webSplit(new Blob([buf]))).map((p) => line(p.off, p.len, p.hash));
  const worker = workerChunks(buf).map(([off, n]) => line(off, n, sha(buf.subarray(off, off + n))));
  const py = execFileSync("python3", ["-I", "-c", `
import sys, io
sys.path.insert(0, ${JSON.stringify(join(root, "python"))})
from remotessd import _split
d = open(sys.argv[1], "rb").read()
for o, n, h in _split(lambda off, n: d[off:off + n], len(d)): print(f"{o},{n},{h}")
`, f], { encoding: "utf8", maxBuffer: 1 << 26 }).trim().split("\n").filter(Boolean);
  const want = go.join("\n");
  ok(`${name}: ${go.length} chunks, CLI, web, Python and Worker match Go`,
    [cli, web, worker, py].every((l) => l.join("\n") === want));
  lists[name] = go;
}

const keys = (l) => new Set(l.map((x) => x.split(",")[2]));
const a = keys(lists["50 MB"]), b = keys(lists["50 MB edited"]);
const changed = [...b].filter((k) => !a.has(k)).length;
ok(`edit in the middle of 50 MB: ${changed} of ${b.size} chunks are new`, changed >= 1 && changed <= 3);
rmSync(tmp, { recursive: true, force: true });
process.exit(fails ? 1 : 0);
