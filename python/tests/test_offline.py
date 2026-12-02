"""Tests for the remotessd SDK that need no drive: requests go to an in-process mock transport.

    pytest -q python/tests/test_offline.py
"""
import json

import httpx
import pytest

import remotessd
from remotessd import AuthError, Conflict, Drive, NotFound, QuotaExceeded, ServerError

ENTRY = {"path": "/a.txt", "kind": "f", "size": 5, "version": 2, "mode": 420, "mtime": 1_800_000_000_000}


def drive(handler, **kw):
    return Drive(key=kw.pop("key", "test-key"), client=httpx.Client(transport=httpx.MockTransport(handler)), **kw)


def test_version():
    assert remotessd.__version__ == "0.2.2"


def test_defaults_match_cli(monkeypatch):
    for v in ("REMOTESSD_URL", "REMOTESSD_DRIVE", "REMOTESSD_KEY"):
        monkeypatch.delenv(v, raising=False)
    with pytest.raises(ValueError):
        Drive()
    monkeypatch.setenv("REMOTESSD_KEY", "k")
    d = Drive()
    assert d.url == "https://app.remotessd.com" and d.drive == "-" and d.key == "k"
    monkeypatch.setenv("REMOTESSD_URL", "https://drive.example.com/")
    monkeypatch.setenv("REMOTESSD_DRIVE", "main")
    d = Drive()
    assert d.url == "https://drive.example.com" and d.drive == "main"
    assert Drive(key="rssd_0123456789abcdef0123_secret").drive == "0123456789abcdef0123"


def test_request_shape_and_write():
    seen = []

    def handler(req):
        seen.append(req)
        return httpx.Response(200, json=ENTRY)

    d = drive(handler)
    e = d.safe_write("//a.txt/", "hello", 1)
    r = seen[0]
    assert r.method == "POST" and r.url.path == "/d/-/write"
    assert r.url.params["path"] == "/a.txt" and r.url.params["ifVersion"] == "1"
    assert r.headers["authorization"] == "Bearer test-key" and r.content == b"hello"
    assert e.kind == "file" and e.version == 2 and e.name == "a.txt" and e.mtime == 1_800_000_000


def test_read_text_with_version():
    def handler(req):
        return httpx.Response(200, content=b"hello", headers={"x-meta": json.dumps(ENTRY)})

    assert drive(handler).read_text("/a.txt", with_version=True) == ("hello", 2)


@pytest.mark.parametrize("status,body,exc", [
    (401, {"errno": "EACCES"}, AuthError),
    (404, {"errno": "ENOENT"}, NotFound),
    (409, {"errno": "ECONFLICT", "version": 9}, Conflict),
    (429, {"errno": "EQUOTA"}, QuotaExceeded),
    (500, {"error": "boom"}, ServerError),
])
def test_errors(status, body, exc):
    d = drive(lambda req: httpx.Response(status, json=body))
    with pytest.raises(exc) as ei:
        d.write("/a.txt", "x", if_version=1)
    assert ei.value.status == status
    if exc is Conflict:
        assert ei.value.current_version == 9


def test_update_retries_on_conflict():
    state = {"text": "a", "version": 1, "conflicts": 1}

    def handler(req):
        if req.url.path.endswith("/read"):
            meta = dict(ENTRY, version=state["version"], size=len(state["text"]))
            return httpx.Response(200, content=state["text"].encode(), headers={"x-meta": json.dumps(meta)})
        if state["conflicts"]:
            state["conflicts"] -= 1
            state["text"], state["version"] = "ab", 2
            return httpx.Response(409, json={"errno": "ECONFLICT", "version": 2})
        assert req.url.params["ifVersion"] == str(state["version"])
        state["text"] = req.content.decode()
        return httpx.Response(200, json=dict(ENTRY, version=3))

    drive(handler).append("/a.txt", "c")
    assert state["text"] == "abc"


def test_restore_params():
    seen = []

    def h(req):
        seen.append((req.method, req.url.path, dict(req.url.params)))
        return httpx.Response(200, json={"bookmark": "b", "undo": "u", "how": "recorded", "at": 1, "exact": True})

    from datetime import datetime, timezone
    d = drive(h)
    assert d.restore(at="2026-12-01T09:30:00Z")["undo"] == "u"
    d.restore(at=datetime(2026, 12, 1, 9, 30, tzinfo=timezone.utc))
    d.restore(at=1_796_117_400_000)
    d.restore(bookmark="0000-abc")
    t = {"t": "1796117400000"}
    assert seen == [("POST", "/d/-/restore", t)] * 3 + [("POST", "/d/-/restore", {"bookmark": "0000-abc"})]
    with pytest.raises(ValueError):
        d.restore()
    with pytest.raises(ValueError):
        d.restore(at=datetime(2026, 12, 1))
