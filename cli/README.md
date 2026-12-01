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
