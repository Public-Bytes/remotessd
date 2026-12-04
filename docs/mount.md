# The mounted folder: when your changes are safe, and when others see them

`remotessd-mount` shows a drive as a folder. Changes you make in it go first to a journal on your
own disk and then, in the background, to the drive. This page says exactly what each call
guarantees.

## What a call guarantees when it returns

| Call | When it returns | Safe against |
| --- | --- | --- |
| `close()` of a file you wrote | The file is written to the local journal | The mount program crashing or being killed. A power cut can lose the last few milliseconds of saves, as with a local disk. |
| `fsync()`, `fdatasync()` on a file or folder | The change, and every change made before it, is flushed to the local journal on disk | Crashes and power cuts. This is the same guarantee a local SSD gives. It does not wait for the upload. |
| `mkdir`, `rename`, `unlink`, `rmdir`, `chmod`, `utimes`, `symlink` | The change is in the local journal | The mount program crashing. An `fsync` afterwards makes it safe against power cuts too. |
| `fsync()` of the mount's root folder, or `sync <mountpoint>` | Everything in the journal is on the drive | Losing this computer. |
| `remotessd-mount -sync -cache <dir>` | Everything in the journal is on the drive (or the timeout passed) | Losing this computer. |

After a crash or power cut, the next start of the mount replays the journal and finishes the uploads.
A damaged journal record is skipped, and a file whose saved copy is damaged is moved to
`<cache>/.remotessd-conflicts` with a note. It is never uploaded as a damaged file.

## File attributes

A file keeps the inode number and change time (`ctime`) it had when it was created, through its upload
and after the mount restarts, even with an empty cache: the drive stores both. Modification times have
millisecond precision. Tools that compare these attributes with what they saved earlier, such as git's
index, see an unchanged file as unchanged, so the first `git status` after a clone or a restart only
reads attributes.

## Lock files

Files whose names end in `.lock` (git's `index.lock`, `HEAD.lock` and ref locks, and similar) work
across computers:

- Creating a lock file with `O_EXCL` is checked on the drive at once, so two computers can't both
  hold the same lock. git's "index.lock exists" message works between computers.
- A lock file's content is on the drive before `close()` returns.
- When a lock file is renamed into place (`index.lock` to `index`), the rename on your computer
  returns at once. On the drive it waits only for what it depends on, and goes ahead of other
  uploads:
  - in a git repository, the objects and refs written before it in the same repository (a
    `config.lock`, and a `HEAD.lock` that names a branch rather than a commit, wait for nothing
    else). Other computers never see a ref or index that names objects that aren't on the drive
    yet;
  - for any other lock file, the changes made before it in the lock's folder and below.

  Until then the drive still holds the lock file, so other computers see the lock as held.
- Taking the same lock again on your computer waits until the drive has the earlier rename.

Other files created with `O_EXCL` are checked against the drive when they upload. If another
computer created the same name in between, the last save wins and the other version stays in the
drive's history. Start the mount with `-excl-async=false` to check every exclusive create on the
drive at create time instead (slower: one round trip per file).

## When other computers see a change

A save is sent after a short wait: 20 ms, or 300 ms when the same file was saved in the last half
second (so a file saved over and over is uploaded once). Other computers learn about it from the
change feed as soon as the drive has it. Changes to different files upload in parallel, in any
order. Changes to the same file or name reach the drive in the order you made them, and a new
folder reaches it before a rename or delete inside it.

Small changes go ahead of a backlog. When a program writes many files at once (a clone, an unpack,
`npm install`), its changes queue up and upload in the order they were made. A save of up to 4 MB,
or a rename, delete or new folder, from a program that made at most 32 changes in the last second
(an editor, a shell, a single `git commit`) is sent ahead of that queue, together with anything it
has to follow by the rules above. So is anything a program waits for (a lock file, `fsync` of a
lock file, `sync`).

A file saved the way editors save (write a temporary file, then rename it over the original) reaches
other computers as a new file, as it would on a local disk: a program there that has the old file open
keeps reading the old version, and the next open gets the new one. A read never mixes two versions.

## Two computers save the same file

Every upload says which version of the file it started from. If the drive has a newer version by then:

- A text file whose changes are on different lines is merged on the drive: the file holds both
  changes, on both computers. The saving computer drops its own copy and reads the merged file.
- If the changes overlap, or the file isn't text, the last save wins, and the other version stays in
  the drive's history, where any client can list it and bring it back. No conflict copies are made.

`remotessd-mount -status -cache <dir>` shows what is still waiting to upload, the saves merged
(`merged`), the saves that replaced a change made elsewhere (`conflicts`), refused uploads and the last
error.

When the drive answers that it can't take a save for now (the monthly limit is used up, a rate limit,
storage is full, or it refuses the key for the moment), the save stays in the journal and the file
stays visible in the mount. The mount waits for the `Retry-After` the drive sent, else up to 10
minutes, then tries again by itself, and it tries again at once when the mount starts. While it waits,
`-status` shows `held` (`quota`, `full`, `key` or `rate`) and `retryAt`. When storage is full only file content waits, so
deletes still go through. Only answers that can't change, such as a folder outside the key's scope or a
read-only key, keep the content in `<cache>/.remotessd-conflicts`. `remotessd-mount -retry-refused
-cache <dir> -mount <dir>` writes those files back into the running mount to be sent again.

