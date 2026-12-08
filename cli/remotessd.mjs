#!/usr/bin/env node
// remotessd: command-line client for a remoteSSD drive. Node 20+ (watch needs 22+), no dependencies.
// Run `remotessd help` for usage. Exit codes are listed in HELP below.
import { readFileSync, writeFileSync, mkdirSync, readdirSync, lstatSync, readlinkSync, symlinkSync, existsSync, createReadStream, statSync, renameSync, unlinkSync, chmodSync, openSync, closeSync, accessSync, constants as FS } from "node:fs";
import { open } from "node:fs/promises";
import { homedir } from "node:os";
import { join, dirname, basename, resolve, delimiter } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes, verify as verifySig } from "node:crypto";
import { fileURLToPath } from "node:url";
import { createInterface } from "node:readline";
import { split, cut } from "./cdc.mjs";
import * as E2 from "./e2ee.mjs";
import { encClient, driveSearch, rekey as rekeyDrive } from "./e2ee-client.mjs";

const VERSION = "0.2.10";
const CHUNK = 4 * 1024 * 1024; // download ranges (uploads are cut by content, up to this size), listed as [key, size]
const SMALL = 8 * 1024 * 1024; // files up to this size go up and down in one request
const PAR = 4; // chunk requests in flight
const DEFAULT_URL = "https://app.remotessd.com";
// Public half of the release signing key (ed25519, base64 SPKI; release/release-key.pub). mount/latest and SHA256SUMS are
// trusted only with a valid signature by it (release/sign.mjs).
const RELEASE_KEY = "MCowBQYDK2VwAyEAE+Vf5U8X7FHH3kBKmKyIpEH9YIAoRkdwsN7wGOpH6Z8=";

const EXIT = { OK: 0, ERROR: 1, USAGE: 2, NOTFOUND: 3, CONFLICT: 4, AUTH: 5, NETWORK: 6, QUOTA: 7 };
const HELP = `remotessd ${VERSION}: use a remoteSSD drive from scripts.

Usage: remotessd <command> [options]

  login [--key KEY] [--url URL] [--drive NAME]   check a key and save it (key is read from stdin if not given)
  ls [-l] [--json] [PATH]                       list a folder (default /)
  stat [--json] PATH                            show size, version, kind, mode and time
  cat [-v] [--range A-B] [--version N | --vid V] PATH
                                                print a file; -v prints "version N" to stderr.
                                                --version or --vid prints an old version from history
  cp [-r] [-v] SRC DST                          copy; mark the drive side with a leading colon:
                                                  remotessd cp ./big.iso :/isos/big.iso
                                                  remotessd cp :/isos/big.iso ./big.iso
                                                  use - for stdin or stdout. Big files move in chunks of up to 4 MB, and only the chunks the drive lacks go up.
                                                -r (or -R) copies a folder tree, 4 files at a time, like cp -r: if DST is an
                                                existing folder the tree goes inside it. Symlinks are copied as symlinks.
                                                -v prints one line per file to stderr. Exits 1 if any file failed
  put PATH [FILE|-] [--if-unchanged V | --if-absent]
                                                write FILE (or stdin) to PATH. --if-unchanged V saves only
                                                if PATH is still at version V; --if-absent only if it doesn't exist
  mv SRC DST                                    move or rename a file or folder (atomic)
  rm [-r] PATH                                  delete a file, or an empty folder; -r deletes a folder tree
  mkdir [-p] PATH                               create a folder; -p creates parents and accepts an existing folder
  versions [--json] [--limit N] [--before VID] PATH
                                                list a file's saved versions, newest first (kept 30 days)
  revert [--if-unchanged V] PATH VID            make old version VID the file's content again (as a new version)
  undelete PATH                                 bring back a deleted file with its last content
  deleted [--json] [--limit N] [DIR]            list files deleted in the last 30 days under DIR (default /)
  empty-deleted PATH                            permanently remove the history of deleted files at PATH (a file,
                                                a folder, or / for the whole drive) and free their storage now.
                                                Can't be undone
  restore --at TIME | --undo BOOKMARK [--json]
                                                roll the whole drive back to TIME (ISO 8601 such as
                                                2026-12-01T09:30:00Z, or unix ms) in the last 30 days;
                                                prints a bookmark for --undo. Needs a signed-in session key
  search [--regex] [--cursor CURSOR] [--path DIR] [--in name|content] [--limit N] [--json] QUERY
  clone URL [PATH] [--ref REF] [--depth N] [--token-stdin] [--no-wait] [--json]
                                                clone a Git repository into the drive on the server side;
                                                PATH defaults to /<repo name>. Waits and shows progress
                                                unless --no-wait. --depth 0 = full history (default 1).
                                                --token-stdin reads a token for a private repository
  clone-status [JOB] [--json]                   show a clone job, or the recent ones
  watch [--json]                                print changes made to the drive as they happen
  e2ee init [--label L] [--end-to-end]          encrypt an empty drive (AES-256 for files, ML-KEM-768 with X25519
                                                for every key exchange); prints the recovery kit. remoteSSD keeps a
                                                copy of the key so web apps and AI connectors work; --end-to-end
                                                leaves it out
  e2ee end-to-end                               remove remoteSSD's copy of the key and re-key (only your devices read)
  e2ee server-copy                              give remoteSSD a copy of the key again
  e2ee link [--label L]                         ask for the drive key on a new device or agent; prints a code
  e2ee approve CODE                             on a device that has the key: give it to the device showing CODE
  e2ee remove CODE|LABEL [--no-rekey]           remove a device or agent: turns off its access key, then re-encrypts
                                                every file with a new drive key (see rekey)
  e2ee rekey                                    re-encrypt the whole drive with a new drive key; other devices can
                                                read but not write meanwhile; run it again to continue after a stop
  e2ee recover                                  get the drive key back on this device with the recovery kit (stdin)
  e2ee status [--json]                          show whether the drive is encrypted and which keys can open it
  mount [DIR] [--foreground]                    show the drive as a folder (Linux; default ~/remoteSSD). Installs
                                                remotessd-mount if needed and runs it in the background
  mount --enable [DIR] | --disable              mount now and at every login (systemd user service), or stop that
  mount --status                                show the mount's pending uploads, conflicts and last error
  unmount [DIR]                                 unmount; waits until pending uploads reach the drive

Settings come from ~/.config/remotessd/config.json (written by login), overridden by
REMOTESSD_URL, REMOTESSD_DRIVE and REMOTESSD_KEY. The URL defaults to ${DEFAULT_URL} and the
drive to "-" (the drive the key belongs to). Agents: see https://remotessd.com/join.txt
mount downloads remotessd-mount from REMOTESSD_RELEASES (default: the URL above + /releases) unless it
is on PATH or REMOTESSD_MOUNT_BIN names it, into REMOTESSD_INSTALL_DIR (default ~/.local/bin,
or /usr/local/bin as root).

Exit codes: 0 ok, 1 other error, 2 bad usage, 3 not found, 4 conflict (safe write refused,
already exists, folder not empty, undelete over an existing file), 5 key refused, 6 network or server error, 7 request limit reached.`;

class Fail extends Error { constructor(code, msg) { super(msg); this.code = code; } }

// ---------- settings ----------
const cfgDir = process.env.REMOTESSD_CONFIG_DIR || join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "remotessd");
const cfgFile = join(cfgDir, "config.json");
// This device's end-to-end encryption key file for a drive (its X-Wing seed), written by `remotessd e2ee`.
const e2eeFile = (drive) => process.env.REMOTESSD_E2EE_KEY_FILE || join(cfgDir, `e2ee-${drive}.json`);
const INLINE = 64 * 1024; // files up to this size are stored inline on the drive
function loadCfg() {
  let c = {};
  try { c = JSON.parse(readFileSync(cfgFile, "utf8")); } catch {}
  return {
    url: (process.env.REMOTESSD_URL || c.url || DEFAULT_URL).replace(/\/+$/, ""),
    drive: process.env.REMOTESSD_DRIVE || c.drive || "-",
    key: process.env.REMOTESSD_KEY || c.key || "",
  };
}

// An account key (rssd_<drive>_<secret>) names its own drive; --drive only matters for dev keys.
const driveOf = (cfg) => (/^rssd_([0-9a-f]{20})_/.exec(cfg.key) || [])[1] || cfg.drive;

