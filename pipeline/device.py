"""GodotPod device helper: talk to a jailbroken iPhone over SSH.

Transport: Apple's usbmuxd on Windows (Apple Mobile Device Service, 127.0.0.1:27015, or
USBMUXD_SOCKET_ADDRESS=host:port) tunnels a TCP connection to the device's SSH port; no iproxy.
--host/--port connects straight to an existing iproxy or Wi-Fi SSH endpoint instead.

Usage: uv run --with paramiko device.py [--udid X] [--host H --port P] [--user root] [--ssh-port N] <cmd> ...
  list | info | install-deb <deb> | install-ipa <ipa> [--method auto|trollstore|jb] | uninstall <bundleid>
  launch <bundleid> | kill <proc> | ps <proc> | tail <remote> [--lines N] [--follow]
  crashes <proc> | pull-crash <name> <local dest> | exec <cmd>
  symbolicate <local .ips> --distro <wsl distro> --binary <wsl path> [--binary ...]
Password: env GODOTPOD_SSH_PASSWORD (default "alpine").
Output: plain lines are log; lines starting with "@@" are one compact JSON event.
"""
from __future__ import annotations

import argparse
import gzip
import io
import json
import lzma
import os
import plistlib
import posixpath
import re
import shlex
import socket
import struct
import subprocess
import sys
import tarfile
import time
import zipfile

USBMUX_DEFAULT = ("127.0.0.1", 27015)
SSH_PORTS = (22, 44)  # OpenSSH, then palera1n's rootless dropbear
CRASH_DIR = "/var/mobile/Library/Logs/CrashReporter"
CHUNK = 1 << 20
PATH_PREFIX = (
    "export PATH=/var/jb/usr/bin:/var/jb/usr/sbin:/var/jb/bin:/var/jb/sbin:"
    "/cores/binpack/usr/bin:/cores/binpack/bin:/usr/bin:/bin:/usr/sbin:/sbin:$PATH; "
)
TROLLSTORE_HELPERS = (
    "/var/jb/Applications/TrollStoreLite.app/trollstorehelper",
    "/Applications/TrollStoreLite.app/trollstorehelper",
    "/var/containers/Bundle/Application/*/TrollStore.app/trollstorehelper",
    "/var/containers/Bundle/Application/*/TrollStoreLite.app/trollstorehelper",
)


class Fail(Exception):
    pass


def emit(obj: dict) -> None:
    print("@@" + json.dumps(obj, separators=(",", ":")), flush=True)


def log(msg: str) -> None:
    print(msg, flush=True)


q = shlex.quote


# --------------------------------------------------------------------------- usbmux
class Usbmux:
    """One usbmuxd connection; after connect() it is a raw tunnel to the device port."""

    def __init__(self) -> None:
        addr = USBMUX_DEFAULT
        env = os.environ.get("USBMUXD_SOCKET_ADDRESS", "")
        if ":" in env:
            host, port = env.rsplit(":", 1)
            addr = (host, int(port))
        try:
            self.sock = socket.create_connection(addr, timeout=5)
        except OSError as exc:
            raise Fail(
                f"cannot reach usbmuxd at {addr[0]}:{addr[1]} ({exc}); is iTunes / Apple Devices "
                "(Apple Mobile Device Service) installed and running?"
            ) from exc
        self.tag = 0

    def _send(self, msg: dict) -> None:
        msg = {"ClientVersionString": "godotpod", "ProgName": "godotpod", **msg}
        body = plistlib.dumps(msg)
        self.tag += 1
        self.sock.sendall(struct.pack("<IIII", 16 + len(body), 1, 8, self.tag) + body)

    def _recv_exact(self, n: int) -> bytes:
        buf = b""
        while len(buf) < n:
            part = self.sock.recv(n - len(buf))
            if not part:
                raise Fail("usbmuxd closed the connection")
            buf += part
        return buf

    def _recv(self) -> dict:
        length, _ver, _type, _tag = struct.unpack("<IIII", self._recv_exact(16))
        return plistlib.loads(self._recv_exact(length - 16))

    def list_devices(self) -> list[dict]:
        self._send({"MessageType": "ListDevices"})
        return self._recv().get("DeviceList", [])

    def connect(self, device_id: int, port: int) -> socket.socket | None:
        self._send({"MessageType": "Connect", "DeviceID": device_id, "PortNumber": socket.htons(port)})
        res = self._recv()
        if res.get("MessageType") != "Result" or res.get("Number") != 0:
            self.sock.close()
            return None
        self.sock.settimeout(None)
        return self.sock


def usb_devices() -> list[dict]:
    mux = Usbmux()
    try:
        devs = mux.list_devices()
    finally:
        mux.sock.close()
    out = []
    for d in devs:
        p = d.get("Properties", {})
        out.append(
            {
                "udid": p.get("SerialNumber") or p.get("UDID"),
                "deviceId": d.get("DeviceID", p.get("DeviceID")),
                "connection": "USB" if p.get("ConnectionType", "USB") == "USB" else p.get("ConnectionType"),
                "productId": p.get("ProductID"),
                "locationId": p.get("LocationID"),
            }
        )
    return out