## Options

| Option | Default | Meaning |
| --- | --- | --- |
| `-writeback` | on | Journal changes and upload in the background. Off: every change waits for the drive. |
| `-excl-async` | on | Exclusive creates of files other than `*.lock` are checked at upload. |
| `-lock-barrier` | on | A lock file's rename reaches the drive only after the changes it depends on (see Lock files). |
| `-close-fsync` | off | `close()` also waits for the journal fsync (safe against power cuts at every close, slower). |
| `-retry-refused` | off | Write the files kept in `.remotessd-conflicts` back under `-mount` and exit. |
| `-drain-timeout` | 2m | On unmount, how long to wait for pending uploads. They resume at the next mount either way. |
| `-symlinks` | `inside` | `inside`: see Symbolic links and devices. `all`: show every link as a link. |
| `-allow-devices` | off | Let programs create device nodes on the drive (they never act as devices here). |
| `-stats` | (socket) | The local control endpoint; see Control endpoint. |
| `-nfs-other-perms` | off | macOS: report group and other permission bits as stored instead of owner bits only. |

## Symbolic links and devices

Anyone who can write to the drive can create links in it, and a link is followed by the computer that
opens it. The drive records which key made each link, so by default a link is shown as a link if either:

- its target is relative and stays inside the drive: any `..` parts come first and climb no higher
  than the drive's top folder (`../lib/x` from a subfolder, `node_modules/.bin/tool` links); or
- it was made with the same key the mount uses, on this computer or another one. Tools that make
  absolute links, such as `python3 -m venv` (`.venv/bin/python -> /usr/bin/python3`), work as usual.

Any other link, absolute (`/home/me/.bashrc`) or climbing out of the drive and made with another key,
is shown as a small read-only file whose content is the link's text, and the mount logs it. Making any
link on the mount is allowed. The drive keeps links unchanged, so a link shown as a file on one mount
is a link on a mount with the key that made it, or on one with `-symlinks=all`, which shows every link
as it is; use that only for a drive no one else writes to. Links made before the drive recorded their
key count as made with another key.

The mount is `nodev` and `nosuid`, so a device node or setuid file on the drive never acts as one, and
creating a device node (`mknod` of a character or block device) is refused unless the mount runs with
`-allow-devices`. On Linux, FIFOs and sockets can still be created; on a Mac they can't (see below).

## What the mount doesn't support

These differ from a local disk on purpose and are not planned for this version:

- **Owners:** every file belongs to the user who runs the mount. `chown` to another user is refused on
  Linux and ignored on a Mac.
- **Hard links:** `link()` is refused. Symbolic links work (see above).
- **Device nodes:** refused unless the mount runs with `-allow-devices` (Linux), and never usable as
  devices (`nodev`).
- **setuid, setgid and sticky bits:** dropped on Linux and on a Mac. The mount is `nosuid`, so they
  would never take effect; a `chmod` that sets them doesn't keep them (Linux keeps the setuid bit of a
  file, which still has no effect).
