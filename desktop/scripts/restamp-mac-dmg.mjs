#!/usr/bin/env node
// Stapling a notarization ticket to the DMG changes the file after electron-builder has hashed it, so
// its entry in latest-mac.yml (sha512, size) and its .blockmap no longer match. This rewrites both for
// the stapled DMG. The zip entry and the top-level path/sha512 (what the updater downloads) are kept.
//
// usage: node scripts/restamp-mac-dmg.mjs [dist-folder]   (default: dist)
// Run it in desktop/ after `xcrun stapler staple` and before signing the feed.
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { createRequire } from "node:module";

const dist = resolve(process.argv[2] || "dist");
const feedPath = join(dist, "latest-mac.yml");
const dmgs = readdirSync(dist).filter((f) => f.endsWith(".dmg"));
if (dmgs.length !== 1) {
  console.error(`expected one .dmg in ${dist}, found ${dmgs.length}`);
  process.exit(1);
}
const name = dmgs[0];
const file = join(dist, name);
const data = readFileSync(file);
const sha512 = createHash("sha512").update(data).digest("base64");

const feed = readFileSync(feedPath, "utf8");
const esc = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const entry = new RegExp(`(- url: ${esc}\\n\\s+sha512: )\\S+(\\n\\s+size: )\\d+`);
if (!entry.test(feed)) {
  console.error(`no entry for ${name} in ${feedPath}`);
  process.exit(1);
}
writeFileSync(feedPath, feed.replace(entry, (_, a, b) => `${a}${sha512}${b}${data.length}`));

// Same block map format electron-builder writes for the DMG target.
const require = createRequire(join(process.cwd(), "package.json"));
const { buildBlockMap } = require("app-builder-lib/out/targets/blockmap/blockmap");
const info = await buildBlockMap(file, "gzip", `${file}.blockmap`);
if (info.sha512 !== sha512 || info.size !== data.length) {
  console.error("block map does not match the DMG");
  process.exit(1);
}
console.log(`${name}: size ${data.length}, sha512 ${sha512}; latest-mac.yml and ${name}.blockmap updated`);