def pick_device(udid: str | None) -> dict:
    devs = [d for d in usb_devices() if d["connection"] == "USB"]
    if udid:
        devs = [d for d in devs if (d["udid"] or "").replace("-", "").lower() == udid.replace("-", "").lower()]
        if not devs:
            raise Fail(f"device {udid} is not connected over USB")
    if not devs:
        raise Fail("no iPhone connected over USB (unlock it and trust this PC)")
    return devs[0]


# --------------------------------------------------------------------------- ssh
class Device:
    def __init__(self, args: argparse.Namespace) -> None:
        import paramiko  # imported lazily so `symbolicate` and `list` work without it

        self.paramiko = paramiko
        self.args = args
        self.cli = paramiko.SSHClient()
        self.cli.set_missing_host_key_policy(paramiko.AutoAddPolicy())
        password = os.environ.get("GODOTPOD_SSH_PASSWORD", "alpine")
        if args.host:
            target, sock = f"{args.host}:{args.port}", None
            host, port = args.host, args.port
        else:
            dev = pick_device(args.udid)
            ports = (args.ssh_port,) if args.ssh_port else SSH_PORTS
            sock = None
            for port in ports:
                sock = Usbmux().connect(dev["deviceId"], port)
                if sock:
                    break
            if not sock:
                raise Fail(f"device {dev['udid']} accepts no SSH on port(s) {', '.join(map(str, ports))}; "
                           "is OpenSSH/dropbear running on the jailbreak?")
            target, host = f"usb:{dev['udid']}:{port}", "127.0.0.1"
        try:
            self.cli.connect(host, port=port, username=args.user, password=password, sock=sock,
                             timeout=15, banner_timeout=20, auth_timeout=20,
                             allow_agent=False, look_for_keys=False)
        except paramiko.AuthenticationException as exc:
            raise Fail(f"SSH authentication failed for {args.user}@{target} (check the SSH password)") from exc
        except (OSError, paramiko.SSHException) as exc:
            raise Fail(f"SSH connection to {target} failed: {exc}") from exc
        self.target = target
        self._layout: dict | None = None

    def close(self) -> None:
        self.cli.close()

    def run(self, cmd: str, timeout: float = 600, check: bool = False) -> tuple[int, str, str]:
        _in, out, err = self.cli.exec_command(PATH_PREFIX + cmd, timeout=timeout)
        o = out.read().decode("utf-8", "replace")
        e = err.read().decode("utf-8", "replace")
        rc = out.channel.recv_exit_status()
        if check and rc != 0:
            raise Fail(f"`{cmd}` failed (rc={rc}): {(o + e).strip()[-1500:]}")
        return rc, o, e

    def read_bytes(self, path: str) -> bytes:
        _in, out, err = self.cli.exec_command(f"cat {q(path)}", timeout=300)
        data = out.read()
        if out.channel.recv_exit_status() != 0:
            raise Fail(f"cannot read {path}: {err.read().decode('utf-8', 'replace').strip()}")
        return data

    def push_stream(self, remote_cmd: str, chunks, total: int, label: str) -> None:
        chan = self.cli.get_transport().open_session()
        chan.exec_command(PATH_PREFIX + remote_cmd)
        sent, t0, last = 0, time.time(), 0.0
        for block in chunks:
            # paramiko's sendall re-slices its argument per packet; keep each call small.
            view = memoryview(block)
            for i in range(0, len(view), CHUNK):
                chan.sendall(bytes(view[i:i + CHUNK]))
            sent += len(block)
            now = time.time()
            if total and now - last >= 1:
                emit({"type": "progress", "id": "upload", "pct": min(100, 100 * sent // total)})
                last = now
        chan.shutdown_write()
        err = b""
        while not chan.exit_status_ready() or chan.recv_stderr_ready():
            if chan.recv_stderr_ready():
                err += chan.recv_stderr(65536)
            else:
                time.sleep(0.05)
        rc = chan.recv_exit_status()
        if rc != 0:
            raise Fail(f"{label} failed (rc={rc}): {err.decode('utf-8', 'replace').strip()}")
        dt = max(time.time() - t0, 0.001)
        log(f"  {label}: {sent:,} bytes in {dt:.1f}s ({sent / 1e6 / dt:.2f} MB/s)")

    def push_file(self, local: str, remote: str) -> None:
        size = os.path.getsize(local)
        log(f"upload {os.path.basename(local)} -> {remote} ({size:,} bytes)")

        def chunks():
            with open(local, "rb") as fh:
                while block := fh.read(CHUNK):
                    yield block

        self.push_stream(f"cat > {q(remote)}", chunks(), size, "upload")

    def layout(self) -> dict:
        """Jailbreak type, staging dir and TrollStore helper, probed once per session."""
        if self._layout is None:
            helpers = " ".join(TROLLSTORE_HELPERS)
            script = (
                "if [ -d /var/jb/usr/bin ]; then echo jb=rootless; "
                "elif [ -x /usr/bin/dpkg ] || [ -f /.bootstrapped ] || [ -f /.installed_dopamine ]; then echo jb=rootful; "
                "else echo jb=none; fi; "
                f"for p in {helpers}; do [ -f \"$p\" ] && echo helper=$p; done; "
                "command -v dpkg >/dev/null 2>&1 && echo dpkg=1; "
                "echo machine=$(sysctl -n hw.machine 2>/dev/null || uname -m)"
            )
            _rc, out, _ = self.run(script, timeout=30)
            kv: dict = {"helpers": []}
            for line in out.splitlines():
                k, _, v = line.partition("=")
                if k == "helper":
                    kv["helpers"].append(v)
                elif k:
                    kv[k] = v
            kv["staging"] = "/var/jb/tmp" if kv.get("jb") == "rootless" else "/tmp"
            kv["apps"] = "/var/jb/Applications" if kv.get("jb") == "rootless" else "/Applications"
            self._layout = kv
        return self._layout


# --------------------------------------------------------------------------- package metadata
def ar_members(path: str):
    with open(path, "rb") as fh:
        if fh.read(8) != b"!<arch>\n":
            raise Fail(f"{path} is not a .deb (ar archive)")
        while len(hdr := fh.read(60)) == 60:
            name = hdr[0:16].decode("ascii", "replace").strip().rstrip("/")
            size = int(hdr[48:58].decode("ascii").strip())
            data = fh.read(size)
            if size % 2:
                fh.read(1)
            yield name, data


def untar_bytes(name: str, data: bytes) -> tarfile.TarFile:
    if name.endswith(".gz"):
        data = gzip.decompress(data)
    elif name.endswith(".xz"):
        data = lzma.decompress(data, format=lzma.FORMAT_XZ)
    elif name.endswith(".lzma"):
        data = lzma.decompress(data, format=lzma.FORMAT_ALONE)
    elif not name.endswith(".tar"):
        raise Fail(f"unsupported .deb member compression: {name}")
    return tarfile.open(fileobj=io.BytesIO(data), mode="r:")


def deb_info(path: str) -> dict:
    """Package name plus the bundled app's install path and bundle id."""
    info: dict = {"package": None, "app": None, "bundleId": None}
    for name, data in ar_members(path):
        if name.startswith("control.tar"):
            with untar_bytes(name, data) as tf:
                for m in tf.getmembers():
                    if m.isfile() and m.name.lstrip("./") == "control":
                        for line in tf.extractfile(m).read().decode("utf-8", "replace").splitlines():
                            if line.startswith("Package:"):
                                info["package"] = line.split(":", 1)[1].strip()
        elif name.startswith("data.tar"):
            with untar_bytes(name, data) as tf:
                for m in tf.getmembers():
                    parts = m.name.lstrip(".").strip("/").split("/")
                    if m.isfile() and len(parts) >= 2 and parts[-1] == "Info.plist" and parts[-2].endswith(".app") \
                            and not any(p.endswith(".app") for p in parts[:-2]):
                        plist = plistlib.load(tf.extractfile(m))
                        info["app"] = "/" + "/".join(parts[:-1])
                        info["bundleId"] = plist.get("CFBundleIdentifier")
                        break
    if not info["package"]:
        raise Fail(f"{path} has no control Package field")
    return info


def ipa_info(path: str) -> dict:
    with zipfile.ZipFile(path) as zf:
        plists = [n for n in zf.namelist() if re.fullmatch(r"Payload/[^/]+\.app/Info\.plist", n)]
        if not plists:
            raise Fail(f"{path}: no Payload/<name>.app/Info.plist")
        plist = plistlib.loads(zf.read(plists[0]))
    return {
        "appDir": plists[0].split("/")[1],
        "bundleId": plist.get("CFBundleIdentifier"),
        "exe": plist.get("CFBundleExecutable"),
    }


# --------------------------------------------------------------------------- commands
def cmd_list(args) -> None:
    if args.host:
        emit({"type": "device", "udid": None, "connection": "network", "host": args.host, "port": args.port})
        return
    devs = usb_devices()
    for d in devs:
        emit({"type": "device", **d})
        log(f"{d['udid']}  {d['connection']}  (usbmux id {d['deviceId']})")
    if not devs:
        log("no devices")


def cmd_info(dev: Device, args) -> None:
    lay = dev.layout()
    ver = {}
    try:
        ver = plistlib.loads(dev.read_bytes("/System/Library/CoreServices/SystemVersion.plist"))
    except (Fail, plistlib.InvalidFileException) as exc:
        log(f"warning: SystemVersion.plist unreadable: {exc}")
    helper = lay["helpers"][0] if lay["helpers"] else None
    ev = {
        "type": "info",
        "model": lay.get("machine"),
        "ios": ver.get("ProductVersion"),
        "build": ver.get("ProductBuildVersion"),
        "jailbreak": lay.get("jb", "none"),
        "trollstore": helper is not None,
        "trollstoreHelper": helper,
        "dpkg": lay.get("dpkg") == "1",
    }
    emit(ev)
    log(f"{ev['model']} iOS {ev['ios']} ({ev['build']}), jailbreak {ev['jailbreak']}, "
        f"TrollStore helper {helper or 'none'}, dpkg {'yes' if ev['dpkg'] else 'no'}")


def uicache_register(dev: Device, app_path: str | None) -> None:
    if app_path:
        rc, out, err = dev.run(f"uicache -p {q(app_path)}", timeout=300)
    else:
        rc, out, err = dev.run("uicache -a", timeout=600)
    if rc != 0:
        log(f"warning: uicache failed (rc={rc}): {(out + err).strip()}")


def cmd_install_deb(dev: Device, args) -> None:
    info = deb_info(args.deb)
    lay = dev.layout()
    if not lay.get("dpkg"):
        raise Fail("the device has no dpkg (not jailbroken?)")
    if lay.get("jb") == "rootless" and info["app"] and not info["app"].startswith("/var/jb/"):
        raise Fail(f"{args.deb} installs to {info['app']}, but this device is rootless (/var/jb)")
    remote = f"{lay['staging']}/{os.path.basename(args.deb)}"
    dev.run(f"mkdir -p {q(lay['staging'])}", check=True)
    dev.push_file(args.deb, remote)
    log("dpkg -i ...")
    rc, out, err = dev.run(f"dpkg -i {q(remote)} 2>&1", timeout=1800)
    dev.run(f"rm -f {q(remote)}")
    for line in (out + err).splitlines():
        if line.strip():
            log("  " + line)
    if rc != 0:
        raise Fail(f"dpkg -i failed (rc={rc})")
    uicache_register(dev, info["app"])
    emit({"type": "installed", "method": "deb", "bundleId": info["bundleId"], "package": info["package"], "path": info["app"]})
    log(f"installed {info['package']} -> {info['app']}")


def ipa_app_tar(path: str, app_dir: str, exe: str | None):
    """Yield a tar stream of Payload/<app>/ with sane Unix modes (Windows-made zips carry none)."""
    buf = io.BytesIO()
    prefix = f"Payload/{app_dir}/"
    with zipfile.ZipFile(path) as zf, tarfile.open(fileobj=buf, mode="w|") as tf:
        for zi in zf.infolist():
            if not zi.filename.startswith(prefix):
                continue
            rel = app_dir + "/" + zi.filename[len(prefix):]
            ti = tarfile.TarInfo(rel.rstrip("/"))
            ti.mtime = time.mktime(zi.date_time + (0, 0, -1))
            ti.uid = ti.gid = 0
            unix = zi.external_attr >> 16
            if zi.is_dir():
                ti.type, ti.mode = tarfile.DIRTYPE, 0o755
                tf.addfile(ti)
            elif unix and (unix & 0o170000) == 0o120000:
                ti.type, ti.linkname, ti.mode = tarfile.SYMTYPE, zf.read(zi).decode(), 0o755
                tf.addfile(ti)
            else:
                executable = bool(unix & 0o111) or rel == f"{app_dir}/{exe}" or rel.endswith(".dylib")
                ti.mode = 0o755 if executable else 0o644
                ti.size = zi.file_size
                with zf.open(zi) as fh:
                    tf.addfile(ti, fh)
            if buf.tell() >= CHUNK:
                yield buf.getvalue()
                buf.seek(0)
                buf.truncate()
    yield buf.getvalue()


def cmd_install_ipa(dev: Device, args) -> None:
    info = ipa_info(args.ipa)
    lay = dev.layout()
    method = args.method
    if method == "auto":
        method = "trollstore" if lay["helpers"] else ("jb" if lay.get("jb") != "none" else None)
        if not method:
            raise Fail("no TrollStore helper and no jailbreak found on the device")
    if method == "trollstore":
        if not lay["helpers"]:
            raise Fail("TrollStore / TrollStoreLite is not installed on the device")
        helper = lay["helpers"][0]
        remote = f"{lay['staging']}/{os.path.basename(args.ipa)}"
        dev.run(f"mkdir -p {q(lay['staging'])}", check=True)
        dev.push_file(args.ipa, remote)
        log(f"{helper} install ...")
        rc, out, err = dev.run(f"{q(helper)} install {q(remote)} 2>&1", timeout=1800)
        dev.run(f"rm -f {q(remote)}")
        for line in (out + err).splitlines():
            if line.strip():
                log("  " + line)
        if rc != 0:
            raise Fail(f"TrollStore helper install failed (rc={rc})")
        m = re.search(r"new app path: (\S+)", out + err)
        emit({"type": "installed", "method": "trollstore", "bundleId": info["bundleId"], "path": m.group(1) if m else None})
    else:
        # Jailbreak copy: the binaries keep the entitlements build-ios.sh signed in.
        if lay.get("jb") == "none":
            raise Fail("method jb needs a jailbroken device")
        stage = f"{lay['staging']}/godotpod-ipa"
        dest = f"{lay['apps']}/{info['appDir']}"
        dev.run(f"rm -rf {q(stage)} && mkdir -p {q(stage)}", check=True)
        log(f"upload {info['appDir']} -> {dest}")
        dev.push_stream(f"tar -xf - -C {q(stage)}", ipa_app_tar(args.ipa, info["appDir"], info["exe"]), 0, "upload")
        dev.run(f"rm -rf {q(dest)} && mv {q(stage + '/' + info['appDir'])} {q(dest)} && rm -rf {q(stage)}", check=True)
        uicache_register(dev, dest)
        emit({"type": "installed", "method": "jb", "bundleId": info["bundleId"], "path": dest})
    log(f"installed {info['bundleId']} ({method})")


def cmd_uninstall(dev: Device, args) -> None:
    bid = args.bundleid
    lay = dev.layout()
    pkg = bid.lower()
    if lay.get("dpkg") and dev.run(f"dpkg-query -W {q(pkg)} >/dev/null 2>&1")[0] == 0:
        _rc, out, _ = dev.run(f"dpkg -L {q(pkg)} | grep '\\.app$' | head -n1")
        app = out.strip()
        dev.run(f"dpkg -r {q(pkg)} 2>&1", timeout=600, check=True)
        if app:
            dev.run(f"uicache -u {q(app)}")
        log(f"removed package {pkg}")
        emit({"type": "uninstalled", "method": "deb", "bundleId": bid})
        return
    _rc, out, _ = dev.run(
        f"grep -l -F {q('<string>' + bid + '</string>')} {q(lay['apps'])}/*.app/Info.plist 2>/dev/null | head -n1")
    if out.strip():
        app = posixpath.dirname(out.strip())
        dev.run(f"uicache -u {q(app)}; rm -rf {q(app)}", check=True)
        log(f"removed {app}")
        emit({"type": "uninstalled", "method": "jb", "bundleId": bid})
        return
    if lay["helpers"]:
        rc, out, err = dev.run(f"{q(lay['helpers'][0])} uninstall {q(bid)} 2>&1", timeout=600)
        if rc == 0:
            log(f"TrollStore removed {bid}")
            emit({"type": "uninstalled", "method": "trollstore", "bundleId": bid})
            return
        log((out + err).strip())
    raise Fail(f"{bid} is not installed (no dpkg package, no app in {lay['apps']}, TrollStore did not remove it)")


def cmd_launch(dev: Device, args) -> None:
    rc, out, err = dev.run(f"uiopen --bundleid {q(args.bundleid)} 2>&1", timeout=60)
    if rc != 0:
        raise Fail(f"launch failed (rc={rc}): {(out + err).strip()}")
    emit({"type": "launched", "bundleId": args.bundleid})
    log(f"launched {args.bundleid}")


def processes(dev: Device, name: str) -> list[dict]:
    _rc, out, _ = dev.run("ps -axo pid=,rss=,%cpu=,comm=", timeout=30)
    procs = []
    for line in out.splitlines():
        parts = line.split(None, 3)
        if len(parts) == 4 and posixpath.basename(parts[3].strip()) == name:
            procs.append({"pid": int(parts[0]), "rssKb": int(parts[1]), "cpu": float(parts[2]), "path": parts[3].strip()})
    return procs


def cmd_ps(dev: Device, args) -> None:
    procs = processes(dev, args.proc)
    for p in procs:
        emit({"type": "proc", "name": args.proc, "pid": p["pid"], "running": True, "rssKb": p["rssKb"], "cpu": p["cpu"]})
        log(f"{args.proc}: pid {p['pid']}, {p['rssKb'] / 1024:.1f} MB RSS, {p['cpu']}% CPU ({p['path']})")
    if not procs:
        emit({"type": "proc", "name": args.proc, "pid": None, "running": False, "rssKb": None, "cpu": None})
        log(f"{args.proc}: not running")


def cmd_kill(dev: Device, args) -> None:
    procs = processes(dev, args.proc)
    if procs:
        dev.run("kill -9 " + " ".join(str(p["pid"]) for p in procs), check=True)
        log(f"killed {args.proc} (pid {', '.join(str(p['pid']) for p in procs)})")
    else:
        log(f"{args.proc}: not running")
    emit({"type": "proc", "name": args.proc, "pid": None, "running": False, "rssKb": None, "cpu": None})


def cmd_tail(dev: Device, args) -> None:
    chan = dev.cli.get_transport().open_session()
    chan.exec_command(PATH_PREFIX + f"tail -n {int(args.lines)} {'-F ' if args.follow else ''}{q(args.path)}")
    pending = b""
    while True:
        data = chan.recv(65536)
        if not data:
            break
        pending += data
        *lines, pending = pending.split(b"\n")
        for line in lines:
            print(line.decode("utf-8", "replace").rstrip("\r"), flush=True)
    if pending:
        print(pending.decode("utf-8", "replace"), flush=True)
    err = chan.recv_stderr(65536).decode("utf-8", "replace").strip()
    rc = chan.recv_exit_status()
    if rc != 0:
        raise Fail(f"tail failed (rc={rc}): {err}")


def cmd_crashes(dev: Device, args) -> None:
    # find + stat would differ between BSD and GNU userlands; ls -lnT and head are everywhere.
    script = (
        f"cd {CRASH_DIR} 2>/dev/null || exit 0; "
        f"for f in $(find . -maxdepth 2 -type f -name '*.ips' | grep -iF -- {q(args.proc)}); do "
        "m=$(date -r \"$f\" +%s 2>/dev/null || stat -f %m \"$f\" 2>/dev/null || stat -c %Y \"$f\"); "
        "h=$(head -n 1 \"$f\" | head -c 2000 | tr -d '\\t'); "
        "printf '%s\\t%s\\t%s\\t%s\\n' \"${f#./}\" \"$(wc -c < \"$f\" | tr -d ' ')\" \"$m\" \"$h\"; done"
    )
    _rc, out, _ = dev.run(script, timeout=120)
    rows = []
    for line in out.splitlines():
        if not line.strip():
            continue
        cols = line.split("\t", 3)
        name, size = cols[0], cols[1]
        mtime = cols[2].strip() if len(cols) > 2 else ""
        header = cols[3] if len(cols) > 3 else ""
        bug_type = None
        try:
            bug_type = str(json.loads(header).get("bug_type"))
        except (ValueError, AttributeError):
            pass
        t = int(mtime) if mtime.isdigit() else None
        rows.append({"name": name, "time": t, "size": int(size) if size.isdigit() else None, "bugType": bug_type})
    rows.sort(key=lambda r: r["time"] or 0, reverse=True)
    for r in rows:
        emit({"type": "crash", **r,
              "time": time.strftime("%Y-%m-%dT%H:%M:%S", time.localtime(r["time"])) if r["time"] else None})
        log(f"{r['name']}  bug_type {r['bugType']}  {r['size']} bytes  "
            f"{time.strftime('%Y-%m-%d %H:%M:%S', time.localtime(r['time'])) if r['time'] else '?'}")
    if not rows:
        log(f"no crash reports for {args.proc}")


def cmd_pull_crash(dev: Device, args) -> None:
    name = args.name
    if name.startswith("/") or ".." in name.split("/"):
        raise Fail("crash name must be relative to " + CRASH_DIR)
    data = dev.read_bytes(f"{CRASH_DIR}/{name}")
    dest = args.dest
    if os.path.isdir(dest) or dest.endswith(("/", "\\")):
        os.makedirs(dest, exist_ok=True)
        dest = os.path.join(dest, posixpath.basename(name))
    os.makedirs(os.path.dirname(os.path.abspath(dest)), exist_ok=True)
    with open(dest, "wb") as fh:
        fh.write(data)
    emit({"type": "pulled", "name": name, "path": os.path.abspath(dest), "size": len(data)})
    log(f"saved {dest} ({len(data):,} bytes)")


def cmd_exec(dev: Device, args) -> None:
    rc, out, err = dev.run(" ".join(args.command), timeout=args.timeout)
    sys.stdout.write(out)
    if err:
        sys.stdout.write(err)
    sys.stdout.flush()
    emit({"type": "exit", "code": rc})
    if rc != 0:
        sys.exit(rc)


# --------------------------------------------------------------------------- symbolication
def wsl(distro: str, script: str, timeout: float = 300) -> str:
    env = {**os.environ, "WSL_UTF8": "1"}
    res = subprocess.run(["wsl.exe", "-d", distro, "-e", "bash", "-s"], input=script.encode(),
                         capture_output=True, env=env, timeout=timeout)
    out = res.stdout.decode("utf-8", "replace")
    if res.returncode != 0:
        raise Fail(f"WSL ({distro}) failed (rc={res.returncode}): {(out + res.stderr.decode('utf-8', 'replace')).strip()[-1500:]}")
    return out


WSL_TOOLS = 'T="${THEOS:-$HOME/theos}/toolchain/linux/iphone/bin"\n'


def binary_meta(distro: str, binaries: list[str]) -> list[dict]:
    """UUID and __TEXT vmaddr of each Mach-O (plus a sibling <binary>.dylib when present)."""
    script = WSL_TOOLS + "for b in " + " ".join(q(b) for b in binaries) + """; do
  for f in "$b" "$b.dylib"; do
    [ -f "$f" ] || { [ "$f" = "$b" ] && echo "MISSING $f"; continue; }
    echo "BIN $f"
    "$T/llvm-objdump" --macho --private-headers "$f" | awk '
      /cmd LC_UUID/ {u=1} u && $1=="uuid" {print "UUID " $2; u=0}
      /segname __TEXT$/ {t=1} t && $1=="vmaddr" {print "TEXT " $2; t=0}'
  done
done
"""
    metas, cur = [], None
    for line in wsl(distro, script).splitlines():
        kind, _, val = line.partition(" ")
        if kind == "MISSING":
            raise Fail(f"binary not found in WSL {distro}: {val}")
        if kind == "BIN":
            cur = {"path": val, "name": posixpath.basename(val), "uuid": None, "text": 0}
            metas.append(cur)
        elif kind == "UUID" and cur:
            cur["uuid"] = val.replace("-", "").upper()
        elif kind == "TEXT" and cur and not cur["text"]:
            cur["text"] = int(val, 16)
    return metas


def symbolize(distro: str, jobs: dict[str, list[int]]) -> dict[tuple[str, int], list[dict]]:
    """jobs: binary path -> file addresses. Returns (path, addr) -> inlined frames, innermost first."""
    if not jobs:
        return {}
    parts = [WSL_TOOLS]
    order = []
    for path, addrs in jobs.items():
        addrs = sorted(set(addrs))
        order.append((path, addrs))
        parts.append(f"echo '@@BIN'\n\"$T/llvm-symbolizer\" --obj={q(path)} --functions=linkage --demangle --inlining "
                     + " ".join(hex(a) for a in addrs) + "\n")
    out = wsl(distro, "".join(parts), timeout=600)
    result: dict = {}
    sections = out.split("@@BIN\n")[1:]
    for (path, addrs), sec in zip(order, sections):
        blocks = sec.strip("\n").split("\n\n")
        for addr, block in zip(addrs, blocks):
            lines = [ln for ln in block.splitlines() if ln.strip()]
            frames = []
            for i in range(0, len(lines) - 1, 2):
                fn, loc = lines[i], lines[i + 1]
                file, line = loc, None
                m = re.match(r"(.*):(\d+):(\d+)$", loc)
                if m:
                    file, line = m.group(1), int(m.group(2))
                frames.append({"symbol": None if fn == "??" else fn,
                               "file": None if file.startswith("??") else file, "line": line or None})
            result[(path, addr)] = frames
    return result


def load_ips(path: str) -> tuple[dict, dict]:
    with open(path, "rb") as fh:
        text = fh.read().decode("utf-8", "replace")
    first, _, rest = text.partition("\n")
    try:
        header = json.loads(first)
        body = json.loads(rest) if rest.strip() else {}
    except ValueError as exc:
        raise Fail(f"{path} is not a JSON .ips report ({exc})") from exc
    return header, body


def threads_309(body: dict) -> tuple[list[dict], list[dict]]:
    images = [{"name": im.get("name") or posixpath.basename(im.get("path", "") or "") or "???",
               "uuid": (im.get("uuid") or "").replace("-", "").upper(), "base": im.get("base", 0)}
              for im in body.get("usedImages", [])]
    threads = []
    leb = body.get("lastExceptionBacktrace")
    if leb:
        threads.append({"title": "Last Exception Backtrace", "crashed": False,
                        "frames": [(f.get("imageIndex"), f.get("imageOffset", 0), f.get("symbol"), f.get("symbolLocation"))
                                   for f in leb]})
    for i, th in enumerate(body.get("threads", [])):
        title = f"Thread {i}" + (f" name: {th['name']}" if th.get("name") else "") + \
                (f" queue: {th['queue']}" if th.get("queue") else "") + (" (crashed)" if th.get("triggered") else "")
        threads.append({"title": title, "crashed": bool(th.get("triggered")),
                        "frames": [(f.get("imageIndex"), f.get("imageOffset", 0), f.get("symbol"), f.get("symbolLocation"))
                                   for f in th.get("frames", [])]})
    return images, threads


def threads_stackshot(body: dict, proc: str | None) -> tuple[list[dict], list[dict]]:
    """Stackshot reports (e.g. bug_type 509 watchdog): images are [uuid, loadAddress, kind] without names."""
    body = body.get("stackshot", body)
    images = []
    for im in body.get("binaryImages", []):
        if isinstance(im, list):
            uuid = str(im[0]) if im else ""
            base = im[1] if len(im) > 1 and isinstance(im[1], int) else 0
            kind = im[2] if len(im) > 2 else ""
            name = {"S": "dyld_shared_cache", "U": "kernel"}.get(kind) or (uuid.split("-")[0] or "???")
        else:
            uuid, base = im.get("uuid", ""), im.get("base", 0)
            name = im.get("name") or posixpath.basename(im.get("path", "") or "") or "???"
        images.append({"name": name, "uuid": uuid.replace("-", "").upper(), "base": base, "nameless": isinstance(im, list)})
    threads = []
    for pid, p in (body.get("processByPid") or {}).items():
        pname = p.get("procname", "")
        if proc and pname != proc:
            continue
        # Lowest thread id first: that is the main thread.
        for tid, th in sorted((p.get("threadById") or {}).items(), key=lambda kv: int(kv[0]) if kv[0].isdigit() else 0):
            frames = []
            for f in th.get("userFrames", []):
                if isinstance(f, list) and len(f) >= 2:
                    frames.append((f[0], f[1], None, None))
            if not frames:
                continue
            state = ",".join(th.get("state", [])) if isinstance(th.get("state"), list) else ""
            title = f"{pname}[{pid}] thread {tid}" + (f" name: {th['name']}" if th.get("name") else "") + \
                    (f" queue: {th['dispatch_queue_label']}" if th.get("dispatch_queue_label") else "") + \
                    (f" [{state}]" if state else "")
            threads.append({"title": title, "crashed": False, "frames": frames})
    return images, threads


def cmd_symbolicate(args) -> None:
    header, body = load_ips(args.ips)
    bug = str(header.get("bug_type", body.get("bug_type", "?")))
    proc = args.proc or header.get("app_name") or header.get("name") or body.get("procName")
    if bug == "309":
        images, threads = threads_309(body)
    elif "processByPid" in body.get("stackshot", body):
        images, threads = threads_stackshot(body, proc)
    else:
        raise Fail(f"unsupported .ips bug_type {bug} (supported: 309 crash, stackshots such as 288/509)")

    metas = binary_meta(args.distro, args.binary)
    # Match report images to local binaries: UUID when both sides have one, else file name.
    img_bin: dict[int, dict] = {}
    for idx, im in enumerate(images):
        for m in metas:
            if (im["uuid"] and m["uuid"] and im["uuid"] == m["uuid"]) or (not im["uuid"] and im["name"] == m["name"]):
                img_bin[idx] = m
                if im.get("nameless"):
                    im["name"] = m["name"]
        if idx not in img_bin:
            same_name = [m for m in metas if m["name"] == im["name"]]
            if same_name:
                log(f"warning: {im['name']} UUID {im['uuid']} does not match {same_name[0]['path']} "
                    f"({same_name[0]['uuid']}); not symbolizing it (rebuild-and-crash or pass the matching binary)")
    jobs: dict[str, list[int]] = {}
    for th in threads:
        for idx, off, _sym, _loc in th["frames"]:
            if idx in img_bin:
                m = img_bin[idx]
                jobs.setdefault(m["path"], []).append(m["text"] + off)
    syms = symbolize(args.distro, jobs)

    out = [f"Process: {proc}   bug_type: {bug}   {header.get('timestamp', '')}",
           f"OS: {header.get('os_version', '')}   App: {header.get('app_version', '')} ({header.get('build_version', '')})"]
    exc = body.get("exception")
    if exc:
        out.append(f"Exception: {exc.get('type', '')} {exc.get('signal', '')} {exc.get('codes', '')} {exc.get('subtype', '')}".rstrip())
    term = body.get("termination")
    if term:
        out.append(f"Termination: {term.get('namespace', '')} code {term.get('code', '')} {term.get('indicator', '')}".rstrip())
        for d in (term.get("reasons") or []) + (term.get("details") or []):
            out.append(f"  {d}")
    for key in ("asi", "ktriageinfo"):
        if body.get(key):
            out.append(f"{key}: {json.dumps(body[key])[:1500]}")
    if bug != "309":
        if header.get("reason") or body.get("reason"):
            out.append(f"Reason: {header.get('reason') or body.get('reason')}")
    mapped = {im["name"] for i, im in enumerate(images) if i in img_bin}
    out.append(f"Symbolized images: {', '.join(sorted(mapped)) or 'none'}")
    print("\n".join(out), flush=True)

    ordered = sorted(threads, key=lambda t: not t["crashed"])
    for th in ordered:
        print(f"\n{th['title']}:", flush=True)
        for n, (idx, off, sym, loc) in enumerate(th["frames"]):
            im = images[idx] if isinstance(idx, int) and 0 <= idx < len(images) else {"name": "???", "base": 0}
            addr = (im.get("base") or 0) + off
            frames = None
            if idx in img_bin:
                m = img_bin[idx]
                frames = syms.get((m["path"], m["text"] + off))
            if frames and any(f["symbol"] for f in frames):
                for k, f in enumerate(frames):
                    where = f" ({posixpath.basename(f['file'])}:{f['line']})" if f["file"] and f["line"] else ""
                    tag = f"{n:<3}" if k == 0 else "   "
                    print(f"{tag} {im['name']:<28} 0x{addr:016x} {f['symbol'] or '???'}{where}", flush=True)
                    emit({"type": "frame", "thread": th["title"], "index": n, "inline": k, "image": im["name"],
                          "address": f"0x{addr:x}", "offset": off, "symbol": f["symbol"], "file": f["file"], "line": f["line"]})
            else:
                text = f"{sym} + {loc}" if sym else f"{im['name']} + {off}"
                print(f"{n:<3} {im['name']:<28} 0x{addr:016x} {text}", flush=True)
                emit({"type": "frame", "thread": th["title"], "index": n, "inline": 0, "image": im["name"],
                      "address": f"0x{addr:x}", "offset": off, "symbol": sym, "file": None, "line": None})


# --------------------------------------------------------------------------- main
def main() -> int:
    ap = argparse.ArgumentParser(prog="device.py", description="GodotPod jailbroken-iPhone helper")
    ap.add_argument("--udid", help="device UDID (default: first USB device)")
    ap.add_argument("--host", help="SSH host instead of usbmux (iproxy / Wi-Fi)")
    ap.add_argument("--port", type=int, default=22, help="SSH port with --host (default 22)")
    ap.add_argument("--ssh-port", type=int, help="device SSH port tunnelled over usbmux (default: try 22, then 44)")
    ap.add_argument("--user", default="root")
    sub = ap.add_subparsers(dest="cmd", required=True)
    sub.add_parser("list")
    sub.add_parser("info")
    p = sub.add_parser("install-deb"); p.add_argument("deb")
    p = sub.add_parser("install-ipa"); p.add_argument("ipa")
    p.add_argument("--method", choices=["auto", "trollstore", "jb"], default="auto",
                   help="auto: TrollStore helper when present, else copy into the jailbreak Applications dir")
    p = sub.add_parser("uninstall"); p.add_argument("bundleid")
    p = sub.add_parser("launch"); p.add_argument("bundleid")
    p = sub.add_parser("kill"); p.add_argument("proc")
    p = sub.add_parser("ps"); p.add_argument("proc")
    p = sub.add_parser("tail"); p.add_argument("path")
    p.add_argument("--lines", type=int, default=100); p.add_argument("--follow", action="store_true")
    p = sub.add_parser("crashes"); p.add_argument("proc")
    p = sub.add_parser("pull-crash"); p.add_argument("name"); p.add_argument("dest")
    p = sub.add_parser("symbolicate"); p.add_argument("ips")
    p.add_argument("--distro", required=True); p.add_argument("--binary", action="append", required=True)
    p.add_argument("--proc", help="process to show from a stackshot (default: the report's app)")
    p = sub.add_parser("exec"); p.add_argument("command", nargs=argparse.REMAINDER)
    p.add_argument("--timeout", type=float, default=600)
    args = ap.parse_args()

    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8", errors="replace", line_buffering=True)
    try:
        if args.cmd == "list":
            cmd_list(args)
        elif args.cmd == "symbolicate":
            cmd_symbolicate(args)
        else:
            dev = Device(args)
            try:
                {
                    "info": cmd_info, "install-deb": cmd_install_deb, "install-ipa": cmd_install_ipa,
                    "uninstall": cmd_uninstall, "launch": cmd_launch, "kill": cmd_kill, "ps": cmd_ps,
                    "tail": cmd_tail, "crashes": cmd_crashes, "pull-crash": cmd_pull_crash, "exec": cmd_exec,
                }[args.cmd](dev, args)
            finally:
                dev.close()
    except Fail as exc:
        emit({"type": "error", "message": str(exc)})
        print(f"error: {exc}", file=sys.stderr, flush=True)
        return 1
    except KeyboardInterrupt:
        return 130
    return 0


if __name__ == "__main__":
    sys.exit(main())
