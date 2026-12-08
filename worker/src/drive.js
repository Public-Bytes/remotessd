// The drive: a Durable Object per drive, and the Worker that routes /d/<drive>/<op> requests to it.
// One Durable Object per drive holds the file tree in SQLite. Files up to INLINE bytes are stored in the
// SQLite row itself; larger files are split by content-defined chunking (src/cdc.js, 256 KB to 4 MB,
// about 1 MB on average) into pieces stored in R2 under <drive>/c/<sha256>. A file's chunk list is
// [[key, size], ...]. Because cut points follow the content, an edit or an insert in the middle of a
// big file changes only the chunks around it, and a client uploads only the chunks the drive lacks.
// The drive records every chunk stored in R2 (table chunks), and a commit is refused (EMISSING, with
// the list of missing keys) unless every chunk it lists is recorded with the right size.
// Chunks never change. Clients can open a WebSocket (hibernation API) to get one message for every change.
//
// History: every version of every file is kept (table versions) for RETENTION after it stopped being
// current, with who saved it and whether it was a merge, a restore or a delete. A save that started from
// an older version (`merge`, sent by the mount's uploader) is merged three ways when the file is text and
// the edits don't overlap (src/merge.js); otherwise the last save wins and the other version stays in
// history. A cleanup alarm drops expired versions, then deletes R2 chunks that no file or kept version
// uses (see cleanup()). Expiry counts from when a version stopped being current, so every file as it was
// at any moment of the retention window keeps its chunks, and a point-in-time restore of the Durable
// Object still brings files back.
// Old versions of inline files don't stay in SQLite: shortly after a version stops being current, the
// alarm packs the bytes of waiting versions (identical content once) into one R2 object, stored and
// cleaned up like a chunk (<drive>/c/<sha256 of the pack>), and the version row keeps only
// [[packKey, size, offset]] (see offload()). Packing keeps R2 writes to about one per minute or per
// PACK_BYTES, however many small saves there are. A soft limit (SQLITE_SOFT_MAX) refuses new content
// with ENOSPC before the Durable Object's 10 GB SQLite limit is near.
//
// Current small files work the same way once they are cold: the drive keeps a hot set of small files'
// bytes in SQLite (up to HOT_BYTES per drive; files not written or read for a while go first), and the alarm
// packs the rest into R2 packs like old versions, keeping [[packKey, size, offset]] in the row (see
// packFiles()). A packed file reads with one R2 range read; readmany, tree and search read many packed
// files with one range read per run of nearby files in a pack (see readPacked()). A packed file that is
// read comes back into the hot set while there is room, and leaves it again without a new R2 write.
// So SQLite holds metadata plus at most about HOT_BYTES of content, and the soft limit applies to the
// metadata.
//
// For a mounted folder the drive also keeps explicit directories, symlinks, a mode per entry (for the
// executable bit), a stable inode number per entry (the row id, kept across renames), rename that
// replaces an existing entry, rmdir that refuses a non-empty directory, and a listing that carries the
// bytes of small files so one request can fill a client's cache for a whole folder.
// It also counts every request the drive serves and refuses all requests (HTTP 429) above CAP.
import { searchDrive, prepareSearch, indexBatch, needsIndex } from "./search.js";
import { DurableObject } from "cloudflare:workers";
import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { chunks as cdcChunks, CDC_MAX } from "./cdc.js";
import { merge3, MERGE_MAX } from "./merge.js";

const INLINE = 64 * 1024;
const E2EE_OVERHEAD = 28; // an encrypted piece is its plaintext plus a 12-byte nonce and 16-byte tag (docs/e2ee.md)
const CAP_DEFAULT = 1_500_000; // hard cap on requests served by all drives together, ever (split evenly between drives); env CAP_TOTAL or CAP overrides
const LIST_FILE_MAX = 32 * 1024; // listing carries bytes of inline files up to this size
const LIST_BYTES_MAX = 2 * 1024 * 1024; // and up to this many bytes in total per listing
const READMANY_BYTES = 4 * 1024 * 1024; // most bytes returned by one readmany request
const TREE_PAGE = 10000; // most entries returned by one tree request
const BATCH_MAX = 1000; // most items in one batch request
const BATCH_SLICE = 50; // batch items run between two chances for other requests to run
const BATCH_BYTES = 8 * 1024 * 1024; // most body bytes in one batch request
const DAY = 86400_000;
const RETENTION = 30 * DAY; // history kept after a version stops being current; env VERSION_RETENTION_MS overrides (tests)
const CHUNK_GRACE = DAY; // an unreferenced chunk younger than this may belong to a commit in progress; env CHUNK_GRACE_MS
const SWEEP_DELAY = 10 * 60_000; // a chunk marked unused is deleted from R2 this long after; env CHUNK_SWEEP_MS
const CLEANUP_EVERY = 6 * 3600_000; // env CLEANUP_EVERY_MS
const EXPIRE_SLICE = 250; // expired versions deleted between two chances for waiting requests to run
const OFFLOAD_DELAY = 60_000; // an inline version is moved to R2 about this long after it stops being current; env OFFLOAD_DELAY_MS
const PACK_BYTES = 4 * 1024 * 1024; // most bytes in one pack of old inline versions
const PACK_ROWS = 1000; // most versions in one pack
const PACK_MIN = 256 * 1024; // old versions wait in SQLite until this many bytes are pending (env PACK_MIN_BYTES)
const PACK_WAIT = 3600_000; // or until the oldest has waited this long (env PACK_WAIT_MS), so a light user doesn't pay an R2 write per tiny pack
const PACKED_MAX = 10000; // content hashes of recent packs kept in memory for dedupe
const PACK_DEDUP_AGE = DAY; // a new version may point into an existing pack only if that pack is younger (bounds how long a pack outlives its own versions)
const SQLITE_SOFT_MAX = 8e9; // new entries are refused above this many bytes of SQLite metadata (SQLite minus the hot set; the hard limit is 10 GB); env SQLITE_SOFT_MAX
const SQLITE_TOTAL_MAX = 9.5e9; // and above this many bytes of SQLite in all (a hot set not packed yet); env SQLITE_TOTAL_MAX
const HOT_BYTES = 1e9; // most bytes of current small files kept in SQLite; env HOT_BYTES
const HOT_LOW = 0.9; // packing a full hot set stops at this share of HOT_BYTES, leaving room for reads to come back in
const USE_EVERY = 3600_000; // a hot file's last use is written at most this often
const SWEEP_ROWS = 2000; // rows the hot-set clock looks at per step
const PACK_REST = 10 * 60_000; // after a walk of the hot set that found nothing to pack
const ID_BLOCK = 1000; // ids and version ids are reserved in meter this many at a time
const PACK_ROUNDS = 2; // packs written per offload call (the alarm comes back a second later for more)
const APPLY_SLICE = 100; // rows switched to their pack between two chances for waiting requests to run
const SCAN_SLICE = 5; // steps of the hot-set clock between two chances for waiting requests to run
const SCAN_STEPS = 10; // most steps of the hot-set clock per offload call (it walks on at the next one)
const RMTREE_SLICE = 100; // entries one rmtree deletes between two chances for waiting requests to run
const RMTREE_MAX = 2000; // most entries one rmtree request deletes; the client asks again while it answers `more`
const MARK_SLICE = 5000; // rows the cleanup's scan for used chunks reads between two chances for waiting requests to run
const INPLACE_MAX = 256; // a value this small is replaced by its pack reference in place (see packFiles()), and an old version this small keeps its bytes (see archive())
// sqlite_sequence holds this for files and versions, so an insert that gives its own id doesn't write it.
const SEQ_MAX = "9223372036854775807";
const PACK_GAP = 256 * 1024; // ranges of one pack less than this apart are read with one R2 request
const VCOLS = "path,fid,version,kind,mode,size,chunks,hash,inline,data,mtime,saved,ended,by,cid,how,bytes";

const parentOf = (p) => p.slice(0, Math.max(p.lastIndexOf("/"), 0)) || "/";
const norm = (p) => "/" + String(p || "").split("/").filter(Boolean).join("/");
const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
// A name no local file system can hold ("." or "..", a NUL) would let a client that copies the drive to disk
// write outside its folder, so new entries can't have one.
export const badPath = (p) => typeof p !== "string" || p.includes("\0") || p.split("/").some((s) => s === "." || s === "..");
const CREATES = new Set(["commit", "mkdir", "symlink", "mknod", "revert", "undelete"]);
// Requests that change files: each one is followed by a restore point (see pitrRecord()).
const PITR_OPS = new Set([...CREATES, "batch", "rm", "rmdir", "rmtree", "mv", "attr"]);
const PITR_KEEP = 30 * DAY; // Cloudflare keeps a Durable Object's change log this long
const PITR_EVERY = 1000; // restore points are recorded at most this often (ms)
const META = "id,path,kind,mode,size,version,chunks,hash,inline,mtime,ctime,atime,CASE WHEN kind='l' THEN by END AS lby";
// A client may name the inode number of an entry it creates, so the number it showed while the entry was
// pending stays the same after the upload and on its next start (git compares inode numbers and ctime in
// its index). Clients show id + 1 as an entry's inode number, so the entry takes the id ino - 1 when that id
// is free: a primary key lookup, with no column or index that every new entry would write. Accepted only in
// the range clients pick from (ids the drive hands out stay far below it) and below 2^53 (JSON numbers).
const INO_MIN = 2 ** 48;
const okIno = (n) => Number.isSafeInteger(n) && n > INO_MIN ? n : 0;
const okTime = (n) => Number.isSafeInteger(n) && n > 0 ? n : 0;
// A packed small file is still inline to clients: its pack reference stays internal.
const meta = (r) => r && { ...r, chunks: r.inline ? [] : JSON.parse(r.chunks), inline: !!r.inline };
// A link's creator (key id) stays inside the drive; a client learns only whether its own key made the link
// (`own`), which a mount uses to show its own absolute links as links (see the mount's view()).
const ownLinks = (r, by) => {
  if (!r || typeof r !== "object") return r;
  for (const e of [r, r.dir, ...(r.entries || []), ...(r.results || [])]) {
    if (!e || typeof e !== "object" || !("lby" in e)) continue;
    if (e.kind === "l") e.own = e.lby === (by ?? null);
    delete e.lby;
  }
  return r;
};
const b64 = (b) => Buffer.from(b).toString("base64");
const ROOT = { id: 0, path: "/", kind: "d", mode: 0o755, size: 0, version: 0, chunks: [], hash: null, inline: false, mtime: 0, ctime: 0, atime: 0 };
const SPECIAL = ["p", "s", "c", "b"]; // fifo, socket, char device, block device (rdev kept in size)
const err = (status, errno, extra) => ({ status, errno, ...extra });
// Lets requests waiting for the object run between slices of background work (the alarm holds nothing
// while it awaits a timer).
const breather = () => new Promise((r) => setTimeout(r, 0));
// The keys the cleanup finds in use, as a Bloom filter (4 MiB for any number of chunks, where a Set of 500,000
// keys took about 140 MB). It can only err toward "used", which keeps a chunk until the next cleanup and never
// deletes one that is in use; each run hashes with its own seed, so a chunk it keeps wrongly isn't kept again.
const bloom = () => {
  const bits = new Uint8Array(1 << 22), seed = (Math.random() * 2 ** 32) >>> 0;
  const spots = (k) => {
    let a = seed ^ 0x811c9dc5, b = 0x9e3779b9;
    for (let j = 0; j < k.length; j++) { const c = k.charCodeAt(j); a = Math.imul(a ^ c, 16777619); b = Math.imul(b + c, 0x85ebca6b) ^ (b >>> 13); }
    return [0, 1, 2, 3].map((i) => ((a >>> 0) + i * ((b | 1) >>> 0)) % (bits.length * 8));
  };
  return {
    add(k) { for (const x of spots(k)) bits[x >> 3] |= 1 << (x & 7); },
    has(k) { return spots(k).every((x) => bits[x >> 3] & (1 << (x & 7))); },
  };
};
const ALARM_BUDGET = 15_000; // background work one alarm does before it sets the next one (ms, wall time)

