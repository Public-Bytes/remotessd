// Requests from clients that don't encrypt, on an encrypted drive whose key the server holds (e2ee-server.js).
// The Worker does what an encrypting client does (cli/e2ee-client.mjs, mount/e2ee_api.go): it encrypts paths,
// seals file contents and chunks, names chunks by the encrypted hash of their plaintext, and sends the request
// on with the drive key's number; the answer comes back with plaintext paths, sizes, hashes and bytes. The
// drive's own rules (scope, read-only keys, limits) still run on every step.
import * as E2 from "../../cli/e2ee.mjs";
import { encClient, DriveError } from "../../cli/e2ee-client.mjs";
import { cut } from "../../cli/cdc.mjs";
import { serverKey, serverCrypt } from "./e2ee-server.js";

const te = new TextEncoder(), td = new TextDecoder();
const hexOf = async (b) => [...new Uint8Array(await crypto.subtle.digest("SHA-256", b))].map((x) => x.toString(16).padStart(2, "0")).join("");
const J = (v, status = 200, headers = {}) => new Response(JSON.stringify(v), { status, headers: { "content-type": "application/json", ...headers } });

// What the Worker knows about a drive, per isolate: whether requests without a key number are translated
// here, with which key. A drive that isn't encrypted is asked again after a short while, so turning
// encryption on reaches every isolate quickly; an encrypted one is kept until its key number changes.
const STATE = new Map();
export async function e2eeState(env, stub, drive, auth, fresh = false) {
  const now = Date.now(), s = STATE.get(drive);
  if (!fresh && s && s.until > now) return s;
  let st = { crypt: null, until: now + 10_000 };
  if (serverKey(env)) {
    const r = await stub.op("e2ee_srv", {}, { h: auth.h, ip: auth.ip });
    if (r && r.status === 200 && r.e2ee) {
      st = r.envelope ? { crypt: serverCrypt(env, drive, r.epoch, r.envelope), epoch: r.epoch, until: now + 300_000 } : { crypt: null, e2ee: true, until: now + 60_000 };
    }
  }
  if (STATE.size > 20000) STATE.clear();
  STATE.set(drive, st);
  return st;
}
export const forgetState = (drive) => STATE.delete(drive);
// Only what this isolate already knows: the state of an encrypted drive it translates for, else null.
export const knownState = (drive) => { const s = STATE.get(drive); return s && s.crypt && s.until > Date.now() ? s : null; };

// The plaintext entry for a version or deleted-file row (they carry no path, so decodeAnswer leaves them).
function plainRow(c, v) {
  if (!v) return v;
  if (typeof v.hash === "string") v.hash = c.decHash(v.hash);
  if (Array.isArray(v.chunks) && v.chunks.length) {
    v.chunks = v.chunks.map(([k, n, ...r]) => [c.decChunkKey(k), E2.plainSize(Number(n)), ...r]);
    v.size = v.chunks.reduce((t, x) => t + x[1], 0);
  } else if (v.size != null) v.size = E2.plainSize(Number(v.size));
  return v;
}

async function gunzip(bytes) {
  const s = new Response(bytes).body.pipeThrough(new DecompressionStream("gzip"));
  return new Uint8Array(await new Response(s).arrayBuffer());
}

// Re-encodes a batch body: 4-byte header length, JSON header {items}, then inline files' bytes.
function batchBody(c, body) {
  const hl = new DataView(body.buffer, body.byteOffset).getUint32(0);
  const hdr = JSON.parse(td.decode(body.subarray(4, 4 + hl)));
  let data = body.subarray(4 + hl);
  const parts = [];
  return (async () => {
    for (const it of hdr.items || []) {
      for (const k of ["path", "to", "from"]) if (typeof it[k] === "string") it[k] = c.encPath(it[k]);
      if (typeof it.target === "string") it.target = E2.sealLink(c, it.target);
      const f = it.f;
      if (!f) continue;
      if (f.len != null) {
        const pt = data.subarray(0, f.len); data = data.subarray(f.len);
        const ct = await c.sealFast(pt);
        f.len = ct.length; f.hash = c.encHash(await hexOf(pt));
        parts.push(ct);
      } else encChunks(c, f);
    }
    const hj = te.encode(JSON.stringify(hdr));
    const out = new Uint8Array(4 + hj.length + parts.reduce((t, p) => t + p.length, 0));
    new DataView(out.buffer).setUint32(0, hj.length); out.set(hj, 4);
    let o = 4 + hj.length; for (const p of parts) { out.set(p, o); o += p.length; }
    return out;
  })();
}
function encChunks(c, f) {
  if (!Array.isArray(f.chunks)) return;
  f.chunks = f.chunks.map(([k, n, ...r]) => [c.encChunkKey(k), Number(n) > 0 ? Number(n) + E2.OVERHEAD : 0, ...r]);
  f.size = f.chunks.reduce((t, x) => t + x[1], 0);
}

