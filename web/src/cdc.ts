// Content-defined chunking (FastCDC with normalized chunking, 32-bit gear hash), the same as
// mount/cdc.go and worker/src/cdc.js: identical content gives identical chunks in every client, so a
// chunk stored by one client is never uploaded again by another. scripts/test-cdc-cross-client.mjs checks it.
const MIN = 256 * 1024, AVG = 1024 * 1024, MAX = 4 * 1024 * 1024;
const GEAR = new Uint32Array(256);
for (let i = 0, x = 0x9e3779b9; i < 256; i++) {
  x ^= x << 13; x >>>= 0; x ^= x >>> 17; x ^= x << 5; x >>>= 0;
  GEAR[i] = x;
}
const MASK_S = (0xffffffff << 10) >>> 0, MASK_L = (0xffffffff << 14) >>> 0; // 22 and 18 high bits

// Length of the next chunk at the start of b, which holds MAX bytes or all the rest of the data.
export function cut(b: Uint8Array, gear: Uint32Array = GEAR): number {
  const n = Math.min(b.length, MAX);
  if (n <= MIN) return n;
  const normal = Math.min(AVG, n);
  let h = 0, i = MIN;
  for (; i < normal; i++) { h = ((h << 1) + gear[b[i]]) >>> 0; if ((h & MASK_S) === 0) return i + 1; }
  for (; i < n; i++) { h = ((h << 1) + gear[b[i]]) >>> 0; if ((h & MASK_L) === 0) return i + 1; }
  return n;
}

const hex = (d: ArrayBuffer) => Array.from(new Uint8Array(d), (x) => x.toString(16).padStart(2, "0")).join("");

// Splits a blob into chunks { off, len, hash } (hash: SHA-256, hex).
// gear: an end-to-end encrypted drive's own table (e2ee driveCrypt().gear).
export async function split(file: Blob, gear: Uint32Array = GEAR): Promise<{ off: number; len: number; hash: string }[]> {
  const out = [];
  let buf = new Uint8Array(0);
  for (let off = 0; off < file.size; ) {
    const have = off + buf.length;
    if (buf.length < MAX && have < file.size) {
      const more = new Uint8Array(await file.slice(have, Math.min(have + MAX - buf.length, file.size)).arrayBuffer());
      const all = new Uint8Array(buf.length + more.length);
      all.set(buf); all.set(more, buf.length);
      buf = all;
    }
    const len = cut(buf, gear);
    out.push({ off, len, hash: hex(await crypto.subtle.digest("SHA-256", buf.subarray(0, len))) });
    buf = buf.subarray(len);
    off += len;
  }
  return out;
}
