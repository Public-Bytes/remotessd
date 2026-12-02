#!/usr/bin/env node
// Checks a published release host the way the clients do: the signed mount/latest pointer and its
// SHA256SUMS (as install.sh and the CLI check them), and each desktop update feed with the desktop app's
// own verifier (desktop/src/update-check.js). Then downloads every file the feeds and sums name and
// compares its hash and size.
//
// usage: node release/check-feeds.mjs <release base URL> [feed ...]
//   feed defaults to desktop/mac/latest-mac.yml desktop/linux/latest-linux.yml desktop/linux/latest-linux-arm64.yml
// RELEASE_PUBLIC_KEY (base64 SPKI) checks against another key than release/release-key.pub.
// Exit code 0 only if every signature, hash and size checks out.
import { createHash, verify } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const { verifyFeed } = createRequire(import.meta.url)(join(here, "../desktop/src/update-check.js"));
const KEY = (process.env.RELEASE_PUBLIC_KEY || readFileSync(join(here, "release-key.pub"), "utf8")).trim();
const [base0, ...feeds0] = process.argv.slice(2);
if (!base0) { console.error("usage: node release/check-feeds.mjs <release base URL> [feed ...]"); process.exit(2); }
const base = base0.replace(/\/+$/, "");
const feeds = feeds0.length ? feeds0 : ["desktop/mac/latest-mac.yml", "desktop/linux/latest-linux.yml", "desktop/linux/latest-linux-arm64.yml"];
let bad = 0;
const ok = (c, m) => { console.log(`${c ? "ok  " : "FAIL"} ${m}`); if (!c) bad++; return c; };

async function get(rel) {
  const r = await fetch(`${base}/${rel}`);
  if (!r.ok) throw new Error(`${rel}: HTTP ${r.status}`);
  return Buffer.from(await r.arrayBuffer());
}
// Streams a file and returns its size and digest, without holding it in memory.
async function digest(rel, algo, enc) {
  const r = await fetch(`${base}/${rel}`);
  if (!r.ok) throw new Error(`${rel}: HTTP ${r.status}`);
  const h = createHash(algo);
  let size = 0;
  for await (const c of r.body) { h.update(c); size += c.length; }
  return { size, sum: h.digest(enc) };
}
const signed = (rel, data, sig) => {
  try { return verify(null, Buffer.concat([Buffer.from(`remotessd-release ${rel}\n`), data]), { key: Buffer.from(KEY, "base64"), format: "der", type: "spki" }, Buffer.from(sig.toString().trim(), "base64")); } catch { return false; }
};

async function checkMount() {
  const [latest, lsig] = await Promise.all([get("mount/latest"), get("mount/latest.sig")]);
  if (!ok(signed("mount/latest", latest, lsig), `mount/latest (${latest.toString().trim()}) signature`)) return;
  const v = latest.toString().trim();
  const [sums, ssig] = await Promise.all([get(`mount/${v}/SHA256SUMS`), get(`mount/${v}/SHA256SUMS.sig`)]);
  if (!ok(signed(`mount/${v}/SHA256SUMS`, sums, ssig), `mount/${v}/SHA256SUMS signature`)) return;
  for (const [want, name] of sums.toString().trim().split("\n").map((l) => l.trim().split(/\s+\*?/))) {
    const d = await digest(`mount/${v}/${name}`, "sha256", "hex");
    ok(d.sum === want, `mount/${v}/${name} sha256 (${d.size} bytes)`);
  }
}

async function checkFeed(rel) {
  const [feed, sig] = await Promise.all([get(rel), get(rel + ".sig")]);
  const text = feed.toString();
  const version = /^version:\s*['"]?([^'"\s]+)/m.exec(text)?.[1];
  const files = [...text.matchAll(/^\s*- url:\s*(\S+)\s*\n\s*sha512:\s*(\S+)\s*\n\s*size:\s*(\d+)/gm)].map((m) => ({ url: m[1], sha512: m[2], size: Number(m[3]) }));
  try { verifyFeed({ feed, sig, rel, info: { version, files }, key: KEY }); ok(true, `${rel} (${version}, ${files.length} files) signature, desktop verifier`); }
  catch (e) { ok(false, e.message); return; }
  const dir = rel.slice(0, rel.lastIndexOf("/") + 1);
  for (const f of files) {
    const d = await digest(dir + f.url, "sha512", "base64");
    ok(d.sum === f.sha512 && d.size === f.size, `${dir}${f.url} sha512 and size (${d.size} bytes)`);
  }
}

for (const step of [checkMount, ...feeds.map((f) => () => checkFeed(f))]) {
  try { await step(); } catch (e) { ok(false, e.message); }
}
console.log(bad ? `${bad} check(s) failed` : "all release files check out");
process.exit(bad ? 1 : 0);
