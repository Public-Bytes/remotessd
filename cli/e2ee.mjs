// End-to-end encryption for an encrypted remoteSSD drive: the same format as mount/e2ee.go (docs/e2ee.md).
// Pure JavaScript (noble libraries), so it runs in Node and in browsers.
//
// The drive key (32 bytes) is stored on the drive only inside envelopes: encrypted to each device's or agent's
// X-Wing public key (ML-KEM-768 combined with X25519). Keys derived from it with HKDF-SHA256:
//   content  AES-256-GCM, nonce = HMAC-SHA256(content-iv, plaintext)[:12]; ciphertext = nonce || sealed
//   names    each path component: SIV = HMAC-SHA256(name-iv, name)[:16], AES-256-CTR, base64url(SIV || ct)
//   hashes   a SHA-256 encrypted as two chained AES-256 blocks, for chunk keys and inline-file hashes
import { ml_kem768_x25519 as xwing } from "@noble/post-quantum/hybrid.js";
import { gcm, ctr, ecb } from "@noble/ciphers/aes.js";
import { hkdf } from "@noble/hashes/hkdf.js";
import { hmac } from "@noble/hashes/hmac.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { randomBytes } from "@noble/hashes/utils.js";

const te = new TextEncoder(), td = new TextDecoder("utf-8", { fatal: true });
export const OVERHEAD = 28;
export const ENV_ALG = "X-Wing(ML-KEM-768,X25519)+AES-256-GCM";
const CONTENT_AAD = te.encode("remotessd-e2ee-v1 content");
// The platform's native crypto (Workers, browsers, Node.js 20+). sealFast, openFast and shaHex give the same
// bytes as the JavaScript versions and use far less CPU on big contents; without it they fall back to those.
const subtle = globalThis.crypto && globalThis.crypto.subtle;
export async function shaHex(b) { return hex.enc(subtle ? new Uint8Array(await subtle.digest("SHA-256", b)) : sha256(b)); }

export const b64 = {
  enc: (b) => { let s = ""; for (const x of b) s += String.fromCharCode(x); return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, ""); },
  dec: (s) => { if (!/^[A-Za-z0-9_-]*$/.test(s)) throw new Error("bad base64url"); const t = atob(s.replace(/-/g, "+").replace(/_/g, "/")); return Uint8Array.from(t, (c) => c.charCodeAt(0)); },
};
export const hex = {
  enc: (b) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join(""),
  dec: (s) => Uint8Array.from(s.match(/../g) || [], (h) => parseInt(h, 16)),
};
const cat = (...a) => { const o = new Uint8Array(a.reduce((n, x) => n + x.length, 0)); let i = 0; for (const x of a) { o.set(x, i); i += x.length; } return o; };
const eq = (a, b) => { if (a.length !== b.length) return false; let d = 0; for (let i = 0; i < a.length; i++) d |= a[i] ^ b[i]; return d === 0; };

// ---------- X-Wing keys and envelopes ----------

export function newSeed() { return randomBytes(32); }
export function keyFromSeed(seed) {
  if (seed.length !== 32) throw new Error("seed must be 32 bytes");
  const { publicKey } = xwing.keygen(seed);
  return { seed, pk: publicKey, fp: fingerprint(publicKey) };
}
export const fingerprint = (pk) => hex.enc(sha256(pk).slice(0, 16));
const envAAD = (drive, fp) => te.encode(`remotessd-e2ee-v1 envelope|${drive}|${fp}`);

export function sealEnvelope(driveKey, pk, drive) {
  const { cipherText, sharedSecret } = xwing.encapsulate(pk);
  const n = randomBytes(12);
  const w = gcm(sharedSecret, n, envAAD(drive, fingerprint(pk))).encrypt(driveKey);
  return { v: 1, alg: ENV_ALG, ct: b64.enc(cipherText), n: b64.enc(n), w: b64.enc(w) };
}
export function openEnvelope(key, env, drive) {
  if (!env || env.v !== 1 || env.alg !== ENV_ALG) throw new Error("unknown envelope format");
  const ss = xwing.decapsulate(b64.dec(env.ct), key.seed);
  let dk;
  try { dk = gcm(ss, b64.dec(env.n), envAAD(drive, key.fp)).decrypt(b64.dec(env.w)); } catch { dk = null; }
  if (!dk || dk.length !== 32) throw new Error("this key can't open the drive key (envelope for another key, or tampered)");
  return dk;
}

// ---------- drive crypto ----------

const sub = (dk, label) => hkdf(sha256, dk, te.encode("remotessd-e2ee-v1"), te.encode(label), 32);