// ---------- HTTP ----------
function client(cfg) {
  if (!cfg.url || !cfg.key) throw new Fail(EXIT.USAGE, "not logged in: run `remotessd login` or set REMOTESSD_KEY");
  // An end-to-end encrypted drive (docs/e2ee.md): its key is opened on this device from the envelope stored
  // for this device's key file, and every request and answer is translated (cli/e2ee.mjs).
  // A device with a key file for the drive treats the drive as encrypted; one without sends plain requests,
  // and an encrypted drive refuses them (EE2EE), so a plain drive costs no extra request.
  let cryptP = null;
  const crypt = () => (cryptP ||= (async () => {
    const drive = await chunkPrefix(), f = e2eeFile(drive);
    if (!existsSync(f)) return null;
    const dev = E2.parseKeyFile(readFileSync(f, "utf8"));
    const j = await api("GET", `/api/e2ee?fp=${dev.fp}`);
    if (!j.enabled) throw new Fail(EXIT.ERROR, `this device has a key file for the drive (${f}), but the drive isn't encrypted`);
    if (!j.envelope) throw new Fail(EXIT.AUTH, `this device isn't approved for the drive yet: on a device that has the key, run \`remotessd e2ee approve ${E2.linkCode(dev.fp)}\``);
    const dk = E2.openEnvelope(dev, j.envelope, drive);
    return { c: E2.driveCrypt(dk), dk, drive, dev, epoch: j.epoch, recipients: j.recipients, rekey: j.rekey };
  })());
  // A drive request without translation.
  const raw = async (op, q = {}, init = {}) => {
    const qs = new URLSearchParams(Object.entries(q).filter(([, v]) => v != null).map(([k, v]) => [k, String(v)]));
    let r;
    for (let attempt = 0; ; attempt++) {
      try {
        r = await fetch(`${cfg.url}/d/${encodeURIComponent(driveOf(cfg))}/${op}?${qs}`, { ...init, headers: { authorization: `Bearer ${cfg.key}`, "x-client": "cli", ...(init.headers || {}) } });
      } catch (e) {
        if (attempt < 2 && init.method !== "POST") { await new Promise((s) => setTimeout(s, 300 * (attempt + 1))); continue; }
        throw new Fail(EXIT.NETWORK, `network error: ${e.cause?.code || e.message}`);
      }
      // Retry server errors on reads only; a write may have been applied.
      if (r.status >= 500 && attempt < 2 && (init.method || "GET") === "GET") { await new Promise((s) => setTimeout(s, 300 * (attempt + 1))); continue; }
      return r;
    }
  };
  // A drive request, translated on an encrypted drive. When the drive key changed (a re-key finished), the
  // new envelope is fetched and the request is sent again.
  const call = async (op, q = {}, init = {}) => {
    for (let tries = 0; ; tries++) {
      const cr = await crypt();
      let qq = q, ii = init;
      if (cr) { qq = E2.encodeQuery(cr.c, q); ii = { ...init, headers: { ...(init.headers || {}), "x-e2ee": String(cr.epoch) } }; }
      const r = await raw(op, qq, ii);
      if (cr && r.status === 409 && tries === 0 && (await r.clone().json().catch(() => ({}))).errno === "EE2EEKEY") { cryptP = null; continue; }
      return r;
    }
  };
  const check = async (r, what) => {
    if (r.ok) return r;
    let b = {};
    const t = await r.text();
    try { b = JSON.parse(t); } catch { b = { error: t.slice(0, 200) }; }
    const e = b.errno || "";
    if (e === "EE2EE" && r.status === 403) throw new Fail(EXIT.AUTH, "this drive is in end-to-end mode and this device has no key for it: run `remotessd e2ee link` (then approve it on a device that has the key), or `remotessd e2ee recover` with the recovery kit");
    if (e === "EE2EE") throw new Fail(EXIT.ERROR, `${what}: ${b.error}`);
    if (r.status === 423) throw new Fail(EXIT.CONFLICT, `${what}: ${b.error || "the drive is locked"}`);
    if (r.status === 401 || r.status === 403) throw new Fail(EXIT.AUTH, "key refused");
    if (r.status === 429) throw new Fail(EXIT.QUOTA, "request limit reached");
    if (r.status === 404) throw new Fail(EXIT.NOTFOUND, `${what}: not found`);
    if (r.status === 409) {
      const err = new Fail(EXIT.CONFLICT, e === "ECONFLICT" ? `${what}: changed since version given (now version ${b.version})`
        : e === "EEXIST" ? `${what}: already exists${b.version != null ? ` (version ${b.version})` : ""}` : `${what}: ${b.error || e || "conflict"}`);
      err.version = b.version; err.errno = e; err.missing = b.missing; throw err;
    }
    if (r.status >= 500) throw new Fail(EXIT.NETWORK, `${what}: server error ${r.status} ${b.error || ""}`.trim());
    throw new Fail(EXIT.ERROR, `${what}: ${e || r.status} ${b.error || ""}`.trim());
  };
  const json = async (op, q, init, what = q?.path ?? op) => {
    const j = await (await check(await call(op, q, init), what)).json();
    const cr = await crypt();
    return cr ? E2.decodeAnswer(cr.c, j) : j;
  };
  // The drive's own name, which starts every chunk key; a key for "-" is asked who it belongs to.
  let prefixP = null;
  const chunkPrefix = () => (prefixP ||= (async () => driveOf(cfg) !== "-" ? driveOf(cfg) : (await (await check(await fetch(`${cfg.url}/api/me`, { headers: { authorization: `Bearer ${cfg.key}` } }), "me")).json()).drive)());
  const api = async (method, path, body) => {
    let r;
    try { r = await fetch(`${cfg.url}${path}`, { method, headers: { authorization: `Bearer ${cfg.key}`, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) }); }
    catch (e) { throw new Fail(EXIT.NETWORK, `network error: ${e.cause?.code || e.message}`); }
    return (await check(r, path)).json();
  };
  // What cli/e2ee-client.mjs needs for re-keys and local search.
  const io = { fetch: raw, api, cut, log: (t) => process.stderr.write(t + "\n") };
  return { call, raw, check, json, chunkPrefix, crypt, api, io };
}

async function pool(n, total, fn) {
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, total) }, async () => { while (i < total) await fn(i++); }));
}

// ---------- helpers ----------
const rpath = (p) => "/" + String(p || "/").replace(/^:/, "").split("/").filter(Boolean).join("/");
const kindName = { f: "file", d: "dir", l: "link" };
function parseArgs(argv, spec) {
  // spec: { flag: "bool" | "value" }, aliases as "-l": "long"
  const opts = {}, pos = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--") { pos.push(...argv.slice(i + 1)); break; }
    if (a.startsWith("-") && a !== "-") {
      let [name, val] = a.replace(/^--?/, "").split(/=(.*)/s);
      name = spec.alias?.[name] || name;
      if (!(name in spec)) throw new Fail(EXIT.USAGE, `unknown option ${a}`);
      if (spec[name] === "bool") opts[name] = true;
      else { if (val === undefined) { val = argv[++i]; if (val === undefined) throw new Fail(EXIT.USAGE, `${a} needs a value`); } opts[name] = val; }
    } else pos.push(a);
  }
  return { opts, pos };
}
const need = (pos, n, usage) => { if (pos.length < n) throw new Fail(EXIT.USAGE, `usage: remotessd ${usage}`); };
const fmtTime = (ms) => new Date(ms).toISOString().replace("T", " ").slice(0, 19);
const out = (s) => process.stdout.write(s);

// A terminal gives one line and stops at Enter; piped input is read to the end.
async function readKey() {
  if (!process.stdin.isTTY) return readStdin();
  const rl = createInterface({ input: process.stdin });
  for await (const line of rl) { rl.close(); return Buffer.from(line); }
  return Buffer.alloc(0);
}
async function readStdin() { const parts = []; for await (const c of process.stdin) parts.push(c); return Buffer.concat(parts); }

// Uploads a local file (or a buffer) to PATH. Small data goes in one write request. A bigger file is cut
// into content-defined chunks (cdc.mjs, the same cuts as the mount); one commit lists them as [key, size],
// the drive answers with the ones it lacks, only those go up (PAR at a time), and a second commit finishes.
// ifVersion makes it a safe write.
async function upload(c, path, src, ifVersion, mode) {
  const q = { path, ifVersion, mode };
  const cr = await c.crypt();
  if (cr) return uploadE2EE(c, cr, q, src);
  if (Buffer.isBuffer(src) && src.length <= SMALL) return c.json("write", q, { method: "POST", body: src });
  const size = Buffer.isBuffer(src) ? src.length : statSync(src).size;
  if (size <= SMALL) return c.json("write", q, { method: "POST", body: readFileSync(src) });
  const fh = Buffer.isBuffer(src) ? null : await open(src, "r");
  const read = async (off, len) => {
    if (!fh) return src.subarray(off, off + len);
    const b = Buffer.alloc(len);
    await fh.read(b, 0, len, off);
    return b;
  };
  try {
    const prefix = await c.chunkPrefix(), byKey = new Map();
    const chunks = (await split(read, size)).map((p) => { const k = `${prefix}/c/${p.hash}`; byKey.set(k, p); return [k, p.len]; });
    const commit = () => c.json("commit", q, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ size, chunks }) });
    let missing;
    try { return await commit(); } catch (e) { if (e.errno !== "EMISSING") throw e; missing = e.missing; }
    await pool(PAR, missing.length, async (i) => {
      const p = byKey.get(missing[i]);
      await c.json("chunk", { path }, { method: "PUT", body: await read(p.off, p.len) });
    });
    return await commit();
  } finally { await fh?.close(); }
}

// Upload to an end-to-end encrypted drive (cli/e2ee-client.mjs): a small file is sealed whole; a bigger one
// is cut with the drive's own chunking table, read from the file again only for the chunks the drive lacks.
async function uploadE2EE(c, cr, q, src) {
  const cl = encClient(c.io, cr, { drive: cr.drive });
  if (Buffer.isBuffer(src)) return cl.write(q.path, src, q);
  const size = statSync(src).size;
  if (size <= INLINE) return cl.write(q.path, readFileSync(src), q);
  const fh = await open(src, "r");
  try {
    const read = async (off, len) => { const b = Buffer.alloc(len); await fh.read(b, 0, len, off); return b; };
    const list = await split(read, size, cr.c.gear);
    return await cl.commitList(q, list, (p) => read(p.off, p.len));
  } finally { await fh.close(); }
}

