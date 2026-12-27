# Benchmarks

How fast the Linux mount (`remotessd-mount`) is on everyday developer work, measured on one ordinary
machine with a slow upload link. The numbers come from the scripts in `mount/test/`, so you can repeat
them against your own deployment.

Later sections give latency percentiles near and far, cold start, the operations everyday workloads
use, a 1 GiB edit and insert, pjdfstest results on Linux and macOS and the mount on a Mac, measured on
December 2, 2026.

Measured in December 2026 on the mount with its defaults: write-back on (a `close()` returns once the
file is in the local journal, uploads follow in the background), upload priority for lock files, and
version history with merging on the drive.

## Setup

| | |
| --- | --- |
| Client | 4-core Linux VM (Ubuntu 24.04, FUSE 3), 8 GB RAM, local SSD. The VM shares its host with other workloads; the host's 1-minute load average stayed between 2.5 and 16 during the runs, so CPU-bound steps are somewhat slower than on an idle machine. |
| Upload | ~3.8 Mbps to Cloudflare (50 MB of random data in 4 MB pieces: 114 s with one connection, 108 s with four) |
| Download | ~26 Mbps on one connection, ~70 Mbps on four (the same 50 MB) |
| Network round trip | ~20–30 ms TCP handshake to the nearest Cloudflare location |
| Drive near the client | The drive's Durable Object runs in the same region as the client. One request through the Worker on a kept-alive connection: 76 ms p50 (stat), 76 ms p50 (small write) |
| Drive on another continent | Durable Object placed with `locationHint: "weur"`, client in North America: 205 ms p50 (stat), 210 ms p50 (small write) |

The near drive was created by its first request from the client, which is how a real drive gets placed
near its owner. The drive service ran on `workers.dev` with the dev configuration
(`worker/wrangler.dev.jsonc`); each benchmark run used a new, empty drive.

## Method

- `mount/test/bench.sh mount` starts a mount with an empty cache and runs, in order: a shallow clone
  of the TypeScript repository (`git clone --depth 1`, about 75k files once `node_modules` exists),
  `npm install --ignore-scripts` into an empty `node_modules`, the same install again, `git status`,
  then remounts with an empty cache and runs `grep -r --include=*.ts -l "export function" .` twice
  (cold, then warm).
- For each step it records:
  - **finish**: when the command returned. This is what you wait for at the keyboard.
  - **uploaded**: when everything the step wrote was also on the drive (`remotessd-mount -sync`),
    counted from the start of the step. Until then another computer may not see all of it yet, and
    losing this computer would lose what's still pending (a crash or power cut does not; the journal
    is on disk).
  - **requests** and **bytes** the mount sent, from its stats endpoint. Bytes are request and
    response bodies after gzip.
- `bench.sh local` runs the same steps in a folder on the local disk.
- Mount results are the median of 3 runs. `UV_THREADPOOL_SIZE` was left at Node's default (4).
- Other measurements: `visibility.py` (a small save on one mount read back on a second mount of the
  same drive), a 1 GiB `cp` into the mount, single 64 KiB reads at random offsets of a large file
  from a just-started mount with an empty cache, stat, list and small-file read times on a
  just-started mount, and the first request to a drive that has been idle.

## Results: a drive near the client

### Developer workload (`bench.sh`)

#### Current mount

