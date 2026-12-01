#!/usr/bin/env bash
# Network drop: a mount loses its network while another mount changes files, then gets it back.
# While down, cached files must still read and list; after reconnecting, the mount must show the
# changes made meanwhile. Then a short (5 s) drop.
# Needs root and iptables: the test mount runs as NET_USER, and only that user's packets are dropped.
#   NET_USER   an unprivileged local user that can run FUSE mounts (required)
# The test mount is at MOUNT_C, with a copy of the binary and its cache in a temporary folder that
# NET_USER can read; MOUNT_A must be mounted (see lib.sh).
. "$(dirname "$0")/lib.sh"
: "${NET_USER:?set NET_USER to a local user for the test mount}"
U="runuser -u $NET_USER --"
NB=$(mktemp -d); chmod 755 "$NB"; cp "$MOUNT_BIN" "$NB/remotessd-mount"; chmod 755 "$NB/remotessd-mount"
C=$NB/cache; D=$MOUNT_A/net-$$; E=$MOUNT_C/net-$$
RULE=(OUTPUT ! -o lo -m owner --uid-owner "$NET_USER" -m comment --comment remotessd-net-test -j DROP)
cleanup() { iptables -D "${RULE[@]}" 2>/dev/null; $U fusermount3 -u "$MOUNT_C" 2>/dev/null; sleep 2; rm -rf "$NB"; }
trap cleanup EXIT
S() { curl -s "$STATS_C/stats" | python3 -c 'import json,sys; s=json.load(sys.stdin); print("live=%s net=%s" % (s["live"], s["netTotal"]))'; }
live() { curl -s "$STATS_C/stats" | grep -q "\"live\":$1"; }
fail=0; chk() { if [ "$1" = "$2" ]; then echo "ok   $3"; else echo "FAIL $3: got [$1] want [$2]"; fail=1; fi; }
mkdir -p "$D" && echo v1 > "$D/a" && echo v1 > "$D/b" && drain "$CACHE_A" > /dev/null
mkdir -p "$MOUNT_C" "$C"; chown "$NET_USER" "$MOUNT_C" "$C"
$U env DRIVE_URL="$DRIVE_URL" DRIVE_KEY="$DRIVE_KEY" nohup "$NB/remotessd-mount" -drive "$DRIVE" -mount "$MOUNT_C" -cache "$C/c" -stats "$STATS_C" >> "$WORK/net-mount.log" 2>&1 < /dev/null &
# Only the mount's own user can see into it (no -allow-other), so check as that user.
for _ in $(seq 1 300); do $U mountpoint -q "$MOUNT_C" && break; sleep 0.2; done
$U mountpoint -q "$MOUNT_C" || { echo "test mount did not start; see $WORK/net-mount.log"; echo "FAIL network drop"; exit 1; }
for _ in $(seq 1 50); do live true && break; sleep 0.2; done
$U ls "$E" > /dev/null; $U cat "$E/a" > /dev/null; echo "primed: $(S)"
iptables -A "${RULE[@]}"; T0=$(date +%s); echo "network dropped for $NET_USER"
echo v2 > "$D/a"; echo new > "$D/c"; rm "$D/b"; drain "$CACHE_A" > /dev/null
for _ in $(seq 1 60); do sleep 1; live false && { echo "feed marked down after $(( $(date +%s) - T0 )) s"; break; }; done
chk "$(timeout 60 $U cat "$E/a" 2>&1)" "v1" "cached read while down"
chk "$(timeout 60 $U ls "$E" 2>&1 | xargs)" "a b" "cached listing while down"
echo "uncached read while down: $(timeout 100 $U cat "$MOUNT_C/net-missing-$$/x" 2>&1 | head -1)"
iptables -D "${RULE[@]}"; T1=$(date +%s); echo "network back"
for _ in $(seq 1 80); do sleep 0.5; live true && { echo "feed back after ~$(( $(date +%s) - T1 )) s: $(S)"; break; }; done
chk "$($U ls "$E" | xargs)" "a c" "listing after reconnect"
chk "$($U cat "$E/a")" "v2" "changed file after reconnect"
echo v3 > "$D/a"; sleep 2; chk "$($U cat "$E/a")" "v3" "change after reconnect seen within 2 s"
echo "--- short drop (5 s)"
iptables -A "${RULE[@]}"; echo v4 > "$D/a"; echo d > "$D/d"; sleep 5; iptables -D "${RULE[@]}"
sleep 4
chk "$($U ls "$E" | xargs)" "a c d" "listing after short drop"
chk "$($U cat "$E/a")" "v4" "changed file after short drop"
grep "change feed" "$WORK/net-mount.log" | tail -4
[ $fail = 0 ] && echo "PASS network drop" || { echo "FAIL network drop"; exit 1; }
