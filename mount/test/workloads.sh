#!/usr/bin/env bash
# Real developer workloads in a folder on MOUNT_A:
#   npm: clone express, add a postinstall script and a package with a native binary (esbuild),
#        npm install with scripts on, check the script ran and the binary runs, then npm test
#   cargo: build and test the itoa crate
#   pytest: the more-itertools test suite
#   usage: workloads.sh [npm] [cargo] [pytest]   (default: all three)
. "$(dirname "$0")/lib.sh"
W=$MOUNT_A/workloads-$$; mkdir -p "$W"; cd "$W" || exit 1
fail=0; run() { local t0 rc; t0=$(now); "$@"; rc=$?; echo "  rc=$rc in $(since "$t0") s"; return $rc; }
want=${*:-npm cargo pytest}
if [[ $want == *npm* ]]; then
  echo "== npm"
  git clone -q https://github.com/expressjs/express.git nodeproj && cd nodeproj && git checkout -q 4.21.2
  node -e 'const p=require("./package.json"); p.scripts.postinstall="node -e \"require(\x27fs\x27).writeFileSync(\x27postinstall.ok\x27, String(require(\x27fs\x27).readdirSync(\x27node_modules\x27).length))\""; require("fs").writeFileSync("package.json", JSON.stringify(p,null,2)+"\n")'
  npm pkg set devDependencies.esbuild=0.24.0
  run npm install --no-audit --no-fund --ignore-scripts=false > "$WORK/npm-install.log" 2>&1 || { echo "FAIL npm install"; tail -5 "$WORK/npm-install.log"; fail=1; }
  [ -s postinstall.ok ] && echo "ok   postinstall ran ($(cat postinstall.ok) packages)" || { echo "FAIL postinstall did not run"; fail=1; }
  v=$(node_modules/.bin/esbuild --version 2>&1); [ "$v" = 0.24.0 ] && echo "ok   esbuild binary runs ($v)" || { echo "FAIL esbuild: $v"; fail=1; }
  run npm test > "$WORK/npm-test.log" 2>&1 && echo "ok   npm test: $(grep -E 'passing|failing' "$WORK/npm-test.log" | tr -s ' ' | xargs)" || { echo "FAIL npm test: $(grep -E 'passing|failing' "$WORK/npm-test.log" | xargs)"; fail=1; }
  cd "$W"
fi
if [[ $want == *cargo* ]]; then
  echo "== cargo"
  git clone -q -b 1.0.11 https://github.com/dtolnay/itoa.git 2> /dev/null && cd itoa
  run cargo build > "$WORK/cargo-build.log" 2>&1 && echo "ok   cargo build" || { echo "FAIL cargo build"; tail -5 "$WORK/cargo-build.log"; fail=1; }
  run cargo test > "$WORK/cargo-test.log" 2>&1 && echo "ok   cargo test: $(grep '^test result' "$WORK/cargo-test.log" | head -1)" || { echo "FAIL cargo test"; tail -5 "$WORK/cargo-test.log"; fail=1; }
  cd "$W"
fi
if [[ $want == *pytest* ]]; then
  echo "== pytest"
  git clone -q -b v10.5.0 https://github.com/more-itertools/more-itertools.git 2> /dev/null && cd more-itertools
  run python3 -m pytest -q -p no:randomly -p no:cacheprovider > "$WORK/pytest.log" 2>&1 && echo "ok   pytest: $(tail -1 "$WORK/pytest.log")" || { echo "FAIL pytest: $(tail -1 "$WORK/pytest.log")"; fail=1; }
  cd "$W"
fi
[ $fail = 0 ] && echo "PASS workloads" || { echo "FAIL workloads"; exit 1; }
