#!/bin/bash
# First-boot provisioning of a GodotPod distro created by create-distro.ps1 (run as root):
# base packages, a user with passwordless sudo, and /etc/wsl.conf. Setup's base_tools step
# installs the build packages afterwards.
#   provision-distro.sh <user>
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
user=${1:-}
[[ $user =~ ^[a-z_][a-z0-9_-]*$ ]] || { echo "error: invalid Linux user name '$user'"; exit 1; }
[ "$(id -u)" = 0 ] || { echo "error: run as root (wsl -u root)"; exit 1; }

# WSL sometimes starts without a default route; the boot hook restores it (once iproute2 exists).
install -m755 "$HERE/wsl-net-up.sh" /usr/local/bin/wsl-net-up
/usr/local/bin/wsl-net-up || true

export DEBIAN_FRONTEND=noninteractive
if ! apt-get update -q; then
	echo "error: apt-get update failed; check that Windows has internet and that WSL networking works (wsl -d <distro> -u root -- ping -c1 deb.debian.org)"
	exit 1
fi
apt-get install -y -q --no-install-recommends sudo ca-certificates curl iproute2 procps less

id -u "$user" >/dev/null 2>&1 || useradd -m -s /bin/bash -G sudo "$user"
echo "$user ALL=(ALL) NOPASSWD:ALL" >"/etc/sudoers.d/90-$user"
chmod 440 "/etc/sudoers.d/90-$user"

# metadata: real permissions on /mnt/c (dpkg-deb refuses world-writable control directories).
cat >/etc/wsl.conf <<EOF
[user]
default=$user

[boot]
command=/usr/local/bin/wsl-net-up

[automount]
options = "metadata,umask=022,fmask=011"

[interop]
appendWindowsPath=false
EOF
echo "distro ready: user $user"
