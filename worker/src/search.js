// A per-file Bloom filter of lowercase trigrams. A missing bit rules a file out;
// possible hits are checked against the current bytes to return exact line numbers.
//
// Encrypted drives whose key the server holds (docs/e2ee.md) get the same index. The drive passes its
// driveCrypt (searchCrypt()), which opens names and contents, and each filter is stored sealed with the
// drive's content key, so the database holds no plaintext: a sealed filter's length follows the file's
// size, which the stored ciphertext shows already. Writes are the same as on a plain drive, one row
// update per indexed file. searchCrypt() returns false when the server can't read the drive (end-to-end
// mode, or a re-key running): nothing is indexed then, and content search runs on the device.
import { RE2JS } from "re2js";
import { OVERHEAD } from "../../cli/e2ee.mjs";

const FILE_BYTES = 8 * 1024 * 1024;
const FILE_READS = 64;
const PAGE_FILES = 20000; // most files one search request looks at (a name is a cheap check; the byte and read limits bound the expensive ones)
const PAGE_MS = 4000; // and the time it spends, which counts while it waits for R2
const SLICE_FILES = 256; // files read from SQLite at a time (each row can carry a filter of up to 8 KB)
const decoder = new TextDecoder("utf-8", { fatal: true });
const invalid = (error) => ({ status: 400, errno: "EINVAL", error });

function textOf(bytes) {
  if (bytes.includes(0)) return null;
  try { return decoder.decode(bytes); } catch { return null; }
}

function trigram(text, i, bits) {
  const hash = (text.charCodeAt(i) * 16777619 ^ text.charCodeAt(i + 1) * 65599 ^ text.charCodeAt(i + 2)) >>> 0;
  return hash % (bits.length * 8);
}

function makeFilter(text) {
  if (text === null) return new Uint8Array(0); // binary
  const lower = text.toLowerCase();
  const bits = new Uint8Array(Math.min(8192, Math.max(16, Math.ceil(lower.length / 4))));
  for (let i = 0; i + 2 < lower.length; i++) {
    const bit = trigram(lower, i, bits);
    bits[bit >>> 3] |= 1 << (bit & 7);
  }
  return bits;
}

const cryptOf = (drive) => (drive.searchCrypt ? drive.searchCrypt() : null);
const BINARY = 2; // sealed in place of an empty (binary) filter, so a sealed filter doesn't show which files are text
function seal(crypt, bits) { return crypt.sealContent(bits.length ? bits : new Uint8Array([BINARY])); }
function unseal(crypt, stored) {
  try {
    const bits = crypt.openContent(new Uint8Array(stored));
    return bits.length === 1 && bits[0] === BINARY ? new Uint8Array(0) : bits;
  } catch { return new Uint8Array([1]); } // unreadable: search the file directly
}
// A file's bytes, opened with the drive key on an encrypted drive. Each chunk (and an inline file's data, kept in
// SQLite or packed into R2) is sealed on its own, so each piece is opened separately.
async function bytesFor(drive, row, crypt) {
  if (!crypt) return drive.bytesOf(row);
  if (row.inline && (row.data || !row.chunks.length)) return row.data ? crypt.openContent(new Uint8Array(row.data)) : row.size ? null : new Uint8Array(0);
  const parts = [];
  let n = 0;
  for (const [k, len, at] of row.chunks) {
    const o = await drive.env.CHUNKS.get(k, at != null ? { range: { offset: at, length: len } } : undefined);
    if (!o) return null;
    const p = await crypt.openFast(new Uint8Array(await o.arrayBuffer()));
    parts.push(p); n += p.length;
  }
  const out = new Uint8Array(n);
  let off = 0;
  for (const p of parts) { out.set(p, off); off += p.length; }
  return out;
}
// Filters sealed with an older drive key (or, on a drive indexed before this index existed, filters of its
// ciphertext) are cleared once per key number, so the files are indexed again with the current key.
function clearStale(drive) {
  const epoch = drive.e2eeEpoch();
  if (drive.meterOf("searchEpoch") === epoch) return;
  drive.q("UPDATE files SET search_bits=NULL WHERE search_bits IS NOT NULL");
  drive.setMeter("searchEpoch", epoch);
}
// The stored size, as the drive's encrypted answers carry it: the plaintext size plus one seal overhead,
// which the Worker's translation (decodeAnswer) subtracts. A chunked file has one overhead per chunk.
function storedSize(row, size) {
  if (!row || !row.chunks || !row.chunks.length || row.inline && row.data) return size;
  const plain = row.chunks.reduce((t, c) => t + Math.max(0, c[1] - OVERHEAD), 0);
  return plain ? plain + OVERHEAD : 0;
}

