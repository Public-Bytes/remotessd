// Talks to the remoteSSD Worker that serves this app: /api/... for the account, /d/-/<op> for the drive.
// The session is a bearer key kept in localStorage (no cookies), so the same code works in a browser tab,
// the Electron shell and the Capacitor shells.

import { split } from "./cdc";
import * as enc from "./e2ee";

const SESSION = "remotessd_session";
const EMAIL = "remotessd_email";
export const CLIENT_ID = "web-" + Math.random().toString(36).slice(2, 10);
export const CHUNK = 4 * 1024 * 1024; // files up to this size upload in one request

const store = {
  get: (k: string) => { try { return localStorage.getItem(k); } catch { return null; } },
  set: (k: string, v: string | null) => { try { v == null ? localStorage.removeItem(k) : localStorage.setItem(k, v); } catch { /* private mode */ } },
};
export const session = {
  get token() { return store.get(SESSION); },
  get email() { return store.get(EMAIL); },
  get drive() { const m = /^rssd_([0-9a-f]{20})_/.exec(store.get(SESSION) || ""); return m ? m[1] : null; },
  save(token: string, email: string) { store.set(SESSION, token); store.set(EMAIL, email); },
  clear() { store.set(SESSION, null); store.set(EMAIL, null); },
};

export class ApiError extends Error {
  status: number; errno: string; body: any;
  constructor(status: number, body: any) {
    super(body?.error || body?.errno || `request failed (${status})`);
    this.status = status; this.errno = body?.errno || ""; this.body = body;
  }
}
let onSignedOut: () => void = () => {};
export const setSignedOutHandler = (f: () => void) => { onSignedOut = f; };

// On an end-to-end encrypted drive that this device has unlocked, a drive request's paths are encrypted
// and x-e2ee names the drive key; the answer is decrypted in json(). After a re-key the new envelope is
// opened and the request sent again.
function encUrl(url: string): string {
  const cr = enc.current();
  if (!cr || !url.startsWith("/d/-/")) return url;
  const u = new URL(url, location.origin);
  const q = enc.E2.encodeQuery(cr.c, Object.fromEntries(u.searchParams));
  return u.pathname + "?" + new URLSearchParams(Object.entries(q).filter(([, v]) => v != null) as [string, string][]);
}
async function req(url: string, init: RequestInit = {}, auth = true): Promise<Response> {
  const cr = enc.current();
  const headers = new Headers(init.headers);
  const sent = auth ? session.token : null;
  if (sent) headers.set("authorization", "Bearer " + sent);
  headers.set("x-client", CLIENT_ID);
  if (cr && url.startsWith("/d/-/")) headers.set("x-e2ee", String(cr.epoch));
  let r = await fetch(encUrl(url), { ...init, headers, credentials: "omit" });
  if (cr && r.status === 409 && (await r.clone().json().catch(() => ({}))).errno === "EE2EEKEY") {
    await enc.reopen();
    const c2 = enc.current();
    if (c2) { headers.set("x-e2ee", String(c2.epoch)); r = await fetch(encUrl(url), { ...init, headers, credentials: "omit" }); }
  }
  if (!r.ok) {
    let body: any = null;
    try { body = await r.json(); } catch { body = { error: `${r.status} ${r.statusText}` }; }
    // Only the session this request carried is signed out: a newer one saved meanwhile (the agent approval
    // page signs in while older calls are in flight) stays.
    if (r.status === 401 && sent && url.startsWith("/api/") && session.token === sent) { session.clear(); onSignedOut(); }
    throw new ApiError(r.status, body);
  }
  return r;
}
const json = async <T,>(url: string, init: RequestInit = {}, auth = true): Promise<T> => {
  const j = await (await req(url, init, auth)).json();
  const cr = enc.current();
  return cr && url.startsWith("/d/-/") ? enc.E2.decodeAnswer(cr.c, j) : j;
};
// What e2ee.ts and the shared drive client use: drive requests without translation, and account calls.
const rawDrive = (op: string, qo: Record<string, any>, init: RequestInit = {}) => {
  const headers = new Headers(init.headers);
  if (session.token) headers.set("authorization", "Bearer " + session.token);
  headers.set("x-client", CLIENT_ID);
  const qs = new URLSearchParams(Object.entries(qo).filter(([, v]) => v != null).map(([k, v]) => [k, String(v)]));
  return fetch(`/d/-/${op}?${qs}`, { ...init, headers, credentials: "omit" });
};
enc.setIo({ fetch: rawDrive, api: (method, path, body) => json(path, body === undefined ? { method } : { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) }) });
const plain = (n: number) => enc.E2.plainSize(n);
const post = <T,>(url: string, body?: unknown, auth = true) =>
  json<T>(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body ?? {}) }, auth);