export class RemotessdDrive extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.env = env;
    this.nDrives = String(env.DRIVES || "main").split(",").length;
    this.retention = Number(env.VERSION_RETENTION_MS) || RETENTION;
    this.grace = Number(env.CHUNK_GRACE_MS) || CHUNK_GRACE;
    this.sweepDelay = Number(env.CHUNK_SWEEP_MS) || SWEEP_DELAY;
    this.cleanupEvery = Number(env.CLEANUP_EVERY_MS) || CLEANUP_EVERY;
    this.capTotal = Number(env.CAP_TOTAL) || Number(env.CAP) || CAP_DEFAULT;
    this.offloadDelay = Number(env.OFFLOAD_DELAY_MS) || OFFLOAD_DELAY;
    this.packMin = env.PACK_MIN_BYTES != null && env.PACK_MIN_BYTES !== "" ? Number(env.PACK_MIN_BYTES) : PACK_MIN;
    this.packWait = Number(env.PACK_WAIT_MS) || PACK_WAIT;
    this.sqliteMax = Number(env.SQLITE_SOFT_MAX) || SQLITE_SOFT_MAX;
    this.sqliteTotal = Number(env.SQLITE_TOTAL_MAX) || SQLITE_TOTAL_MAX;
    this.hotMax = env.HOT_BYTES != null && env.HOT_BYTES !== "" ? Number(env.HOT_BYTES) : HOT_BYTES;
    this.sql = ctx.storage.sql;
    // Restore points: changes not recorded yet ran from pitr.first to pitr.last; busy counts changes running.
    this.pitr = { first: 0, last: 0, busy: 0, at: 0, timer: null };
    this.requests = 0;
    this.st = { calls: 0, rowsRead: 0, rowsWritten: 0, sent: 0, ops: {}, r2Puts: 0, r2PutBytes: 0, r2Gets: 0, r2GetBytes: 0, chunkDedup: 0, batchItems: 0, promoted: 0, prof: {} };
    this.profAt = 0; this.profLabel = null;
    // Clients ping the change feed to detect a dead connection; answer without waking the object.
    try { ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong")); } catch {}
    // A subclass may leave the tables of an object that has none yet for later (see AccountDrive).
    this.empty = this.deferTables(ctx);
    if (!this.empty) this.openTables();
  }
  deferTables() { return false; }
  // Creates or migrates the tables and loads the counters kept in them.
  openTables() {
    this.empty = false;
    this.sql.exec(`CREATE TABLE IF NOT EXISTS files(id INTEGER PRIMARY KEY AUTOINCREMENT, path TEXT NOT NULL UNIQUE,
      parent TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'f', mode INTEGER NOT NULL DEFAULT 420,
      size INTEGER NOT NULL, version INTEGER NOT NULL, chunks TEXT NOT NULL, hash TEXT, inline INTEGER NOT NULL DEFAULT 0,
      data BLOB, mtime INTEGER NOT NULL, ctime INTEGER NOT NULL DEFAULT 0, atime INTEGER NOT NULL DEFAULT 0);
      CREATE INDEX IF NOT EXISTS files_parent_path ON files(parent, path);
      CREATE TABLE IF NOT EXISTS meter(k TEXT PRIMARY KEY, v INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS chunks(key TEXT PRIMARY KEY, size INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS versions(vid INTEGER PRIMARY KEY AUTOINCREMENT, path TEXT NOT NULL, fid INTEGER,
        version INTEGER NOT NULL, kind TEXT NOT NULL, mode INTEGER NOT NULL DEFAULT 420, size INTEGER NOT NULL, chunks TEXT NOT NULL,
        hash TEXT, inline INTEGER NOT NULL DEFAULT 0, data BLOB, mtime INTEGER NOT NULL, saved INTEGER NOT NULL, ended INTEGER NOT NULL,
        by TEXT, cid TEXT, how TEXT, bytes INTEGER NOT NULL DEFAULT 0);
      CREATE INDEX IF NOT EXISTS versions_path ON versions(path, vid);
      CREATE TABLE IF NOT EXISTS conf(k TEXT PRIMARY KEY, v TEXT);
      CREATE TABLE IF NOT EXISTS vdata(vid INTEGER PRIMARY KEY, data BLOB NOT NULL);
      CREATE TABLE IF NOT EXISTS vrefs(hi INTEGER PRIMARY KEY, refs TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS packs(id INTEGER PRIMARY KEY, key TEXT NOT NULL, at INTEGER NOT NULL, hashes TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS pitr(t INTEGER PRIMARY KEY, f INTEGER NOT NULL, b TEXT NOT NULL);`);
    // ctime (last change of content or attributes) and atime (only ever set explicitly, as with
    // noatime; 0 = same as mtime) are added by migration, because older drives lack them.
    const cols = this.sql.exec("PRAGMA table_info(files)").toArray().map((c) => c.name);
    for (const c of ["ctime", "atime", "saved"]) {
      if (!cols.includes(c)) this.sql.exec(`ALTER TABLE files ADD COLUMN ${c} INTEGER NOT NULL DEFAULT 0`);
    }
    // Who saved the current content (key id), from which client, and how ('merge', 'restore' or null).
    for (const c of ["by", "cid", "how"]) if (!cols.includes(c)) this.sql.exec(`ALTER TABLE files ADD COLUMN ${c} TEXT`);
    // used: last write or (at most hourly) read, which orders the hot set.
    if (!cols.includes("used")) this.sql.exec("ALTER TABLE files ADD COLUMN used INTEGER NOT NULL DEFAULT 0");
    if (!this.sql.exec("SELECT 1 FROM conf WHERE k='schema' AND v='4'").toArray().length) this.ctx.storage.transactionSync(() => this.migrate());
    // at: when the chunk was last stored or asked for; dead: marked unused, to be deleted from R2.
    const ccols = this.sql.exec("PRAGMA table_info(chunks)").toArray().map((c) => c.name);
    if (!ccols.includes("at")) this.sql.exec("ALTER TABLE chunks ADD COLUMN at INTEGER NOT NULL DEFAULT 0");
    if (!ccols.includes("dead")) this.sql.exec("ALTER TABLE chunks ADD COLUMN dead INTEGER NOT NULL DEFAULT 0");
    prepareSearch(this, cols);
    this.loadCounters();
    this.sweeping = null; // { keys: Set, done: Promise } while chunks are being deleted from R2
    // The drive's name (the R2 key prefix), kept so the alarm knows it after a restart.
    const nm = this.sql.exec("SELECT v FROM conf WHERE k='name'").toArray()[0];
    if (nm) this.name = nm.v;
    const m = this.sql.exec("SELECT v FROM meter WHERE k='requests'").toArray()[0];
    this.requests = m ? m.v : 0;
  }
  // Schema 3 writes fewer SQLite rows per change (each row written is billed, and an index entry is a row):
  // - files_parent is gone (files_parent_path covers it), and so are versions_ended (cleanup walks versions
  //   in vid order, which is the order they ended in), versions_inline (offload starts after the last
  //   version it moved, meter 'offvid') and versions_packed (a pack finds content packed recently in
  //   memory instead, see writePack()).
  // - The bytes of the hot set (meter 'hot') are counted in memory and written with the usage, not by
  //   triggers on every change; 'hot' is -1 while a newer count is only in memory, and a drive that stopped
  //   in that state counts again when it starts (loadCounters()).
  // - The hot set is no longer ordered by an index on files.used, which every save rewrote; packFiles() walks
  //   the files in id order instead, like a clock.
  // - Ids and version ids are handed out by the drive (newId()), so inserts don't rewrite sqlite_sequence.
  // Schema 4 makes moving an old version to R2 cost one row instead of three. A version row never holds bytes:
  // the bytes of an old small version wait in vdata (a table with no index, so a row costs 1 to write and 1
  // to delete), and once packed, the version's pack reference goes into one vrefs row per pack (keyed by
  // the pack's highest vid) instead of into the version row, which an index entry makes costly to rewrite.
  // packs keeps the content hashes of recent packs, so identical content is stored once even after the
  // object restarts and its in-memory list of recent packs is gone.
  migrate() {
    const one = (s, ...a) => this.sql.exec(s, ...a).toArray()[0] || {};
    const set = (k, v) => this.sql.exec("INSERT INTO meter(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v", k, v);
    if (one("SELECT v FROM meter WHERE k='hot'").v == null) set("hot", -1);
    const pending = one("SELECT MIN(vid) AS m FROM versions WHERE inline=1 AND data IS NOT NULL").m;
    set("offvid", pending != null ? pending - 1 : one("SELECT MAX(vid) AS m FROM versions").m || 0);
    for (const t of ["files", "versions"]) {
      const k = t === "files" ? "idnext" : "vidnext", seq = one("SELECT seq FROM sqlite_sequence WHERE name=?", t).seq || 0;
      // A drive migrated before already holds SEQ_MAX there and its own mark in meter.
      const used = Math.max(seq < Number.MAX_SAFE_INTEGER ? seq : 0, (one("SELECT v FROM meter WHERE k=?", k).v || 1) - 1, one(`SELECT MAX(${t === "files" ? "id" : "vid"}) AS m FROM ${t}`).m || 0);
      set(k, used + 1);
      this.sql.exec("DELETE FROM sqlite_sequence WHERE name=?", t);
      this.sql.exec(`INSERT INTO sqlite_sequence(name,seq) VALUES(?,${SEQ_MAX})`, t);
    }
    this.sql.exec(`DROP TRIGGER IF EXISTS files_hot_i; DROP TRIGGER IF EXISTS files_hot_d; DROP TRIGGER IF EXISTS files_hot_u;
      DROP INDEX IF EXISTS files_cold; DROP INDEX IF EXISTS files_parent; DROP INDEX IF EXISTS versions_ended; DROP INDEX IF EXISTS versions_inline;
      DROP INDEX IF EXISTS versions_packed;`);
    // Schema 4: bytes of old versions waiting for a pack live in vdata, not in the version row (see archive()).
    this.sql.exec("INSERT OR IGNORE INTO vdata(vid,data) SELECT vid,data FROM versions WHERE data IS NOT NULL AND inline=1 AND chunks='[]' AND length(data)>0");
    this.sql.exec("UPDATE versions SET data=NULL WHERE data IS NOT NULL");
    this.sql.exec("INSERT OR REPLACE INTO conf(k,v) VALUES('schema','4')");
  }
  loadCounters() {
    const m = Object.fromEntries(this.sql.exec("SELECT k,v FROM meter WHERE k IN ('hot','idnext','vidnext','offvid')").toArray().map((r) => [r.k, r.v]));
    this.countsLost = !(m.hot >= 0);
    this.hot = this.countsLost ? this.sql.exec("SELECT COALESCE(SUM(length(data)),0) AS n FROM files WHERE data IS NOT NULL AND kind='f'").toArray()[0].n : m.hot;
    this.countsDirty = this.countsLost; // written at the next flush
    this.pendingLoad();
    // Every id below the reserved mark may have been handed out before a restart.
    const mark = (k, t, c) => Number.isSafeInteger(m[k]) && m[k] > 0 ? m[k] : (this.sql.exec(`SELECT MAX(${c}) AS m FROM ${t}`).toArray()[0].m || 0) + ID_BLOCK;
    const id = mark("idnext", "files", "id"), vid = mark("vidnext", "versions", "vid");
    this.ids = { idnext: { next: id, top: id }, vidnext: { next: vid, top: vid } };
  }
  // Bytes of old versions waiting in vdata, and when the oldest of them stopped being current.
  pendingLoad() {
    const r = this.sql.exec("SELECT COALESCE(SUM(length(data)),0) AS n, MIN(vid) AS v FROM vdata").toArray()[0];
    this.vpend = r.n;
    this.vold = r.v == null ? null : (this.sql.exec("SELECT ended FROM versions WHERE vid=?", r.v).toArray()[0] || { ended: Date.now() }).ended;
  }
  pendingOldest() {
    const r = this.sql.exec("SELECT vid FROM vdata ORDER BY vid LIMIT 1").toArray()[0];
    if (!r) { this.vpend = 0; this.vold = null; return; }
    this.vold = (this.sql.exec("SELECT ended FROM versions WHERE vid=?", r.vid).toArray()[0] || { ended: Date.now() }).ended;
  }
  newId(k) {
    const s = this.ids[k];
    if (s.next >= s.top) { s.top = s.next + ID_BLOCK; this.setMeter(k, s.top); }
    return s.next++;
  }
  hotAdd(d) { if (d) { this.hot += d; this.countsChanged(); } }
  countsChanged() { if (!this.countsDirty) { this.countsDirty = true; this.setMeter("hot", -1); } }
  flushCounts() { if (this.countsDirty) { this.countsDirty = false; this.setMeter("hot", this.hot); } }
  q(s, ...a) {
    const c = this.sql.exec(s, ...a);
    const rows = c.toArray();
    this.st.rowsRead += c.rowsRead;
    this.st.rowsWritten += c.rowsWritten;
    return rows;
  }
  // Request meter. Every request the Worker serves for this drive passes through here once.
  // The total is written to SQLite every 20 requests, so an eviction can lose at most 19.
  tick(op) {
    if (this.requests >= this.cap()) return false;
    this.requests++;
    this.st.ops[op] = (this.st.ops[op] || 0) + 1;
    if (this.requests % 20 === 0) this.flushMeter();
    return true;
  }
  cap() { return Math.floor(this.capTotal / this.nDrives); }
  // Time profile by event: the clock stands still while code runs and moves on when the next event
  // (a request, an alarm, a resumed await) is delivered, so under load the gap between two event starts
  // is the time the first one took. st.prof holds [ms, events] per label.
  mark(label) {
    const t = Date.now();
    if (this.profLabel) { const x = (this.st.prof[this.profLabel] ||= [0, 0]); x[0] += t - this.profAt; x[1]++; }
    this.profAt = t; this.profLabel = label;
  }
  flushMeter() { this.sql.exec("INSERT INTO meter(k,v) VALUES('requests',?) ON CONFLICT(k) DO UPDATE SET v=excluded.v", this.requests); this.flushCounts(); }

  // Change feed: every connected socket gets every event. Sockets survive hibernation.
  async fetch(req) {
    if (!this.tick("watch")) return new Response("request cap reached", { status: 429 });
    const [client, server] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(server);
    return new Response(null, { status: 101, webSocket: client });
  }
  webSocketMessage(ws, msg) { if (msg === "ping") ws.send("pong"); }
  webSocketClose(ws, code) { try { ws.close(code, "closed"); } catch {} }
  emit(ev) {
    const s = JSON.stringify({ ...ev, t: Date.now() });
    for (const ws of this.ctx.getWebSockets()) { try { ws.send(s); this.st.sent++; } catch {} }
  }

  // One entry point for every request, so each one is counted exactly once.
  isE2EE() { return false; } // AccountDrive: drives whose files are encrypted on the clients
  op(name, a = {}) {
    const w = PITR_OPS.has(name);
    if (w) this.changing(1);
    let r;
    try { r = this.op1(name, a); } catch (e) { if (w) this.changing(-1); throw e; }
    if (r && typeof r.then === "function") return r.then((x) => { if (w) this.changing(-1); return ownLinks(x, a.by); }, (e) => { if (w) this.changing(-1); throw e; });
    if (w) this.changing(-1);
    return ownLinks(r, a.by);
  }

  // Point-in-time restore. Cloudflare's getBookmarkForTime() is approximate (restores were seen to land 10
  // to 40 s early), so after changes the drive records (time of the last change, bookmark) at most once a
  // second, and a restore to t uses the newest record at or before t: every change that ended by then is
  // in, nothing that started after it. Recorded by a timer after the change, so the request doesn't wait;
  // the row is charged like any background work, and so is its delete 30 days later.
  changing(d) {
    const p = this.pitr, now = Date.now();
    p.busy += d;
    if (!p.first) p.first = now;
    p.last = now;
    if (d < 0) this.pitrSoon();
  }
  pitrSoon() {
    const p = this.pitr;
    if (p.timer || !p.first) return;
    p.timer = setTimeout(() => { p.timer = null; this.pitrRecord().catch((e) => { p.err = String(e).slice(0, 200); }); }, Math.max(0, p.at + PITR_EVERY - Date.now()));
  }
  async pitrRecord() {
    const p = this.pitr;
    if (!p.first || p.busy) return; // a change still running schedules the record when it ends
    const { first, last } = p;
    // A bookmark taken before the change's write is durable can leave it out, so wait for that first.
    await this.ctx.storage.sync();
    const b = await this.ctx.storage.getCurrentBookmark();
    if (p.busy || p.last !== last) return; // a change ran meanwhile and may be in b: its end schedules again
    p.first = 0; p.at = Date.now();
    this.sql.exec("INSERT OR REPLACE INTO pitr(t,f,b) VALUES(?,?,?)", last, first, b);
    this.sql.exec("DELETE FROM pitr WHERE t<?", p.at - PITR_KEEP);
  }
  // Picks the bookmark for time t. how: "recorded" (exact unless changes less than a second apart straddle
  // t, then exact is false and those changes are left out) or "approximate" (before the drive's first
  // record, Cloudflare's getBookmarkForTime()).
  async pitrFind(t) {
    const p = this.pitr;
    if (p.timer) { clearTimeout(p.timer); p.timer = null; }
    await this.pitrRecord();
    const rec = this.q("SELECT t,b FROM pitr WHERE t<=? ORDER BY t DESC LIMIT 1", t)[0];
    if (!rec) return { bookmark: await this.ctx.storage.getBookmarkForTime(t), how: "approximate", at: null, exact: false };
    const next = this.q("SELECT f FROM pitr WHERE t>? ORDER BY t LIMIT 1", t)[0];
    return { bookmark: rec.b, how: "recorded", at: rec.t, exact: !(next && next.f <= t) && !(p.first && p.first <= t) };
  }
  op1(name, a = {}) {
    if (!this.tick(name)) return err(429, "EQUOTA");
    this.st.calls++;
    if (a.drive && a.drive !== this.name) { this.name = a.drive; this.sql.exec("INSERT OR REPLACE INTO conf(k,v) VALUES('name',?)", a.drive); }
    if ((CREATES.has(name) && badPath(a.path)) || (name === "mv" && badPath(a.to))) return err(400, "EINVAL", { error: "a path may not contain . or .. as a name, or a NUL" });
    switch (name) {
      case "tick": return { status: 200 };
      case "chunkhave": return this.chunkHave(a.key, a.size);
      case "chunkstored": this.chunkStored(a.key, a.size, true); return { status: 200 };
      case "stats": this.flushMeter(); return { status: 200, requests: this.requests, cap: this.cap(), ...this.st, sockets: this.ctx.getWebSockets().length, ...this.sqliteUse(),
        versionsInSqlite: this.q("SELECT COUNT(*) AS n FROM vdata").map((r) => r.n)[0], versionBytesInSqlite: this.vpend, packMin: this.packMin, packWait: this.packWait,
        retention: this.retention, chunkGrace: this.grace,
        versionPackRows: this.q("SELECT COUNT(*) AS n FROM vrefs").map((r) => r.n)[0],
        restorePoints: this.q("SELECT COUNT(*) AS n, MAX(t) AS last FROM pitr")[0], restorePending: { first: this.pitr.first, last: this.pitr.last, busy: this.pitr.busy, error: this.pitr.err || null },
        searchIndexBytesProcessed: this.meterOf("searchIndexBytes"), searchIndexFilesProcessed: this.meterOf("searchIndexFiles"),
        filesInSqlite: this.q("SELECT COUNT(*) AS n FROM files WHERE data IS NOT NULL AND kind='f'").map((r) => r.n)[0] };
      case "stat": return this.stat(a.path);
      case "list": return this.list(a.path, a.data, a.limit, a.cursor);
      case "read": return a.vid != null || a.version != null ? this.readVersion(a.path, a.vid, a.version) : this.read(a.path);
      case "readmany": return this.readMany(a.paths);
      case "tree": return this.tree(a.path, a.after, a.limit, a.data);
      case "batch": return this.batch(a.items, a.by);
      case "commit": return this.save(a.path, a.f, a);
      case "mkdir": return this.mkdir(a.path, a.mode, a.cid, false, a.ino);
      case "symlink": return this.symlink(a.path, a.target, a.cid, a);
      case "mknod": return this.mknod(a.path, a.kind, a.mode, a.rdev, a.cid);
      case "rm": return this.remove(a.path, a.ifVersion, a.cid, a.by);
      case "rmdir": return this.rmdir(a.path, a.cid);
      case "rmtree": return this.rmtree(a.path, a.cid, a.by);
      case "mv": return this.rename(a.path, a.to, a.cid, a.by, a.ctime);
      case "attr": return this.attr(a.path, a);
      case "restore": return this.restore(a.t, a.bookmark);
      case "versions": return this.versions(a.path, a.limit, a.before);
      case "deleted": return this.deleted(a.path, a.limit);
      case "revert": return this.revert(a.path, a.vid, a);
      case "undelete": return this.undelete(a.path, a);
      case "emptydeleted": return this.emptyDeleted(a.path);
      case "cleanup": if (a.forget) this.packed = null; return this.offload(true).then(async (o) => ({ ...(await this.cleanup()), offloaded: o.moved, packs: o.packs, filesPacked: o.files, offloadMore: o.more }));
      case "search":
        if (needsIndex(this)) this.armIndex();
        return searchDrive(this, a);
      case "where": return this.where();
    }
    return err(400, "EINVAL");
  }
  // Chunk upload, step 1 (counted): is this chunk already stored? Then the Worker skips the R2 write.
  // A chunk being deleted from R2 right now is waited for, so the client's upload lands after the delete.
  // Asking for a chunk also marks it as recently wanted, which holds off its cleanup.
  async chunkHave(key, size) {
    if (this.sweeping && this.sweeping.keys.has(key)) await this.sweeping.done;
    const r = this.q("SELECT size,dead FROM chunks WHERE key=?", key)[0];
    if (r) this.q("UPDATE chunks SET at=? WHERE key=?", Date.now(), key);
    if (r && r.size === size && !r.dead) { this.st.chunkDedup++; return { status: 200, have: true }; }
    return { status: 200, have: false };
  }
  // Chunk upload, step 2 (part of the same request, not counted again): the chunk is now in R2.
  chunkStored(key, size, wrote) {
    this.q("INSERT INTO chunks(key,size,at,dead) VALUES(?,?,?,0) ON CONFLICT(key) DO UPDATE SET size=excluded.size,at=excluded.at,dead=0", key, size, Date.now());
    if (wrote) { this.st.r2Puts++; this.st.r2PutBytes += size; }
    this.setMeter("gc", 1);
    this.armCleanup();
  }
  // Keys in list that the drive has no record of (or with another size).
  missingChunks(list) {
    const miss = [];
    for (const c of list) {
      if (!Array.isArray(c) || typeof c[0] !== "string" || !Number.isInteger(c[1])) return null;
      const r = this.q("SELECT size,dead FROM chunks WHERE key=?", c[0])[0];
      if (!r || r.size !== c[1] || r.dead) miss.push(c[0]);
    }
    return miss;
  }
  row(path) { return path === "/" ? ROOT : meta(this.q(`SELECT ${META} FROM files WHERE path=?`, path)[0]) || null; }
  stat(path) { const r = this.row(path); return r ? { status: 200, ...r } : err(404, "ENOENT"); }
  async read(path) {
    const r = this.q(`SELECT ${META},data,used FROM files WHERE path=?`, path)[0];
    if (!r) return err(404, "ENOENT");
    const { data, used, ...m } = r;
    const ref = !data && r.inline && r.kind === "f" ? JSON.parse(r.chunks)[0] : null;
    if (!ref) {
      if (data && r.kind === "f") this.noteUse(r.id, used);
      return { status: 200, ...meta(m), data: data ? new Uint8Array(data) : null };
    }
    const [b] = await this.readPacked([{ key: ref[0], n: ref[1], at: ref[2] }]);
    if (!b) return err(500, "EIO", { error: "file data missing" });
    this.promote([{ id: r.id, version: r.version, data: b }]);
    return { status: 200, ...meta(m), data: b, pack: ref[0] };
  }
  // Records that a hot file was read (at most once per USE_EVERY), so it stays in the hot set longer.
  noteUse(id, used) { const now = Date.now(); if (used < now - USE_EVERY) this.q("UPDATE files SET used=? WHERE id=?", now, id); }
  // Puts the bytes of packed files that were just read back into SQLite, while the hot set has room.
  // The pack reference stays, so the file leaves the hot set again without another R2 write.
  promote(items) {
    let room = this.hotMax - this.hot;
    const now = Date.now();
    this.ctx.storage.transactionSync(() => {
      for (const { id, version, data } of items) {
        if (data.length > room) continue;
        if (this.q("UPDATE files SET data=?,used=? WHERE id=? AND version=? AND data IS NULL RETURNING id", data, now, id, version).length) { room -= data.length; this.hotAdd(data.length); this.st.promoted++; }
      }
    });
  }
  // Reads ranges of packs ([{ key, n, at }]), returning their bytes in order (null where missing). Ranges
  // of one pack less than PACK_GAP apart are read with one R2 range request, 6 requests at a time.
  async readPacked(list) {
    const byKey = new Map(), runs = [], out = new Array(list.length).fill(null);
    list.forEach((x, i) => { if (!byKey.has(x.key)) byKey.set(x.key, []); byKey.get(x.key).push({ ...x, i }); });
    for (const [key, xs] of byKey) {
      xs.sort((a, b) => a.at - b.at);
      let run = null;
      for (const x of xs) {
        if (run && x.at <= run.end + PACK_GAP) { run.end = Math.max(run.end, x.at + x.n); run.xs.push(x); }
        else runs.push(run = { key, start: x.at, end: x.at + x.n, xs: [x] });
      }
    }
    let next = 0;
    const worker = async () => {
      while (next < runs.length) {
        const r = runs[next++];
        const o = await this.env.CHUNKS.get(r.key, { range: { offset: r.start, length: r.end - r.start } });
        this.st.r2Gets++;
        if (!o) continue;
        const b = new Uint8Array(await o.arrayBuffer());
        this.st.r2GetBytes += b.length;
        for (const x of r.xs) { const s = b.slice(x.at - r.start, x.at - r.start + x.n); if (s.length === x.n) out[x.i] = s; }
      }
    };
    await Promise.all(Array.from({ length: Math.min(6, runs.length) }, worker));
    return out;
  }
  // Bytes of many small files in one request (a client reading a folder fetches the rest of it at
  // once). Stops at READMANY_BYTES; the client asks again for what was left out. Packed files are read
  // with one R2 request per pack (or per run of nearby files in it).
  async readMany(paths) {
    const files = [], want = [];
    let budget = READMANY_BYTES;
    for (const p of (paths || []).slice(0, 2000)) {
      const r = this.q("SELECT id,path,hash,size,version,data,chunks,used FROM files WHERE path=? AND inline=1 AND kind='f'", norm(p))[0];
      if (!r) continue;
      if (r.size > budget && files.length) break;
      budget -= r.size;
      const f = { path: r.path, hash: r.hash, data: null };
      files.push(f);
      const ref = r.data ? null : JSON.parse(r.chunks)[0];
      if (ref) want.push({ f, id: r.id, version: r.version, key: ref[0], n: ref[1], at: ref[2] });
      else { f.data = b64(r.data || new ArrayBuffer(0)); if (r.data) this.noteUse(r.id, r.used); }
    }
    if (want.length) {
      const got = await this.readPacked(want), up = [];
      want.forEach((w, i) => { if (got[i]) { w.f.data = b64(got[i]); up.push({ id: w.id, version: w.version, data: got[i] }); } });
      this.promote(up);
    }
    return { status: 200, files: files.filter((f) => f.data != null) };
  }
  // Every entry under dir (not dir itself), grouped by folder: ordered by (parent, path) so a client
  // knows a folder's listing is complete once a later parent appears. Paginated by a (parent, path)
  // cursor. One request replaces one list request per folder for a recursive walk. With data, files of
  // LIST_FILE_MAX or less carry their bytes (up to READMANY_BYTES in all), packed ones read per pack.
  async tree(dir, after, limit, withData) {
    const d = this.row(dir);
    if (!d) return err(404, "ENOENT");
    if (d.kind !== "d") return err(400, "ENOTDIR");
    const n = Math.min(Math.max(Number(limit) || TREE_PAGE, 1), TREE_PAGE);
    const lo = dir === "/" ? "/" : dir, hi = dir === "/" ? "0" : dir + "0", sub = dir === "/" ? "/" : dir + "/";
    const [ap, an] = Array.isArray(after) ? after : [null, null];
    const cols = `${META},parent${withData ? ",data" : ""}`;
    const rows = ap == null
      ? this.q(`SELECT ${cols} FROM files WHERE (parent=? OR (parent>? AND parent<?)) AND path!='/' ORDER BY parent,path LIMIT ?`, lo, sub, hi, n)
      : this.q(`SELECT ${cols} FROM files WHERE (parent=? OR (parent>? AND parent<?)) AND path!='/' AND (parent>? OR (parent=? AND path>?)) ORDER BY parent,path LIMIT ?`, lo, sub, hi, ap, ap, an, n);
    const last = rows[rows.length - 1];
    const want = [];
    let budget = READMANY_BYTES;
    const entries = rows.map(({ data, ...r }) => {
      const e = meta(r);
      if (withData && r.inline && (r.kind === "l" || (r.kind === "f" && r.size <= LIST_FILE_MAX && r.size <= budget))) {
        if (r.kind === "f") budget -= r.size;
        const ref = data ? null : JSON.parse(r.chunks)[0];
        if (ref) want.push({ e, key: ref[0], n: ref[1], at: ref[2] });
        else e.data = b64(data || new ArrayBuffer(0));
      }
      return e;
    });
    if (want.length) { const got = await this.readPacked(want); want.forEach((w, i) => { if (got[i]) w.e.data = b64(got[i]); }); }
    return { status: 200, dir: d, entries, next: rows.length === n ? [last.parent, last.path] : null };
  }
  // Several changes in one request, applied in order. Each item gets its own result (one failing
  // item does not undo the others). Items run in slices (see batchItems); the response leaves only
  // after every item's writes are durable.
  // Items: { op: "commit", path, ifVersion, mode, mtime, ctime, ino, f: { size, data, hash } | { size, chunks } }
  //        { op: "mkdir", path, mode, ino } (succeeds if the folder already exists, like mkdir -p)
  // A commit item with `merge` whose base is out of date waits for its merge (which may read R2), so
  // other requests can run between such items.
  async batch(items, by) {
    const results = [];
    // The items share one time, so a folder that gets many new entries has its mtime written once (per slice).
    const at = Date.now(), touched = new Set();
    const enter = () => { this.batchAt = at; this.touched = touched; }, leave = () => { this.batchAt = null; this.touched = null; };
    try { await this.batchItems(items, by, results, enter, leave); } finally { leave(); }
    this.st.batchItems += results.length;
    return { status: 200, results };
  }
  // Items run BATCH_SLICE at a time, and requests waiting for the object run in between: a batch of 1,000
  // new files would otherwise hold it for about a second, and a few of them in a row for many seconds.
  async batchItems(items, by, results, enter, leave) {
    const list = (items || []).slice(0, BATCH_MAX);
    for (let i = 0; i < list.length; i++) {
      if (i && i % BATCH_SLICE === 0) { leave(); await breather(); }
      enter();
      const it = list[i];
      const path = norm(it && it.path);
      let r;
      try {
        if (badPath(path)) r = err(400, "EINVAL", { error: "a path may not contain . or .. as a name, or a NUL" });
        else if (it.op === "commit") {
          const o = { ifVersion: it.ifVersion, mode: it.mode, mtime: it.mtime, atime: it.atime, ctime: it.ctime, ino: it.ino, cid: it.cid, replace: it.replace, merge: it.merge, by };
          if (this.needsMerge(path, o)) { leave(); r = await this.save(path, it.f, o); }
          else r = this.ctx.storage.transactionSync(() => this.commit(path, it.f, o));
        }
        else if (it.op === "mkdir") {
          const cur = this.q("SELECT kind FROM files WHERE path=?", path)[0];
          if (cur && cur.kind === "d") { if (it.mode != null) this.q("UPDATE files SET mode=? WHERE path=?", it.mode, path); r = { status: 200, ...this.row(path) }; }
          else r = this.ctx.storage.transactionSync(() => this.mkdir(path, it.mode, it.cid, true, it.ino));
        } else r = err(400, "EINVAL");
      } catch (e) { r = err(500, "EIO", { error: String(e).slice(0, 200) }); }
      results.push(r);
    }
  }
  // With data (the mount asks for it, to fill its cache for the folder in one request), small files carry
  // their bytes; without it only symlinks carry theirs (the target), which keeps listings small for clients
  // that only show names.
  // limit and cursor page a long folder (by path, TREE_PAGE entries at most per page; `next` is the cursor of
  // the following page, null at the end). Without limit the whole folder comes back, as older clients expect.
  list(dir, withData, limit, cursor) {
    const d = this.row(dir);
    if (!d) return err(404, "ENOENT");
    if (d.kind !== "d") return err(400, "ENOTDIR");
    const n = Number(limit) > 0 ? Math.min(Math.floor(Number(limit)), TREE_PAGE) : 0;
    const rows = this.q(`SELECT ${META},${withData ? "data" : "CASE WHEN kind='l' THEN data END AS data"} FROM files WHERE parent=? AND path!='/'${cursor ? " AND path>?" : ""} ORDER BY path${n ? " LIMIT ?" : ""}`,
      ...[dir, ...(cursor ? [String(cursor)] : []), ...(n ? [n + 1] : [])]);
    const next = n && rows.length > n ? rows[n - 1].path : null;
    if (next) rows.length = n;
    let budget = LIST_BYTES_MAX;
    const entries = rows.map((r) => {
      const { data, ...rest } = r;
      const e = meta(rest);
      if (data && (r.kind === "l" || (r.size <= LIST_FILE_MAX && r.size <= budget))) {
        e.data = Buffer.from(data).toString("base64");
        if (r.kind !== "l") budget -= r.size;
      }
      return e;
    });
    return { status: 200, dir: d, entries, ...(n ? { next } : {}) };
  }
  // A folder's mtime and ctime change when an entry is added to it or removed from it, as on a local
  // disk (git's untracked cache and file watchers rely on this).
  touch(dir, now) {
    if (dir === "/" || (this.touched && this.touched.has(dir))) return;
    if (this.touched) this.touched.add(dir);
    this.q("UPDATE files SET mtime=?,ctime=? WHERE path=? AND kind='d'", now, now, dir);
  }
  now() { return this.batchAt || Date.now(); }
  // Creates missing parent directories (like mkdir -p) so API clients can write a deep path in one go.
  ensureParents(path) {
    const missing = [];
    for (let p = parentOf(path); p !== "/"; p = parentOf(p)) {
      const r = this.q("SELECT kind FROM files WHERE path=?", p)[0];
      if (r) { if (r.kind !== "d") return "ENOTDIR"; break; }
      missing.push(p);
    }
    const now = this.now();
    for (const p of missing.reverse()) {
      this.q("INSERT INTO files(id,path,parent,kind,mode,size,version,chunks,mtime,ctime) VALUES(?,?,?,'d',493,0,1,'[]',?,?)", this.newId("idnext"), p, parentOf(p), now, now);
      if (this.touched) this.touched.add(p); // just created with this time
    }
    return null;
  }
  // Whole-file commit. ifVersion: undefined = last writer wins; a number = compare-and-swap (0 = must not exist).
  // f = { size, chunks: [[key, size], ...] } for a chunked file, or { size, data, hash } for an inline file.
  // A chunked commit is refused with EMISSING (and the missing keys) unless the drive has stored
  // every chunk it lists; clients use this to find which chunks they still have to upload.
  // replace: the content is a new file renamed over this path (an editor's atomic save), so it gets a
  // new id, as rename(2) gives it a new inode. Other clients then see a new file instead of the old
  // one changing under readers that have it open.
  // by: key id of the saver; how: 'merge' or 'restore' for a version the drive made.
  // ctime, ino: what the saving client showed for this file (see okIno); ctime is ignored for a merge,
  // which makes content nobody saved.
  commit(path, f, { ifVersion, mode, mtime, atime, ctime, ino, cid, replace, by, how } = {}) {
    if (path === "/") return err(400, "EISDIR");
    const cur = this.q("SELECT version,kind,mode,size,length(data) AS dl FROM files WHERE path=?", path)[0];
    if (cur && cur.kind === "d") return err(400, "EISDIR");
    const have = cur ? cur.version : 0;
    if (ifVersion != null && ifVersion !== have) return err(409, ifVersion === 0 ? "EEXIST" : "ECONFLICT", { conflict: true, version: have });
    const full = this.full(); if (full) return full;
    if (!f.data) {
      const list = Array.isArray(f.chunks) ? f.chunks : null;
      const missing = list && this.missingChunks(list);
      if (!missing || list.reduce((t, c) => t + c[1], 0) !== f.size || (f.size > 0 && !list.length)) return err(400, "EINVAL");
      if (missing.length) return err(409, "EMISSING", { missing: [...new Set(missing)] });
      this.gcRef(list.map((c) => c[0]));
    }
    const now = this.now();
    if (!cur) { const e = this.ensureParents(path); if (e) return err(400, e); }
    else {
      if (cur.kind === "f") this.archive(path, now, f.chunks || []);
      if (replace) this.q("DELETE FROM files WHERE path=?", path);
    }
    this.hotAdd((f.data ? f.data.length : 0) - (cur && cur.kind === "f" ? cur.dl || 0 : 0));
    // A file brought back or created again at a path with history continues its version numbers, so a
    // version number never means two different contents of one path.
    const version = (cur ? have : Math.max(0, this.q("SELECT MAX(version) AS v FROM versions WHERE path=?", path)[0].v || 0)) + 1;
    const inline = f.data ? 1 : 0;
    const m = mode != null ? mode : cur ? cur.mode : 0o644;
    const vals = [m, f.size, version, JSON.stringify(f.chunks || []), f.hash || null, inline, f.data || null, mtime || now,
      (how !== "merge" && okTime(ctime)) || now, Number(atime) || 0, now, by || null, cid || null, how || null, now];
    // An existing entry is updated in place (no index changes); a new one gets the client's inode number or the next id.
    if (cur && !replace) this.q("UPDATE files SET search_bits=NULL,kind='f',mode=?,size=?,version=?,chunks=?,hash=?,inline=?,data=?,mtime=?,ctime=?,atime=?,saved=?,by=?,cid=?,how=?,used=? WHERE path=?", ...vals, path);
    else this.q("INSERT INTO files(id,path,parent,kind,mode,size,version,chunks,hash,inline,data,mtime,ctime,atime,saved,by,cid,how,used) VALUES(?,?,?,'f',?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)", this.entryId(ino), path, parentOf(path), ...vals);
    this.armIndex();
    if (inline) this.armOffload();
    this.billed(f.size - (cur && cur.kind === "f" ? cur.size : 0));
    if (!cur) this.touch(parentOf(path), now);
    this.emit({ type: "commit", path, version, c: how === "merge" ? undefined : cid, ...(how ? { how } : {}) });
    return { status: 200, ...this.row(path) };
  }

  // ---------- history ----------

  // Storage accounting hook: d bytes of file data (current files plus kept history) were added or freed.
  billed(d) {}
  setMeter(k, v) { this.q("INSERT INTO meter(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v", k, v); }
  // What keeping the current content of path in history adds to storage once `next` (a chunk list)
  // replaces it: an inline file costs its size, a chunked one the chunks the next version doesn't share.
  archiveCost(path, next = []) {
    const r = this.q("SELECT kind,size,inline,chunks FROM files WHERE path=?", path)[0];
    if (!r || r.kind !== "f") return 0;
    if (r.inline || r.size === 0) return r.size;
    const keep = new Set(next.map((c) => c[0])), seen = new Set();
    let n = 0;
    for (const [k, sz] of JSON.parse(r.chunks)) if (!keep.has(k) && !seen.has(k)) { seen.add(k); n += sz; }
    return n;
  }
  // Copies the current row of path into history (it stops being current now). Content that is already in
  // a pack (a small file packed earlier and read back into the hot set keeps its pack reference) goes into
  // history in its packed form, so it is never rewritten to move it to R2 later.
  // Inline bytes not packed yet go to vdata (one row, no index) until offload() packs them; the version row
  // itself is written once and never rewritten. Up to INPLACE_MAX bytes stay in the version row until it
  // expires: keeping them in SQLite for the retention window costs less than the row written to move them.
  archive(path, now, next) {
    const bytes = this.archiveCost(path, next), vid = this.newId("vidnext");
    this.q(`INSERT INTO versions(vid,${VCOLS}) SELECT ?,path,id,version,kind,mode,size,chunks,hash,inline,CASE WHEN inline=1 AND chunks='[]' AND length(data)<=${INPLACE_MAX} THEN data END,mtime,
      CASE WHEN saved>0 THEN saved ELSE mtime END,?,by,cid,how,? FROM files WHERE path=? AND kind='f'`, vid, now, bytes, path);
    const d = this.q(`INSERT INTO vdata(vid,data) SELECT ?,data FROM files WHERE path=? AND kind='f' AND inline=1 AND chunks='[]' AND length(data)>${INPLACE_MAX} RETURNING length(data) AS n`, vid, path)[0];
    if (d) { if (this.vold == null) this.vold = now; this.vpend += d.n; }
    this.billed(bytes);
    this.armCleanup();
    this.armOffload();
  }
  // A version row with its bytes resolved: inline bytes still waiting in vdata, or the pack range that
  // holds them (from the row itself, or from its pack's vrefs row).
  verRow(path, vid, version) {
    const r = vid != null
      ? this.q(`SELECT vid,${VCOLS} FROM versions WHERE vid=? AND path=? AND kind='f'`, Number(vid), path)[0]
      // A rename over a file (or onto a path with a deleted file's history) brings two version chains to one
      // path, so a number can appear twice: the chain of the file now at the path wins.
      : this.q(`SELECT vid,${VCOLS} FROM versions WHERE path=? AND version=? AND kind='f' ORDER BY fid IS (SELECT id FROM files WHERE path=?) DESC, vid DESC LIMIT 1`, path, Number(version), path)[0];
    if (!r) return r;
    const v = { ...r, chunks: JSON.parse(r.chunks), inline: !!r.inline };
    if (v.inline && v.data == null && !v.chunks.length && v.size > 0) {
      const d = this.q("SELECT data FROM vdata WHERE vid=?", v.vid)[0];
      if (d) v.data = d.data;
      else { const ref = this.vref(v.vid); if (ref) v.chunks = [ref]; }
    }
    return v;
  }
  // [packKey, size, offset] of a packed version, from the vrefs row of its pack: the first row whose highest
  // vid is at or above it (packs take pending versions in vid order, so their vid ranges don't overlap).
  vref(vid) {
    const r = this.q("SELECT refs FROM vrefs WHERE hi>=? ORDER BY hi LIMIT 1", vid)[0];
    if (!r) return null;
    const { k, v } = JSON.parse(r.refs);
    const e = v.find((x) => x[0] === vid);
    return e ? [k[e[1]], e[2], e[3]] : null;
  }
  // An old inline version reads the same whether its bytes are still in SQLite or already packed in R2.
  async readVersion(path, vid, version) {
    const r = this.verRow(path, vid, version);
    if (!r) return err(404, "ENOENT");
    const { data, fid, bytes, ...rest } = r;
    if (!r.inline) return { status: 200, ...rest, id: fid, data: null };
    const b = await this.bytesOf(r);
    if (!b) return err(500, "EIO", { error: "version data missing" });
    return { status: 200, ...rest, chunks: [], id: fid, data: b, ...(r.chunks.length ? { pack: r.chunks[0][0] } : {}) };
  }
  versions(path, limit, before) {
    const n = Math.min(Math.max(Number(limit) || 100, 1), 1000);
    const cur = this.q("SELECT version,size,hash,mtime,saved,by,how,kind FROM files WHERE path=?", path)[0];
    if (cur && cur.kind !== "f") return err(400, "EISDIR");
    const rows = this.q(`SELECT vid,version,kind,size,hash,inline,mtime,saved,ended,by,how FROM versions WHERE path=? AND vid<? ORDER BY vid DESC LIMIT ?`,
      path, Number(before) || Number.MAX_SAFE_INTEGER, n);
    const versions = rows.map(({ kind, inline, ...r }) => ({ ...r, inline: !!inline, deleted: kind === "x" }));
    const current = cur ? { version: cur.version, size: cur.size, hash: cur.hash, mtime: cur.mtime, saved: cur.saved || cur.mtime, by: cur.by, how: cur.how } : null;
    // An end-to-end encrypted drive's clients open an old version chunk by chunk themselves, so they get its chunk list.
    if (this.isE2EE()) {
      const ch = new Map(this.q(`SELECT vid,chunks FROM versions WHERE path=? AND vid<? ORDER BY vid DESC LIMIT ?`, path, Number(before) || Number.MAX_SAFE_INTEGER, n).map((r) => [r.vid, r.chunks]));
      for (const v of versions) v.chunks = JSON.parse(ch.get(v.vid) || "[]");
      if (current) current.chunks = JSON.parse(this.q("SELECT chunks FROM files WHERE path=?", path)[0].chunks || "[]");
    }
    if (!current && !versions.length) return err(404, "ENOENT");
    return { status: 200, path, current, versions, next: rows.length === n ? rows[rows.length - 1].vid : null };
  }
  // Files under dir deleted within the retention window that don't exist now, latest delete first.
  deleted(dir, limit) {
    const n = Math.min(Math.max(Number(limit) || 200, 1), 1000);
    const [lo, hi] = dir === "/" ? ["/", "0"] : [dir + "/", dir + "0"];
    const rows = this.q(`SELECT v.path,v.vid,v.saved,v.by FROM versions v WHERE v.kind='x' AND v.path>? AND v.path<?
      AND v.vid=(SELECT MAX(vid) FROM versions w WHERE w.path=v.path) AND NOT EXISTS(SELECT 1 FROM files f WHERE f.path=v.path)
      ORDER BY v.vid DESC LIMIT ?`, lo, hi, n);
    const files = [];
    for (const t of rows) {
      const c = this.q("SELECT vid,version,size FROM versions WHERE path=? AND kind='f' AND vid<? ORDER BY vid DESC LIMIT 1", t.path, t.vid)[0];
      if (c) files.push({ path: t.path, deletedAt: t.saved, by: t.by, size: c.size, vid: c.vid, version: c.version });
    }
    return { status: 200, path: dir, files };
  }
  // Deletes one history row, with its bytes still waiting in vdata. Returns true when it held file content.
  dropVersion(r) {
    this.q("DELETE FROM versions WHERE vid=?", r.vid);
    if (this.vpend > 0) { const d = this.q("DELETE FROM vdata WHERE vid=? RETURNING length(data) AS n", r.vid)[0]; if (d) this.vpend -= d.n; }
    return r.chunks !== "[]" || (r.inline && r.size > 0);
  }
  // Permanently removes the history of files that don't exist now, at path (a file, or a folder and everything
  // in it; "/" is the whole drive), so their bytes stop counting toward storage now instead of after the
  // retention. The chunks nothing lists any more are deleted by the next cleanup. Not undoable.
  async emptyDeleted(path) {
    const dir = path === "/" ? "" : path;
    let removed = 0, freed = 0, chunked = false, rows = [];
    for (let i = 0; i < 40; i++) {
      if (i) await breather();
      rows = this.q(`SELECT v.vid,v.bytes,v.chunks,v.inline,v.size FROM versions v WHERE (v.path=? OR (v.path>? AND v.path<?))
        AND NOT EXISTS(SELECT 1 FROM files f WHERE f.path=v.path) LIMIT ?`, path, dir + "/", dir + "0", EXPIRE_SLICE);
      for (const r of rows) { if (this.dropVersion(r)) chunked = true; freed += r.bytes; }
      removed += rows.length;
      if (rows.length < EXPIRE_SLICE) break;
    }
    this.billed(-freed);
    if (removed) { this.pendingOldest(); if (chunked) this.setMeter("gc", 1); this.armCleanup(); }
    return { status: 200, removed, freed, more: rows.length === EXPIRE_SLICE }; // more: call again for the rest
  }
  // Makes an old version current again, as a new version. Works on a deleted file too.
  async revert(path, vid, { ifVersion, cid, by } = {}) {
    const r = this.verRow(path, vid, null);
    if (!r) return err(404, "ENOENT", { error: "no such version" });
    let f = { size: r.size, chunks: r.chunks };
    if (r.inline) {
      const data = await this.bytesOf(r);
      if (!data) return err(500, "EIO", { error: "version data missing" });
      f = { size: r.size, data, hash: r.hash };
    }
    return this.ctx.storage.transactionSync(() => this.commit(path, f, { ifVersion, mode: r.mode, cid, by, how: "restore" }));
  }
  undelete(path, a = {}) {
    if (this.q("SELECT 1 FROM files WHERE path=?", path).length) return err(409, "EEXIST");
    const r = this.q("SELECT vid FROM versions WHERE path=? AND kind='f' ORDER BY vid DESC LIMIT 1", path)[0];
    if (!r) return err(404, "ENOENT", { error: "nothing to bring back" });
    return this.revert(path, r.vid, { cid: a.cid, by: a.by, ifVersion: 0 });
  }

  // ---------- merging concurrent saves ----------

  // A save from the mount carries the version it started from (ifVersion) and `merge`. When the drive
  // has moved on, the save is not refused: it is merged, or else it replaces the file (last save wins).
  needsMerge(path, o) {
    if (!o.merge || !(o.ifVersion > 0)) return false;
    const cur = this.q("SELECT version,kind FROM files WHERE path=?", path)[0];
    return !!cur && cur.kind === "f" && cur.version !== o.ifVersion;
  }
  // The bytes of a file row: inline, packed (chunk entries [key, size, offset] are ranges of an R2 object),
  // or chunked.
  async bytesOf(r) {
    if (r.inline && (r.data || !r.chunks.length)) return r.data ? new Uint8Array(r.data) : r.size ? null : new Uint8Array(0);
    const out = new Uint8Array(r.size);
    let off = 0;
    for (const [k, n, at] of r.chunks) {
      const o = await this.env.CHUNKS.get(k, at != null ? { range: { offset: at, length: n } } : undefined);
      if (!o) return null;
      const b = new Uint8Array(await o.arrayBuffer());
      out.set(b, off); off += b.length;
    }
    return off === r.size ? out : null;
  }
  async storeBytes(bytes) {
    if (bytes.length <= INLINE) return { size: bytes.length, data: bytes, hash: hex(await crypto.subtle.digest("SHA-256", bytes)) };
    const list = [];
    for (const [off, n] of cdcChunks(bytes)) {
      const part = bytes.subarray(off, off + n);
      const key = `${this.chunkPrefix()}/c/` + hex(await crypto.subtle.digest("SHA-256", part));
      if (this.sweeping && this.sweeping.keys.has(key)) await this.sweeping.done;
      const have = this.q("SELECT size,dead FROM chunks WHERE key=?", key)[0];
      if (!have || have.dead || have.size !== n) { await this.env.CHUNKS.put(key, part); this.chunkStored(key, n, true); }
      list.push([key, n]);
    }
    return { size: bytes.length, chunks: list };
  }
  // The R2 key prefix of this drive's chunks (<drive>/c/<sha256>); the Worker passes the drive's name.
  chunkPrefix() { return this.name; }
  async save(path, f, o) {
    if (!this.needsMerge(path, o)) return this.ctx.storage.transactionSync(() => this.commit(path, f, o));
    if (!f.data) { // the chunks of this save must be on the drive first, as for any commit
      const list = Array.isArray(f.chunks) ? f.chunks : null;
      const missing = list && this.missingChunks(list);
      if (!missing || list.reduce((t, c) => t + c[1], 0) !== f.size) return err(400, "EINVAL");
      if (missing.length) return err(409, "EMISSING", { missing: [...new Set(missing)] });
    }
    for (let attempt = 0; attempt < 3; attempt++) {
      const cur = this.row(path);
      if (!cur || cur.kind !== "f") break;
      // The drive already has exactly this content (a save resent after a lost answer): nothing to do.
      if (f.data ? cur.inline && cur.hash === f.hash : !cur.inline && JSON.stringify(cur.chunks) === JSON.stringify(f.chunks)) return { status: 200, ...cur };
      const base = this.verRow(path, null, o.ifVersion);
      let merged = null;
      // An encrypted drive holds ciphertext, which can't be merged: its saves go straight to last save wins.
      if (!this.isE2EE() && base && base.size <= MERGE_MAX && cur.size <= MERGE_MAX && f.size <= MERGE_MAX) {
        const raw = this.q("SELECT data,chunks FROM files WHERE path=?", path)[0];
        const curFull = cur.inline ? { ...cur, data: raw.data, chunks: JSON.parse(raw.chunks) } : cur;
        const [b, t] = [await this.bytesOf(base), await this.bytesOf(curFull)];
        const mine = f.data ? f.data : await this.bytesOf({ inline: false, size: f.size, chunks: f.chunks });
        const m = b && t && mine && merge3(b, mine, t);
        if (m) merged = await this.storeBytes(m);
      }
      // R2 reads and writes let other requests in: start over if the file changed meanwhile.
      const now = this.q("SELECT version FROM files WHERE path=?", path)[0];
      if (!now || now.version !== cur.version) continue;
      return this.ctx.storage.transactionSync(() => {
        // This save becomes a version of its own (kept in history), then the merged result follows it,
        // so a later save from the same client that started from this one merges against it.
        const mine = this.commit(path, f, { ...o, ifVersion: cur.version });
        if (mine.status !== 200) return mine;
        if (!merged) return { ...mine, overwrote: cur.version };
        const r = this.commit(path, merged, { ...o, ifVersion: mine.version, replace: false, how: "merge" });
        // This save is already applied: when the merged version can't follow it (e.g. the storage limit),
        // the answer is the last-save-wins result, not an error for a save that took effect.
        return r.status === 200 ? { ...r, merged: true, saved: mine.version, base: o.ifVersion } : { ...mine, overwrote: cur.version, mergeRefused: r.errno || r.status };
      });
    }
    return this.ctx.storage.transactionSync(() => this.commit(path, f, { ...o, ifVersion: undefined }));
  }

  // ---------- cleanup ----------

  armIndex() {
    const at = Date.now() + 1000;
    if (!this.alarmAt || this.alarmAt > at) this.arm(at);
  }
  armCleanup() {
    if (this.armed) return;
    this.armed = true;
    this.arm(null);
  }
  // Moving old inline versions to R2 is due OFFLOAD_DELAY after a save once PACK_MIN bytes are waiting, or
  // PACK_WAIT after the oldest one stopped being current; packing a hot set over its budget is due
  // OFFLOAD_DELAY after a save; the rest of cleanup every CLEANUP_EVERY. One alarm serves all (the earliest
  // time wins). Checked in memory, so a save that finds the alarm already early enough costs nothing.
  armOffload() {
    const at = this.offloadAt();
    if (at == null || (this.alarmAt != null && this.alarmAt > Date.now() - 60_000 && this.alarmAt <= at)) return;
    this.arm(at);
  }
  // When offload() has work: old versions waiting long enough or in bulk, or a hot set over its budget.
  offloadAt() {
    const now = Date.now();
    let at = this.hot > this.hotMax ? now + this.offloadDelay : Infinity;
    if (this.vpend > 0) at = Math.min(at, this.vpend >= this.packMin ? now + this.offloadDelay : Math.max(this.vold + this.packWait, now + this.offloadDelay));
    return at === Infinity ? null : at;
  }
  offloadPending() { return this.offloadAt() != null; }
  versionsDue(force) { return this.vpend > 0 && (force || this.vpend >= this.packMin || this.vold + this.packWait <= Date.now()); }
  // Sets the alarm for the next cleanup (meter cleanupAt) or, sooner, for offload() (at).
  // this.alarmAt remembers the alarm this instance set, so a later time never replaces an earlier one.
  arm(at) {
    const now = Date.now();
    if (this.meterOf("cleanupAt") < now) this.setMeter("cleanupAt", now + this.cleanupEvery);
    const t = Math.min(at || Infinity, this.offloadAt() || Infinity, this.meterOf("cleanupAt"));
    if (this.alarmAt != null && this.alarmAt > now - 60_000 && this.alarmAt <= t) return;
    this.alarmAt = t;
    this.ctx.storage.setAlarm(t).catch(() => { this.alarmAt = null; this.armed = false; });
  }
  setAlarmAt(at) { this.alarmAt = at; return this.ctx.storage.setAlarm(at); }
  async alarm() {
    this.alarmAt = null;
    const now = Date.now();
    let o = { more: false };
    try { o = await this.offload(); } catch (e) { console.log(JSON.stringify({ offloadError: String(e && e.stack || e).slice(0, 500) })); }
    let r = { more: false };
    const due = this.meterOf("cleanupAt");
    if (now >= due) { r = await this.cleanup(); this.setMeter("cleanupAt", now + this.cleanupEvery); }
    this.flushCounts();
    const moreSearch = await indexBatch(this);
    const next = this.offloadAt();
    if (o.more || r.more || moreSearch) await this.setAlarmAt(Date.now() + 1000);
    else if (next != null) { await this.setAlarmAt(Math.max(Math.min(next, this.meterOf("cleanupAt")), Date.now() + 1000)); this.armed = true; }
    else if (this.q("SELECT 1 FROM versions LIMIT 1").length || this.q("SELECT 1 FROM chunks WHERE dead=1 LIMIT 1").length || this.meterOf("gc")) {
      await this.setAlarmAt(Math.max(this.meterOf("cleanupAt"), Date.now() + 1000));
      this.armed = true;
    } else this.armed = false;
  }
  // Moves the bytes of old inline versions, and of cold current small files, from SQLite to R2.
  offload(force) {
    // One at a time: an alarm and a cleanup request may both ask.
    if (!this.offloading) this.offloading = this.offloadNow(force).finally(() => { this.offloading = null; });
    return this.offloading;
  }
  // Packs of R2 that cleanup may have marked dead while a pack was being written: rows that would point
  // into one of them stay as they are.
  packsLive(keys) {
    for (const k of keys) if (!this.q("SELECT 1 FROM chunks WHERE key=? AND dead=0", k).length) return false;
    return true;
  }
  async offloadNow(force) {
    let moved = 0, packs = 0, files = 0;
    const deadline = Date.now() + ALARM_BUDGET;
    const prefix = this.chunkPrefix();
    if (!prefix || !this.env.CHUNKS) return { moved, packs, files, more: false };
    // Old versions waiting in vdata, in vid order, a pack at a time (up to PACK_ROWS versions or PACK_BYTES).
    for (let round = 0; round < PACK_ROUNDS && this.versionsDue(force); round++) {
      const rows = this.q("SELECT vid,data FROM vdata ORDER BY vid LIMIT ?", PACK_ROWS);
      if (!rows.length) { this.pendingLoad(); break; }
      const { refs, wrote } = await this.writePack(rows, prefix);
      this.mark("offload-apply");
      packs += wrote;
      // Only the rows before the first one left for the next pack: a vrefs row covers the vids up to its own.
      let n = refs.findIndex((x) => !x);
      if (n < 0) n = rows.length;
      const ks = [], kix = new Map(), v = [];
      for (let i = 0; i < n; i++) {
        const [[k, sz, at]] = JSON.parse(refs[i].chunks);
        if (!kix.has(k)) { kix.set(k, ks.length); ks.push(k); }
        v.push([rows[i].vid, kix.get(k), sz, at]);
      }
      const hi = n && rows[n - 1].vid;
      const ok = n > 0 && this.ctx.storage.transactionSync(() => {
        if (!this.packsLive(ks)) return false;
        this.gcRef(ks);
        // A row with this hi is left by an earlier apply that stopped half way: its references stay valid.
        const old = this.q("SELECT refs FROM vrefs WHERE hi=?", hi)[0];
        if (old) {
          const o = JSON.parse(old.refs), mine = new Set(v.map((x) => x[0]));
          for (const [vid, ki, sz, at] of o.v) if (!mine.has(vid)) { const k = o.k[ki]; if (!kix.has(k)) { kix.set(k, ks.length); ks.push(k); } v.push([vid, kix.get(k), sz, at]); }
          v.sort((x, y) => x[0] - y[0]);
        }
        this.q("INSERT OR REPLACE INTO vrefs(hi,refs) VALUES(?,?)", hi, JSON.stringify({ k: ks, v }));
        return true;
      });
      if (!ok) { if (n) this.setMeter("gc", 1); break; }
      // The bytes leave SQLite in slices with breaks between them, so requests don't wait for a whole pack.
      for (let s0 = 0; s0 < n; s0 += APPLY_SLICE) {
        if (s0) { await breather(); this.mark("offload-apply"); }
        this.ctx.storage.transactionSync(() => {
          for (const { vid } of rows.slice(s0, Math.min(s0 + APPLY_SLICE, n))) {
            const d = this.q("DELETE FROM vdata WHERE vid=? RETURNING length(data) AS n", vid)[0];
            if (d) { this.vpend -= d.n; moved++; }
          }
        });
      }
      this.pendingOldest();
      if (n === rows.length && rows.length < PACK_ROWS) break;
      if (Date.now() > deadline) return { moved, packs, files, more: true };
      await breather();
    }
    const f = await this.packFiles(prefix, deadline);
    files = f.files; packs += f.packs;
    const more = this.versionsDue(force) || f.more;
    return { moved, packs, files, more };
  }
  // Packs current small files until the hot set is down to HOT_LOW of its budget. A clock hand walks the
  // files in id order (oldest first): a file not used since the hand set out on the lap before this one is
  // packed; one used since then is passed over, so a file is packed only after a whole lap without use.
  // No index orders the files by use, because every save would rewrite its entry. A walk that finds
  // nothing to pack rests for PACK_REST, so a hot set of only recent files isn't scanned over and over. Candidates are packed in path order, so the files of one folder share
  // packs and a later read of the folder needs few R2 requests. The row keeps its id (the inode number)
  // and everything but its bytes.
  async packFiles(prefix, deadline = Infinity) {
    let files = 0, packs = 0, more = false;
    const low = this.hotMax * HOT_LOW;
    if (Date.now() < (this.packRest || 0)) return { files, packs, more };
    let steps = 0;
    for (let round = 0; round < PACK_ROUNDS && this.hot > low; round++) {
      let need = this.hot - low;
      const pick = [];
      for (let laps = 0; need > 0 && pick.length < PACK_ROWS && steps < SCAN_STEPS && laps < 2; steps++) {
        if (steps && steps % SCAN_SLICE === 0) { await breather(); this.mark("packfiles-scan"); }
        if (!this.hand) this.hand = { id: 0, since: Date.now() - this.offloadDelay, lap: Date.now() };
        const rows = this.q("SELECT id,length(data) AS n,used FROM files WHERE id>? AND data IS NOT NULL AND kind='f' ORDER BY id LIMIT ?", this.hand.id, SWEEP_ROWS);
        if (!rows.length) { this.hand = { id: 0, since: Math.min(this.hand.lap, Date.now() - this.offloadDelay), lap: Date.now() }; laps++; continue; }
        for (const r of rows) {
          this.hand.id = r.id;
          if (r.used >= this.hand.since) continue;
          pick.push(r.id); need -= r.n;
          if (need <= 0 || pick.length >= PACK_ROWS) break;
        }
      }
      if (!pick.length) { if (!files) this.packRest = Date.now() + Math.min(PACK_REST, this.offloadDelay * 10); break; }
      const got = pick.map((id) => this.q("SELECT id,path,version,chunks,data FROM files WHERE id=? AND data IS NOT NULL", id)[0]).filter(Boolean);
      got.sort((x, y) => (x.path < y.path ? -1 : x.path > y.path ? 1 : 0));
      const { refs, wrote } = await this.writePack(got, prefix);
      this.mark("packfiles-apply");
      packs += wrote;
      let lost = false;
      for (let s0 = 0; s0 < got.length; s0 += APPLY_SLICE) {
        if (s0) { await breather(); this.mark("packfiles-apply"); }
        const live = new Map();
        this.ctx.storage.transactionSync(() => got.slice(s0, s0 + APPLY_SLICE).forEach(({ id, version }, j) => {
          const i = s0 + j;
          if (!refs[i] || refs[i].chunks === "[]") return;
          const k = JSON.parse(refs[i].chunks)[0][0];
          if (!live.has(k)) live.set(k, this.packsLive([k]));
          if (!live.get(k)) { lost = true; return; }
          this.gcRef([k]);
          const row = this.q("SELECT *,length(data) AS dl FROM files WHERE id=? AND version=? AND data IS NOT NULL", id, version)[0];
          if (!row) { lost = true; return; }
          // In place when small, else deleted and inserted again with the same id, as for versions above.
          if (row.dl <= INPLACE_MAX) this.q("UPDATE files SET data=NULL,chunks=? WHERE id=?", refs[i].chunks, id);
          else {
            const cols = Object.keys(row).filter((c) => c !== "dl");
            this.q("DELETE FROM files WHERE id=?", id);
            this.q(`INSERT INTO files(${cols.join(",")}) VALUES(${cols.map(() => "?").join(",")})`, ...cols.map((c) => (c === "data" ? null : c === "chunks" ? refs[i].chunks : row[c])));
          }
          this.hotAdd(-row.dl);
          files++;
        }));
      }
      if (lost) this.setMeter("gc", 1);
      more = true;
      if (Date.now() > deadline) break;
    }
    if (more) more = this.hot > low && steps < SCAN_STEPS;
    return { files, packs, more };
  }
  // Writes one pack for rows ([{ data, chunks }]) and returns, per row, { h, chunks } (its new chunk list,
  // JSON) or null for a row left for the next pack. Not stored again: a row that already points into a pack
  // with the same size (a file that came back into the hot set), content packed recently (by either packer)
  // into a pack still younger than PACK_DEDUP_AGE (no index on content hashes: it would cost a row per save;
  // each pack writes one packs row with its hashes instead, read back after a restart) and content met
  // earlier in this pack. The pack is recorded in the chunks table before it is written
  // (live and young), so cleanup can't mark it in between; the caller switches its rows after the write.
  // A row that changed meanwhile leaves the pack unreferenced, and the next chunk cleanup removes it.
  // The hashes of the most recent packs younger than PACK_DEDUP_AGE, after a restart.
  loadPacked() {
    this.packed = new Map();
    const rows = this.q("SELECT key,hashes FROM packs WHERE at>? ORDER BY id DESC LIMIT 20", Date.now() - PACK_DEDUP_AGE).reverse();
    for (const r of rows) for (const [h, n, at] of JSON.parse(r.hashes)) { this.packed.delete(h); this.packed.set(h, JSON.stringify([[r.key, n, at]])); }
    while (this.packed.size > PACKED_MAX) this.packed.delete(this.packed.keys().next().value);
  }
  async writePack(rows, prefix) {
    const parts = [], refs = [], byHash = new Map();
    let size = 0, full = false;
    if (!this.packed) this.loadPacked();
    for (const r of rows) {
      const b = new Uint8Array(r.data);
      // Hashed synchronously: an await per row let thousands of requests in between, each a new event.
      const h = createHash("sha256").update(b).digest("hex");
      if (!b.length) { refs.push({ h, chunks: "[]" }); continue; }
      const c = r.chunks && r.chunks !== "[]" ? JSON.parse(r.chunks) : [];
      let ref = c.length === 1 && c[0].length === 3 && c[0][1] === b.length ? r.chunks : byHash.get(h) || null;
      if (!ref && this.packed && this.packed.has(h)) { // packed recently (by this instance)
        const p = this.packed.get(h), k = JSON.parse(p)[0][0];
        if (this.q("SELECT 1 FROM chunks WHERE key=? AND dead=0 AND at>?", k, Date.now() - PACK_DEDUP_AGE).length) ref = p;
      }
      if (!ref && !full) {
        if (size && size + b.length > PACK_BYTES) full = true;
        else { ref = { at: size, n: b.length }; parts.push(b); size += b.length; byHash.set(h, ref); }
      }
      refs.push(ref ? { h, ref } : null);
    }
    let key = null;
    if (parts.length) {
      const pack = new Uint8Array(size);
      for (let i = 0, o = 0; i < parts.length; o += parts[i].length, i++) pack.set(parts[i], o);
      key = `${prefix}/c/` + createHash("sha256").update(pack).digest("hex");
      if (this.sweeping && this.sweeping.keys.has(key)) await this.sweeping.done;
      this.q("INSERT INTO chunks(key,size,at,dead) VALUES(?,?,?,0) ON CONFLICT(key) DO UPDATE SET size=excluded.size,at=excluded.at,dead=0", key, size, Date.now());
      try { await this.env.CHUNKS.put(key, pack); } catch (e) { this.q("UPDATE chunks SET dead=1,at=0 WHERE key=?", key); throw e; }
      this.st.r2Puts++; this.st.r2PutBytes += size;
      // Remembered (in memory, up to PACKED_MAX, and in packs) so the same bytes packed again soon point into this pack.
      const now = Date.now(), hs = [];
      for (const [h, x] of byHash) { this.packed.delete(h); this.packed.set(h, JSON.stringify([[key, x.n, x.at]])); hs.push([h, x.n, x.at]); }
      while (this.packed.size > PACKED_MAX) this.packed.delete(this.packed.keys().next().value);
      this.q("INSERT INTO packs(key,at,hashes) VALUES(?,?,?)", key, now, JSON.stringify(hs));
    }
    return { wrote: parts.length ? 1 : 0, refs: refs.map((x) => x && (x.chunks ? x : { h: x.h, chunks: typeof x.ref === "string" ? x.ref : JSON.stringify([[key, x.ref.n, x.ref.at]]) })) };
  }
  // SQLite bytes in use (pages minus free pages, when the runtime reports them) and the soft limit.
  sqliteUse() {
    let bytes = 0;
    try { bytes = this.sql.databaseSize; } catch {}
    try {
      const ps = this.sql.exec("PRAGMA page_size").toArray()[0], fl = this.sql.exec("PRAGMA freelist_count").toArray()[0];
      if (ps && fl) bytes -= Object.values(ps)[0] * Object.values(fl)[0];
    } catch {}
    const hot = this.hot;
    return { sqliteBytes: bytes, sqliteLimit: this.sqliteMax, sqliteTotalLimit: this.sqliteTotal, hotBytes: hot, hotLimit: this.hotMax, metadataBytes: Math.max(bytes - hot, 0) };
  }
  // The soft guard: above the limit, saves and new entries are refused (ENOSPC); reads, deletes, moves
  // and renames still work. Deleting files frees space once their history is moved to R2 or expires.
  // Only metadata counts (small files' bytes move to R2), unless the hot set is so far over its budget
  // that SQLite as a whole nears its hard limit; then saves wait for the alarm to pack it.
  full() {
    // Measured at most once a second: two PRAGMA reads on every save were a visible share of a busy drive.
    const now = Date.now();
    if (!this.useCache || now - this.useCache.at > 1000) this.useCache = { at: now, v: this.sqliteUse() };
    const { sqliteBytes, sqliteLimit, metadataBytes } = this.useCache.v;
    if (metadataBytes < sqliteLimit && sqliteBytes < this.sqliteTotal) return null;
    if (metadataBytes < sqliteLimit) {
      this.armOffload();
      return err(507, "ENOSPC", { error: "This drive is moving recently saved small files to storage. Try again in a minute.", index: true, retry: true, sqliteBytes, sqliteLimit });
    }
    return err(507, "ENOSPC", { error: `This drive's file index is full (${sqliteBytes.toLocaleString("en-US")} of ${sqliteLimit.toLocaleString("en-US")} bytes): it holds too many small files or folders. Delete files you no longer need, or pack many small files into an archive. Reading, deleting and moving files still work.`, index: true, sqliteBytes, sqliteLimit });
  }
  // Keys an operation starts using while cleanup is scanning for used chunks (see cleanup()).
  gcRef(keys) { if (this.gcScan) for (const k of keys) this.gcScan.add(k); }
  meterOf(k) { const r = this.q("SELECT v FROM meter WHERE k=?", k)[0]; return r ? r.v : 0; }
  // 1. Drop versions that stopped being current more than RETENTION ago (a file's current version is
  //    never in the versions table). 2. Mark chunks that no file or kept version lists, and that are
  //    older than CHUNK_GRACE (a younger one may belong to a commit in progress), as dead: a commit that
  //    lists a dead chunk is answered EMISSING, so the client uploads it again. 3. Delete from R2 the
  //    chunks marked dead more than SWEEP_DELAY ago and not asked for since. Step 2 yields between slices
  //    of its scan and of the marking; whatever starts using an existing chunk meanwhile reports it (gcRef()). During step 3 an upload of a chunk being deleted waits for the delete
  //    (chunkHave). Running it again does no harm.
  //    Step 1 yields to waiting requests between slices of EXPIRE_SLICE deletes: expiring thousands of
  //    versions in one go held the object and queued every request behind it. Each slice reads and
  //    deletes its rows without a break, so two runs never delete (and un-bill) the same version.
  async cleanup() {
    const now = Date.now();
    let expired = 0, freed = 0, chunked = false;
    for (let i = 0; i < 20; i++) {
      if (i) { await breather(); this.mark("cleanup"); }
      // vid order is the order versions ended in (a version gets its vid when it stops being current).
      const rows = this.q("SELECT vid,bytes,chunks,ended,inline,size FROM versions ORDER BY vid LIMIT ?", EXPIRE_SLICE);
      let n = 0;
      for (const r of rows) {
        if (r.ended >= now - this.retention) break;
        if (this.dropVersion(r)) chunked = true;
        freed += r.bytes; n++;
      }
      expired += n;
      if (n < EXPIRE_SLICE) break;
    }
    this.billed(-freed);
    if (expired) {
      // A vrefs row goes once every version it covers has expired (they expire in vid order).
      const lo = this.q("SELECT MIN(vid) AS m FROM versions")[0].m;
      this.q("DELETE FROM vrefs WHERE hi<?", lo == null ? Number.MAX_SAFE_INTEGER : lo);
      this.pendingOldest();
    }
    this.q("DELETE FROM packs WHERE at<?", now - PACK_DEDUP_AGE);
    let marked = 0, young = 0;
    if (chunked) this.setMeter("gc", 1);
    // The scan of what is used yields between slices. Anything that starts using an existing chunk or pack
    // meanwhile (a commit, a clone, packing) adds its keys to the same set (gcRef()), so a row changed
    // behind the scan can't leave a used chunk unmarked. Only one scan runs at a time.
    if (this.meterOf("gc") && !this.gcScan) {
      const used = bloom();
      this.gcScan = used;
      try {
        for (const [t, id] of [["files", "id"], ["versions", "vid"]]) {
          for (let after = -1; ;) {
            const rows = this.q(`SELECT ${id} AS i,inline,chunks FROM ${t} WHERE ${id}>? AND kind='f' AND chunks!='[]' ORDER BY ${id} LIMIT ?`, after, MARK_SLICE);
            // Packed small files and versions (inline=1 with one [pack, size, offset]) hold their pack.
            for (const r of rows) { const c = JSON.parse(r.chunks); if (r.inline) used.add(c[0][0]); else for (const x of c) used.add(x[0]); }
            if (rows.length < MARK_SLICE) break;
            after = rows[rows.length - 1].i;
            await breather(); this.mark("cleanup-mark");
          }
        }
        for (const r of this.q("SELECT refs FROM vrefs")) for (const k of JSON.parse(r.refs).k) used.add(k);
        // The chunks are checked in slices of MARK_SLICE keys; a commit that starts using one meanwhile reports it (gcRef()).
        for (let after = ""; ;) {
          const rows = this.q("SELECT key,at FROM chunks WHERE dead=0 AND key>? ORDER BY key LIMIT ?", after, MARK_SLICE);
          for (const r of rows) {
            if (used.has(r.key)) continue;
            if (r.at > now - this.grace) { young++; continue; }
            this.q("UPDATE chunks SET dead=1,at=? WHERE key=?", now, r.key); marked++;
          }
          if (rows.length < MARK_SLICE) break;
          after = rows[rows.length - 1].key;
          await breather(); this.mark("cleanup-mark");
        }
        if (!young) this.setMeter("gc", 0);
      } finally { this.gcScan = null; }
    }
    const dead = this.q("SELECT key FROM chunks WHERE dead=1 AND at<? LIMIT 1000", now - this.sweepDelay).map((r) => r.key);
    let deleted = 0;
    if (dead.length) {
      let done;
      this.sweeping = { keys: new Set(dead), done: new Promise((r) => (done = r)) };
      try {
        await this.env.CHUNKS.delete(dead);
        if (this.env.CHUNKS_COPY) await this.env.CHUNKS_COPY.delete(dead);
        for (const k of dead) deleted += this.q("DELETE FROM chunks WHERE key=? AND dead=1 RETURNING key", k).length;
      } finally { this.sweeping = null; done(); }
    }
    return { status: 200, expired, freed, marked, young, deleted, more: expired >= 20 * EXPIRE_SLICE || dead.length >= 1000 };
  }
  // The id of a new entry: from the client's inode number (see okIno) unless another entry has it, else the next id.
  entryId(ino) { const n = okIno(Number(ino)); return n && !this.q("SELECT 1 FROM files WHERE id=?", n - 1).length ? n - 1 : this.newId("idnext"); }
  mkdir(path, mode, cid, parents, ino) {
    const full = this.full(); if (full) return full;
    if (path === "/" || this.q("SELECT 1 FROM files WHERE path=?", path).length) return err(409, "EEXIST");
    const p = parentOf(path);
    if (parents) { const e = this.ensureParents(path); if (e) return err(400, e); }
    else if (p !== "/") { const r = this.q("SELECT kind FROM files WHERE path=?", p)[0]; if (!r) return err(404, "ENOENT"); if (r.kind !== "d") return err(400, "ENOTDIR"); }
    const now = this.now();
    this.q("INSERT INTO files(id,path,parent,kind,mode,size,version,chunks,mtime,ctime) VALUES(?,?,?,'d',?,0,1,'[]',?,?)", this.entryId(ino), path, p, mode ?? 0o755, now, now);
    this.touch(p, now);
    this.emit({ type: "mkdir", path, c: cid });
    return { status: 200, ...this.row(path) };
  }
  symlink(path, target, cid, { ino, mtime, ctime, by } = {}) {
    const full = this.full(); if (full) return full;
    if (this.q("SELECT 1 FROM files WHERE path=?", path).length) return err(409, "EEXIST");
    const e = this.ensureParents(path); if (e) return err(400, e);
    const data = new TextEncoder().encode(target);
    const now = Date.now();
    this.q("INSERT INTO files(id,path,parent,kind,mode,size,version,chunks,inline,data,mtime,ctime,by) VALUES(?,?,?,'l',511,?,1,'[]',1,?,?,?,?)",
      this.entryId(ino), path, parentOf(path), data.length, data, okTime(mtime) || now, okTime(ctime) || now, by ?? null);
    this.touch(parentOf(path), now);
    this.emit({ type: "symlink", path, c: cid });
    return { status: 200, ...this.row(path) };
  }
  // A fifo, socket or device node: only the entry is stored; the kernel on each computer does the rest.
  mknod(path, kind, mode, rdev, cid) {
    const full = this.full(); if (full) return full;
    if (!SPECIAL.includes(kind)) return err(400, "EINVAL");
    if (path === "/" || this.q("SELECT 1 FROM files WHERE path=?", path).length) return err(409, "EEXIST");
    const p = parentOf(path);
    if (p !== "/") { const r = this.q("SELECT kind FROM files WHERE path=?", p)[0]; if (!r) return err(404, "ENOENT"); if (r.kind !== "d") return err(400, "ENOTDIR"); }
    const now = Date.now();
    this.q("INSERT INTO files(id,path,parent,kind,mode,size,version,chunks,mtime,ctime) VALUES(?,?,?,?,?,?,1,'[]',?,?)", this.newId("idnext"), path, p, kind, mode ?? 0o644, rdev || 0, now, now);
    this.touch(p, now);
    this.emit({ type: "mknod", path, c: cid });
    return { status: 200, ...this.row(path) };
  }
  remove(path, ifVersion, cid, by) {
    const cur = this.q("SELECT id,version,kind,size,length(data) AS dl FROM files WHERE path=?", path)[0];
    if (!cur) return err(404, "ENOENT");
    if (cur.kind === "d") return err(400, "EISDIR");
    if (ifVersion != null && ifVersion !== cur.version) return err(409, "ECONFLICT", { conflict: true, version: cur.version });
    const now = Date.now();
    if (cur.kind === "f") { // the content goes to history, followed by a record of the delete
      this.archive(path, now, []);
      this.q(`INSERT INTO versions(vid,${VCOLS}) VALUES(?,?,?,?,'x',420,0,'[]',NULL,0,NULL,?,?,?,?,?,'delete',0)`, this.newId("vidnext"), path, cur.id, cur.version, now, now, now, by || null, cid || null);
      this.billed(-cur.size);
      this.hotAdd(-(cur.dl || 0));
    }
    this.q("DELETE FROM files WHERE path=?", path);
    this.touch(parentOf(path), now);
    this.emit({ type: "delete", path, c: cid });
    return { status: 200, ok: true };
  }
  rmdir(path, cid) {
    const cur = this.q("SELECT kind FROM files WHERE path=?", path)[0];
    if (!cur) return err(404, "ENOENT");
    if (cur.kind !== "d") return err(400, "ENOTDIR");
    if (this.q("SELECT 1 FROM files WHERE parent=? LIMIT 1", path).length) return err(409, "ENOTEMPTY");
    this.q("DELETE FROM files WHERE path=?", path);
    this.touch(parentOf(path), Date.now());
    this.emit({ type: "delete", path, c: cid });
    return { status: 200, ok: true };
  }
  // Deletes a folder and everything in it, deepest entries first (a child's path sorts after its folder's), up
  // to RMTREE_MAX entries per request. Files go to history like rm. Answers `more` while the folder is still there.
  async rmtree(path, cid, by) {
    if (path === "/") return err(400, "EINVAL");
    const cur = this.q("SELECT kind FROM files WHERE path=?", path)[0];
    if (!cur) return err(404, "ENOENT");
    if (cur.kind !== "d") return err(400, "ENOTDIR");
    const at = Date.now(), touched = new Set();
    let removed = 0;
    try {
      while (removed < RMTREE_MAX) {
        this.batchAt = at; this.touched = touched; // each folder's mtime is written once
        const [seen, done] = this.ctx.storage.transactionSync(() => {
          const rows = this.q("SELECT path,kind FROM files WHERE path>? AND path<? ORDER BY path DESC LIMIT ?", path + "/", path + "0", RMTREE_SLICE);
          const ok = rows.filter((r) => (r.kind === "d" ? this.rmdir(r.path, cid) : this.remove(r.path, undefined, cid, by)).status === 200);
          return [rows.length, ok.length];
        });
        removed += done;
        if (seen && !done) return err(500, "EIO", { error: "could not delete everything in the folder", removed });
        if (seen < RMTREE_SLICE) break;
        this.batchAt = this.touched = null;
        await breather();
      }
    } finally { this.batchAt = this.touched = null; }
    if (removed >= RMTREE_MAX) return { status: 200, ok: true, removed, more: true };
    const r = this.rmdir(path, cid);
    return r.status === 200 ? { status: 200, ok: true, removed: removed + 1, more: false } : r.errno === "ENOTEMPTY" ? { status: 200, ok: true, removed, more: true } : r;
  }
  // Atomic rename of a file, symlink or whole directory. Replaces an existing target the way
  // rename(2) does: a file over a file, or a directory over an empty directory.
  rename(from, to, cid, by, ctime) {
    if (from === to) return { status: 200, ok: true, moved: 0 };
    if (to.startsWith(from + "/")) return err(400, "EINVAL");
    const src = this.q("SELECT kind FROM files WHERE path=?", from)[0];
    if (!src) return err(404, "ENOENT");
    const p = parentOf(to);
    if (p !== "/") { const r = this.q("SELECT kind FROM files WHERE path=?", p)[0]; if (!r) return err(404, "ENOENT"); if (r.kind !== "d") return err(400, "ENOTDIR"); }
    const dst = this.q("SELECT kind FROM files WHERE path=?", to)[0];
    if (dst) {
      if (src.kind === "d" && dst.kind !== "d") return err(400, "ENOTDIR");
      if (src.kind !== "d" && dst.kind === "d") return err(400, "EISDIR");
      if (dst.kind === "d" && this.q("SELECT 1 FROM files WHERE parent=? LIMIT 1", to).length) return err(409, "ENOTEMPTY");
      if (dst.kind === "f") {
        this.archive(to, Date.now(), []);
        const o = this.q("SELECT size,length(data) AS dl FROM files WHERE path=?", to)[0];
        this.billed(-o.size); this.hotAdd(-(o.dl || 0));
      }
      this.q("DELETE FROM files WHERE path=?", to);
    }
    const now = Date.now();
    // A file's history moves with it.
    this.q("UPDATE versions SET path=? WHERE path=?", to, from);
    if (src.kind === "d") this.q("UPDATE versions SET path=?||substr(path,?) WHERE path>? AND path<?", to, from.length + 1, from + "/", from + "0");
    this.q("UPDATE files SET path=?,parent=?,ctime=? WHERE path=?", to, p, okTime(ctime) || now, from);
    this.touch(parentOf(from), now);
    if (p !== parentOf(from)) this.touch(p, now);
    let moved = 1;
    // Everything below a folder changes its path and its parent's path in one statement.
    if (src.kind === "d") moved += this.q("UPDATE files SET path=?||substr(path,?),parent=?||substr(parent,?) WHERE path>? AND path<? RETURNING 1", to, from.length + 1, to, from.length + 1, from + "/", from + "0").length;
    this.emit({ type: "rename", path: from, to, dir: src.kind === "d", c: cid });
    return { status: 200, ok: true, moved, ...this.row(to) };
  }
  attr(path, { mode, mtime, atime, ctime, cid }) {
    const cur = this.row(path);
    if (!cur || path === "/") return err(404, "ENOENT");
    this.q("UPDATE files SET mode=?,mtime=?,atime=?,ctime=? WHERE path=?", mode ?? cur.mode, mtime ?? cur.mtime, atime ?? cur.atime, okTime(ctime) || Date.now(), path);
    this.emit({ type: "attr", path, c: cid });
    return { status: 200, ...this.row(path) };
  }
  // Which Cloudflare location runs this drive, and how long a one-row durable write takes here.
  async where() {
    const t = await (await fetch("https://cloudflare.com/cdn-cgi/trace")).text();
    const t0 = Date.now();
    this.flushMeter();
    await this.ctx.storage.sync();
    return { status: 200, colo: (t.match(/colo=(\w+)/) || [])[1], syncMs: Date.now() - t0 };
  }
  // Restores the whole drive to time ts (unix ms), or to a bookmark (the undo of an earlier restore).
  async restore(ts, bookmark) {
    let found = { how: "bookmark", at: null, exact: true };
    if (bookmark != null) {
      if (typeof bookmark !== "string" || !/^[0-9a-z-]{8,200}$/i.test(bookmark)) return err(400, "EINVAL", { error: "bad bookmark" });
    } else {
      if (!Number.isSafeInteger(ts) || ts <= 0) return err(400, "EINVAL", { error: "give t (unix ms) or bookmark" });
      if (ts < Date.now() - PITR_KEEP + 60_000) return err(400, "EINVAL", { error: "t is more than 30 days ago" });
    }
    try {
      if (bookmark == null) ({ bookmark, ...found } = await this.pitrFind(Math.min(ts, Date.now())));
      const undo = await this.ctx.storage.onNextSessionRestoreBookmark(bookmark);
      setTimeout(() => { try { this.ctx.abort("restore"); } catch {} }, 50);
      return { status: 200, bookmark, undo, ...found };
    } catch (e) {
      // Cloudflare keeps no restore history for a Durable Object's first minute or so.
      if (/no history/i.test(String(e))) return err(409, "ETOONEW", { error: "this drive is too new to restore yet; try again in a minute" });
      if (/before this database existed/i.test(String(e))) return err(400, "EINVAL", { error: "the drive did not exist yet at that time" });
      const bad = /invalid|bookmark/i.test(String(e));
      return err(bad ? 400 : 500, bad ? "EINVAL" : "EIO", { error: String(e).slice(0, 300) });
    }
  }
}

