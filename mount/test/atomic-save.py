# usage: atomic-save.py <dir on the writer's mount> <same dir on another mount> <saves> [readers per mount]
# The writer saves the way editors do (temp file, fsync, rename over the original); files cycle
# through 20 B, 10 KB, 200 KB and 5 MB. Readers on both mounts read the file in a loop: every read
# must be one whole version, never torn, empty or failing, and once a mount has shown the file it
# must never be missing (a rename over it replaces it in one step). Exit status 1 otherwise.
# Before a mount first shows the file, misses are counted as "not yet visible", not as failures.
import os, sys, threading, time
w, r, n = sys.argv[1], sys.argv[2], int(sys.argv[3])
nr = int(sys.argv[4]) if len(sys.argv) > 4 else 1
os.makedirs(w, exist_ok=True)
sizes = [20, 10_000, 200_000, 5_000_000]
def content(i):
    head = ("v%d %d\n" % (i, sizes[i % 4])).encode()
    return head + bytes([65 + i % 26]) * (sizes[i % 4] - len(head))
def save(i):
    t = os.path.join(w, ".target.swp")
    with open(t, "wb") as f:
        f.write(content(i)); f.flush(); os.fsync(f.fileno())
    os.rename(t, os.path.join(w, "target.txt"))
save(0)
time.sleep(1.5)
stop = False
stats = {}
lock = threading.Lock()
def reader(d):
    good = bad = missing = err = early = 0
    seen = set(); samples = []
    while not stop:
        try:
            with open(os.path.join(d, "target.txt"), "rb") as f:
                st = os.fstat(f.fileno())
                b = f.read()
        except FileNotFoundError:
            if good or bad: missing += 1
            else: early += 1
            continue
        except OSError as e:
            err += 1
            if len(samples) < 8: samples.append("ERR %s" % e)
            continue
        try:
            i = int(b.split(b" ", 1)[0][1:]); ok = b == content(i)
        except Exception:
            i = -1; ok = False
        if ok:
            good += 1; seen.add(i)
        else:
            bad += 1
            if len(samples) < 8:
                samples.append("len=%d fstat=%d ino=%d head=%r" % (len(b), st.st_size, st.st_ino, b[:16]))
    with lock:
        s = stats.setdefault(d, [0, 0, 0, 0, set(), [], 0])
        s[0] += good; s[1] += bad; s[2] += missing; s[3] += err; s[4] |= seen; s[5] += samples; s[6] += early
ts = [threading.Thread(target=reader, args=(d,)) for d in (w, r) for _ in range(nr)]
for t in ts: t.start()
t0 = time.time()
for i in range(1, n + 1):
    save(i)
time.sleep(1.5)
stop = True
for t in ts: t.join()
fail = False
total = 0
for d, (g, b, m, e, s, smp, early) in stats.items():
    total += g + b + e
    print("%s: whole reads=%d torn/wrong=%d errors=%d missing=%d not-yet-visible=%d versions seen=%d of %d (%.0f s)" % (d, g, b, e, m, early, len(s), n + 1, time.time() - t0))
    for x in smp[:8]: print("   ", x)
    fail |= bool(b or e or m)
print("reads=%d %s atomic save" % (total, "FAIL" if fail else "PASS"))
sys.exit(1 if fail else 0)
