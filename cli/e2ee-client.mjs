// Working with an end-to-end encrypted drive from JavaScript (CLI and web app): reading and writing files,
// listing, searching on the device, and re-keying the drive. Runs in Node and in browsers.
//
// io is what the caller provides:
//   io.fetch(op, query, init)  -> Response for /d/-/<op>?<query> with the caller's authorization (no translation)
//   io.api(method, path, body) -> parsed JSON for /api/<...>, throwing on an error answer
//   io.cut(bytes, gear)        -> length of the next content-defined chunk at the start of bytes (cdc)
//   io.log(text)               -> progress lines (optional)
import * as E2 from "./e2ee.mjs";
import { sha256 } from "@noble/hashes/sha2.js";

const MAX_CHUNK = 4 * 1024 * 1024, INLINE = 64 * 1024, PAR = 4;
const sha = (b) => E2.hex.enc(sha256(b));
const cat = (a, b) => { const o = new Uint8Array(a.length + b.length); o.set(a); o.set(b, a.length); return o; };
const b64std = (s) => Uint8Array.from(atob(s), (ch) => ch.charCodeAt(0));

export class DriveError extends Error {
  constructor(status, body) { super(body?.error || body?.errno || `request failed (${status})`); this.status = status; this.errno = body?.errno || ""; this.body = body || {}; }
}
async function pool(n, total, fn) {
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, total) }, async () => { while (i < total) await fn(i++); }));
}

// A client for one drive key. cr: { c: driveCrypt, epoch }. prefix: a folder the encrypted tree lives under
// (a re-key writes its copy under REKEY_DIR).
export function encClient(io, cr, { prefix = "", drive } = {}) {
  const call = (op, q = {}, init = {}, rawQuery = false) => {
    const qq = rawQuery ? q : E2.encodeQuery(cr.c, q, prefix);
    return io.fetch(op, qq, { ...init, headers: { ...(init.headers || {}), "x-e2ee": String(cr.epoch) } });
  };
  const ok = async (r) => { if (r.ok) return r; let b = {}; try { b = await r.json(); } catch {} throw new DriveError(r.status, b); };
  const json = async (op, q, init, rawQuery) => E2.decodeAnswer(cr.c, await (await ok(await call(op, q, init, rawQuery))).json(), prefix);
  const bytes = async (op, q, init, rawQuery) => new Uint8Array(await (await ok(await call(op, q, init, rawQuery))).arrayBuffer());

  const cl = {
    cr, call, json, bytes,
    stat: (path) => json("stat", { path }),
    async list(path) {
      let r = await json("list", { path, limit: 1000, data: 1 });
      const entries = r.entries;
      while (r.next) { r = await json("list", { path, limit: 1000, data: 1, cursor: r.next }); entries.push(...r.entries); }
      return { dir: r.dir, entries };
    },
    // Every entry below path, parents before children.
    async *tree(path = "/") {
      let after;
      for (;;) {
        const r = await json("tree", { path, after });
        for (const e of r.entries) yield e;
        if (!r.next) return;
        after = r.next;
      }
    },
    mkdir: (path, o = {}) => json("mkdir", { path, mode: o.mode, mtime: o.mtime }, { method: "POST" }),
    async readChunk(key) { return cr.c.openFast(await bytes("chunk", { k: cr.c.encChunkKey(key) }, {}, true)); },
    // The whole content of a file (or a link's target), opened and checked on this device.
    async read(path, st) {
      st ||= await cl.stat(path);
      if (st.kind === "d") throw new DriveError(400, { errno: "EISDIR", error: `${path}: is a folder` });
      if (!st.chunks || !st.chunks.length) {
        const raw = await bytes("read", { path, inlineOnly: 1 });
        return st.kind === "l" ? E2.openLink(cr.c, raw) : cr.c.openFast(raw);
      }
      const parts = new Array(st.chunks.length);
      await pool(PAR, st.chunks.length, async (i) => { parts[i] = await cl.readChunk(st.chunks[i][0]); });
      const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
      let o = 0; for (const p of parts) { out.set(p, o); o += p.length; }
      if (out.length !== st.size) throw new DriveError(409, { errno: "ECONFLICT", error: `${path}: changed while reading; try again` });
      return out;
    },
    // Uploads one sealed chunk named by the encrypted hash of its plaintext; returns [key, stored size].
    async putChunk(pt) {
      const key = cr.c.encChunkKey(`${drive}/c/${await E2.shaHex(pt)}`);
      await ok(await call("chunk", { k: key }, { method: "PUT", body: await cr.c.sealFast(pt) }, true));
      return [key, pt.length + E2.OVERHEAD];
    },
    // Writes data (Uint8Array) to path. Small files go in one request; bigger ones are cut with the drive's
    // own chunking table (see commitList).
    async write(path, data, o = {}) {
      const q = { path, ifVersion: o.ifVersion, mode: o.mode, mtime: o.mtime };
      if (data.length <= INLINE) return json("write", { ...q, hash: cr.c.encHash(await E2.shaHex(data)) }, { method: "POST", body: await cr.c.sealFast(data) });
      const list = [];
      for (let off = 0; off < data.length;) { const n = io.cut(data.subarray(off, off + MAX_CHUNK), cr.c.gear); list.push({ off, len: n, hash: await E2.shaHex(data.subarray(off, off + n)) }); off += n; }
      return cl.commitList(q, list, (p) => data.subarray(p.off, p.off + p.len));
    },
    // Commits a file from its pieces [{len, hash}] (hash: SHA-256 of the plaintext, hex): first without
    // uploading anything, then uploading the pieces the drive lacks, each read again with get(piece).
    async commitList(q, list, get) {
      const byKey = new Map(), chunks = list.map((p) => { const k = cr.c.encChunkKey(`${drive}/c/${p.hash}`); byKey.set(k, p); return [k, p.len + E2.OVERHEAD]; });
      const size = chunks.reduce((t, x) => t + x[1], 0);
      const commit = () => json("commit", q, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ size, chunks }) });
      try { return await commit(); } catch (e) {
        if (e.errno !== "EMISSING") throw e;
        const missing = (e.body.missing || []).filter((k) => byKey.has(k));
        await pool(PAR, missing.length, async (i) => { await ok(await call("chunk", { k: missing[i] }, { method: "PUT", body: await cr.c.sealFast(await get(byKey.get(missing[i]))) }, true)); });
        return commit();
      }
    },
    symlink: (path, target, o = {}) => json("symlink", { path, target, mtime: o.mtime }, { method: "POST" }),
  };
  return cl;
}

