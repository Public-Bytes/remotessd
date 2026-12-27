// Archive readers for server-side extraction (src/clone.js, "extract"): zip (stored and deflate, with zip64),
// tar and tar.gz. A reader is an async generator of entries
//   { name, type: "f" | "d" | "l" | null, exec, size, end, read() }
// where read() returns the entry's bytes (a symlink's target for "l"), end is where the next record starts
// (for resuming), and a null type is something the drive can't hold (devices, pipes, hard links).
// The archive is read through a store: { size, slice(offset, length) }.
import { Buffer } from "node:buffer";
import zlib from "node:zlib";

const PIECE = 4 * 1024 * 1024;
export const bad = (m) => Object.assign(new Error(m), { permanent: true });

const tarSum = (h) => { let s = 0; for (let i = 0; i < 512; i++) s += i >= 148 && i < 156 ? 32 : h[i]; return s; };
const tarHeader = (h) => h.length === 512 && tarSum(h) === parseInt(h.toString("latin1", 148, 156).replace(/\0.*$/, "").trim(), 8);
// The format from the first bytes of the file (the name is never consulted), or null.
export function detect(head) {
  if (head[0] === 0x50 && head[1] === 0x4b) return "zip";
  if (head[0] === 0x1f && head[1] === 0x8b) return "tgz";
  return tarHeader(head) ? "tar" : null;
}

// The archive as a byte stream from offset `from`, one piece at a time.
export const streamOf = (store, from = 0) => new ReadableStream({
  async pull(c) {
    if (from >= store.size) return c.close();
    const b = await store.slice(from, Math.min(PIECE, store.size - from));
    if (!b.length) throw bad("the archive is damaged: a part of it is missing");
    from += b.length;
    c.enqueue(b);
  },
});

// A stream read in exact counts; pos is the offset of the next byte (pos0 + bytes taken).
export class Bytes {
  constructor(stream, pos0 = 0) { this.r = stream.getReader(); this.buf = Buffer.alloc(0); this.at = 0; this.pos = pos0; }
  async take(n, keep = true) {
    const parts = [];
    for (let need = n; need > 0;) {
      if (this.at >= this.buf.length) {
        const { value, done } = await this.r.read();
        if (done) break;
        this.buf = Buffer.from(value.buffer, value.byteOffset, value.length); this.at = 0;
      }
      const s = this.buf.subarray(this.at, this.at + need);
      this.at += s.length; need -= s.length; this.pos += s.length;
      if (keep) parts.push(s);
    }
    return parts.length === 1 ? parts[0] : Buffer.concat(parts);
  }
  close() { return this.r.cancel().catch(() => {}); }
}

// ---------- zip ----------

// Where the central directory is and how many entries it lists: { total, start, end }.
export async function zipIndex(store) {
  const n = Math.min(store.size, 65557), tail = await store.slice(store.size - n, n);
  const e = tail.lastIndexOf(Buffer.from([0x50, 0x4b, 5, 6]));
  if (e < 0) throw bad("the zip file is damaged: it has no end record");
  let total = tail.readUInt16LE(e + 10), size = tail.readUInt32LE(e + 12), start = tail.readUInt32LE(e + 16);
  if (total === 0xffff || start === 0xffffffff) { // zip64: the locator in front of the end record points at the real one
    if (e < 20 || tail.readUInt32LE(e - 20) !== 0x07064b50) throw bad("the zip file is damaged: bad zip64 end record");
    const z = await store.slice(Number(tail.readBigUInt64LE(e - 12)), 56);
    if (z.length < 56 || z.readUInt32LE(0) !== 0x06064b50) throw bad("the zip file is damaged: bad zip64 end record");
    total = Number(z.readBigUInt64LE(32)); size = Number(z.readBigUInt64LE(40)); start = Number(z.readBigUInt64LE(48));
  }
  return { total, start, end: start + size };
}