export function driveCrypt(dk) {
  if (dk.length !== 32) throw new Error("drive key must be 32 bytes");
  const kc = sub(dk, "content-enc"), kci = sub(dk, "content-iv"), kn = sub(dk, "name-enc"), kni = sub(dk, "name-iv"), kh = sub(dk, "hash-enc");
  // Content-defined chunking table from the drive key, so chunk lengths don't reveal known files (cdc.mjs).
  const gb = hkdf(sha256, dk, te.encode("remotessd-e2ee-v1"), te.encode("cdc-gear"), 1024);
  const gear = new Uint32Array(256).map((_, i) => ((gb[4 * i] << 24) | (gb[4 * i + 1] << 16) | (gb[4 * i + 2] << 8) | gb[4 * i + 3]) >>> 0);
  const blk = { encrypt: (b) => ecb(kh, { disablePadding: true }).encrypt(b), decrypt: (b) => ecb(kh, { disablePadding: true }).decrypt(b) };
  let native = null; // the content keys as CryptoKeys, imported on first use
  const nkeys = () => (native ||= Promise.all([
    subtle.importKey("raw", kc, "AES-GCM", false, ["encrypt", "decrypt"]),
    subtle.importKey("raw", kci, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]),
  ]));
  const c = {
    gear,
    // sealContent and openContent with native crypto: the same nonce (HMAC of the plaintext) and output.
    async sealFast(pt) {
      if (!subtle || !pt.length) return c.sealContent(pt);
      const [k, h] = await nkeys();
      const n = new Uint8Array(await subtle.sign("HMAC", h, pt)).slice(0, 12);
      return cat(n, new Uint8Array(await subtle.encrypt({ name: "AES-GCM", iv: n, additionalData: CONTENT_AAD }, k, pt)));
    },
    async openFast(ct) {
      if (!subtle || !ct.length) return c.openContent(ct);
      if (ct.length < OVERHEAD) throw new Error("content failed authentication");
      const [k] = await nkeys();
      try { return new Uint8Array(await subtle.decrypt({ name: "AES-GCM", iv: ct.slice(0, 12), additionalData: CONTENT_AAD }, k, ct.subarray(12))); }
      catch { throw new Error("content failed authentication"); }
    },
    sealContent(pt) {
      if (!pt.length) return new Uint8Array(0);
      const n = hmac(sha256, kci, pt).slice(0, 12);
      return cat(n, gcm(kc, n, CONTENT_AAD).encrypt(pt));
    },
    openContent(ct) {
      if (!ct.length) return new Uint8Array(0);
      if (ct.length < OVERHEAD) throw new Error("content failed authentication");
      try { return gcm(kc, ct.slice(0, 12), CONTENT_AAD).decrypt(ct.slice(12)); } catch { throw new Error("content failed authentication"); }
    },
    encName(name) {
      if (name === "" || name === "." || name === "..") return name;
      const p = te.encode(name), siv = hmac(sha256, kni, p).slice(0, 16);
      return b64.enc(cat(siv, ctr(kn, siv).encrypt(p)));
    },
    decName(tok) {
      if (tok === "" || tok === "." || tok === "..") return tok;
      let raw;
      try { raw = b64.dec(tok); } catch { raw = null; }
      if (!raw || raw.length <= 16) throw new Error("name was not encrypted with this drive's key");
      const siv = raw.slice(0, 16), p = ctr(kn, siv).decrypt(raw.slice(16));
      if (!eq(hmac(sha256, kni, p).slice(0, 16), siv)) throw new Error("name was not encrypted with this drive's key");
      return td.decode(p);
    },
    encPath(p) { return !p || p === "/" || p[0] !== "/" ? p : "/" + p.slice(1).split("/").map((s) => c.encName(s)).join("/"); },
    decPath(p) { return !p || p === "/" || p[0] !== "/" ? p : "/" + p.slice(1).split("/").map((s) => c.decName(s)).join("/"); },
    encHash(h) {
      if (!/^[0-9a-f]{64}$/.test(h)) return h;
      const r = hex.dec(h), a = blk.encrypt(r.slice(0, 16)), x = r.slice(16).map((v, i) => v ^ a[i]);
      return hex.enc(cat(a, blk.encrypt(x)));
    },
    decHash(h) {
      if (!/^[0-9a-f]{64}$/.test(h)) return h;
      const r = hex.dec(h), a = blk.decrypt(r.slice(0, 16)), x = blk.decrypt(r.slice(16)).map((v, i) => v ^ r[i]);
      return hex.enc(cat(a, x));
    },
    encChunkKey(k) { const i = k.lastIndexOf("/"); return k.slice(0, i + 1) + c.encHash(k.slice(i + 1)); },
    decChunkKey(k) { const i = k.lastIndexOf("/"); return k.slice(0, i + 1) + c.decHash(k.slice(i + 1)); },
  };
  return c;
}

export const plainSize = (n) => (n <= OVERHEAD ? 0 : n - OVERHEAD);
export const newDriveKey = () => randomBytes(32);

