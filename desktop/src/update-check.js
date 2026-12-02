// Checks an update against the signed feed before electron-updater downloads it. The feed <name> has a
// signature <name>.sig made by release/sign.mjs over "remotessd-release <path>\n" + feed, where <path> is
// the feed's path under the release base (desktop/linux/latest-linux.yml). electron-updater checks the
// download against the version and sha512 hashes in the feed it read; this checks that they are the ones
// in the signed feed.
const crypto = require("node:crypto");

// Public half of the release signing key (ed25519, base64 SPKI); the same key is in release/release-key.pub.
const RELEASE_KEY = "MCowBQYDK2VwAyEAE+Vf5U8X7FHH3kBKmKyIpEH9YIAoRkdwsN7wGOpH6Z8=";

// Throws unless sig is a valid signature of feed for path rel, and info (electron-updater's UpdateInfo)
// has the feed's version and only file hashes the feed lists.
function verifyFeed({ feed, sig, rel, info, key = RELEASE_KEY }) {
  let ok = false;
  try {
    ok = crypto.verify(null, Buffer.concat([Buffer.from(`remotessd-release ${rel}\n`), feed]),
      { key: Buffer.from(key, "base64"), format: "der", type: "spki" }, Buffer.from(sig.toString().trim(), "base64"));
  } catch {}
  if (!ok) throw new Error(`${rel}: bad signature; update refused`);
  const text = feed.toString();
  const version = /^version:\s*['"]?([^'"\s]+)/m.exec(text)?.[1];
  const sums = new Set([...text.matchAll(/sha512:\s*['"]?([A-Za-z0-9+/=]+)/g)].map((m) => m[1]));
  const files = info?.files || [];
  if (!version || version !== info?.version || !files.length || !files.every((f) => sums.has(f.sha512)))
    throw new Error(`${rel}: the update found doesn't match the signed feed; update refused`);
}

module.exports = { verifyFeed, RELEASE_KEY };