// Stores one chunk in R2 unless the drive already has it, then records it in the drive.
// Returns [key, size].
// The record is written with op("chunkstored", { uncounted }), a step of a request that was already
// counted (and authorised), so it works the same through the accounts Worker's stub wrapper.
async function putChunk(env, stub, drive, part, have, clientKey = null) {
  const key = clientKey || `${drive}/c/` + hex(await crypto.subtle.digest("SHA-256", part));
  if (have) return [key, part.length];
  if (have == null) { // not asked yet: ask, which also waits for a cleanup deleting this chunk
    const t = await stub.op("chunkhave", { key, size: part.length, uncounted: true, clientKey: clientKey ? true : undefined });
    if (t.status === 200 && t.have) return [key, part.length];
  }
  // Same content = same key. R2 limits concurrent writes to one key, so if a put fails because
  // another writer is storing identical bytes, accept the chunk once it exists.
  try { await env.CHUNKS.put(key, part); } catch (e) {
    let ok = false;
    for (let i = 0; i < 5 && !ok; i++) { const h = await env.CHUNKS.head(key); ok = h && h.size === part.length; if (!ok) await new Promise((r) => setTimeout(r, 200)); }
    if (!ok) throw new Error("chunk put failed: " + String(e).slice(0, 200));
  }
  const r = await stub.op("chunkstored", { key, size: part.length, uncounted: true, clientKey: clientKey ? true : undefined });
  if (r.status !== 200) throw new Error("chunk record refused: " + (r.errno || r.status));
  return [key, part.length];
}

