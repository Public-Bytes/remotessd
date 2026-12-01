# Benchmarks

How fast the Linux mount (`remotessd-mount`) is on everyday developer work, measured on one ordinary
machine with a slow upload link. The numbers come from the scripts in `mount/test/`, so you can repeat
them against your own deployment.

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
(`do-proto/wrangler.dev.jsonc`); each benchmark run used a new, empty drive.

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

Median of 3 runs on the mount, each on a new drive, and one run on the local disk.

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
- **The clone is the step furthest from local speed** (155–251 s against 9 s). git writes the
  checkout with 32 parallel workers, and every file creation goes through FUSE and the mount's
  journal; on this shared, busy VM that per-call cost dominates.
- **Fully uploaded times are set by the upload link.** Bytes sent divided by 3.8 Mbps predicts them
  closely: 185 s for the clone (measured 209 s, because uploading starts some seconds into it), 311 s
  for `npm install` (measured 311 s), 35 s for the second install (measured 36–37 s).
- **`git status` is slow the first time after the files reach the drive.** The file attributes git
  saved in its index (`.git/index`) no longer match what the mount reports once the files are
  uploaded, so git re-reads every tracked file to check it and rewrites the index (3 MB). Right after
  the clone that took 17–58 s. In a separate check after a remount with an empty cache, the first
  `git status` took 189 s (it also had to download the files), and the next ones took 1.8 s and
  1.0 s. Expect one slow `git status` in a freshly cloned or freshly mounted repository.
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
| Open plus one 64 KiB read at a random offset of a large file, on a mount started a second before with an empty cache (20 samples, a new mount each) | 100 MB file in ~1.2 MB chunks (as the mount writes them): p50 885 ms, p95 1.3 s. 256 MiB file in 4 MiB chunks: p50 1.17 s, p95 2.3 s |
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
  256 MiB file in fixed 4 MiB chunks. The timings suggest a cold read fetches the whole chunk that
  holds the offset, so its time grows with the chunk size and falls with download speed (about 26 Mbps per connection
  here). The time also includes opening the file on a mount that had just started.
- The 1 GiB upload was stopped after 250 s; its fully-uploaded time is computed from the measured
  upload rate.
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
