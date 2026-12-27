"""Python SDK for remoteSSD drives.

    from remotessd import Drive
    d = Drive(key="rssd_...")      # or Drive() to read REMOTESSD_KEY (and REMOTESSD_URL / REMOTESSD_DRIVE)
    d.write("/notes.md", "hello\\n")
    text, version = d.read_text("/notes.md", with_version=True)
    d.update("/notes.md", lambda old: old + "one more line\\n")   # safe write with retries
    old = d.read_version("/notes.md", version=1)                  # history: versions, revert, undelete

Every method makes one or a few HTTPS requests to the drive. Errors are raised as
subclasses of RemoteSSDError (NotFound, Conflict, AuthError, QuotaExceeded, ...).
"""
from __future__ import annotations

import hashlib
import json
import os
import secrets
import random
import re
import threading
import time
from urllib.parse import quote
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, field
from pathlib import Path
from typing import TYPE_CHECKING, BinaryIO, Callable, Optional, Union

if TYPE_CHECKING:
    from datetime import datetime

import httpx

__all__ = [
    "Drive", "Entry", "SearchHit", "RemoteSSDError", "NotFound", "Conflict", "AuthError",
    "QuotaExceeded", "ServerError", "CHUNK", "DEFAULT_URL",
]
__version__ = "0.2.3"

DEFAULT_URL = "https://app.remotessd.com"
CHUNK = 4 * 1024 * 1024  # download ranges, and the biggest chunk an upload is cut into; chunks are listed as [key, size]
SMALL = 8 * 1024 * 1024  # up to this size a file goes up or down in one request


# Content-defined chunking (FastCDC with normalized chunking, 32-bit gear hash), the same as mount/cdc.go
# and worker/src/cdc.js: identical content gives identical chunks in every client, so a chunk stored by
# one client is never uploaded again by another. scripts/test-cdc-cross-client.mjs checks it.
_MIN, _AVG, _MAX = 256 * 1024, 1024 * 1024, CHUNK
_MASK_S, _MASK_L = (0xFFFFFFFF << 10) & 0xFFFFFFFF, (0xFFFFFFFF << 14) & 0xFFFFFFFF  # 22 and 18 high bits


def _gear() -> list:
    x, out = 0x9E3779B9, []
    for _ in range(256):
        x ^= (x << 13) & 0xFFFFFFFF
        x ^= x >> 17
        x ^= (x << 5) & 0xFFFFFFFF
        out.append(x)
    return out


_GEAR = _gear()


def _cut(b: bytes) -> int:
    """Length of the next chunk at the start of b, which holds _MAX bytes or all the rest of the data."""
    n = min(len(b), _MAX)
    if n <= _MIN:
        return n
    h, i, normal = 0, _MIN, min(_AVG, n)
    while i < normal:
        h = ((h << 1) + _GEAR[b[i]]) & 0xFFFFFFFF
        i += 1
        if not h & _MASK_S:
            return i
    while i < n:
        h = ((h << 1) + _GEAR[b[i]]) & 0xFFFFFFFF
        i += 1
        if not h & _MASK_L:
            return i
    return n


def _split(read, size: int) -> list:
    """Chunks [(offset, length, sha256 hex)] of size bytes; read(offset, length) returns bytes."""
    out, buf, off = [], b"", 0
    while off < size:
        if len(buf) < _MAX and off + len(buf) < size:
            buf += read(off + len(buf), min(_MAX - len(buf), size - off - len(buf)))
        n = _cut(buf)
        out.append((off, n, hashlib.sha256(buf[:n]).hexdigest()))
        buf, off = buf[n:], off + n
    return out


class RemoteSSDError(Exception):
    def __init__(self, message: str, status: int = 0, errno: str = "", body: Optional[dict] = None):
        super().__init__(message)
        self.status, self.errno, self.body = status, errno, body or {}


class NotFound(RemoteSSDError):
    pass


class Conflict(RemoteSSDError):
    """A safe write was refused (the file changed, or already exists), or a folder isn't empty.

    `current_version` is the file's version now, when the drive reported it."""

    @property
    def current_version(self) -> Optional[int]:
        return self.body.get("version")


