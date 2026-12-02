// The update feed check (src/update-check.js) with a throwaway key: node test/update-check.mjs
import { generateKeyPairSync, sign } from "node:crypto";
import { createRequire } from "node:module";
const { verifyFeed, RELEASE_KEY } = createRequire(import.meta.url)("../src/update-check.js");

let fails = 0;
const ok = (c, name) => { console.log(`${c ? "PASS" : "FAIL"} ${name}`); if (!c) fails++; };
const refused = (args) => { try { verifyFeed(args); return false; } catch { return true; } };

const { privateKey, publicKey } = generateKeyPairSync("ed25519");
const key = publicKey.export({ type: "spki", format: "der" }).toString("base64");
const rel = "desktop/linux/latest-linux.yml";
const feed = Buffer.from("version: 1.2.0\nfiles:\n  - url: remoteSSD-1.2.0.AppImage\n    sha512: QUFBQQ==\n    size: 10\npath: remoteSSD-1.2.0.AppImage\nsha512: QUFBQQ==\n");
const sig = (r, f) => sign(null, Buffer.concat([Buffer.from(`remotessd-release ${r}\n`), f]), privateKey).toString("base64");
const info = { version: "1.2.0", files: [{ url: "remoteSSD-1.2.0.AppImage", sha512: "QUFBQQ==" }] };

ok(!refused({ feed, sig: sig(rel, feed), rel, info, key }), "a signed feed matching the update is accepted");
ok(refused({ feed, sig: sig(rel, feed), rel, info }), "a feed signed by another key than the built-in one is refused");
ok(refused({ feed, sig: sig("desktop/mac/latest-mac.yml", feed), rel, info, key }), "a feed signed for another platform is refused");
ok(refused({ feed: Buffer.concat([feed, Buffer.from("x: 1\n")]), sig: sig(rel, feed), rel, info, key }), "a changed feed is refused");
ok(refused({ feed, sig: "", rel, info, key }), "a missing signature is refused");
ok(refused({ feed, sig: sig(rel, feed), rel, info: { ...info, version: "1.3.0" }, key }), "an update with another version is refused");
ok(refused({ feed, sig: sig(rel, feed), rel, info: { ...info, files: [{ sha512: "QkJCQg==" }] }, key }), "an update with another file hash is refused");
ok(refused({ feed, sig: sig(rel, feed), rel, info: { ...info, files: [] }, key }), "an update listing no files is refused");
ok(/^MCowBQYDK2VwAyEA/.test(RELEASE_KEY), "the built-in key is an ed25519 public key");
console.log(`${fails} failed`);
process.exit(fails ? 1 : 0);
