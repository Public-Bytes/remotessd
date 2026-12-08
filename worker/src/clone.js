// Server-side clone: copies a Git repository into a drive on Cloudflare's side.
//
// POST /d/<drive>/clone {url, path, ref?, depth?, token?} starts a job; GET /d/<drive>/clone/<job> reports it.
// Each job runs in its own Durable Object (RemotessdClone), driven by alarms so it survives restarts:
//  1. fetch: speaks Git's smart HTTP protocol (v2, with v0 as fallback) to the host and streams the
//     packfile into R2 in 4 MB pieces. The pieces become the chunks of .git/objects/pack/pack-<sha>.pack,
//     so the repository's objects are stored once and never pass through SQLite.
//  2. index: walks the pack, inflating each object and resolving deltas (a bounded cache of recent
//     objects, older bases read again from R2), and computes every object id. Small blobs are packed
//     into 4 MB R2 objects in the drive's packed-small-file format ([[pack, size, offset]]); big blobs
//     are split with the drive's content-defined chunker. It also builds the pack's .idx.
//  3. apply: sends the drive the rows of the working tree, a few hundred per call. The drive writes
//     metadata only (one row per file or folder), so a big repository costs a few hundred small
//     transactions. The destination folder is created last, so the tree appears at once, and the drive
//     sends one "subtree" event instead of one event per file.
//  4. finish: writes .git (HEAD, config, refs, shallow, the pack and its .idx, and an index whose
//     stat data matches the rows, with core.checkStat=minimal), so `git status` is clean without
//     reading any file, and `git log`, `git pull` and commits work as in any clone.
// A job doing this work in its own object keeps the drive free to serve requests meanwhile.
//
// The same job object also unpacks an archive of the drive (extractOp, runExtract): POST /d/<drive>/extract
// starts a job whose cfg.src names the archive, and it uses the same job table, status, limits, quota checks,
// blob storage, row writing and "subtree" event as a clone (the archive readers are in extract.js).
//
// Metering: a clone is charged like any other work of the drive, by what it costs (WEIGHT in
// account-drive.js). The job counts what it uses itself (its R2 calls, the SQLite rows of its own object,
// its alarm runs and its Durable Object duration) and reports it with every call it makes to the drive,
// and at the end of every slice; the drive adds the rows it writes for the job and charges the total. Its
// first write is refused if the rows it is about to write don't fit in the month.
import { DurableObject } from "cloudflare:workers";
import { Buffer } from "node:buffer";
import zlib from "node:zlib";
import { createHash } from "node:crypto";
import { chunks as cdcChunks } from "./cdc.js";
import { badName, goodBranch, OID } from "./gitnames.js";
import { serverCrypt } from "./e2ee-server.js";
import { inScope } from "./scope.js";
import { sealLink, OVERHEAD, plainSize } from "../../cli/e2ee.mjs";
import { bad, detect, streamOf, Bytes, zipIndex, zipEntries, tarEntries, entryPath, linkInside } from "./extract.js";

const INLINE = 64 * 1024; // as in drive.js: files up to this size are stored as small files
const PIECE = 4 * 1024 * 1024; // pack pieces in R2 (the chunks of the .pack file)
const SMALL_PACK = 4 * 1024 * 1024; // bytes of small files per R2 pack object
const BATCH = 400; // rows per apply call
const MAX_PACK = 2e9; // .idx v2 without the large-offset table; also bounds a job's run time
const MAX_OBJECT = 64e6; // one object is held in memory whole
const MAX_FILES = 500_000;
const MAX_ARCHIVE = 2e9; // an archive's size; its chunk list is kept in the job's row
const MAX_KEEP = 48e6; // bytes of commits and trees kept in memory during a job
const CACHE_BYTES = 16e6; // recently resolved objects kept as delta bases
const PUTS = 4; // R2 writes in flight
const ATTEMPTS = 3;
// One alarm run works this long, saves its place and continues in the next run, so no run nears the
// Durable Object CPU limit and a restart repeats at most one slice.
const SLICE_MS = 20_000;
const STALE = 3600_000; // a job not finished after this long no longer counts as running
// SQLite rows a new entry of the working tree writes in the drive: its row and its two index entries (path,
// and folder + path). Used only to refuse a clone that can't fit the month before it writes.
const ROWS_PER_ENTRY = 3;
// Clone jobs per drive: at once, and started per calendar month.
const LIMITS = { free: { running: 1, month: 20 }, starter: { running: 1, month: 100 }, personal: { running: 2, month: 200 }, team: { running: 3, month: 200 } };

const enc = new TextEncoder(), dec = new TextDecoder();
const blankUse = () => ({ rowsRead: 0, rowsWritten: 0, r2Write: 0, r2Read: 0, alarms: 0, doSec: 0 });
const sha1 = (...parts) => { const h = createHash("sha1"); for (const p of parts) h.update(p); return h.digest(); };
const sha256hex = (b) => createHash("sha256").update(b).digest("hex");
const err = (status, errno, error, extra) => ({ status, errno, error, ...extra });
const norm = (p) => "/" + String(p || "").split("/").filter(Boolean).join("/");
const parentOf = (p) => p.slice(0, Math.max(p.lastIndexOf("/"), 0)) || "/";
const month = () => new Date().toISOString().slice(0, 7);
const TYPES = ["", "commit", "tree", "blob", "tag"];

const CRC = new Int32Array(256);
for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; CRC[n] = c; }
function crc32(b, c = 0) { c = ~c; for (let i = 0; i < b.length; i++) c = CRC[(c ^ b[i]) & 0xff] ^ (c >>> 8); return ~c >>> 0; }

// ---------- Git smart HTTP ----------

const pkt = (s) => { const b = typeof s === "string" ? enc.encode(s) : s; return Buffer.concat([Buffer.from((b.length + 4).toString(16).padStart(4, "0")), Buffer.from(b)]); };
const FLUSH = Buffer.from("0000"), DELIM = Buffer.from("0001");

// Reads pkt-lines from a byte stream: { kind: "data" | "flush" | "delim" | "end", data }.
class PktReader {
  constructor(stream) { this.r = stream.getReader(); this.buf = Buffer.alloc(0); this.done = false; }
  async need(n) {
    while (this.buf.length < n && !this.done) {
      const { value, done } = await this.r.read();
      if (done) this.done = true; else this.buf = this.buf.length ? Buffer.concat([this.buf, value]) : Buffer.from(value);
    }
    return this.buf.length >= n;
  }
  async read() {
    if (!(await this.need(4))) return { kind: "end" };
    const n = parseInt(this.buf.subarray(0, 4).toString(), 16);
    if (Number.isNaN(n)) throw new Error("bad response from git server");
    if (n < 4) { this.buf = this.buf.subarray(4); return { kind: n === 1 ? "delim" : "flush" }; }
    if (!(await this.need(n))) throw new Error("git server closed the connection early");
    const data = this.buf.subarray(4, n);
    this.buf = this.buf.subarray(n);
    return { kind: "data", data };
  }
}
const line = (d) => d.toString().replace(/\n$/, "");

