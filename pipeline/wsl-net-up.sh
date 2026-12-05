#!/bin/bash
# WSL mirrored networking occasionally starts without a default route.
# Restore it if missing, using the gateway of whichever interface has an IPv4.
set -u
command -v ip >/dev/null 2>&1 || exit 0
ip route show default 2>/dev/null | grep -q . && exit 0
for dev in $(ls /sys/class/net 2>/dev/null); do
  case "$dev" in
    lo|loopback0|kiri0|docker*|veth*|br-*) continue ;;
  esac
  cidr=$(ip -4 -o addr show dev "$dev" 2>/dev/null | awk '{print $4}' | head -1)
  [ -z "$cidr" ] && continue
  ipv4=${cidr%/*}
  gw=$(echo "$ipv4" | awk -F. '{print $1"."$2"."$3".1"}')
  if ip route add default via "$gw" dev "$dev" 2>/dev/null; then
    echo "wsl-net-up: default via $gw dev $dev"
    exit 0
  fi
done
exit 0
