#!/usr/bin/env python3
"""Head-to-head benchmark: FlashDrive (api.flashdrive.space) vs RemoteSSD (app.remotessd.com).
Uses each vendor's official Python SDK (flashdrive 1.1.3, remotessd 0.2.3) from the same box.
Keys come from env (FD_KEY, RSSD_KEY); never printed."""
import os, sys, csv, time, json, uuid, statistics, tempfile, threading, traceback
from concurrent.futures import ThreadPoolExecutor
import httpx
from flashdrive import Flashdrive
from remotessd import Drive

RUN = time.strftime("%Y%m%d-%H%M%S")
OUT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "results")
os.makedirs(OUT, exist_ok=True)
CSV = os.path.join(OUT, f"raw-{RUN}.csv")
TMP = tempfile.mkdtemp(prefix="bench-", dir="/workspace/bench")
SCALE = os.environ.get("BENCH_SCALE", "full")
lock = threading.Lock()
fh = open(CSV, "w", newline=""); W = csv.writer(fh)
W.writerow(["run", "service", "test", "bytes", "concurrency", "iter", "seconds", "ok", "error", "ts"])

def rec(svc, test, nbytes, conc, it, sec, ok=True, err=""):
    with lock:
        W.writerow([RUN, svc, test, nbytes, conc, it, f"{sec:.6f}", int(ok), err[:200], f"{time.time():.3f}"]); fh.flush()

def log(*a): print(time.strftime("%H:%M:%S"), *a, flush=True)

def timed(svc, test, nbytes, conc, it, fn):
    t = time.perf_counter()
    try:
        r = fn(); rec(svc, test, nbytes, conc, it, time.perf_counter() - t); return r
    except Exception as e:
        rec(svc, test, nbytes, conc, it, time.perf_counter() - t, False, f"{type(e).__name__}: {e}")
        log("ERR", svc, test, type(e).__name__, str(e)[:160]); return None

def payload(n): return os.urandom(n)  # fresh random bytes every time: no dedup / cache advantage

# ---------------- adapters ----------------
class RSSD:
    name = "RemoteSSD"
    def __init__(s):
        s.d = Drive(key=os.environ["RSSD_KEY"], timeout=600)
        s.root = f"/bench-{RUN}"; s.d.mkdir(s.root)
        s.raw = httpx.Client(headers={"Authorization": f"Bearer {os.environ['RSSD_KEY']}"}, timeout=60)
    def ping(s): s.raw.get("https://app.remotessd.com/api/me").raise_for_status()
    def write_small(s, name, data):
        p = f"{s.root}/{name}"; s.d.write(p, data); return p
    def write_file(s, name, local):
        p = f"{s.root}/{name}"; s.d.upload(local, p); return p
    def read(s, h, n): return s.d.read(h)
    def download(s, h, dest): s.d.download(h, dest)
    def meta(s, h): return s.d.stat(h)
    def list(s): return s.d.list(s.root)
    def delete(s, h): s.d.delete(h)
    def cleanup(s): s.d.delete(s.root, recursive=True)

class FD:
    name = "FlashDrive"
    def __init__(s):
        s.c = Flashdrive(api_key=os.environ["FD_KEY"], version_warnings=False)
        s.drive = s.c.drives.get_default().default_drive_id
        s.folder = s.c.folders.create(f"bench-{RUN}").id
        s.rev = {}
        s.raw = httpx.Client(headers={"Authorization": f"Bearer {os.environ['FD_KEY']}",
                                      "Flashdrive-Client": "flashdrive-sdk/1.1.3"}, timeout=60)
    def ping(s): s.raw.get(f"https://api.flashdrive.space/v1/drives/{s.drive}").raise_for_status()
    def _up(s, local):
        b = s.c.upload(local, folder_id=s.folder, wait=False)  # returns once committed & readable
        r = b.files[0]
        rev = r.finalization.original.revision if (r.finalization and r.finalization.original) else "1"
        s.rev[r.document_id] = rev; return r.document_id
    def write_small(s, name, data):
        p = os.path.join(TMP, name)
        with open(p, "wb") as f: f.write(data)
        try: return s._up(p)
        finally: os.unlink(p)
    def write_file(s, name, local):
        p = os.path.join(TMP, name); os.link(local, p)
        try: return s._up(p)
        finally: os.unlink(p)
    def read(s, h, n): return s.c.files.read_bytes(h, 0, n)
    def download(s, h, dest): s.c.files.download(h, dest)
    def meta(s, h): return s.c.documents.get(h)
    def list(s): return s.c.files.list(folder_id=s.folder)
    def delete(s, h): s.c.documents.delete(h, expected_revision=s.rev.get(h, "1"))
    def cleanup(s): s.c.folders.delete(s.folder, recursive=True, wait=True)