function possible(bits, literal) {
  if (!bits) return true; // still pending
  if (!bits.length) return false;
  for (let i = 0; i + 2 < literal.length; i++) {
    const bit = trigram(literal, i, bits);
    if (!(bits[bit >>> 3] & (1 << (bit & 7)))) return false;
  }
  return true;
}

// A literal that every match of a regular expression must contain, so the filter can rule files out; "" when
// the pattern has groups, alternatives, classes or escapes and so isn't worked out. A character with * or ? after it may be absent.
const required = (p) => /[\\[({|]/.test(p) ? "" : p.replace(/.[*?]/g, ".").split(/[.^$+*?]/).reduce((a, b) => (b.length > a.length ? b : a), "").toLowerCase();

export function prepareSearch(drive, columns) {
  if (!columns.includes("search_bits")) drive.sql.exec("ALTER TABLE files ADD COLUMN search_bits BLOB");
  drive.sql.exec(`CREATE INDEX IF NOT EXISTS files_search_pending ON files(id)
    WHERE kind='f' AND search_bits IS NULL AND size<=${FILE_BYTES}`);
}

const pending = `kind='f' AND search_bits IS NULL AND size<=${FILE_BYTES}`;

export function needsIndex(drive) {
  if (cryptOf(drive) === false) return false;
  return drive.q("SELECT 1 FROM files WHERE " + pending + " LIMIT 1").length > 0;
}

function source(drive, file) {
  const row = drive.q("SELECT inline,data,chunks,size FROM files WHERE id=? AND path=? AND version=?", file.id, file.path, file.version)[0];
  if (row) row.chunks = JSON.parse(row.chunks);
  return row;
}

// Persist progress with the file. Moves carry the filter, deletes remove it, and
// an edit invalidates it atomically with the write. A late R2 read cannot publish stale bytes.
export async function indexBatch(drive) {
  const crypt = cryptOf(drive);
  if (crypt === false) return false;
  if (crypt) clearStale(drive);
  const files = drive.q("SELECT id,path,size,version FROM files WHERE " + pending + " ORDER BY id LIMIT 32");
  if (!files.length) return false;
  const usage = drive.sqliteUse();
  // Reserve room for file metadata. A one-byte fallback stays directly searchable.
  const room = usage.metadataBytes < usage.sqliteLimit * 0.8 && usage.sqliteBytes < drive.sqliteTotal * 0.8;
  let bytes = 0, reads = 0, indexed = 0;
  for (const file of files) {
    if (bytes + file.size > FILE_BYTES) break;
    const row = source(drive, file);
    if (!row) continue;
    const gets = row.data ? 0 : row.chunks.length;
    let filter = new Uint8Array([0]); // one-byte sentinel: outside indexing limits
    if (!room) filter = new Uint8Array([1]);
    else if (gets <= FILE_READS) {
      if (reads + gets > FILE_READS) break;
      reads += gets;
      bytes += file.size;
      indexed++;
      let data = null;
      try { data = await bytesFor(drive, row, crypt); } catch { data = null; }
      filter = data ? makeFilter(textOf(data)) : new Uint8Array([1]);
    }
    if (crypt) filter = seal(crypt, filter);
    drive.q("UPDATE files SET search_bits=? WHERE id=? AND path=? AND version=? AND search_bits IS NULL",
      filter, file.id, file.path, file.version);
  }
  if (indexed) {
    drive.q("INSERT INTO meter(k,v) VALUES('searchIndexBytes',?),('searchIndexFiles',?) ON CONFLICT(k) DO UPDATE SET v=v+excluded.v", bytes, indexed);
  }
  return needsIndex(drive);
}

function matchingLines(text, indexOf, regex, work, reasons) {
  const hits = [];
  let start = 0, lineNumber = 1;
  while (start <= text.length && hits.length < 3) {
    const end = text.indexOf("\n", start);
    const line = text.slice(start, end < 0 ? undefined : end);
    if (regex && (line.length > 131072 || work.lines >= 32768)) {
      reasons.add("regex_line_limit");
      if (work.lines >= 32768) break;
    }
    const index = regex && line.length > 131072 ? -1 : indexOf(line);
    work.lines++;
    if (index >= 0) {
      const offset = Math.max(0, index - 60);
      hits.push({ line: lineNumber, text: line.slice(offset, offset + 200) });
    }
    if (end < 0) break;
    start = end + 1;
    lineNumber++;
  }
  return hits;
}

export async function searchDrive(drive, { path = "/", q, mode = "both", limit, regex = false, cursor }) {
  if (typeof q !== "string" || !q.length || q.length > 512) return invalid("query must be 1 to 512 characters");
  if (!["both", "name", "content"].includes(mode)) return invalid("invalid search mode");
  limit = Math.min(Math.max(Math.floor(Number(limit) || 50), 1), 200);
  const needle = q.toLowerCase();
  let indexOf = (line) => line.toLowerCase().indexOf(needle);
  if (regex) {
    try {
      const expression = RE2JS.compile(q, RE2JS.CASE_INSENSITIVE);
      if (expression.programSize() > 512) return invalid("regex is too complex");
      indexOf = (line) => { const m = expression.matcher(line); return m.find() ? m.start() : -1; };
    } catch { return invalid("invalid or unsupported RE2 expression"); }
  }
  const prefix = path === "/" ? "/" : path + "/";
  let phase = mode === "content" ? "content" : "name", after = prefix;
  if (cursor) {
    try {
      const c = JSON.parse(cursor);
      if (!Array.isArray(c) || !["name", "content"].includes(c[0]) || (mode !== "both" && mode !== c[0]) ||
          typeof c[1] !== "string" || !c[1].startsWith(prefix)) throw Error();
      [phase, after] = c;
    } catch { return invalid("invalid search cursor"); }
  }
  const crypt = cryptOf(drive);
  if (crypt === false) return { status: 403, errno: "EE2EE", error: "the server can't read this drive (end-to-end mode, or a re-key is running), so it searches on your device" };
  const results = [], reasons = new Set(), work = { lines: 0 };
  let indexing = false, searched = 0;
  let rowsLeft = PAGE_FILES, bytesLeft = FILE_BYTES, readsLeft = FILE_READS;
  const deadline = Date.now() + PAGE_MS, literal = regex ? required(q) : needle;
  // searched: files looked at in the phase the answer ends in, so a person sees how far a search got.
  const answer = (more) => ({ status: 200, q, path, mode, results, truncated: more || reasons.size > 0, searched,
    cursor: more ? JSON.stringify([phase, after]) : null, indexing, partialReasons: [...reasons] });
  const full = () => !rowsLeft || results.length >= limit || (regex && work.lines >= 32768) || Date.now() > deadline;
  for (;;) {
    const filterColumn = phase === "content" ? ",search_bits" : "";
    const rows = drive.q(`SELECT id,path,kind,size,version,mtime${filterColumn} FROM files WHERE path>? AND path<? ORDER BY path LIMIT ?`,
      after, prefix.slice(0, -1) + "0", SLICE_FILES);
    for (const file of rows) {
      if (full()) return answer(true);
      rowsLeft--; searched++;
      const { id, search_bits, ...meta } = file;
      if (phase === "name") {
        let name = file.path.slice(file.path.lastIndexOf("/") + 1);
        if (crypt) { try { name = crypt.decName(name); } catch { name = null; } } // a re-key's copy isn't readable with this key
        if (name !== null && indexOf(name) >= 0) results.push({ ...meta, size: crypt && file.kind === "f" ? storedSize(source(drive, file), meta.size) : meta.size, match: "name" });
      } else if (file.kind === "f") {
        if (file.size > FILE_BYTES) reasons.add("file_limit");
        else {
          const bits = search_bits == null ? null : crypt ? unseal(crypt, search_bits) : new Uint8Array(search_bits);
          if (!bits) indexing = true;
          if (bits?.length === 1 && bits[0] === 0) reasons.add("file_limit");
          else if (bits?.length === 1 || possible(bits, literal)) {
            if (file.size > bytesLeft) return answer(true);
            const row = source(drive, file);
            const gets = row && !row.data ? row.chunks.length : 0;
            if (gets > FILE_READS) reasons.add("file_limit");
            else if (row) {
              if (gets > readsLeft) return answer(true);
              readsLeft -= gets;
              bytesLeft -= file.size;
              let data = null;
              try { data = await bytesFor(drive, row, crypt); } catch { data = null; }
              if (!data) reasons.add("unavailable");
              const text = data && textOf(data);
              const lines = text == null ? [] : matchingLines(text, indexOf, regex, work, reasons);
              if (lines.length && drive.q("SELECT 1 FROM files WHERE id=? AND path=? AND version=?", id, file.path, file.version).length)
                results.push({ ...meta, size: crypt ? storedSize(row, meta.size) : meta.size, match: "content", lines });
            }
          }
        }
      }
      after = file.path;
    }
    if (rows.length === SLICE_FILES) continue;
    if (phase === "content" || mode === "name") return answer(false);
    phase = "content"; after = prefix; searched = 0;
    if (full()) return answer(true);
  }
}
