"""Tests for the remotessd SDK against a live drive. Needs REMOTESSD_URL and REMOTESSD_KEY.

    pytest -q python/tests
"""
import multiprocessing as mp
import os
import time

import pytest

from remotessd import AuthError, Conflict, Drive, NotFound, RemoteSSDError

pytestmark = pytest.mark.skipif(not os.environ.get("REMOTESSD_KEY"), reason="needs a live drive")


@pytest.fixture(scope="module")
def d():
    with Drive() as drive:
        yield drive


@pytest.fixture(scope="module")
def base(d):
    p = f"/pytest-{int(time.time() * 1000)}"
    d.mkdir(p)
    yield p
    d.delete(p, recursive=True)


def test_wrong_key():
    with Drive(key="wrong") as bad:
        with pytest.raises(AuthError):
            bad.list("/")


def test_write_read_stat(d, base):
    e = d.write(f"{base}/a.txt", "hello\nworld\n")
    assert e.version == 1 and e.size == 12 and e.kind == "file"
    assert d.read(f"{base}/a.txt") == b"hello\nworld\n"
    assert d.read_text(f"{base}/a.txt", with_version=True) == ("hello\nworld\n", 1)
    assert d.read(f"{base}/a.txt", offset=6, length=5) == b"world"
    assert d.read(f"{base}/a.txt", offset=100, length=5) == b""
    s = d.stat(f"{base}/a.txt")
    assert s.size == 12 and s.version == 1 and s.name == "a.txt" and s.mtime > 1.7e9
    assert d.exists(f"{base}/a.txt") and not d.exists(f"{base}/nope")


def test_not_found(d, base):
    with pytest.raises(NotFound):
        d.read(f"{base}/missing")
    with pytest.raises(NotFound):
        d.stat(f"{base}/missing")


def test_safe_write(d, base):
    p = f"{base}/s.txt"
    d.safe_write(p, "one", 0)  # create only if missing
    with pytest.raises(Conflict) as ei:
        d.safe_write(p, "again", 0)
    assert ei.value.current_version == 1
    d.safe_write(p, "two", 1)
    with pytest.raises(Conflict) as ei:
        d.safe_write(p, "stale", 1)
    assert ei.value.current_version == 2
    assert d.read_text(p) == "two"


def test_update_and_append(d, base):
    p = f"{base}/log.txt"
    d.append(p, "a\n")
    d.append(p, "b\n")
    d.update(p, lambda t: t.upper())
    assert d.read_text(p) == "A\nB\n"
    with pytest.raises(NotFound):
        d.update(f"{base}/none.txt", lambda t: t, create=False)


def test_list_mkdir(d, base):
    d.mkdir(f"{base}/x/y/z", parents=True)
    d.mkdir(f"{base}/x/y/z", parents=True)  # existing is fine with parents
    with pytest.raises(Conflict):
        d.mkdir(f"{base}/x")
    with pytest.raises(NotFound):
        d.mkdir(f"{base}/no/parent")
    d.write(f"{base}/x/f.txt", b"\x00\x01")
    names = [(e.name, e.kind) for e in d.list(f"{base}/x")]
    assert names == [("f.txt", "file"), ("y", "dir")]


def test_move(d, base):
    d.write(f"{base}/m1.txt", "m")
    e = d.move(f"{base}/m1.txt", f"{base}/m2.txt")
    assert e.path == f"{base}/m2.txt"
    assert not d.exists(f"{base}/m1.txt")
    d.mkdir(f"{base}/dir1")
    d.write(f"{base}/dir1/in.txt", "in")
    d.move(f"{base}/dir1", f"{base}/dir2")
    assert d.read_text(f"{base}/dir2/in.txt") == "in"


def test_delete(d, base):
    d.write(f"{base}/del/a.txt", "a")  # parents are created by write
    with pytest.raises(Conflict):
        d.delete(f"{base}/del")  # not empty
    with pytest.raises(Conflict):
        d.delete(f"{base}/del/a.txt", if_version=5)
    d.delete(f"{base}/del/a.txt", if_version=1)
    d.delete(f"{base}/del")
    d.write(f"{base}/tree/a/b.txt", "b")
    d.delete(f"{base}/tree", recursive=True)
    assert not d.exists(f"{base}/tree")
    with pytest.raises(NotFound):
        d.delete(f"{base}/tree")


