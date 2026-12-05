// End-to-end encrypted drives in the web app (docs/e2ee.md). The format and the drive client are shared with
// the CLI (cli/e2ee.mjs, cli/e2ee-client.mjs); this file keeps this browser's device key and the open drive key.
//
// The device key (a 32-byte X-Wing seed) never leaves this device. In the desktop app it is kept in the
// system keychain by the app. In a browser it is stored in IndexedDB encrypted with AES-256-GCM, under a key
// from a passkey (the WebAuthn PRF extension: the passkey must be used to unlock the drive in each new tab),
// or, where passkeys can't give one, under a browser key that can't be exported (it stays in this browser's
// profile). The drive key, opened from this device's envelope, lives only in memory.
import * as E2 from "../../cli/e2ee.mjs";
import { encClient, driveSearch, rekey as rekeyDrive } from "../../cli/e2ee-client.mjs";
import { cut } from "./cdc";

export type Cr = { c: ReturnType<typeof E2.driveCrypt>; epoch: number; dk: Uint8Array; drive: string; dev: { seed: Uint8Array; pk: Uint8Array; fp: string } };
export type Status = { enabled: boolean; epoch: number | null; envelope: any; recipients: { fp: string; label: string | null; created: number; pk?: string }[];
  rekey: null | { epoch: number; phase: string; started: number; mine: boolean };
  // remoteSSD's own key: holds is true when the server has a copy of the drive key (end-to-end mode is off).
  server: null | { fp: string; pk: string; holds: boolean } };
export const SERVER_LABEL = "remoteSSD (for web apps and AI connectors)";
export { E2 };

const shell = (globalThis as any).remoteSSDShell as undefined | {
  e2eeSeed?: (drive: string, create: boolean) => Promise<string | null>;
  e2eeReady?: (drive: string) => void;
};

// ---------- this device's key ----------

type Stored = { v: 1; drive: string; how: "prf" | "local"; iv: Uint8Array; data: Uint8Array; cred?: Uint8Array; key?: CryptoKey; salt?: Uint8Array };
const DB = "remotessd-e2ee";
function idb<T>(mode: IDBTransactionMode, f: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  return new Promise((res, rej) => {
    const o = indexedDB.open(DB, 1);
    o.onupgradeneeded = () => o.result.createObjectStore("keys");
    o.onerror = () => rej(o.error);
    o.onsuccess = () => {
      const tx = o.result.transaction("keys", mode), r = f(tx.objectStore("keys"));
      r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
    };
  });
}
const aes = (raw: Uint8Array) => crypto.subtle.importKey("raw", raw as BufferSource, "AES-GCM", false, ["encrypt", "decrypt"]);
const rp = () => location.hostname;

async function prfKey(cred: Uint8Array | null, salt: Uint8Array, create: boolean): Promise<{ key: CryptoKey; cred: Uint8Array } | null> {
  if (!window.PublicKeyCredential || !navigator.credentials) return null;
  try {
    let id = cred;
    if (create) {
      // A new key uses a passkey only where the device has one built in (Touch ID, Windows Hello, a phone's
      // screen lock), so nobody is asked for a security key they don't have.
      if (!(await PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable())) return null;
      const c = await navigator.credentials.create({ publicKey: {
        rp: { id: rp(), name: "remoteSSD" }, user: { id: crypto.getRandomValues(new Uint8Array(16)), name: "remoteSSD drive key", displayName: "remoteSSD drive key" },
        challenge: crypto.getRandomValues(new Uint8Array(32)), timeout: 120000, pubKeyCredParams: [{ type: "public-key", alg: -7 }, { type: "public-key", alg: -257 }],
        authenticatorSelection: { residentKey: "preferred", userVerification: "required" },
        extensions: { prf: { eval: { first: salt } } } as any } }) as PublicKeyCredential | null;
      if (!c) return null;
      id = new Uint8Array(c.rawId);
      const ext = (c.getClientExtensionResults() as any).prf;
      if (ext?.results?.first) return { key: await aes(new Uint8Array(ext.results.first)), cred: id };
      if (!ext?.enabled) return null;
    }
    const a = await navigator.credentials.get({ publicKey: { challenge: crypto.getRandomValues(new Uint8Array(32)), rpId: rp(), timeout: 120000,
      allowCredentials: [{ type: "public-key", id: id as BufferSource }], userVerification: "required",
      extensions: { prf: { eval: { first: salt } } } as any } }) as PublicKeyCredential | null;
    const out = a && (a.getClientExtensionResults() as any).prf?.results?.first;
    return out ? { key: await aes(new Uint8Array(out)), cred: id! } : null;
  } catch { return null; }
}

