// The app's log: each line goes to the console and to a small file (main.log, with one older main.old.log
// kept), so problems such as a failed update can be looked at afterwards. Drive keys and bearer tokens
// are blanked out of every line before it is written anywhere.
const fs = require("node:fs");
const path = require("node:path");
const util = require("node:util");

const redact = (s) => s
  .replace(/\brssd_[0-9a-f]{20}_[A-Za-z0-9_-]+/g, "rssd_[key]")
  .replace(/\b(bearer\s+)[A-Za-z0-9._~+/=-]+/gi, "$1[token]");

// dir: the folder for main.log (null: console only); max: bytes before main.log is moved to main.old.log.
function createLog({ dir, max = 1 << 20, out = console.log } = {}) {
  const file = dir && path.join(dir, "main.log");
  let ok = !!file;
  if (ok) { try { fs.mkdirSync(dir, { recursive: true }); } catch { ok = false; } }
  const log = (...a) => {
    const line = redact(`${new Date().toISOString()} ${util.format(...a)}`);
    out(line);
    if (!ok) return;
    try {
      let size = 0;
      try { size = fs.statSync(file).size; } catch {}
      if (size > max) fs.renameSync(file, path.join(dir, "main.old.log"));
      fs.appendFileSync(file, line + "\n", { mode: 0o600 });
    } catch { ok = false; } // a full or read-only disk must not stop the app
  };
  log.file = file;
  return log;
}

module.exports = { createLog, redact };
