#!/usr/bin/env bash
# Local safety of what the drive holds: links made with another key that leave the drive show as
# read-only files, links inside it and links made with the mount's own key work (python -m venv),
# device nodes are refused, the mount is nodev and nosuid, and the control endpoint is a private unix
# socket. MOUNT_A and MOUNT_B must be mounted (see lib.sh). OTHER_KEY is another key for the same
# drive (a second account key, for DRIVE=-). Mounts with -symlinks=all and with OTHER_KEY are started
# at MOUNT_C.
. "$(dirname "$0")/lib.sh"
: "${OTHER_KEY:?set OTHER_KEY to a second key for the same drive}"
fail=0; chk() { if [ "$1" = "$2" ]; then echo "ok   $3"; else echo "FAIL $3: got [$1] want [$2]"; fail=1; fi; }
D=links-$$; A=$MOUNT_A/$D
case "$OTHER_KEY" in rssd_*) OTHER_AUTH="Authorization: Bearer $OTHER_KEY" ;; *) OTHER_AUTH="x-key: $OTHER_KEY" ;; esac
# Links made through the API with the other key: someone else's links, as far as MOUNT_A is concerned.
api() { curl -s -o /dev/null -w '%{http_code}' -X POST "$DRIVE_URL/d/$DRIVE/$1" -H "$OTHER_AUTH" "${@:2}"; }
mkdir -p "$A/sub" && echo inside > "$A/target" && drain "$CACHE_A" > /dev/null
chk "$(api symlink --data-urlencode "path=/$D/abs" --data-urlencode "target=$HOME/.bashrc" -G)" 200 "API makes an absolute link"
chk "$(api symlink --data-urlencode "path=/$D/sub/rel" --data-urlencode "target=../target" -G)" 200 "API makes a relative link"
chk "$(api symlink --data-urlencode "path=/$D/up" --data-urlencode "target=../../../etc/passwd" -G)" 200 "API makes a link climbing out"
sleep 2

chk "$(stat -c %F "$A/abs")" "regular file" "absolute link shows as a file"
chk "$(cat "$A/abs")" "$HOME/.bashrc" "its content is the link text"
chk "$(stat -c %a "$A/abs")" 444 "it is read-only"
# root ignores permission bits, so the refusal must come from the mount itself.
(echo x > "$A/abs") 2>/dev/null && chk wrote refused "writing it is refused" || chk refused refused "writing it is refused"
chk "$(stat -c %F "$A/up")" "regular file" "a link climbing out of the drive shows as a file"
chk "$(find "$A" -maxdepth 1 -name abs -type f | wc -l)" 1 "listing shows it as a file (find -type f)"
chk "$(stat -c %F "$A/sub/rel")" "symbolic link" "relative link inside shows as a link"
chk "$(cat "$A/sub/rel")" inside "and reads its target"
ln -s ../target "$A/sub/mine" && chk "$(cat "$A/sub/mine")" inside "a relative link made here works"
grep -q "link /$D/abs" "$CACHE_A.log" && chk logged logged "the mount logs it" || chk missing logged "the mount logs it"