// Downloads PATH to a local file (or stdout with "-"). Big files come down as 4 MB ranges, PAR at a
// time, written in place into a temporary file that is renamed when complete.
// sel picks an old version ({vid} or {version}); st is then that version's meta, as read already.
async function download(c, path, dest, sel = {}, st = null) {
  const cr = await c.crypt();
  if (cr) {
    if (sel.version || sel.vid) throw new Fail(EXIT.USAGE, "reading an old version of an encrypted file: revert to it first (remotessd revert)");
    // Chunk by chunk, in order, so a big file never has to fit in memory.
    const cl = encClient(c.io, cr, { drive: cr.drive });
    const s = await c.json("stat", { path });
    if (s.kind === "d") throw new Fail(EXIT.ERROR, `${path}: is a folder`);
    const tmp = dest === "-" ? null : join(dirname(dest), `.${basename(dest)}.remotessd-${randomBytes(8).toString("hex")}`);
    const fh = tmp ? await open(tmp, "wx") : null;
    const put = async (b) => { if (fh) await fh.write(b); else await new Promise((res) => (process.stdout.write(b) ? res() : process.stdout.once("drain", res))); };
    try {
      if (!s.chunks || !s.chunks.length) await put(Buffer.from(await cl.read(path, s)));
      else {
        let ahead = [];
        for (let i = 0; i < s.chunks.length; i++) {
          while (ahead.length < PAR && i + ahead.length < s.chunks.length) ahead.push(cl.readChunk(s.chunks[i + ahead.length][0]));
          await put(Buffer.from(await ahead.shift()));
        }
      }
      if (fh) { await fh.close(); renameSync(tmp, dest); }
    } catch (e) { if (fh) { await fh.close().catch(() => {}); try { unlinkSync(tmp); } catch {} } throw e; }
    return s;
  }
  st ||= await c.json("stat", { path });
  if (st.kind === "d") throw new Fail(EXIT.ERROR, `${path}: is a folder`);
  if (dest === "-" && st.size <= SMALL) {
    const r = await c.check(await c.call("read", { path, ...sel }), path);
    out(Buffer.from(await r.arrayBuffer())); return st;
  }
  // A random name, created exclusively: a name another user could guess would let them plant a link there.
  const tmp = dest === "-" ? null : join(dirname(dest), `.${basename(dest)}.remotessd-${randomBytes(8).toString("hex")}`);
  const fh = tmp ? await open(tmp, "wx") : null;
  const n = Math.max(1, Math.ceil(st.size / CHUNK));
  const done = new Map(); let next = 0; // for stdout: write parts in order
  try {
    await pool(PAR, n, async (i) => {
      const a = i * CHUNK, b = Math.min(st.size, a + CHUNK) - 1;
      const r = await c.check(await c.call("read", { path, ...sel }, st.size ? { headers: { range: `bytes=${a}-${b}` } } : {}), path);
      const md = JSON.parse(r.headers.get("x-meta") || "{}");
      if (md.version !== st.version) throw new Fail(EXIT.CONFLICT, `${path}: changed while copying (version ${st.version} -> ${md.version}); try again`);
      const buf = Buffer.from(await r.arrayBuffer());
      if (fh) await fh.write(buf, 0, buf.length, a);
      else { done.set(i, buf); while (done.has(next)) { out(done.get(next)); done.delete(next++); } }
    });
    if (fh) { await fh.close(); renameSync(tmp, dest); }
  } catch (e) { if (fh) { await fh.close().catch(() => {}); try { unlinkSync(tmp); } catch {} } throw e; }
  return st;
}

// cp -r: walks the source tree, creates the destination folders, then copies the files PAR at a time through
// upload() or download(). As with cp -r, an existing destination folder receives the tree under the source's name.
// A file that fails is recorded and the rest continue; the command exits 1 afterwards if any failed.
async function copyTree(c, up, src, dst, verbose) {
  const dirs = [], items = [], failed = [], sum = { files: 0, bytes: 0, skipped: 0 };
  const isDir = async (p) => { try { return (await c.json("stat", { path: p })).kind === "d"; } catch (e) { if (e.code === EXIT.NOTFOUND) return false; throw e; } };
  const join_ = (a, n) => (a === "/" ? "" : a) + "/" + n;
  const mkdirRemote = async (path) => {
    try { await c.json("mkdir", { path }, { method: "POST" }); }
    catch (e) {
      if (e.code === EXIT.NOTFOUND) { await mkdirRemote(dirname(path)); return mkdirRemote(path); }
      if (e.errno !== "EEXIST") throw e;
    }
  };
  let root = dst;
  if (up) {
    if (await isDir(dst)) root = join_(dst, basename(resolve(src)));
    const walk = (lp, rp) => {
      for (const n of readdirSync(lp)) {
        const l = join(lp, n), r = join_(rp, n), s = lstatSync(l);
        if (s.isDirectory()) { dirs.push(r); walk(l, r); }
        else if (s.isSymbolicLink()) items.push({ from: l, to: r, target: readlinkSync(l) });
        else if (s.isFile()) items.push({ from: l, to: r, size: s.size, mode: s.mode & 0o777 });
        else { sum.skipped++; process.stderr.write(`skipped ${l}: not a file, folder or symlink\n`); }
      }
    };
    dirs.push(root); walk(src, root);
  } else {
    if (existsSync(dst) && statSync(dst).isDirectory()) root = join(dst, basename(src));
    const walk = async (rp, lp) => {
      for (const e of (await listAll(c, rp)).entries) {
        const l = join(lp, basename(e.path));
        if (e.kind === "d") { dirs.push(l); await walk(e.path, l); }
        else if (e.kind === "l") items.push({ from: e.path, to: l, target: Buffer.from(e.data || "", "base64").toString() });
        else items.push({ from: e.path, to: l, size: e.size });
      }
    };
    dirs.push(root); await walk(src, root);
  }
  if (up) for (const d of dirs) await mkdirRemote(d);
  else for (const d of dirs) mkdirSync(d, { recursive: true });
  await pool(PAR, items.length, async (i) => {
    const it = items[i];
    try {
      if (it.target !== undefined) {
        if (!it.target) { sum.skipped++; process.stderr.write(`skipped ${it.from}: symlink target unknown\n`); return; }
        if (up) await c.json("symlink", { path: it.to, target: it.target }, { method: "POST" }); else symlinkSync(it.target, it.to);
      } else if (up) await upload(c, it.to, it.from, undefined, it.mode);
      else await download(c, it.from, it.to);
      sum.files++; sum.bytes += it.size || 0;
      if (verbose) process.stderr.write(`${it.from} -> ${it.to}${it.size != null ? ` (${it.size} bytes)` : ""}\n`);
    } catch (e) { failed.push(`${it.from}: ${e.message}`); }
  });
  process.stderr.write(`${sum.files} files, ${sum.bytes} bytes, ${sum.skipped} skipped, ${failed.length} failed\n`);
  if (failed.length) throw new Fail(EXIT.ERROR, `failed:\n  ${failed.join("\n  ")}`);
}

// Reads a whole file of an end-to-end encrypted drive, opened and checked on this device.
async function readE2EE(c, cr, path) {
  const cl = encClient(c.io, cr, { drive: cr.drive });
  const st = await c.json("stat", { path });
  if (st.kind === "d") return { st, data: Buffer.alloc(0) };
  return { st, data: Buffer.from(await cl.read(path, st)) };
}

