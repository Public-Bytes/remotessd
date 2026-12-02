# usage: pjd-compare.py [--macos] <prove -v output on the mount> <prove -v output on a local disk>
# Counts the failures seen only on the mount, by cause, and exits 1 if any is not in a behaviour the mount
# doesn't support (docs/mount.md, "What the mount doesn't support"): ownership, hard links, extended
# attributes, device files, setuid/setgid/sticky bits, sub-millisecond timestamps, access times, and on a
# Mac (--macos) also FIFOs, sockets, paths longer than 1,024 bytes and group and other permission bits
# (reported as the owner's unless the mount runs with -nfs-other-perms). A failure is "direct" when its own
# step uses such a behaviour, for example a step run as another user ("-u N -g N"), a chown, a link or a
# mknod of a block or character device. Other failures in the same test file after a direct one are
# counted as its "follow-on": pjdfstest reuses one set of names in a file, so a refused step makes later
# ones fail (a sticky-folder rename as another user, a mknod over a device node that was never made).
import collections, re, sys

UNSUPPORTED = {"ownership", "hard links", "xattrs", "device files", "setuid/setgid/sticky bits", "timestamps", "atime"}
UNSUPPORTED_MACOS = {"fifos", "sockets", "long paths", "permission bits"}
# mknod/08.t makes a block device (checks 16-20) and a character device (21-25) with a helper that reports
# no result, then expects EEXIST; without device files the name is free and the mknod succeeds.
DEVICE_FOLLOW_ON = {("mknod/08.t", n) for n in range(16, 26)}
# The files that test {PATH_MAX} (an entire path of the longest length allowed, and one byte longer). pjdfstest
# doesn't print the path, so on a Mac these are recognised by file.
LONG_PATH_FILES = {"rename/02.t"} | {t + "/03.t" for t in ("chflags", "chmod", "chown", "ftruncate", "link",
    "mkdir", "mkfifo", "mknod", "open", "rmdir", "symlink", "truncate", "unlink")}
# Causes read from a step's result rather than from what the step does: after an earlier failure in the same
# file they are more likely its consequence.
WEAK = {"fifos", "sockets", "permission bits", "file flags (chflags)", "timestamps", "atime"}

def parse(fn):
    res = {}; cur = None
    for line in open(fn, errors="replace"):
        m = re.match(r"^(/\S+\.t) \.+", line)
        if m: cur = m.group(1).split("/tests/")[1]; continue
        m = re.match(r"^(not ok|ok) (\d+)(.*)", line)
        if m and cur: res[(cur, int(m.group(2)))] = (m.group(1) == "ok", m.group(3).strip())
    return res

def direct(f, d):
    top = f.split("/")[0]
    if top in ("chown", "lchown") or re.search(r"-u \d|-g \d|\bl?chown\b|uid|gid", d): return "ownership"
    if top == "link" or re.search(r"'link |nlink", d): return "hard links"
    if re.search(r"[^\s']{1000,}", d): return "long paths"
    if "xattr" in d.lower(): return "xattrs"
    if re.search(r"mknod \S+ [bc] ", d) or re.search(r"expected (block|char)", d): return "device files"
    if re.search(r"mkfifo|mknod \S+ f |expected fifo", d): return "fifos"
    if re.search(r"'bind |'connect |expected socket", d): return "sockets"
    if re.search(r"chflags|flags'", d): return "file flags (chflags)"
    if "atime" in d: return "atime"
    if re.search(r"mode', expected (\w+,)?0?[1-7]\d{3}\b", d): return "setuid/setgid/sticky bits"
    if re.search(r"mode', expected", d): return "permission bits"
    if re.search(r"time", d): return "timestamps"
    return None

def main(mount_out, local_out, macos=False):
    expected = UNSUPPORTED | (UNSUPPORTED_MACOS if macos else set())
    m, l = parse(mount_out), parse(local_out)
    fails = {k: d for k, (ok, d) in m.items() if not ok}
    only = {k: d for k, d in fails.items() if not (k in l and not l[k][0])}
    kinds = collections.Counter(); first = {}; bad = []
    for (f, n), d in sorted(only.items()):
        c = None if (f, n) in DEVICE_FOLLOW_ON else direct(f, d)
        if c is None and macos and f in LONG_PATH_FILES: c = "long paths"
        if c in WEAK and f in first: c = None  # e.g. a mkfifo over a name a refused step left behind
        if c: first.setdefault(f, c); kinds[(c, "direct")] += 1
        elif (f, n) in DEVICE_FOLLOW_ON: c = "device files"; kinds[(c, "follow-on")] += 1
        elif f in first: c = first[f]; kinds[(c, "follow-on")] += 1
        else: c = "other"; kinds[(c, "")] += 1
        if c not in expected: bad.append((f, n, c, d))
    lf = sum(1 for ok, _ in l.values() if not ok)
    print("mount: %d tests, %d pass, %d fail; local disk: %d tests, %d fail; failing only on the mount: %d"
          % (len(m), len(m) - len(fails), len(fails), len(l), lf, len(only)))
    for (c, how), n in sorted(kinds.items(), key=lambda x: -x[1]): print("  %-28s %-10s %5d" % (c, how, n))
    for f, n, c, d in bad[:80]: print("UNEXPECTED", c, f, n, d)
    return 1 if bad else 0

if __name__ == "__main__":
    args = sys.argv[1:]
    mac = "--macos" in args
    args = [a for a in args if a != "--macos"]
    sys.exit(main(args[0], args[1], mac))