// Saves a new device seed for the drive. Returns how it is protected.
async function saveSeed(drive: string, seed: Uint8Array): Promise<string> {
  if (shell?.e2eeSeed) return "the system keychain";
  const salt = crypto.getRandomValues(new Uint8Array(32)), iv = crypto.getRandomValues(new Uint8Array(12));
  const p = await prfKey(null, salt, true);
  let rec: Stored;
  if (p) rec = { v: 1, drive, how: "prf", iv, salt, cred: p.cred, data: new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: iv as BufferSource }, p.key, seed as BufferSource)) };
  else {
    const key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
    rec = { v: 1, drive, how: "local", iv, key, data: new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: iv as BufferSource }, key, seed as BufferSource)) };
  }
  await idb("readwrite", (s) => s.put(rec, drive));
  return rec.how === "prf" ? "a passkey" : "this browser";
}

// This device's seed for the drive, or null when it has none. With a passkey, the browser asks for it.
async function loadSeed(drive: string, create = false): Promise<Uint8Array | null> {
  if (shell?.e2eeSeed) { const s = await shell.e2eeSeed(drive, create); return s ? E2.b64.dec(s) : null; }
  const rec = await idb<Stored | undefined>("readonly", (s) => s.get(drive) as IDBRequest<Stored | undefined>);
  if (!rec) {
    if (!create) return null;
    const seed = E2.newSeed();
    await saveSeed(drive, seed);
    return seed;
  }
  const key = rec.how === "prf" ? (await prfKey(rec.cred!, rec.salt!, false))?.key : rec.key;
  if (!key) throw new Error("the passkey didn't unlock this device's key");
  return new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: rec.iv as BufferSource }, key, rec.data as BufferSource));
}
export async function hasDeviceKey(drive: string): Promise<boolean> {
  if (shell?.e2eeSeed) return !!(await shell.e2eeSeed(drive, false));
  return !!(await idb<Stored | undefined>("readonly", (s) => s.get(drive) as IDBRequest<Stored | undefined>));
}
// True when this device's key opens without asking the person (the desktop keychain, or a browser key):
// the drive is then unlocked as soon as the page loads.
export async function opensQuietly(drive: string): Promise<boolean> {
  if (shell?.e2eeSeed) return true;
  const rec = await idb<Stored | undefined>("readonly", (s) => s.get(drive) as IDBRequest<Stored | undefined>);
  return rec?.how === "local";
}
export async function forgetDeviceKey(drive: string) { if (!shell?.e2eeSeed) await idb("readwrite", (s) => s.delete(drive)); }
export const protectedBy = () => (shell?.e2eeSeed ? "the system keychain" : "a passkey, or this browser where passkeys can't be used");

// ---------- the open drive ----------

let cur: Cr | null = null;
const listeners = new Set<() => void>();
export const current = () => cur;
export const onChange = (f: () => void) => { listeners.add(f); return () => { listeners.delete(f); }; };
const changed = () => listeners.forEach((f) => f());

type Io = { fetch: (op: string, q: Record<string, any>, init: RequestInit) => Promise<Response>; api: (method: string, path: string, body?: unknown) => Promise<any> };
let io: Io;
export const setIo = (x: Io) => { io = x; };
const fullIo = () => ({ ...io, cut, log: () => {} });