// ---------- commands ----------
const cmds = {
  async clone(argv, c) {
    const { opts, pos } = parseArgs(argv, { ref: "value", depth: "value", "token-stdin": "bool", "no-wait": "bool", json: "bool" });
    need(pos, 1, "clone URL [PATH] [--ref REF] [--depth N] [--token-stdin] [--no-wait] [--json]");
    const url = pos[0];
    const name = (url.replace(/\/+$/, "").split("/").pop() || "repo").replace(/\.git$/, "");
    const body = { url, path: rpath(pos[1] || "/" + name), ref: opts.ref, depth: opts.depth != null ? Number(opts.depth) : undefined };
    if (opts["token-stdin"]) body.token = (await readStdin()).toString().trim();
    if (await c.crypt()) return cloneLocal(c, body, opts);
    let j = await c.json("clone", {}, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }, body.path);
    const t0 = Date.now();
    if (!opts["no-wait"]) {
      const tty = process.stderr.isTTY;
      while (j.state !== "done" && j.state !== "failed") {
        await new Promise((r) => setTimeout(r, 1500));
        j = await c.json("clone", { job: j.job }, {}, body.path);
        const what = j.phase === "downloading" ? `${((j.received || 0) / 1e6).toFixed(1)} MB`
          : j.phase === "indexing" ? `${j.objectsDone || 0}/${j.objects || "?"} objects` : j.files ? `${j.filesDone || 0}/${j.files} files` : "";
        const msg = `${j.state} ${j.phase || ""} ${what} ${((Date.now() - t0) / 1000).toFixed(0)}s`;
        if (tty) process.stderr.write(`\r\x1b[K${msg}`); else if (!opts.json) process.stderr.write(msg + "\n");
      }
      if (tty) process.stderr.write("\r\x1b[K");
    }
    if (opts.json) out(JSON.stringify(j, null, 2) + "\n");
    else if (j.state === "done") out(`cloned ${url} into ${j.path}: ${j.files} files in ${(j.ms / 1000).toFixed(1)}s (${j.ops} operations)\n`);
    else if (j.state !== "failed") out(`clone job ${j.job} started: remotessd clone-status ${j.job}\n`);
    if (j.state === "failed") throw new Fail(EXIT.ERROR, `clone failed: ${j.error}`);
  },
  async "clone-status"(argv, c) {
    const { opts, pos } = parseArgs(argv, { json: "bool" });
    const j = await c.json("clone", pos[0] ? { job: pos[0] } : {}, {}, pos[0] || "clone jobs");
    if (opts.json || !pos[0]) return out(JSON.stringify(j, null, 2) + "\n");
    out(`${j.state} ${j.phase || ""} ${j.filesDone || 0}/${j.files || "?"} files ${j.error ? "error: " + j.error : ""}\n`);
  },
  async login(argv) {
    const { opts } = parseArgs(argv, { url: "value", drive: "value", key: "value" });
    const cur = loadCfg();
    const cfg = { url: (opts.url || cur.url).replace(/\/+$/, ""), drive: opts.drive || cur.drive, key: opts.key || "" };
    if (!cfg.key) {
      if (process.stdin.isTTY) process.stderr.write(`Create a key in the web app under Agent keys (${cfg.url}/keys), then paste it here and press Enter: `);
      cfg.key = (await readKey()).toString().trim().split("\n")[0].trim();
    }
    if (!cfg.key) throw new Fail(EXIT.USAGE, `no key given. Create one in the web app under Agent keys (${cfg.url}/keys), then run "remotessd login" and paste it`);
    await client(cfg).json("stat", { path: "/" }, {}, "/");
    mkdirSync(cfgDir, { recursive: true, mode: 0o700 });
    writeFileSync(cfgFile, JSON.stringify(cfg, null, 2) + "\n", { mode: 0o600 });
    chmodSync(cfgFile, 0o600);
    process.stderr.write(`Key works. Saved to ${cfgFile}\n`);
  },
  async ls(argv, c) {
    const { opts, pos } = parseArgs(argv, { l: "bool", json: "bool", alias: { long: "l" } });
    const path = rpath(pos[0]);
    let b;
    try { b = await listAll(c, path); }
    catch (e) { if (e.code !== EXIT.ERROR) throw e; const s = await c.json("stat", { path }); b = { entries: [s] }; } // ls of a file
    const es = b.entries.map(({ data, chunks, ...e }) => e).sort((x, y) => x.path.localeCompare(y.path));
    if (opts.json) return out(JSON.stringify(es, null, 2) + "\n");
    for (const e of es) {
      const name = e.path === path ? basename(e.path) : e.path.slice(path === "/" ? 1 : path.length + 1);
      out(opts.l ? `${kindName[e.kind].padEnd(4)} ${String(e.size).padStart(12)} v${String(e.version).padEnd(5)} ${fmtTime(e.mtime)} ${name}${e.kind === "d" ? "/" : ""}\n`
        : `${name}${e.kind === "d" ? "/" : ""}\n`);
    }
  },
  async stat(argv, c) {
    const { opts, pos } = parseArgs(argv, { json: "bool" });
    need(pos, 1, "stat PATH");
    const { chunks, inline, hash, ...s } = await c.json("stat", { path: rpath(pos[0]) });
    if (opts.json) return out(JSON.stringify(s, null, 2) + "\n");
    out(`path: ${s.path}\nkind: ${kindName[s.kind]}\nsize: ${s.size}\nversion: ${s.version}\nmode: ${(s.mode & 0o7777).toString(8)}\nmodified: ${new Date(s.mtime).toISOString()}\n`);
  },
  async cat(argv, c) {
    const { opts, pos } = parseArgs(argv, { v: "bool", range: "value", version: "value", vid: "value", alias: { "with-version": "v" } });
    need(pos, 1, "cat [-v] [--range A-B] [--version N | --vid V] PATH");
    const path = rpath(pos[0]);
    for (const k of ["version", "vid"]) if (opts[k] != null && !/^\d+$/.test(opts[k])) throw new Fail(EXIT.USAGE, `--${k} takes a number`);
    const sel = { version: opts.version, vid: opts.vid };
    const cr = await c.crypt();
    if (cr) {
      if (opts.version || opts.vid) throw new Fail(EXIT.USAGE, "reading an old version of an encrypted file: revert to it first (remotessd revert)");
      if (!opts.range) { const st = await download(c, path, "-"); if (opts.v) process.stderr.write(`version ${st.version}\n`); return; }
      const { st, data } = await readE2EE(c, cr, path);
      if (st.kind === "d") throw new Fail(EXIT.ERROR, `${path}: is a folder`);
      if (opts.v) process.stderr.write(`version ${st.version}\n`);
      if (!/^\d*-\d*$/.test(opts.range)) throw new Fail(EXIT.USAGE, "--range is A-B, A- or -N (bytes, B included)");
      const [a, b] = opts.range.split("-");
      const from = a === "" ? Math.max(0, data.length - Number(b)) : Number(a), to = a === "" || b === "" ? data.length : Number(b) + 1;
      return out(data.subarray(from, to));
    }
    if (opts.range) {
      if (!/^\d*-\d*$/.test(opts.range)) throw new Fail(EXIT.USAGE, "--range is A-B, A- or -N (bytes, B included)");
      const r = await c.call("read", { path, ...sel }, { headers: { range: `bytes=${opts.range}` } });
      if (r.status === 416) return;
      await c.check(r, path);
      if (opts.v) process.stderr.write(`version ${JSON.parse(r.headers.get("x-meta")).version}\n`);
      return out(Buffer.from(await r.arrayBuffer()));
    }
    // One request (one consistent version) unless the file is big.
    const r = await c.check(await c.call("read", { path, ...sel }, { headers: { range: `bytes=0-${SMALL - 1}` } }), path);
    const md = JSON.parse(r.headers.get("x-meta"));
    if (md.kind === "d") throw new Fail(EXIT.ERROR, `${path}: is a folder`);
    if (md.size <= SMALL) {
      if (opts.v) process.stderr.write(`version ${md.version}\n`);
      return out(Buffer.from(await r.arrayBuffer()));
    }
    await r.body?.cancel();
    const st = await download(c, path, "-", sel, opts.version || opts.vid ? md : null);
    if (opts.v) process.stderr.write(`version ${st.version}\n`);
  },
  async cp(argv, c) {
    const { opts, pos } = parseArgs(argv, { r: "bool", v: "bool", alias: { R: "r" } });
    need(pos, 2, "cp [-r] [-v] SRC DST (prefix the drive path with a colon)");
    const [src, dst] = pos;
    const rs = src.startsWith(":"), rd = dst.startsWith(":");
    if (rs === rd) throw new Fail(EXIT.USAGE, "cp: exactly one side must be a drive path starting with a colon, e.g. :/docs/a.txt");
    if (rd) {
      let path = rpath(dst);
      if (src !== "-" && !existsSync(src)) throw new Fail(EXIT.NOTFOUND, `${src}: no such local file`);
      if (opts.r && statSync(src).isDirectory()) return copyTree(c, true, src, path, opts.v);
      if (dst.endsWith("/")) path = rpath(`${path}/${basename(src)}`);
      const m = await upload(c, path, src === "-" ? await readStdin() : src);
      process.stderr.write(`${path}: ${m.size} bytes, version ${m.version}\n`);
    } else {
      let dest = dst;
      if (opts.r && (await c.json("stat", { path: rpath(src) })).kind === "d") return copyTree(c, false, rpath(src), dst, opts.v);
      if (dst !== "-" && existsSync(dst) && statSync(dst).isDirectory()) dest = join(dst, basename(rpath(src)));
      await download(c, rpath(src), dest);
    }
  },
  async put(argv, c) {
    const { opts, pos } = parseArgs(argv, { "if-unchanged": "value", "if-absent": "bool", "if-version": "value" });
    need(pos, 1, "put PATH [FILE|-] [--if-unchanged VERSION | --if-absent]");
    const iv = opts["if-unchanged"] ?? opts["if-version"];
    if (iv != null && !/^\d+$/.test(iv)) throw new Fail(EXIT.USAGE, "--if-unchanged takes a version number");
    const ifVersion = opts["if-absent"] ? 0 : iv != null ? Number(iv) : undefined;
    const src = pos[1] && pos[1] !== "-" ? pos[1] : await readStdin();
    if (!Buffer.isBuffer(src) && !existsSync(src)) throw new Fail(EXIT.NOTFOUND, `${src}: no such local file`);
    const m = await upload(c, rpath(pos[0]), src, ifVersion);
    out(`version ${m.version}\n`);
  },
  async mv(argv, c) {
    const { pos } = parseArgs(argv, {});
    need(pos, 2, "mv SRC DST");
    await c.json("mv", { path: rpath(pos[0]), to: rpath(pos[1]) });
  },
  async rm(argv, c) {
    const { opts, pos } = parseArgs(argv, { r: "bool", f: "bool", alias: { recursive: "r", force: "f", rf: "r" } });
    need(pos, 1, "rm [-r] PATH");
    for (const p of pos) {
      const path = rpath(p);
      try {
        const r = await c.call("rm", { path });
        if (r.ok) continue;
        const b = await r.clone().json().catch(() => ({}));
        if (b.errno !== "EISDIR") await c.check(r, path);
        if (opts.r) await rmTree(c, path);
        else await c.json("rmdir", { path }, {}, path);
      } catch (e) { if (!(opts.f && e.code === EXIT.NOTFOUND)) throw e; }
    }
  },
  async mkdir(argv, c) {
    const { opts, pos } = parseArgs(argv, { p: "bool", alias: { parents: "p" } });
    need(pos, 1, "mkdir [-p] PATH");
    for (const p of pos) {
      const parts = rpath(p).split("/").filter(Boolean);
      for (let i = opts.p ? 1 : parts.length; i <= parts.length; i++) {
        const path = "/" + parts.slice(0, i).join("/");
        try { await c.json("mkdir", { path }); }
        catch (e) {
          if (!(opts.p && e.code === EXIT.CONFLICT)) throw e;
          if ((await c.json("stat", { path })).kind !== "d") throw new Fail(EXIT.CONFLICT, `${path}: exists and is not a folder`);
        }
      }
    }
  },
  async search(argv, c) {
    const { opts, pos } = parseArgs(argv, { path: "value", in: "value", regex: "bool", cursor: "value", limit: "value", json: "bool", deep: "bool" });
    need(pos, 1, "search [--regex] [--cursor CURSOR] [--path DIR] [--in name|content] [--limit N] QUERY");
    if (opts.in && !["name", "content", "both"].includes(opts.in)) throw new Fail(EXIT.USAGE, "--in is name, content or both");
    const cr = await c.crypt();
    // An encrypted drive whose key the server holds searches its encrypted index; in end-to-end mode, and
    // with --deep, the search runs here: names, and the content of small files (every file with --deep).
    const b = cr ? await driveSearch(encClient(c.io, cr, { drive: cr.drive }), pos.join(" "), { path: rpath(opts.path), regex: !!opts.regex, inWhat: opts.in === "both" ? undefined : opts.in, deep: !!opts.deep, cursor: opts.cursor, limit: opts.limit ? Number(opts.limit) : 100 })
      : await c.json("search", { q: pos.join(" "), path: rpath(opts.path), cursor: opts.cursor, regex: opts.regex ? "1" : undefined, in: opts.in === "both" ? undefined : opts.in, limit: opts.limit }, {}, "search");
    if (opts.json) return out(JSON.stringify(b, null, 2) + "\n");
    for (const x of b.results) {
      if (x.match === "name") out(`${x.path}${x.kind === "d" ? "/" : ""}\n`);
      else for (const l of x.lines) out(`${x.path}:${l.line}:${l.text}\n`);
    }
    if (b.cursor) process.stderr.write(`Continuation cursor: ${b.cursor}\n`);
    if (b.partialReasons?.length) process.stderr.write(`Partial coverage: ${b.partialReasons.join(", ")}\n`);
    if (!b.results.length && !b.truncated) process.exitCode = EXIT.NOTFOUND;
  },
  async versions(argv, c) {
    const { opts, pos } = parseArgs(argv, { json: "bool", limit: "value", before: "value" });
    need(pos, 1, "versions [--json] [--limit N] [--before VID] PATH");
    const b = await c.json("versions", { path: rpath(pos[0]), limit: opts.limit, before: opts.before });
    if (opts.json) return out(JSON.stringify(b, null, 2) + "\n");
    const who = (v) => v.byName || v.by || "-";
    const rows = [["VID", "VERSION", "SAVED (UTC)", "SIZE", "BY", "HOW"]];
    if (b.current) rows.push(["current", `v${b.current.version}`, fmtTime(b.current.saved ?? b.current.mtime), String(b.current.size), who(b.current), b.current.how || ""]);
    for (const v of b.versions) rows.push([String(v.vid), `v${v.version}`, fmtTime(v.saved), String(v.size), who(v), v.deleted ? "deleted" : v.how || ""]);
    const w = rows[0].map((_, i) => Math.max(...rows.map((r) => r[i].length)));
    for (const r of rows) out(r.map((x, i) => i === 3 ? x.padStart(w[i]) : x.padEnd(w[i])).join("  ").trimEnd() + "\n");
    if (b.next != null) process.stderr.write(`(older versions exist: --before ${b.next})\n`);
  },
  async revert(argv, c) {
    const { opts, pos } = parseArgs(argv, { "if-unchanged": "value" });
    need(pos, 2, "revert [--if-unchanged V] PATH VID");
    const iv = opts["if-unchanged"];
    if (!/^\d+$/.test(pos[1]) || (iv != null && !/^\d+$/.test(iv))) throw new Fail(EXIT.USAGE, "VID and --if-unchanged take numbers (see `remotessd versions PATH`)");
    const m = await c.json("revert", { path: rpath(pos[0]), vid: pos[1], ifVersion: iv }, { method: "POST" });
    out(`version ${m.version}\n`);
  },
  async undelete(argv, c) {
    const { pos } = parseArgs(argv, {});
    need(pos, 1, "undelete PATH");
    const m = await c.json("undelete", { path: rpath(pos[0]) }, { method: "POST" });
    out(`version ${m.version}\n`);
  },
  async deleted(argv, c) {
    const { opts, pos } = parseArgs(argv, { json: "bool", limit: "value" });
    const path = rpath(pos[0]);
    const b = await c.json("deleted", { path, limit: opts.limit });
    if (opts.json) return out(JSON.stringify(b.files, null, 2) + "\n");
    for (const f of b.files) out(`${fmtTime(f.deletedAt)} ${String(f.size).padStart(12)} ${(f.byName || f.by || "-").padEnd(16)} ${f.path}\n`);
  },
  async "empty-deleted"(argv, c) {
    const { pos } = parseArgs(argv, {});
    need(pos, 1, "empty-deleted PATH   (use / for every deleted file)");
    let removed = 0, freed = 0, b;
    do { b = await c.json("emptydeleted", { path: rpath(pos[0]) }, { method: "POST" }); removed += b.removed; freed += b.freed; } while (b.more);
    out(`removed ${removed} saved versions, freed ${freed} bytes\n`);
  },
  async restore(argv, c) {
    const { opts, pos } = parseArgs(argv, { at: "value", undo: "value", json: "bool" });
    if (pos.length || (opts.at == null) === (opts.undo == null)) throw new Fail(EXIT.USAGE, "usage: remotessd restore --at TIME | --undo BOOKMARK");
    let q;
    if (opts.at != null) {
      const t = /^\d+$/.test(opts.at) ? Number(opts.at) : Date.parse(opts.at);
      if (!Number.isFinite(t)) throw new Fail(EXIT.USAGE, `--at: not a time: ${opts.at} (use ISO 8601 such as 2026-12-01T09:30:00Z, or unix ms)`);
      q = { t };
    } else q = { bookmark: opts.undo };
    let b;
    try { b = await c.json("restore", q, { method: "POST" }); } catch (e) {
      if (e.code === EXIT.AUTH) throw new Fail(EXIT.AUTH, "restoring the whole drive needs a signed-in session key (run `remotessd login` with your own key); agent keys can only revert or undelete single files");
      throw e;
    }
    if (opts.json) return out(JSON.stringify(b, null, 2) + "\n");
    if (b.how === "bookmark") out("restored the drive to the bookmark\n");
    else if (b.how === "recorded") out(`restored the drive to ${fmtTime(b.at)} UTC, its last change at or before the time asked${b.exact ? "" : " (changes less than a second apart around that time were left out)"}\n`);
    else out("restored the drive to about that time (no exact restore point that early; Cloudflare's own estimate was used)\n");
    out(`undo with: remotessd restore --undo ${b.undo}\n`);
  },
  async watch(argv, c, cfg) {
    const { opts } = parseArgs(argv, { json: "bool" });
    if (typeof WebSocket !== "function") throw new Fail(EXIT.ERROR, `watch needs Node 22 or later (this is ${process.version})`);
    // Node's WebSocket can't send headers, so ask for a one-time ticket instead of putting the key in the URL.
    // Dev keys and servers without tickets fall back to ?key=.
    let q = `key=${encodeURIComponent(cfg.key)}`;
    if (/^rssd_/.test(cfg.key)) {
      let r;
      try { r = await fetch(`${cfg.url}/api/watch-ticket`, { method: "POST", headers: { authorization: `Bearer ${cfg.key}` } }); }
      catch (e) { throw new Fail(EXIT.NETWORK, `network error: ${e.cause?.code || e.message}`); }
      if (r.ok) q = `ticket=${encodeURIComponent((await r.json()).ticket)}`;
      else if (r.status === 401 || r.status === 403) throw new Fail(EXIT.AUTH, "key refused");
      else if (r.status === 429) throw new Fail(EXIT.QUOTA, "request limit reached");
      else if (r.status !== 404) throw new Fail(EXIT.NETWORK, `watch ticket: server error ${r.status}`);
    }
    const cr = await c.crypt();
    const u = `${cfg.url.replace(/^http/, "ws")}/d/${encodeURIComponent(driveOf(cfg))}/watch?${q}${cr ? `&e2ee=${cr.epoch}` : ""}`;
    await new Promise((res, rej) => {
      const ws = new WebSocket(u);
      const ping = setInterval(() => { try { ws.send("ping"); } catch {} }, 30000);
      ws.onopen = () => process.stderr.write("watching; Ctrl-C to stop\n");
      ws.onmessage = (m) => {
        if (m.data === "pong") return;
        const ev = JSON.parse(m.data);
        if (cr) {
          if (String(ev.path || "").startsWith(E2.REKEY_DIR)) return; // a re-key's copy in progress
          for (const k of ["path", "to"]) if (ev[k]) try { ev[k] = cr.c.decPath(ev[k]); } catch {}
        }
        out(opts.json ? JSON.stringify(ev) + "\n" : `${new Date(ev.t).toISOString()} ${ev.type} ${ev.path}${ev.to ? " -> " + ev.to : ""}${ev.version ? " v" + ev.version : ""}\n`);
      };
      ws.onerror = () => { clearInterval(ping); rej(new Fail(EXIT.NETWORK, "change feed connection failed")); };
      ws.onclose = () => { clearInterval(ping); res(); };
    });
  },
};