// ---- account
export type Key = { id: string; kind: string; name: string; folder: string; readOnly: boolean; expires: number | null; revoked: number | null; created: number; active: boolean; member?: string | null };
export type Usage = { drive: string; plan: string; planName: string; seats: number; month: string; ops: number; opsLimit: number; storageBytes: number; storageLimit: number; resets: string };
export type Billing = { plan: string; planName?: string; seats: number; status: string; renews: string | null; endsAt?: string | null;
  paymentFailed?: string | null; limits?: { ops: number; storage: number }; canManage?: boolean };
// widen_from: what the agent's key reaches now, for a request for more access (null for a new agent).
export type JoinReq = { id: string; agent: string; code: string; email: string; status: "pending" | "approved" | "denied" | "delivered" | "expired"; expires: number; folder?: string; read_only?: boolean;
  widen_from?: string | null; folders?: string[] };
export type Member = { email: string; added: number; active: boolean };
export type Members = { plan: string; seats: number; room: number; owner: string; members: Member[] };
export type MemberRequest = { id: string; emails: string[]; by: string; status: "pending" | "confirmed" | "dismissed" | "expired"; expires: number; room?: number; used?: number;
  added?: string[]; skipped?: { email: string; errno: string; reason: string }[] };
export type DriveRef = { drive: string; owner: string; role: "owner" | "member"; plan: string };
export type Drives = { current: string; email: string; role: "owner" | "member"; drives: DriveRef[] };
export type Config = { apiVersion: number; apiUrl: string; mcpUrl: string | null; billing?: boolean; turnstileSiteKey?: string | null; signInWith?: { google: string | null; github: string | null } };

export const api = {
  requestCode: (email: string, captcha?: string) => post<{ ok: boolean; expiresIn: number; challenge: string }>("/api/auth/request", { email, method: "code", captcha: captcha || undefined }, false),
  verify: (token?: string, challenge?: string, code?: string) => post<{ session: string; drive: string; created: boolean; account: { email: string; plan: string } }>("/api/auth/verify", { token, challenge, code }, false),
  logout: () => post("/api/auth/logout"),
  deleteLink: () => post<{ ok: boolean; expiresIn: number }>("/api/account/delete-link"),
  deleteAccount: (confirm: string) => json<{ drive: string; state: string; stripeCustomer: string }>("/api/account",
    { method: "DELETE", headers: { "content-type": "application/json" }, body: JSON.stringify({ confirm }) }),
  me: () => json<{ drive: string; key: Key }>("/api/me"),
  usage: () => json<Usage>("/api/usage"),
  keys: () => json<{ keys: Key[] }>("/api/keys"),
  createKey: (k: { name: string; folder: string; readOnly: boolean; ttl: number | null }) => post<Key & { key: string }>("/api/keys", k),
  revokeKey: (id: string) => post<Key>(`/api/keys/${id}/revoke`),
  link: (path: string) => post<{ url: string; expires: number }>("/api/links", { path }),
  joinOpen: (token: string) => post<{ session: string; drive: string; created: boolean; account: { email: string; plan: string }; join: JoinReq }>("/api/join/open", { token }, false),
  joinInfo: (id: string) => json<JoinReq>(`/api/join/info?id=${encodeURIComponent(id)}`),
  joinPending: () => json<{ requests: JoinReq[] }>("/api/join/pending"),
  joinDecide: (join_id: string, approve: boolean, folder: string, read_only: boolean) => post<JoinReq>("/api/join/decide", { join_id, approve, folder, read_only }),
  members: () => json<Members>("/api/members"),
  addMember: (email: string) => post<{ ok: boolean; members: Member[] }>("/api/members", { email }),
  removeMember: (email: string) => json<{ ok: boolean; members: Member[] }>(`/api/members/${encodeURIComponent(email)}`, { method: "DELETE" }),
  memberRequest: (id: string) => json<MemberRequest>(`/api/members/request/${id}`),
  decideMemberRequest: (id: string, confirm: boolean) => post<MemberRequest>(`/api/members/request/${id}`, { confirm }),
  drives: () => json<Drives>("/api/drives"),
  switchDrive: (drive: string) => post<{ session: string; drive: string; account: { email: string } }>("/api/drives/switch", { drive }),
  config: () => json<Config>("/api/config", {}, false),
  version: () => json<{ build: string | null }>("/api/version", { cache: "no-store" }, false),
  // A 404 means this deployment has no billing routes.
  billing: () => json<Billing>("/api/billing"),
  checkout: (plan: string, seats: number) => post<{ url: string }>("/api/billing/checkout", { plan, seats }),
  portal: () => post<{ url: string }>("/api/billing/portal"),
};

