# usage: pjd-compare.py <prove -v output on the mount> <prove -v output on a local disk>
# Lists the failures seen only on the mount, by kind. Exit status 1 if any is not about ownership,
# hard links or extended attributes. The drive has no owners, so a step run as another user
# ("-u N -g N") behaves differently; later checks in the same test file then fail as a result
# (sticky-folder renames and deletes, for example) and count as ownership too. Likewise, checks
# after a refused hard link in the same test file count as hard link failures.
import collections, re, sys
def parse(fn):
    res = {}; cur = None
    for line in open(fn, errors="replace"):
        m = re.match(r"^(/\S+\.t) \.+", line)
        if m: cur = m.group(1).split("/tests/")[1]; continue
        m = re.match(r"^not ok (\d+)(.*)", line)
        if m and cur: res[(cur, int(m.group(1)))] = m.group(2).strip()
    return res
mnt, loc = parse(sys.argv[1]), parse(sys.argv[2])
only = {k: v for k, v in mnt.items() if k not in loc}
owner_files = {f for (f, n), d in only.items() if re.search(r"-u \d|-g \d", d)}
link_files = {f for (f, n), d in only.items() if re.search(r"'link ", d)}
kinds = collections.Counter(); other = []
for (f, n), d in sorted(only.items()):
    dl = d.lower(); top = f.split("/")[0]
    if top in ("chown", "lchown") or f in owner_files or re.search(r"\bchown\b|lchown|-u \d|-g \d|uid|gid", dl): k = "ownership"
    elif top == "link" or f in link_files or re.search(r"\blink\b|nlink", dl): k = "hardlink"
    elif "xattr" in dl or "xattr" in top: k = "xattr"
    else: k = "other"; other.append((f, n, d))
    kinds[k] += 1
print("failures: mount %d, local %d, mount only %d %s" % (len(mnt), len(loc), len(only), dict(kinds)))
for o in other[:80]: print("OTHER", *o)
sys.exit(1 if other else 0)
