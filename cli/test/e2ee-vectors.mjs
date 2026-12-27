// Checks @noble/post-quantum's X-Wing (ml_kem768_x25519) against the official test vectors
// (draft-connolly-cfrg-xwing-kem-11, Appendix C): key generation, encapsulation with the vector's
// randomness, and decapsulation.
import { readFileSync } from "node:fs";
import { ml_kem768_x25519 as xwing } from "@noble/post-quantum/hybrid.js";
import { keyFromSeed, hex, driveCrypt, shaHex } from "../e2ee.mjs";
import { sha256 } from "@noble/hashes/sha2.js";

const vs = JSON.parse(readFileSync(new URL("../../mount/testdata/xwing-vectors.json", import.meta.url), "utf8"));
let fails = 0;
const ok = (c, m) => { console.log(`${c ? "PASS" : "FAIL"} ${m}`); if (!c) fails++; };
vs.forEach((v, i) => {
  const seed = hex.dec(v.seed);
  ok(hex.enc(keyFromSeed(seed).pk) === v.pk, `vector ${i + 1}: public key from the seed`);
  const e = xwing.encapsulate(hex.dec(v.pk), hex.dec(v.eseed));
  ok(hex.enc(e.cipherText) === v.ct && hex.enc(e.sharedSecret) === v.ss, `vector ${i + 1}: encapsulation with the vector's randomness`);
  ok(hex.enc(xwing.decapsulate(hex.dec(v.ct), seed)) === v.ss, `vector ${i + 1}: decapsulation`);
});
// Native crypto (sealFast, openFast, shaHex) gives the same bytes as the JavaScript versions, both ways.
{
  const c = driveCrypt(new Uint8Array(32).map((_, i) => i * 7));
  for (const n of [0, 1, 4096, 1048576 + 3]) {
    const pt = new Uint8Array(n).map((_, i) => (i * 31 + 5) & 255);
    const js = c.sealContent(pt), nat = await c.sealFast(pt);
    ok(hex.enc(js) === hex.enc(nat), `sealFast matches sealContent (${n} bytes)`);
    ok(hex.enc(await c.openFast(js)) === hex.enc(pt) && hex.enc(c.openContent(nat)) === hex.enc(pt), `openFast and openContent open each other's output (${n} bytes)`);
    ok(await shaHex(pt) === hex.enc(sha256(pt)), `shaHex matches SHA-256 (${n} bytes)`);
  }
  const bad = await c.sealFast(new Uint8Array([1, 2, 3])); bad[bad.length - 1] ^= 1;
  ok(await c.openFast(bad).then(() => false, (e) => /authentication/.test(e.message)), "openFast refuses tampered content");
}
if (fails) { console.log(`${fails} failed`); process.exit(1); }