// ---- drive
export type Entry = { id: number; path: string; kind: "f" | "d" | "l"; mode: number; size: number; version: number; mtime: number; data?: string };
// A past (or the current) version of a file. A delete shows up as a tombstone: deleted true, size 0.
export type Version = { vid?: number; version: number; saved: number; ended?: number; size: number; hash: string;
  by: string | null; byName: string | null; how: null | "merge" | "restore" | "delete"; deleted?: boolean };
export type CloneJob = { job: string; state: "queued" | "running" | "done" | "failed"; phase?: string; path: string; url: string; received?: number;
  objects?: number; objectsDone?: number; files?: number; filesDone?: number; ops?: number; ms: number; error?: string };
export type Deleted = { path: string; deletedAt: number; by: string | null; byName: string | null; size: number; vid: number; version: number };
export type SearchHit = { path: string; kind: "f" | "d" | "l"; size: number; version: number; mtime: number; match: "name" | "content"; lines?: { line: number; text: string }[] };
const q = (o: Record<string, string | number | undefined>) =>
  Object.entries(o).filter(([, v]) => v !== undefined).map(([k, v]) => `${k}=${encodeURIComponent(String(v))}`).join("&");
const d = (op: string, o: Record<string, string | number | undefined> = {}) => `/d/-/${op}?${q(o)}`;