def test_search(d, base):
    d.write(f"{base}/docs/readme.md", "Intro\nThe Quick brown fox\n")
    d.write(f"{base}/docs/fox-notes.txt", "nothing here")
    hits = d.search("quick", path=base)
    assert [(h.path, h.match, h.lines) for h in hits] == [(f"{base}/docs/readme.md", "content", [(2, "The Quick brown fox")])]
    names = {h.path for h in d.search("fox", path=base, where="name")}
    assert names == {f"{base}/docs/fox-notes.txt"}
    both = {h.path for h in d.search("fox", path=base)}
    assert both == {f"{base}/docs/fox-notes.txt", f"{base}/docs/readme.md"}
    assert d.search("zzzqqq", path=base) == []
    with pytest.raises(RemoteSSDError):
        d.search("", path=base)


def test_history(d, base):
    p = f"{base}/hist.txt"
    for t in ("one", "two", "three"):
        d.write(p, t)
    h = d.versions(p)
    assert h["path"] == p and h["current"]["version"] == 3
    assert [v["version"] for v in h["versions"]] == [2, 1] and not any(v["deleted"] for v in h["versions"])
    vid1 = h["versions"][1]["vid"]
    assert d.versions(p, limit=1)["versions"][0]["version"] == 2
    assert d.read_version(p, version=2) == b"two"
    assert d.read_version(p, vid=vid1) == b"one"
    with pytest.raises(NotFound):
        d.read_version(p, version=99)
    with pytest.raises(ValueError):
        d.read_version(p)
    with pytest.raises(Conflict):
        d.revert(p, vid1, if_version=2)
    e = d.revert(p, vid1, if_version=3)
    assert e.version == 4 and d.read_text(p) == "one"
    assert d.versions(p)["current"]["how"] == "restore"
    with pytest.raises(Conflict):
        d.undelete(p)  # the file exists
    d.delete(p)
    gone = [f for f in d.deleted(base) if f["path"] == p]
    assert len(gone) == 1 and gone[0]["version"] == 4 and gone[0]["size"] == 3
    h = d.versions(p)
    assert h["current"] is None and h["versions"][0]["deleted"] and h["versions"][0]["how"] == "delete"
    assert d.undelete(p).size == 3 and d.read_text(p) == "one"
    assert all(f["path"] != p for f in d.deleted(base))
    with pytest.raises(NotFound):
        d.undelete(f"{base}/never.txt")


def test_revert_brings_back_a_deleted_file(d, base):
    p = f"{base}/rev.txt"
    d.write(p, "keep me")
    d.write(p, "second")
    d.delete(p)
    vid = next(v["vid"] for v in d.versions(p)["versions"] if v["version"] == 1)
    d.revert(p, vid)
    assert d.read_text(p) == "keep me"


def test_big_file(d, base, tmp_path):
    data = os.urandom(9 * 1024 * 1024 + 12345)
    e = d.write(f"{base}/big.bin", data)
    # 3 fixed-size chunks on a plain drive; an encrypted drive cuts at content boundaries, so more.
    assert e.size == len(data) and len(e.raw["chunks"]) >= 3
    assert d.read(f"{base}/big.bin") == data
    assert d.read(f"{base}/big.bin", offset=4 * 1024 * 1024 - 3, length=10) == data[4 * 1024 * 1024 - 3:4 * 1024 * 1024 + 7]
    src = tmp_path / "src.bin"
    src.write_bytes(data[::-1])
    d.upload(src, f"{base}/big2.bin")
    d.download(f"{base}/big2.bin", tmp_path / "back.bin")
    assert (tmp_path / "back.bin").read_bytes() == data[::-1]
    with pytest.raises(Conflict):
        d.upload(src, f"{base}/big2.bin", if_version=9)


def _appender(name, path, n, q):
    with Drive() as drive:
        conflicts = 0
        for i in range(1, n + 1):
            while True:
                text, v = drive.read_text(path, with_version=True)
                try:
                    drive.safe_write(path, text + f"{name} line {i}\n", v)
                    break
                except Conflict:
                    conflicts += 1
        q.put((name, conflicts))


def test_two_clients_append_50_lines(d, base):
    """Two processes each append 50 lines with safe writes; none may be lost."""
    p = f"{base}/shared.txt"
    d.safe_write(p, "", 0)
    q = mp.Queue()
    procs = [mp.Process(target=_appender, args=(n, p, 50, q)) for n in ("A", "B")]
    for pr in procs:
        pr.start()
    for pr in procs:
        pr.join(600)
    stats = dict(q.get(timeout=5) for _ in procs)
    lines = d.read_text(p).splitlines()
    print(f"\nconcurrent append (SDK): {len(lines)} lines, conflicts retried {stats}, final version {d.stat(p).version}")
    assert all(pr.exitcode == 0 for pr in procs)
    assert len(lines) == 100 and len(set(lines)) == 100
    for name in ("A", "B"):
        assert [l for l in lines if l.startswith(name)] == [f"{name} line {i}" for i in range(1, 51)]
