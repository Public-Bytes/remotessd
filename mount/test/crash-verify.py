# usage: crash-verify.py <dir on mount> <log dir>
# Every file's last completed save must be there, unless a later save of it had started (then the
# content of any save not older than the last completed one is fine). Nothing may be corrupt.
# Exit status 1 if a file is lost or wrong.
import collections, hashlib, os, sys
d, logdir = sys.argv[1], sys.argv[2]
intents = collections.defaultdict(list)
for line in open(os.path.join(logdir, "intent.log")):
    n, h, i = line.split(); intents[n].append((int(i), h))
last_done = {}
for line in open(os.path.join(logdir, "done.log")):
    n, h, i = line.split(); last_done[n] = (int(i), h)
def sha(p):
    return hashlib.sha256(open(p, "rb").read()).hexdigest()
ok = bad = lost = extra = 0
for n, (i, h) in sorted(last_done.items()):
    p = os.path.join(d, n)
    if not os.path.exists(p):
        print("LOST", n, i); lost += 1; continue
    got = sha(p)
    if got in {hh for (ii, hh) in intents[n] if ii >= i}: ok += 1
    else:
        print("BAD", n, "done", i, "got", got[:12], "older version" if any(got == hh for _, hh in intents[n]) else "unknown content"); bad += 1
for n in os.listdir(d):
    if n.startswith(".") or n in last_done: continue
    if sha(os.path.join(d, n)) in {hh for _, hh in intents.get(n, [])}: extra += 1
    else: print("CORRUPT", n); bad += 1
tmps = [n for n in os.listdir(d) if n.startswith(".")]
saves = sum(1 for _ in open(os.path.join(logdir, "done.log")))
print(f"files ok={ok} lost={lost} bad={bad} unfinished-but-whole={extra} leftover-temp-files={len(tmps)} saves-done={saves}")
sys.exit(1 if lost or bad else 0)