// The server can't clone into an encrypted drive, so git clones on this device into a temporary folder
// and every file goes up encrypted, with its mode and links kept; the temporary folder is then deleted.
async function cloneLocal(c, body, opts) {
  const { mkdtempSync, readdirSync, lstatSync, readlinkSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const tmp = mkdtempSync(join(tmpdir(), "remotessd-clone-"));
  try {
    let url = body.url;
    if (body.token) { const u = new URL(url); u.username = "x-access-token"; u.password = body.token; url = u.toString(); }
    const args = ["clone", "--quiet", ...(body.depth === 0 ? [] : ["--depth", String(body.depth ?? 1)]), ...(body.ref ? ["--branch", body.ref] : []), url, join(tmp, "repo")];
    const g = spawnSync("git", args, { stdio: ["ignore", "inherit", "pipe"], env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } });
    if (g.error) throw new Fail(EXIT.ERROR, "clone into an encrypted drive needs git on this computer");
    if (g.status !== 0) throw new Fail(EXIT.ERROR, `git clone failed: ${(g.stderr || "").toString().replaceAll(body.token || "\0", "***").trim()}`);
    const t0 = Date.now(), dirs = [], files = [];
    const walk = (local, remote) => {
      for (const n of readdirSync(local)) {
        const lp = join(local, n), rp = `${remote}/${n}`, s = lstatSync(lp);
        if (s.isDirectory()) { dirs.push(rp); walk(lp, rp); } else files.push({ lp, rp, s });
      }
    };
    const parts = body.path.split("/").filter(Boolean);
    for (let i = 1; i <= parts.length; i++) dirs.push("/" + parts.slice(0, i).join("/")); // the folder and its parents
    walk(join(tmp, "repo"), body.path);
    for (const d of dirs) { try { await c.json("mkdir", { path: d }, { method: "POST" }); } catch (e) { if (e.errno !== "EEXIST" && e.code !== EXIT.CONFLICT) throw e; } }
    let done = 0;
    await pool(PAR, files.length, async (i) => {
      const f = files[i];
      if (f.s.isSymbolicLink()) await c.json("symlink", { path: f.rp, target: readlinkSync(f.lp) }, { method: "POST" });
      else if (f.s.isFile()) await upload(c, f.rp, f.lp, undefined, f.s.mode & 0o777);
      if (process.stderr.isTTY) process.stderr.write(`\r\x1b[K${++done}/${files.length} files`);
    });
    if (process.stderr.isTTY) process.stderr.write("\r\x1b[K");
    const j = { state: "done", path: body.path, files: files.length, ms: Date.now() - t0, local: true };
    if (opts.json) out(JSON.stringify(j, null, 2) + "\n");
    else out(`cloned ${body.url} into ${body.path} on this computer and uploaded ${files.length} files encrypted in ${(j.ms / 1000).toFixed(1)}s\n`);
  } finally { rmSync(tmp, { recursive: true, force: true }); }
}