export class GitRemote {
  constructor(url, token) {
    this.url = url.replace(/\/+$/, "");
    this.headers = { "user-agent": "git/2.47.0 (remotessd)" };
    if (token) this.headers.authorization = "Basic " + Buffer.from("x-access-token:" + token).toString("base64");
  }
  // Redirects are followed here, not by fetch: only to https hosts checkUrl accepts, and the token is
  // sent only to the host it was given for.
  async get(u) {
    let r, headers = { ...this.headers, "git-protocol": "version=2" };
    const host = new URL(u).host;
    for (let i = 0; ; i++) {
      r = await fetch(u, { headers, redirect: "manual" });
      if (![301, 302, 303, 307, 308].includes(r.status)) break;
      const to = r.headers.get("location");
      const next = to ? new URL(to, u).href : null;
      if (i >= 5 || !next || checkUrl(next)) throw new GitError("the git server redirected to an address the drive won't follow");
      if (new URL(next).host !== host) { const { authorization, ...h } = headers; headers = h; }
      u = next;
    }
    Object.defineProperty(r, "finalUrl", { value: u });
    if (r.status === 401 || r.status === 403) throw new GitError(`the repository needs a token (HTTP ${r.status})`);
    return r;
  }
  // Finds the protocol version and refs. Tries the URL as given, then with .git.
  async discover() {
    let r = await this.get(this.url + "/info/refs?service=git-upload-pack");
    if (r.status === 404 && !this.url.endsWith(".git")) { const u2 = this.url + ".git"; const r2 = await this.get(u2 + "/info/refs?service=git-upload-pack"); if (r2.ok) { this.url = u2; r = r2; } }
    if (r.status === 404) throw new GitError("repository not found (or private: pass a token)");
    // Hosts that redirect to the canonical address (GitLab adds .git) expect the POST there too.
    // The POST goes with the token only to the host the token was given for.
    if (r.ok && r.finalUrl && new URL(r.finalUrl).host === new URL(this.url).host) this.url = r.finalUrl.replace(/\/info\/refs\?.*$/, "");
    if (!r.ok) throw new GitError(`git server answered HTTP ${r.status}`);
    if (!/x-git-upload-pack-advertisement/.test(r.headers.get("content-type") || "")) throw new GitError("not a Git smart-HTTP server");
    const p = new PktReader(r.body);
    let x = await p.read();
    if (x.kind === "data" && line(x.data).startsWith("# service=")) { await p.read(); x = await p.read(); }
    if (x.kind === "data" && line(x.data) === "version 2") {
      this.v = 2; this.caps = [];
      for (x = await p.read(); x.kind === "data"; x = await p.read()) this.caps.push(line(x.data));
      return;
    }
    this.v = 0; this.refs = new Map(); this.symHead = null;
    for (; x.kind === "data"; x = await p.read()) {
      let s = line(x.data);
      const z = s.indexOf("\0");
      if (z >= 0) { const m = s.slice(z + 1).match(/symref=HEAD:(\S+)/); if (m) this.symHead = m[1]; s = s.slice(0, z); }
      const [oid, name] = s.split(" ");
      if (name.endsWith("^{}")) { const b = this.refs.get(name.slice(0, -3)); if (b) b.peeled = oid; } else this.refs.set(name, { oid });
    }
  }
  async post(body) {
    const r = await fetch(this.url + "/git-upload-pack", { method: "POST", body, headers: { ...this.headers,
      "content-type": "application/x-git-upload-pack-request", accept: "application/x-git-upload-pack-result", ...(this.v === 2 ? { "git-protocol": "version=2" } : {}) } });
    if (!r.ok) throw new GitError(`git server answered HTTP ${r.status}`);
    return new PktReader(r.body);
  }
  // Resolves ref (a branch, a tag, a commit id, or the default branch) to { oid, branch, name }.
  async resolve(ref) {
    const r = await this.resolveRef(ref);
    if (!OID.test(r.oid || "")) throw new GitError("the git server sent a bad commit id");
    if (r.branch != null && !goodBranch(r.branch)) r.branch = null; // detached HEAD instead of an unsafe name
    return r;
  }
  async resolveRef(ref) {
    if (ref && /^[0-9a-f]{40}$/.test(ref)) return { oid: ref, branch: null, name: ref };
    const want = ref ? [`refs/heads/${ref}`, `refs/tags/${ref}`, ref] : null;
    let refs = this.refs, head = this.symHead;
    if (this.v === 2) {
      refs = new Map();
      const pre = ref ? [`ref-prefix refs/heads/${ref}\n`, `ref-prefix refs/tags/${ref}\n`] : ["ref-prefix HEAD\n"];
      const p = await this.post(Buffer.concat([pkt("command=ls-refs\n"), DELIM, pkt("symrefs\n"), pkt("peel\n"), ...pre.map(pkt), FLUSH]));
      for (let x = await p.read(); x.kind === "data"; x = await p.read()) {
        const [oid, name, ...attrs] = line(x.data).split(" ");
        const r = { oid };
        for (const a of attrs) { if (a.startsWith("symref-target:")) r.target = a.slice(14); if (a.startsWith("peeled:")) r.peeled = a.slice(7); }
        refs.set(name, r);
        if (name === "HEAD" && r.target) head = r.target;
      }
    }
    if (!ref) {
      const h = refs.get("HEAD");
      if (!h) throw new GitError("the repository is empty");
      return { oid: h.oid, branch: head && head.startsWith("refs/heads/") ? head.slice(11) : null, name: head || "HEAD" };
    }
    for (const n of want) {
      const r = refs.get(n);
      if (r) return { oid: r.oid, branch: n.startsWith("refs/heads/") ? n.slice(11) : null, name: n };
    }
    throw new GitError(`no branch or tag named ${ref}`);
  }
  // Asks for the pack of oid (depth commits deep, 0 = all history). Calls onPack(bytes) for each piece
  // of the pack as it arrives and returns the shallow commit ids.
  async fetchPack(oid, depth, onPack) {
    const shallow = [];
    let p;
    if (this.v === 2) {
      p = await this.post(Buffer.concat([pkt("command=fetch\n"), DELIM, pkt("ofs-delta\n"), pkt("no-progress\n"),
        ...(depth ? [pkt(`deepen ${depth}\n`)] : []), pkt(`want ${oid}\n`), pkt("done\n"), FLUSH]));
      for (;;) {
        const x = await p.read();
        if (x.kind !== "data") { if (x.kind === "end") throw new GitError("no pack in the answer"); continue; }
        const s = line(x.data);
        if (s.startsWith("shallow ")) { if (OID.test(s.slice(8))) shallow.push(s.slice(8)); }
        else if (s.startsWith("ERR ")) throw new GitError(s.slice(4));
        else if (s === "packfile") break;
      }
    } else {
      p = await this.post(Buffer.concat([pkt(`want ${oid} side-band-64k ofs-delta no-progress${depth ? " shallow" : ""} agent=git/2.47.0\n`),
        ...(depth ? [pkt(`deepen ${depth}\n`)] : []), FLUSH, pkt("done\n")]));
      for (;;) {
        const x = await p.read();
        if (x.kind === "end") throw new GitError("no pack in the answer");
        if (x.kind !== "data") continue;
        const s = line(x.data);
        if (s.startsWith("shallow ")) { if (OID.test(s.slice(8))) shallow.push(s.slice(8)); }
        else if (s.startsWith("ERR ")) throw new GitError(s.slice(4));
        else if (s === "NAK" || s.startsWith("ACK")) break;
      }
    }
    for (let x = await p.read(); x.kind !== "end" && x.kind !== "flush"; x = await p.read()) {
      if (x.kind !== "data") continue;
      const band = x.data[0];
      if (band === 1) await onPack(x.data.subarray(1));
      else if (band === 3) throw new GitError("git server: " + x.data.subarray(1).toString().trim());
    }
    return shallow;
  }
}
class GitError extends Error { constructor(m) { super(m); this.permanent = true; } }

// A buffer that doesn't hold on to a much bigger one it was cut from.
const tight = (b) => (b.byteLength * 2 < b.buffer.byteLength ? Buffer.from(b) : b);

// The row of a file whose bytes storeBlob placed (loc): chunked, or small and packed with others.
const fileRow = (p, mode, l) => l.chunks ? [p, "f", mode, l.n, JSON.stringify(l.chunks), null, 0, null]
  : [p, "f", mode, l.n, l.n ? JSON.stringify([[l.key, l.n, l.at]]) : "[]", l.h, 1, l.n ? null : Buffer.alloc(0)];

function applyDelta(base, d) {
  let p = 0;
  const varint = () => { let r = 0, s = 1, b; do { b = d[p++]; r += (b & 0x7f) * s; s *= 128; } while (b & 0x80); return r; };
  if (varint() !== base.length) throw new Error("delta base size mismatch");
  const out = Buffer.allocUnsafeSlow(varint());
  let o = 0;
  while (p < d.length) {
    const c = d[p++];
    if (c & 0x80) {
      let off = 0, n = 0;
      if (c & 1) off = d[p++]; if (c & 2) off |= d[p++] << 8; if (c & 4) off |= d[p++] << 16; if (c & 8) off += d[p++] * 16777216;
      if (c & 16) n = d[p++]; if (c & 32) n |= d[p++] << 8; if (c & 64) n |= d[p++] << 16;
      if (!n) n = 0x10000;
      out.set(base.subarray(off, off + n), o); o += n;
    } else if (c) { out.set(d.subarray(p, p + c), o); o += c; p += c; } else throw new Error("bad delta");
  }
  if (o !== out.length) throw new Error("delta size mismatch");
  return out;
}

// Random access to the pack stored in R2 pieces, with a few pieces cached.
class PackStore {
  constructor(bucket, pieces, open) { this.b = bucket; this.pieces = pieces; this.open = open; this.cache = new Map(); this.gets = 0; }
  async piece(i) {
    let b = this.cache.get(i);
    if (b) { this.cache.delete(i); this.cache.set(i, b); return b; }
    const o = await this.b.get(this.pieces[i].key);
    if (!o) throw new Error("pack piece missing");
    b = Buffer.from(await o.arrayBuffer()); this.gets++;
    if (this.open) b = Buffer.from(this.open(b)); // pieces sealed with a drive key
    this.cache.set(i, b);
    if (this.cache.size > 3) this.cache.delete(this.cache.keys().next().value);
    return b;
  }
  async slice(off, len) {
    let i = 0, lo = 0, hi = this.pieces.length - 1;
    while (lo <= hi) { const m = (lo + hi) >> 1; if (this.pieces[m].start <= off) { i = m; lo = m + 1; } else hi = m - 1; }
    const parts = [];
    let need = len;
    for (; need > 0 && i < this.pieces.length; i++) {
      const b = await this.piece(i), at = off - this.pieces[i].start;
      const s = b.subarray(Math.max(at, 0), Math.max(at, 0) + need);
      parts.push(s); need -= s.length; off += s.length;
    }
    return parts.length === 1 ? parts[0] : Buffer.concat(parts);
  }
}

