#!/usr/bin/env bash
# Local safety of what the drive holds: links made through the API that leave the drive show as
# read-only files, links inside it work, device nodes are refused, the mount is nodev and nosuid,
# and the control endpoint is a private unix socket. MOUNT_A must be mounted (see lib.sh); a mount
# with -symlinks=all is started at MOUNT_C.
. "$(dirname "$0")/lib.sh"
fail=0; chk() { if [ "$1" = "$2" ]; then echo "ok   $3"; else echo "FAIL $3: got [$1] want [$2]"; fail=1; fi; }
D=links-$$; A=$MOUNT_A/$D
api() { curl -s -o /dev/null -w '%{http_code}' -X POST "$DRIVE_URL/d/$DRIVE/$1" -H "$AUTH_HEADER" "${@:2}"; }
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
ln -s /etc/hostname "$A/mine-abs" 2>/dev/null && chk made refused "making an absolute link here" || chk refused refused "making an absolute link here"
grep -q "link /$D/abs" "$CACHE_A.log" && chk logged logged "the mount logs it" || chk missing logged "the mount logs it"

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