- **Times finer than a millisecond** are rounded to the millisecond.
- **On a Mac only:**
  - FIFOs and sockets can't be created: `mkfifo`, `mknod` of a FIFO and `bind` of a unix socket fail
    with `EACCES`. The macOS NFS client doesn't create them on an NFS version 3 share.
  - Paths longer than 1,024 bytes (`PATH_MAX` on macOS) can't be used; the system refuses them before
    they reach the mount.
  - By default the mount reports the owner's permission bits only (`-nfs-other-perms` reports them all;
    see below).

## Control endpoint

`remotessd-mount -status`, `-sync`, the CLI and the desktop app talk to a running mount through
`control.sock`, a unix socket in the `-cache` directory, which the mount keeps at mode 0700. Only the
user who runs the mount can reach it. When the cache folder's path is too long for a socket (104 bytes on macOS, 108 on
Linux), the socket is made in `/tmp/remotessd-<uid>-<hash>/` instead, a 0700 folder of that user's,
and `status.json` in the cache folder names it. `-stats host:port` serves it on TCP instead: then every request
needs `Authorization: Bearer <token>` with the token in `<cache>/control-token` (mode 0600, new at every
start), and a `Host` header naming the loopback address and port, so a web page can't reach it through
DNS rebinding.

## macOS

macOS has no built-in way for a program to act as a file system without a kernel extension, except
Apple's FSKit (macOS 15.4 and later) and network shares. `remotessd-mount` uses a network share: it
serves the drive as an NFS version 3 server on `127.0.0.1` and mounts it with the system's own NFS
client (`-nfs`, the default on macOS). Nothing is installed in the system and no administrator
password is needed. The journal, write-back, caches and change feed are the same code as on Linux.

- Other users of the Mac can't use the server. It accepts a connection only when the socket at the
  other end belongs to the user who started the mount or to root (looked up in the kernel's table of
  TCP connections; the system's NFS client opens its socket for the mounting user), answers NFS calls
  only with that user's (or root's) credentials, mounts only a random export path made for each
  session, and signs every file handle with a per-session secret, so a handle can't be guessed or
  forged. The mounted folder is mode 0700 and the
  mount reports owner permission bits only (`-nfs-other-perms` reports them all).
- `close()` and `fsync()`: the server answers writes as unstable and the NFS client sends a commit on
  `close()` and `fsync()`; the commit puts the file in the journal and flushes it, so the guarantees in
  the table above hold. If the mount program dies before a commit, the restarted server has a new write
  verifier and the client sends the data again.
- If the mount program stops, the folder stays mounted and programs using it wait (the mount is
  `hard`). Starting `remotessd-mount` again with the same `-cache` takes over the same port and the
  folder carries on, with no lost saves. `umount <folder>`, ejecting the folder in Finder, or SIGTERM
  to the program ends it cleanly: the program notices an unmount within about 2 seconds, finishes the
  pending uploads (up to `-drain-timeout`) and exits.
- Other computers' changes show within about a second: the NFS client keeps attributes for at most
  `-ttl` (1 s).
- Locks (`flock`, `fcntl`) work between programs on this Mac only (`locallocks`), as on Linux.
- Spotlight doesn't index the folder (`mdutil -s` reports indexing disabled) and Time Machine skips it,
  as for any network volume.
- Only what programs read is downloaded. Finder's icon and gallery views show previews, and macOS reads
  part of each file shown to make one: about 1 MB of an image, and often a whole PDF. Files not shown,
  and files in folders not opened, aren't read. Over NFS the mount can't tell which program reads, so
  it doesn't read ahead across a folder, and reads ahead in a file only once the file is read in order
  past its first 4 MB.
- File handles name a file by its inode number, not its path: a file renamed or moved with its folder
  while a program has it open stays usable through the open file, as on a local disk. A handle becomes
  stale only when its file is deleted or replaced by another file under its name (on this Mac or on
  another computer).
- Limits: uploads aren't prioritized per program, since an NFS server doesn't see which program made a
  call. Finder keeps extended attributes in `._name` files, which are
  synced like other files.

---

Open source under [Apache 2.0](https://github.com/Public-Bytes/remotessd). A program of [Public Bytes](https://github.com/Public-Bytes).
