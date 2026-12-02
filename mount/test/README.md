# Mount tests

Shell and Python scripts that test `remotessd-mount` against a real drive. They need Linux with FUSE
(`fusermount3`), `git`, `curl`, `python3`, and for some tests `node`/`npm`, `cargo`, `sqlite3`
(Python's module), `prove` (Perl) and `iptables`. Most tests mount the same drive twice, as two
computers would, and check what the second mount sees.

Build the mount first: `(cd mount && go build -o remotessd-mount .)`.

## Settings

Every script reads its settings from the environment, or from a file named by `REMOTESSD_ENV`
(see `lib.sh` for the full list and defaults):

| Variable | Meaning |
| --- | --- |
| `DRIVE_URL`, `DRIVE_KEY` | Drive service and key (required). A dev deployment's `KEY` or an account key (`rssd_...`). |
| `DRIVE` | Drive name (default `main`; `-` for an account key's own drive). |
| `OTHER_KEY` | A second key for the same drive (`links.sh`): with `DRIVE=-`, another key of the same account. |
| `MOUNT_A`, `MOUNT_B` | Two mount points of the drive (default `$WORK/mnt-a`, `$WORK/mnt-b`). |
| `CACHE_A`, `CACHE_B` | Their cache directories. |
| `STATS_A`, `STATS_B` | Their `-stats` addresses (default empty: the control socket `control.sock` in each cache directory). |
| `MOUNT_C`, `CACHE_C`, `STATS_C` | A third mount that crash tests start and kill. |
| `MOUNT_BIN` | The `remotessd-mount` binary (default `../remotessd-mount`). |
| `WORK` | Local folder for logs and reference copies (default `/tmp/remotessd-test`). |
| `MOUNT_FLAGS` | Extra flags for every mount the scripts start. |

Use a test drive. The tests write a few GB in total (the big-file test alone uploads 1 GiB) and make
tens of thousands of requests. A dev deployment's `DRIVE_CAP` (see the top-level README) is a good
safety valve.

Example:

```sh
export DRIVE_URL=https://remotessd-test-drive.example.workers.dev DRIVE_KEY=... DRIVE=main
export WORK=/tmp/rssd-test MOUNT_A=/mnt/rssd-a MOUNT_B=/mnt/rssd-b MOUNT_C=/mnt/rssd-c
mount/test/mounts.sh fresh          # start both mounts with empty caches
mount/test/git-lock.sh
mount/test/mounts.sh down
```

## Tests

Each prints `PASS ...` or `FAIL ...` on its last line and exits non-zero on failure.

| Script | What it checks |
| --- | --- |
| `suite.sh` | Runs the tests below on fresh mounts. Add `RO_KEY`, `NET_USER` and `SUITE_LONG=1` for the ones that need them. |
| `mounts.sh up\|down\|fresh` | Starts or stops `MOUNT_A` and `MOUNT_B`. |
| `writeback-smoke.sh` | Write-back basics: pending files read and list at once, atomic saves, deletes, folder renames, lock files, chmod, symlinks, all visible on the other mount after `sync`. |
| `links.sh` | Links made with another key that leave the drive show as read-only files; links inside, and links made with the mount's own key (a `python3 -m venv`), work on every mount with that key; device nodes are refused, the mount is nodev and nosuid, and the control endpoint is a private socket. Needs `OTHER_KEY`. |
| `smoke.sh` | A quick real workload (clone, npm install, grep) on one mount, with its counters. |
| `crash.sh <seconds>` | `kill -9` of the mount while a writer saves files; after a restart every save that returned is there and whole, on this mount and the other. |
| `journal-damage.sh truncate\|corrupt` | Power-loss simulation: the end of the journal is cut or a byte flipped; replay skips only the damaged record and never uploads wrong content. |
| `net-drop.sh` | Network loss of one mount (as root, with `iptables`, for the user in `NET_USER`): cached files still read and list, and the changes made meanwhile show after reconnecting. |
| `git-lock.sh` | git on two mounts: clone, commit, checkout, `git fsck`, and two commits racing for `index.lock`; the second is refused. |
| `sqlite.py <dir>` | SQLite in rollback and WAL mode with 4 writer threads, and WAL with 4 writer processes. |
| `atomic-save.py <dirA> <dirB> <saves>` | Editor-style saves (temp file, fsync, rename) read in a loop on both mounts: every read is one whole version. |
| `atomic-load.sh <saves>` | The same while a large git clone keeps the writer's mount busy. |
| `visibility.py <dirA> <dirB>` | How long a save on one mount takes to be read on the other (p50, p90, max). |
| `backlog.sh [rounds]` | The same while a large git clone fills the writer's upload queue, plus how long a `git commit` and a `git config` in another repository take to reach the other mount. |
| `conflict.sh` | Two writers on one file: the last save wins and the conflict is counted. |
| `merge.sh` | Two mounts save the same file from the same version: text edits that don't overlap are merged on the drive; overlapping edits and binary files keep the last save, with the other in the history. |
| `refused.sh` | An upload the drive refuses (read-only key in `RO_KEY`) is kept in `<cache>/.remotessd-conflicts` and reported. |
| `bigfile.sh` | A 1 GiB file edited in place and with 1 MiB inserted: each change uploads at most `UPLOAD_MAX` (10 MB), and the other mount reads the exact new sha256. |
| `workloads.sh` | npm install with install scripts and a native binary, `npm test`, `cargo build`/`test`, `pytest`. |
| `pjdfstest.sh` | POSIX conformance (pjdfstest, as root), compared with a local disk; `pjd-compare.py` sorts the mount-only failures by cause. Only failures in what the mount doesn't support ([docs/mount.md](../../docs/mount.md#what-the-mount-doesnt-support)) pass; on macOS (`--macos`) the Mac-only items too. |
| `bench.sh mount\|local` | git clone, npm install (empty and again), git status and grep (cold after a remount with an empty cache, then warm); prints when each step finished and, on the mount, when its writes were all uploaded, with requests and load average; keeps the mount's counters for each step, with the time spent per FUSE request, in `$WORK/bench-<tag>-<step>-stats.json`. |

| `latency.py` | p50, p95 and p99 of a first stat, listing and small-file read on a mount with an empty cache, of small saves, and of the same requests through the API. |
| `cold-start.py` | The first request to drives left idle for a while (run `init`, wait, then `probe`). |
| `agent-session.py` | Replays a coding-agent session's file activity (searches, reads, 35 edits, test runs, a commit) on an expressjs/express checkout, for counting the operations it costs. |
| `watch.mjs` | A chokidar file watcher (native or polling) on a project, for counting what an idle or busy watcher costs. |

`crash-writer.py`, `crash-verify.py` and `pjd-compare.py` are helpers of the scripts above.