export const status = (fp = ""): Promise<Status> => io.api("GET", `/api/e2ee?fp=${fp}`);

// Opens the drive key with this device's key. Returns "open", "nokey" (link or recover first) or "waiting"
// (asked, not approved yet).
export async function unlock(drive: string): Promise<"open" | "nokey" | "waiting"> {
  const seed = await loadSeed(drive);
  if (!seed) return "nokey";
  const dev = E2.keyFromSeed(seed);
  const st = await status(dev.fp);
  if (!st.enabled) throw new Error("this drive isn't encrypted");
  if (!st.envelope) return "waiting";
  const dk = E2.openEnvelope(dev, st.envelope, drive);
  cur = { c: E2.driveCrypt(dk), epoch: st.epoch!, dk, drive, dev };
  shell?.e2eeReady?.(drive);
  changed();
  return "open";
}
export const lock = () => { cur = null; changed(); };
// After a re-key: open the new envelope (the device key is still in memory).
export async function reopen() {
  if (!cur) return;
  const st = await status(cur.dev.fp);
  if (!st.envelope) { lock(); return; }
  const dk = E2.openEnvelope(cur.dev, st.envelope, cur.drive);
  cur = { ...cur, c: E2.driveCrypt(dk), epoch: st.epoch!, dk };
  changed();
}

const pkB64 = (k: { pk: Uint8Array }) => E2.b64.enc(k.pk);
export const linkCode = (fp: string) => E2.linkCode(fp);

// Turns encryption on for an empty drive. Returns the recovery kit text to show once. Unless endToEnd is set,
// remoteSSD also gets a copy of the drive key, so the web app, AI connectors and the Python SDK work.
export async function init(drive: string, label: string, endToEnd = false): Promise<{ kit: string; where: string }> {
  if (await hasDeviceKey(drive)) await forgetDeviceKey(drive);
  const seed = shell?.e2eeSeed ? E2.b64.dec((await shell.e2eeSeed(drive, true))!) : E2.newSeed();
  const where = shell?.e2eeSeed ? "the system keychain" : await saveSeed(drive, seed);
  const rseed = E2.newSeed(), dk = E2.newDriveKey();
  const dev = E2.keyFromSeed(seed), rec = E2.keyFromSeed(rseed);
  const envelopes: any[] = [
    { fp: dev.fp, pk: pkB64(dev), label, self: true, envelope: E2.sealEnvelope(dk, dev.pk, drive) },
    { fp: rec.fp, pk: pkB64(rec), label: "recovery kit", envelope: E2.sealEnvelope(dk, rec.pk, drive) }];
  const srv = endToEnd ? null : serverPk((await status("")).server);
  if (srv) envelopes.push({ fp: srv.fp, pk: E2.b64.enc(srv.pk), label: SERVER_LABEL, envelope: E2.sealEnvelope(dk, srv.pk, drive) });
  await io.api("POST", "/api/e2ee/enable", { envelopes });
  await unlock(drive);
  return { kit: E2.recoveryText(rseed), where };
}

// On a drive whose key remoteSSD holds (every new drive starts that way), this browser and a recovery kit get
// their own copies of the key from it.
export async function grant(drive: string, label: string): Promise<{ kit: string; where: string }> {
  if (await hasDeviceKey(drive)) await forgetDeviceKey(drive);
  const seed = shell?.e2eeSeed ? E2.b64.dec((await shell.e2eeSeed(drive, true))!) : E2.newSeed();
  const where = shell?.e2eeSeed ? "the system keychain" : await saveSeed(drive, seed);
  const rseed = E2.newSeed();
  const dev = E2.keyFromSeed(seed), rec = E2.keyFromSeed(rseed);
  await io.api("POST", "/api/e2ee/grant", { recipients: [{ fp: dev.fp, pk: pkB64(dev), label, self: true }, { fp: rec.fp, pk: pkB64(rec), label: "recovery kit" }] });
  await unlock(drive);
  return { kit: E2.recoveryText(rseed), where };
}

