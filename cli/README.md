# remotessd

Command-line client for [remoteSSD](https://remotessd.com), a shared drive for people and AI agents.
Node 20 or later (`watch` needs Node 22), no dependencies.

AI agents setting up a drive for someone: follow https://remotessd.com/join.txt.

## Install

```sh
npm install -g remotessd     # or run it without installing: npx -y remotessd <command>
```

## Log in with a key

```sh
remotessd login                         # paste the key when asked, or pipe it: remotessd login < keyfile
```

Prefer this to `--key rssd_...`: a key on the command line shows in the process list and shell history.

The key is checked and saved to `~/.config/remotessd/config.json` (mode 600). Instead of logging in you
can set the settings per command, which override the saved login:

```sh
REMOTESSD_URL=https://app.remotessd.com REMOTESSD_DRIVE=- REMOTESSD_KEY=rssd_... npx -y remotessd ls /
```

`REMOTESSD_URL` defaults to `https://app.remotessd.com` and `REMOTESSD_DRIVE` to `-` (the drive the key
belongs to). `login` also takes `--url` and `--drive`.

## Commands

```
remotessd ls [-l] [--json] [PATH]              list a folder (default /)
remotessd stat [--json] PATH                   size, version, kind, mode and time
remotessd cat [-v] [--range A-B] PATH          print a file; -v prints "version N" to stderr
remotessd cat --version N PATH                 print an old version (or --vid V, from `versions`)
remotessd cp ./big.iso :/isos/big.iso          copy; the drive side starts with a colon, - is stdin/stdout
remotessd cp -r ./dir :/dest                   copy a whole folder tree (also :/dir ./local); -v lists each file
remotessd put PATH [FILE|-] [--if-unchanged V | --if-absent]
                                               write FILE or stdin; safe writes refuse if the file changed
remotessd mv SRC DST                           move or rename (atomic)
remotessd rm [-r] PATH                         delete a file or folder
remotessd mkdir [-p] PATH                      create a folder
remotessd versions [--json] [--limit N] [--before VID] PATH
                                               a file's saved versions, newest first; --limit caps the
                                               list, --before VID continues below an earlier page
remotessd revert [--if-unchanged V] PATH VID   make an old version current again (saved as a new version)
remotessd undelete PATH                        bring back a deleted file
remotessd restore --at TIME | --undo BOOKMARK  roll the whole drive back to TIME (session key only); undo with the bookmark
remotessd deleted [--json] [DIR]               files deleted in the last 30 days
remotessd search [--regex] [--cursor CURSOR] [--path DIR] [--in name|content] [--limit N] [--json] QUERY
remotessd clone URL [PATH] [--ref REF] [--depth N] [--token-stdin] [--no-wait] [--json]
                                               clone a Git repository into the drive, on the server
remotessd clone-status [JOB] [--json]          a clone job's progress, or the recent jobs
remotessd watch [--json]                       print changes as they happen
remotessd e2ee init [--end-to-end]             get this device's own key and a recovery kit
remotessd e2ee status | link | approve CODE | remove CODE | rekey | recover | end-to-end | server-copy
                                               manage who holds the drive key (docs/e2ee.md)
remotessd help                                 all commands; remotessd COMMAND --help for one
```

## Search without downloading files

```sh
remotessd search --path /logs --in content --regex 'invoice_[0-9]+'
```

Omit `--regex` for a literal substring. Use `--json` for machine-readable results. If the response has a cursor, repeat the query with `--cursor "$cursor"`. Check `partialReasons` on every page. [Search limits](https://remotessd.com/docs#server-side-search)

## Clone a Git repository on the server

`clone` asks the drive to fetch a repository and write its files itself, so nothing passes through your
computer, which makes it the quick way to put a big repository on the drive.

```sh
remotessd clone https://github.com/user/project               # into /project; shows progress until done
remotessd clone https://github.com/user/project /src/p --ref v2.0 --depth 0   # full history of tag v2.0
remotessd clone https://github.com/user/private --token-stdin < token.txt      # a private repository
remotessd clone https://github.com/user/project --no-wait --json              # print the job and return
remotessd clone-status <job>                                   # state, phase and files done
remotessd clone-status                                         # recent jobs (JSON)
```

`--depth` defaults to 1 (the latest commit only); `--depth 0` clones the full history. `--ref` takes a
branch, tag or commit. The token is read from stdin so it never shows in the process list or shell history; the
server keeps it only while the job runs. A clone counts operations like the writes it makes (see the pricing page); one that
would not fit in what is left of the month's operations is refused before it starts.

## Mount the drive as a folder (Linux)

```sh
remotessd mount                 # ~/remoteSSD; or remotessd mount /some/folder
remotessd mount --status        # pending uploads, conflicts, last error; "not mounted" (exit 3) if it isn't
remotessd unmount               # waits until pending uploads are on the drive
remotessd mount --enable        # mount now and at every login (systemd user service)
remotessd mount --disable       # stop mounting at login
```

`mount` runs `remotessd-mount`, the native FUSE client, with the saved login. If it isn't on `PATH`
(or named by `REMOTESSD_MOUNT_BIN`), it is downloaded from `REMOTESSD_RELEASES` (default
`$REMOTESSD_URL/releases`, the release files of the service you logged in to; https only), checked against the release's `SHA256SUMS`, which must
carry a valid signature by the remoteSSD release key built into the CLI, and installed in
`REMOTESSD_INSTALL_DIR` (default `~/.local/bin`, or `/usr/local/bin` as root). FUSE 3 must be installed
(`sudo apt-get install fuse3`). The cache and journal live in `~/.cache/remotessd/mount-<drive>`, and the
log next to them. `--enable` writes `~/.config/systemd/user/remotessd-mount.service`; stopping or
restarting the service lets the mount upload what is pending first (up to 2 minutes). To mount at boot
without logging in, also run `loginctl enable-linger`.

Safe update loop: `remotessd cat -v F > f 2> ver`, edit `f`, then
`remotessd put F f --if-unchanged "$(cut -d' ' -f2 ver)"`; on exit code 4, read again and retry.

## History

`versions` lists newest first. `--limit N` shows at most N versions; when older ones exist it says
`(older versions exist: --before VID)` on stderr, and `--before VID` lists the ones older than VID.

The drive keeps every saved version of a file for 30 days after it stops being current, including
the content of deleted files.

```
$ remotessd versions /plan.md
VID      VERSION  SAVED (UTC)          SIZE  BY      HOW
current  v7       2026-12-01 10:15:02   120  laptop
42       v6       2026-12-01 09:58:40   118  agent
37       v5       2026-11-30 17:02:11   101  laptop  merge
$ remotessd cat --vid 42 /plan.md        # or: cat --version 6 /plan.md
$ remotessd revert /plan.md 42           # version 6's content becomes version 8
$ remotessd deleted /docs                # what was deleted under /docs, newest first
$ remotessd undelete /docs/old.md        # exit 4 if a file is there now, 3 if nothing to bring back
```

HOW is `merge` when the drive merged two saves that started from the same version, `restore` for a
version brought back from history, and `deleted` for a delete. A revert never removes history.

## Encryption

Drives use post-quantum encryption: AES-256 for file contents, and ML-KEM-768 with X25519 for every key
exchange. Every command works the same. `remotessd e2ee init` gives this device its own copy of the drive
key and prints a recovery kit to keep offline; `remotessd e2ee end-to-end` then removes remoteSSD's copy,
so only your devices can read the files. See [docs/e2ee.md](https://github.com/Public-Bytes/remotessd/blob/main/docs/e2ee.md).

## Exit codes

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

---

Open source under [Apache 2.0](https://github.com/Public-Bytes/remotessd). A program of [Public Bytes](https://github.com/Public-Bytes).