// Searches names (and the content of files up to maxBytes, or every file with deep) below path on this
// device, since the server can't read an encrypted drive. Same result shape as the server's search.
// Searches an encrypted drive. A drive whose key the server holds searches its own encrypted index
// (worker/src/search.js), which is fast and reads only the files that can match. When the server can't read
// the drive (end-to-end mode, or a re-key running) it answers EE2EE, and the search runs here instead.
// deep (download and search every file, whatever its size) always runs here.
export async function driveSearch(cl, query, opts = {}) {
  if (!opts.deep) {
    try {
      return await cl.json("search", { q: query, path: opts.path || "/", regex: opts.regex ? "1" : undefined, in: opts.inWhat, limit: opts.limit, cursor: opts.cursor });
    } catch (e) { if (!(e instanceof DriveError) || e.errno !== "EE2EE") throw e; }
  }
  return localSearch(cl, query, opts);
}

export async function localSearch(cl, query, { path = "/", regex = false, inWhat, deep = false, maxBytes = INLINE, limit = 100 } = {}) {
  const re = regex ? new RegExp(query, "i") : null;
  const lower = query.toLowerCase();
  const hit = (s) => (re ? re.test(s) : s.toLowerCase().includes(lower));
  const results = [], partialReasons = new Set();
  const files = [];
  for await (const e of cl.tree(path)) {
    if (results.length >= limit) break;
    const name = e.path.slice(e.path.lastIndexOf("/") + 1);
    if (inWhat !== "content" && hit(name)) results.push({ path: e.path, kind: e.kind, size: e.size, version: e.version, mtime: e.mtime, match: "name" });
    if (inWhat !== "name" && e.kind === "f" && e.size > 0) { if (deep || e.size <= maxBytes) files.push(e); else partialReasons.add("bigger files not searched (use --deep)"); }
  }
  const td = new TextDecoder("utf-8", { fatal: false });
  await pool(PAR, files.length, async (i) => {
    if (results.length >= limit) return;
    const e = files[i];
    let text;
    try { text = td.decode(await cl.read(e.path, e)); } catch { partialReasons.add("some files could not be read"); return; }
    if (text.includes("\u0000")) return; // binary
    const lines = [];
    text.split("\n").forEach((l, n) => { if (lines.length < 20 && hit(l)) lines.push({ line: n + 1, text: l.slice(0, 300) }); });
    if (lines.length) results.push({ path: e.path, kind: "f", size: e.size, version: e.version, mtime: e.mtime, match: "content", lines });
  });
  return { results: results.slice(0, limit), truncated: results.length >= limit, partialReasons: [...partialReasons] };
}