# ---------------- run ----------------
def main():
    n_small_w, n_small_r, n_ping, n_list = (20, 30, 30, 20) if SCALE == "full" else (3, 3, 3, 3)
    large = [(1 << 20, 5), (64 << 20, 3)] if SCALE == "full" else [(1 << 20, 1)]
    if os.environ.get("BENCH_256"): large.append((256 << 20, 2))
    svcs = [RSSD(), FD()]
    log("folders created", [type(x).__name__ for x in svcs])
    handles = {s.name: [] for s in svcs}
    try:
        # 1 raw authenticated round trip (keep-alive), interleaved
        for s in svcs:
            for _ in range(3): timed(s.name, "warmup", 0, 1, -1, s.ping)
        for i in range(n_ping):
            for s in svcs: timed(s.name, "ping_raw", 0, 1, i, s.ping)
        log("ping done")
        # 2 small writes 4 KiB (2 warmup)
        for i in range(-2, n_small_w):
            for s in svcs:
                h = timed(s.name, "write_4k" if i >= 0 else "warmup", 4096, 1, i,
                          lambda s=s, i=i: s.write_small(f"w4k-{i+2:03d}-{uuid.uuid4().hex[:8]}.bin", payload(4096)))
                if h: handles[s.name].append(h)
            log("write_4k", i)
        # 3 small reads, metadata, list
        for i in range(n_small_r):
            for s in svcs:
                h = handles[s.name][i % len(handles[s.name])]
                timed(s.name, "read_4k", 4096, 1, i, lambda s=s, h=h: s.read(h, 4096))
                timed(s.name, "stat", 0, 1, i, lambda s=s, h=h: s.meta(h))
        log("read/stat done")
        for i in range(n_list):
            for s in svcs: timed(s.name, "list", 0, 1, i, s.list)
        log("list done")
        # 4 large objects
        for size, n in large:
            src = os.path.join(TMP, f"src-{size}.bin")
            for i in range(n):
                with open(src, "wb") as f: f.write(payload(size))  # new content each iteration
                for s in svcs:
                    h = timed(s.name, "upload", size, 1, i, lambda s=s: s.write_file(f"big-{size}-{i}-{uuid.uuid4().hex[:8]}.bin", src))
                    if h:
                        dest = os.path.join(TMP, "dl.bin")
                        timed(s.name, "download", size, 1, i, lambda s=s, h=h: s.download(h, dest))
                        ok = os.path.exists(dest) and os.path.getsize(dest) == size
                        if not ok: rec(s.name, "download_verify", size, 1, i, 0, False, "size mismatch")
                        if os.path.exists(dest): os.unlink(dest)
                    log("large", s.name, size, i)
            os.unlink(src)
        # 5 concurrency: 4 KiB reads and writes at 1/8/32
        if SCALE == "full":
            for conc in (1, 8, 32):
                for s in svcs:
                    hs = handles[s.name]; total = 16 if conc == 1 else 64
                    t = time.perf_counter()
                    with ThreadPoolExecutor(conc) as ex:
                        list(ex.map(lambda i, s=s: timed(s.name, "par_read_4k", 4096, conc, i, lambda: s.read(hs[i % len(hs)], 4096)), range(total)))
                    rec(s.name, "par_read_4k_wall", 4096 * total, conc, total, time.perf_counter() - t)
                    log("par_read", s.name, conc)
                for s in svcs:
                    total = 8 if conc == 1 else 32
                    t = time.perf_counter(); out = []
                    with ThreadPoolExecutor(conc) as ex:
                        out = list(ex.map(lambda i, s=s: timed(s.name, "par_write_4k", 4096, conc, i,
                                     lambda: s.write_small(f"pw-{conc}-{i:03d}-{uuid.uuid4().hex[:8]}.bin", payload(4096))), range(total)))
                    rec(s.name, "par_write_4k_wall", 4096 * total, conc, total, time.perf_counter() - t)
                    handles[s.name] += [h for h in out if h]
                    log("par_write", s.name, conc)
        # 6 deletes (timed, single)
        for s in svcs:
            for i, h in enumerate(list(handles[s.name][:n_small_w])):
                if timed(s.name, "delete", 0, 1, i, lambda s=s, h=h: s.delete(h)) is not None or True: pass
        log("delete done")
    finally:
        for s in svcs:
            try: timed(s.name, "cleanup_folder", 0, 1, 0, s.cleanup); log("cleaned", s.name)
            except Exception: traceback.print_exc()
        fh.close()
        import shutil; shutil.rmtree(TMP, ignore_errors=True)
        log("CSV", CSV)

if __name__ == "__main__":
    main()
