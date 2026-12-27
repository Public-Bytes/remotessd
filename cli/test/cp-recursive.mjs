// cp -r against an in-process stub of the drive API: upload then download round trip, and the
// "destination exists: the tree goes inside it" rule. No network beyond 127.0.0.1.
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, symlinkSync, readlinkSync, readdirSync, statSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname, basename } from "node:path";
import { fileURLToPath } from "node:url";

const cli = join(dirname(fileURLToPath(import.meta.url)), "..", "remotessd.mjs");
// The stub drive: path -> { kind, data?, target? }
const fs = new Map([["/", { kind: "d" }]]);
const entry = (p) => { const e = fs.get(p); return { path: p, kind: e.kind, size: e.data?.length ?? 0, version: 1, mode: 420, mtime: 0, ...(e.target ? { data: Buffer.from(e.target).toString("base64") } : {}) }; };
const mkParents = (p) => { for (let d = dirname(p); d !== "/" && !fs.has(d); d = dirname(d)) fs.set(d, { kind: "d" }); };
const srv = createServer(async (req, res) => {
  const u = new URL(req.url, "http://x"), op = u.pathname.split("/")[3], p = u.searchParams.get("path");
  const chunks = []; for await (const b of req) chunks.push(b);
  const body = Buffer.concat(chunks), send = (code, j, h = {}) => { res.writeHead(code, { "content-type": "application/json", ...h }); res.end(JSON.stringify(j)); };
  if (op === "stat") return fs.has(p) ? send(200, entry(p)) : send(404, { errno: "ENOENT" });
  if (op === "list") {
    if (fs.get(p)?.kind !== "d") return send(404, { errno: "ENOENT" });
    return send(200, { dir: entry(p), entries: [...fs.keys()].filter((k) => k !== "/" && dirname(k) === p).sort().map(entry), next: null });
  }
  if (op === "mkdir") { if (fs.has(p)) return send(409, { errno: "EEXIST" }); if (!fs.has(dirname(p))) return send(404, { errno: "ENOENT" }); fs.set(p, { kind: "d" }); return send(200, entry(p)); }
  if (op === "write") { mkParents(p); fs.set(p, { kind: "f", data: body }); return send(200, entry(p)); }
  if (op === "symlink") { fs.set(p, { kind: "l", target: u.searchParams.get("target") }); return send(200, entry(p)); }
  if (op === "read") { const d = fs.get(p).data; return res.writeHead(200, { "x-meta": JSON.stringify(entry(p)) }).end(d); }
  send(400, { errno: "EINVAL" });
});
await new Promise((r) => srv.listen(0, "127.0.0.1", r));
const home = mkdtempSync(join(tmpdir(), "rssd-cpr-"));
const env = { ...process.env, HOME: home, REMOTESSD_CONFIG_DIR: join(home, "cfg"), REMOTESSD_URL: `http://127.0.0.1:${srv.address().port}`, REMOTESSD_KEY: "rssd_" + "a".repeat(20) + "_secret" };
// Async: the stub server lives in this process, so a blocking spawn would deadlock it.
const run = (...a) => new Promise((resolve) => {
  const p = spawn(process.execPath, [cli, ...a], { env }); let stderr = "";
  p.stderr.on("data", (d) => stderr += d); p.stdout.resume();
  p.on("close", (status) => resolve({ status, stderr }));
});
let fails = 0;
const ok = (name, cond, extra = "") => { console.log((cond ? "PASS " : "FAIL ") + name + (cond ? "" : " " + extra)); if (!cond) fails++; };

const src = join(home, "proj");
mkdirSync(join(src, "sub", "deep"), { recursive: true }); mkdirSync(join(src, "empty"));
writeFileSync(join(src, "a.txt"), "hello\n"); writeFileSync(join(src, "zero"), "");
writeFileSync(join(src, "sub", "b.bin"), Buffer.from([0, 1, 2, 255, 254])); writeFileSync(join(src, "sub", "deep", "c.txt"), "deep file");
symlinkSync("a.txt", join(src, "link"));

// the stub has no :/dest, so :/dest becomes the copy
let r = await run("cp", "-r", "-v", src, ":/dest");
ok("upload exits 0", r.status === 0, r.stderr);
ok("upload summary", /5 files, \d+ bytes, 0 skipped, 0 failed/.test(r.stderr), r.stderr);
ok("-v lists a file per line", r.stderr.includes("a.txt -> /dest/a.txt"), r.stderr);
ok("empty folder and empty file exist", fs.get("/dest/empty")?.kind === "d" && fs.get("/dest/zero")?.data.length === 0);
ok("symlink uploaded as symlink", fs.get("/dest/link")?.target === "a.txt");
r = await run("cp", "-R", src, ":/dest");
ok("dest exists: tree goes to :/dest/proj", r.status === 0 && fs.has("/dest/proj/sub/deep/c.txt") && fs.get("/dest/proj/empty")?.kind === "d", r.stderr);
ok("no -v: no per-file lines", !r.stderr.includes("->"), r.stderr);

const walk = (d, base = d) => readdirSync(d, { withFileTypes: true }).flatMap((e) => {
  const p = join(d, e.name), rel = p.slice(base.length);
  return e.isDirectory() ? [rel + "/", ...walk(p, base)] : e.isSymbolicLink() ? [`${rel} -> ${readlinkSync(p)}`] : [`${rel} ${readFileSync(p).toString("hex")}`];
}).sort();
const out = join(home, "out"); mkdirSync(out);
r = await run("cp", "-r", ":/dest/proj", join(out, "copy"));
ok("download exits 0", r.status === 0, r.stderr);
ok("round trip equals source", JSON.stringify(walk(join(out, "copy"))) === JSON.stringify(walk(src)), JSON.stringify(walk(join(out, "copy"))));
r = await run("cp", "-r", ":/dest", out);
ok("local dest exists: tree goes to out/dest", r.status === 0 && existsSync(join(out, "dest", "sub", "deep", "c.txt")), r.stderr);

fs.set("/dest/bad", { kind: "f", data: Buffer.from("x") });
const out2 = join(home, "out2"); mkdirSync(out2); mkdirSync(join(out2, "dest")); mkdirSync(join(out2, "dest", "bad"));
r = await run("cp", "-r", ":/dest", out2);
ok("a failed file gives exit 1 and is listed", r.status === 1 && r.stderr.includes("/dest/bad"), r.stderr);
srv.close();
process.exit(fails ? 1 : 0);
