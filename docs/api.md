# remoteSSD HTTP API

This is the API that the mount, the MCP server, the `remotessd` CLI and the Python SDK all use. You can call it directly from any language that can make HTTPS requests.

The API is versioned: `GET /api/version` reports `apiVersion` (currently 1).

## Basics

**Base URL.** Every drive operation is a request to

```
https://<drive service>/d/<drive>/<operation>?path=/some/file
```

- `<drive service>` is the Worker that serves your drives: `https://app.remotessd.com`, or your own deployment.
- `<drive>` is the drive's name, for example `main`.
- `path` is always absolute and starts with `/`. Repeated and trailing slashes are ignored, so `//a/b/` means `/a/b`. `/` is the top of the drive.

**Auth.** Send your key in every request:

```
Authorization: Bearer <key>
```

A missing or wrong key gets `401 {"errno":"EAUTH"}`. (The MCP server answers a missing or wrong key or token with `401` and a `WWW-Authenticate: Bearer error="invalid_token"` challenge, as the OAuth spec requires, plus a JSON-RPC error body; see [Connect a generic MCP client](#connect-a-generic-mcp-client).) The key is a session key (from signing in) or an agent key (`POST /api/keys`), which can be limited to one folder, made read-only and set to expire. Browsers can't set headers on a WebSocket, so the change feed also takes a one-time ticket from `POST /api/watch-ticket` as `?ticket=` (see [watch](#watch-the-change-feed)). A dev-mode deployment (`DEV=1`) also accepts its shared `KEY` secret as `x-key: <key>`.

**Methods.** The drive reads the operation from the URL. The method isn't checked today, but please use the ones listed here (GET to read, POST to change, PUT to upload a chunk), because a later version may enforce them.

**Versions.** Every file has a `version` number. It starts at 1 and goes up by one on every save. Safe writes and safe deletes compare against it. Version `0` means "doesn't exist".

**Entries.** `stat`, `list` and the write operations return entries like this one:

```json
{"id": 7, "path": "/docs/a.txt", "kind": "f", "mode": 420, "size": 28, "version": 3,
 "chunks": [], "hash": "8af2…", "inline": true, "mtime": 1796072610067}
```

| Field | Meaning |
| --- | --- |
| `id` | Stable inode number. It stays the same across renames. |
| `kind` | `f` is a file, `d` a folder, `l` a symlink. |
| `mode` | Unix permission bits (420 = 0644, 493 = 0755). |
| `size` | Size in bytes. |
| `version` | Save counter, as described above. |
| `inline`, `hash`, `chunks` | Storage details. Files up to 64 KB are stored inline with a sha256 `hash`. Bigger files are a list of 4 MB `chunks`. |
| `mtime` | Last change time, in milliseconds since 1970. |

**Errors.** A failed request returns JSON `{"errno": "...", ...}` with one of these statuses:

| HTTP | errno | Meaning |
| --- | --- | --- |
| 400 | `EINVAL`, `EISDIR`, `ENOTDIR` | Bad request, a file operation on a folder, or a folder operation on a file. |
| 401 | `EAUTH` | Missing, wrong, turned-off or expired key, or a key for a drive that doesn't exist. |
| 403 | `EACCES`, `EROFS` | Outside the key's folder, or a write with a read-only key. |
| 404 | `ENOENT` | The path, or a folder it needs, doesn't exist. |
| 409 | `ECONFLICT` | Safe write or safe delete refused: the file is at another version. The body has `"version": <current>`. |
| 409 | `EEXIST` | It already exists. This covers a safe write with `ifVersion=0` and mkdir. The body has `"version"` for files. |
| 409 | `ENOTEMPTY` | rmdir or move onto a folder that isn't empty. |
| 416 | `ERANGE` | The range starts past the end of the file. |
| 429 | `EQUOTA` | The drive's request limit is reached. |
| 429 | `ERATE` | Too many wrong keys from your network: 20 in a minute for one drive refuses that drive to your network for a minute, the right key included; wrong keys for about 60 different drives in a minute refuse every drive. Other drives, and other networks, keep working in the first case. A client still sending a revoked or expired key is the usual cause. The answer has a `Retry-After` header and `retry_after` (seconds, at most 60); fix the key, then retry after that. |
| 500 | `EIO` | Server error. Reads are safe to retry. For a write that failed with 5xx, `stat` the file before you retry. |

**Billing.** Each request counts one operation, plus what it costs to serve beyond a plain request: two per SQLite row it writes, one per 500 rows it reads, one per R2 object a big-file read streams, ten per chunk stored in R2 and two per MB uploaded. A `stat` or small read is 1, a small save 7 to 9 (about 13 with its old version moved to R2 and expired later), a big-file read 1 plus one per chunk. Every response from a dev deployment can carry the breakdown; see "What counts as an operation" in billing.md. Change feed messages are free.

## Operations

### list: a folder's entries

`GET /d/<drive>/list?path=/docs[&limit=1000][&cursor=...]` (add `&data=1` for the bytes of small files)

```json
{"dir": {<entry of /docs>}, "entries": [{<entry>, "data": "<base64>"}, ...], "next": "/docs/m.txt"}
```

- Entries are the folder's direct children, in path order.
- With `limit` (1 to 10,000) a long folder comes in pages. `next` is the cursor for the following page, or `null` at the end. Pass it back as `cursor` with the same `path` and `limit`. Without `limit` the whole folder comes back in one answer and there is no `next`. The CLI, the SDK, the web app, the mount and the MCP `list_files` tool all use pages.
- With `data=1`, files of 32 KB or less, up to 2 MB per listing, also carry their bytes as base64 in `data`. This lets a client fill its cache with one request (the mount does this). Without it, only symlinks carry `data` (their target).
- Listing a file returns `400 ENOTDIR`.

### stat: one entry

`GET /d/<drive>/stat?path=/docs/a.txt` returns the entry, or `404`.

### read: a file's bytes, whole or a range

`GET /d/<drive>/read?path=/docs/a.txt`

The response body is the file's bytes. The response header `x-meta` holds the entry as JSON, with the `version` of exactly these bytes. It has no chunk list, which can be too big for a header; `stat` returns the `chunks`. It is plain ASCII: characters outside it, as in a file name, are JSON `\u` escapes, so any JSON parser reads them correctly. Use that version for a safe write afterward. A separate `stat` could race with another writer.

Ranges use the standard header `Range: bytes=A-B` (B included), `bytes=A-` or `bytes=-N` (the last N bytes). You can also use `?off=A&len=N`. A range answer is `206` with `Content-Range: bytes A-B/<size>`. If the range starts past the end, the answer is `416`. Big files are streamed chunk by chunk, so any size works. To download a big file fast, ask for several 4 MB ranges at a time, as the CLI does with 4 in flight, and check that `x-meta.version` is the same on every part.

### write: create or replace a whole file

`POST /d/<drive>/write?path=/docs/a.txt` with the raw bytes as the body.

- Returns the new entry.
- Missing parent folders are created.
- Optional `mode=<decimal>` and `mtime=<ms>`, and `ctime=<ms>` for the change time the client showed.
- Optional `ino=<n>` for a new file: an inode number the client already showed for it, from 2^48 + 1 up to
  2^53 - 1. The file's `id` becomes `ino - 1` (so `id + 1`, the number a mount shows, stays the same) unless
  another entry has that id; then it gets an ordinary id. `mkdir` and `symlink` take `ino` too.
- Without `ifVersion`, the last save wins. The replaced version stays in the drive's history.
- `base=<version you started from>` makes it an ordinary save that knows its starting point, as the
  mounted folder sends. If the file changed since, the drive merges the two saves when the file is text
  and the changes are on different lines (the answer has `"merged": true` and the file holds both).
  Otherwise the last save wins (the answer has `"overwrote": <version>`), and the other save stays in
  history. It is never refused. When the merged result doesn't fit (for example the storage limit), the
  save itself is still applied: the answer is last save wins, with `"mergeRefused": "<errno>"`. See "Two saves of the same file" below.
- One request can carry up to about 100 MB, Cloudflare's request body limit. For anything over a few MB, use chunked upload (below), which can be retried part by part.

### Safe write: only if unchanged

Add `ifVersion=<version you read>` to `write` (or `commit`):

```
POST /d/<drive>/write?path=/shared/todo.md&ifVersion=7
```

- If the file is still at version 7, it's saved as version 8 and you get `200` with the new entry.
- If anyone saved it in the meantime, nothing is written and you get `409 {"errno":"ECONFLICT","version":9}`.
- `ifVersion=0` means "create only if it doesn't exist". If it does exist, you get `409 {"errno":"EEXIST","version":N}`.

The retry loop that lets many agents update one file without losing anyone's change:

```
loop:
    bytes, v = read(path)            # v from the x-meta header (or 0 if 404)
    new = change(bytes)              # e.g. append a line
    write(path, new, ifVersion=v)
    on 409: go back to loop          # someone else saved; redo the change on their version
```

Never retry a refused safe write with the same content, because that would erase the other writer's change. In testing, two clients each appended 50 lines this way, through the CLI and through the Python SDK, and the file ended with all 100 lines.

### Two saves of the same file

A save with `base` (the mounted folder's saves, or `write?base=`) that started from an older version than
the drive's is handled like this:

- **Text files** (valid UTF-8, no NUL bytes, up to 8 MB; the extension doesn't matter) are merged line by
  line against the version both saves started from. If the changes don't touch the same lines, both are
  kept. The save itself is kept as a version of its own, and the merged file is the version after it
  (`"saved"` in the answer is the save's own version, `"version"` the merged one). Lines are compared
  without their line endings, and the result uses one line ending throughout: the one a save changed to,
  or else the file's own.
- **Overlapping changes and other files**: the last save wins, and the version it replaced stays in
  history. There are no conflict copies.
- A safe write (`ifVersion`) is never merged; it is refused as above.

### History: versions, old versions, restore, undelete

Every version of every file is kept for 30 days after it stopped being current: saves, merges, restores
and deletes, with when, who (the key's id and name) and the size. A file's history moves with it when it
is renamed. Kept versions count toward storage; requests below are metered like any other (billing.md).

| Request | What it does |
| --- | --- |
| `GET versions?path=[&limit=&before=]` | The file's current version and its history, newest first: `{"current": {...} or null, "versions": [{"vid", "version", "saved", "ended", "size", "hash", "by", "byName", "how", "deleted"}], "next"}`. `how` is `"merge"`, `"restore"`, `"delete"` (an entry marking a delete, `"deleted": true`) or null. Pass `next` as `before` for older entries. |
| `GET read?path=&vid=` or `read?path=&version=` | The bytes of an old version, like `read` (ranges work). After a file was renamed over another one, both files' versions are in the path's history and a number can appear twice: `version=` means the file now at the path, and `vid=` reads any entry. |
| `POST revert?path=&vid=[&ifVersion=]` | Makes an old version current again, as a new version. Works on a deleted file too. |
| `POST undelete?path=` | Brings back a deleted file with its last content (`409 EEXIST` if a file is there, `404` if there is nothing to bring back). Missing folders are created. |
| `POST emptydeleted?path=` | Permanently removes the history of files that are deleted now, at `path` (a file, a folder with everything in it, or `/` for the whole drive), so their bytes stop counting toward storage at once instead of after 30 days. `path` is required. Answers `{"removed", "freed", "more"}`; when `more` is true, call again for the rest. Files that exist keep their history. It can't be undone, and `undelete` no longer finds those files. |
| `GET deleted?path=<folder>[&limit=]` | Files deleted under the folder in the last 30 days that don't exist now: `{"files": [{"path", "deletedAt", "by", "byName", "size", "vid", "version"}]}`. |

A file that is deleted and brought back, or created again, continues its version numbers. Agent keys
undo single files with `revert` and `undelete`.

### Whole-drive restore, and undoing it

`POST restore?t=<unix ms>` rolls every file and folder of the drive back to how they were at time `t`
in the last 30 days. `POST restore?bookmark=<b>` rolls it to a bookmark instead: the `undo` of an earlier
restore, which puts back what that restore rolled away. Both need a signed-in session key (the web app,
or `remotessd login` with your own key); agent keys get `403 EACCES`, even read-write keys for the whole
drive. Keys and usage are not rolled back. The answer:

```json
{"bookmark": "0000…", "undo": "0000…", "how": "recorded", "at": 1764583199412, "exact": true}
```

- **Precision.** After every change the drive records a restore point (at most one a second), so a
  restore to `t` keeps every change that finished by `t` and none that started after it (`how:
  "recorded"`; `at` is when the last change kept finished). Changes less than a second apart are
  recorded together; if such a group straddles `t`, the whole group is left out and `exact` is false.
  Times are the drive's clock (UTC, as in `mtime`).
- **Before the first restore point** (a drive that had no changes since restore points were added), the
  restore uses Cloudflare's own estimate for `t`, which can land up to about a minute early: `how:
  "approximate"`, `exact: false`.
- **Undo.** Keep `undo`. A later `restore?t=` between the restore's target and the restore itself goes
  to the restored state, not to what was rolled away; only the bookmark brings that back.
- The drive restarts to apply a restore, so requests in flight fail once and should be retried. A drive
  less than about a minute old has no history to restore yet: `409 ETOONEW` ("this drive is too new to
  restore yet; try again in a minute"). A `t` more than 30 days ago or before the drive existed, or a
  malformed bookmark, is `400 EINVAL`.

Clients: `remotessd restore --at 2026-12-01T09:30:00Z` (prints the `--undo` command),
`remotessd restore --undo <bookmark>`; Python `d.restore(at=...)` and `d.restore(bookmark=undo)`; in the
web app, Account → Restore drive to a point in time, with an Undo restore button afterwards.

### How a drive stores files and history, and how much it holds

Each drive is one Durable Object with its own SQLite database, which Cloudflare limits to 10 GB. What
goes where:

- **Current files up to 64 KB:** recently written or read ones (the hot set, up to 1 GB per drive) keep
  their bytes in SQLite, so listings and reads of them need no second lookup. When the hot set is full,
  the drive moves the ones not used for a while to R2 in packs of up to 1,000 files or 4 MB, written
  in path order so a folder's files share a pack. SQLite keeps their metadata. To clients they are
  still small (`inline`) files, read the same way:
  - `read` of a packed file is one R2 range read. A packed file that is read goes back into the hot
    set while it has room, and leaves it again later without another R2 write.
  - `readmany` and `tree?data=1` read packed files with one R2 request per pack, or
    per run of nearby files in it. A cold read of a 50-file folder took 1 R2 request; 1,000 files from
    20 folders took 2.
  - `list` carries the bytes of hot files only; fetch packed ones with `readmany`.
- **Bigger files:** in R2, in content-defined chunks. SQLite holds only the chunk list.
- **Old versions of small files:** the drive moves their bytes to R2 in packs like current files and
  keeps only a small record in SQLite. A pack is written about a minute after 256 KB of old versions
  are waiting, or an hour after the oldest one stopped being current, whichever comes first, so a
  drive with few saves doesn't pay an R2 write for every tiny pack. Until then the bytes are kept in
  SQLite, as durable as the rest of the drive. An old version of 256 bytes or less keeps its bytes in
  SQLite until it expires. Identical content packed within a day (by either the packing of old versions
  or of cold current files, and also after the drive restarts) is stored once. Reading, restoring,
  undeleting and merging against an old version work the same wherever its bytes are.
- **Expired history:** 30 days after a version stopped being current, it is deleted, and so is the
  R2 data that nothing else uses (after a grace period, as for chunks). A pack stays while any current
  file or kept version points into it.

Approximate SQLite cost, measured on a test drive:

| Item | SQLite bytes |
| --- | --- |
| A file or folder (metadata, 20 to 40-character path) | about 350 to 480 (measured: 476 per file over 100,000 packed source files of 3 KB on average) |
| A file in the hot set | the same, plus its bytes (at most 1 GB in all) |
| A kept version of a small file, after its bytes moved to R2 | about 400 (measured: 340 to 390, its share of its pack's references included) |
| A kept version of 256 bytes or less | the same, plus its bytes |
| A kept version of a big file | about 630, plus about 90 per chunk (a 100 MB file has about 100 chunks) |

The drive's limit is the metadata (SQLite not counting the hot set), and each plan caps it: 0.5 GB on
Free, 1 GB on Personal and 8 GB on Team (`SQLITE_SOFT_MAX`, 8 GB, is the most any drive gets). At the
plan's cap the drive refuses saves, new folders, symlinks and restores with
`507 {"errno": "ENOSPC", "index": true, "error": "This drive's file index is full ..."}`, well before
the 10 GB hard limit. Reads, deletes, moves and renames still work. The bytes of small files don't
count; if a burst of saves fills SQLite to 9.5 GB before the hot set is packed, saves get
`507 ENOSPC` with `"retry": true` for the minute that takes. At about 500 bytes per file or folder (the
measurement above), what one drive holds, roughly:

| Plan | Index cap | Files and folders | Or kept versions (saves of the last 30 days) |
| --- | --- | --- | --- |
| Free | 0.5 GB | about 1 million | about 1.25 million |
| Personal | 1 GB | about 2 million | about 2.5 million |
| Team | 8 GB | about 16 million | about 20 million (about 650,000 a day) |

- These counts hold for files of any size up to the plan's storage. On Team, 16 million files fill the
  1 TB of one seat when they average about 60 KB; a drive of smaller files holds 16 million of them
  (for example 50 GB of 3 KB files).
- Any mix of files and kept versions counts in proportion. A big file adds about 90 bytes per chunk.

`GET /api/usage` and the operator endpoint `/__stats` report `sqliteBytes` (in use, free pages not
counted), `sqliteLimit`, `hotBytes` and `metadataBytes` (SQLite minus the hot set).

**R2 operations behind it** (measured): packing writes one R2 object per pack (100,000 files of 3 KB
took about 100 writes, not one per save); a packed `read` is one R2 read; a cold `readmany` or
`tree?data=1` is one R2 read per pack it touches (1 for a 50-file folder). Each file write costs about
10 SQLite rows written, and packing it about 4 more.

### Chunked upload for big files

Cut the file by content so that identical content gives identical chunks in every client (the mount, the CLI, the Python SDK and the web app all do). The algorithm is FastCDC with normalized chunking and a 32-bit gear hash (minimum 256 KB, average 1 MB, maximum 4 MB); the reference code is [`worker/src/cdc.js`](../worker/src/cdc.js), and `scripts/test-cdc-cross-client.mjs` checks that every client cuts the same chunks. Each chunk's key is `<drive>/c/<sha256 of its bytes>`, where `<drive>` is the drive's own name (`GET /api/me` returns it).

1. `POST /d/<drive>/commit?path=/big.iso[&ifVersion=V]` with the body `{"size": <total bytes>, "chunks": [["<key1>", <size1>], ["<key2>", <size2>], ...]}`, in file order. If the drive has every chunk, it returns the new entry and the file appears all at once. Otherwise it answers `409` with `{"errno": "EMISSING", "missing": ["<key>", ...]}`.
2. `PUT /d/<drive>/chunk` with the bytes of each missing chunk (up to 4 MB) as the body. It returns `{"key": ..., "size": N, "stored": true|false}`, and the key must equal the one you listed. Chunks can go up in parallel.
3. Send the same commit again.

A file edited in the middle has mostly the same chunks as before, so step 2 sends only the chunks around the edit. A file that is already stored sends none.

### mkdir: create a folder

`POST /d/<drive>/mkdir?path=/docs/new[&mode=493]`

- If it already exists, you get `409 EEXIST`.
- If the parent is missing, you get `404`. It creates one level only, so a client wanting `mkdir -p` makes one call per level. `write` creates parents by itself.

### mv: move or rename

`POST /d/<drive>/mv?path=/old&to=/new`

- Moves a file, a symlink or a whole folder tree in one atomic step.
- It returns `{"ok":true,"moved":<entries moved>, <entry at /new>}`.
- Like `rename(2)`, it replaces a file at `to`, or an empty folder when the source is a folder. A folder that isn't empty gives `409 ENOTEMPTY`.
- The parent of `to` must exist.
- Moving a folder into itself gives `400 EINVAL`.

### rm and rmdir: delete

- `POST /d/<drive>/rm?path=/a.txt[&ifVersion=V]` deletes a file or symlink. With `ifVersion` it's a safe delete, refused with `409 ECONFLICT` if the file changed. Calling `rm` on a folder gives `400 EISDIR`.
- `POST /d/<drive>/rmdir?path=/folder` deletes an empty folder. If it isn't empty, you get `409 ENOTEMPTY`.

- `POST /d/<drive>/rmtree?path=/folder` deletes a folder and everything in it. One request deletes at most 2,000 entries, files first and the folder last, and answers `{"ok": true, "removed": N, "more": true|false}`. Repeat the request while `more` is true. The CLI's `rm -r`, the SDK's `delete(recursive=True)` and the web app use it.

Deleted files are kept in the drive's history for 30 days.

### search: by name and by content

`GET /d/<drive>/search?q=<text>[&path=/folder][&in=name|content][&limit=50][&regex=1][&cursor=...]`

```json
{"q": "fox", "path": "/", "mode": "both", "truncated": false, "results": [
  {"path": "/notes/fox.txt", "kind": "f", "size": 12, "version": 1, "mtime": 1796…, "match": "name"},
  {"path": "/readme.md", "kind": "f", "size": 900, "version": 4, "mtime": 1796…, "match": "content",
   "lines": [{"line": 2, "text": "The quick brown fox"}]}]}
```

- **Name search** matches the last part of each path (the file or folder name) under `path`.
- **Content search** matches text inside files under `path` and returns up to 3 matching lines per file, each cut to 200 characters.
- Without `in`, both run. Name matches come first.
- Literal search is a case-insensitive substring match. Pass `regex=1` for a case-insensitive, line-based RE2 expression such as `invoice_[0-9]+`. Queries are limited to 512 characters and compiled regex programs to 512 instructions.
- Content search covers UTF-8 text, up to 8 MiB and 64 storage reads per file. Binary data (invalid UTF-8 or a NUL byte) is skipped. Larger files remain searchable by name.
- Each drive builds a compact trigram filter when files are written or changed. Keyword searches can skip files whose filter rules out a match. Pending files are searched directly, and candidate files are checked against current contents for exact line numbers. Regex searches scan eligible text.
- Each request examines up to 20,000 entries across the name and content phases (stopping after 4 seconds, at the result `limit`, or after reading 8 MiB or making 64 file storage reads). The answer's `searched` is how many entries the request looked at in the phase it ended in. A regex that contains a required literal (no groups, alternatives, classes or escapes, e.g. `TODO.*fix`) skips files by the same trigram filter as a keyword. Background indexing handles up to 32 files, 8 MiB and 64 reads per alarm. The drive’s usage meter includes database and R2 work. Drive statistics expose cumulative processed file versions and bytes as `searchIndexFilesProcessed` and `searchIndexBytesProcessed`.
- `limit` is 1 to 200 (default 50). Follow a non-null `cursor` with the same query and folder, including after an empty page. `truncated` indicates partial results. `partialReasons` reports `file_limit`, `unavailable`, or `regex_line_limit` on affected pages. Regex checks at most 32,768 lines per request and skips lines over 131,072 UTF-16 code units. `indexing` means this page encountered pending files. Folder-scoped keys search only inside their authorized folder.

### clone: copy a Git repository into the drive

The drive can clone a Git repository itself on the server. Your computer downloads nothing and writes nothing: the files and a real `.git` folder appear in the drive at once, as entries whose contents download when something opens them. Afterwards `git status`, `git log`, `git pull` and commits work from any computer that mounts the drive.

`POST /d/<drive>/clone` with a JSON body starts a job:

```json
{"url": "https://github.com/owner/repo", "path": "/src/repo", "ref": "main", "depth": 1}
```

| Field | Meaning |
| --- | --- |
| `url` | An `https://` Git URL on any smart-HTTP host (GitHub, GitLab, Bitbucket, Gitea, your own). `.git` at the end is optional. |
| `path` | A new folder, or an empty one. Its parent folders are created. |
| `ref` | Optional: a branch, a tag or a full commit id. Default: the repository's default branch. |
| `depth` | Optional: how many commits of history to fetch. Default `1`; `0` fetches all of it. |
| `token` | Optional: an access token for a private repository (sent as HTTP Basic auth with user `x-access-token`, which GitHub and GitLab accept). It is kept only while the job runs and deleted when it ends. |

The answer is `202` with the job:

```json
{"job": "6f0c…", "state": "queued", "url": "https://github.com/owner/repo", "path": "/src/repo", "depth": 1, "created": 1796…}
```

`GET /d/<drive>/clone/<job>` reports it. `state` is `queued`, `running`, `done` or `failed`. While running, `phase` says what it does (`downloading` with `received` bytes, `indexing` with `objectsDone` of `objects`, `writing` with `filesDone` of `files`). A finished job has `files`, `commit`, `ms` (run time) and `ops` (operations charged); a failed one has `error`. `GET /d/<drive>/clone` lists the drive's last 20 jobs.

How it works:

- The drive speaks Git's smart HTTP protocol (v2, or v0 for older servers) and stores the pack the server sends in R2 as it arrives. That pack becomes `.git/objects/pack/pack-<id>.pack` as is, with the `.idx` built on the server, so history is stored once and compressed.
- Small files are packed together into 4 MB R2 objects; bigger ones are split into chunks like any big file. The drive writes one metadata row per file and folder, a few hundred per transaction.
- The folder appears when the job finishes, all at once. The change feed sends one event for it (`{"type": "subtree", "path": "/src/repo"}`) instead of one per file; clients reload that folder.
- `.git/index` carries the same size and time as the drive reports for each file, and `.git/config` sets `core.checkStat = minimal` and `core.trustctime = false` (the inode numbers and owners of a mounted folder aren't known in advance). So the first `git status` on a mounted computer reads no file contents.
- Like `git clone --depth`, a shallow clone fetches one branch; `git fetch --unshallow` brings the rest of the history.

Limits: the pack may be up to 2 GB and a single file up to 64 MB, and the tree up to 500,000 files. Submodules become empty folders, as after a plain `git clone`. A key limited to a folder can clone only inside it; a read-only key can't clone (`403 EROFS`).

Each plan runs a few clone jobs at once and starts a limited number per month (Free: 1 at a time, 20 a month; Personal: 2 and 200; Team: 3 and 200 per seat); over that, `429 EBUSY` or `429 EQUOTA`. A clone is charged by what it costs to run, with the same weights as every other operation (see [billing.md](billing.md)): mostly three SQLite rows per file and folder (its row and two index entries, 2 operations each), plus the job's R2 writes and reads, its run time (3.2 operations a second) and its calls to the drive. It comes to about 6.2 operations per file: microsoft/TypeScript at depth 1, 69,719 files, costs about 431,000 operations. A job whose rows would not fit in the month's remaining operations is refused before it writes anything (the download and indexing it already did are charged), and one that reaches the limit while it runs stops.

From the clients: `remotessd clone <url> [path]`, the MCP tool `clone_repository`, `drive.clone()` in the Python SDK, and "Clone a repository" in the web app's Files page.

### extract: unpack an archive into a folder

An agent that can only upload one file per call can put a whole folder on the drive in two steps: pack the folder into one archive, upload that file (for MCP and web agents, with an upload link), and unpack it on the server. `POST /d/<drive>/extract` takes the archive's path and the folder, and starts a job:

```
POST /d/<drive>/extract?path=/up/site.zip&to=/site
```

| Query | Meaning |
| --- | --- |
| `path` | The archive, a file on the drive. |
| `to` | The folder to unpack into. Its parent folders are created. It must be new or empty, unless `merge=1`. |
| `merge` | Optional, `1`: unpack into a folder that already has files. Files that exist are kept as they are and never overwritten; only paths that are new are added. Without it a folder that has files is refused (`409 ENOTEMPTY`). To replace a folder, delete it first. |
| `delete_archive` | Optional, `1`: delete the archive when the job succeeds (it stays in history like any deleted file). |

The answer is `202` with the job, the same as for a clone: `{"job": "6f0c…", "kind": "extract", "state": "queued", "path": "/site", …}`. `GET /d/<drive>/extract/<job>` (or `GET /d/<drive>/clone/<job>`) reports it with the same `state`, `error`, `ops` and `ms` as a clone. While running, `phase` is `extracting` and `filesDone` counts the files written (for a zip, `files` is the number of entries it lists). A finished job has `files` (files and links written) and `skipped`.

The format comes from the first bytes of the file, not its name: `.zip` (stored or deflate, zip64 included), `.tar` and `.tar.gz`/`.tgz`. A zip that is encrypted with a password, or uses another compression method, fails the job.

What the job does:

- It reads the archive from its R2 chunks without loading it: a zip through its central directory with range reads, a tar from a saved offset, a tar.gz as one stream. Each file's bytes are stored like a clone's blobs (small files packed into 4 MB R2 objects, bigger ones split into chunks) and the drive writes one metadata row per file and folder, a few hundred per transaction. A job that is interrupted continues from its last batch.
- Folders that only appear in file names (most zips have no entries for them) are created. The destination folder appears last, all at once, and the change feed sends one `{"type": "subtree", "path": "/site"}` event instead of one per file.
- An entry whose name is absolute (`/etc/x`, `C:x`), has a `..` part or a NUL makes the job fail with an `error` naming it, and nothing is written. Symlinks are kept when the target is relative and stays inside the folder; others, and device files, pipes and hard links, are skipped and counted in `skipped`. Backslashes in names are read as `/`. Files get the time the job ran, and the owner's execute bit as `755`, else `644`.

Limits: the archive up to 2 GB, a single file up to 64 MB, 500,000 entries. A key limited to a folder needs the archive and the folder both inside it (`403 EACCES`); a read-only key gets `403 EROFS`. The job counts in the same per-plan limits as a clone (jobs at once and per month, `429 EBUSY` or `429 EQUOTA`), is charged by what it costs to run with the same weights as a clone, is refused up front when the month's operations or the storage are used up, and stops when it reaches them while running. On a drive in end-to-end mode, where the server can't read the files, it is refused (`400 EE2EE`); on a drive whose key the server holds (the default) it works, and the job encrypts what it writes.

From the clients: the MCP tool `extract_archive` (see "MCP" below).

### watch: the change feed

`GET /d/<drive>/watch` with a WebSocket upgrade (`wss://`). Clients that can set headers send
`Authorization: Bearer <key>`. Browsers and Node's built-in WebSocket can't, so they first call
`POST /api/watch-ticket` with the key in the header, which answers `{"ticket": "rssd_...", "expires": <ms>}`,
and open `watch?ticket=<ticket>`. A ticket works once, within 60 seconds, only for the change feed, and the
feed then runs with the rights of the key that asked for it (its folder, and it closes when that key is
turned off). Any session or agent key can get one. `watch?key=<key>` is still accepted from older clients
but is deprecated: it puts the key in the URL, where proxies, browser history and logs may keep it. Clients
should use a ticket. Each change to the drive arrives as one JSON text message. With `&batch=1`, changes made within about 25 ms arrive together: a message is then either one change or a JSON array of changes, in order. A busy drive sends far fewer messages this way; the mount and the web app use it.

```json
{"type": "commit", "path": "/docs/a.txt", "version": 4, "c": "cli", "t": 1796072610067}
{"type": "rename", "path": "/old", "to": "/new", "dir": true, "c": "mcp", "t": …}
```

| Field | Meaning |
| --- | --- |
| `type` | One of `commit` (a file saved), `mkdir`, `symlink`, `delete` (file or folder), `rename`, `attr` (mode or time changed) and `subtree` (a whole folder tree appeared at once, after a server-side clone or extract: reload `path`). |
| `c` | The writer's `x-client` header, so a client can skip its own changes. |
| `t` | Server time in milliseconds. |

- Send the text `ping` to get `pong` (keep-alive).
- Events are only sent while you're connected, and nothing is replayed. After a reconnect, treat anything you cached as stale.
- Every connected key sees every change on the drive.

Opening the feed counts as one operation, and the messages it delivers are free. Up to 20 feeds per key and 200 per drive (per seat on Team) can be open at once. Send nothing but `ping`: any other message closes the feed (code 1008). From a shell, run `remotessd watch`.

### Other operations

These serve the mount and drive administration. They are metered like any other request.

| Request | What it does |
| --- | --- |
| `POST symlink?path=&target=` | Create a symlink. |
| `POST attr?path=&mode=&mtime=` | Set the mode or time. |
| `POST readmany` with `{"paths": [...]}` | Get the bytes of many small files in one call, up to 4 MB. |
| `GET tree?path=[&after=&limit=&data=1]` | Every entry under a folder, grouped by folder, up to 10,000 per page (`next` is the `after` of the next page). With `data=1`, files of 32 KB or less carry their bytes in `data` (base64), up to 4 MB per page. |
| `POST restore?t=<ms>` or `restore?bookmark=<b>` | Restore the whole drive to a time, or to the `undo` bookmark of an earlier restore (see "Whole-drive restore" above). Needs a signed-in session key; agent keys get `403 EACCES`, even read-write keys for the whole drive. |
| `GET stats` | Request counters. |
| `GET /api/size` | The drive's stored bytes and its plan's storage limit: `{"storageBytes", "storageLimit"}`. Any key that can read the drive may call it (session, agent, folder-scoped, read-only, member); tickets can't. Counts as one operation, like `GET /api/usage`, and is answered over the monthly limit up to the same daily allowance. The mount uses it for the size `df` shows. |

## Connecting agents

The same drive is reachable four ways.

### MCP (Claude, Cursor and other MCP clients)

The remote MCP server uses Streamable HTTP and is stateless. Its address is:

```
https://mcp.remotessd.com/mcp
https://<mcp service>/mcp              # your own deployment (see "Running your own MCP server")
```

There are two ways to sign in, and both reach the same drive with the same tools:

- **OAuth sign-in**, for claude.ai connectors and any MCP client that supports MCP authorization. You add the URL, the client opens a remoteSSD page in your browser, you sign in with the email link, and you choose what the app may reach.
- **An agent key** in the `Authorization: Bearer rssd_...` header, for Claude Code, Cursor, scripts and anything that can't open a browser. Make the key with `POST /api/keys`.

#### Connect a generic MCP client

Everything a client needs, in one place:

| | |
| --- | --- |
| Endpoint | `https://mcp.remotessd.com/mcp` |
| Transport | Streamable HTTP, stateless (no session id). `POST` JSON-RPC with `Accept: application/json, text/event-stream`; answers are plain JSON. |
| Auth, option 1 | OAuth 2.1 with discovery: the first request without a token gets `401` and `WWW-Authenticate: Bearer resource_metadata="…"`. Follow it (see "Endpoints and standards" below). The person signs in by email in a browser and chooses the folder and read-only setting. |
| Auth, option 2 | `Authorization: Bearer rssd_...` with an agent key made in the web app (Agent keys, New key) or with `POST /api/keys`. |
| Where the credential may be sent | An agent key only to `mcp.remotessd.com` (MCP) and `app.remotessd.com` (HTTP API). OAuth tokens only to `mcp.remotessd.com`. No other host ever asks for them. |
| Tools | The 16 tools listed under [Tools](#tools). `whoami` checks the credential without touching files. |

**Checking a connection.** Call `initialize`, then `tools/list`, then the `whoami` tool. `whoami` answers with the drive and what the key allows, and nothing else:

```json
{"drive":"3f9a1c0b7e5d2a4c6b8e","folder":"/","read_only":false,"expires":null}
```

`folder` is `"/"` for the whole drive, `read_only` is `true` when writes are refused, and `expires` is an ISO 8601 time or `null`. If `whoami` works but a file tool fails, the credential is fine and the problem is the path, the key's folder or read-only setting, or the drive's limits. The HTTP API has the same check, `GET https://app.remotessd.com/api/me`, which answers `{"drive": "...", "key": {"id", "kind", "name", "folder", "readOnly", "expires", "revoked", "created", "active"}}` (`expires` in milliseconds since 1970 or `null`).

With curl, the whole check (an agent key in `$REMOTESSD_KEY`):

```sh
H=(-H "Authorization: Bearer $REMOTESSD_KEY" -H 'content-type: application/json' -H 'accept: application/json, text/event-stream')
curl -sS https://mcp.remotessd.com/mcp "${H[@]}" \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"check","version":"1"}}}'
curl -sS https://mcp.remotessd.com/mcp "${H[@]}" \
  -d '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"whoami","arguments":{}}}'
```

The second answer is `{"result":{"content":[{"type":"text","text":"{\"drive\":\"…\",\"folder\":\"/\",\"read_only\":false,\"expires\":null}"}]},"jsonrpc":"2.0","id":2}`.

**Errors.** When the endpoint refuses a request (before any tool runs, so `initialize` and `tools/list` too), the body is a JSON-RPC error whose `data` says why:

```json
{"jsonrpc":"2.0","id":null,"error":{"code":-32001,"message":"remoteSSD key refused: key expired",
 "data":{"reason":"expired_key","status":401,"request_id":"8f1c2a9b7d3e4f50-SJC","docs":"https://remotessd.com/agents/connect#troubleshooting"}}}
```

| HTTP | `reason` | Meaning and what to do |
| --- | --- | --- |
| 401 | `missing_credentials` | No `Authorization` header. Sign in with OAuth or send an agent key. |
| 401 | `invalid_key` | The token or key is wrong, unknown or malformed. Check it was copied whole. |
| 401 | `revoked_key` | The key was turned off. Ask the person for a new one, or connect again with OAuth. |
| 401 | `expired_key` | The key's expiry passed. Ask the person for a new one. |
| 403 | `insufficient_scope` | The token doesn't allow this. |
| 429 | `rate_limited` | Too many requests. Wait for `Retry-After` seconds when present, then retry once. |
| 429 | `quota_exceeded` | The drive's monthly operation limit (`EQUOTA`) is used up. Retrying won't help; the owner can upgrade. |
| 503 | `unavailable` | The drive could not be reached. Retry with backoff. |

Every 401 keeps the `WWW-Authenticate` challenge OAuth clients use for discovery. `request_id` is also sent as the `X-Request-Id` header; quote it when you contact support. File-level refusals (a path outside the key's folder, a write with a read-only key, `EQUOTA` during a call) come back as tool results with `isError: true` and a sentence that names the errno.

#### Tested clients

Run from a Linux host on 2026-12-02: `initialize`, `tools/list` and `whoami` with a valid agent key, then the same with an unknown, a turned-off and no key (each must answer `401` with the `reason` above). Also `initialize` against `https://mcp.remotessd.com/mcp` with an unknown key, which must answer `401`.

| Client | Full check | mcp.remotessd.com |
| --- | --- | --- |
| curl 7.81 | Passes | `401` |
| Node 22 `fetch` | Passes | `401` |
| MCP TypeScript SDK 1.32 (`StreamableHTTPClientTransport`) | Passes | `401` |
| Python 3.12 `requests` 2.34 | Passes | `401` |
| Python `mcp` SDK 2.3 (`streamable_http_client`) | Passes | `401` |
| Python 3.12 `urllib` | Passes | `401` |

#### Troubleshooting

- **`403` with `error code: 1010`.** The response comes from Cloudflare, the network edge, not from remoteSSD: the edge refused the HTTP client before the request reached the drive. It shouldn't happen, since no client signature is blocked on purpose. Contact support@remotessd.com with the time, the client and the Cloudflare Ray ID.
- **`401`.** Read `error.data.reason`: `missing_credentials`, `invalid_key`, `revoked_key` or `expired_key` (see the table above). OAuth clients sign in again on their own.
- **`429`.** `rate_limited`: wait `Retry-After` seconds, then retry once. `quota_exceeded` (`EQUOTA`): the monthly operation limit is used up; retrying won't help until the next month or an upgrade.
- **A file tool fails but `whoami` works.** The path is outside the key's folder (`EACCES`), the key is read-only (`EROFS`), or the drive is over its limit (`EQUOTA`).
- Service status: https://status.remotessd.com. Support: support@remotessd.com, with the `request_id`.

#### Add remoteSSD to claude.ai

remoteSSD is in Claude's connector directory: open [claude.ai/directory/remotessd](https://claude.ai/directory/remotessd) and connect it, then sign in and choose the access as in steps 3 to 5. To add it by hand as a custom connector instead:

1. In claude.ai, open Settings, then Connectors, and choose "Add custom connector". On a Team or Enterprise plan an owner adds it under the organization's connector settings first.
2. Name it `remoteSSD` and paste the URL, `https://mcp.remotessd.com/mcp`. Leave the OAuth client ID and secret empty: claude.ai registers itself.
3. Click Connect. A remoteSSD page opens. Enter your email and open the link we send you, in the same browser.
4. On the consent page choose the access:
   - the whole drive, or only one folder (type its path, for example `/projects/site`);
   - read and change files, or only read them.
5. Click Allow. You're sent back to claude.ai and the remoteSSD tools are available in chats.

#### Add remoteSSD to Claude Code

With OAuth sign-in (a browser opens once):

```
claude mcp add --transport http remotessd https://mcp.remotessd.com/mcp
```

Then run `/mcp` in Claude Code, pick `remotessd` and choose Authenticate.

With an agent key instead (no browser, good for servers and CI):

```
claude mcp add --transport http remotessd https://mcp.remotessd.com/mcp --header "Authorization: Bearer rssd_..."
```

#### Add remoteSSD to Cursor

In `~/.cursor/mcp.json` (all projects) or `.cursor/mcp.json` (one project):

```json
{ "mcpServers": { "remotessd": { "url": "https://mcp.remotessd.com/mcp" } } }
```

Cursor shows a "Needs login" button next to the server, which starts the same OAuth sign-in. To use an agent key instead, add `"headers": { "Authorization": "Bearer rssd_..." }` next to `"url"`. Don't commit a project `mcp.json` that holds a key.

#### What OAuth sign-in creates, and how to cut it off

Allowing an app creates an ordinary agent key, named `MCP: <the app's name>`, with the folder and read-only setting you chose. It shows up in `GET /api/keys` like any other key.

- Turning the key off (`POST /api/keys/<id>/revoke`) cuts the app off at once. Its next request gets `401 invalid_token`, and its refresh token is refused too, so it can't get a new access token. To use it again, connect it again.
- An access token lasts 1 hour. The app renews it with its refresh token, which works only while the key is on. A connection unused for 30 days has to sign in again.
- Connecting the same app again (same registration) replaces its earlier connection, and the earlier key is turned off.
- The key itself never leaves the server. It is stored encrypted inside the OAuth grant, and the app only ever holds OAuth tokens.
- Denying on the consent page creates no key. The short sign-in session behind the consent page (15 minutes) is ended as soon as you allow or deny.
- The emailed link only works in the browser that started connecting, so a link sent to you by someone else's connection attempt can't connect their app to your drive.

#### Endpoints and standards (for client authors)

The server follows the MCP authorization spec, revision 2026-07-28, using Cloudflare's `@cloudflare/workers-oauth-provider` (1.4.0):

| What | Where |
| --- | --- |
| Protected resource metadata (RFC 9728) | `GET /.well-known/oauth-protected-resource/mcp` |
| Authorization server metadata (RFC 8414) | `GET /.well-known/oauth-authorization-server` |
| Dynamic client registration (RFC 7591) | `POST /oauth/register` |
| Client ID Metadata Documents | accepted: an `https://` client_id with a path |
| Authorization (OAuth 2.1 code flow, PKCE S256 required for public clients) | `GET /authorize` |
| Token, refresh and revocation (RFC 7009) | `POST /oauth/token` |

- A request to `/mcp` without a valid token gets `401` with `WWW-Authenticate: Bearer resource_metadata="…"`, which is where a client starts discovery.
- Tokens are bound to the resource `https://<host>/mcp` (RFC 8707). The authorization response includes `iss` (RFC 9207).
- Scopes are `drive:read` and `drive:write`. The consent page decides them: a read-only grant gets `drive:read` only. The drive enforces the key's folder and read-only setting on every call, whatever the scopes.
- Agent keys sent as `Authorization: Bearer rssd_...` are remoteSSD's own credentials, checked by the same drive that issued them. Only OAuth tokens and these keys are accepted.

#### Running your own MCP server

The MCP server needs a stable hostname of its own, because the OAuth issuer and the token audience are its URL. In `mcp/wrangler.jsonc`:

1. Set the custom domain: `"routes": [{ "pattern": "mcp.example.com", "custom_domain": true }]`. Wrangler then creates the DNS record and certificate.
2. Set the Worker variable `PUBLIC_URL` to `https://mcp.example.com`, and its service binding `DRIVE` to your drive Worker with `"entrypoint": "McpBinding"` (so the drive Worker knows the browser's IP for its sign-up limits). If the drive Worker has Turnstile on, set `TURNSTILE_SITEKEY` to the same sitekey and add `mcp.example.com` to the widget's hostnames.
3. On the drive Worker, set `SIGNIN_ORIGINS` to `https://mcp.example.com`. The drive only emails sign-in links that open pages on the origins listed there.
4. Create the KV namespace for `OAUTH_KV` (tokens, grants and client registrations; secrets are stored only as hashes).

Changing the hostname later signs every connected app out, because their tokens are bound to the old URL.

#### Tools

| Tool | What it does |
| --- | --- |
| `whoami` | Reports the drive id, the key's folder, read-only flag and expiry. Touches no files. Read-only. |
| `list_files` | Lists a folder. |
| `read_file` | Returns the text with its version. Binary comes back as base64. Takes `offset`/`length` and returns up to 256 KB per call. |
| `write_file` | Saves; the last save wins. |
| `safe_write_file` | Saves only if the file is still at `expected_version`. |
| `upload_link` | `{path, if_version?, size_bytes?}`. A one-time upload URL and a curl command, for binary or large files of any size (over 90 MB the answer gives a split, curl and sha256sum recipe). For a whole folder, upload one .zip or .tar.gz and call `extract_archive`. See `POST /api/upload-links`. |
| `download_link` | `{path}`. A download URL and a curl command for reading a big or binary file. See `POST /api/links`. |
| `move` | Moves or renames a file or folder. |
| `delete` | Deletes a file or an empty folder. |
| `make_folder` | Creates a folder with its parents. |
| `search` | Searches names and UTF-8 text by keyword or regex. Returns matching lines and continuation cursors. |
| `list_versions` | Lists a file's saved versions (kept 30 days), newest first, with vid, version, time, size, who saved it and how (merge, restore, deleted). Read-only. |
| `read_version` | Reads an old version by `vid` or `version`; answers like `read_file`. Read-only. |
| `restore_version` | Makes an old version (by `vid`) current again as a new version; also brings back a deleted file. Optional `expected_version`. |
| `undelete_file` | Brings back a deleted file with its last content. Fails if a file is there now. |
| `list_deleted` | Lists files deleted in the last 30 days under a folder. Read-only. |
| `empty_deleted` | Permanently removes the history of deleted files at a path (or `/` for all), freeing their storage now. Can't be undone. |
| `clone_repository` | Clones a Git repository into a folder of the drive, on the server (see "clone" above). Waits up to about 50 seconds, then reports the job. |
| `extract_archive` | `{path, to, merge?, delete_archive?}`. Unpacks a .zip, .tar or .tar.gz of the drive into a folder, on the server (see "extract" above): pack a folder, upload the one file with `upload_link`, then call this. Waits up to about 50 seconds, then reports the job. |
| `clone_status` | Reports a clone or extract job, or lists recent ones. Read-only. |

The tool descriptions tell the model the safe-write retry loop. A conflict answer says exactly what to do next. Writes through MCP are limited to 10 MB. Each tool call is one drive request, except `make_folder`, which makes one per path level, and `delete` on a folder, which makes two.

### CLI: `remotessd`

```
node cli/remotessd.mjs login --url https://<drive service> --drive main   # paste the key when asked (or pipe it in); saved to ~/.config/remotessd/config.json (0600)
remotessd ls -l /docs
remotessd cp ./video.mp4 :/media/video.mp4      # drive paths in cp start with ':'; big files are cut into chunks by content and only the chunks the drive lacks go up, 4 at a time
remotessd cp :/media/video.mp4 ./copy.mp4
remotessd cp -r ./photos :/media                # a whole folder tree (-R too); an existing :/media gets :/media/photos. -v prints a line per file
remotessd cp -r :/media/photos ./backup
remotessd cat -v /shared/todo.md > todo.md 2> ver   # "version N" on stderr
remotessd put /shared/todo.md todo.md --if-unchanged "$(cut -d' ' -f2 ver)"   # exit 4: changed since; read again
remotessd versions /shared/todo.md               # table: VID, VERSION, SAVED, SIZE, BY, HOW (merge/restore/deleted); --json for all fields
remotessd cat --version 3 /shared/todo.md        # an old version; or --vid V with a vid from `versions`
remotessd revert /shared/todo.md 42              # vid 42's content becomes a new version; --if-unchanged V makes it safe
remotessd deleted /shared                        # files deleted in the last 30 days under /shared
remotessd undelete /shared/old.md                # exit 4 if a file is there now, 3 if there is nothing to bring back
remotessd empty-deleted /shared                  # delete that folder's recently deleted files for good, freeing storage now (/ = whole drive)
remotessd restore --at 2026-12-01T09:30:00Z      # whole drive back to that time (session key only); prints the --undo command
remotessd clone https://github.com/owner/repo /src/repo   # server-side clone; waits with progress (--no-wait, --ref, --depth, --token-stdin)
```

Run `remotessd help` for every command. Exit codes:

| Code | Meaning |
| --- | --- |
| 0 | OK |
| 1 | Other error |
| 2 | Bad usage or not logged in |
| 3 | Not found (also `search` with no results) |
| 4 | Conflict: safe write refused, already exists, or folder not empty |
| 5 | Key refused |
| 6 | Network or server error |
| 7 | Request limit reached |

`REMOTESSD_URL`, `REMOTESSD_DRIVE` and `REMOTESSD_KEY` override the saved login. Without them or a login, the URL is `https://app.remotessd.com` and the drive is `-` (the key's own drive). The CLI is published on npm as `remotessd`; it needs Node 20 or later (`watch` needs 22) and has no dependencies. Node was chosen because it has no dependencies to install, shares its language and request code with the Worker and the MCP server, and installs anywhere with `npx remotessd`. A single-binary Go build is the alternative if machines without Node matter.

### Python SDK: `remotessd`

```python
from remotessd import Drive, Conflict
d = Drive(key="<key>")                                      # or REMOTESSD_KEY; url and drive as for the CLI
d.write("/notes.md", "hello\n")
text, v = d.read_text("/notes.md", with_version=True)
d.safe_write("/notes.md", text + "more\n", v)                # raises Conflict if someone saved first
d.append("/log.md", "one line\n")                            # safe-write loop with retries built in
d.upload("big.iso", "/isos/big.iso"); d.download("/isos/big.iso", "copy.iso")
d.search("TODO", path="/src"); d.move("/a", "/b"); d.mkdir("/x/y", parents=True); d.delete("/x", recursive=True)

h = d.versions("/notes.md")                                  # {"current", "versions": [{"vid", "version", "saved", ...}], "next"}
old = d.read_version("/notes.md", vid=h["versions"][0]["vid"])   # or version=N
d.revert("/notes.md", h["versions"][0]["vid"], if_version=h["current"]["version"])   # saved as a new version
for f in d.deleted("/docs"):                                 # deleted in the last 30 days: path, deletedAt, size, vid, version
    d.undelete(f["path"])                                    # Conflict if a file is there now
r = d.restore(at="2026-12-01T09:30:00Z")                    # whole drive (session key only); d.restore(bookmark=r["undo"]) undoes it
job = d.clone("https://github.com/owner/repo", "/src/repo")   # server-side clone; waits; job["files"], job["ms"]
```

`versions(path, limit=None, before=None)` returns one page of history; pass `before=h["next"]` for the next. `read_version` takes exactly one of `vid` and `version`, and raises `NotFound` for a version that isn't kept. `revert` and `undelete` return the file's new `Entry`.

`pip install remotessd`. `Drive()` reads `REMOTESSD_KEY`, `REMOTESSD_URL` (default `https://app.remotessd.com`) and `REMOTESSD_DRIVE` (default `-`, the key's own drive), like the CLI.

Errors are `NotFound`, `Conflict` (with `.current_version`), `AuthError`, `QuotaExceeded` and `ServerError`, all subclasses of `RemoteSSDError`. See `python/examples/agent_notes.py`.

## Web app and native shells

The web app (React, in `web/`) is served as static assets by the same Worker as `/api` and `/d`, so one deploy updates the browser app, the Electron desktop shell and the Capacitor phone shells. It keeps the session key in `localStorage` and sends it as `Authorization: Bearer`; no cookies are used.

| Request | What it does |
| --- | --- |
| `GET /api/mobile/compatibility` | Public, no cookies, CORS open (`*`). Returns `{"product":"remoteSSD","apiVersion":1,"ready":true,"build":"<id>"}`. A shell's connect screen calls it before pointing its web view at the origin. |
| `GET /api/version` | `{"build":"<id>","apiVersion":1}`. The build id comes from the deployed app's `build.json`. Open apps check it every 2 minutes and on focus, and reload when it changes (never during an upload). |
| `GET /api/config` | `{"apiUrl","mcpUrl","billing","turnstileSiteKey"}` for the Connect and sign-in screens; `billing` is false when Stripe isn't set up, and checkout and the portal then answer `503 EUNAVAIL`. `turnstileSiteKey` is null when the Turnstile check is off. |
| `POST /api/auth/request {"email","captcha"?}` | Emails a one-time sign-in link (15 minutes): `{"ok":true,"expiresIn":900}`. `captcha` is a Turnstile token; it is required (and checked) only for an address that has no account yet, when the deployment has Turnstile on: without a passing one the answer is `400 ECAPTCHA`. Refusals: `429 ERATE` (per-address, per-network and hourly sign-up limits, docs/operations.md "Sign-up limits"), `503 EUNAVAIL` when email can't be sent right now or the human check can't run, `503 EBUSY` when the service is momentarily overloaded; each carries `retry_after` (seconds) and `Retry-After`. |
| `POST /api/watch-ticket` | Any session or agent key. A one-time ticket for opening the change feed, valid 60 seconds: `{"ticket","expires"}`. See [watch](#watch-the-change-feed). |
| `GET /api/keys[?limit=&offset=]` | Session only. The drive's keys, oldest first, at most 1,000 a page: `{"keys":[...],"next"}`; pass `next` as `offset` for the next page. A revoked or expired key stays listed for a day, then its row is deleted. Only active keys count toward the limit of 1,000. |
| `POST /api/links {"path"}` | Session or agent key (an agent key only for a path inside its folder). A download link for one file: `{"url","expires"}`. The URL carries a ticket (`/d/-/read?path=...&dl=1&ticket=...`), not a key: it reads the current version of that one file, as often as needed, within 5 minutes (so a resumed Range download works), while the session that asked for it is still signed in, and answers with `Content-Disposition: attachment`. The ticket works nowhere else (not as a key, not for another file), is stored only as a hash, and doesn't appear in `GET /api/keys`. Download links from before tickets carried `&key=`; `read?key=` is still accepted for a transition period but is deprecated. |
| `POST /api/upload-links {"path", "ifVersion"?}` | Session or agent key. An upload link for one path: `{"url","path","drive","expires"}`. The URL (`/d/-/upload?ticket=...`) is not a key. One `PUT` (or `POST`) with the raw bytes writes exactly `path`, once, within 15 minutes, as the key that asked for it, so the key's folder and read-only limits (a read-only key gets `403 EROFS`; a path outside the folder `403 EACCES`), versions, quota, billing, the change feed and the encrypted-drive rules are those of `write`. The answer is `{"path","version","size",...}`. `ifVersion` makes it a safe write (`409 ECONFLICT` or `EEXIST`, nothing written). The ticket works nowhere else, is stored only as a hash and doesn't appear in `GET /api/keys`. One request carries up to about 100 MB; for a bigger file use the chunked form: `PUT <url>&op=chunk` with each chunk (up to 4 MB; the ticket stays valid and each chunk restarts its 15 minutes), then `POST <url>&op=commit` with the chunk list, as in "Chunked upload for big files". The commit writes the ticket's path and spends it. The MCP tool `upload_link` returns the URL and a ready curl command. |
| `GET /signin?token=` | The page the emailed sign-in link opens (`LINK_BASE`). It signs in with `POST /api/auth/verify` and lands in the app. |
| `POST /api/account/delete-link` | Session only. Emails the account's address a one-time link (15 minutes) to confirm deleting the account: `{"ok":true,"expiresIn":900}`. The link is a sign-in link (`/signin?token=…&then=delete`) that signs in afresh and opens the web app's delete dialog. It shares the limit of 5 sign-in links per address an hour. |
| `DELETE /api/account {"confirm"}` | Session only. Deletes the account and all its data (see below). `confirm` must be the account's email address (case and surrounding spaces don't matter). |

### Team members and drive switching

All with a signed-in session (`Authorization: Bearer <session>`):

- `GET /api/members` (owner only) returns `{plan, seats, room, owner, members: [{email, added, active}]}`. `room` is seats - 1; members past it have `active: false` and can't sign in to the drive.
- `POST /api/members {"email"}` (owner, Team plan) adds a member and emails them an invitation. 409 `ESEATS` when every seat is used, 409 `EEXIST` for someone already added.
- `POST /api/members/request {"emails": [..] or "a@x.com, b@y.com"}` with the owner's whole-drive, read-write agent key (or session) asks to add up to 100 people. Nobody is added: it returns `{request_id, confirm_url, emails, invalid, already_members, seats_free, expires_in}`, and the owner opens `confirm_url` (the web app's `/members?confirm=<id>`), checks the list and confirms. Read-only, folder-limited and member keys get 403; 20 requests per drive an hour. The MCP tool `add_team_members` calls it.
- `GET /api/members/request/<id>` and `POST /api/members/request/<id> {"confirm": true|false}` (owner session) show and decide a request. Confirming adds the addresses in order while seats last and answers `{added, skipped: [{email, errno, reason}]}`. A request is used once and expires after 7 days (410 `EEXPIRED`).
- `DELETE /api/members/<email>` (owner) removes a member and turns off their sessions and agent keys in the drive.
- `GET /api/drives` returns `{current, email, role, drives: [{drive, owner, role, plan}]}`: the person's own drive, if any, and the team drives they belong to.
- `POST /api/drives/switch {"drive"}` signs in to another of those drives and ends the current session. It answers like a sign-in (`session`, `drive`, `account`).

A sign-in answer has `account.role` (`owner` or `member`, with `account.owner` for a member) and `drives`. Keys made in a member's session have `member` set to their email. Member sessions get 403 on `/api/billing*`, on account deletion and on whole-drive restore.

### Deleting an account

`DELETE /api/account` with `{"confirm": "<the account's email>"}` deletes the account for good. It needs a session key that was signed in within the last 10 minutes; an older session gets `403 ESTALE`, and the person then asks for a confirmation link with `POST /api/account/delete-link`, opens it (which signs in again) and repeats the request with the new session. Other refusals: `401` without a valid key, `403 EACCES` for an agent key, `400 EINVAL` when `confirm` doesn't match, `410 EGONE` once the account is being deleted.

On success it answers `202 {"drive","account","state":"deleting","stripeCustomer":"deleted"|"none"}` and, in this order:

1. If the account has a Stripe customer, deletes it in Stripe, which cancels any subscription at once. If Stripe fails, nothing is deleted (`502 EIO`) and the request can be repeated.
2. Turns off every session, agent key and download link, and closes the change feed. From then on the drive answers `410 EGONE`.
3. Deletes the account's rows (account, billing, sign-in links, agent sign-ups). Signing up again with the same address creates a new, empty account.
4. Erases the drive in the background: every stored chunk, the state of clone jobs, then the whole drive (files, history, keys, usage), usually within a minute.

In the web app it is Account → Delete account: type the account's email to confirm; if the sign-in is older than 10 minutes, the dialog offers to email the confirmation link. Operators run the same erasure with `POST /api/admin/accounts/delete` (docs/operations.md, "Deletion requests").

**Shell contract.** A shell adds `remoteSSD-Desktop/<version>` (Electron) or `remoteSSD-Mobile/<version>` (Capacitor) to its user agent; Capacitor is also detected by `window.Capacitor.isNativePlatform()`. Downloads, Stripe checkout and the billing portal are opened outside the web view: through `window.remoteSSDShell.openExternal(url)` if the shell exposes it (Electron preload), else Capacitor's Browser plugin, else `window.open`. Links to `/d/-/read?…&dl=1` are download links and belong in the system browser. The layout respects safe-area insets (`viewport-fit=cover`).

**Email.** `EMAIL_MODE=cloudflare` sends through Cloudflare Email Sending with the `send_email` binding `EMAIL` from `EMAIL_FROM` (`remoteSSD <signin@remotessd.com>`). Automated tests set the `TEST_KEY` secret and send it as `x-test-key` on `POST /api/auth/request`; the answer then carries `testLink` and no email is sent. `EMAIL_MODE=log` (dev) writes the link to the Worker log instead.

## Agent sign-up (`/join.txt` and `/api/join`)

Most people sign up through their agent: they paste `Read https://remotessd.com/join.txt and follow it.` into it. `join.txt` (source: `worker/src/join.txt`) tells the agent to ask only for the person's email and then run a device-style flow, so the agent never sees the emailed link. The app serves its own copy at `/join.txt` with `PUBLIC_URL` (or its own origin) as the API address; the website's copy is rendered with `sh worker/render-join-txt.sh` (production addresses).

| Request | Who | What it does |
| --- | --- | --- |
| `POST /api/join {"email","agent"}` | agent | Emails the person a link and a code. Returns `{"join_id","poll_secret","code","expires_in":900,"interval":5}`. `agent` is a plain name of up to 60 characters, no web addresses. 429 `ERATE` with `retry_after` after 5 requests an hour per email or 20 per IP, or, for an address with no account yet, 3 an hour per network (docs/operations.md, "Sign-up limits"). 503 `EUNAVAIL` with `retry_after` when email can't be sent right now. No Turnstile. |
| `POST /api/join/poll {"join_id","poll_secret"}` | agent | `{"status":"pending","interval","expires_in"}`, `{"status":"denied"}`, `{"status":"expired"}`, or once only `{"status":"approved","key","key_id","key_name","drive","folder","read_only","api_url","mcp_url","keys_url"}`. Afterwards `410 {"status":"used"}`. A wrong secret is `404 ENOENT`. |
| `GET /join?token=` | person | The approval page (web app). It signs in with `POST /api/join/open {"token"}` (creating the account and drive if new; the link works once), shows the agent's name and code, and offers the whole drive or one folder, read-write or read-only. |
| `GET /api/join/info?id=` and `POST /api/join/decide {"join_id","approve","folder","read_only"}` | person's session | Used by the approval page. Only a session of the account that owns the email can decide. |

- A request expires 15 minutes after `POST /api/join`, approved or not.
- Only SHA-256 hashes of the link token, the poll secret and the caller's IP are stored (D1 table `joins`, migration 0003).
- The key is made when the agent collects it, as an ordinary agent key named after the agent, so it shows in `GET /api/keys` and is turned off with `POST /api/keys/<id>/revoke`.
- These calls aren't counted as operations. The emails they send are limited: 5 an hour and 5 a day per address, and per network with the `EMAIL_RL` binding; emails to addresses with no account yet have tighter limits (docs/operations.md, "Sign-up limits").
- Tests: with the `TEST_KEY` secret in `x-test-key`, `POST /api/join` also returns `testLink` and sends no email. `web/test/join-e2e.mjs` plays both sides against a deployment.

---

Open source under [Apache 2.0](https://github.com/Public-Bytes/remotessd). A program of [Public Bytes](https://github.com/Public-Bytes).