// ---------- re-key ----------
//
// A re-key gives the drive a new drive key, so a device whose envelope was removed can't read anything
// written from now on, and can't read the drive's files even if it got hold of them later: every file is
// encrypted again. Steps (the server tracks the phase, so any step can run again after a stop):
//   1. begin: a new drive key is sealed for every current recipient (device, agent, recovery kit), and the
//      drive refuses other writes;
//   2. copy: every folder, file and link is read with the old key and written with the new key under
//      REKEY_DIR, keeping mode and modification time;
//   3. swap: the old files are deleted along with their history, and the copy is moved into place;
//   4. finish: the new envelopes and key number replace the old ones, and writes work again.
// dev: this device's key ({seed, pk, fp}); drive: the drive's name.
export async function rekey(io, { dev, drive, log = () => {} }) {
  let st = await io.api("GET", `/api/e2ee?fp=${dev.fp}`);
  if (!st.enabled) throw new Error("this drive isn't encrypted");
  if (!st.envelope) throw new Error("this device isn't approved for the drive");
  const oldKey = { c: E2.driveCrypt(E2.openEnvelope(dev, st.envelope, drive)), epoch: st.epoch };
  let newDk;
  if (!st.rekey) {
    newDk = E2.newDriveKey();
    const envelopes = st.recipients.map((r) => {
      if (!r.pk) throw new Error(`the key "${r.label || r.fp}" has no stored public key; remove it and link it again`);
      const pk = E2.b64.dec(r.pk);
      if (E2.fingerprint(pk) !== r.fp) throw new Error(`the drive returned a public key that doesn't match ${r.fp}`);
      return { fp: r.fp, envelope: E2.sealEnvelope(newDk, pk, drive) };
    });
    await io.api("POST", "/api/e2ee/rekey", { action: "begin", epoch: st.epoch + 1, envelopes });
    log(`re-key started: key ${st.epoch} -> ${st.epoch + 1}`);
    st = await io.api("GET", `/api/e2ee?fp=${dev.fp}`);
  } else if (!st.rekey.mine) {
    await io.api("POST", "/api/e2ee/rekey", { action: "take" });
    log("continuing a re-key another device started");
  }
  if (!st.rekey.envelope) throw new Error("this device has no envelope for the new key");
  newDk = E2.openEnvelope(dev, st.rekey.envelope, drive);
  const newKey = { c: E2.driveCrypt(newDk), epoch: st.rekey.epoch };
  // Reads of the old files go with the new key's number: during a re-key that number is this device's
  // permission, and the old names and contents are still decrypted with the old key.
  const oldCl = encClient(io, { c: oldKey.c, epoch: newKey.epoch }, { drive });
  const copy = encClient(io, newKey, { prefix: E2.REKEY_DIR, drive });
  const raw = (op, q, init = {}) => io.fetch(op, q, { ...init, headers: { ...(init.headers || {}), "x-e2ee": String(newKey.epoch) } });
  const okRaw = async (r) => { if (r.ok || r.status === 404) return r; let b = {}; try { b = await r.json(); } catch {} throw new DriveError(r.status, b); };

  if (st.rekey.phase === "copy") {
    const mk = await raw("mkdir", { path: E2.REKEY_DIR }, { method: "POST" });
    if (!mk.ok && mk.status !== 409) await okRaw(mk);
    let n = 0, bytes = 0;
    for await (const e of oldCl.tree("/")) {
      const o = { mode: e.mode, mtime: e.mtime };
      if (e.kind === "d") {
        try { await copy.mkdir(e.path, o); } catch (x) { if (x.errno !== "EEXIST") throw x; }
        continue;
      }
      let have = null;
      try { have = await copy.stat(e.path); } catch (x) { if (x.status !== 404) throw x; }
      if (e.kind === "l") {
        if (!have) await copy.symlink(e.path, new TextDecoder().decode(await oldCl.read(e.path, e)), o);
      } else if (e.kind === "f") {
        if (have && have.hash === e.hash && have.size === e.size) continue; // copied before a stop
        if (!e.chunks || !e.chunks.length) await copy.write(e.path, await oldCl.read(e.path, e), o);
        else {
          // Chunk by chunk, re-cut with the new key's table, so a big file never has to fit in memory.
          // Each new chunk is uploaded as soon as it is cut; the commit then finds them all on the drive.
          const list = [];
          const put = async (pt) => { await copy.putChunk(pt); list.push({ len: pt.length, hash: sha(pt) }); };
          let buf = new Uint8Array(0);
          for (const [k] of e.chunks) {
            buf = cat(buf, await oldCl.readChunk(k));
            while (buf.length >= MAX_CHUNK) { const m = io.cut(buf, newKey.c.gear); await put(buf.slice(0, m)); buf = buf.subarray(m); }
          }
          while (buf.length) { const m = io.cut(buf, newKey.c.gear); await put(buf.slice(0, m)); buf = buf.subarray(m); }
          await copy.commitList({ path: e.path, mode: e.mode, mtime: e.mtime }, list, () => { throw new Error("a chunk just uploaded is missing"); });
        }
        bytes += e.size;
      } else continue; // device nodes and pipes hold no content
      if (++n % 200 === 0) log(`copied ${n} files (${(bytes / 1e6).toFixed(1)} MB)`);
    }
    log(`copied ${n} files (${(bytes / 1e6).toFixed(1)} MB) with the new key`);
    await io.api("POST", "/api/e2ee/rekey", { action: "swap" });
  }

  // swap: delete everything at the top that isn't the copy or already moved, purge history, move the copy.
  const top = async (path) => {
    const out = []; let cursor;
    do {
      const r = await (await okRaw(await raw("list", { path, limit: 1000, cursor }))).json();
      out.push(...(r.entries || []).filter((x) => x.path !== path)); cursor = r.next;
    } while (cursor);
    return out;
  };
  const isNew = (p) => { try { newKey.c.decName(p.slice(p.lastIndexOf("/") + 1)); return true; } catch { return false; } };
  for (const e of await top("/")) {
    if (e.path === E2.REKEY_DIR || isNew(e.path)) continue;
    if (e.kind === "d") { let r; do r = await (await okRaw(await raw("rmtree", { path: e.path }, { method: "POST" }))).json(); while (r.more); }
    else await okRaw(await raw("rm", { path: e.path }, { method: "POST" }));
  }
  { let r; do r = await (await okRaw(await raw("emptydeleted", { path: "/" }, { method: "POST" }))).json(); while (r.more); }
  for (const e of await top(E2.REKEY_DIR)) {
    const name = e.path.slice(E2.REKEY_DIR.length);
    await okRaw(await raw("mv", { path: e.path, to: name }, { method: "POST" }));
  }
  const rd = await raw("rmdir", { path: E2.REKEY_DIR }, { method: "POST" });
  if (!rd.ok && rd.status !== 404) await okRaw(rd);
  const fin = await io.api("POST", "/api/e2ee/rekey", { action: "finish" });
  log(`re-key finished: the drive now uses key ${fin.epoch}`);
  return fin;
}
