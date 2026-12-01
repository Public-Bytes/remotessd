// Keeps the drive key the app made for this computer, encrypted:
// - with Electron's safeStorage when a system keyring is available (libsecret or KWallet on Linux, the
//   Keychain on macOS);
// - otherwise with AES-256-GCM under a key made from a random secret in a separate file and this
//   machine's id, so a copied or backed-up key file is useless elsewhere. (Without a keyring, other
//   programs running as the same user can still read both files; that is the limit of any keyring-less
//   storage.) Both files are readable only by their owner.
const { safeStorage } = require("electron");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

function backend() {
  try { return safeStorage.getSelectedStorageBackend?.() || "os"; } catch { return "os"; }
}
// REMOTESSD_NO_KEYRING=1 skips the keyring, for sessions that can't answer a keyring prompt (a test run
// over SSH while the Mac's screen is locked would wait forever for the Keychain password).
const keyring = () => process.env.REMOTESSD_NO_KEYRING !== "1" && safeStorage.isEncryptionAvailable() && backend() !== "basic_text";

function fileKey(file) {
  const f = path.join(path.dirname(file), ".drive-key-secret");
  let secret;
  try { secret = fs.readFileSync(f); } catch {}
  if (!secret || secret.length !== 32) { secret = crypto.randomBytes(32); fs.writeFileSync(f, secret, { mode: 0o600 }); }
  let machine = "";
  try { machine = fs.readFileSync("/etc/machine-id", "utf8").trim(); } catch {}
  return crypto.createHash("sha256").update(secret).update(machine).digest();
}

function save(file, value) {
  const plain = JSON.stringify(value);
  let rec;
  if (keyring()) {
    rec = { v: 1, enc: "safeStorage", backend: backend(), data: safeStorage.encryptString(plain).toString("base64") };
  } else {
    const iv = crypto.randomBytes(12), c = crypto.createCipheriv("aes-256-gcm", fileKey(file), iv);
    const data = Buffer.concat([c.update(plain), c.final()]);
    rec = { v: 1, enc: "aes-256-gcm", iv: iv.toString("base64"), tag: c.getAuthTag().toString("base64"), data: data.toString("base64") };
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(rec), { mode: 0o600 });
  fs.renameSync(tmp, file);
  return rec.enc === "safeStorage" ? `keyring (${rec.backend})` : "encrypted file";
}

function load(file) {
  try {
    const rec = JSON.parse(fs.readFileSync(file, "utf8"));
    const raw = Buffer.from(rec.data, "base64");
    if (rec.enc === "safeStorage") return JSON.parse(safeStorage.decryptString(raw));
    const d = crypto.createDecipheriv("aes-256-gcm", fileKey(file), Buffer.from(rec.iv, "base64"));
    d.setAuthTag(Buffer.from(rec.tag, "base64"));
    return JSON.parse(Buffer.concat([d.update(raw), d.final()]).toString());
  } catch { return null; } // missing, damaged, or the keyring changed: sign in again
}

function remove(file) {
  try { fs.unlinkSync(file); } catch {}
}

module.exports = { save, load, remove };