// ---------- end-to-end encryption ----------
const writeKeyFile = (f, seed) => { mkdirSync(dirname(f), { recursive: true, mode: 0o700 }); writeFileSync(f, E2.keyFileText(seed), { mode: 0o600, flag: "wx" }); chmodSync(f, 0o600); };
const hostLabel = () => `${process.env.USER || "user"} on ${process.env.HOSTNAME || (spawnSync("hostname").stdout || "").toString().trim() || "this computer"}`;
cmds.e2ee = async function (argv, c) {
  const { opts, pos } = parseArgs(argv, { label: "value", json: "bool", "recovery-stdin": "bool", "no-rekey": "bool", "end-to-end": "bool" });
  let sub = pos[0];
  const drive = await c.chunkPrefix(), f = e2eeFile(drive);
  const label = opts.label || hostLabel();
  if (sub === "init") {
    if (existsSync(f)) throw new Fail(EXIT.CONFLICT, `${f} already exists; this device already has a key for the drive`);
    const seed = E2.newSeed(), rseed = E2.newSeed(), dk = E2.newDriveKey();
    const dev = E2.keyFromSeed(seed), rec = E2.keyFromSeed(rseed);
    // New drives start encrypted, with remoteSSD holding the key. Then this device and a recovery kit get
    // their own copies from it, and --end-to-end goes on to remove remoteSSD's copy.
    const st0 = await c.api("GET", "/api/e2ee");
    if (st0.enabled) {
      if (!st0.server || !st0.server.holds) throw new Fail(EXIT.CONFLICT, "this drive is in end-to-end mode; ask for access with `remotessd e2ee link` and approve it on a device that has the key");
      await c.api("POST", "/api/e2ee/grant", { recipients: [{ fp: dev.fp, pk: E2.b64.enc(dev.pk), label, self: true }, { fp: rec.fp, pk: E2.b64.enc(rec.pk), label: "recovery kit" }] });
      writeKeyFile(f, seed);
      out(`This drive is encrypted with post-quantum encryption (AES-256 for files, ML-KEM-768 with X25519 for every key exchange).\n` +
        `This device now has its own key: ${f}\n\nRecovery kit (write it down and keep it offline; it is the only way back in if every device is lost):\n\n    ${E2.recoveryText(rseed)}\n\n` +
        (opts["end-to-end"] ? "" : `remoteSSD holds a copy of the key, so the web app, AI connectors and the Python SDK work without a key of their own.\n` +
          `For end-to-end mode, where only your devices can read the files, run: remotessd e2ee end-to-end\n`));
      if (!opts["end-to-end"]) return;
      sub = "end-to-end";
    } else {
      const envelopes = [
        { fp: dev.fp, pk: E2.b64.enc(dev.pk), label, self: true, envelope: E2.sealEnvelope(dk, dev.pk, drive) },
        { fp: rec.fp, pk: E2.b64.enc(rec.pk), label: "recovery kit", envelope: E2.sealEnvelope(dk, rec.pk, drive) }];
      // By default remoteSSD also holds a copy of the drive key, so the web app, AI connectors (the remote MCP
      // server), the Python SDK and download links work. --end-to-end leaves it out.
      const srv = opts["end-to-end"] ? null : await serverRecipient(c);
      if (srv) envelopes.push({ fp: srv.fp, pk: srv.pk, label: SERVER_LABEL, envelope: E2.sealEnvelope(dk, E2.b64.dec(srv.pk), drive) });
      await c.api("POST", "/api/e2ee/enable", { envelopes });
      writeKeyFile(f, seed);
      out(`This drive is now encrypted with post-quantum encryption (AES-256 for files, ML-KEM-768 with X25519 for every key exchange).\n` +
        `This device's key: ${f}\n\nRecovery kit (write it down and keep it offline; it is the only way back in if every device is lost):\n\n    ${E2.recoveryText(rseed)}\n\n` +
        (srv ? `remoteSSD holds a copy of the key, so the web app, AI connectors and the Python SDK work without a key of their own.\n` +
          `For end-to-end mode, where only your devices can read the files, run: remotessd e2ee end-to-end\n`
          : `End-to-end mode: only your devices can read the files; remoteSSD can't read or reset this. The web app needs a device key, and AI connectors can't read the drive.\n`));
      return;
    }
  }
  if (sub === "link") {
    if (!existsSync(f)) writeKeyFile(f, E2.newSeed());
    const dev = E2.parseKeyFile(readFileSync(f, "utf8"));
    const st = await c.api("GET", `/api/e2ee?fp=${dev.fp}`);
    if (!st.enabled) throw new Fail(EXIT.ERROR, "this drive isn't encrypted; run `remotessd e2ee init` to turn it on");
    if (st.envelope) return out("This device is already approved for the drive.\n");
    await c.api("POST", "/api/e2ee/requests", { fp: dev.fp, pk: E2.b64.enc(dev.pk), label });
    out(`Asked the drive for access as "${label}". On a device that already has the key, run:\n\n    remotessd e2ee approve ${E2.linkCode(dev.fp)}\n\nThen run this command again to check. The request lasts 24 hours.\n`);
    return;
  }
  if (sub === "approve") {
    need(pos, 2, "e2ee approve CODE");
    const cr = await c.crypt();
    if (!cr) throw new Fail(EXIT.ERROR, "this drive isn't encrypted");
    const want = pos[1].toUpperCase().replace(/[^0-9A-F]/g, "");
    const { requests } = await c.api("GET", "/api/e2ee/requests");
    const m = requests.filter((r) => { const pk = E2.b64.dec(r.pk); return E2.fingerprint(pk) === r.fp && r.fp.toUpperCase().startsWith(want) && want.length >= 20; });
    if (m.length !== 1) throw new Fail(EXIT.NOTFOUND, "no request matches that code (check it on the new device, or ask it to run `remotessd e2ee link` again)");
    const pk = E2.b64.dec(m[0].pk);
    await c.api("PUT", "/api/e2ee/envelopes", { fp: m[0].fp, pk: m[0].pk, label: m[0].label || "device", envelope: E2.sealEnvelope(cr.dk, pk, cr.drive) });
    out(`Approved "${m[0].label || m[0].fp}". It can open the drive now.\n`);
    return;
  }
  if (sub === "recover") {
    if (existsSync(f)) throw new Fail(EXIT.CONFLICT, `${f} already exists`);
    if (process.stdin.isTTY) process.stderr.write("Type the recovery kit and press Enter: ");
    const rec = E2.parseRecovery((await readKey()).toString());
    const st = await c.api("GET", `/api/e2ee?fp=${rec.fp}`);
    if (!st.envelope) throw new Fail(EXIT.AUTH, "that recovery kit doesn't belong to this drive");
    const dk = E2.openEnvelope(rec, st.envelope, drive);
    const seed = E2.newSeed(), dev = E2.keyFromSeed(seed);
    await c.api("PUT", "/api/e2ee/envelopes", { fp: dev.fp, pk: E2.b64.enc(dev.pk), label, self: true, envelope: E2.sealEnvelope(dk, dev.pk, drive) });
    writeKeyFile(f, seed);
    out(`This device has the drive key again (${f}).\n`);
    return;
  }
  if (sub === "remove") {
    need(pos, 2, "e2ee remove CODE|LABEL [--no-rekey]");
    const dev = existsSync(f) ? E2.parseKeyFile(readFileSync(f, "utf8")) : null;
    if (!dev) throw new Fail(EXIT.AUTH, "this device has no key for the drive");
    const st = await c.api("GET", `/api/e2ee?fp=${dev.fp}`);
    const want = pos.slice(1).join(" "), hexWant = want.toUpperCase().replace(/[^0-9A-F]/g, "");
    const m = (st.recipients || []).filter((r) => r.label === want || (hexWant.length >= 8 && r.fp.toUpperCase().startsWith(hexWant)));
    if (m.length !== 1) throw new Fail(EXIT.NOTFOUND, m.length ? "that matches more than one key; give more of its code" : "no key matches; see remotessd e2ee status");
    if (m[0].fp === dev.fp) throw new Fail(EXIT.USAGE, "that is this device; remove it from another device");
    const r = await c.api("DELETE", `/api/e2ee/envelopes/${m[0].fp}`);
    out(`Removed "${m[0].label || m[0].fp}"${r.revoked ? " and turned off its access key" : ""}.\n`);
    if (opts["no-rekey"]) return out("The drive key is unchanged: run `remotessd e2ee rekey` so that key can't read anything it gets hold of later.\n");
    sub = "rekey";
  }
  // end-to-end: remove remoteSSD's copy of the key and re-key, so only the devices that hold a key can read.
  // server-copy: give remoteSSD a copy again (from this device's key).
  if (sub === "end-to-end") {
    const dev = existsSync(f) ? E2.parseKeyFile(readFileSync(f, "utf8")) : null;
    if (!dev) throw new Fail(EXIT.AUTH, "this device has no key for the drive");
    const st = await c.api("GET", `/api/e2ee?fp=${dev.fp}`);
    if (!st.server || !st.server.holds) return out("The drive is already in end-to-end mode: remoteSSD holds no copy of its key.\n");
    await c.api("DELETE", `/api/e2ee/envelopes/${st.server.fp}`);
    out("Removed remoteSSD's copy of the key. Re-keying so that copy can't open anything.\n");
    sub = "rekey";
  }
  if (sub === "server-copy") {
    const cr = await c.crypt();
    if (!cr) throw new Fail(EXIT.AUTH, "this device has no key for the drive");
    const st = await c.api("GET", `/api/e2ee?fp=${cr.dev.fp}`);
    if (!st.server) throw new Fail(EXIT.ERROR, "this server can't hold drive keys");
    if (st.server.holds) return out("remoteSSD already holds a copy of the key.\n");
    await c.api("PUT", "/api/e2ee/envelopes", { fp: st.server.fp, pk: st.server.pk, label: SERVER_LABEL, envelope: E2.sealEnvelope(cr.dk, E2.b64.dec(st.server.pk), drive) });
    return out("remoteSSD now holds a copy of the key: the web app, AI connectors and the Python SDK work again. The drive is no longer end-to-end.\n");
  }
  if (sub === "rekey") {
    const dev = existsSync(f) ? E2.parseKeyFile(readFileSync(f, "utf8")) : null;
    if (!dev) throw new Fail(EXIT.AUTH, "this device has no key for the drive");
    out("Re-encrypting every file with a new drive key. Other devices can read but not write until this finishes; if it stops, run `remotessd e2ee rekey` again to continue.\n");
    const fin = await rekeyDrive(c.io, { dev, drive, log: (t) => process.stderr.write(t + "\n") });
    return out(`Done: the drive uses key ${fin.epoch}, and ${fin.recipients.length} keys can open it.\n`);
  }
  if (sub === "status" || !sub) {
    const dev = existsSync(f) ? E2.parseKeyFile(readFileSync(f, "utf8")) : null;
    const st = await c.api("GET", `/api/e2ee?fp=${dev ? dev.fp : ""}`);
    const holds = !!(st.server && st.server.holds);
    if (opts.json) return out(JSON.stringify({ enabled: st.enabled, epoch: st.epoch, endToEnd: st.enabled && !holds, serverHoldsKey: holds, thisDevice: dev ? { fp: dev.fp, approved: !!st.envelope } : null, recipients: st.recipients }, null, 2) + "\n");
    if (!st.enabled) return out("This drive isn't encrypted.\n");
    out(`Encrypted (key ${st.epoch}), ${holds ? "remoteSSD holds a copy of the key (end-to-end mode is off; turn it on with remotessd e2ee end-to-end)" : "end-to-end mode: only your devices hold the key"}. This device: ${!dev ? "no key (run remotessd e2ee link)" : st.envelope ? "approved" : "waiting for approval"}\n`);
    if (st.rekey) out(`A re-key to key ${st.rekey.epoch} is running (${st.rekey.phase}); writes wait until it finishes. Continue it with remotessd e2ee rekey.\n`);
    out("Keys that can open the drive (remove one with remotessd e2ee remove CODE):\n");
    for (const r of st.recipients || []) out(`  ${E2.linkCode(r.fp)}  ${r.label || ""}${dev && r.fp === dev.fp ? "  (this device)" : ""}\n`);
    return;
  }
  throw new Fail(EXIT.USAGE, "usage: remotessd e2ee init [--end-to-end] | link | approve CODE | remove CODE | rekey | recover | end-to-end | server-copy | status");
};

