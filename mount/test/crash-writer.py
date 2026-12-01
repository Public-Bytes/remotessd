# usage: crash-writer.py <dir on mount> <log dir>
# Saves files of mixed sizes in a loop: new files, overwrites and editor-style saves (temp file, then
# rename over). Before each save it logs the intended sha256 ("intent"); after close() or rename()
# returns it logs "done". crash-verify.py checks the mount against these logs after a crash.
import hashlib, os, random, sys
d, logdir = sys.argv[1], sys.argv[2]
os.makedirs(d, exist_ok=True)
intent = open(os.path.join(logdir, "intent.log"), "a")
done = open(os.path.join(logdir, "done.log"), "a")
def log(f, line):
    f.write(line + "\n"); f.flush(); os.fsync(f.fileno())
i = 0
while True:
    i += 1
    size = random.choice([0, 100, 5000, 30000, 70000, 300000, 5_000_000])
    name = "f%03d" % random.randrange(60)
    data = os.urandom(size)
    h = hashlib.sha256(data).hexdigest()
    log(intent, f"{name} {h} {i}")
    p = os.path.join(d, name)
    if random.random() < 2 / 3:
        with open(p, "wb") as f:
            f.write(data)
    else:
        t = os.path.join(d, f".{name}.tmp{i}")
        with open(t, "wb") as f:
            f.write(data)
        os.rename(t, p)
    log(done, f"{name} {h} {i}")
