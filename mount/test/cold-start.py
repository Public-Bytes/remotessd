# usage: cold-start.py init|probe <drive>...   (DRIVE_URL, DRIVE_KEY; a dev deployment's key)
# init: writes 20 small files to each drive. probe: opens a connection to the edge first (TLS, with a
# request that reaches no drive), then times the first stat on the drive and 5 more after it. Run probe
# after the drives have had no requests for the idle time you want to measure; nothing else may touch
# them meanwhile (a monitoring call that reads the drive's counters wakes it too).
import http.client, json, os, sys, time, urllib.parse
host = urllib.parse.urlparse(os.environ["DRIVE_URL"]).hostname
key = os.environ["DRIVE_KEY"]
H = {"Authorization": "Bearer " + key} if key.startswith("rssd_") else {"x-key": key}
def req(c, m, p, body=None):
    t = time.perf_counter(); c.request(m, p, body=body, headers=H); r = c.getresponse(); b = r.read()
    return (time.perf_counter() - t) * 1000, r.status, b
for d in sys.argv[2:]:
    c = http.client.HTTPSConnection(host, timeout=30)
    if sys.argv[1] == "init":
        for i in range(20): req(c, "PUT", "/d/%s/write?path=/f%d.txt" % (d, i), b"cold start test file %d\n" % i * 20)
        print(time.strftime("%FT%TZ", time.gmtime()), d, "ready"); continue
    c.request("GET", "/__nothing"); c.getresponse().read()
    first, s, _ = req(c, "GET", "/d/%s/stat?path=/f3.txt" % d)
    rest = [req(c, "GET", "/d/%s/stat?path=/f%d.txt" % (d, i))[0] for i in range(5)]
    print(json.dumps({"t": time.strftime("%FT%TZ", time.gmtime()), "drive": d, "status": s, "first": round(first), "next": [round(x) for x in rest]}))
    sys.stdout.flush()