// remoteSSD's own key for encrypted drives, from the drive's status; null when the server can't hold keys.
const SERVER_LABEL = "remoteSSD (for web apps and AI connectors)";
async function serverRecipient(c) {
  const st = await c.api("GET", "/api/e2ee");
  const s = st.server;
  if (!s || !s.pk) return null;
  if (E2.fingerprint(E2.b64.dec(s.pk)) !== s.fp) throw new Fail(EXIT.ERROR, "the server's key doesn't match its fingerprint");
  return s;
}

async function rmTree(c, dir) {
  while ((await c.json("rmtree", { path: dir }, { method: "POST" })).more);
}

// A folder comes in pages of 1000 entries.
async function listAll(c, path) {
  let b = await c.json("list", { path, limit: 1000 });
  const entries = b.entries;
  while (b.next) { b = await c.json("list", { path, limit: 1000, cursor: b.next }); entries.push(...b.entries); }
  return { ...b, entries };
}

// ---------- mount (Linux, through the native remotessd-mount client) ----------
const UNIT = "remotessd-mount.service";
const cacheBase = () => join(process.env.XDG_CACHE_HOME || join(homedir(), ".cache"), "remotessd");
// The desktop app uses the same cache folder per drive, so either one sees the other's mount and status.
function mountPaths(cfg, dir) {
  const drive = driveOf(cfg);
  return { drive, dir: resolve(dir || join(homedir(), "remoteSSD")), cache: join(cacheBase(), `mount-${drive}`), log: join(cacheBase(), `mount-${drive}.log`) };
}
const unescapeMnt = (s) => s.replace(/\\([0-7]{3})/g, (_, o) => String.fromCharCode(parseInt(o, 8)));
function isMounted(dir) {
  try { return readFileSync("/proc/self/mountinfo", "utf8").split("\n").some((l) => unescapeMnt(l.split(" ")[4] || "") === dir); } catch { return false; }
}
function which(name) {
  for (const d of (process.env.PATH || "").split(delimiter).concat(process.env.REMOTESSD_INSTALL_DIR || [], join(homedir(), ".local/bin"), "/usr/local/bin")) {
    if (!d) continue;
    try { accessSync(join(d, name), FS.X_OK); return join(d, name); } catch {}
  }
  return null;
}
const run = (cmd, args, opts = {}) => spawnSync(cmd, args, { encoding: "utf8", ...opts });
const systemctl = (...a) => run("systemctl", ["--user", ...a]);

// A mount whose program died leaves the folder answering "Transport endpoint is not connected".
function clearStale(dir) {
  if (!isMounted(dir)) return;
  try { statSync(dir); } catch (e) { if (e.code === "ENOTCONN" || e.code === "EIO") run(which("fusermount3") || "fusermount3", ["-uz", dir]); }
}

// Finds remotessd-mount, or downloads it from the release host and checks it against SHA256SUMS
// (the same steps as install.sh).
async function mountBin(cfg) {
  const env = process.env.REMOTESSD_MOUNT_BIN;
  if (env) { if (!existsSync(env)) throw new Fail(EXIT.USAGE, `REMOTESSD_MOUNT_BIN: ${env} not found`); return env; }
  const found = which("remotessd-mount");
  if (found) return found;
  const arch = { x64: "amd64", arm64: "arm64" }[process.arch];
  if (!arch) throw new Fail(EXIT.ERROR, `no remotessd-mount build for ${process.arch}`);
  const base = (process.env.REMOTESSD_RELEASES || `${cfg.url}/releases`).replace(/\/+$/, "");
  // https only (plain http just to this computer, for a local test host), redirects included.
  const okUrl = (u) => { try { const x = new URL(u); return x.protocol === "https:" || (x.protocol === "http:" && ["127.0.0.1", "localhost"].includes(x.hostname)); } catch { return false; } };
  if (!okUrl(base)) throw new Fail(EXIT.USAGE, `REMOTESSD_RELEASES must be an https:// URL`);
  const get = async (u) => {
    let r;
    try { r = await fetch(u); } catch (e) { throw new Fail(EXIT.NETWORK, `${u}: ${e.cause?.code || e.message}`); }
    if (!okUrl(r.url)) throw new Fail(EXIT.NETWORK, `${u}: redirected to ${r.url}, which isn't https`);
    if (!r.ok) throw new Fail(EXIT.NETWORK, `${u}: HTTP ${r.status}`);
    return Buffer.from(await r.arrayBuffer());
  };
  const key = { key: Buffer.from(process.env.REMOTESSD_RELEASE_KEY || RELEASE_KEY, "base64"), format: "der", type: "spki" };
  const signedBy = (rel, data, sig) => { try { return verifySig(null, Buffer.concat([Buffer.from(`remotessd-release ${rel}\n`), data]), key, Buffer.from(sig.toString().trim(), "base64")); } catch { return false; } };
  let version = process.env.REMOTESSD_VERSION;
  if (!version) {
    const [latest, lsig] = await Promise.all([get(`${base}/mount/latest`), get(`${base}/mount/latest.sig`)]);
    if (!signedBy("mount/latest", latest, lsig)) throw new Fail(EXIT.ERROR, "mount/latest is not signed by the remoteSSD release key; not installed");
    version = latest.toString().trim();
  }
  if (!/^[0-9A-Za-z.+-]+$/.test(version)) throw new Fail(EXIT.ERROR, `bad version "${version}" from ${base}`);
  const file = `remotessd-mount-linux-${arch}`;
  process.stderr.write(`installing remotessd-mount ${version} from ${base}\n`);
  const [bin, sums, sig] = await Promise.all([get(`${base}/mount/${version}/${file}`), get(`${base}/mount/${version}/SHA256SUMS`),
    get(`${base}/mount/${version}/SHA256SUMS.sig`)]);
  if (!signedBy(`mount/${version}/SHA256SUMS`, sums, sig)) throw new Fail(EXIT.ERROR, `SHA256SUMS for ${version} is not signed by the remoteSSD release key; not installed`);
  const want = sums.toString().split("\n").map((l) => l.trim().split(/\s+\*?/)).find((x) => x[1] === file)?.[0];
  const got = createHash("sha256").update(bin).digest("hex");
  if (!want || want !== got) throw new Fail(EXIT.ERROR, `checksum mismatch for ${file}; not installed`);
  const dir = process.env.REMOTESSD_INSTALL_DIR || (process.getuid?.() === 0 ? "/usr/local/bin" : join(homedir(), ".local/bin"));
  mkdirSync(dir, { recursive: true });
  const dest = join(dir, "remotessd-mount");
  const tmp = `${dest}.${randomBytes(8).toString("hex")}.new`;
  writeFileSync(tmp, bin, { mode: 0o755, flag: "wx" });
  renameSync(tmp, dest);
  process.stderr.write(`installed ${dest}\n`);
  return dest;
}