// Byte range of a read: Range: bytes=a-b (or a-, or -n), or ?off=&len=. Returns null for the whole file.
function rangeOf(req, q, size) {
  const rh = (req.headers.get("range") || "").match(/^bytes=(\d*)-(\d*)$/);
  let start = 0, end = size;
  if (rh && (rh[1] || rh[2])) {
    if (rh[1]) { start = Number(rh[1]); if (rh[2]) end = Math.min(Number(rh[2]) + 1, size); }
    else start = Math.max(size - Number(rh[2]), 0);
  } else if (q.off != null) {
    start = Number(q.off);
    if (q.len != null) end = Math.min(start + Number(q.len), size);
  } else return null;
  return { start, end };
}

// Answers one request. run(request) hands an inner request to the drive (with auth already set up);
// body: the request's bytes, read once by the caller.
export async function proxyRequest({ op, req, u, body, crypt: c, epoch, drive, auth, run, inner }) {
  const call = (o, q = {}, init = {}) => {
    const url = new URL(`https://drive.internal/d/${drive}/${o}`);
    for (const [k, v] of Object.entries(q)) if (v != null && v !== "") url.searchParams.set(k, String(v));
    const h = new Headers(inner);
    // The client's range, body and compression headers describe its own request, not this one.
    for (const k of ["range", "content-length", "content-type", "content-encoding", "x-gz", "x-e2ee"]) h.delete(k);
    for (const [k, v] of Object.entries(init.headers || {})) if (k !== "x-e2ee") h.set(k, v);
    auth.op = o; auth.method = init.method || "GET"; auth.e2ee = String(epoch); auth.proxy = 1;
    return run(new Request(url, { method: init.method || "GET", headers: h, body: init.body }));
  };
  const cl = encClient({ fetch: call, cut, log() {} }, { c, epoch }, { drive });
  const q = Object.fromEntries(u.searchParams);
  delete q.key; delete q.ticket; delete q.dl;
  const relay = async (r, fix) => {
    const ct = r.headers.get("content-type") || "";
    if (!ct.includes("json")) { // only JSON is translated; a drive's raw bytes never go back as they are
      if (r.ok) return J({ errno: "EIO", error: "unexpected answer from the drive" }, 500);
      return J({ errno: "EIO", error: `the drive answered ${r.status}` }, r.status);
    }
    let v = await r.json();
    try { v = E2.decodeAnswer(c, v); if (fix) fix(v); } catch (e) { return J({ errno: "EIO", error: "an answer couldn't be decrypted: " + e.message }, 500); }
    return J(v, r.status);
  };
  const fail = (e) => (e instanceof DriveError ? J(e.body && Object.keys(e.body).length ? e.body : { errno: e.errno || "EIO", error: e.message }, e.status || 500) : J({ errno: "EIO", error: String(e && e.message || e) }, 500));
  const method = req.method;

  try {
    switch (op) {
      case "write": {
        let data = body;
        if (req.headers.get("x-gz") === "1") data = await gunzip(data);
        // Encrypted drives can't merge text the server can't read, so a save from an older base replaces
        // the file (the older version stays in history), as on any encrypted drive.
        return J(await cl.write(q.path, data, { ifVersion: q.ifVersion, mode: q.mode, mtime: q.mtime }));
      }
      case "commit": {
        const f = JSON.parse(td.decode(body));
        encChunks(c, f);
        return relay(await call("commit", E2.encodeQuery(c, q), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ size: f.size, chunks: f.chunks }) }));
      }
      case "chunk": {
        if (method === "PUT") {
          let pt = body;
          if (req.headers.get("x-gz") === "1") pt = await gunzip(pt);
          const key = `${drive}/c/${await hexOf(pt)}`;
          if (q.k && q.k !== key) return J({ error: "bad key" }, 400);
          const r = await call("chunk", { k: c.encChunkKey(key) }, { method: "PUT", body: await c.sealFast(pt) });
          if (!r.ok) return r;
          const v = await r.json();
          return J({ ...v, key, size: pt.length });
        }
        if (!q.k) return J({ error: "bad key" }, 400);
        let pt;
        try { pt = await cl.readChunk(q.k); } catch (e) { return fail(e); }
        const rg = rangeOf(req, q, pt.length);
        return new Response(rg ? pt.subarray(rg.start, rg.end) : pt, { status: rg && req.headers.get("range") ? 206 : 200 });
      }
      case "read": return await read();
      case "search": // the drive searches its encrypted index (src/search.js) and answers like any other request
        return relay(await call("search", E2.encodeQuery(c, q)));
      case "versions":
        return relay(await call("versions", E2.encodeQuery(c, q)), (v) => { plainRow(c, v.current); (v.versions || []).forEach((x) => plainRow(c, x)); });
      case "deleted":
        return relay(await call("deleted", E2.encodeQuery(c, q)), (v) => { for (const f of v.files || []) if (f.size != null) f.size = E2.plainSize(Number(f.size)); });
      case "readmany": {
        const b = JSON.parse(td.decode(body));
        return relay(await call("readmany", {}, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ paths: (b.paths || []).map((p) => c.encPath(p)) }) }));
      }
      case "clone": { // POST {path, url, ref, depth, token}: the job encrypts what it writes (src/clone.js)
        if (method !== "POST") return relay(await call("clone", E2.encodeQuery(c, q)));
        const b = JSON.parse(td.decode(body));
        if (typeof b.path === "string") b.path = c.encPath(b.path);
        return relay(await call("clone", {}, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(b) }));
      }
      case "extract": // ?path=<archive>&to=<folder> (POST starts, GET ?job= reports): both paths are encrypted here; the job encrypts what it writes (src/clone.js)
        return relay(await call("extract", E2.encodeQuery(c, q), { method }));
      case "batch":
        return relay(await call("batch", E2.encodeQuery(c, q), { method: "POST", body: await batchBody(c, body) }));
      default:
        return relay(await call(op, E2.encodeQuery(c, q), { method, headers: req.headers.get("content-type") ? { "content-type": req.headers.get("content-type") } : {}, body: body && body.length ? body : undefined }));
    }
  } catch (e) { return fail(e); }

  // A file's bytes (or a link's target), opened here. Big files stream chunk by chunk, fetching only the
  // chunks a range covers.
  async function read() {
    const r = await call("read", E2.encodeQuery(c, { path: q.path, vid: q.vid, version: q.version, inlineOnly: 1 }));
    if (r.status !== 200) return relay(r);
    const md = JSON.parse(r.headers.get("x-meta") || "{}");
    const raw = new Uint8Array(await r.arrayBuffer());
    let chunks = null;
    if (md.kind === "f" && !md.inline) {
      if (q.vid != null || q.version != null) {
        const h = await cl.json("versions", { path: q.path, limit: 1000 });
        plainRow(c, h.current); (h.versions || []).forEach((x) => plainRow(c, x));
        const v = [h.current, ...(h.versions || [])].find((x) => x && (q.vid != null ? x.vid === Number(q.vid) : x.version === Number(q.version)));
        chunks = v && v.chunks;
      } else chunks = (await cl.stat(q.path)).chunks;
      if (!chunks) return J({ errno: "EIO", error: "the file's chunk list is missing" }, 500);
    }
    E2.decodeAnswer(c, md);
    let pt = null, size;
    if (!chunks) { pt = md.kind === "l" ? E2.openLink(c, raw) : c.openContent(raw); size = pt.length; }
    else size = chunks.reduce((t, x) => t + x[1], 0);
    md.size = size;
    const headers = { "x-meta": JSON.stringify(md).replace(/[\u007f-￿]/g, (ch) => "\\u" + ch.charCodeAt(0).toString(16).padStart(4, "0")), "accept-ranges": "bytes" };
    const rg = rangeOf(req, q, size);
    if (rg && (rg.start >= size && size > 0 || rg.start > rg.end)) return J({ errno: "ERANGE", size }, 416, { ...headers, "content-range": `bytes */${size}` });
    const start = rg ? rg.start : 0, end = rg ? rg.end : size;
    if (rg) headers["content-range"] = `bytes ${start}-${Math.max(end - 1, start)}/${size}`;
    const status = rg ? 206 : 200;
    if (pt) return new Response(pt.subarray(start, end), { status, headers });
    // chunks here are [plaintext key, plaintext size] (decoded by cl.stat / cl.json)
    const segs = [];
    for (let i = 0, cs = 0; i < chunks.length && cs < end; cs += chunks[i][1], i++) {
      const [k, n] = chunks[i];
      const a0 = Math.max(start, cs) - cs, a1 = Math.min(end, cs + n) - cs;
      if (a1 > a0) segs.push({ k, a0, a1 });
    }
    let i = 0;
    const stream = new ReadableStream({
      async pull(ctl) {
        if (i >= segs.length) { ctl.close(); return; }
        const s = segs[i++];
        try { ctl.enqueue((await cl.readChunk(s.k)).subarray(s.a0, s.a1)); } catch (e) { ctl.error(e); }
      },
    });
    return new Response(stream.pipeThrough(new FixedLengthStream(end - start)), { status, headers });
  }
}