// The entries from the central directory record at pos on.
export async function* zipEntries(store, pos, end) {
  while (pos < end) {
    const h = await store.slice(pos, 46);
    if (h.length < 46 || h.readUInt32LE(0) !== 0x02014b50) throw bad("the zip file is damaged: its file list is unreadable");
    const flags = h.readUInt16LE(8), method = h.readUInt16LE(10), nl = h.readUInt16LE(28), xl = h.readUInt16LE(30), cl = h.readUInt16LE(32);
    let csize = h.readUInt32LE(20), usize = h.readUInt32LE(24), off = h.readUInt32LE(42);
    const v = await store.slice(pos + 46, nl + xl), name = v.toString("utf8", 0, nl);
    if (csize === 0xffffffff || usize === 0xffffffff || off === 0xffffffff) { // zip64 extra field: the sizes and offset that didn't fit
      for (let x = nl; x + 4 <= v.length; x += 4 + v.readUInt16LE(x + 2)) {
        if (v.readUInt16LE(x) !== 1) continue;
        let p = x + 4;
        if (usize === 0xffffffff) { usize = Number(v.readBigUInt64LE(p)); p += 8; }
        if (csize === 0xffffffff) { csize = Number(v.readBigUInt64LE(p)); p += 8; }
        if (off === 0xffffffff) off = Number(v.readBigUInt64LE(p));
      }
    }
    pos += 46 + nl + xl + cl;
    const mode = h.readUInt16LE(4) >> 8 === 3 ? h.readUInt32LE(38) >>> 16 : 0, fmt = mode & 0o170000; // Unix modes, when the zip came from a Unix system
    yield {
      name, size: usize, end: pos, exec: !!(mode & 0o100),
      type: fmt === 0o120000 ? "l" : fmt === 0o040000 || name.endsWith("/") ? "d" : !fmt || fmt === 0o100000 ? "f" : null,
      async read() {
        if (flags & 1) throw bad("the zip file is encrypted with a password");
        if (method !== 0 && method !== 8) throw bad(`${name} uses a zip compression method that isn't supported (${method})`);
        const l = await store.slice(off, 30);
        if (l.length < 30 || l.readUInt32LE(0) !== 0x04034b50) throw bad("the zip file is damaged: a file's header is missing");
        const data = await store.slice(off + 30 + l.readUInt16LE(26) + l.readUInt16LE(28), csize);
        if (data.length !== csize) throw bad("the zip file is damaged: it ends early");
        if (!method) return data;
        try { // never more than the size the entry declares
          const out = zlib.inflateRawSync(data, { maxOutputLength: Math.max(usize, 1) });
          if (out.length === usize) return out;
        } catch {}
        throw bad(`${name} is damaged in the zip file`);
      },
    };
  }
}

// ---------- tar ----------

const cstr = (b, a, z) => b.toString("utf8", a, z).replace(/\0.*$/s, "");
const TYPES = { 0: "f", 7: "f", 5: "d", 2: "l" };

// The entries of a tar stream (a Bytes), with GNU long names and pax headers applied.
export async function* tarEntries(r) {
  let next = {}; // path, linkpath and size from the extended header in front of an entry
  for (;;) {
    const h = await r.take(512);
    if (h.length < 512 || h.every((x) => x === 0)) return;
    if (!tarHeader(h)) throw bad("the tar file is damaged, or the file isn't a tar file");
    const type = String.fromCharCode(h[156] || 48);
    let size = h[124] & 0x80 ? Number(h.readBigUInt64BE(128)) : parseInt(cstr(h, 124, 136).trim() || "0", 8);
    if (type === "x" || type === "g" || type === "L" || type === "K") {
      const body = await r.take(size);
      await r.take((512 - (size % 512)) % 512, false);
      if (type === "L") next.path = cstr(body, 0, body.length);
      else if (type === "K") next.linkpath = cstr(body, 0, body.length);
      else if (type === "x") {
        for (let p = 0; p < body.length;) { // "<length> key=value\n", the length counting its own digits
          const len = Number(body.toString("latin1", p, body.indexOf(32, p)));
          if (!(len > 0)) break;
          const rec = body.toString("utf8", body.indexOf(32, p) + 1, p + len - 1), eq = rec.indexOf("=");
          if (rec.slice(0, eq) === "path") next.path = rec.slice(eq + 1);
          else if (rec.slice(0, eq) === "linkpath") next.linkpath = rec.slice(eq + 1);
          else if (rec.slice(0, eq) === "size") next.size = Number(rec.slice(eq + 1));
          p += len;
        }
      }
      continue;
    }
    if (next.size != null) size = next.size;
    const prefix = h.toString("latin1", 257, 263) === "ustar\0" ? cstr(h, 345, 500) : "";
    const name = next.path ?? (prefix ? prefix + "/" : "") + cstr(h, 0, 100), link = next.linkpath ?? cstr(h, 157, 257);
    const pad = (512 - (size % 512)) % 512;
    let used = false;
    yield {
      name, size, type: TYPES[type] ?? null, exec: !!(parseInt(cstr(h, 100, 108).trim() || "0", 8) & 0o100), end: r.pos + size + pad,
      read: async () => { used = true; return type === "2" ? Buffer.from(link) : r.take(size); },
    };
    if (!used) await r.take(size, false);
    await r.take(pad, false);
    next = {};
  }
}

// ---------- names ----------

// The entry's path inside the destination folder. A name that is absolute, has a NUL or has a .. part is
// refused; the archive is rejected rather than skipped, since such a name is only there to write elsewhere.
export function entryPath(name) {
  const s = String(name).replace(/\\/g, "/");
  if (s.startsWith("/") || /^[a-z]:/i.test(s) || s.includes("\0") || s.split("/").includes("..")) throw bad(`the archive has a path that goes outside the folder: ${s.slice(0, 100)}`);
  return s.split("/").filter((p) => p && p !== ".").join("/");
}
// A symlink at rel (a path inside the destination) whose target is relative and doesn't climb out of it.
export function linkInside(rel, target) {
  if (!target || target.startsWith("/") || target.includes("\0")) return false;
  let depth = rel.split("/").length - 1;
  for (const p of target.split("/")) if (p === "..") { if (--depth < 0) return false; } else if (p && p !== ".") depth++;
  return true;
}
