// The server's own key for encrypted drives (docs/e2ee.md). A drive's owner may let the server hold a copy of
// the drive key, sealed like any device's envelope (X-Wing: ML-KEM-768 with X25519, then AES-256-GCM), to
// the server key made from the E2EE_SERVER_SEED secret. With it the server translates requests from clients
// that don't encrypt (the remote MCP server, the Python SDK, the web app, download links) and decrypts the
// change feed for them. Without the secret, or without the server's envelope on a drive, nothing here applies.
import { keyFromSeed, openEnvelope, driveCrypt, b64 } from "../../cli/e2ee.mjs";

let SK = null;
// The server key, or null when E2EE_SERVER_SEED isn't set: { pk, fp, pkB64, ... } for sealing and opening.
export function serverKey(env) {
  const s = env && env.E2EE_SERVER_SEED;
  if (!s) return null;
  if (!SK || SK.s !== s) {
    const k = keyFromSeed(b64.dec(s));
    SK = { ...k, s, pkB64: b64.enc(k.pk) };
  }
  return SK;
}

// Opened drive keys, by drive and key number. An envelope is opened once per isolate; a re-key changes the
// key number, so the old entry is never used again.
const CRYPTS = new Map();
export function serverCrypt(env, drive, epoch, envelope) {
  const sk = serverKey(env);
  if (!sk || !envelope) return null;
  const id = `${drive}:${epoch}:${envelope.w || ""}`;
  let c = CRYPTS.get(id);
  if (!c) {
    c = driveCrypt(openEnvelope(sk, envelope, drive));
    if (CRYPTS.size > 500) CRYPTS.clear();
    CRYPTS.set(id, c);
  }
  return c;
}
