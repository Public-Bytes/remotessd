# usage: visibility.py <dir on mount A> <same dir on mount B> [rounds] [timeout seconds, default 10]
# Saves a file on A and measures how long until B reads the new content. The same three files are
# rewritten, so B has them cached and must learn about the change from the change feed.
import os, sys, time
a, b = sys.argv[1], sys.argv[2]
n = int(sys.argv[3]) if len(sys.argv) > 3 else 40
limit = float(sys.argv[4]) if len(sys.argv) > 4 else 10
os.makedirs(a, exist_ok=True)
lat = []; missed = 0
for i in range(n):
    name = "vis%d" % (i % 3)
    with open(os.path.join(a, name), "w") as f:
        f.write("version %d\n" % i)
    t0 = time.time()
    while True:
        try:
            with open(os.path.join(b, name)) as f:
                if f.read() == "version %d\n" % i: break
        except FileNotFoundError:
            pass
        if time.time() - t0 > limit:
            print("not seen in %g s:" % limit, i); missed += 1; break
        time.sleep(0.005)
    lat.append((time.time() - t0) * 1000)
    time.sleep(0.3)
lat.sort()
print("visibility rounds=%d p50=%.0f ms p90=%.0f ms max=%.0f ms missed=%d" % (n, lat[n // 2], lat[int(n * 0.9)], lat[-1], missed))
sys.exit(1 if missed else 0)
