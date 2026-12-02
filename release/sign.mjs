#!/usr/bin/env node
// Release signatures (ed25519). Each signed file <f> gets <f>.sig: the base64 signature of
//   "remotessd-release <path>\n" + <contents of f>
// where <path> is the file's path under the release base (e.g. mount/0.1.0/SHA256SUMS). Naming the path
// in the signed text binds a file to its version and channel, so an old SHA256SUMS can't be served as a
// newer version's, and a feed for one platform can't be served as another's. The mount/latest pointer is
// signed too, so a host can't steer clients to a version it picks; clients check it before following it.
//
// usage:
//   node release/sign.mjs keygen <private-key-file>   new key pair; prints the public key (base64 SPKI)
//   node release/sign.mjs sign <release-folder>       signs mount/latest, every mount/*/SHA256SUMS and desktop/*/latest*.yml
//   node release/sign.mjs verify <release-folder>     checks every signature against the public key
// The private key comes from RELEASE_SIGNING_KEY (path of a PEM file). The public key is
// release/release-key.pub, or RELEASE_PUBLIC_KEY (base64 SPKI) to check against another key.
import { generateKeyPairSync, createPrivateKey, createPublicKey, sign, verify } from "node:crypto";
import { readFileSync, writeFileSync, readdirSync, statSync, existsSync } from "node:fs";
import { join, dirname, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const die = (m) => { console.error(`sign: ${m}`); process.exit(1); };
const pubB64 = () => (process.env.RELEASE_PUBLIC_KEY || readFileSync(join(here, "release-key.pub"), "utf8")).trim();
const pubKey = () => createPublicKey({ key: Buffer.from(pubB64(), "base64"), format: "der", type: "spki" });
const payload = (rel, data) => Buffer.concat([Buffer.from(`remotessd-release ${rel}\n`), data]);

function signedFiles(root) {
  const out = [];
  const walk = (d) => {
    for (const n of readdirSync(d)) {
      const p = join(d, n);
      if (statSync(p).isDirectory()) walk(p);
      else {
        const rel = relative(root, p).split(sep).join("/");
        if (rel === "mount/latest" || /^mount\/[^/]+\/SHA256SUMS$/.test(rel) || /^desktop\/[^/]+\/latest[^/]*\.yml$/.test(rel)) out.push(rel);
      }
    }
  };
  walk(root);
  return out.sort();
}

const [cmd, arg] = process.argv.slice(2);
if (cmd === "keygen") {
  if (!arg) die("usage: sign.mjs keygen <private-key-file>");
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  writeFileSync(arg, privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600, flag: "wx" });
  console.log(publicKey.export({ type: "spki", format: "der" }).toString("base64"));
} else if (cmd === "sign" || cmd === "verify") {
  if (!arg || !existsSync(arg)) die(`usage: sign.mjs ${cmd} <release-folder>`);
  const files = signedFiles(arg);
  if (!files.length) die(`no SHA256SUMS or latest*.yml under ${arg}`);
  const pub = pubKey();
  let priv;
  if (cmd === "sign") {
    if (!process.env.RELEASE_SIGNING_KEY) die("set RELEASE_SIGNING_KEY to the private key file");
    priv = createPrivateKey(readFileSync(process.env.RELEASE_SIGNING_KEY));
    // A release signed with a key the clients don't carry would be refused by every client.
    const probe = Buffer.from("probe");
    if (!verify(null, probe, pub, sign(null, probe, priv))) die("RELEASE_SIGNING_KEY does not match the public key the clients carry (release/release-key.pub)");
  }
  let bad = 0;
  for (const rel of files) {
    const data = payload(rel, readFileSync(join(arg, rel)));
    if (cmd === "sign") {
      writeFileSync(join(arg, rel + ".sig"), sign(null, data, priv).toString("base64") + "\n");
      console.log(`signed ${rel}`);
    } else {
      let ok = false;
      try { ok = verify(null, data, pub, Buffer.from(readFileSync(join(arg, rel + ".sig"), "utf8").trim(), "base64")); } catch {}
      console.log(`${ok ? "ok" : "BAD"} ${rel}`);
      if (!ok) bad++;
    }
  }
  if (bad) die(`${bad} file(s) without a valid signature`);
} else {
  die("usage: sign.mjs keygen <file> | sign <folder> | verify <folder>");
}