export const drive = {
  // A long folder comes in pages of 1000; the pages are joined here.
  async list(path: string): Promise<{ dir: Entry; entries: Entry[] }> {
    let r = await json<{ dir: Entry; entries: Entry[]; next?: string | null }>(d("list", { path, limit: 1000 }));
    const entries = r.entries;
    while (r.next) { r = await json(d("list", { path, limit: 1000, cursor: r.next })); entries.push(...r.entries); }
    return { dir: r.dir, entries };
  },
  stat: (path: string) => json<Entry>(d("stat", { path })),
  mkdir: (path: string) => json<Entry>(d("mkdir", { path }), { method: "POST" }),
  mv: (path: string, to: string) => json<Entry>(d("mv", { path, to }), { method: "POST" }),
  rm: (path: string) => json(d("rm", { path }), { method: "POST" }),
  rmdir: (path: string) => json(d("rmdir", { path }), { method: "POST" }),
  search: (qs: string, path = "/", regex = false, cursor = "") => enc.current() ? enc.search(qs, path, regex) as Promise<any> : json<{ results: SearchHit[]; truncated: boolean; searched?: number; cursor?: string; partialReasons?: string[] }>(d("search", { q: qs, path, limit: 100, regex: regex ? "1" : "0", cursor })),
  // On an encrypted drive the file (or an old version, by its chunk list) is opened here and handed on as a Response.
  async read(path: string, vid?: number): Promise<Response> {
    const cl = enc.client();
    if (!cl) return req(d("read", { path, vid }));
    if (vid == null) return new Response(await cl.read(path) as BlobPart);
    const h = await drive.versions(path);
    const v: any = h.versions.find((x) => x.vid === vid);
    if (!v) throw new ApiError(404, { errno: "ENOENT", error: "no such version" });
    if (v.chunks && v.chunks.length) {
      const parts: Uint8Array[] = [];
      for (const [k] of v.chunks) parts.push(await cl.readChunk(k));
      return new Response(new Blob(parts as BlobPart[]));
    }
    const raw = new Uint8Array(await (await req(d("read", { path, vid }))).arrayBuffer());
    return new Response(enc.current()!.c.openContent(raw) as BlobPart);
  },
  async versions(path: string, before?: number) {
    const r = await json<{ current: Version | null; versions: Version[]; next: number | null }>(d("versions", { path, before, limit: 50 }));
    const cr = enc.current();
    if (cr) for (const v of [r.current, ...r.versions] as any[]) {
      if (!v) continue;
      if (v.hash) v.hash = cr.c.decHash(v.hash);
      if (Array.isArray(v.chunks) && v.chunks.length) { v.chunks = v.chunks.map(([k, n]: [string, number]) => [cr.c.decChunkKey(k), plain(n)]); v.size = v.chunks.reduce((t: number, x: [string, number]) => t + x[1], 0); }
      else v.size = plain(v.size);
    }
    return r;
  },
  revert: (path: string, vid: number, ifVersion?: number) => json<Entry>(d("revert", { path, vid, ifVersion }), { method: "POST" }),
  undelete: (path: string) => json<Entry>(d("undelete", { path }), { method: "POST" }),
  // Permanently removes the history of deleted files at path ("/" is the whole drive); repeats until the drive says it is done.
  emptyDeleted: async (path: string) => { let r; do r = await json<{ removed: number; more?: boolean }>(d("emptydeleted", { path }), { method: "POST" }); while (r.more); },
  deleted: async (path: string) => {
    const r = await json<{ files: Deleted[] }>(d("deleted", { path, limit: 100 }));
    if (enc.current()) for (const f of r.files) f.size = plain(f.size); // within a few bytes per 1 MB chunk
    return r;
  },
  restore: (o: { t: number } | { bookmark: string }) =>
    json<{ bookmark: string; undo: string; how: "recorded" | "approximate" | "bookmark"; at: number | null; exact: boolean }>(d("restore", o), { method: "POST" }),
  // On an encrypted drive the server clones only when it holds a copy of the drive key (it encrypts what it
  // writes); in end-to-end mode the drive refuses and says to clone on a computer.
  clone: (b: { url: string; path: string; ref?: string; token?: string }) => {
    const cr = enc.current();
    return json<CloneJob>(d("clone"), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(cr ? { ...b, path: cr.c.encPath(b.path) } : b) });
  },
  cloneStatus: (job: string) => json<CloneJob>(d("clone", { job })),
  // The server deletes a folder tree a few thousand files per request; onStep gets the count so far.
  async removeTree(path: string, onStep?: (removed: number) => void): Promise<void> {
    for (let n = 0, more = true; more;) {
      const r = await json<{ removed: number; more: boolean }>(d("rmtree", { path }), { method: "POST" });
      n += r.removed; more = r.more; onStep?.(n);
    }
  },
  // Files up to 4 MB in one request. A bigger file is cut into content-defined chunks (cdc.ts, the same
  // cuts as the mount); one commit lists them, the drive answers with the chunks it lacks, only those go up
  // (4 at a time), and a second commit makes the file appear all at once. onProgress gets bytes sent so far
  // (a chunk the drive already has counts as sent at once).
  async upload(path: string, file: Blob, onProgress?: (sent: number) => void, signal?: AbortSignal): Promise<Entry> {
    const cl = enc.client();
    if (cl) { // sealed here, cut with the drive's own chunking table; only chunks the drive lacks are read again
      const cr = enc.current()!;
      let r: any;
      if (file.size <= 64 * 1024) r = await cl.write(path, new Uint8Array(await file.arrayBuffer()));
      else {
        const pieces = await split(file, cr.c.gear);
        let sent = 0;
        r = await cl.commitList({ path }, pieces, async (p: { off: number; len: number }) => {
          const b = new Uint8Array(await file.slice(p.off, p.off + p.len).arrayBuffer());
          sent += p.len; onProgress?.(sent);
          return b;
        });
      }
      onProgress?.(file.size);
      return r;
    }
    if (file.size <= CHUNK) {
      const r = await json<Entry>(d("write", { path }), { method: "POST", body: file, signal });
      onProgress?.(file.size);
      return r;
    }
    const pieces = await split(file);
    const chunks = pieces.map((p) => [`${session.drive}/c/${p.hash}`, p.len]);
    const commit = () => json<Entry>(d("commit", { path }), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ size: file.size, chunks }), signal });
    let sent = 0;
    try { return await commit(); } catch (e) {
      if (!(e instanceof ApiError && e.errno === "EMISSING")) throw e;
      const missing = new Set<string>(e.body.missing);
      sent = pieces.reduce((n, p, i) => n + (missing.has(chunks[i][0] as string) ? 0 : p.len), 0);
      onProgress?.(sent);
      const todo = pieces.filter((_, i) => missing.delete(chunks[i][0] as string));
      let next = 0;
      const worker = async () => {
        while (next < todo.length) {
          const p = todo[next++];
          const part = file.slice(p.off, p.off + p.len);
          let tries = 0;
          for (;;) {
            try { await json(d("chunk"), { method: "PUT", body: part, signal }); break; } catch (err) {
              if (signal?.aborted || (err instanceof ApiError && err.status < 500) || ++tries >= 3) throw err;
              await new Promise((res) => setTimeout(res, 500 * tries));
            }
          }
          sent += p.len; onProgress?.(sent);
        }
      };
      await Promise.all([worker(), worker(), worker(), worker()]);
    }
    return commit();
  },
};