// Key files: { v: 1, seed } as JSON. A recovery kit is the same seed written as groups of base32 letters.
export const keyFileText = (seed) => JSON.stringify({ v: 1, seed: b64.enc(seed) }) + "\n";
export function parseKeyFile(text) {
  const j = JSON.parse(text);
  if (j.v !== 1 || typeof j.seed !== "string") throw new Error("not a remoteSSD key file");
  return keyFromSeed(b64.dec(j.seed));
}
const B32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
export function recoveryText(seed) {
  let bits = "", out = "";
  for (const x of seed) bits += x.toString(2).padStart(8, "0");
  bits = bits.padEnd(Math.ceil(bits.length / 5) * 5, "0");
  for (let i = 0; i < bits.length; i += 5) out += B32[parseInt(bits.slice(i, i + 5), 2)];
  return out.match(/.{1,4}/g).join("-");
}
export function parseRecovery(text) {
  const s = text.toUpperCase().replace(/[^A-Z2-7]/g, "");
  let bits = "";
  for (const ch of s) bits += B32.indexOf(ch).toString(2).padStart(5, "0");
  const b = Uint8Array.from(bits.slice(0, 256).match(/.{8}/g) || [], (x) => parseInt(x, 2));
  if (b.length !== 32) throw new Error("a recovery kit has 52 letters and digits");
  return keyFromSeed(b);
}

// ---------- translating drive answers (the same as mount/e2ee_api.go) ----------

const fromB64std = (s) => Uint8Array.from(atob(s), (ch) => ch.charCodeAt(0));
const toB64std = (b) => { let s = ""; for (const x of b) s += String.fromCharCode(x); return btoa(s); };
export function openLink(c, bytes) { return c.openContent(b64.dec(td.decode(bytes))); }
export const sealLink = (c, target) => b64.enc(c.sealContent(te.encode(target)));

// Turns every entry in a JSON answer (anything with a path) back into plaintext: paths, sizes, hashes,
// chunk keys and inline bytes. `next`, `cursor` and `after` are position markers and stay as they came.
// An entry in a list whose name this key can't decrypt (a re-key's copy in REKEY_DIR, or a file already
// re-encrypted with a newer key) is left out of the list. prefix: paths start with it before the encrypted part.
export const REKEY_DIR = "/.rssd-rekey";
export function decodeAnswer(c, v, prefix = "") {
  if (Array.isArray(v)) {
    for (let i = v.length - 1; i >= 0; i--) {
      const x = v[i];
      if (x && typeof x === "object" && !Array.isArray(x) && "path" in x) {
        try { decodeAnswer(c, x, prefix); } catch (e) { if (e.skip) v.splice(i, 1); else throw e; }
      } else decodeAnswer(c, x, prefix);
    }
    return v;
  }
  if (!v || typeof v !== "object") return v;
  const entry = "path" in v;
  if (entry) decodeEntry(c, v, prefix);
  if (Array.isArray(v.missing)) v.missing = v.missing.map((k) => (typeof k === "string" ? c.decChunkKey(k) : k));
  for (const [k, x] of Object.entries(v)) {
    if ((entry && (k === "chunks" || k === "data")) || k === "next" || k === "cursor" || k === "after") continue;
    if (x && typeof x === "object") decodeAnswer(c, x, prefix);
  }
  return v;
}
const unprefix = (p, prefix) => (!prefix ? p : p === prefix ? "/" : p.startsWith(prefix + "/") ? p.slice(prefix.length) : null);
function decodeEntry(c, m, prefix) {
  for (const k of ["path", "parent", "to"]) {
    if (typeof m[k] !== "string" || !m[k]) continue;
    const p = unprefix(m[k], prefix);
    try { if (p === null) throw new Error("outside"); m[k] = c.decPath(p); }
    catch { const e = new Error(`can't decrypt the name ${m[k]}`); e.skip = true; throw e; }
  }
  if (typeof m.hash === "string") m.hash = c.decHash(m.hash);
  let chunked = false;
  if (Array.isArray(m.chunks) && m.chunks.length) {
    chunked = true;
    let total = 0;
    for (const p of m.chunks) { if (!Array.isArray(p)) continue; if (typeof p[0] === "string") p[0] = c.decChunkKey(p[0]); p[1] = plainSize(Number(p[1])); total += p[1]; }
    if (m.kind === "f" || !m.kind) m.size = total;
  }
  if (typeof m.data === "string" && m.data) {
    const raw = fromB64std(m.data);
    const pt = m.kind === "l" ? openLink(c, raw) : c.openContent(raw);
    m.data = toB64std(pt);
    if ("size" in m) m.size = pt.length;
    return;
  }
  if ("size" in m && !chunked) {
    if (m.kind === "f") m.size = plainSize(Number(m.size));
    else if (m.kind === "l") m.size = plainSize(Math.floor(Number(m.size) * 3 / 4));
  }
}
// Encrypts the paths in a request's query.
export function encodeQuery(c, q, prefix = "") {
  const o = { ...q };
  for (const k of ["path", "to"]) if (typeof o[k] === "string" && o[k]) o[k] = prefix + (prefix && o[k] === "/" ? "" : c.encPath(o[k]));
  if (typeof o.target === "string" && o.target) o.target = sealLink(c, o.target);
  if (typeof o.k === "string" && o.k) o.k = c.encChunkKey(o.k);
  return o;
}
// The code a new device shows and the approving device types: 80 bits of the new key's fingerprint, so a
// drive that swapped in its own public key would need a matching fingerprint prefix.
export const linkCode = (fp) => fp.slice(0, 20).toUpperCase().match(/.{4}/g).join("-");