class AuthError(RemoteSSDError):
    pass


class QuotaExceeded(RemoteSSDError):
    pass


class ServerError(RemoteSSDError):
    pass


@dataclass
class Entry:
    path: str
    kind: str  # "file", "dir" or "link"
    size: int
    version: int
    mode: int
    mtime: float  # seconds since the epoch
    raw: dict = field(repr=False, default_factory=dict)

    @property
    def name(self) -> str:
        return self.path.rsplit("/", 1)[-1] or "/"

    @property
    def is_dir(self) -> bool:
        return self.kind == "dir"

    @classmethod
    def _from(cls, d: dict) -> "Entry":
        return cls(path=d["path"], kind={"f": "file", "d": "dir", "l": "link"}.get(d["kind"], d["kind"]),
                   size=d["size"], version=d["version"], mode=d.get("mode", 0), mtime=d.get("mtime", 0) / 1000, raw=d)


@dataclass
class SearchHit:
    path: str
    match: str  # "name" or "content"
    version: int
    size: int
    lines: list  # [(line_number, text)] for content matches


def _norm(path: str) -> str:
    return "/" + "/".join(p for p in str(path).split("/") if p)


class Drive:
    """A connection to one remoteSSD drive.

    url: the drive service (env REMOTESSD_URL, default https://app.remotessd.com)
    key: an agent key (env REMOTESSD_KEY). Sent as `Authorization: Bearer <key>`.
    drive: the drive name (env REMOTESSD_DRIVE, default "-", the key's own drive). An account key
        (rssd_<drive>_...) names its own drive, which is then used instead.
    """

    def __init__(self, url: Optional[str] = None, key: Optional[str] = None, drive: Optional[str] = None,
                 timeout: float = 60.0, client: Optional[httpx.Client] = None):
        self.url = (url or os.environ.get("REMOTESSD_URL") or DEFAULT_URL).rstrip("/")
        self.key = key or os.environ.get("REMOTESSD_KEY", "")
        self.drive = drive or os.environ.get("REMOTESSD_DRIVE") or "-"
        m = re.match(r"rssd_([0-9a-f]{20})_", self.key)
        if m:
            self.drive = m.group(1)
        if not self.url or not self.key:
            raise ValueError("Drive needs a key (pass key= or set REMOTESSD_KEY)")
        self._http = client or httpx.Client(timeout=timeout, http2=False)
        self._http.headers.update({"authorization": f"Bearer {self.key}", "x-client": "python"})

    def close(self) -> None:
        self._http.close()

    def __enter__(self) -> "Drive":
        return self

    def __exit__(self, *exc) -> None:
        self.close()

    # ---------- low level ----------
    def _url(self, op: str) -> str:
        return f"{self.url}/d/{quote(self.drive, safe='')}/{op}"

    def _req(self, method: str, op: str, params: dict, what: str = "", **kw) -> httpx.Response:
        params = {k: v for k, v in params.items() if v is not None}
        for attempt in range(3):
            try:
                r = self._http.request(method, self._url(op), params=params, **kw)
            except httpx.TransportError as e:
                if method == "GET" and attempt < 2:
                    time.sleep(0.3 * (attempt + 1))
                    continue
                raise ServerError(f"network error: {e}") from e
            if r.status_code >= 500 and method == "GET" and attempt < 2:
                time.sleep(0.3 * (attempt + 1))
                continue
            break
        if r.is_success:
            return r
        try:
            body = r.json()
        except ValueError:
            body = {"error": r.text[:200]}
        errno = body.get("errno", "")
        what = what or params.get("path", op)
        msg = f"{what}: {errno or r.status_code} {body.get('error', '')}".strip()
        if r.status_code in (401, 403):
            raise AuthError("key refused", r.status_code, errno, body)
        if r.status_code == 404:
            raise NotFound(f"{what}: not found", 404, errno, body)
        if r.status_code == 409:
            raise Conflict(msg + (f" (current version {body['version']})" if "version" in body else ""), 409, errno, body)
        if r.status_code == 429:
            raise QuotaExceeded("request limit reached", 429, errno, body)
        if r.status_code >= 500:
            raise ServerError(msg, r.status_code, errno, body)
        raise RemoteSSDError(msg, r.status_code, errno, body)

    # ---------- reading ----------
    def stat(self, path: str) -> Entry:
        return Entry._from(self._req("GET", "stat", {"path": _norm(path)}).json())

    def exists(self, path: str) -> bool:
        try:
            self.stat(path)
            return True
        except NotFound:
            return False

    def list(self, path: str = "/") -> list[Entry]:
        entries, cursor = [], None
        while True:  # a folder comes in pages of 1000 entries
            b = self._req("GET", "list", {"path": _norm(path), "limit": 1000, "cursor": cursor}).json()
            entries += b["entries"]
            cursor = b.get("next")
            if not cursor:
                return sorted((Entry._from(e) for e in entries), key=lambda e: e.path)

    def read(self, path: str, offset: int = 0, length: Optional[int] = None, with_version: bool = False):
        """Bytes of a file, or of the range [offset, offset+length). Big files are fetched in 4 MB parts."""
        path = _norm(path)
        if offset == 0 and length is None:
            r = self._req("GET", "read", {"path": path}, headers={"range": f"bytes=0-{SMALL - 1}"})
            md = json.loads(r.headers.get("x-meta", "{}"))
            if md.get("size", 0) <= SMALL:
                return (r.content, md["version"]) if with_version else r.content
            length = md["size"]
        if length is not None and length <= 0:
            return (b"", self.stat(path).version) if with_version else b""
        if length is not None and length <= SMALL:
            r = self._range(path, offset, offset + length - 1)
            data, ver = (r.content, json.loads(r.headers["x-meta"])["version"]) if r is not None else (b"", None)
            return (data, ver) if with_version else data
        st = self.stat(path)
        end = st.size if length is None else min(st.size, offset + length)
        parts = list(range(offset, end, CHUNK))

        def get(a: int) -> bytes:
            r = self._range(path, a, min(end, a + CHUNK) - 1)
            if r is None:
                return b""
            if json.loads(r.headers["x-meta"])["version"] != st.version:
                raise Conflict(f"{path}: changed while reading; try again", 409, "ECONFLICT", {})
            return r.content

        with ThreadPoolExecutor(4) as ex:
            data = b"".join(ex.map(get, parts))
        return (data, st.version) if with_version else data

    def _range(self, path: str, a: int, b: int, sel: Optional[dict] = None) -> Optional[httpx.Response]:
        try:
            return self._req("GET", "read", {"path": path, **(sel or {})}, headers={"range": f"bytes={a}-{b}"})
        except RemoteSSDError as e:
            if e.status == 416:
                return None
            raise

    def read_text(self, path: str, encoding: str = "utf-8", with_version: bool = False):
        data, v = self.read(path, with_version=True)
        return (data.decode(encoding), v) if with_version else data.decode(encoding)

    def download(self, path: str, dest: Union[str, Path]) -> Entry:
        """Copy a drive file to a local file, in 4 MB parts for big files, without holding it all in memory."""
        path, dest = _norm(path), Path(dest)
        st = self.stat(path)
        # A random name, created exclusively: a name another user could guess would let them plant a link there.
        tmp = dest.with_name(f".{dest.name}.remotessd-{secrets.token_hex(8)}")
        fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_BINARY", 0), 0o666)
        try:
            with open(fd, "wb") as f:
                f.truncate(st.size)

                def get(a: int) -> None:
                    r = self._range(path, a, min(st.size, a + CHUNK) - 1)
                    if r is None:
                        return
                    if json.loads(r.headers["x-meta"])["version"] != st.version:
                        raise Conflict(f"{path}: changed while copying; try again", 409, "ECONFLICT", {})
                    with open(tmp, "r+b") as g:
                        g.seek(a)
                        g.write(r.content)

                with ThreadPoolExecutor(4) as ex:
                    list(ex.map(get, range(0, st.size, CHUNK)))
            os.replace(tmp, dest)
        finally:
            if tmp.exists():
                tmp.unlink()
        return st

    def search_page(self, query: str, path: str = "/", where: str = "both", limit: int = 50,
                    *, regex: bool = False, cursor: Optional[str] = None) -> dict:
        """Search one page. Follow cursor and inspect partialReasons for coverage."""
        return self._req("GET", "search", {"q": query, "path": _norm(path), "in": where,
                         "limit": limit, "regex": "1" if regex else None, "cursor": cursor}, what="search").json()

    def search(self, query: str, path: str = "/", where: str = "both", limit: int = 50,
               *, regex: bool = False) -> list[SearchHit]:
        """Return up to limit hits. Use search_page for explicit coverage information."""
        b = self.search_page(query, path, where, limit, regex=regex)
        while b.get("cursor") and len(b["results"]) < min(max(limit, 1), 200):
            page = self.search_page(query, path, where, min(limit, 200) - len(b["results"]),
                                    regex=regex, cursor=b["cursor"])
            b["results"].extend(page["results"])
            b["cursor"] = page.get("cursor")
        return [SearchHit(path=x["path"], match=x["match"], version=x["version"], size=x["size"],
                          lines=[(l["line"], l["text"]) for l in x.get("lines", [])]) for x in b["results"]]

    # ---------- history ----------
    def versions(self, path: str, limit: Optional[int] = None, before: Optional[int] = None) -> dict:
        """A file's saved versions, newest first; history is kept 30 days after a version stops being current.

        Returns {"path", "current", "versions", "next"}. "current" is the file's meta now (None if it is
        deleted). Each entry in "versions" has vid, version, saved, ended (ms since the epoch), size,
        by/byName (the key that saved it), how (None, "merge", "restore" or "delete") and deleted.
        Pass before=next to get the page after this one."""
        return self._req("GET", "versions", {"path": _norm(path), "limit": limit, "before": before}).json()

    def read_version(self, path: str, vid: Optional[int] = None, version: Optional[int] = None) -> bytes:
        """Bytes of an old version, picked by vid (from versions()) or by version number."""
        if (vid is None) == (version is None):
            raise ValueError("pass exactly one of vid and version")
        path, sel = _norm(path), {"vid": vid, "version": version}
        r = self._req("GET", "read", {"path": path, **sel}, headers={"range": f"bytes=0-{SMALL - 1}"})
        size = json.loads(r.headers.get("x-meta", "{}")).get("size", 0)
        if size <= SMALL:
            return r.content

        def get(a: int) -> bytes:
            rr = self._range(path, a, min(size, a + CHUNK) - 1, sel)
            return rr.content if rr is not None else b""

        with ThreadPoolExecutor(4) as ex:
            return r.content + b"".join(ex.map(get, range(SMALL, size, CHUNK)))

    def revert(self, path: str, vid: int, if_version: Optional[int] = None) -> Entry:
        """Make old version `vid` the file's content again, saved as a new version (history keeps
        everything). Also brings back a deleted file. With if_version, raises Conflict if the file is no
        longer at that version."""
        return Entry._from(self._req("POST", "revert", {"path": _norm(path), "vid": vid, "ifVersion": if_version}).json())

    def undelete(self, path: str) -> Entry:
        """Bring back a deleted file with its last content. Raises Conflict if a file is there now and
        NotFound if there is nothing to bring back."""
        return Entry._from(self._req("POST", "undelete", {"path": _norm(path)}).json())

    def deleted(self, path: str = "/", limit: Optional[int] = None) -> list[dict]:
        """Files deleted in the last 30 days under the folder `path` (recursive) that do not exist now,
        newest delete first. Each has path, deletedAt (ms), by, byName, size, and vid/version of the last
        content (pass the vid to revert or read_version)."""
        return self._req("GET", "deleted", {"path": _norm(path), "limit": limit}).json()["files"]

    def restore(self, at: Union[None, int, float, str, "datetime"] = None, bookmark: Optional[str] = None) -> dict:
        """Roll the whole drive back to a moment in the last 30 days, or to a bookmark from an earlier
        restore (its "undo"). Pass exactly one of `at` (a datetime, an ISO 8601 string, or ms since the
        epoch) and `bookmark`. Needs a signed-in session key: agent keys get AuthError (they can revert
        or undelete single files instead).

        Returns {"bookmark", "undo", "how", "at", "exact"}. Keep "undo": restore(bookmark=undo) puts back
        what the restore rolled away. how is "recorded" (every change made by `at` is kept and none after
        it; "at" is the time of the last change kept), "approximate" (a time before the drive's first
        restore point) or "bookmark"."""
        if (at is None) == (bookmark is None):
            raise ValueError("pass exactly one of at and bookmark")
        if bookmark is not None:
            params: dict = {"bookmark": bookmark}
        else:
            if isinstance(at, str):
                from datetime import datetime as _dt
                at = _dt.fromisoformat(at.replace("Z", "+00:00"))
            if hasattr(at, "timestamp"):
                if at.tzinfo is None:
                    raise ValueError("at: give a timezone-aware datetime (for example with tzinfo=timezone.utc)")
                at = at.timestamp() * 1000
            params = {"t": int(at)}
        return self._req("POST", "restore", params).json()

    # ---------- writing ----------
    def write(self, path: str, data: Union[bytes, str, BinaryIO], if_version: Optional[int] = None) -> Entry:
        """Create or replace a whole file. Last save wins unless if_version is given.

        if_version=N saves only if the file is still at version N (a safe write); if_version=0 saves
        only if the file does not exist. Raises Conflict otherwise, and nothing is written."""
        path = _norm(path)
        if isinstance(data, str):
            data = data.encode()
        if not isinstance(data, (bytes, bytearray, memoryview)):
            data = data.read()
        data = bytes(data)
        if len(data) <= SMALL:
            return Entry._from(self._req("POST", "write", {"path": path, "ifVersion": if_version}, content=data).json())
        return self._upload_chunked(path, lambda off, n: data[off:off + n], len(data), if_version)

    def _chunk_prefix(self) -> str:
        """The drive's own name, which starts every chunk key; a key for "-" is asked who it belongs to."""
        if self.drive != "-":
            return self.drive
        return self._http.get(f"{self.url}/api/me").json()["drive"]

    def _upload_chunked(self, path: str, read, size: int, if_version: Optional[int]) -> Entry:
        """Cut the data into content-defined chunks and commit their list. The drive answers with the
        chunks it lacks, only those go up (4 at a time), and a second commit finishes the file."""
        prefix = self._chunk_prefix()
        pieces = [(f"{prefix}/c/{h}", off, n) for off, n, h in _split(read, size)]

        def commit() -> Entry:
            return Entry._from(self._req("POST", "commit", {"path": path, "ifVersion": if_version},
                                         json={"size": size, "chunks": [[k, n] for k, _, n in pieces]}).json())
        try:
            return commit()
        except Conflict as e:
            if e.errno != "EMISSING":
                raise
            missing = set(e.body["missing"])

        def put(p) -> None:
            self._req("PUT", "chunk", {"path": path}, content=read(p[1], p[2]))

        with ThreadPoolExecutor(4) as ex:
            list(ex.map(put, [p for p in {p[0]: p for p in pieces}.values() if p[0] in missing]))
        return commit()

    def upload(self, src: Union[str, Path], path: str, if_version: Optional[int] = None) -> Entry:
        """Copy a local file to the drive. A big file is cut into chunks by content and only the chunks
        the drive does not have yet are sent."""
        src = Path(src)
        size = src.stat().st_size
        if size <= SMALL:
            return self.write(path, src.read_bytes(), if_version)
        lock = threading.Lock()
        with open(src, "rb") as f:
            def read(off: int, n: int) -> bytes:
                with lock:
                    f.seek(off)
                    return f.read(n)
            return self._upload_chunked(_norm(path), read, size, if_version)

    def safe_write(self, path: str, data: Union[bytes, str], expected_version: int) -> Entry:
        """Save only if the file is still at expected_version (0 = must not exist). Raises Conflict if not."""
        return self.write(path, data, if_version=expected_version)

    def update(self, path: str, change: Callable[[str], str], retries: int = 50, create: bool = True,
               encoding: str = "utf-8") -> Entry:
        """Read-modify-write with safe writes: read the file, apply `change` to its text, save only if
        nobody saved in between, and on a conflict read again and retry. `change` must be safe to call
        more than once. A missing file starts as "" when create is True."""
        path = _norm(path)
        for attempt in range(retries):
            try:
                text, version = self.read_text(path, encoding, with_version=True)
            except NotFound:
                if not create:
                    raise
                text, version = "", 0
            try:
                return self.write(path, change(text).encode(encoding), if_version=version)
            except Conflict:
                time.sleep(min(0.05 * (attempt + 1), 0.5) * (0.5 + random.random()))
        raise Conflict(f"{path}: still changing after {retries} tries", 409, "ECONFLICT", {})

    def append(self, path: str, text: str, **kw) -> Entry:
        """Append text to a file with safe writes (no other writer's change is lost)."""
        return self.update(path, lambda old: old + text, **kw)

    def mkdir(self, path: str, parents: bool = False) -> None:
        parts = [p for p in _norm(path).split("/") if p]
        start = 1 if parents else len(parts)
        for i in range(start, len(parts) + 1):
            p = "/" + "/".join(parts[:i])
            try:
                self._req("POST", "mkdir", {"path": p})
            except Conflict:
                if not parents or self.stat(p).kind != "dir":
                    raise

    def move(self, src: str, dst: str) -> Entry:
        """Move or rename a file or folder in one atomic step. Replaces an existing file at dst."""
        return Entry._from(self._req("POST", "mv", {"path": _norm(src), "to": _norm(dst)}).json())

    def delete(self, path: str, recursive: bool = False, if_version: Optional[int] = None) -> None:
        """Delete a file or link, or an empty folder (or a whole tree with recursive=True)."""
        path = _norm(path)
        try:
            self._req("POST", "rm", {"path": path, "ifVersion": if_version})
            return
        except RemoteSSDError as e:
            if e.errno != "EISDIR":
                raise
        if recursive:  # the server deletes a few thousand entries per request
            while self._req("POST", "rmtree", {"path": path}).json()["more"]:
                pass
            return
        self._req("POST", "rmdir", {"path": path})

    # ---------- server-side clone ----------
    def clone(self, url: str, path: Optional[str] = None, ref: Optional[str] = None, depth: Optional[int] = None,
              token: Optional[str] = None, wait: bool = True, timeout: float = 1800,
              progress: Optional[Callable[[dict], None]] = None) -> dict:
        """Clone a Git repository into the drive on the server side and return the job.

        Nothing is downloaded here: the working tree and a real .git folder appear in the drive at once.
        `path` defaults to /<repository name>; `depth` defaults to 1 (0 = full history); `token` is for a
        private repository and is kept only while the job runs. With wait=True, polls until the job is done
        (calling progress(job) on every poll) and raises RemoteSSDError if it failed.
        """
        if path is None:
            path = "/" + re.sub(r"\.git$", "", url.rstrip("/").rsplit("/", 1)[-1] or "repo")
        body = {k: v for k, v in {"url": url, "path": _norm(path), "ref": ref, "depth": depth, "token": token}.items() if v is not None}
        job = self._req("POST", "clone", {}, what=_norm(path), json=body).json()
        end = time.monotonic() + timeout
        while wait and job.get("state") not in ("done", "failed"):
            if time.monotonic() > end:
                raise RemoteSSDError(f"clone job {job['job']} still {job.get('state')} after {timeout}s", 0, "ETIMEDOUT", job)
            time.sleep(1.5)
            job = self.clone_status(job["job"])
            if progress:
                progress(job)
        if job.get("state") == "failed":
            raise RemoteSSDError(f"clone failed: {job.get('error')}", 0, "EFAILED", job)
        return job

    def clone_status(self, job: Optional[str] = None) -> dict:
        """One clone job's state (queued, running, done or failed, with progress), or {"jobs": [...]} without a job id."""
        return self._req("GET", "clone", {"job": job}, what="clone").json()
