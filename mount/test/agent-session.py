# usage: agent-session.py <repo dir> <seconds> <seed>
# Replays the file activity of a one-hour coding-agent session on a repository, with no AI calls:
# orientation (git status/log, README, package.json, a file listing), 25 searches, 75 file reads,
# 35 edits of 30 files (read, then rewrite in place), 4 test runs, git diff/add/commit. Steps are
# spread evenly over <seconds>. Prints a count of each kind of step. The searches and test commands are
# those of the expressjs/express repository (clone it and run npm install first).
import os, random, subprocess, sys, time, collections
repo, secs, seed = sys.argv[1], float(sys.argv[2]), int(sys.argv[3])
rnd = random.Random(seed); os.chdir(repo)
files = [f for f in subprocess.run(["git", "ls-files"], capture_output=True, text=True).stdout.split() if f.endswith((".js", ".md", ".json"))]
js = [f for f in files if f.endswith(".js")]
EX = ["--exclude-dir=node_modules", "--exclude-dir=.git"]
words = ["router", "middleware", "req.query", "res.send", "app.use", "next(", "deprecate", "etag", "content-type", "status", "params", "view", "render", "cookie", "redirect", "Buffer", "encodeURI", "setHeader", "describe(", "assert.", "throw new", "callback", "mergeDescriptors", "trust proxy", "jsonp"]
steps = []
sh = lambda *c: steps.append(("cmd", list(c)))
sh("git", "status"); sh("git", "log", "--oneline", "-10"); sh("ls", "-la")
for f in [f for f in files if f.lower() in ("readme.md", "package.json")]: steps.append(("read", f))
sh("find", ".", "-path", "./node_modules", "-prune", "-o", "-path", "./.git", "-prune", "-o", "-type", "f", "-print")
body = []
for w in words: body.append(("grep", w))
reads = rnd.sample(files, min(60, len(files))) + rnd.sample(files, 15)
for f in reads: body.append(("read", f))
edit_files = rnd.sample(js, 30); edits = edit_files + rnd.sample(edit_files, 5)
for i, f in enumerate(edits): body.append(("edit", f, i))
rnd.shuffle(body)
# tests after roughly a third, two thirds and at the end of the edits; one focused run
third = len(body) // 3
body.insert(third, ("cmd", ["npx", "mocha", "--require", "test/support/env", "--reporter", "dot", "--check-leaks", "test/app.router.js"]))
body.insert(2 * third, ("cmd", ["npm", "test", "--silent"]))
steps += body
sh("npm", "test", "--silent"); sh("git", "diff", "--stat"); sh("git", "add", "-A")
sh("git", "-c", "user.name=Agent", "-c", "user.email=agent@example.com", "commit", "-q", "-m", "test: agent session edits")
gap = secs / len(steps); kinds = collections.Counter(); t0 = time.time(); fails = 0
for k, st in enumerate(steps):
    kinds[st[0]] += 1
    if st[0] == "cmd": fails += subprocess.run(st[1], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL).returncode != 0 and st[1][0] in ("npm", "npx", "git")
    elif st[0] == "grep": subprocess.run(["grep", "-rn", *EX, "-e", st[1], "."], stdout=subprocess.DEVNULL)
    elif st[0] == "read": open(st[1], "rb").read()
    elif st[0] == "edit":
        s = open(st[1]).read()
        open(st[1], "w").write(s.rstrip("\n") + "\n// edit %d\n" % st[2])
    time.sleep(max(0, t0 + (k + 1) * gap - time.time()))
print("steps", dict(kinds), "commands failed", fails, "elapsed", round(time.time() - t0), "s")
