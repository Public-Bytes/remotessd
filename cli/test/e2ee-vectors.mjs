// Checks @noble/post-quantum's X-Wing (ml_kem768_x25519) against the official test vectors
// (draft-connolly-cfrg-xwing-kem-11, Appendix C): key generation, encapsulation with the vector's
// randomness, and decapsulation.
import { readFileSync } from "node:fs";
import { ml_kem768_x25519 as xwing } from "@noble/post-quantum/hybrid.js";
import { keyFromSeed, hex } from "../e2ee.mjs";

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
if (fails) { console.log(`${fails} failed`); process.exit(1); }
