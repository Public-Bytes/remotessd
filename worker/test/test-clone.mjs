// Server-side clone test against a deployed drive.
//   DRIVE_URL=https://... DRIVE_KEY=<key> [DRIVE=main] [REPO=https://github.com/octocat/Hello-World] node worker/test/test-clone.mjs
// Clones REPO into a new folder, checks the job, the tree and the .git files, refuses a second clone into
// the same folder, then downloads the folder and runs `git status` and `git fsck` on the copy (if git is
// installed). Leaves the folder on the drive.
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";

const { DRIVE_URL, DRIVE_KEY } = process.env;
const DRIVE = process.env.DRIVE || (/^rssd_/.test(DRIVE_KEY || "") ? "-" : "main");
const REPO = process.env.REPO || "https://github.com/octocat/Hello-World";
if (!DRIVE_URL || !DRIVE_KEY) { console.error("set DRIVE_URL and DRIVE_KEY"); process.exit(2); }
const H = /^rssd_/.test(DRIVE_KEY) ? { authorization: `Bearer ${DRIVE_KEY}` } : { "x-key": DRIVE_KEY };
const call = (op, q = {}, init = {}) => fetch(`${DRIVE_URL}/d/${DRIVE}/${op}?${new URLSearchParams(q)}`, { ...init, headers: { ...H, ...(init.headers || {}) } });
let fails = 0;
const ok = (c, m) => { console.log(`${c ? "PASS" : "FAIL"} ${m}`); if (!c) fails++; };

const path = `/clone-test-${Date.now().toString(36)}`;
const t0 = Date.now();
let r = await call("clone", {}, { method: "POST", body: JSON.stringify({ url: REPO, path }) });
let job = await r.json();
ok(r.status === 202 && job.job, `start: ${r.status} ${job.job || job.error}`);
const again = await call("clone", {}, { method: "POST", body: JSON.stringify({ url: REPO, path }) });
ok(again.status === 409 || again.status === 429, `second clone into the same folder refused: ${again.status}`);
const bad = await call("clone", {}, { method: "POST", body: JSON.stringify({ url: "http://example.com/x.git", path: "/x" }) });
ok(bad.status === 400, `plain http URL refused: ${bad.status}`);
while (job.state !== "done" && job.state !== "failed" && Date.now() - t0 < 600_000) {
  await new Promise((s) => setTimeout(s, 1000));
  job = await (await call("clone", { job: job.job })).json();
}
ok(job.state === "done", `job ${job.state} in ${((Date.now() - t0) / 1000).toFixed(1)} s: ${job.files} files, ${job.ops} ops ${job.error || ""}`);

const entries = [];
for (let after = null; ;) {
  const t = await (await call("tree", { path, limit: 10000, ...(after ? { after: JSON.stringify(after) } : {}) })).json();
  entries.push(...t.entries);
  if (!(after = t.next)) break;
}
const names = new Set(entries.map((e) => e.path.slice(path.length + 1)));
for (const f of [".git/HEAD", ".git/config", ".git/index", ".git/shallow"]) ok(names.has(f), `${f} exists`);
ok([...names].some((n) => /^\.git\/objects\/pack\/pack-[0-9a-f]{40}\.pack$/.test(n)), "pack file exists");
ok(entries.filter((e) => e.kind === "f" && !e.path.includes("/.git/")).length === job.files, "file count matches the job");

let git = true;
try { execFileSync("git", ["--version"]); } catch { git = false; }
if (git) {
  const dir = mkdtempSync(join(tmpdir(), "clone-test-"));
  for (const e of entries) {
    const p = join(dir, e.path.slice(path.length + 1));
    if (e.kind === "d") { mkdirSync(p, { recursive: true }); continue; }
    mkdirSync(dirname(p), { recursive: true });
    const b = Buffer.from(await (await call("read", { path: e.path })).arrayBuffer());
    if (e.kind === "l") symlinkSync(b.toString(), p); else { writeFileSync(p, b); chmodSync(p, e.mode & 0o777); }
  }
  const st = execFileSync("git", ["-C", dir, "status", "--porcelain"]).toString();
  ok(st === "", `git status clean on a downloaded copy${st ? ": " + st.slice(0, 200) : ""}`);
  let fsck = "";
  try { execFileSync("git", ["-C", dir, "fsck", "--no-progress"], { stdio: "pipe" }); } catch (e) { fsck = String(e.stderr || e); }
  ok(!fsck, `git fsck${fsck ? ": " + fsck.slice(0, 200) : ""}`);
  console.log("copy in", dir);
}
console.log(fails ? `${fails} FAILED` : "all passed");
process.exit(fails ? 1 : 0);