// Asks for access from this device; returns the code to approve on a device that has the key.
export async function link(drive: string, label: string): Promise<string> {
  const seed = (await loadSeed(drive, true))!;
  const dev = E2.keyFromSeed(seed);
  await io.api("POST", "/api/e2ee/requests", { fp: dev.fp, pk: pkB64(dev), label });
  return E2.linkCode(dev.fp);
}

export async function recover(drive: string, kitText: string, label: string) {
  const rec = E2.parseRecovery(kitText);
  const st = await status(rec.fp);
  if (!st.envelope) throw new Error("that recovery kit doesn't belong to this drive");
  const dk = E2.openEnvelope(rec, st.envelope, drive);
  if (await hasDeviceKey(drive)) await forgetDeviceKey(drive);
  const seed = (await loadSeed(drive, true))!;
  const dev = E2.keyFromSeed(seed);
  await io.api("PUT", "/api/e2ee/envelopes", { fp: dev.fp, pk: pkB64(dev), label, self: true, envelope: E2.sealEnvelope(dk, dev.pk, drive) });
  await unlock(drive);
}

export const requests = (): Promise<{ requests: { fp: string; pk: string; label: string | null; created: number }[] }> => io.api("GET", "/api/e2ee/requests");

// Approves the request whose key's fingerprint starts with code (the new device shows it).
export async function approve(code: string) {
  if (!cur) throw new Error("unlock the drive first");
  const want = code.toUpperCase().replace(/[^0-9A-F]/g, "");
  if (want.length < 20) throw new Error("the code has 20 letters and digits");
  const { requests: rs } = await requests();
  const m = rs.filter((r) => { const pk = E2.b64.dec(r.pk); return E2.fingerprint(pk) === r.fp && r.fp.toUpperCase().startsWith(want); });
  if (m.length !== 1) throw new Error("no request matches that code; check it on the new device");
  const pk = E2.b64.dec(m[0].pk);
  await io.api("PUT", "/api/e2ee/envelopes", { fp: m[0].fp, pk: m[0].pk, label: m[0].label || "device", envelope: E2.sealEnvelope(cur.dk, pk, cur.drive) });
  return m[0].label || "the device";
}

// Removes a device or agent (its access key is turned off), then re-keys the drive.
function serverPk(s: Status["server"]) {
  if (!s || !s.pk) return null;
  const pk = E2.b64.dec(s.pk);
  if (E2.fingerprint(pk) !== s.fp) throw new Error("the server's key doesn't match its fingerprint");
  return { fp: s.fp, pk };
}
// Gives remoteSSD a copy of the open drive key again (end-to-end mode off).
export async function serverCopy() {
  if (!cur) throw new Error("unlock the drive first");
  const srv = serverPk((await status(cur.dev.fp)).server);
  if (!srv) throw new Error("this server can't hold drive keys");
  await io.api("PUT", "/api/e2ee/envelopes", { fp: srv.fp, pk: E2.b64.enc(srv.pk), label: SERVER_LABEL, envelope: E2.sealEnvelope(cur.dk, srv.pk, cur.drive) });
}
export async function remove(fp: string, log: (t: string) => void) {
  const r = await io.api("DELETE", `/api/e2ee/envelopes/${fp}`);
  log(r.revoked ? "Removed it and turned off its access key." : "Removed it.");
  return rekey(log);
}
export async function rekey(log: (t: string) => void) {
  if (!cur) throw new Error("unlock the drive first");
  const fin = await rekeyDrive(fullIo(), { dev: cur.dev, drive: cur.drive, log });
  await reopen();
  return fin;
}

export const client = () => (cur ? encClient(fullIo(), cur, { drive: cur.drive }) : null);
export const search = (q: string, path: string, regex: boolean) => driveSearch(client()!, q, { path, regex });
