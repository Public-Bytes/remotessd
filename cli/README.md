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
remotessd login --key rssd_...          # or leave out --key and paste it on stdin
```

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
remotessd cp ./big.iso :/isos/big.iso          copy; the drive side starts with a colon, - is stdin/stdout
remotessd put PATH [FILE|-] [--if-unchanged V | --if-absent]
                                               write FILE or stdin; safe writes refuse if the file changed
remotessd mv SRC DST                           move or rename (atomic)
remotessd rm [-r] PATH                         delete a file or folder
remotessd mkdir [-p] PATH                      create a folder
remotessd search [--path DIR] [--in name|content] [--limit N] [--json] QUERY
remotessd watch [--json]                       print changes as they happen
remotessd help
```

## Mount the drive as a folder (Linux)

```sh
remotessd mount                 # ~/remoteSSD; or remotessd mount /some/folder
remotessd mount --status        # pending uploads, conflicts, last error
remotessd unmount               # waits until pending uploads are on the drive
remotessd mount --enable        # mount now and at every login (systemd user service)
remotessd mount --disable       # stop mounting at login
```

`mount` runs `remotessd-mount`, the native FUSE client, with the saved login. If it isn't on `PATH`
(or named by `REMOTESSD_MOUNT_BIN`), it is downloaded from `REMOTESSD_RELEASES` (default
`https://app.remotessd.com/releases`), checked against the release's `SHA256SUMS` and installed in
`REMOTESSD_INSTALL_DIR` (default `~/.local/bin`, or `/usr/local/bin` as root). FUSE 3 must be installed
(`sudo apt-get install fuse3`). The cache and journal live in `~/.cache/remotessd/mount-<drive>`, and the
log next to them. `--enable` writes `~/.config/systemd/user/remotessd-mount.service`; stopping or
restarting the service lets the mount upload what is pending first (up to 2 minutes). To mount at boot
without logging in, also run `loginctl enable-linger`.

Safe update loop: `remotessd cat -v F > f 2> ver`, edit `f`, then
`remotessd put F f --if-unchanged "$(cut -d' ' -f2 ver)"`; on exit code 4, read again and retry.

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