# Links made with this mount's own key are shown as links wherever they point.
ln -s /etc/hostname "$A/mine-abs" && chk "$(stat -c %F "$A/mine-abs")" "symbolic link" "an absolute link made here is a link"
chk "$(cat "$A/mine-abs")" "$(cat /etc/hostname)" "and reads its target"
ln -s ../../../etc/hostname "$A/sub/mine-up" && chk "$(readlink "$A/sub/mine-up")" ../../../etc/hostname "a link made here climbing out is a link"
# python -m venv makes absolute links (bin/python -> /usr/bin/python3). Without ensurepip (Debian's
# python3-venv) only the pip step fails, so it is left out then.
python3 -c 'import ensurepip' 2>/dev/null && venv=() || venv=(--without-pip)
(cd "$A" && python3 -m venv "${venv[@]}" .venv) && chk ok ok "python3 -m venv ${venv[*]} on the mount" || chk failed ok "python3 -m venv on the mount"
chk "$("$A/.venv/bin/python" -c 'print(1)' 2>&1)" 1 ".venv/bin/python runs"
venvlink=$(readlink "$A/.venv/bin/python3")
case $venvlink in /*) chk absolute absolute "the venv's python3 link is absolute ($venvlink)" ;; *) chk "$venvlink" absolute "the venv's python3 link is absolute" ;; esac
drain "$CACHE_A" > /dev/null; sleep 2
chk "$(stat -c %F "$MOUNT_B/$D/.venv/bin/python3")" "symbolic link" "the same key on another mount sees the venv's absolute link as a link"
chk "$("$MOUNT_B/$D/.venv/bin/python" -c 'print(1)' 2>&1)" 1 "and the venv runs there"
chk "$(stat -c %F "$MOUNT_B/$D/abs")" "regular file" "another key's absolute link is a file there too"
O=$WORK/links-other; rm -rf "$O"
DRIVE_KEY=$OTHER_KEY mount_up "$MOUNT_C" "$O" "" || exit 1
chk "$(stat -c %F "$MOUNT_C/$D/.venv/bin/python3")" "regular file" "a mount with another key sees the venv's absolute link as a file"
chk "$(cat "$MOUNT_C/$D/.venv/bin/python3")" "$venvlink" "holding the link text"
chk "$(stat -c %F "$MOUNT_C/$D/mine-abs")" "regular file" "and the absolute link made on the first mount too"
chk "$(stat -c %F "$MOUNT_C/$D/sub/mine")" "symbolic link" "a relative link inside is still a link there"
chk "$(stat -c %F "$MOUNT_C/$D/abs")" "symbolic link" "the other key's own absolute link is a link on its mount"
mount_down "$MOUNT_C" "$O"; rm -rf "$O" "$O.log" "$O.pid"

mknod "$A/dev" c 1 3 2>/dev/null && chk made refused "mknod of a device" || chk refused refused "mknod of a device"
mkfifo "$A/fifo" && chk "$(stat -c %F "$A/fifo")" fifo "a fifo can still be made"
opts=$(awk -v m="$MOUNT_A" '$2==m {print $4}' /proc/mounts)
case ",$opts," in *,nodev,*) chk nodev nodev "mounted nodev" ;; *) chk "$opts" nodev "mounted nodev" ;; esac
case ",$opts," in *,nosuid,*) chk nosuid nosuid "mounted nosuid" ;; *) chk "$opts" nosuid "mounted nosuid" ;; esac

chk "$(stat -c %a "$CACHE_A")" 700 "cache directory is 0700"
chk "$(stat -c '%F %a' "$CACHE_A/control.sock")" "socket 600" "control socket is private"
chk "$(stats "$CACHE_A" | python3 -c 'import json,sys; print("live" in json.load(sys.stdin))')" True "stats answer on the socket"
pid=$(cat "$CACHE_A.pid"); tcp=$(ss -Hltnp 2>/dev/null | grep -c "pid=$pid,") || true
chk "$tcp" 0 "no TCP port is open"
chk "$(grep -o '"stats": "[^"]*"' "$CACHE_A/status.json" | cut -c1-15)" '"stats": "unix:' "status.json names the socket"

C=$WORK/links-all; rm -rf "$C"
mount_up "$MOUNT_C" "$C" "" -symlinks=all || exit 1
chk "$(stat -c %F "$MOUNT_C/$D/abs")" "symbolic link" "-symlinks=all shows the absolute link as a link"
mount_down "$MOUNT_C" "$C"; rm -rf "$C" "$C.log" "$C.pid"
rm -rf "$A"
[ $fail = 0 ] && echo "PASS links" || { echo "FAIL links"; exit 1; }