function fuseCheck() {
  if (process.platform !== "linux") throw new Fail(EXIT.USAGE, "mount runs on Linux; on a Mac, use the remoteSSD desktop app");
  if (!which("fusermount3") || !existsSync("/dev/fuse"))
    throw new Fail(EXIT.ERROR, "FUSE 3 is missing: install the fuse3 package (e.g. sudo apt-get install fuse3) and make sure /dev/fuse exists");
}

const unitActive = () => systemctl("is-active", "--quiet", UNIT).status === 0;
function unitFile(cfg, p) {
  const q = (s) => `"${String(s).replace(/(["\\])/g, "\\$1")}"`;
  const env = ["REMOTESSD_CONFIG_DIR", "REMOTESSD_URL", "REMOTESSD_DRIVE", "REMOTESSD_MOUNT_BIN", "REMOTESSD_RELEASES", "XDG_CACHE_HOME"]
    .filter((k) => process.env[k]).map((k) => `Environment=${q(`${k}=${process.env[k]}`)}\n`).join("");
  return `[Unit]
Description=remoteSSD drive at ${p.dir}
Wants=network-online.target
After=network-online.target

[Service]
Type=simple
${env}ExecStart=${q(process.execPath)} ${q(fileURLToPath(import.meta.url))} mount --foreground ${q(p.dir)}
ExecStopPost=-${q(which("fusermount3") || "/usr/bin/fusermount3")} -uz ${q(p.dir)}
# Stopping signals only the CLI, which passes it on; the mount then uploads what is pending (up to its
# -drain-timeout of 2 minutes) before it exits.
KillMode=mixed
TimeoutStopSec=150
Restart=on-failure
RestartSec=5

[Install]
WantedBy=default.target
`;
}

// Waits for a mount process to exit after its folder was unmounted; it uploads pending changes first.
async function waitExit(pid, cache) {
  const t0 = Date.now();
  let said = false;
  while (pid && Date.now() - t0 < 150_000) {
    try { process.kill(pid, 0); } catch { return true; }
    if (!said && Date.now() - t0 > 1000) {
      let st = {};
      try { st = JSON.parse(readFileSync(join(cache, "status.json"), "utf8")); } catch {}
      process.stderr.write(`uploading ${st.pending ?? "pending"} changes before stopping...\n`);
      said = true;
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  return !pid;
}
const mountPid = (cache) => Number((() => { try { return readFileSync(join(cache, "lock"), "utf8").trim(); } catch { return ""; } })()) || 0;

const mountCmds = {
  async mount(argv, cfg) {
    const { opts, pos } = parseArgs(argv, { foreground: "bool", enable: "bool", disable: "bool", status: "bool" });
    if (opts.disable) {
      systemctl("disable", "--now", UNIT);
      const f = join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "systemd/user", UNIT);
      try { unlinkSync(f); } catch {}
      systemctl("daemon-reload");
      return void process.stderr.write("the drive is no longer mounted at login\n");
    }
    if (!cfg.key) throw new Fail(EXIT.USAGE, "not logged in: run `remotessd login` first");
    const p = mountPaths(cfg, pos[0]);
    if (opts.status) {
      // Never downloads anything: with no mount there is nothing to ask, and a mounted drive has its program.
      const bin = process.env.REMOTESSD_MOUNT_BIN || which("remotessd-mount");
      const pid = mountPid(p.cache), alive = pid > 0 && (() => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === "EPERM"; } })();
      if (!isMounted(p.dir) && !alive) { out(`not mounted (${p.dir})\n`); process.exitCode = EXIT.NOTFOUND; return; }
      if (!bin) { out(`mounted at ${p.dir}\n`); return; }
      const r = run(bin, ["-status", "-cache", p.cache], { stdio: "inherit" });
      process.exitCode = r.status ?? EXIT.ERROR; return;
    }
    fuseCheck();
    const bin = await mountBin(cfg);
    if (opts.enable) {
      if (isMounted(p.dir) && !unitActive()) await mountCmds.unmount([p.dir], cfg);
      const dir = join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "systemd/user");
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, UNIT), unitFile(cfg, p));
      for (const a of [["daemon-reload"], ["enable", UNIT], ["restart", UNIT]]) {
        const r = systemctl(...a);
        if (r.status !== 0) throw new Fail(EXIT.ERROR, `systemctl --user ${a.join(" ")}: ${(r.stderr || r.error?.message || "").trim()}`);
      }
      for (let i = 0; i < 60 && !isMounted(p.dir); i++) await new Promise((r) => setTimeout(r, 250));
      if (!isMounted(p.dir)) throw new Fail(EXIT.ERROR, `the service started but ${p.dir} is not mounted; see: journalctl --user -u ${UNIT}`);
      process.stderr.write(`mounted ${p.dir}; it will be mounted again at every login (systemd user service ${UNIT}).\n`);
      if (!/Linger=yes/.test(run("loginctl", ["show-user", String(process.getuid?.() ?? ""), "-p", "Linger"]).stdout || ""))
        process.stderr.write(`to mount it at boot, before you log in: loginctl enable-linger\n`);
      return;
    }
    clearStale(p.dir);
    if (isMounted(p.dir)) return void process.stderr.write(`${p.dir} is already mounted\n`);
    mkdirSync(p.dir, { recursive: true });
    mkdirSync(p.cache, { recursive: true, mode: 0o700 });
    const args = ["-drive", driveOf(cfg), "-mount", p.dir, "-cache", p.cache];
    const env = { ...process.env, DRIVE_URL: cfg.url, DRIVE_KEY: cfg.key };
    // This device's key file, when it has one. A failed lookup mounts without it: a drive whose key
    // remoteSSD holds works either way, and the mount itself reports an end-to-end drive it can't open.
    try { if (await c.crypt()) env.DRIVE_E2EE_KEY_FILE = e2eeFile(await c.chunkPrefix()); } catch {}
    if (opts.foreground) {
      const child = spawn(bin, args, { env, stdio: "inherit" });
      for (const s of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(s, () => child.kill("SIGTERM"));
      const code = await new Promise((r) => child.on("exit", (c, sig) => r(c ?? (sig ? 1 : 0))));
      process.exitCode = code; return;
    }
    const log = openSync(p.log, "a", 0o600);
    const child = spawn(bin, args, { env, stdio: ["ignore", log, log], detached: true });
    closeSync(log);
    let exited = null;
    child.on("exit", (c) => { exited = c ?? 1; });
    child.unref();
    for (let i = 0; i < 80 && exited == null && !isMounted(p.dir); i++) await new Promise((r) => setTimeout(r, 250));
    if (!isMounted(p.dir)) {
      const tail = (() => { try { return readFileSync(p.log, "utf8").trim().split("\n").slice(-5).join("\n"); } catch { return ""; } })();
      throw new Fail(EXIT.ERROR, `mount failed${tail ? ":\n" + tail : ""}\n(log: ${p.log})`);
    }
    process.stderr.write(`mounted ${p.dir} (log: ${p.log}). Unmount with: remotessd unmount\n`);
  },
  async unmount(argv, cfg) {
    const { pos } = parseArgs(argv, {});
    const p = mountPaths(cfg, pos[0]);
    if (unitActive() && (systemctl("cat", UNIT).stdout || "").includes(p.dir)) {
      process.stderr.write("stopping the systemd user service (pending uploads finish first)...\n");
      const r = systemctl("stop", UNIT);
      if (r.status !== 0) throw new Fail(EXIT.ERROR, `systemctl --user stop ${UNIT}: ${(r.stderr || "").trim()}`);
      process.stderr.write(`unmounted ${p.dir}. It mounts again at next login; to stop that: remotessd mount --disable\n`);
      return;
    }
    if (!isMounted(p.dir)) return void process.stderr.write(`${p.dir} is not mounted\n`);
    const pid = mountPid(p.cache);
    const r = run(which("fusermount3") || "fusermount3", ["-u", p.dir]);
    if (r.status !== 0) throw new Fail(EXIT.ERROR, `unmount failed: ${(r.stderr || "").trim()} (close programs using ${p.dir} and try again)`);
    await waitExit(pid, p.cache);
    let st = {};
    try { st = JSON.parse(readFileSync(join(p.cache, "status.json"), "utf8")); } catch {}
    process.stderr.write(st.pending ? `unmounted ${p.dir}; ${st.pending} changes are still waiting and upload at the next mount\n` : `unmounted ${p.dir}; all changes are on the drive\n`);
  },
};
mountCmds.umount = mountCmds.unmount;

// The usage lines of one command (and their continuation lines) from HELP.
function commandHelp(cmd) {
  const name = cmd === "umount" ? "unmount" : cmd;
  const lines = HELP.split("\n"), picked = [];
  let on = false;
  for (const l of lines) {
    if (/^ {2}\S/.test(l)) on = l.slice(2).split(" ")[0] === name;
    else if (!/^ {3,}\S/.test(l)) on = false;
    if (on) picked.push(l);
  }
  return `Usage: remotessd ${name} ...\n\n${picked.join("\n")}\n\nAll commands: remotessd help`;
}

async function main() {
  const [cmd, ...argv] = process.argv.slice(2);
  if (!cmd || cmd === "help" || cmd === "--help" || cmd === "-h") { out(HELP + "\n"); return; }
  if (cmd === "--version" || cmd === "version") { out(VERSION + "\n"); return; }
  const fn = cmds[cmd];
  if (!fn && !mountCmds[cmd]) throw new Fail(EXIT.USAGE, `unknown command "${cmd}"; run remotessd help`);
  const flags = argv.includes("--") ? argv.slice(0, argv.indexOf("--")) : argv;
  if (flags.includes("--help") || flags.includes("-h")) { out(commandHelp(cmd) + "\n"); return; }
  if (cmd === "login") return fn(argv);
  if (mountCmds[cmd]) return mountCmds[cmd](argv, loadCfg());
  const cfg = loadCfg();
  await fn(argv, client(cfg), cfg);
}

main().catch((e) => {
  process.stderr.write(`remotessd: ${e.message}\n`);
  process.exitCode = e instanceof Fail ? e.code : EXIT.ERROR;
});