// Checkpoint of the walk over the pack, in a compact binary form (a JSON version of a big pack's
// object table would not fit in a Durable Object's memory next to the work itself).
function saveCk({ i, pos, done, objs, locs, keep, chunks }) {
  const n = objs.length, packs = new Map(), big = {}, refs = {}, keepIdx = [];
  const u = new Uint32Array(n * 6), b8 = new Uint8Array(n * 3), sha = new Uint8Array(n * 20), lh = new Uint8Array(n * 32), lpos = new Uint32Array(n * 2), lpk = new Int32Array(n);
  const ix = new Map();
  objs.forEach((o, k) => {
    ix.set(o.off, k);
    u[k * 6] = o.off; u[k * 6 + 1] = o.dataAt; u[k * 6 + 2] = o.end; u[k * 6 + 3] = o.crc; u[k * 6 + 4] = o.base ?? 0xffffffff; u[k * 6 + 5] = Math.min(o.size, 0xffffffff);
    b8[k * 3] = o.type; b8[k * 3 + 1] = o.real || 0; b8[k * 3 + 2] = o.sha ? 1 : 0;
    if (o.baseSha) refs[k] = o.baseSha;
    lpk[k] = -1;
    if (!o.sha) return;
    Buffer.from(o.sha, "hex").copy(sha, k * 20);
    const l = locs.get(o.sha);
    if (l) {
      if (l.chunks) { lpk[k] = -2; big[k] = l.chunks; lpos[k * 2 + 1] = l.n; }
      else { if (l.key && !packs.has(l.key)) packs.set(l.key, packs.size); lpk[k] = l.key ? packs.get(l.key) : -3; lpos[k * 2] = l.at; lpos[k * 2 + 1] = l.n; Buffer.from(l.h, "hex").copy(lh, k * 32); }
    }
    const kp = keep.get(o.sha);
    if (kp) keepIdx.push([k, kp.type, kp.data.length]);
  });
  const head = Buffer.from(JSON.stringify({ i, pos, done, n, packs: [...packs.keys()], big, refs, keep: keepIdx, chunks: [...chunks] }));
  const kdata = keepIdx.map(([k]) => keep.get(objs[k].sha).data);
  const len = Buffer.alloc(4); len.writeUInt32BE(head.length);
  return Buffer.concat([len, head, Buffer.from(u.buffer), Buffer.from(lpos.buffer), Buffer.from(lpk.buffer), b8, sha, lh, ...kdata]);
}
function restoreCk(buf) {
  const hl = buf.readUInt32BE(0), j = JSON.parse(buf.subarray(4, 4 + hl).toString()), n = j.n;
  let at = 4 + hl;
  const take = (bytes) => { const b = Buffer.from(buf.subarray(at, at + bytes)); at += bytes; return b; };
  const ub = take(n * 24), u = new Uint32Array(ub.buffer, ub.byteOffset, n * 6);
  const pb = take(n * 8), lpos = new Uint32Array(pb.buffer, pb.byteOffset, n * 2);
  const kb = take(n * 4), lpk = new Int32Array(kb.buffer, kb.byteOffset, n);
  const b8 = take(n * 3), sha = take(n * 20), lh = take(n * 32);
  const objs = [], locs = [], keep = [];
  for (let k = 0; k < n; k++) {
    const o = { off: u[k * 6], dataAt: u[k * 6 + 1], end: u[k * 6 + 2], crc: u[k * 6 + 3], size: u[k * 6 + 5], type: b8[k * 3] };
    if (u[k * 6 + 4] !== 0xffffffff) o.base = u[k * 6 + 4];
    if (j.refs[k]) o.baseSha = j.refs[k];
    if (b8[k * 3 + 2]) { o.sha = sha.subarray(k * 20, k * 20 + 20).toString("hex"); o.real = b8[k * 3 + 1]; }
    objs.push(o);
    if (lpk[k] === -2) locs.push([o.sha, { chunks: j.big[k], n: lpos[k * 2 + 1] }]);
    else if (lpk[k] !== -1) locs.push([o.sha, { key: lpk[k] >= 0 ? j.packs[lpk[k]] : null, at: lpos[k * 2], n: lpos[k * 2 + 1], h: lh.subarray(k * 32, k * 32 + 32).toString("hex") }]);
  }
  for (const [k, type, len] of j.keep) keep.push([objs[k].sha, { type, data: take(len) }]);
  return { i: j.i, pos: j.pos, done: j.done, objs, locs, keep, chunks: j.chunks };
}

// ---------- the job ----------