// Request bodies may be gzip-compressed by the client (header x-gz: 1): on a slow uplink this matters,
// and source trees compress 3 to 5 times. The inflated size is capped at the limit of the request (max), so
// a small body that inflates enormously is refused (app.js answers 413) instead of filling the Worker's memory.
async function bodyOf(req, max = 100e6) {
  if (req.headers.get("x-gz") !== "1") return new Uint8Array(await req.arrayBuffer());
  let n = 0;
  const cap = new TransformStream({ transform(c, ctl) { if ((n += c.length) > max) ctl.error(Object.assign(new Error("body too large"), { status: 413 })); else ctl.enqueue(c); } });
  return new Uint8Array(await new Response(req.body.pipeThrough(new DecompressionStream("gzip")).pipeThrough(cap)).arrayBuffer());
}
const jsonOf = async (req) => JSON.parse(new TextDecoder().decode(await bodyOf(req, BATCH_BYTES)));

const num = (v) => (v == null || v === "" ? undefined : Number(v));
// JSON for a response header: non-ASCII characters as \u escapes. Header bytes have no declared charset, and
// clients such as Node's fetch decode them as Latin-1, which would garble UTF-8 file names.
const asciiJson = (v) => JSON.stringify(v).replace(/[\u007f-\uffff]/g, (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"));
const out = (r) => {
  const { status, ...rest } = r;
  return Response.json(rest, { status: status || 200 });
};

export default {
  async fetch(req, env) {
    const u = new URL(req.url);
    const auth = req.headers.get("authorization") || "";
    const key = (auth.match(/^Bearer\s+(.+)$/i) || [])[1] || req.headers.get("x-key") || u.searchParams.get("key");
    if (!env.KEY || key !== env.KEY) return Response.json({ errno: "EACCES", error: "missing or wrong key" }, { status: 401 });
    const drives = (env.DRIVES || "main").split(",");
    const stubOf = (d) => env.DRIVE.get(env.DRIVE.idFromName(d));
    if (u.pathname === "/__stats") { // total over all drives, plus each drive's own numbers
      const per = {};
      for (const d of drives) { const { status, ...s } = await stubOf(d).op("stats"); per[d] = s; }
      const requests = Object.values(per).reduce((t, s) => t + s.requests, 0);
      return Response.json({ requests, cap: Number(env.CAP) || CAP_DEFAULT, drives: per });
    }
    if (u.pathname === "/__r2") { // what R2 holds: object count and bytes (to check upload sizes)
      let objects = 0, bytes = 0, cursor;
      do {
        const l = await env.CHUNKS.list({ limit: 1000, cursor });
        for (const o of l.objects) { objects++; bytes += o.size; }
        cursor = l.truncated ? l.cursor : undefined;
      } while (cursor);
      return Response.json({ objects, bytes });
    }
    if (u.pathname === "/_purge") { // teardown helper: empty the bucket so it can be deleted
      let n = 0;
      for (let i = 0; i < 40; i++) {
        const l = await env.CHUNKS.list({ limit: 1000 });
        if (!l.objects.length) break;
        await env.CHUNKS.delete(l.objects.map((o) => o.key)); n += l.objects.length;
      }
      return Response.json({ deleted: n });
    }
    const m = u.pathname.match(/^\/d\/([\w-]+)\/(\w+)$/);
    if (!m || !drives.includes(m[1])) return new Response("not found", { status: 404 });
    const [, drive, op] = m;
    const stub = stubOf(drive);
    const path = norm(u.searchParams.get("path"));
    const cid = req.headers.get("x-client") || undefined;
    // base=N: an ordinary save that started from version N; if the file changed since, it is merged
    // (text, edits apart) or replaces it (last save wins). ifVersion=N instead refuses the save.
    const base = num(u.searchParams.get("base"));
    const a = { path, cid, drive, ifVersion: base ?? num(u.searchParams.get("ifVersion")), merge: base != null || undefined,
      mode: num(u.searchParams.get("mode")), mtime: num(u.searchParams.get("mtime")), atime: num(u.searchParams.get("atime")),
      ctime: num(u.searchParams.get("ctime")), ino: num(u.searchParams.get("ino")) };
    switch (op) {
      case "watch": {
        if (req.headers.get("upgrade") !== "websocket") return new Response("need websocket", { status: 426 });
        return stub.fetch(req);
      }
      case "list":
        return out(await stub.op(op, { ...a, data: u.searchParams.get("data") === "1", limit: num(u.searchParams.get("limit")), cursor: u.searchParams.get("cursor") }));
      case "stat": case "rm": case "rmdir": case "rmtree": case "attr":
        return out(await stub.op(op, a));
      case "mkdir":
        return out(await stub.op("mkdir", a));
      case "symlink":
        return out(await stub.op("symlink", { ...a, target: u.searchParams.get("target") || "" }));
      case "mknod":
        return out(await stub.op("mknod", { ...a, kind: u.searchParams.get("kind"), rdev: num(u.searchParams.get("rdev")) }));
      case "mv":
        return out(await stub.op("mv", { ...a, to: norm(u.searchParams.get("to")) }));
      case "restore": {
        if (req.method !== "POST") return out({ status: 405, errno: "EINVAL", error: "use POST" });
        const bm = u.searchParams.get("bookmark");
        return out(await stub.op("restore", bm != null ? { bookmark: bm } : { t: Number(u.searchParams.get("t")) }));
      }
      case "stats":
        return out(await stub.op("stats"));
      case "versions":
        return out(await stub.op("versions", { path, limit: num(u.searchParams.get("limit")), before: num(u.searchParams.get("before")) }));
      case "deleted":
        return out(await stub.op("deleted", { path, limit: num(u.searchParams.get("limit")) }));
      case "emptydeleted": // permanent, so the path must be named: "/" empties the whole drive
        if (req.method !== "POST") return out({ status: 405, errno: "EINVAL", error: "use POST" });
        if (!u.searchParams.get("path")) return out({ status: 400, errno: "EINVAL", error: "path is required; use / for the whole drive" });
        return out(await stub.op(op, a));
      case "revert": case "undelete":
        if (req.method !== "POST") return out({ status: 405, errno: "EINVAL", error: "use POST" });
        return out(await stub.op(op, { ...a, vid: num(u.searchParams.get("vid")) }));
      case "cleanup":
        return out(await stub.op("cleanup", { forget: u.searchParams.get("forget") === "1" }));
      case "search":
        return out(await stub.op("search", { path, q: u.searchParams.get("q"), mode: u.searchParams.get("in") || undefined, regex: u.searchParams.get("regex") === "1", cursor: u.searchParams.get("cursor"), limit: num(u.searchParams.get("limit")) }));
      case "where":
        return out({ ...(await stub.op("where")), workerColo: req.cf && req.cf.colo });
      case "read": {
        const r = await stub.op("read", { ...a, vid: num(u.searchParams.get("vid")), version: num(u.searchParams.get("version")) });
        if (r.status !== 200) return out(r);
        const { data, status, chunks, ...md } = r; // the chunk list can be megabytes; it stays out of the header
        const headers = { "x-meta": asciiJson(md), "accept-ranges": "bytes" };
        if (r.kind === "d") return out({ status: 400, errno: "EISDIR" });
        // Optional byte range: Range: bytes=a-b (or a-, or -n), or ?off=&len=. Answered with 206.
        let start = 0, end = r.size; // end is exclusive
        const rh = (req.headers.get("range") || "").match(/^bytes=(\d*)-(\d*)$/);
        const qo = u.searchParams.get("off");
        if (rh && (rh[1] || rh[2])) {
          if (rh[1]) { start = Number(rh[1]); if (rh[2]) end = Math.min(Number(rh[2]) + 1, r.size); }
          else start = Math.max(r.size - Number(rh[2]), 0);
        } else if (qo != null) {
          start = Number(qo);
          const ql = u.searchParams.get("len");
          if (ql != null) end = Math.min(start + Number(ql), r.size);
        }
        const ranged = !!((rh && (rh[1] || rh[2])) || qo != null);
        if (ranged && (start >= r.size && r.size > 0 || start > end)) {
          return new Response(JSON.stringify({ errno: "ERANGE", size: r.size }), { status: 416, headers: { ...headers, "content-range": `bytes */${r.size}` } });
        }
        if (ranged) { headers["content-range"] = `bytes ${start}-${Math.max(end - 1, start)}/${r.size}`; }
        const st = ranged ? 206 : 200;
        if (r.inline || r.kind !== "f") return new Response(data ? data.subarray(start, end) : null, { status: st, headers });
        if (u.searchParams.get("inlineOnly")) return new Response(null, { headers });
        // Big file: stream the chunks that cover [start, end) one after another, each with an R2 range,
        // so the Worker never holds the whole file in memory. Chunks vary in size ([key, size]).
        const segs = [];
        for (let i = 0, cs = 0; i < chunks.length && cs < end; cs += chunks[i][1], i++) {
          const [k, n] = chunks[i];
          const a0 = Math.max(start, cs) - cs, a1 = Math.min(end, cs + n) - cs;
          if (a1 > a0) segs.push({ k, offset: a0, length: a1 - a0 });
        }
        const first = segs.length ? await env.CHUNKS.get(segs[0].k, { range: { offset: segs[0].offset, length: segs[0].length } }) : null;
        if (segs.length && !first) return Response.json({ errno: "EIO", error: "missing chunk" }, { status: 500 });
        const { readable, writable } = new FixedLengthStream(end - start);
        (async () => {
          try {
            for (let i = 0; i < segs.length; i++) {
              const o = i === 0 ? first : await env.CHUNKS.get(segs[i].k, { range: { offset: segs[i].offset, length: segs[i].length } });
              if (!o) throw new Error("missing chunk");
              await o.body.pipeTo(writable, { preventClose: true });
            }
            await writable.close();
          } catch (e) { await writable.abort(e).catch(() => {}); }
        })();
        return new Response(readable, { status: st, headers });
      }
      case "chunk": {
        if (req.method === "PUT") {
          const max = CDC_MAX + (u.searchParams.get("k") ? E2EE_OVERHEAD : 0);
          const body = await bodyOf(req, max);
          if (body.length > max || body.length === 0) return Response.json({ error: "chunk size" }, { status: 413 });
          // k: on an end-to-end encrypted drive the client names the chunk (an encrypted form of the plaintext's
          // hash), since the hash of the ciphertext would differ for every key; the drive refuses k elsewhere.
          const ck = u.searchParams.get("k");
          if (ck && !(ck.startsWith(`${drive}/c/`) && /^[0-9a-f]{64}$/.test(ck.slice(drive.length + 3)))) return Response.json({ error: "bad key" }, { status: 400 });
          const key = ck || `${drive}/c/` + hex(await crypto.subtle.digest("SHA-256", body));
          const t = await stub.op("chunkhave", { key, size: body.length, clientKey: !!ck || undefined }); // counts the request
          if (t.status !== 200) return out(t);
          await putChunk(env, stub, drive, body, t.have, ck ? key : null);
          return Response.json({ key, size: body.length, stored: !t.have });
        }
        const k = u.searchParams.get("k") || "";
        if (!k.startsWith(`${drive}/c/`)) return Response.json({ error: "bad key" }, { status: 400 });
        const off = u.searchParams.get("off"), len = u.searchParams.get("len");
        // The drive's request count and the R2 read run side by side: a random read of a big file
        // waits for R2 anyway, and the answer is used only if the drive allows the request.
        const get = env.CHUNKS.get(k, off != null ? { range: { offset: Number(off), length: Number(len) } } : undefined);
        const t = await stub.op("tick", {});
        if (t.status !== 200) { get.then((o) => o && o.body && o.body.cancel(), () => {}); return out(t); }
        const o = await get;
        if (!o) return Response.json({ errno: "ENOENT" }, { status: 404 });
        // A client that accepts gzip gets the chunk compressed by the runtime.
        if (/gzip/.test(req.headers.get("accept-encoding") || "") && u.searchParams.get("gz")) return new Response(o.body, { headers: { "content-encoding": "gzip" } });
        return new Response(o.body, { headers: { "content-length": String(off != null ? Math.min(Number(len), o.size - Number(off)) : o.size) } });
      }
      case "tree": {
        const after = u.searchParams.get("after");
        return out(await stub.op("tree", { path, after: after ? JSON.parse(after) : null, limit: num(u.searchParams.get("limit")), data: u.searchParams.get("data") === "1" }));
      }
      case "batch": { // body: 4-byte big-endian header length, JSON header {items:[...]}, then the bytes of
        // inline files back to back; an inline commit item has f.len (its byte count) instead of f.data
        const body = await bodyOf(req, BATCH_BYTES + 1024 * 1024);
        if (body.length > BATCH_BYTES + 1024 * 1024) return Response.json({ error: "batch too big" }, { status: 413 });
        const hl = new DataView(body.buffer, body.byteOffset).getUint32(0);
        const { items } = JSON.parse(new TextDecoder().decode(body.subarray(4, 4 + hl)));
        let off = 4 + hl;
        for (const it of items) {
          it.cid = cid;
          if (it.op === "commit" && it.f && it.f.len != null) {
            const data = body.slice(off, off + it.f.len); off += it.f.len;
            // An encrypted drive's client sends the hash to store (f.hash, see the chunk PUT above).
            const ch = /^[0-9a-f]{64}$/.test(String(it.f.hash || "")) ? it.f.hash : null;
            if (data.length > INLINE + (ch ? E2EE_OVERHEAD : 0)) return Response.json({ error: "inline item too big" }, { status: 413 });
            it.f = { size: data.length, data, hash: ch || hex(await crypto.subtle.digest("SHA-256", data)), clientHash: ch ? true : undefined };
          }
        }
        return out(await stub.op("batch", { items, drive }));
      }
      case "clone": { // server-side git clone (src/clone.js): POST starts a job, GET ?job= reports it
        if (req.method === "POST") {
          const b = await jsonOf(req);
          return out(await stub.op("clone", { ...a, path: norm(b.path), url: b.url, ref: b.ref, depth: b.depth, token: b.token }));
        }
        return out(await stub.op("clonestatus", { ...a, job: u.searchParams.get("job") || undefined }));
      }
      case "extract": { // unpack an archive of the drive into a folder (src/clone.js): POST starts a job, GET ?job= reports it
        if (req.method !== "POST") return out(await stub.op("clonestatus", { ...a, job: u.searchParams.get("job") || undefined }));
        if (!u.searchParams.get("path") || !u.searchParams.get("to")) return out({ status: 400, errno: "EINVAL", error: "path (the archive) and to (the folder to unpack into) are required" });
        return out(await stub.op("extract", { ...a, to: norm(u.searchParams.get("to")), merge: u.searchParams.get("merge") === "1", drop: u.searchParams.get("delete_archive") === "1" }));
      }
      case "readmany": {
        const b = await jsonOf(req);
        return out(await stub.op("readmany", { paths: b.paths }));
      }
      case "commit": { // body: { size, chunks } for a file whose chunks were uploaded with PUT chunk
        const b = await jsonOf(req);
        return out(await stub.op("commit", { ...a, f: { size: b.size, chunks: b.chunks } }));
      }
      case "write": {
        const body = await bodyOf(req);
        const ch = /^[0-9a-f]{64}$/.test(u.searchParams.get("hash") || "") ? u.searchParams.get("hash") : null;
        if (body.length <= INLINE + (ch ? E2EE_OVERHEAD : 0)) {
          const hash = ch || hex(await crypto.subtle.digest("SHA-256", body));
          return out(await stub.op("commit", { ...a, f: { size: body.length, data: body, hash, clientHash: ch ? true : undefined } }));
        }
        // Big file: split it on the server with the same chunker as the clients, ask the drive to commit,
        // store only the chunks it reports missing, and commit again. One counted operation: the first
        // commit (which also checks the key may write here) counts, the steps after it don't.
        const parts = [];
        for (const [off, n] of cdcChunks(body)) {
          const part = body.subarray(off, off + n);
          parts.push({ part, key: `${drive}/c/` + hex(await crypto.subtle.digest("SHA-256", part)), n });
        }
        const f = { size: body.length, chunks: parts.map((p) => [p.key, p.n]) };
        let r = await stub.op("commit", { ...a, f, serverSplit: true });
        if (r.status === 409 && r.errno === "EMISSING") {
          const miss = new Set(r.missing);
          for (const p of parts) if (miss.delete(p.key)) await putChunk(env, stub, drive, p.part, null);
          r = await stub.op("commit", { ...a, f, uncounted: true });
        }
        return out(r);
      }
    }
    return new Response("bad op", { status: 400 });
  },
};
