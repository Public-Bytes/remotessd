#!/usr/bin/env bash
# git on two mounts of one drive. On MOUNT_B: clone, commit, check out another branch, compare the
# work tree with the index, git fsck. Then the two-computer index.lock race: a commit on MOUNT_A holds
# index.lock (its pre-commit hook sleeps) while a commit starts on MOUNT_B; B must be refused with
# "index.lock exists", and the repository must stay consistent.
#   REPO   repository to clone (default: https://github.com/expressjs/express.git, branch 4.x needed)
. "$(dirname "$0")/lib.sh"
REPO=${REPO:-https://github.com/expressjs/express.git}
RUN=git-$$; A=$MOUNT_A/$RUN; B=$MOUNT_B/$RUN; T=$WORK/$RUN; mkdir -p "$B" "$T"
fail=0
cd "$B" || exit 1
t0=$(now); git clone -q "$REPO" repo && echo "clone ok ($(since "$t0") s)" || exit 1
cd repo
git checkout -q -b test-base HEAD~5
echo "status after clone: '$(git status --porcelain | head -3)'"
echo "// edit" >> index.js; git commit -qam "test edit" && echo "commit ok: $(git log --oneline -1)"
t0=$(now); git checkout -q 4.x && echo "checkout 4.x ok ($(since "$t0") s), status='$(git status --porcelain | head -3)'"
git ls-files -s -z > "$T/index.z"
bad=0; n=0
while IFS=$'\t' read -r -d '' meta path; do
  read -r mode sha _ <<< "$meta"; n=$((n + 1))
  [ "$(git hash-object -- "$path")" = "$sha" ] || { echo "content differs: $path"; bad=1; }
  [ "$mode" = "100$(stat -c %a -- "$path")" ] || { echo "mode differs: $path"; bad=1; }
done < "$T/index.z"
echo "work tree vs index: $([ $bad = 0 ] && echo identical || echo DIFFERENT) ($n files)"; [ $bad = 0 ] || fail=1
git checkout -q test-base
git fsck --full --strict > "$T/fsck.txt" 2>&1 && echo "git fsck ok" || { echo "git fsck FAILED"; head "$T/fsck.txt"; fail=1; }
mkdir -p "$T/hooks"; printf '#!/bin/sh\ntouch %s/inhook\nsleep 6\n' "$T" > "$T/hooks/pre-commit"; chmod +x "$T/hooks/pre-commit"
sleep 1.5
(cd "$A/repo" && echo "// A" >> index.js && git -c core.hooksPath="$T/hooks" commit -qam "commit on A" > "$T/A.out" 2>&1; echo "A rc=$?" >> "$T/A.out") &
for i in $(seq 1 300); do [ -e "$T/inhook" ] && break; sleep 0.1; done
echo "A holds index.lock after $((i / 10)) s"
(cd "$B/repo" && echo "// B" >> lib/express.js && git commit -qam "commit on B" > "$T/B.out" 2>&1; echo "B rc=$?" >> "$T/B.out")
wait
echo "--- B:"; cat "$T/B.out"; echo "--- A: $(tail -1 "$T/A.out")"
grep -q "index.lock" "$T/B.out" && grep -q "B rc=128" "$T/B.out" || { echo "FAIL: B was not refused by the lock"; fail=1; }
grep -q "A rc=0" "$T/A.out" || { echo "FAIL: A's commit failed"; fail=1; }
sleep 1.5
cd "$B/repo"; echo "log on B: $(git log --oneline -2 | tr '\n' ' ')"
git fsck --full --strict > "$T/fsck2.txt" 2>&1 && echo "git fsck after the race: ok" || { echo "git fsck FAILED"; head "$T/fsck2.txt"; fail=1; }
git commit -qam "commit on B, retried" && echo "B retry after A finished: $(git log --oneline -1)" || fail=1
cd "$A/repo"; sleep 1.5; echo "A sees: $(git log --oneline -1) status='$(git status --porcelain)'"
[ "$(git log -1 --format=%s)" = "commit on B, retried" ] || { echo "FAIL: A does not see B's commit"; fail=1; }
[ $fail = 0 ] && echo "PASS git two-mount lock" || { echo "FAIL git two-mount lock"; exit 1; }
