# remotessd

Python client for [remoteSSD](https://remotessd.com), a shared drive for people and AI agents.
Python 3.10 or later; the only dependency is [httpx](https://www.python-httpx.org/).

AI agents setting up a drive for someone: follow https://remotessd.com/join.txt.

## Install

```sh
pip install remotessd
```

## Connect with an agent key

Every request is authenticated with a key, sent as `Authorization: Bearer <key>`. Use an agent key
(`rssd_...`), made in the remoteSSD app or with `POST /api/keys`. An agent key can be limited to one
folder, made read-only and set to expire. Drives use post-quantum encryption, and the SDK reads and
writes them the same way.

```python
from remotessd import Drive

d = Drive(key="rssd_...")
```

`Drive()` with no arguments reads the same environment variables as the `remotessd` command-line
client:

| Variable | Default | Meaning |
| --- | --- | --- |
| `REMOTESSD_KEY` | (required) | The agent key. |
| `REMOTESSD_URL` | `https://app.remotessd.com` | The drive service. Set it to use your own deployment. |
| `REMOTESSD_DRIVE` | `-` | The drive name. `-` means the drive the key belongs to. |

Arguments win over environment variables: `Drive(url=..., key=..., drive=..., timeout=60.0)`. A
`Drive` holds an HTTP connection pool; close it with `d.close()` or use it as a context manager:

```python
with Drive() as d:
    print([e.name for e in d.list("/")])
```

## Reading

```python
for e in d.list("/docs"):                 # Entry: path, name, kind ("file", "dir", "link"), size, version, mode, mtime
    print(e.name, e.kind, e.size, e.version)

d.stat("/docs/a.txt")                     # one Entry; raises NotFound if missing
d.exists("/docs/a.txt")                   # True or False

data = d.read("/docs/a.txt")              # bytes
part = d.read("/docs/a.txt", offset=100, length=50)
text, version = d.read_text("/docs/a.txt", with_version=True)

d.download("/isos/big.iso", "big.iso")    # streamed to disk in 4 MB parts
for hit in d.search("TODO", path="/src"): # by name and UTF-8 text content
    print(hit.path, hit.match, hit.lines)
```

## Search by keyword or regex

```python
cursor = None
while True:
    page = d.search_page(r"invoice_[0-9]+", path="/logs", where="content", regex=True, cursor=cursor)
    for hit in page["results"]:
        for line in hit["lines"]:
            print(hit["path"], line["line"], line["text"])
    if page["partialReasons"]:
        print("Partial coverage", page["partialReasons"])
    cursor = page["cursor"]
    if not cursor:
        break
```

Use `d.search("invoice")` for a list of keyword hits. [Search limits](https://remotessd.com/docs#server-side-search)

## Writing

```python
d.write("/notes.md", "hello\n")           # create or replace; str, bytes or a binary file object
d.upload("big.iso", "/isos/big.iso")      # big files are cut into chunks by content, only the chunks the drive lacks go up, and the file appears all at once
d.mkdir("/a/b/c", parents=True)
d.move("/a/b", "/a/renamed")              # atomic move or rename
d.delete("/a", recursive=True)
```

A plain `write` is last-save-wins. Each file has a `version` that goes up by one on every save, so
several agents can share a file without losing each other's changes.

### Safe writes

`safe_write` saves only if the file is still at the version you read. Otherwise it raises `Conflict`
and writes nothing; read again, redo the change and retry. Version `0` means "only if the file does not
exist".

```python
from remotessd import Conflict

while True:
    text, version = d.read_text("/shared/todo.md", with_version=True)
    try:
        d.safe_write("/shared/todo.md", text + "- new item\n", version)
        break
    except Conflict as e:
        print("someone saved first; now at version", e.current_version)

d.safe_write("/shared/new.md", "first\n", 0)   # create only, Conflict if it already exists
```

`update` and `append` run that loop for you:

```python
d.update("/shared/todo.md", lambda text: text.replace("[ ]", "[x]", 1))
d.append("/shared/log.md", "one more line\n")
```

The function passed to `update` may be called more than once, so it should only compute the new text.

## Versions and restore

Every saved version of every file is kept for 30 days after it stops being current, including deleted
files.

```python
h = d.versions("/notes.md")               # {"current", "versions": [...], "next"}, newest first
for v in h["versions"]:
    print(v["vid"], v["version"], v["saved"], v["size"], v["byName"], v["how"])
older = d.versions("/notes.md", before=h["next"])   # next page

old = d.read_version("/notes.md", version=3)        # or vid=...
d.revert("/notes.md", h["versions"][1]["vid"])      # the old content becomes a new version
d.revert("/notes.md", vid, if_version=h["current"]["version"])   # safe: Conflict if it changed

for f in d.deleted("/docs"):              # files deleted in the last 30 days that don't exist now
    d.undelete(f["path"])                 # brings back the last content; Conflict if a file is there now

# The whole drive back to a moment in the last 30 days (needs a signed-in session key, not an agent key).
r = d.restore(at="2026-12-01T09:30:00Z")  # or a timezone-aware datetime, or ms since the epoch
d.restore(bookmark=r["undo"])             # undo it
```

## Errors

Every error is a subclass of `RemoteSSDError`, which carries `.status` (HTTP status), `.errno` (for
example `ECONFLICT`, `EEXIST`, `ENOTEMPTY`) and `.body` (the JSON response).

| Exception | When |
| --- | --- |
| `NotFound` | The path, or the old version asked for, doesn't exist. |
| `Conflict` | A safe write or safe delete was refused, the file already exists, or a folder isn't empty. `.current_version` is the file's version now, when known. |
| `AuthError` | The key is wrong, expired, or not allowed to do this (HTTP 401 or 403). |
| `QuotaExceeded` | The request limit was reached (HTTP 429). |
| `ServerError` | A network error or a 5xx response. Reads are retried twice before this is raised. |

`Drive()` raises `ValueError` when no key is given.

## Links

- Website: https://remotessd.com
- Agent setup: https://remotessd.com/join.txt
- Command-line client: `npm install -g remotessd`

---

Open source under [Apache 2.0](https://github.com/Public-Bytes/remotessd). A program of [Public Bytes](https://github.com/Public-Bytes).
