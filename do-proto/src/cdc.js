// Content-defined chunking (FastCDC with normalized chunking, 32-bit gear hash).
// A cut point depends only on the last 32 bytes before it, so inserting or deleting bytes changes
// only the chunks around the edit; the chunks after it line up again and keep their hashes.
// The same function is in mount/cdc.go. Both must give the same cut points (the gear table comes
// from the same xorshift32 sequence), or the two clients would store the same file differently.
export const CDC_MIN = 256 * 1024;
export const CDC_AVG = 1024 * 1024;
export const CDC_MAX = 4 * 1024 * 1024;

const GEAR = new Uint32Array(256);
{
  let x = 0x9e3779b9;
  for (let i = 0; i < 256; i++) {
    x ^= x << 13; x >>>= 0; x ^= x >>> 17; x ^= x << 5; x >>>= 0;
    GEAR[i] = x;
  }
}
// Masks use the high bits, which depend on the most bytes. avg = 2^20: the strict mask (before
// avg) has 22 bits and the loose one (after avg) 18 bits.
const topBits = (n) => ((0xffffffff << (32 - n)) >>> 0);
const MASK_S = topBits(22);
const MASK_L = topBits(18);

// Length of the next chunk at the start of b. b must hold CDC_MAX bytes, or all the rest of the data.
export function cut(b) {
  let n = b.length;
  if (n <= CDC_MIN) return n;
  if (n > CDC_MAX) n = CDC_MAX;
  const normal = Math.min(CDC_AVG, n);
  let h = 0, i = CDC_MIN;
  for (; i < normal; i++) { h = ((h << 1) + GEAR[b[i]]) >>> 0; if ((h & MASK_S) === 0) return i + 1; }
  for (; i < n; i++) { h = ((h << 1) + GEAR[b[i]]) >>> 0; if ((h & MASK_L) === 0) return i + 1; }
  return n;
}

// Splits a whole buffer into chunks; returns [offset, length] pairs.
export function chunks(b) {
  const out = [];
  for (let off = 0; off < b.length; ) {
    const n = cut(b.subarray(off, off + CDC_MAX));
    out.push([off, n]);
    off += n;
  }
  return out;
}
