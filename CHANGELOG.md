# Release notes

## December 28, 2026: sort files, and see when they changed

The Files list in the web app can be sorted by name, size or date modified. Click a column heading to sort by it, and
click it again to reverse the order. Folders stay first, and the browser remembers the choice. The date and time a file
was modified now show at every window size, under the file name on phones and in narrow windows.

## December 27, 2026: compressed uploads work on encrypted drives

The mount compresses requests of 1 KB or more. On an encrypted drive whose key remoteSSD holds, which is the default
for new drives, the server did not unpack a compressed batch of small files and answered with an error. The mount
kept those files on the computer and tried again, so they did not reach the drive. The server now unpacks every
compressed request, and the waiting files upload on the next try. No update of the mount or the apps is needed.

## December 18, 2026: the mount shows the drive's real size

`df` and Finder showed every mounted drive as 4 TB with half of it used, whatever the plan. Mount 0.2.6 shows the plan's storage limit as the size and the drive's stored bytes, including the file history kept for 30 days, as used. It reads them from the new `GET /api/size` call, which any key that can read the drive may use (see docs/api.md), and the size refreshes about once a minute. Until the first answer arrives, or on a server that doesn't have the call yet, the mount shows 1 PiB with nothing used.
The Mac and Linux desktop apps 0.1.7 bundle mount 0.2.6, so they show the real size too.

## December 8, 2026: unpack an archive on the server

An agent that can only upload one file per call can now put a whole folder on the drive in three calls. Pack
the folder into one .zip, .tar or .tar.gz, upload it with `upload_link`, and call the new MCP tool
`extract_archive` (HTTP: `POST /d/<drive>/extract?path=<archive>&to=<folder>`). The drive unpacks it on its own
servers as a background job, like a server-side clone, and the folder appears all at once. It reads the format
from the file's contents, refuses entries that would write outside the folder, keeps a key's folder and
read-only limits, and works on encrypted drives whose key remoteSSD holds. A folder that already has files is
refused unless `merge=1`, which keeps the files that exist. Limits: an archive up to 2 GB, 64 MB per file and
500,000 files. See "extract" in docs/api.md.

## December 8, 2026: remotessd cp -r copies folders

`remotessd cp -r ./dir :/dest` uploads a whole folder tree, and `remotessd cp -r :/dir ./local` downloads one (`-R` works too).
Like `cp -r`, a destination that already exists as a folder receives the tree under the source's name. Files copy four at a
time, empty files and empty folders are kept, symlinks are copied as symlinks, `-v` prints one line per file, and the command
ends with a summary and exits 1 if any file failed (CLI 0.2.10).

## December 7, 2026: numbered setup steps on the Connect page

Each tab of the Connect page now lists numbered steps: install, create a key, log in or connect, and a message
to paste to your agent that says what you set up. A Create key button makes the key in place and fills it into
every command. The Node.js requirement and the nvm commands for a missing or old Node are in the install step,
and `install.sh` prints them too.

## December 7, 2026: login ends when you press Enter

`remotessd login` and `remotessd e2ee recover` now stop reading at Enter when you type or paste into a terminal.
Before, they waited for Ctrl+D (CLI 0.2.9). Piped input, such as `echo KEY | remotessd login`, works as before.

## December 5, 2026: new drives start encrypted

Every new drive is now encrypted from the start, with post-quantum encryption: AES-256 for your files, and
ML-KEM with X25519 for every key exchange. remoteSSD holds the drive key, so the web app, AI connectors, the
Python SDK, the mount, download links and search work as before, with nothing to set up. To keep a key on
your own device as well, with a recovery kit, run `remotessd e2ee init` (CLI 0.2.8) or choose "Get a key"
on the Encryption page. From there you can turn on end-to-end mode, which removes remoteSSD's copy. Drives
created before today are unchanged.

## December 5, 2026: fast search on encrypted drives

Encrypted drives whose key remoteSSD holds (the default) now have the same search index as other drives, so
keyword and regex search answer in under a second instead of reading every file: about 0.8 seconds for
5,000 files, down from 30 to 54 seconds. Each file's index entry is stored encrypted with the drive key.
The web app, AI connectors, the Python SDK and CLI 0.2.7 use it. In end-to-end mode the search still runs
on your device, because the server can't read the files.

## December 5, 2026: encrypted drives

An empty drive can now be encrypted: post-quantum encryption, with AES-256 for your files and ML-KEM with
X25519 for every key exchange. File names, contents and hashes are stored encrypted. Turn it on from the
Encryption page in the web app, or with `remotessd e2ee init`, and keep the recovery kit it shows.

- By default remoteSSD holds a copy of the drive key, so the web app, AI connectors (remote MCP), the
  Python SDK, download links and server git clone keep working, including older CLI and mount versions.