export class CloneJob extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    // Every SQLite statement and R2 call of the job is counted (see take()), as the drive counts its own.
    const raw = ctx.storage.sql, b = env.CHUNKS;
    this.used = blankUse(); this.cursors = []; this.t0 = null;
    this.sql = { exec: (...a) => { const c = raw.exec(...a); this.cursors.push(c); return c; } };
    this.env = { ...env, CHUNKS: b && {
      put: (...a) => { this.used.r2Write++; return b.put(...a); },
      get: (...a) => { this.used.r2Read++; return b.get(...a); },
      head: (...a) => { this.used.r2Read++; return b.head(...a); },
      delete: (...a) => b.delete(...a), // free
    } };
    this.sql.exec(`CREATE TABLE IF NOT EXISTS kv(k TEXT PRIMARY KEY, v TEXT);
      CREATE TABLE IF NOT EXISTS pieces(i INTEGER PRIMARY KEY, key TEXT NOT NULL, size INTEGER NOT NULL, start INTEGER NOT NULL);`);
    this.cfg = this.get("cfg");
    this.st = this.get("st") || null;
  }
  get(k) { const r = this.sql.exec("SELECT v FROM kv WHERE k=?", k).toArray()[0]; return r ? JSON.parse(r.v) : undefined; }
  arm(at) { this.used.rowsWritten++; return this.ctx.storage.setAlarm(at); } // setting an alarm is billed as a row written
  set(k, v) { this.sql.exec("INSERT INTO kv(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v", k, JSON.stringify(v)); }
  save(force) { const now = Date.now(); if (force || now - (this.savedAt || 0) > 2000) { this.savedAt = now; this.st.beat = now; this.set("st", this.st); } }

  async start(cfg) {
    if (this.cfg) return this.status();
    const { token, ...rest } = cfg;
    this.cfg = rest; this.set("cfg", rest);
    if (token) this.set("token", token); // deleted when the job ends
    this.st = { job: cfg.job, kind: cfg.src ? "extract" : "clone", state: "queued", url: cfg.url, path: cfg.epath || cfg.path, ref: cfg.ref || null, depth: cfg.depth, created: Date.now(), attempts: 0 };
    this.save(true);
    await this.arm(Date.now());
    return this.status();
  }
  async status() {
    const s = this.st || {};
    // A run the runtime stopped without retrying (it gives up on an alarm after a few failures) leaves the
    // job silent: start it again from its last saved place.
    if ((s.state === "running" || s.state === "queued") && Date.now() - (s.beat || s.created) > 90_000 && !this.kicked) {
      this.kicked = true;
      if (!(await this.ctx.storage.getAlarm())) await this.arm(Date.now());
    }
    return { status: 200, ...s, ops: Math.ceil(s.ops || 0), ms: s.started ? (s.ended || Date.now()) - s.started : 0 };
  }
  async alarm() {
    if (!this.cfg || ["done", "failed"].includes(this.st.state)) return;
    this.used.alarms++; this.t0 = Date.now();
    try { await this.slice(); } finally { await this.charge(); this.t0 = null; }
  }
  async slice() {
    this.st.attempts = (this.st.attempts || 0) + 1;
    if (this.st.attempts > ATTEMPTS + 3) return this.fail("the clone job stopped repeatedly" + (this.st.lastError ? ": " + this.st.lastError : ""));
    this.st.state = "running"; this.st.started = this.st.started || Date.now();
    this.save(true);
    this.inflight = new Set(); this.deadline = Date.now() + SLICE_MS;
    try {
      if (await this.run() === "more") { // a slice ended normally: continue in a new run
        this.st.attempts = 0; this.save(true);
        await this.arm(Date.now() + 50);
      }
    } catch (e) {
      console.log(JSON.stringify({ cloneError: String(e && e.stack || e).slice(0, 800), job: this.cfg.job }));
      const msg = String(e && e.message || e).slice(0, 300);
      if (!e.permanent && this.st.attempts < ATTEMPTS) { this.st.phase = this.st.phase + " (retrying)"; this.st.lastError = msg; this.save(true); await this.arm(Date.now() + 5000 * this.st.attempts); return; }
      await this.fail(msg);
    }
  }
  drive() { return this.env.DRIVE.get(this.env.DRIVE.idFromName(this.cfg.drive)); }
  ckKey() { return `${this.cfg.prefix}/x/clone-${this.cfg.job}`; }
  // R2 objects the job stored are handed to the drive's chunk table (unless already), so the drive's cleanup
  // deletes the ones no file ends up using (a failed job), a day later.
  async fail(msg) {
    this.st.state = "failed"; this.st.error = msg; this.st.ended = Date.now();
    try { await this.env.CHUNKS.delete(this.ckKey()); } catch {}
    this.sql.exec("DELETE FROM kv WHERE k='token'");
    const chunks = this.sql.exec("SELECT key,size FROM pieces").toArray().map((r) => [r.key, r.size]).concat(this.unregistered());
    this.sql.exec("DELETE FROM pieces");
    this.save(true);
    try { await this.drive().op("clone_end", { job: this.cfg.job, ok: false, path: this.cfg.path, error: msg, chunks, used: this.take() }, { internal: true }); } catch {}
  }
  // What the job used since the last report, in the drive's metering units.
  take() {
    const u = this.used;
    for (const c of this.cursors) { u.rowsRead += c.rowsRead; u.rowsWritten += c.rowsWritten; }
    this.cursors = [];
    const now = Date.now();
    if (this.t0) { u.doSec += (now - this.t0) / 1000; this.t0 = now; }
    this.used = blankUse();
    return u;
  }
  // Reports the rest of a slice's usage. Over the month's limit, a job still running stops.
  async charge(chunks) {
    const used = this.take();
    let r;
    try { r = await this.drive().op("clone_charge", { job: this.cfg.job, used, chunks }, { internal: true }); } catch { return; }
    if (r && r.ops) { this.st.ops = (this.st.ops || 0) + r.ops; this.save(true); }
    if (r && r.status === 429 && !["done", "failed"].includes(this.st.state)) {
      await this.ctx.storage.deleteAlarm();
      await this.fail(r.error || "monthly operation limit reached");
    }
  }
  // Chunks of stored blobs (chunkRecs, in the order stored) not yet handed to the drive.
  unregistered() { return this.chunkRecs ? [...this.chunkRecs].slice(this.get("reg") || 0) : []; }
  async register() {
    const list = this.unregistered();
    if (!list.length) return;
    const r = await this.drive().op("clone_charge", { job: this.cfg.job, used: this.take(), chunks: list }, { internal: true });
    if (r.status !== 200) throw new GitError(r.error || "the drive refused the clone");
    this.st.ops = (this.st.ops || 0) + (r.ops || 0);
    this.set("reg", (this.get("reg") || 0) + list.length);
  }
  async put(key, bytes) {
    while (this.inflight.size >= PUTS) await Promise.race(this.inflight);
    const p = this.env.CHUNKS.put(key, bytes).then(() => { this.inflight.delete(p); });
    p.catch(() => {});
    this.inflight.add(p);
  }
  async drain() { await Promise.all([...this.inflight]); }

  async run() {
    if (this.cfg.src) return this.runExtract();
    const c = this.cfg;
    const remote = new GitRemote(c.url, this.get("token"));
    // 1. fetch the pack into R2 pieces (again from the start after a restart)
    let pieces = this.sql.exec("SELECT key,size,start FROM pieces ORDER BY i").toArray();
    let tip = this.get("tip");
    if (!this.get("fetched")) {
      this.st.phase = "connecting"; this.save(true);
      await remote.discover();
      tip = await remote.resolve(c.ref);
      const old = this.sql.exec("SELECT key,size FROM pieces").toArray().map((r) => [r.key, r.size]);
      if (old.length) await this.charge(old); // pieces of an interrupted download: the drive's cleanup deletes them
      this.sql.exec("DELETE FROM pieces");
      pieces = [];
      this.st.phase = "downloading"; this.st.commit = tip.oid; this.st.received = 0; this.save(true);
      let buf = [], n = 0, total = 0;
      const h = createHash("sha1");
      let tail = Buffer.alloc(0); // the last 20 bytes (the pack's checksum) are not part of what it covers
      const flush = async () => {
        if (!n) return;
        const b = Buffer.concat(buf, n);
        const key = `${c.prefix}/c/${sha256hex(b)}`;
        await this.put(key, b);
        const r = { key, size: n, start: total - n };
        pieces.push(r);
        this.sql.exec("INSERT INTO pieces(i,key,size,start) VALUES(?,?,?,?)", pieces.length - 1, r.key, r.size, r.start);
        buf = []; n = 0;
      };
      const shallow = await remote.fetchPack(tip.oid, c.depth, async (data) => {
        const all = tail.length ? Buffer.concat([tail, data]) : Buffer.from(data);
        const keep = Math.min(20, all.length);
        h.update(all.subarray(0, all.length - keep));
        tail = Buffer.from(all.subarray(all.length - keep));
        let off = 0;
        while (off < data.length) {
          const take = Math.min(PIECE - n, data.length - off);
          buf.push(Buffer.from(data.subarray(off, off + take))); n += take; total += take; off += take;
          if (n === PIECE) await flush();
        }
        if (total > MAX_PACK) throw new GitError(`the repository is too big for a server-side clone (over ${MAX_PACK / 1e9} GB packed); use a smaller depth`);
        this.st.received = total; this.save();
      });
      await flush();
      await this.drain();
      if (total < 32 || h.digest("hex") !== tail.toString("hex")) throw new Error("the pack arrived damaged");
      const r = await this.drive().op("clone_charge", { job: c.job, used: this.take(), chunks: pieces.map((p) => [p.key, p.size]) }, { internal: true });
      if (r.status !== 200) throw new GitError(r.error || "the drive refused the clone");
      this.st.ops = (this.st.ops || 0) + (r.ops || 0);
      this.set("tip", tip); this.set("shallow", shallow); this.set("packSha", tail.toString("hex")); this.set("fetched", true);
      this.st.packBytes = total; this.save(true);
    }
    // 2. index the pack, store the working tree's blobs
    const store = new PackStore(this.env.CHUNKS, pieces);
    const ix = await this.index(store, tip);
    if (!ix) return "more";
    // 3 and 4: write the rows
    return this.apply(ix, tip, store);
  }

  // Walks every object of the pack. Returns { objs (offset order), byOff, bySha, keep (commits, trees),
  // locs (blob id -> where its bytes are) }.
  async index(store, tip) {
    const c = this.cfg;
    const packEnd = store.pieces.reduce((t, p) => t + p.size, 0) - 20;
    const head = await store.slice(0, 12);
    if (head.subarray(0, 4).toString() !== "PACK") throw new Error("not a pack");
    const count = head.readUInt32BE(8);
    this.st.phase = "indexing"; this.st.objects = count; this.save(true);
    const objs = [], byOff = new Map(), bySha = new Map(), keep = new Map(), cache = new Map();
    let cached = 0, kept = 0, pos = 12, i0 = 0, done = false;
    const locs = new Map();
    this.small = { parts: [], n: 0, pending: [] }; this.chunkRecs = new Map();
    const ck = await this.env.CHUNKS.get(this.ckKey());
    if (ck) { // continue where the last slice stopped
      const r = restoreCk(Buffer.from(await ck.arrayBuffer()));
      for (const o of r.objs) { objs.push(o); byOff.set(o.off, o); if (o.sha) bySha.set(o.sha, o); }
      for (const [k, v] of r.locs) locs.set(k, v);
      for (const [k, v] of r.keep) { keep.set(k, v); kept += v.data.length; }
      for (const [k, n] of r.chunks) this.chunkRecs.set(k, n);
      pos = r.pos; i0 = r.i; done = r.done;
    }
    const checkpoint = async (i, fin) => {
      await this.flushSmall(); await this.drain();
      await this.env.CHUNKS.put(this.ckKey(), saveCk({ i, pos, done: fin, objs, locs, keep, chunks: this.chunkRecs }));
      await this.register();
    };
    const remember = (off, o) => {
      if (o.data.length > CACHE_BYTES / 4) return;
      cache.set(off, o); cached += o.data.length;
      for (const [k, v] of cache) { if (cached <= CACHE_BYTES) break; cache.delete(k); cached -= v.data.length; }
    };
    const inflate = async (o) => {
      const b = await store.slice(o.dataAt, o.end - o.dataAt);
      return tight(zlib.inflateSync(b, { chunkSize: Math.max(o.size, 64) }));
    };
    const resolve = async (o) => { // full content of object o (an entry of objs)
      const hit = cache.get(o.off);
      if (hit) return hit;
      const raw = await inflate(o);
      let r;
      if (o.type < 5) r = { type: o.type, data: raw };
      else {
        const b = byOff.get(o.base) || bySha.get(o.baseSha);
        if (!b) throw new Error("delta base missing from pack");
        const base = await resolve(b);
        r = { type: base.type, data: applyDelta(base.data, raw) };
      }
      remember(o.off, r);
      return r;
    };
    const finish = async (o, r) => { // object id, and what the job keeps of it
      o.sha = sha1(`${TYPES[r.type]} ${r.data.length}\0`, r.data).toString("hex");
      o.real = r.type;
      bySha.set(o.sha, o);
      if (r.type !== 3) { kept += r.data.length; if (kept > MAX_KEEP) throw new GitError("too much history for a server-side clone; use depth 1"); keep.set(o.sha, { type: r.type, data: r.data }); }
      else if (c.depth === 1 && !locs.has(o.sha)) locs.set(o.sha, await this.storeBlob(r.data));
    };
    const later = done ? [] : objs.filter((o) => o.type >= 6 && !o.sha);
    for (let i = done ? count : i0; i < count; i++) {
      if (Date.now() > this.deadline) { await checkpoint(i, false); return null; }
      const h = await store.slice(pos, Math.min(64, packEnd - pos));
      let p = 0, b = h[p++];
      const type = (b >> 4) & 7;
      let size = b & 15, sh = 16;
      while (b & 0x80) { b = h[p++]; size += (b & 0x7f) * sh; sh *= 128; }
      const o = { off: pos, type, size };
      if (type === 6) {
        b = h[p++]; let n = b & 0x7f;
        while (b & 0x80) { b = h[p++]; n = (n + 1) * 128 + (b & 0x7f); }
        o.base = pos - n;
      } else if (type === 7) { o.baseSha = h.subarray(p, p + 20).toString("hex"); p += 20; }
      else if (!(type >= 1 && type <= 4)) throw new Error("bad object in pack");
      if (size > MAX_OBJECT) throw new GitError(`a file in the repository is too big for a server-side clone (${size} bytes)`);
      o.dataAt = pos + p;
      const win = await store.slice(o.dataAt, Math.min(size + (size >> 8) + 256, packEnd - o.dataAt));
      // chunkSize = the object's size: otherwise every small result keeps a 16 KB buffer alive.
      const { buffer: out, engine } = zlib.inflateSync(win, { info: true, chunkSize: Math.max(size, 64) });
      const raw = tight(out);
      o.end = o.dataAt + engine.bytesWritten;
      o.crc = crc32(win.subarray(0, engine.bytesWritten), crc32(h.subarray(0, p)));
      objs.push(o); byOff.set(o.off, o);
      if (type < 5) { const r = { type, data: raw }; remember(o.off, r); await finish(o, r); }
      else {
        const base = type === 6 ? byOff.get(o.base) : bySha.get(o.baseSha);
        if (!base || !base.sha) later.push(o); // a base later in the pack (REF_DELTA): resolved after the walk
        else { const br = await resolve(base); const r = { type: br.type, data: applyDelta(br.data, raw) }; remember(o.off, r); await finish(o, r); }
      }
      pos = o.end;
      this.st.objectsDone = i + 1; this.save();
    }
    for (let round = 0; later.length && round < 50; round++) {
      for (let i = later.length - 1; i >= 0; i--) {
        const o = later[i], base = o.type === 6 ? byOff.get(o.base) : bySha.get(o.baseSha);
        if (base && base.sha) { await finish(o, await resolve(o)); later.splice(i, 1); }
      }
    }
    if (later.length) throw new Error("pack has deltas without bases");
    if (!done) await checkpoint(count, true); // later slices (writing rows) skip the walk over the pack
    // The tree of the commit: its blobs (all of them were stored above for depth 1).
    let commitSha = tip.oid, top = keep.get(commitSha);
    while (top && top.type === 4) { const m = top.data.toString().match(/^object ([0-9a-f]{40})/); commitSha = m && m[1]; top = m && keep.get(m[1]); }
    if (!top || top.type !== 1) throw new Error("commit not in pack");
    const treeSha = top.data.toString().match(/^tree ([0-9a-f]{40})/)[1];
    const entries = [];
    const walk = (sha, dir) => {
      const t = keep.get(sha);
      if (!t || t.type !== 2) throw new Error("tree missing from pack");
      const d = t.data;
      for (let p = 0; p < d.length;) {
        const sp = d.indexOf(32, p), z = d.indexOf(0, sp);
        const mode = parseInt(d.subarray(p, sp).toString(), 8), name = d.subarray(sp + 1, z).toString();
        const id = d.subarray(z + 1, z + 21).toString("hex");
        p = z + 21;
        if (badName(name)) throw new GitError(`the repository has a file named ${JSON.stringify(name.slice(0, 100))}, which git refuses`);
        const path = dir ? dir + "/" + name : name;
        if (mode === 0o40000) { entries.push({ path, mode, sha: id, dir: true }); walk(id, path); }
        else entries.push({ path, mode, sha: id });
        if (entries.length > MAX_FILES) throw new GitError(`the repository has more than ${MAX_FILES} files`);
      }
    };
    walk(treeSha, "");
    if (c.depth !== 1) { // only the blobs of this commit become files; history stays in the pack
      const want = entries.filter((e) => !e.dir && e.mode !== 0o160000 && !locs.has(e.sha)).map((e) => bySha.get(e.sha)).filter(Boolean).sort((a, b) => a.off - b.off);
      this.st.phase = "writing files"; this.save(true);
      for (const o of want) if (!locs.has(o.sha)) locs.set(o.sha, await this.storeBlob((await resolve(o)).data));
    }
    await this.flushSmall();
    await this.drain();
    await this.register();
    this.st.objectsDone = count;
    return { objs, entries, locs, commitSha, packEnd };
  }
  // A blob's bytes go into R2: small ones appended to the current small-file pack, big ones in chunks.
  async storeBlob(data) {
    if (data.length <= INLINE) {
      const s = this.small, loc = { h: sha256hex(data), n: data.length, at: s.n, key: null };
      if (!data.length) return loc;
      s.parts.push(Buffer.from(data)); s.n += data.length; s.pending.push(loc);
      if (s.n >= SMALL_PACK) await this.flushSmall();
      return loc;
    }
    const list = [];
    for (const [off, n] of cdcChunks(data)) {
      const part = data.subarray(off, off + n);
      const key = `${this.cfg.prefix}/c/${sha256hex(part)}`;
      if (!this.chunkRecs.has(key)) { this.chunkRecs.set(key, n); await this.put(key, Buffer.from(part)); }
      list.push([key, n]);
    }
    return { chunks: list, n: data.length };
  }
  async flushSmall() {
    const s = this.small;
    if (!s.n) return;
    const pack = Buffer.concat(s.parts, s.n), key = `${this.cfg.prefix}/c/${sha256hex(pack)}`;
    for (const l of s.pending) l.key = key;
    this.chunkRecs.set(key, s.n);
    await this.put(key, pack);
    this.small = { parts: [], n: 0, pending: [] };
  }

  async apply(ix, tip, store) {
    const c = this.cfg, drive = this.drive();
    const T0 = this.stamp(); // every row's mtime; .git/index is written later
    const rows = [];
    let bytes = 0;
    for (const e of ix.entries) {
      const p = c.path + "/" + e.path;
      if (e.dir || e.mode === 0o160000) { rows.push([p, "d", 0o755, 0, "[]", null, 0, null]); continue; }
      const l = ix.locs.get(e.sha);
      if (!l) throw new Error("blob missing from pack");
      if (e.mode === 0o120000) { // a symlink: its target is the blob's bytes
        const t = l.key ? await this.readSmall(l) : Buffer.alloc(0);
        e.size = t.length;
        rows.push([p, "l", 0o777, t.length, "[]", null, 1, t]); continue;
      }
      e.size = l.n; bytes += l.n;
      rows.push(fileRow(p, e.mode === 0o100755 ? 0o755 : 0o644, l));
    }
    const files = rows.filter((r) => r[1] !== "d").length;
    this.st.phase = "writing"; this.st.files = files; this.st.filesDone = this.st.filesDone || 0; this.save(true);
    let done = this.get("applied") || 0;
    // What the rest of the job writes in the drive (the tree, then about 30 entries of .git), checked
    // against the month before the first row is written.
    const estimate = { rows: rows.length - done + 30, calls: Math.ceil((rows.length - done) / BATCH) + 3 };
    for (let i = done; i < rows.length; i += BATCH) {
      if (Date.now() > this.deadline) return "more";
      const part = await this.write(rows.slice(i, i + BATCH), T0, i === 0 ? estimate : null);
      done = i + part.length; this.set("applied", done);
      this.st.filesDone = Math.min(files, (this.st.filesDone || 0) + part.filter((x) => x[1] !== "d").length); this.save();
    }
    // .git
    this.st.phase = "writing .git"; this.save(true);
    const git0 = await this.gitFiles(ix, tip, store, T0);
    const git = c.enc ? await this.encRows(git0.rows) : git0;
    const g = await drive.op("clone_apply", { job: c.job, path: c.path, mtime: T0, rows: git.rows, chunks: git.chunks,
      bytes: git.rows.reduce((t, x) => t + (x[1] === "f" ? x[3] : 0), 0), used: this.take() }, { internal: true });
    if (g.status !== 200) throw new GitError(g.error || g.errno || "the drive refused .git");
    this.st.ops = (this.st.ops || 0) + g.ops;
    await this.finish(files, {}, () => store.pieces.map((p) => p.key).concat(git0.chunks.map((x) => x[0])));
  }
  // The time of every row the job writes, fixed at its first run so a restart writes the same.
  stamp() {
    let t = this.get("t0");
    if (!t) { t = (Math.floor(Date.now() / 1000) - 2) * 1000; this.set("t0", t); }
    return t;
  }
  // Sends rows (plaintext paths) to the drive; returns what it sent. estimate: what the job will write in all.
  async write(plain, T0, estimate) {
    const c = this.cfg, e = c.enc ? await this.encRows(plain) : null, part = e ? e.rows : plain;
    const r = await this.drive().op("clone_apply", { job: c.job, path: c.path, mtime: T0, rows: part, chunks: e ? e.chunks : undefined,
      bytes: part.reduce((t, x) => t + (x[1] === "f" ? x[3] : 0), 0), estimate: estimate || null, used: this.take() }, { internal: true });
    if (r.status !== 200) throw new GitError(r.error || r.errno || "the drive refused the files");
    this.st.ops = (this.st.ops || 0) + r.ops;
    return part;
  }
  // The drive creates the folder (and takes the source archive away if asked: extra.drop); the job is done.
  // plainKeys lists the R2 objects staged besides the job's own blobs.
  async finish(files, extra, plainKeys) {
    const e = await this.drive().op("clone_end", { job: this.cfg.job, ok: true, path: this.cfg.path, used: this.take(), files, ms: Date.now() - this.st.started, ...extra }, { internal: true });
    if (e.status !== 200) throw new GitError(e.error || "the drive could not finish the job");
    this.st.ops += e.ops || 0;
    this.st.state = "done"; this.st.phase = "done"; this.st.ended = Date.now(); this.st.filesDone = files;
    this.sql.exec("DELETE FROM kv WHERE k='token'");
    this.sql.exec("DELETE FROM pieces");
    this.save(true);
    try { await this.env.CHUNKS.delete(this.ckKey()); } catch {}
    // An encrypted drive: the plaintext the job staged in R2 (blobs, small-file packs, and for a clone the
    // pack and .git) is deleted now; only the encrypted copies the rows name stay.
    if (this.cfg.enc) {
      const plain = [...new Set([...(this.chunkRecs ? this.chunkRecs.keys() : []), ...plainKeys(), ...(this.packs ? this.packs.keys() : [])])];
      for (let i = 0; i < plain.length; i += 1000) { try { await this.env.CHUNKS.delete(plain.slice(i, i + 1000)); } catch {} }
    }
  }

  // Unpacks the archive cfg.src names into the destination folder. Zip is read by ranges through its central
  // directory, tar by ranges from a saved offset, tar.gz as one stream (a restart reads it again from the
  // start and skips the entries already written). Each entry's bytes are stored like a clone's blobs, and the
  // rows go to the drive a batch at a time: a restart repeats at most one batch, and rows that exist are left
  // as they are (so the job can't change files that were already there when merging). The folder is created
  // last, by clone_end.
  async runExtract() {
    const c = this.cfg, s = c.src, open = c.enc ? (b) => this.crypt().openContent(b) : null;
    let store;
    if (s.data != null) { // a small archive, kept inline in the drive's row
      const b = Buffer.from(s.data, "base64"), d = open ? Buffer.from(open(b)) : b;
      store = { size: d.length, slice: async (o, n) => d.subarray(o, o + n) };
    } else {
      let start = 0;
      const pieces = s.chunks.map(([key, n]) => { const size = open ? plainSize(n) : n, p = { key, size, start }; start += size; return p; });
      store = Object.assign(new PackStore(this.env.CHUNKS, pieces, open), { size: start });
    }
    const kind = detect(await store.slice(0, 512));
    if (!kind) throw bad("the file isn't a .zip, .tar or .tar.gz archive");
    this.st.phase = "extracting"; this.save(true);
    this.small = { parts: [], n: 0, pending: [] }; this.chunkRecs = new Map(); this.set("reg", 0);
    const T0 = this.stamp(), x = this.get("x") || { n: 0, pos: 0, files: 0, skipped: 0 };
    let zip = null, bytes = null, it;
    if (kind === "zip") {
      zip = await zipIndex(store);
      if (zip.total > MAX_FILES) throw bad(`the archive has ${zip.total} entries; the most is ${MAX_FILES}`);
      this.st.files = zip.total; this.save(true);
      it = zipEntries(store, x.pos || zip.start, zip.end);
    } else {
      bytes = new Bytes(kind === "tar" ? streamOf(store, x.pos) : streamOf(store).pipeThrough(new DecompressionStream("gzip")), kind === "tar" ? x.pos : 0);
      it = tarEntries(bytes);
    }
    const dirs = new Set(), dirRow = (p) => [p, "d", 0o755, 0, "[]", null, 0, null];
    let rows = [], seen = kind === "tgz" ? 0 : x.n, last = { n: x.n, pos: x.pos }, estimate = zip && { rows: zip.total - x.n + 1, calls: Math.ceil((zip.total - x.n) / BATCH) + 2 };
    const flush = async () => {
      await this.flushSmall(); await this.drain(); await this.register();
      const part = rows.map((r) => (typeof r === "function" ? r() : r));
      rows = [];
      if (part.length) await this.write(part, T0, estimate);
      estimate = null;
      Object.assign(x, last); this.set("x", x);
      this.st.filesDone = x.files; this.save();
    };
    try {
      for await (const e of it) {
        if (kind === "tgz" && ++seen <= x.n) continue; // a restarted stream passes the entries already written
        if (kind !== "tgz") seen++;
        if (seen > MAX_FILES) throw bad(`the archive has more than ${MAX_FILES} entries`);
        const rel = entryPath(e.name);
        if (!rel || !e.type) { if (rel) x.skipped++; }
        else {
          const p = c.path + "/" + rel;
          for (let d = e.type === "d" ? p : parentOf(p); d.length > c.path.length && !dirs.has(d); d = parentOf(d)) { dirs.add(d); rows.push(dirRow(d)); }
          if (e.type === "f") {
            if (e.size > MAX_OBJECT) throw bad(`${rel} is bigger than ${MAX_OBJECT / 1e6} MB, the most the drive unpacks in one file`);
            const loc = await this.storeBlob(await e.read()), mode = e.exec ? 0o755 : 0o644;
            rows.push(() => fileRow(p, mode, loc)); x.files++;
          } else if (e.type === "l") {
            const t = (await e.read()).toString();
            if (linkInside(rel, t)) { rows.push([p, "l", 0o777, Buffer.byteLength(t), "[]", null, 1, Buffer.from(t)]); x.files++; } else x.skipped++;
          }
        }
        last = { n: seen, pos: e.end };
        if (rows.length >= BATCH) {
          await flush();
          if (kind !== "tgz" && Date.now() > this.deadline) return "more";
        }
      }
    } finally { if (bytes) await bytes.close(); }
    await flush();
    this.st.files = x.files; this.st.skipped = x.skipped;
    await this.finish(x.files, s.drop ? { drop: s.path } : {}, () => []);
  }
  // The drive key, for a clone into an encrypted drive whose key the server holds.
  crypt() { return (this.cr ||= serverCrypt(this.env, this.cfg.prefix, this.cfg.enc.epoch, this.cfg.enc.envelope)); }
  // Rows as an encrypted drive stores them: encrypted paths, sealed inline bytes and link targets, and chunks
  // stored again sealed under their encrypted names (as the remoteSSD clients store them). Returns the rows
  // and the new R2 objects for the drive's chunk table.
  async encRows(rows) {
    const c = this.crypt(), out = [], chunks = [], done = new Set();
    for (const [p, kind, mode, , ch, hash, inline, data, mt] of rows) {
      const ep = c.encPath(p);
      if (kind === "d") { out.push([ep, "d", mode, 0, "[]", null, 0, null, mt]); continue; }
      if (kind === "l") {
        const s = Buffer.from(sealLink(c, Buffer.from(data || []).toString()));
        out.push([ep, "l", mode, s.length, "[]", null, 1, s, mt]); continue;
      }
      if (inline) {
        let b = data;
        if (b == null) { const l = JSON.parse(ch)[0]; b = l ? await this.smallBytes(l[0], l[2], l[1]) : Buffer.alloc(0); }
        const s = Buffer.from(c.sealContent(b));
        out.push([ep, "f", mode, s.length, "[]", c.encHash(hash || sha256hex(b)), 1, s, mt]); continue;
      }
      const list = [];
      for (const [k, n] of JSON.parse(ch)) {
        const ek = c.encChunkKey(k);
        if (!done.has(ek)) {
          const o = await this.env.CHUNKS.get(k);
          if (!o) throw new Error("a stored blob is missing");
          const s = c.sealContent(new Uint8Array(await o.arrayBuffer()));
          await this.put(ek, s); done.add(ek); chunks.push([ek, s.length]);
        }
        list.push([ek, n + OVERHEAD]);
      }
      out.push([ep, "f", mode, list.reduce((t, x) => t + x[1], 0), JSON.stringify(list), null, 0, null, mt]);
    }
    await this.drain();
    return { rows: out, chunks };
  }
  async smallBytes(key, at, n) {
    this.packs ||= new Map();
    let b = this.packs.get(key);
    if (!b) {
      const o = await this.env.CHUNKS.get(key);
      if (!o) throw new Error("a stored small-file pack is missing");
      b = Buffer.from(await o.arrayBuffer());
      for (const k of [...this.packs.keys()].slice(0, Math.max(this.packs.size - 2, 0))) this.packs.set(k, null);
      this.packs.set(key, b);
    }
    return b.subarray(at, at + n);
  }
  async readSmall(l) {
    const o = await this.env.CHUNKS.get(l.key, { range: { offset: l.at, length: l.n } });
    return o ? Buffer.from(await o.arrayBuffer()) : Buffer.alloc(0);
  }
  // .git as a fresh `git clone` leaves it, with the pack the server sent as the only object store.
  async gitFiles(ix, tip, store, T0) {
    const c = this.cfg, G = c.path + "/.git";
    const packSha = this.get("packSha"), shallow = this.get("shallow") || [];
    const sorted = ix.objs.filter((o) => o.sha).sort((a, b) => (a.sha < b.sha ? -1 : a.sha > b.sha ? 1 : 0));
    // .idx v2: fanout, ids, CRCs, offsets, pack checksum, own checksum
    const N = sorted.length, idx = Buffer.alloc(8 + 1024 + N * 28 + 40);
    idx.writeUInt32BE(0xff744f63, 0); idx.writeUInt32BE(2, 4);
    const fan = new Uint32Array(256);
    sorted.forEach((o, i) => { fan[parseInt(o.sha.slice(0, 2), 16)]++; Buffer.from(o.sha, "hex").copy(idx, 1032 + i * 20); idx.writeUInt32BE(o.crc, 1032 + N * 20 + i * 4); idx.writeUInt32BE(o.off, 1032 + N * 24 + i * 4); });
    for (let i = 0, t = 0; i < 256; i++) { t += fan[i]; idx.writeUInt32BE(t, 8 + i * 4); }
    Buffer.from(packSha, "hex").copy(idx, 1032 + N * 28);
    sha1(idx.subarray(0, idx.length - 20)).copy(idx, idx.length - 20);
    // index v2: one entry per tracked path, in byte order, stat data as the drive reports it
    const files = ix.entries.filter((e) => !e.dir).map((e) => ({ ...e, name: Buffer.from(e.path) })).sort((a, b) => Buffer.compare(a.name, b.name));
    const sec = Math.floor(T0 / 1000), parts = [];
    const hdr = Buffer.alloc(12); hdr.write("DIRC"); hdr.writeUInt32BE(2, 4); hdr.writeUInt32BE(files.length, 8); parts.push(hdr);
    for (const e of files) {
      const b = Buffer.alloc(Math.floor((62 + e.name.length + 8) / 8) * 8);
      b.writeUInt32BE(sec, 0); b.writeUInt32BE(sec, 8);
      b.writeUInt32BE(e.mode === 0o100755 ? 0o100755 : e.mode === 0o120000 ? 0o120000 : e.mode === 0o160000 ? 0o160000 : 0o100644, 24);
      b.writeUInt32BE((e.size || 0) % 4294967296, 36);
      Buffer.from(e.sha, "hex").copy(b, 40);
      b.writeUInt16BE(Math.min(e.name.length, 0xfff), 60);
      e.name.copy(b, 62);
      parts.push(b);
    }
    let index = Buffer.concat(parts); index = Buffer.concat([index, sha1(index)]);
    const branch = tip.branch;
    const config = `[core]\n\trepositoryformatversion = 0\n\tfilemode = true\n\tbare = false\n\tlogallrefupdates = true\n` +
      // The drive's inode numbers, owners and change times aren't known when the index is written.
      `\tcheckStat = minimal\n\ttrustctime = false\n` +
      `[remote "origin"]\n\turl = ${c.url}\n\tfetch = +refs/heads/${c.depth && branch ? branch : "*"}:refs/remotes/origin/${c.depth && branch ? branch : "*"}\n` +
      (branch ? `[branch "${branch}"]\n\tremote = origin\n\tmerge = refs/heads/${branch}\n` : "");
    const text = {
      "HEAD": branch ? `ref: refs/heads/${branch}\n` : `${ix.commitSha}\n`,
      "config": config,
      "description": "Unnamed repository; edit this file 'description' to name the repository.\n",
      "info/exclude": "# git ls-files --others --exclude-from=.git/info/exclude\n",
      "packed-refs": `# pack-refs with: peeled fully-peeled sorted \n${branch ? `${ix.commitSha} refs/remotes/origin/${branch}\n` : ""}`,
      ...(branch ? { [`refs/heads/${branch}`]: `${ix.commitSha}\n`, "refs/remotes/origin/HEAD": `ref: refs/remotes/origin/${branch}\n` } : {}),
      ...(shallow.length ? { shallow: shallow.sort().join("\n") + "\n" } : {}),
    };
    const rows = [], chunks = [], dirs = new Set([G, G + "/objects", G + "/objects/pack", G + "/objects/info", G + "/refs", G + "/refs/heads", G + "/refs/tags", G + "/info", G + "/hooks"]);
    const add = async (rel, b, mtime) => {
      const p = G + "/" + rel;
      for (let d = parentOf(p); d.length > G.length; d = parentOf(d)) dirs.add(d);
      if (b.length <= INLINE) { rows.push([p, "f", 0o644, b.length, "[]", sha256hex(b), 1, b, mtime]); return; }
      const list = [];
      for (const [off, n] of cdcChunks(b)) { const part = b.subarray(off, off + n), key = `${c.prefix}/c/${sha256hex(part)}`; await this.put(key, Buffer.from(part)); list.push([key, n]); chunks.push([key, n]); }
      rows.push([p, "f", 0o444, b.length, JSON.stringify(list), null, 0, null, mtime]);
    };
    for (const [k, v] of Object.entries(text)) await add(k, Buffer.from(v));
    await add(`objects/pack/pack-${packSha}.idx`, idx);
    rows.push([`${G}/objects/pack/pack-${packSha}.pack`, "f", 0o444, ix.packEnd + 20, JSON.stringify(store.pieces.map((p) => [p.key, p.size])), null, 0, null]);
    await add("index", index, Date.now());
    await this.drain();
    return { rows: [...[...dirs].sort().map((d) => [d, "d", 0o755, 0, "[]", null, 0, null]), ...rows], chunks };
  }
}