// ---- change feed
// On an encrypted drive: paths decrypted; a re-key's copy and names this key can't decrypt are skipped,
// and a finished re-key opens the new envelope.
function decEvent(e: FeedEvent): FeedEvent | null {
  const cr = enc.current();
  if (!cr) return e;
  if (e.type === "rekey") { enc.reopen(); return null; }
  if (e.path === enc.E2.REKEY_DIR || e.path.startsWith(enc.E2.REKEY_DIR + "/")) return null;
  try { return { ...e, path: cr.c.decPath(e.path), to: e.to ? cr.c.decPath(e.to) : e.to }; } catch { return null; }
}
export type FeedEvent = { type: string; path: string; to?: string; dir?: boolean; c?: string; t: number };
export function watch(onEvent: (e: FeedEvent) => void, onState: (live: boolean) => void): () => void {
  let ws: WebSocket | null = null, stopped = false, timer: number | undefined, ping: number | undefined, delay = 1000;
  const open = async () => {
    if (stopped || !session.token) return;
    // A one-time ticket keeps the session key out of the URL; an older server without tickets takes ?key=.
    let q = `key=${encodeURIComponent(session.token)}`;
    try {
      const r = await fetch("/api/watch-ticket", { method: "POST", headers: { authorization: `Bearer ${session.token}` } });
      if (r.ok) q = `ticket=${encodeURIComponent((await r.json()).ticket)}`;
      else if (r.status !== 404) throw new Error(String(r.status));
    } catch {
      if (!stopped) { timer = window.setTimeout(open, delay); delay = Math.min(delay * 2, 30000); }
      return;
    }
    if (stopped) return;
    const cr = enc.current(); // a device that decrypts gets the events as stored (see account-drive.js emit)
    ws = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/d/-/watch?batch=1&${q}${cr ? `&e2ee=${cr.epoch}` : ""}`);
    ws.onopen = () => { delay = 1000; onState(true); ping = window.setInterval(() => ws?.readyState === 1 && ws.send("ping"), 30000); };
    // batch=1: a message is one change or an array of changes.
    ws.onmessage = (m) => { if (m.data === "pong") return; try { const v = JSON.parse(m.data); for (const e of Array.isArray(v) ? v : [v]) { const x = decEvent(e); if (x) onEvent(x); } } catch { /* ignore */ } };
    ws.onclose = () => {
      onState(false); clearInterval(ping);
      if (!stopped) { timer = window.setTimeout(open, delay); delay = Math.min(delay * 2, 30000); }
    };
  };
  open();
  return () => { stopped = true; clearTimeout(timer); clearInterval(ping); ws?.close(); };
}