- End-to-end mode removes that copy, so only your devices can read the files: `remotessd e2ee end-to-end`,
  or the switch on the Encryption page. In end-to-end mode AI connectors, the Python SDK and download links
  can't read the drive, and each new device or browser needs your approval. `remotessd e2ee server-copy`
  turns it off again.
- Devices are added with `remotessd e2ee link` and `approve`, and removing one re-encrypts the drive with
  a new key. Details: docs/e2ee.md.
- CLI 0.2.6, mount 0.2.5 and desktop 0.1.6 encrypt on the device when they hold a key for the drive. The
  desktop app keeps its key in the system key store.

## December 3, 2026 — server-side search

All plans support keyword and regex search from the web, MCP and HTTP API. CLI 0.2.5 and Python SDK 0.2.3 add regex and continuation cursors. Content matches include file paths and numbered lines within the key’s folder. [Examples and coverage](https://remotessd.com/docs#server-side-search)

## Service: wrong-key limits per drive

- Too many wrong keys from one network now block only the drive they are for, from that network, for a
  minute (429 `ERATE` with `Retry-After`); other drives behind the same address keep working. Wrong keys
  for many different drives from one network still block the network for a minute.
- A key with a made-up drive id is refused with 401 and leaves nothing stored on the service.

## Desktop 0.1.5

The desktop app is at 0.1.5 and still bundles mount 0.2.4; the CLI stays at 0.2.5 and the Python SDK at
0.2.3.

- "Check for updates" now says when a new version is available and downloading, instead of saying
  nothing until the next start.
- While an update downloads, the tray menu shows "Downloading update <version>… N%". When it is ready,
  the menu offers "Restart to install", and a manual check asks whether to restart now or later.
  Restarting handles pending uploads the same way quitting does.
- The app keeps a log file at `~/Library/Logs/remoteSSD/main.log` on macOS (one older copy is kept as
  `main.old.log`). Drive keys and tokens are blanked out of it.

## Mount 0.2.4 and desktop 0.1.4

The mount (`remotessd-mount`, from `install.sh`) is at 0.2.4 and the desktop app, which bundles it, at
0.1.4; the CLI stays at 0.2.5 and the Python SDK at 0.2.3.

- When the drive is over its monthly limit, rate limited, full or refuses the key for the moment, the
  mount keeps the files it could not upload and tries again later, instead of setting them aside as
  refused. The files stay visible in the folder, and a restarted mount tries again at once.
- The desktop tray says why the mount is paused (monthly limit, drive full, key refused or rate limited)
  and when it tries next.
- `remotessd-mount -retry-refused -mount <folder>` sends the files kept in the cache's
  `.remotessd-conflicts` folder again.
- The mount lists folders in pages of 10,000 entries, so very large folders load reliably.

## Mount 0.2.3 and desktop 0.1.3

The mount (`remotessd-mount`, from `install.sh`) is at 0.2.3 and the desktop app, which bundles it, at
0.1.3; the CLI stays at 0.2.5 and the Python SDK at 0.2.3.

- The Mac mount now works when macOS connects from a kernel peer the mount did not list as local; before, the mount could be refused.
- Finder shows the mount folder's name for the drive.
- The Mac app icon has no white border.

## Mount 0.2.2 and desktop 0.1.2

The mount (`remotessd-mount`, from `install.sh`) is at 0.2.2 and the desktop app, which bundles it, at
0.1.2; the CLI stays at 0.2.4 and the Python SDK at 0.2.2.

**More reliable mounts on macOS.** A file's NFS handle now names it by its file id instead of its path:
handles stay valid across renames, moves and uploads, go stale only when the file is deleted or
replaced, and survive a restart of the mount.

- File handles and paths are read in full even when they straddle a network read; before, a handle cut
  short was refused as stale, and `git clone` with a parallel checkout failed on a few files.
- Errors keep their meaning over NFS: `ENOTEMPTY`, `ENAMETOOLONG`, `EFBIG` and others are no longer
  reported as an I/O error.
- `ctime` and `atime` are reported as the drive keeps them, and a truncate advances `ctime`.
- An unmount made from outside (`umount`, ejecting in Finder) is noticed: the mount finishes uploading
  its journal and exits, as it does on a signal.
- Deletion records older than 12 months and expired sign-in rows are purged by the drive's scheduled cleanup.

## 0.2.4

The CLI is at 0.2.4 and the desktop app at 0.1.1; the Python SDK stays at 0.2.2 and the mount at 0.2.1.

**New release signing key.** Releases are now signed with the production ed25519 key
(`release/release-key.pub`). `install.sh`, the CLI and the desktop app carry it and refuse releases
signed with the earlier pre-launch key; clients that carry the earlier key need to be reinstalled once.
`RELEASE_SIGNING_KEY` may now be the key itself (the one-line base64 body of its PEM) as well as the path
of the PEM file, and `scripts/deploy.sh production` signs only against `release/release-key.pub`.

- A whole-drive restore on a drive less than about a minute old answers `409 ETOONEW` ("this drive is too
  new to restore yet; try again in a minute") instead of `500`, and a time before the drive existed is
  `400 EINVAL`.
- CLI: server errors from `restore` (and other commands without a path) are labelled with the command
  instead of `undefined`.

## 0.2.3

The CLI is at 0.2.3 and the Python SDK at 0.2.2.

**Exact point-in-time restore, with undo.** A whole-drive restore to time `t` keeps every change made by
`t` and none after it (the drive records a restore point after changes, at most one a second); before,
it could land up to about a minute early. `POST restore?bookmark=` takes the `undo` bookmark a restore
returns. New: `remotessd restore --at TIME` and `--undo BOOKMARK`, `Drive.restore(at=..., bookmark=...)`,
and "Restore drive to a point in time" with an undo button on the web app's Account page.

## 0.2.2

The CLI (`remotessd` on npm) is at 0.2.2; the Python SDK and the mount stay at 0.2.1.

**CLI.** `remotessd login` without a key says where to create one (the web app's Agent keys page).
`remotessd mount --status` answers "not mounted" (exit code 3) without downloading anything.
`remotessd mount` downloads `remotessd-mount` from the service you logged in to (`<url>/releases`) unless
`REMOTESSD_RELEASES` says otherwise. `remotessd COMMAND --help` shows that command's usage.

**Service.** A new account starts at zero operations: setting it up is no longer counted against it.
Production Checkout uses Stripe Managed Payments.

## 0.2.1

The CLI (`remotessd` on npm), the Python SDK (`remotessd` on PyPI) and the mount are at 0.2.1.

**Signed releases.** `SHA256SUMS`, the `mount/latest` pointer and the desktop update feeds carry ed25519
signatures. `install.sh`, `remotessd mount` and the desktop app refuse a release whose signature does
not check out against the release key built into them. Release files live in an R2 bucket of their own.

**Change feed tickets.** `remotessd watch` and the web app open the change feed with a one-time,
60-second ticket from `POST /api/watch-ticket` instead of putting the key in the URL.

**Mount security.** The macOS NFS server accepts only the user who started the mount, the mount is
controlled through a private socket instead of a TCP port, and it is mounted `nodev` and `nosuid`. Any
link can be created; links another key made that point outside the drive show as read-only files.

**Other changes.** Restoring the whole drive to a point in time needs a signed-in session (agent keys
revert or undelete single files). Secret comparisons run in constant time, and `TEST_KEY` is ignored
on production deployments. Inode numbers and change times stay the same across upload and remount,
which keeps `git status` fast after a restart. Large batches and history cleanup let other requests
run in between, and requests the drive turns away while overloaded are retried.

## 0.1.0

The first release of remoteSSD. The CLI (`remotessd` on npm), the Python SDK (`remotessd` on PyPI), the
mount and the desktop app are all at 0.1.0.

**The drive.** One Durable Object per drive keeps the file tree in SQLite. Small files live in the tree;
larger ones are split by content-defined chunking into immutable chunks in R2, so an edit in the middle
of a big file uploads only the chunks that changed. Cold small files move to packs in R2 while a hot set
stays in SQLite, and the drive refuses writes before SQLite reaches its size limit. Every file has a
version, writes can be conditional on it, and a WebSocket change feed reports every change.

**History.** Every version of every file is kept for 30 days after it is replaced or deleted. Any client
can list versions, read an old one, restore it or undelete a file. Two saves of one text file that
change different lines are merged; otherwise the last save wins and the other stays in history.

**Server-side Git clone.** The drive can clone a Git repository on the server. The files and a
real `.git` folder appear at once, and their contents download when something opens them. Clone jobs
resume where they stopped and keep their memory bounded.

**Mounted folder.** `remotessd-mount` shows the drive as a folder: FUSE on Linux and a local NFS server
on macOS, with no system extension or administrator password. It has an on-disk cache and a write-back
journal; small saves and lock-file renames go ahead of large uploads. `install.sh` installs a released
binary, and `remotessd mount` starts it with the CLI's saved login. Release files are served from R2,
with multi-range requests so AppImage updates download only the blocks that changed.

**Desktop app.** An Electron app for Linux (AppImage and .deb) and macOS (a universal, signed and
notarized DMG) shows the web app in a sandboxed window and runs the mount, with a tray or menu-bar
item that shows the drive's state, Login Items on macOS and automatic updates.

**Clients.** A dependency-free Node CLI, a Python SDK with safe writes and retries, a remote MCP server
with OAuth 2.1 sign-in, and a web app with a Versions panel and a Recently deleted view. All of them
support history and clone.

**Accounts and billing.** Sign-in by email link, session keys and agent keys that can be limited to one
folder, made read-only and set to expire. Agents can sign a person up with `join.txt`. Plans meter
operations by what they cost to serve, and paid plans use Stripe.

---

Open source under [Apache 2.0](https://github.com/Public-Bytes/remotessd). A program of [Public Bytes](https://github.com/Public-Bytes).
