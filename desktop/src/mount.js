// Runs and watches remotessd-mount, the native client: a FUSE mount on Linux, and on macOS a local NFS
// server that the system's NFS client mounts (no kernel extension). The app and the `remotessd mount` CLI
// use the same cache folder per drive, so either sees a mount the other started, and the mount's lock on
// that folder keeps them from mounting the drive twice.
const { spawn, spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");

const mac = process.platform === "darwin";
const cacheBase = () => mac ? path.join(os.homedir(), "Library", "Caches", "remotessd")
  : path.join(process.env.XDG_CACHE_HOME || path.join(os.homedir(), ".cache"), "remotessd");
const unescapeMnt = (s) => s.replace(/\\([0-7]{3})/g, (_, o) => String.fromCharCode(parseInt(o, 8)));

// On macOS this reads the mount table instead of touching the folder: a mount whose server is gone
// would hang a stat until the server is back.
function isMounted(dir) {
  if (mac) {
    // The mount table names the real path (/var is /private/var); resolve the parent, not the mount.
    let real = dir;
    try { real = path.join(fs.realpathSync(path.dirname(dir)), path.basename(dir)); } catch {}
    const r = spawnSync("/sbin/mount", [], { encoding: "utf8", timeout: 5000 });
    return (r.stdout || "").split("\n").some((l) => l.includes(` on ${dir} (`) || l.includes(` on ${real} (`));
  }
  try { return fs.readFileSync("/proc/self/mountinfo", "utf8").split("\n").some((l) => unescapeMnt(l.split(" ")[4] || "") === dir); }
  catch { return false; }
}

function which(name) {
  for (const d of (process.env.PATH || "").split(path.delimiter).concat(path.join(os.homedir(), ".local/bin"), "/usr/local/bin")) {
    if (!d) continue;
    try { fs.accessSync(path.join(d, name), fs.constants.X_OK); return path.join(d, name); } catch {}
  }
  return null;
}

// The binary shipped inside the app comes first, so the app and its mount client update together.
function findBinary(resourcesPath) {
  const cands = [process.env.REMOTESSD_MOUNT_BIN, resourcesPath && path.join(resourcesPath, "bin", "remotessd-mount"),
    path.join(__dirname, "..", "bin", mac ? "darwin-universal" : `linux-${process.arch}`, "remotessd-mount"), which("remotessd-mount")];
  return cands.find((p) => { try { return p && (fs.accessSync(p, fs.constants.X_OK), true); } catch { return false; } }) || null;
}

// The mount's control endpoint: by default a unix socket in the cache folder ("unix:<path>"); a TCP
// address needs the token the mount wrote next to it.
function getJSON(addr, cache, p, ms = 1500) {
  let o;
  if (addr.startsWith("unix:")) o = { socketPath: addr.slice(5) };
  else {
    const i = addr.lastIndexOf(":");
    let tok = "";
    try { tok = fs.readFileSync(path.join(cache, "control-token"), "utf8").trim(); } catch { return Promise.resolve(null); }
    o = { host: addr.slice(0, i).replace(/^\[|\]$/g, ""), port: Number(addr.slice(i + 1)), headers: { Authorization: `Bearer ${tok}` } };
  }
  return new Promise((resolve) => {
    const req = http.get({ ...o, path: p, timeout: ms }, (res) => {
      let b = ""; res.on("data", (c) => (b += c)); res.on("end", () => { try { resolve(JSON.parse(b)); } catch { resolve(null); } });
    });
    req.on("timeout", () => req.destroy()); req.on("error", () => resolve(null));
  });
}

class Mount {
  constructor({ resourcesPath, log = () => {} }) {
    this.resourcesPath = resourcesPath; this.log = log;
    this.child = null; this.exit = null; this.cfg = null;
  }
  // e2ee: the key file text for an end-to-end encrypted drive, passed to the mount on stdin (never on disk).
  configure({ origin, key, drive, dir, e2ee = null }) {
    const cache = path.join(cacheBase(), `mount-${drive}`);
    this.cfg = { origin, key, drive, dir, cache, e2ee, logFile: path.join(cacheBase(), `mount-${drive}.log`) };
  }
  get mounted() { return !!this.cfg && isMounted(this.cfg.dir); }
  get ours() { return !!this.child; }

  async start() {
    const c = this.cfg;
    if (!c) throw new Error("not signed in");
    if (this.mounted) return "already";
    const bin = findBinary(this.resourcesPath);
    if (!bin) throw new Error("remotessd-mount was not found; reinstall the app or run the install script");
    if (!mac) {
      if (!fs.existsSync("/dev/fuse") || !which("fusermount3")) throw new Error("FUSE 3 is missing: install the fuse3 package");
      // A mount whose program died leaves "Transport endpoint is not connected" behind.
      if (isMounted(c.dir)) try { fs.statSync(c.dir); } catch { spawnSync("fusermount3", ["-uz", c.dir]); }
    }
    // On macOS a mount left by a program that died stays in place; the new server takes over its port.
    if (!isMounted(c.dir)) fs.mkdirSync(c.dir, { recursive: true });
    fs.mkdirSync(c.cache, { recursive: true, mode: 0o700 });
    const out = fs.openSync(c.logFile, "a", 0o600);
    this.logStart = fs.fstatSync(out).size;
    const args = ["-drive", c.drive, "-mount", c.dir, "-cache", c.cache];
    const env = { ...process.env, DRIVE_URL: c.origin, DRIVE_KEY: c.key };
    if (c.e2ee) env.DRIVE_E2EE_KEY_FILE = "-";
    const child = spawn(bin, args, { env, stdio: [c.e2ee ? "pipe" : "ignore", out, out] });
    if (c.e2ee) child.stdin.end(c.e2ee);
    fs.closeSync(out);
    this.child = child; this.exit = null;
    child.on("exit", (code, sig) => {
      if (this.child === child) this.child = null;
      this.exit = { code, sig, at: Date.now(), expected: !!child.stopping };
      this.log(`mount exited code=${code} sig=${sig}`);
    });
    for (let i = 0; i < 60 && !this.serving() && this.child; i++) await new Promise((r) => setTimeout(r, 250));
    if (!this.serving()) throw new Error("the drive did not mount: " + this.lastLog());
    return "started";
  }

  // Mounted, and (on macOS, where the mount outlives its server) the server answers.
  serving() {
    if (!this.mounted) return false;
    if (!mac) return true;
    try { return /\bmounted \S+ on /.test(fs.readFileSync(this.cfg.logFile, "utf8").slice(this.logStart || 0)); } catch { return false; }
  }

  // Unmounts, then waits for the mount program to upload what is pending and exit. With force, a mount
  // that is still uploading is stopped after a few seconds: the journal keeps the changes and the next
  // start uploads them.
  async stop({ force = false } = {}) {
    const c = this.cfg;
    if (!c || !this.mounted) return { ok: true };
    const external = !this.child;
    if (external && spawnSync("systemctl", ["--user", "is-active", "--quiet", "remotessd-mount.service"]).status === 0) {
      spawnSync("systemctl", ["--user", "stop", "remotessd-mount.service"], { timeout: 160_000 });
      return { ok: !this.mounted };
    }
    const pid = this.child ? this.child.pid : Number((() => { try { return fs.readFileSync(path.join(c.cache, "lock"), "utf8").trim(); } catch { return ""; } })());
    if (this.child) this.child.stopping = true;
    const r = mac ? spawnSync("/sbin/umount", [...(force ? ["-f"] : []), c.dir], { encoding: "utf8", timeout: 30_000 })
      : spawnSync("fusermount3", ["-u", ...(force ? ["-z"] : []), c.dir], { encoding: "utf8" });
    if (r.status !== 0) return { ok: false, busy: /busy/i.test(r.stderr || ""), error: (r.stderr || "").trim() };
    // The NFS server doesn't see the unmount: tell it to finish its uploads and exit.
    if (mac && pid) try { process.kill(pid, "SIGTERM"); } catch {}
    const limit = force ? 5000 : 160_000, t0 = Date.now();
    while (pid && Date.now() - t0 < limit) {
      try { process.kill(pid, 0); } catch { break; }
      await new Promise((res) => setTimeout(res, 200));
    }
    if (force && pid) try { process.kill(pid, "SIGKILL"); } catch {}
    return { ok: true };
  }

  // What the mount reports: status.json in the cache folder, refreshed from the running mount's local
  // endpoint (the file can be a second old).
  async status() {
    const c = this.cfg;
    if (!c) return null;
    let s = null;
    try { s = JSON.parse(fs.readFileSync(path.join(c.cache, "status.json"), "utf8")); } catch {}
    if (s && s.stats && s.mounted !== false && this.mounted) {
      const live = await getJSON(s.stats, c.cache, "/status");
      if (live && live.journal === s.journal) s = { ...s, ...live };
      else if (!live) s = { ...s, live: false };
    }
    return s;
  }

  lastLog() {
    try { return fs.readFileSync(this.cfg.logFile, "utf8").trim().split("\n").slice(-1)[0] || ""; } catch { return ""; }
  }
}

module.exports = { Mount, isMounted, findBinary };
