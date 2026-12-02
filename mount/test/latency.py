# usage: latency.py setup <dir> <n> | mount <dir> <n> | api <drive> <n>
# setup: 3n folders under <dir> (on a mount), each with two 1 KB files; wait for the upload afterwards.
# mount: on a new mount of the same drive with an empty cache and tree read-ahead off (-tree-max 0), the
#   first stat of a file in an unvisited folder, the first listing of another unvisited folder, the first
#   open and read of a 1 KB file in a third, and 1 KB saves: of *.lock files (close() waits until the file
#   is on the drive) and of other files (write-back), n of each.
# api: stat, list, read of a 1 KB file and a 1 KB write through the drive API on one kept-alive connection
#   (DRIVE_URL, DRIVE_KEY), n of each, on the files made by setup (<dir> was /lat on the drive).
# Prints one JSON line per measurement with p50, p95, p99 and max in milliseconds.
import http.client, json, os, sys, time, urllib.parse
def pct(name, v):
    v = sorted(v); n = len(v); q = lambda p: v[min(n - 1, int(n * p))]
    r = {"what": name, "n": n, "p50": round(q(0.5), 1), "p95": round(q(0.95), 1), "p99": round(q(0.99), 1), "max": round(v[-1], 1)}
    print(json.dumps(r)); sys.stdout.flush()
def t(fn, *a):
    t0 = time.perf_counter(); fn(*a); return (time.perf_counter() - t0) * 1000
mode, where, n = sys.argv[1], sys.argv[2], int(sys.argv[3])
blob = (b"x" * 1023) + b"\n"
if mode == "setup":
    for i in range(3 * n):
        os.makedirs("%s/d%d" % (where, i), exist_ok=True)
        for j in range(2):
            with open("%s/d%d/f%d" % (where, i, j), "wb") as f: f.write(blob)
elif mode == "mount":
    def rd(p):
        with open(p, "rb") as f: f.read()
    def save(p):
        with open(p, "wb") as f: f.write(blob)
    os.makedirs(where + "/saves", exist_ok=True)
    pct("mount stat", [t(os.stat, "%s/d%d/f0" % (where, i)) for i in range(n)])
    pct("mount list", [t(os.listdir, "%s/d%d" % (where, i)) for i in range(n, 2 * n)])
    pct("mount read", [t(rd, "%s/d%d/f1" % (where, i)) for i in range(2 * n, 3 * n)])
    pct("mount save (*.lock, waits for the drive)", [t(save, "%s/saves/s%d.lock" % (where, i)) for i in range(n)])
    pct("mount save (write-back)", [t(save, "%s/saves/w%d.txt" % (where, i)) for i in range(n)])
else:
    host = urllib.parse.urlparse(os.environ["DRIVE_URL"]).hostname; H = {"x-key": os.environ["DRIVE_KEY"]}; d = where
    c = http.client.HTTPSConnection(host, timeout=30)
    def call(m, p, body=None):
        c.request(m, p, body=body, headers=H); r = c.getresponse(); r.read(); assert r.status == 200, (p, r.status)
    call("GET", "/d/%s/stat?path=/" % d)
    pct("api stat", [t(call, "GET", "/d/%s/stat?path=/lat/d%d/f0" % (d, i)) for i in range(n)])
    pct("api list", [t(call, "GET", "/d/%s/list?path=/lat/d%d" % (d, i)) for i in range(n)])
    pct("api read", [t(call, "GET", "/d/%s/read?path=/lat/d%d/f1" % (d, i)) for i in range(n)])
    pct("api save", [t(call, "PUT", "/d/%s/write?path=/apisave/a%d" % (d, i), blob) for i in range(n)])
    c.request("GET", "/d/%s/where" % d, headers=H); print("where", c.getresponse().read().decode())
