#!/usr/bin/env node
// Syntax check of every tracked JavaScript and shell file (npm run check). The web app is TypeScript and is
// checked by its own build (npm run build:web); vendored code under mount/third_party is left alone.
import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const tracked = (...globs) =>
  execFileSync("git", ["ls-files", "-z", "--", ...globs], { cwd: root, encoding: "utf8" })
    .split("\0")
    .filter((f) => f && !f.startsWith("mount/third_party/"));

let fails = 0, count = 0;
const run = (cmd, args, file) => {
  count++;
  const r = spawnSync(cmd, args, { cwd: root, encoding: "utf8" });
  if (r.status !== 0) {
    fails++;
    console.error(`FAIL ${file}\n${(r.stderr || r.stdout || String(r.error)).trim()}`);
  }
};

for (const f of tracked("*.js", "*.mjs", "*.cjs")) run(process.execPath, ["--check", f], f);
for (const f of tracked("*.sh")) {
  // POSIX sh scripts must parse as sh, not only as bash.
  const bash = /bash/.test(readFileSync(join(root, f), "utf8").split("\n", 1)[0]);
  run(bash ? "bash" : "sh", ["-n", f], f);
}

console.log(`${count - fails}/${count} files pass the syntax check`);
process.exit(fails ? 1 : 0);