One run of the current mount and one of the previous version, back to back on the same client, each
on a new drive near the client. The client VM was shared with other work; its 1-minute load average
before each step was 3 to 6 (25 before the current mount's clone), and the clone itself pushes it to
75–170 while git's 32 checkout workers wait on the mount.

| Step | Previous mount: finish | Current mount: finish | Current mount: fully uploaded | Requests | Sent (after gzip) |
| --- | --- | --- | --- | --- | --- |
| `git clone --depth 1` TypeScript | 174 s | 78 s | 209 s | 2,975 | 89 MB |
| `npm install`, empty `node_modules` | 10.8 s | 10.0 s | 309 s | 1,803 | 146 MB |
| `npm install` again | 1.4 s | 1.5 s | 38 s | 131 | 16 MB |
| `git status` | 18.4 s | 3.5 s | 3.6 s | 6 | 0.8 MB |
| `grep -r`, empty cache | 123 s | 113 s | – | 1,890 | 161 MB received |
| `grep -r` again | 1.6 s | 1.5 s | – | 0 | 0 |
| `git status` after a remount, warm cache | 92 s | 12 s | – | 271 | – |
| the same, again | 1.6 s | 0.8 s | – | – | – |
| `git status` after a remount, empty cache | 21 s † | 12 s | – | 305 | – |
| the same, again | 0.9 s | 0.8 s | – | – | – |

† The previous mount had already rewritten the index in the warm-cache step before, so this step did
not have to.

What changed:

- **The clone finishes more than twice as fast.** The checkout no longer waits for the pack to upload
  (git rewrites `HEAD` between fetching and checking out, and the new `HEAD.lock` used to wait for the
  pack), and the time the mount spends on each file's `close()` fell from 9.8 ms to 1.7 ms on average
  (see below). Most of what is left is git's `index.lock`: its content (3 MB) must be on the drive
  before `close()` returns, and it shared the 3.8 Mbps link with the clone's upload backlog. That one
  close took 55 s. The mount now holds back background uploads while such an upload runs: in two
  clones back to back after the run above, without and with that change, the clone finished in 64 s
  and 52 s, and the longest close took 45 s and 21 s.
- **`git status` reads only attributes.** The mount reports the same inode number, modification time
  and change time (`ctime`) for a file before and after it is uploaded and after a restart, so git no
  longer re-reads every tracked file and rewrites its 3 MB index the first time. After a remount it
  fetches the listings of the whole repository in a few large requests (about 12 s for 3,300 folders
  here) and rewrites nothing.

Time the mount spent per FUSE request during the clone (average; from `bench-<tag>-clone-stats.json`):

| Request | Count | Previous mount | Current mount |
| --- | --- | --- | --- |
| `flush` (the `close()` of a written file) | 70,077 | 9.8 ms | 1.7 ms |
| `create` | 69,763 | 1.3 ms | 0.08 ms |
| `rename` | 19 | 5.2 ms | 0.6 ms |
| `getattr` | ~150,000 | 0.03 ms | 0.03 ms |
| `lookup` | ~143,000 | 0.01 ms | 0.01 ms |

The previous mount's `close()` waited behind its uploader, which rescanned the whole upload queue
(tens of thousands of records) every few milliseconds while holding the journal lock, and behind
journal compaction, which rewrote the whole backlog every 64 MB of log. They took about 40% and
20% of the mount's CPU during the clone. Small files being written are now also kept in memory instead of
a temporary file each.

#### First measurement

Median of 3 runs of the previous mount, each on a new drive, and one run on the local disk.

| Step | Local disk | Mount: finish | Mount: fully uploaded | Requests | Sent (after gzip) |
| --- | --- | --- | --- | --- | --- |
| `git clone --depth 1` TypeScript | 9.1 s | 161 s | 209 s | 2,434 | 86 MB |
| `npm install`, empty `node_modules` | 5.7 s | 11.2 s | 311 s | 2,098 | 146 MB |
| `npm install` again | 2.4 s | 1.3 s | 37 s | 130 | 16 MB |
| `git status` | 0.6 s | 17.7 s | 17.8 s | 12 | 3 MB |
| `grep -r`, empty cache | 0.3 s * | 121 s | – | 1,889 | 159 MB received |
| `grep -r` again | 0.3 s | 1.6 s | – | 0 | 0 |

The three runs: clone finish 155 / 161 / 251 s, npm install 11.0 / 11.2 / 11.8 s, fully uploaded
209–298 s and 310–312 s, `git status` 17.0 / 17.7 / 58.4 s, cold grep 111–136 s, warm grep 1.6–1.7 s.

\* The local disk's "cold" grep reads from the page cache; the VM can't drop it.

What the numbers say:

- **Finish times are set by the work, not the link.** With write-back, `npm install` returns in about
  twice the local time even though it writes 146 MB over a 3.8 Mbps link.
- **The clone was the step furthest from local speed** (155–251 s against 9 s); see above for what
  changed.
- **Fully uploaded times are set by the upload link.** Bytes sent divided by 3.8 Mbps predicts them
  closely: 185 s for the clone (measured 209 s, because uploading starts some seconds into it), 311 s
  for `npm install` (measured 311 s), 35 s for the second install (measured 36–37 s).
- **`git status` was slow the first time after the files reached the drive** (17–58 s; 189 s after a
  remount with an empty cache), because the attributes git saved in its index no longer matched what
  the mount reported. The current mount keeps them; see above.
- **Cold reads** are limited by download bandwidth and request round trips: the cold grep fetched
  159 MB in 1,889 requests. Once cached, grep runs from the local cache with no requests.

### Projected fully-uploaded times on faster links

Bytes on the wire (bodies after gzip plus about 0.7 KB of headers per request) divided by the upload
speed. This is a lower bound: it assumes the link is the only limit. The step's finish time does not
change.

| Step | On the wire | 3.8 Mbps (computed) | 3.8 Mbps (measured) | 50 Mbps | 200 Mbps |
| --- | --- | --- | --- | --- | --- |
| clone | 88 MB | 185 s | 209 s | 14 s (finish: 161 s) | 3.5 s (finish: 161 s) |
| npm install, empty | 148 MB | 311 s | 311 s | 24 s | 6 s (finish: 11 s) |
| npm install again | 16.5 MB | 35 s | 37 s | 2.6 s | 0.7 s |
| git status | 3 MB | 6 s | 18 s (finish) | 0.5 s | 0.1 s |

Uploading runs while the command is still working, so on a 50 Mbps link the clone would be fully
uploaded a few seconds after it finishes and `npm install` about 24 s after it starts; at 200 Mbps
both would be uploaded within seconds of finishing. At that point the ~2,000 requests and their round
trips (8 batch requests and separate chunk uploads in flight) may become the limit instead; this run
could not measure that.

### Node's thread pool

Node runs file system calls on a pool of 4 threads by default. With write-back, a bigger pool makes
no real difference. One clean `npm install` each, from the benchmark's `package.json` and lock file
in an empty folder on a new drive (this writes 78 MB rather than the 146 MB of the install inside the
cloned repository):

| `UV_THREADPOOL_SIZE` | Finish | Fully uploaded | Requests |
| --- | --- | --- | --- |
| default (4) | 5.7 s | 167 s | 587 |
| 16 | 5.3 s | 165 s | 592 |

### Other measurements

| Measurement | Result |
| --- | --- |
| A small save on one mount, read on a second mount of the same drive (40 saves, no backlog) | p50 232 ms, p90 313 ms, max 1.1 s |
| First `stat` of a file in a folder not visited yet, just-started mount | p50 65 ms, p95 129 ms |
| First listing of a folder not visited yet | p50 61 ms, p95 82 ms |
| First read of a small file (its folder already listed) | 0.1 ms: small files' contents come with the folder listing |
| `stat` / listing again, cached | under 0.1 ms, no request |
| Open plus one 64 KiB read at a random offset of a large file, on a mount started a second before with an empty cache (20 samples, a new mount each) | First measurement: 100 MB file in ~1.2 MB chunks (as the mount writes them): p50 885 ms, p95 1.3 s. 256 MiB file in 4 MiB chunks: p50 1.17 s, p95 2.3 s |
| The same read, current mount (only the 128 KiB blocks around the offset are fetched) | 40 MB file in ~1.2 MB chunks, written through the mount: p50 420 ms, p95 2.5 s; 466 ms and 1.1 s in a second run while the upload link was busy. The previous mount on the same file and day: p50 735 ms, p95 1.1 s |
| `cp` of a 1 GiB file (random data) into the mount | `cp` returned after 10.3 s. Upload ran at 3.5 Mbps (110 MB in the first 250 s), so fully uploaded after about 41 minutes on this link; about 3 minutes at 50 Mbps and 45 s at 200 Mbps |
| First `stat` on a drive idle for 29 minutes (its Durable Object asleep), new connection to an already-open edge | 329 ms, then 50–75 ms |

Helpers for the timings above: `visibility.py` for saves, small Python timers for stat, list and
reads, and `curl` / Python against the drive API for the request round trips.

## Results: a drive near the client and one on another continent

The same client against a drive whose Durable Object runs on another continent: a teammate sharing
a drive that was created near someone else. File contents travel between the client and R2 through
the nearest Cloudflare location either way; what the distance adds is the round trip for every
metadata request and commit.

| Measurement | Drive near the client | Drive on another continent |
| --- | --- | --- |
| Request round trip through the Worker (stat, kept-alive connection) | 76 ms p50 | 205 ms p50 |
| Small write through the API (commit) | 76 ms p50 | 210 ms p50 |
| First `stat` in an unvisited folder, just-started mount | 65 ms p50, 129 ms p95 | 188 ms p50, 263 ms p95 |
| First listing of an unvisited folder | 61 ms p50 | 192 ms p50 |
| First read of a small file (folder listed) | 0.1 ms | 0.1 ms |
| Small save visible on a second mount | 232 ms p50, 313 ms p90 | 605 ms p50, 681 ms p90 |
| `git clone --depth 1`: finish / fully uploaded | 161 s / 209 s | 172 s / 231 s |
| `npm install`, empty: finish / fully uploaded | 11.2 s / 311 s | 11.2 s / 328 s |
| `npm install` again: finish / fully uploaded | 1.3 s / 37 s | 1.3 s / 37 s |
| `git status` | 17.7 s | 18.1 s |
| `grep -r`, empty cache | 121 s | 281 s |
| `grep -r` again | 1.6 s | 1.6 s |

The near column is the median of 3 runs; the far column is one run.

What the distance changes:

- **Writes barely notice it.** With write-back, a command's finish time doesn't wait for the drive,
  and uploads are dominated by this client's slow upload link: the far drive finished uploading the
  clone and `npm install` 5–10% later.
- **Things that wait for the drive take about 2.3–3 times longer**: a first `stat` or listing, a
  save becoming visible to the other computer, and a cold `grep` (about 1,900 requests, many of them
  made one after another).
- **Anything cached is the same speed.**

## Caveats

- One client, one location, one upload speed. The upload link (3.8 Mbps) is slower than most
  office and home fibre connections, which is why the fully-uploaded times are long; see the
  projection table.
- The VM shared its host with other workloads (1-minute load 2.5 to 16 during the runs). The
  slowest clone (251 s) and `git status` (58 s) were each in a single run and are left out by the
  median.
- The clone includes downloading the repository from GitHub, which varies from run to run.
- Durable Object placement is decided by Cloudflare. The near drives were created from the client and
  ran in the client's region; the far drive was placed with a location hint and confirmed with the
  drive's `where` operation.
- The files for the random-read test were uploaded through the drive API, not through the mount: the
  100 MB file with the drive's own chunker (the same one the mount uses, chunks of about 1 MB), the
  256 MiB file in fixed 4 MiB chunks. The previous mount fetched the whole chunk that holds the
  offset, so its time grew with the chunk size and fell with download speed (about 26 Mbps per
  connection here). Both measurements time the read with the same script, right after the file is
  opened on a mount that had just started.
- The 1 GiB upload was stopped after 250 s; its fully-uploaded time is computed from the measured
  upload rate.
- A ranged read of a chunk takes R2 about 200–400 ms to start answering from this client (measured
  with `curl` through the drive's `chunk` API), so a cold random read can't get much below that with
  this design; the current mount no longer adds the transfer of the rest of the chunk.
- Requests and bytes are counted by the mount itself. A step's count includes background work that
  ran during it, such as read-ahead.

## Reproducing

```sh
(cd mount && go build -o remotessd-mount .)
export DRIVE_URL=https://<your drive worker> DRIVE_KEY=<dev key> DRIVE=<an empty test drive>
export MOUNT_A=/mnt/rssd-a WORK=/tmp/rssd-bench
mount/test/bench.sh mount run1     # then run2, run3 on new drives
mount/test/bench.sh local
python3 mount/test/visibility.py "$MOUNT_A/vis" "$MOUNT_B/vis" 40   # with both mounts up (mount/test/mounts.sh up)
```

Results are appended to `$WORK/bench.txt`, one line per step.

## Latency percentiles: a drive near the client and one on another continent

1,000 of each request with nothing cached, from the Linux client described in [Setup](#setup), to a drive
near it (its Durable Object ran in Los Angeles) and to a drive on another continent (placed with
`locationHint: "weur"`; it ran in Marseille). Measured December 2, 2026 with `mount/test/latency.py`.
The client VM was shared with other work during the runs (1-minute load average 3 to 10).

Through the mount: a new mount with an empty cache and tree read-ahead off (`-tree-max 0`), so every
first look at a folder is its own request. With read-ahead on (the default), a mount fetches the
listings of a whole tree in a few large requests the first time it looks at it, and most first stats and
listings are then answered from its cache.

| Through the mount, not cached | Near: p50 | p95 | p99 | Far: p50 | p95 | p99 |
| --- | --- | --- | --- | --- | --- | --- |
| stat | 58 ms | 96 ms | 130 ms | 197 ms | 218 ms | 252 ms |
| list | 55 ms | 84 ms | 116 ms | 196 ms | 216 ms | 250 ms |
| read of a 1 KB file | 54 ms | 77 ms | 110 ms | 197 ms | 223 ms | 274 ms |
| save of a 1 KB file that waits for the drive | 89 ms | 125 ms | 176 ms | 215 ms | 236 ms | 280 ms |
| save of a 1 KB file, write-back | 0.2 ms | 0.2 ms | 0.3 ms | 0.2 ms | 0.2 ms | 0.3 ms |

- **stat**: the first `stat` of a file in a folder not visited yet (one request: the folder's listing).
- **list**: the first listing of a folder not visited yet.
- **read**: the first open and read of a 1 KB file in a folder not visited yet. Small files' contents
  come with their folder's listing, so this is one request too; reading a file in a folder already
  listed takes about 0.1 ms.
- **save that waits for the drive**: writing and closing a new 1 KB `*.lock` file. Lock files skip
  write-back, so `close()` returns once the file is on the drive.
- **save, write-back**: writing and closing a new 1 KB file. `close()` returns once the file is in the
  local journal; the upload follows in the background.

The same operations through the drive API, on one kept-alive HTTPS connection:

| Through the API | Near: p50 | p95 | p99 | Far: p50 | p95 | p99 |
| --- | --- | --- | --- | --- | --- | --- |
| stat | 55 ms | 108 ms | 217 ms | 199 ms | 248 ms | 360 ms |
| list (2 entries) | 55 ms | 90 ms | 157 ms | 201 ms | 250 ms | 293 ms |
| read of a 1 KB file | 53 ms | 92 ms | 130 ms | 197 ms | 242 ms | 293 ms |
| write of a 1 KB file | 90 ms | 145 ms | 202 ms | 217 ms | 263 ms | 318 ms |

The slowest single request was about 2 s, once in each of two runs of 1,000 (a near API stat and a far API read).

## Cold start

The first request to a drive after an hour or more with no requests, when its Durable Object has been
evicted from memory. Twelve drives near the client, each holding 20 small files, were left alone; then
each got one `stat` on a new connection already open to the edge, followed by five more on the same
connection (`mount/test/cold-start.py`). December 2, 2026.

| Idle time | Samples | First stat: median | fastest | slowest | The next five stats |
| --- | --- | --- | --- | --- | --- |
| 61 to 70 minutes | 16 (8 drives, twice) | 265 ms | 200 ms | 415 ms | median 95 ms (45 to 331 ms over all 100) |
| 2 hours 11 minutes | 4 | 291 ms | 166 ms | 436 ms | |

So the first request after an hour or two of idling costs about 150 to 350 ms more than a request to a
drive that is awake (55 ms at p50 from this client, see above). The individual first stats: after about
an hour 200, 222, 228, 230, 245, 245, 261, 263, 266, 275, 276, 302, 310, 335, 347, 415 ms; after two
hours 166, 258, 324, 436 ms.

A fuller measurement would take 20 samples after 1 hour and 20 after 1 day of idling. This run had a
three-hour window, so it has 16 samples after about an hour, 4 after about two hours, and none after a
day.

## Operations used by everyday workloads

How many billed operations (as defined in [billing.md](billing.md), read from the drive's own meter)
each workload cost on a Linux mount, next to the requests the mount sent and the file system calls it
answered from its cache. Measured December 2, 2026 on expressjs/express (216 files in the repository,
7,856 with `node_modules`), each workload on its own drive near the client.

| Workload | Billed operations | Requests from the mount | Answered from the cache |
| --- | --- | --- | --- |
| File watcher, starting (initial scan of 70 folders) | 0 | 0 | 12,821 |
| File watcher, 1 hour with no changes | 0 | 0 | 706,557 |
| File watcher, 1 hour with one save a minute (60 saves) | 1,517 (about 25 a save) | 60 | 703,104 |
| Coding-agent session, empty cache | 930 | 584 | 30,957 |
| Coding-agent session, warm cache | 871 | 493 | 27,322 |

- **File watcher**: two chokidar 4 watchers on the project at once (`mount/test/watch.mjs`), one using
  the kernel's change notifications and one polling every file each second, both ignoring `.git` and
  `node_modules` (as most dev servers and test watchers do). The save is an editor-style save of one
  source file (write a temporary file, rename it over the original) on the same computer; both watchers
  reported every save. Stat and listing answers stay in the mount's cache while it is connected to the
  drive's change feed, so neither watcher made a single request while nothing changed.
- **Coding-agent session** (`mount/test/agent-session.py`): the file activity of a one-hour session of
  an agent such as Claude Code, replayed with no AI calls: `git status` and `git log`, reading the README
  and `package.json`, a listing of every file, 25 searches across the repository (`grep -rn`, skipping
  `node_modules` and `.git`), 75 file reads, 35 edits of 30 files, a focused test run and two full
  `npm test` runs (1,290 tests each), then `git diff`, `git add -A` and `git commit`. The steps were spread
  evenly over 40 minutes. "Empty cache" is the first session after the mount started with nothing cached
  (the repository and its `node_modules` were already on the drive); "warm cache" is the same session
  again on the same mount, after `git reset --hard` undid the first one.

What a plan covers, at these rates (billed operations, from the measurements above):

| Workload | Free (1M a month, about 33,000 a day) | Personal (10M a month, about 333,000 a day) |
| --- | --- | --- |
| One-hour coding-agent session, empty cache (930) | about 35 a day | about 358 a day |
| One-hour coding-agent session, warm cache (871) | about 38 a day | about 383 a day |
| Hour of a file watcher with nothing changing (0) | no limit | no limit |
| Hour of editing with a watcher, one save a minute (1,517) | about 22 hours a day | about 220 hours a day |

So **Personal covers about 350 one-hour coding-agent sessions a day** (358 if every session starts with
an empty cache, 383 with a warm one), and an idle file watcher costs nothing. Nearly all of a session's
operations are its saves (the edits, the files `npm test` and git write, and the commit); its reads are
mostly answered from the cache. The counts include the background work the drive did for these saves
during the session, such as moving old versions to R2. They were measured before restore points were
added to the drive, which charge 2 more operations at most once a second while files change.

## Big files: an edit and an insert in a 1 GiB file

`mount/test/bigfile.sh` on two Linux mounts of one drive near the client, December 2, 2026. A 1 GiB file
of random data is copied in through mount A and uploaded; then 1 MiB is overwritten in place at
512 MiB + 4,097 bytes, and later 1 MiB is inserted at 300 MiB + 12,345 bytes (the program rewrites the
rest of the file after the insert point, as editors and most programs do). After each change, mount B
reads the whole file and its sha256 is compared with a reference copy made on the local disk.

| Step | Result |
| --- | --- |
| Copy in and upload 1 GiB | 2,323 s (about 3.7 Mbps, this client's upload link) |
| Edit 1 MiB in place: uploaded | 2.63 MB |
| Edit: sha256 on mount B | matches (whole file read in 55 s) |
| Insert 1 MiB: uploaded | 2.83 MB |
| Insert: sha256 on mount B, after its cache was emptied | matches (whole file read in 54 s) |
| 64 KiB read at 700 MiB on mount B with an empty cache | matches the reference |

Both changes uploaded under 3 MB, against the 10 MB the test allows: the mount splits files into chunks at
content-defined boundaries, so an insert shifts no chunk boundary beyond the chunks around it.

## File system conformance (pjdfstest)

[pjdfstest](https://github.com/pjd/pjdfstest) (238 test files, about 8,700 checks) run as root in a
folder of the mount, and again in a folder on the same machine's local disk, with `mount/test/pjdfstest.sh`.
`mount/test/pjd-compare.py` sorts the checks that fail only on the mount by cause. A failure is
**direct** when its own step uses a behaviour the drive doesn't have (a step run as another user, a
`chown`, a `link`, a `mknod` of a device); the later checks in the same test file that fail because of it
are its **follow-ons** (pjdfstest reuses one set of names per file, so a refused step makes the next ones
fail). Measured December 2, 2026 on the current mount.

| | Linux (FUSE) | macOS 26 (NFS), defaults | macOS 26, `-nfs-other-perms` |
| --- | --- | --- | --- |
| Checks run | 8,798 | 8,686 | 8,686 |
| Pass on the mount | 4,291 | 3,352 | 3,378 |
| Fail on the mount | 4,507 | 5,334 | 5,308 |
| Fail on the local disk too (not the mount's) | 1,437 | 165 | 165 |
| Fail only on the mount | 3,070 | 5,169 | 5,143 |
| — ownership (direct / follow-on) | 1,807 / 1,098 | 2,862 / 1,090 | 2,862 / 1,090 |
| — hard links | 148 / 7 | 509 / 59 | 507 / 59 |
| — device files | 0 / 2 | 300 / 22 | 300 / 22 |
| — FIFOs and sockets | – | 25 / 162 | 26 / 199 |
| — setuid, setgid and sticky bits | 8 / 0 | 25 / 16 | 25 / 16 |
| — group and other permission bits | – | 9 / 61 | 3 / 5 |
| — other | 0 | 29 | 29 |

The local disk on Linux is a folder in an unprivileged container, where root can't make device nodes or
give files to arbitrary users, so 1,437 checks (mostly ownership and device nodes) fail on both and are
not counted against the mount. The Mac's local disk (APFS) fails 170.

What fails on Linux:

- **Ownership** (2,905): files belong to the user who runs the mount; `chown` to another owner is
  refused, and steps pjdfstest runs as another user (`-u 65534`) see that user's permissions refused,
  for example renames and deletes in sticky folders.
- **Hard links** (155): `link()` is refused.
- **Device files** (2): device nodes are refused (`mknod` of a block or character device); the two
  failures are checks that expect a device made earlier in the same file to exist.
- **Setgid on a folder and the sticky bit** (8): `chmod 02755` of a folder and `chmod 01644` / `01755`
  read back without those bits. The mount is `nosuid`; setuid is kept, setgid on a folder and the sticky
  bit are not.

Timestamps, extended attributes and access times produced no failures only on the mount. pjdfstest's
sub-second check (`utimensat/08.t`) sets times in tenths of a second, which the drive keeps, so it passes;
times finer than a millisecond are not kept.

What fails on the Mac, besides ownership, hard links and device files:

- **Steps run as another user**: the Mac mount answers only its owner and root, so every pjdfstest step
  run as user 65534 is refused. That is why the ownership count is higher than on Linux.
- **FIFOs and sockets** can't be made (`mkfifo`, `mknod ... f`, `bind` give `EACCES`). Linux supports them.
- **setuid, setgid and sticky bits** are dropped.
- **Group and other permission bits**: by default the Mac mount reports the owner's bits only (the mount
  point is private to its user); with `-nfs-other-perms` 8 checks remain (follow-ons and the FIFO
  checks above).
- **Other (29)**: paths longer than 1,024 bytes (the `*/03.t` files, 16 checks); names longer than 255
  bytes accepted instead of refused with `ENAMETOOLONG` (4); `rmdir` or a rename onto a non-empty folder
  returns `EIO` instead of `ENOTEMPTY` (5); `truncate` and `ftruncate` don't advance `ctime` (2); a
  truncate to an impossible length isn't refused with `EFBIG` (2).

## The mount on a Mac

`remotessd-mount` built from the current source on a Mac mini (Apple silicon, macOS 26), serving the
drive as a local NFS share (the default on macOS), with a drive near the Linux test client. December 2,
2026, one run.

| Step (expressjs/express) | Time | Result |
| --- | --- | --- |
| `git clone --depth 1` | 11.0 s | 216 files checked out, `git status` clean |
| `git status` | 0.4 s | |
| `npm install` (403 packages, install scripts on) | 98 s | 8,132 requests |
| `npm install` again | 0.5 s | 15 requests |
| `npm test` | 2.7 s | 1,290 passing |
| `grep -r` across the project, twice | 3.3 s, 0.6 s | no requests (all of it written on this Mac, so cached) |

Everything had reached the drive when the steps finished (`remotessd-mount -sync` returned at once).

With git's parallel checkout (`-c checkout.workers=32`), which the Linux benchmarks use, this run's
build failed with `Stale NFS file handle` on 1 to 6 files in 9 of 12 clones: the NFS server read a file
handle that straddled the end of its read buffer only in part. That is fixed; 20 clones of
expressjs/express in a row with 32 checkout workers then passed with a clean `git status`.

## Load

How the drive service behaves with many accounts at once and with many agents on one drive. The load
comes from Cloudflare itself: a load-generator Worker (`worker/loadtest/gen.js`) whose Durable
Objects act as virtual clients and call the drive Worker through a service binding, so the numbers
are not limited by the machine that starts the test. Measured in December 2026 on the production code
(accounts, keys, metering, file history, packing of small files to R2, change feed), deployed with the
dev configuration so the test sign-in path could create accounts.

Latency is measured by the virtual clients from sending a request until its answer is fully read.
Neither the client nor the drive is near a user, so the numbers show the drive's own behaviour, not
what a person on a home connection sees (add their round trip to the nearest Cloudflare location).

### Many accounts

200 accounts, each signed up through the sign-in API and given its own drive with 20 small files.
Two clients per drive (400 in all) and three change-feed sockets per drive (600 in all). 1,000
requests per second in total for 4 minutes (240,000 requests), started on a fixed schedule whatever
the answers took. The mix: 70 % reads (stat 25 %, list 20 %, read 15 %, readmany 5 %, stats 5 %),
20 % saves (single small files of 0.5–4 KB, 14 %, and batches of four files, 6 %), 5 % renames and
deletes, 5 % history (versions 3 %, revert 1 %, undelete 1 %).

| Operation | Requests | p50 | p95 | p99 |
| --- | --- | --- | --- | --- |
| stat | 59,861 | 13 ms | 28 ms | 46 ms |
| read (small file) | 35,890 | 13 ms | 28 ms | 46 ms |
| readmany (4 files) | 12,004 | 13 ms | 30 ms | 51 ms |
| list | 48,073 | 18 ms | 79 ms | 231 ms |
| stats | 11,998 | 31 ms | 46 ms | 56 ms |
| write (small file) | 33,407 | 33 ms | 48 ms | 62 ms |
| batch (4 files) | 14,444 | 38 ms | 53 ms | 65 ms |
| mv | 6,121 | 33 ms | 48 ms | 59 ms |
| rm | 6,070 | 33 ms | 48 ms | 62 ms |
| versions | 7,289 | 13 ms | 28 ms | 46 ms |
| revert | 2,477 | 83 ms | 164 ms | 220 ms |
| undelete | 2,366 | 87 ms | 172 ms | 220 ms |
| **all** | 240,000 | 20 ms | 51 ms | 135 ms |

- **No errors:** no 5xx, no 429, no `EBUSY`, no Durable Object "overloaded" answers, no thrown
  requests. (187 answers of 404 and 35 of 409 were a client asking about a file another client of the
  same drive had just moved or deleted.)
- **Change feed:** all 600 sockets stayed connected and received 321,462 change messages; from the
  drive sending a change to a client receiving it, p50 2 ms, p99 31 ms.
- **list is the slowest read** because a listing carries the contents of the small files in the folder
  (up to 2 MB), and the clients kept adding files: by the end a folder held a few hundred files.
- **revert and undelete** read the old version's bytes, which by then had usually been moved to an R2
  pack, so they include an R2 read.
- The p99 of all requests was 69 ms in the first minute and 169 ms after it, as folders grew and the
  background work of moving old versions to R2 started (60 s after a file's first overwrite).

### One drive, many agents

One account on the Team plan with 300 agent keys and 30 change-feed sockets, on a drive seeded with
4,000 small files and a version of each. Each agent worked mostly in its own folder, with 30 % of its
requests on 200 shared files. The mix: 70 % reads (stat 30 %, list 20 %, read 15 %, readmany 5 %),
23 % saves (single files 18 %, batches of four 5 %), 4 % renames and deletes, 3 % history. Each agent
had at most two requests in flight (600 in all); a request due while its agent was at that limit was
skipped and counted. The offered rate went up every 15 seconds. The test drive's Durable Object ran
in another region than the virtual clients, which adds about 100 ms to every request (the p50 at low
load below).

| Offered | Served per second | p50 | p99 | Errors |
| --- | --- | --- | --- | --- |
| 400/s, no sockets | 400 | 100 ms | 270 ms | 0 |
| 500/s | 488 | 108 ms | 330 ms | 0 |
| 1,000/s | 880 | 170 ms | 520 ms | 0 |
| 1,500/s | 1,010 | 330 ms | 650 ms | 0 |
| 2,000/s | 960 | 410 ms | 810 ms | 0 |
| 2,500/s | 920 | 520 ms | 1.0 s | 0 |
| 3,000/s | 890 | 650 ms | 810 ms | 0 |

(Per-second medians over each step.)

- **One drive serves about 1,000 operations per second with this mix.** Past that, requests wait
  longer instead of failing: at three times the drive's capacity there were still no errors, no
  `EBUSY`, no 429 and no "overloaded" answers, and the agents' own limit of two requests in flight
  kept the queue bounded.
- The earlier prototype measured 1,300–1,700 operations per second on one drive with a lighter mix
  and no accounts, metering, history or packing. The difference here is mostly the heavier work per
  request: listings that carry file contents, every save writing a version, the change feed sending
  each change to 30 sockets (their messages arrived about 1 s after the change at saturation), and
  the background work below.
- A drive shared by a team stays below its ceiling while its agents together send fewer than about
  1,000 requests a second. A mount sends far fewer than one request per file operation (stat, list and
  read results are cached and kept fresh by the change feed), so this is a high number of agents.

### Where a busy drive's time goes

A second hot-drive run, on another deployment, measured inside the drive's Durable Object. The clock in a
Worker only moves when an event is delivered, so the drive records which request or background step ran
in each gap between two events; under saturation that gap is the time the step held the object
(`stats` returns it as `prof`, per label: milliseconds and events). Same mix, 300 agents, 30 sockets,
the short background timers above. This drive's Durable Object (IAD) served the mix at about 430 per
second before the changes below, less than the first run's drive, so the two runs compare only with
themselves.

- **Reads are cheap, saves are not.** A read-only mix reached about 1,300 requests per second; the hot
  mix with a quarter saves about 450. Background work turned off entirely did not raise it: the time a
  save holds the object (its SQLite commit) is the limit.
- **The change feed was about a quarter of the drive's time.** With 30 sockets, every change was sent 30
  times as its own message (about 5,500 sends a second); without sockets the drive served about 700 a
  second instead of 545.
- **Packing the hot set** (here forced by a 3 MB budget) held the object for 100 ms to 1 s at a time:
  one hash per file, each its own event, and up to 16 packs of 1,000 files per alarm.

Changes, each without changing what a client sees:
- The change feed takes `batch=1`: changes within 25 ms go out as one message (a JSON array), one list
  shared by all whole-drive sockets. The mount, the web app and the load generator use it; older
  clients get one message per change as before. A socket's key and folder are kept in memory instead
  of being read from the runtime for every socket on every change.
- `list` carries file bytes only with `data=1` (the mount asks for it; the web app, CLI, MCP server
  and Python client never used them).
- Packing hashes synchronously, writes at most 2 packs per alarm (the alarm comes back a second later),
  switches rows to their pack 100 at a time with a break for waiting requests in between, and walks at
  most 20,000 rows of the hot set per alarm.
- The SQLite size check before each save is measured at most once a second.

| Same ramp (offered 500, 1,000, 1,500, 2,000/s) | Served per second | p50 | p99 | Feed messages sent |
| --- | --- | --- | --- | --- |
| Before | 430 (flat from the first step) | 1.0 s | 1.9 s | 320,000 |
| After | 670 over the run, 750 to 950 in the saturated steps | 0.5 s | 1.3 s | 13,900 |

At an offered 1,000/s for 20 s: before about 460 served per second, after 640 with the feed batched
(the 1,000/s step of the ramp above). So on this Durable Object the changes raise the ceiling by about
two thirds and cut p99 by a third; the target of 1,500 a second for this mix was not reached. What is
left is mostly the commit of each save, which a drive can only reduce by writing fewer, larger
transactions (a client's `batch`: four files in one request held the object about as long as one
`write`).

### Background work under load

During the one-drive test the drive was deployed with short timers, so the work that normally runs
every few hours ran every minute: moving old versions to R2 15 seconds after they stopped being
current, packing small files once more than 3 MB of them were in SQLite, and expiring history after 2
minutes. The cleanup was also started by hand several times during the run.

- Under load, one cleanup call took 0.4–1.8 s (most of it R2 writes, during which other requests
  run). At the drive's ceiling the per-second p99 rose briefly from about 0.8 s to 1.3–1.6 s around
  two of six cleanups and not around the others.
- At 400 requests per second, expiring 10,000 old versions in one cleanup (8.8 s, with packing) raised
  the per-second p99 from about 150 ms to 260–410 ms for a few seconds; p50 did not move. Version
  expiry deleted its rows in one uninterrupted stretch, so every request that arrived meanwhile
  waited for it. It now yields to waiting requests every 250 versions; in the same test afterwards
  (5,000 versions expired in one call) the p99 stayed at its usual level.
- No background step caused errors or a stall of more than about a second.

### Metering under load

Every request the drive answered was counted exactly once: on all 200 drives of the many-accounts test
the drive's own request count matched the clients' count of answered requests exactly (240,600
including the change-feed connections), and on the hot drive it matched to within 6 of 112,368.

The operations billed for the requests themselves (the cost each answer reports in dev mode) were
1.14 million for the many-accounts test; the drives billed 1.50 million. The difference is the
background work the drives did meanwhile: moving the old versions of overwritten files into R2 packs
costs about 8 operations per version (rewriting the row and its index entry) plus 10 per pack written.
On the hot drive the same share was 37 %. A save that overwrites a small file therefore costs its
request plus about 8 operations later. Content that is already in a pack (a small file packed earlier
and read back) now goes into history in its packed form at the save and is never rewritten.

Usage is kept in memory and written every 200 operations and within 30 seconds of the last request;
an eviction in between loses at most that much (less than 200 operations per drive). A redeploy
during the load test did not restart the drives mid-run, so no such loss was observed.

### Cost of the test

About 2.8 million billed operations (around $1.40 at list prices) plus Durable Object time: roughly
$1.60 for sign-ups, seeding, the runs and the checks.

### Running it

```sh
# deploy the drive Worker (worker/wrangler.dev.jsonc) and the load generator with a service binding
# TARGET to it and the secrets LOAD_KEY, TEST_KEY, ADMIN_KEY, DEV_KEY (see worker/loadtest/gen.js)
export GEN_URL=https://<load generator> LOAD_KEY=... STATE=/tmp/loadtest-state.json
node worker/loadtest/run.mjs signup '{"n":200}'
node worker/loadtest/run.mjs seed '{"files":20}'
node worker/loadtest/run.mjs accounts '{"rate":1000,"secs":240,"clients":40,"sockets":3}'
node worker/loadtest/run.mjs signup '{"n":1,"seed":"hot"}'
node worker/loadtest/run.mjs hotsetup '{"agents":300,"seats":3}'
node worker/loadtest/run.mjs hot '{"agents":300,"clients":30,"sockets":30,"steps":[[500,15],[1000,15],[1500,15]]}'
```

The many-accounts run costs about $2.30 per million requests at list prices with this write-heavy
mix; estimate before running. The drive's `__stats` endpoint (admin key) gives each drive's request
count and billed operations before and after, for the metering comparison.

---

Open source under [Apache 2.0](https://github.com/Public-Bytes/remotessd). A program of [Public Bytes](https://github.com/Public-Bytes).