// ---------- drive side (called from AccountDrive) ----------

function tables(d) {
  if (d.cloneReady) return;
  d.sql.exec(`CREATE TABLE IF NOT EXISTS clone_jobs(id TEXT PRIMARY KEY, path TEXT NOT NULL, url TEXT, state TEXT NOT NULL,
    created INTEGER NOT NULL, ended INTEGER, ops INTEGER NOT NULL DEFAULT 0, files INTEGER, ms INTEGER, error TEXT);`);
  d.cloneReady = true;
}
const jobStub = (d, id) => d.env.CLONE.get(d.env.CLONE.idFromName(id));
function checkUrl(s) {
  let u;
  try { u = new URL(String(s || "")); } catch { return "url must be an https:// Git URL"; }
  if (u.protocol !== "https:") return "only https:// Git URLs are supported";
  if (u.username || u.password) return "put credentials in token, not in the URL";
  if (/^(localhost|127\.|10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.|\[)/i.test(u.hostname) || !u.hostname.includes(".")) return "that host can't be reached from the drive";
  if (/^[\d.]+$/.test(u.hostname) || /\.(local|internal|localhost)$/i.test(u.hostname)) return "that host can't be reached from the drive";
  return null;
}

// "clone" (start a job) and "clonestatus" (one job, or the recent ones). k is the caller's key.
export async function cloneOp(d, name, a, k) {
  tables(d);
  if (!d.env.CLONE) return err(501, "ENOSYS", "server-side clone isn't set up on this deployment");
  if (name === "clonestatus") {
    if (!a.job) {
      const rows = d.q("SELECT id AS job,path,url,state,created,ended,ops,files,ms,error FROM clone_jobs ORDER BY created DESC LIMIT 20");
      return { status: 200, jobs: rows.filter((r) => inScope(k.scope, r.path)).map((r) => ({ ...r, ops: Math.ceil(r.ops) })) };
    }
    const row = d.q("SELECT * FROM clone_jobs WHERE id=?", String(a.job))[0];
    if (!row || !inScope(k.scope, row.path)) return err(404, "ENOENT", "no such clone job");
    d.used.alarms++; // a Durable Object request to the job
    const s = await jobStub(d, row.id).status();
    return { ...s, ops: Math.ceil(row.ops), status: 200 }; // the drive's count is the one charged
  }
  if (name === "extract") return extractOp(d, a, k);
  const path = norm(a.path);
  const t = target(d, path, "clone");
  if (t.status) return t;
  const why = checkUrl(a.url);
  if (why) return err(400, "EINVAL", why);
  const url = new URL(String(a.url)).href; // parsed: no line breaks or other raw input reach .git/config
  if (/[\s"\\]/.test(url)) return err(400, "EINVAL", "url has characters a Git URL can't have");
  const depth = a.depth == null || a.depth === "" ? 1 : Number(a.depth);
  if (!Number.isInteger(depth) || depth < 0 || depth > 100000) return err(400, "EINVAL", "depth must be a whole number (0 = full history)");
  if (a.ref != null && !/^[\w.\/-]{1,200}$/.test(String(a.ref))) return err(400, "EINVAL", "bad ref");
  return launch(d, a, k, { path, ...t, url, cfg: { ref: a.ref || null, depth, token: a.token || null } });
}

// An encrypted drive (only one whose key the server holds gets here): the path came encrypted. The job
// builds plaintext rows under the plaintext path and encrypts them before writing (CloneJob.encRows).
function target(d, path, verb) {
  if (!d.isE2EE()) return { plainPath: path, enc: null };
  const c = d.srvCrypt(), envelope = d.srvEnvelope();
  if (!c || !envelope) return err(400, "EE2EE", `this drive is in end-to-end mode, so the server can't ${verb} into it; ${verb} on your device into the mounted drive`);
  try { return { plainPath: c.decPath(path), enc: { epoch: d.e2eeEpoch(), envelope } }; } catch { return err(400, "EINVAL", "bad path"); }
}

// "extract" (a: path = the archive, to = the folder, merge, drop): unpack an archive of the drive into a folder.
async function extractOp(d, a, k) {
  const path = norm(a.path), to = norm(a.to);
  const t = target(d, to, "extract");
  if (t.status) return t;
  const f = d.q("SELECT kind,size,inline,chunks,data FROM files WHERE path=?", path)[0];
  if (!f) return err(404, "ENOENT", "no such archive");
  if (f.kind !== "f") return err(400, "EINVAL", "path must be the archive file");
  if (f.size > MAX_ARCHIVE) return err(413, "E2BIG", `the archive is over ${MAX_ARCHIVE / 1e9} GB`);
  const chunks = JSON.parse(f.chunks);
  let data = null; // a small archive is held in the row, or packed with other small files
  if (f.inline) {
    const b = await d.bytesOf({ inline: true, size: f.size, data: f.data, chunks });
    if (!b) return err(500, "EIO", "the archive's data is missing");
    data = Buffer.from(b).toString("base64");
  }
  return launch(d, a, k, { path: to, ...t, url: null, merge: !!a.merge, cfg: { src: { path, size: f.size, chunks: data == null ? chunks : null, data, drop: !!a.drop } } });
}

// Starts a job writing a new tree at path (plainPath: as the job writes it): the checks every job needs (the
// folder, the jobs the plan allows, the month's quota and the storage), then the job's Durable Object.
async function launch(d, a, k, { path, plainPath, enc, url, merge, cfg }) {
  if (plainPath.split("/").some((s) => s === "." || s === "..")) return err(400, "EINVAL", "a path may not contain . or .. as a name");
  if (path === "/") return err(400, "EINVAL", "the folder must be a new or empty one, not the drive's top");
  const cur = d.q("SELECT kind FROM files WHERE path=?", path)[0];
  if (cur && cur.kind !== "d") return err(409, "EEXIST", "a file is in the way");
  if (cur && !merge && d.q("SELECT 1 FROM files WHERE parent=? LIMIT 1", path).length) return err(409, "ENOTEMPTY", "the folder isn't empty");
  for (let p = parentOf(path); p !== "/"; p = parentOf(p)) { const r = d.q("SELECT kind FROM files WHERE path=?", p)[0]; if (r) { if (r.kind !== "d") return err(400, "ENOTDIR", `${p} is a file`); break; } }
  const now = Date.now();
  if (d.q("SELECT 1 FROM clone_jobs WHERE path=? AND state='running' AND created>?", path, now - STALE).length) return err(409, "EBUSY", "a job writing into this folder is already running");
  const plan = (d.acct && d.acct.plan) || "free", lim = LIMITS[plan] || LIMITS.free, seats = plan === "team" ? Number(d.acct.seats || 1) : 1;
  const running = d.q("SELECT COUNT(*) AS n FROM clone_jobs WHERE state='running' AND created>?", now - STALE)[0].n;
  if (running >= lim.running * seats) return err(429, "EBUSY", `${running} clone or extract job(s) already running; the ${plan} plan runs ${lim.running * seats} at a time`);
  const m0 = Date.parse(month() + "-01T00:00:00Z");
  const used = d.q("SELECT COUNT(*) AS n FROM clone_jobs WHERE created>=?", m0)[0].n;
  if (used >= lim.month * seats) return err(429, "EQUOTA", `monthly limit of ${lim.month * seats} clone and extract jobs reached on the ${plan} plan`);
  const lim0 = d.limits();
  if (d.bytes >= lim0.storage) return err(507, "ENOSPC", `storage limit reached on the ${lim0.planName} plan`);
  const job = [...crypto.getRandomValues(new Uint8Array(12))].map((b) => b.toString(16).padStart(2, "0")).join("");
  d.q("INSERT INTO clone_jobs(id,path,url,state,created) VALUES(?,?,?,'running',?)", job, path, url, now);
  const drive = a.drive || d.name;
  d.used.alarms++; // a Durable Object request to the job
  const s = await jobStub(d, job).start({ job, drive, prefix: (d.acct && d.acct.drive) || drive, path: plainPath, ...(enc ? { epath: path, enc } : {}), url, by: k.id || k.kind, ...cfg });
  return { ...s, status: 202 };
}

// Adds R2 objects the job stored to the drive's chunk table. Until a file lists one, the drive's cleanup
// treats it as an upload in progress for a day (CHUNK_GRACE), then deletes it.
function register(d, chunks) {
  if (!chunks || !chunks.length) return;
  const now = Date.now();
  for (const [key, size] of chunks) d.q("INSERT INTO chunks(key,size,at,dead) VALUES(?,?,?,0) ON CONFLICT(key) DO UPDATE SET size=excluded.size,at=excluded.at,dead=0", key, size, now);
  d.setMeter("gc", 1);
}

// Internal ops from the job: "clone_apply" writes rows, "clone_end" finishes or cleans up, "clone_charge"
// reports the job's usage (and chunks it stored). W is the drive's WEIGHT table.
export function cloneInternal(d, name, a, W) {
  tables(d);
  const job = d.q("SELECT * FROM clone_jobs WHERE id=?", String(a.job))[0];
  if (!job) return err(404, "ENOENT", "no such clone job");
  if (name !== "clone_charge" && job.state !== "running") return err(409, "ESTALE", "clone job is not running");
  const cid = "clone:" + job.id;
  // The job's own usage is added to what this call used in the drive (rows written show up in its SQLite
  // cursors), plus the call itself, a Durable Object request; settle() charges the total to the month.
  const charge = () => {
    const u = a.used || {};
    for (const k of ["rowsRead", "rowsWritten", "r2Write", "r2Read", "alarms", "doSec"]) if (Number(u[k]) > 0) d.used[k] += Number(u[k]);
    d.used.alarms++;
    const ops = d.settle().ops;
    d.q("UPDATE clone_jobs SET ops=ops+? WHERE id=?", ops, job.id);
    return ops;
  };
  const lim = d.limits();
  if (name === "clone_charge") {
    register(d, a.chunks);
    const ops = charge();
    if (job.state === "running" && d.monthOps >= lim.ops) return err(429, "EQUOTA", `monthly operation limit reached on the ${lim.planName} plan`, { ops });
    return { status: 200, ops };
  }
  if (name === "clone_apply") {
    if (a.estimate) {
      const need = Math.ceil((Number(a.estimate.rows) || 0) * ROWS_PER_ENTRY * W.rowWritten + (Number(a.estimate.calls) || 0) * W.alarm);
      if (d.monthOps + need > lim.ops) {
        charge();
        return err(429, "EQUOTA", `this clone needs about ${need.toLocaleString("en-US")} more operations and the month has ${Math.max(Math.floor(lim.ops - d.monthOps), 0).toLocaleString("en-US")} left on the ${lim.planName} plan`);
      }
    }
    if (d.monthOps >= lim.ops) { charge(); return err(429, "EQUOTA", "monthly operation limit reached"); }
    if (a.bytes > 0 && d.bytes + a.bytes > lim.storage) { charge(); return err(507, "ENOSPC", `storage limit reached on the ${lim.planName} plan`); }
    const full = d.full(); if (full) { charge(); return full; }
    // The R2 objects the rows use must still be in the chunk table: one the drive's cleanup marked unused
    // (the job ran longer than CHUNK_GRACE) may be deleted from R2 any time, so the job fails instead.
    const keys = new Set(a.chunks ? a.chunks.map((c) => c[0]) : []), want = new Set();
    for (const r of a.rows) if (r[4] && r[4] !== "[]") for (const c of JSON.parse(r[4])) if (!keys.has(c[0])) want.add(c[0]);
    for (const key of want) {
      const c = d.q("SELECT dead FROM chunks WHERE key=?", key)[0];
      if (!c || c.dead) { charge(); return err(409, "EMISSING", "the clone took too long: some of its stored data was cleaned up; start it again"); }
    }
    d.gcRef(want);
    const now = Date.now();
    let added = 0, hot = 0;
    d.ctx.storage.transactionSync(() => {
      register(d, a.chunks);
      // Ids come from the drive's blocks (newId), as for any insert: SQLite's own sequence is pinned.
      for (const [p, kind, mode, size, chunks, hash, inline, data, mt] of a.rows) {
        const t = mt || a.mtime;
        const r = d.q(`INSERT INTO files(id,path,parent,kind,mode,size,version,chunks,hash,inline,data,mtime,ctime,atime,saved,by,cid,used)
          VALUES(?,?,?,?,?,?,1,?,?,?,?,?,?,0,?,?,?,?) ON CONFLICT(path) DO NOTHING RETURNING id`,
          d.newId("idnext"), p, parentOf(p), kind, mode, size, chunks, hash, inline, data == null ? null : data, t, t, now, null, cid, t);
        if (r.length && kind === "f") { added += size; if (data) hot += data.length; } // small files with bytes in SQLite join the hot set
      }
    });
    d.addBytes(added); d.hotAdd(hot);
    if (added) d.armIndex();
    return { status: 200, ops: charge() };
  }
  if (name === "clone_end") {
    const now = Date.now();
    register(d, a.chunks);
    if (a.ok) {
      const r = d.ctx.storage.transactionSync(() => {
        const cur = d.q("SELECT kind FROM files WHERE path=?", job.path)[0];
        if (cur && cur.kind !== "d") return err(409, "EEXIST", "a file was created where the clone goes");
        const e = d.ensureParents(job.path);
        if (e) return err(400, e);
        if (!cur) d.q("INSERT INTO files(id,path,parent,kind,mode,size,version,chunks,mtime,ctime) VALUES(?,?,?,'d',493,0,1,'[]',?,?)", d.newId("idnext"), job.path, parentOf(job.path), now, now);
        d.touch(parentOf(job.path), now);
        return null;
      });
      if (r) { a.ok = false; a.error = r.error; }
      else if (a.drop) d.remove(a.drop, null, cid); // extract_archive with delete_archive: the archive goes to history like any delete
    }
    if (!a.ok) { // take back what the job wrote
      let freed = 0, hot = 0;
      for (const r of d.q("SELECT size,kind,length(data) AS dl FROM files WHERE cid=? AND path>? AND path<?", cid, job.path + "/", job.path + "0")) if (r.kind === "f") { freed += r.size; hot += r.dl || 0; }
      d.q("DELETE FROM files WHERE cid=? AND path>? AND path<?", cid, job.path + "/", job.path + "0");
      d.addBytes(-freed); d.hotAdd(-hot);
    }
    const ops = charge();
    d.q("UPDATE clone_jobs SET state=?,ended=?,files=?,ms=?,error=? WHERE id=?", a.ok ? "done" : "failed", now, a.files || null, a.ms || null, a.ok ? null : String(a.error || "failed").slice(0, 300), job.id);
    // One event for the whole tree: clients reload the folder instead of hearing about every file.
    if (a.ok) d.emit({ type: "subtree", path: job.path, c: cid });
    return a.ok ? { status: 200, ops } : err(409, "EFAILED", a.error || "clone failed", { ops });
  }
  return err(400, "EINVAL", "bad op");
}
