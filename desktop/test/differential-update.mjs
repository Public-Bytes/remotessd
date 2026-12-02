// A differential update as the desktop app's updater (electron-updater, multi-range requests) makes it,
// against the release host's /releases route (do-proto/src/releases.js) over a local HTTP server, with an
// in-memory bucket that counts R2 reads. Needs electron-updater installed (npm ci in desktop/):
//   node test/differential-update.mjs
import { createHash } from "node:crypto";
import { createServer, request } from "node:http";
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { releases } from "../../do-proto/src/releases.js";

const require = createRequire(import.meta.url);
const { GenericDifferentialDownloader } = require("electron-updater/out/differentialDownloader/GenericDifferentialDownloader");
const { HttpExecutor, CancellationToken } = require("builder-util-runtime");

let fails = 0;
const ok = (c, name, extra) => { console.log(`${c ? "PASS" : "FAIL"} ${name}${c || extra === undefined ? "" : " " + JSON.stringify(extra)}`); if (!c) fails++; };

const BLOCK = 16 * 1024;
const blockmap = (b) => {
  const checksums = [], sizes = [];
  for (let i = 0; i < b.length; i += BLOCK) {
    const p = b.subarray(i, i + BLOCK);
    checksums.push(createHash("sha256").update(p).digest("base64")); sizes.push(p.length);
  }
  return { version: "2", files: [{ name: "file", offset: 0, checksums, sizes }] };
};
let seed = 1;
const rnd = () => (seed = (seed * 1103515245 + 12345) >>> 0) / 2 ** 32;
const old = Buffer.alloc(64 << 20).map(() => (rnd() * 256) | 0);

const objects = {}, counts = { http: 0, reads: 0, ranges: [] };
const bucket = {
  async head(key) { const b = objects[key]; return b && { size: b.length, httpEtag: '"e"', httpMetadata: {}, writeHttpMetadata() {} }; },
  async get(key, opts = {}) {
    counts.reads++;
    const b = objects[key]; if (!b) return null;
    const r = opts.range && typeof opts.range.offset === "number" ? opts.range : null;
    const part = r ? b.subarray(r.offset, r.offset + r.length) : b;
    return { size: b.length, httpEtag: '"e"', httpMetadata: {}, range: r, writeHttpMetadata() {}, body: new Blob([part]).stream() };
  },
};
const srv = createServer(async (req, res) => {
  counts.http++;
  if (req.headers.range) counts.ranges.push(req.headers.range.split(",").length);
  const u = new URL(req.url, "http://127.0.0.1");
  const r = await releases(new Request(u, { headers: req.headers }), { RELEASES: bucket }, u);
  res.writeHead(r.status, Object.fromEntries(r.headers));
  if (!r.body) return res.end();
  for await (const c of r.body) res.write(c);
  res.end();
});
await new Promise((r) => srv.listen(0, "127.0.0.1", r));
const base = `http://127.0.0.1:${srv.address().port}`;

class NodeExecutor extends HttpExecutor { createRequest(options, cb) { const r = request(options, cb); r.on("error", () => {}); return r; } }
const T = mkdtempSync(join(tmpdir(), "rssd-diff-"));
const quiet = { info() {}, warn() {}, error() {}, debug: null };

// changed: how many scattered 1 KB stretches differ between the old and the new file, within its first span bytes.
async function update(changed, span = old.length) {
  const neu = Buffer.from(old);
  for (let i = 0; i < changed; i++) { const at = Math.floor((i + rnd() * 0.5) * (span / changed)); neu.fill(i & 255, at, Math.min(at + 1024, neu.length)); }
  objects["releases/desktop/linux/app.AppImage"] = neu;
  writeFileSync(join(T, "old"), old);
  Object.assign(counts, { http: 0, reads: 0, ranges: [] });
  const d = new GenericDifferentialDownloader({ size: neu.length, sha512: createHash("sha512").update(neu).digest("base64") }, new NodeExecutor(), {
    newUrl: new URL(`${base}/releases/desktop/linux/app.AppImage`), oldFile: join(T, "old"), newFile: join(T, "new"),
    logger: quiet, isUseMultipleRangeRequest: true, requestHeaders: {}, cancellationToken: new CancellationToken() });
  let error = null;
  try { await d.download(blockmap(old), blockmap(neu)); } catch (e) { error = e.message; }
  const good = !error && readFileSync(join(T, "new")).equals(neu);
  return { good, error, http: counts.http, reads: counts.reads, ranges: counts.ranges };
}

let r = await update(40, 24 << 20);
ok(r.good, "40 scattered changes: the new file is rebuilt exactly", r.error);
ok(r.http === 1 && r.ranges[0] === 40, "40 scattered changes: one HTTP request", { http: r.http, ranges: r.ranges });
ok(r.reads === 40, "40 changes 600 KB apart: one R2 read each", r.reads);
r = await update(250, 10 << 20);
ok(r.good, "250 scattered changes: the new file is rebuilt exactly", r.error);
ok(r.http === 1, "250 scattered changes: one HTTP request", { http: r.http, ranges: r.ranges });
ok(r.ranges[0] > 200 && r.reads <= 5, "250 changes 40 KB apart: a few R2 reads (nearby ranges read together)", r.reads);
r = await update(700);
ok(r.good && r.http > 1 && r.ranges.every((n) => n <= 512), "700 scattered changes: the updater splits its ranges into requests within the 512-range cap, and the file is rebuilt exactly", r);

srv.close();
rmSync(T, { recursive: true, force: true });
console.log(`${fails} failed`);
process.exit(fails ? 1 : 0);
