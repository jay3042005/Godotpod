<p align="center">
  <img src="public/icon.svg" width="96" height="96" alt="GodotPod logo" />
</p>

<h1 align="center">GodotPod</h1>

<p align="center">
  <strong>Build Godot 4 games (C# / .NET or GDScript) for iOS on Windows — no Mac, no Xcode — and deploy straight to your iPhone.</strong>
</p>

<p align="center">
  <img src="https://img.shields.io/badge/Godot-4.x%20C%23%20%26%20GDScript-5da0ff?style=flat-square&logo=godotengine&logoColor=white" alt="Godot 4" />
  <img src="https://img.shields.io/badge/Platform-Windows%2011%20%2B%20WSL2-1c212e?style=flat-square" alt="Windows 11 + WSL2" />
  <img src="https://img.shields.io/badge/Target-iOS%20arm64%20(Metal)-1c212e?style=flat-square&logo=apple&logoColor=white" alt="iOS arm64" />
  <img src="https://img.shields.io/badge/Agents-MCP%20%2B%20CLI-36d399?style=flat-square" alt="MCP + CLI" />
  <img src="https://img.shields.io/badge/License-MIT-767e8e?style=flat-square" alt="MIT License" />
</p>

<p align="center">
  <img src="docs/screenshots/build.png" alt="GodotPod build pipeline screen" width="900" />
</p>

GodotPod is a desktop app (Tauri 2 + React) and CLI/MCP build tool that drives a complete iOS build pipeline inside WSL2: Godot exports your game's `.pck` on Windows, C# code (if present) compiles with .NET NativeAOT for `ios-arm64`, the official Godot iOS engine library links with an open-source Apple toolchain (Theos / `ld64`), the app is signed with `ldid` and packaged as a `.deb` or `.ipa`, and then deployed to your iPhone over USB.

---

## Features

- **Setup Doctor** — verifies every component (WSL2 distro, Theos, `clang`/`ld64`/`ldid`, iPhoneOS SDKs, .NET 9, Godot iOS export templates, `uv`, Godot editor, Apple Mobile Device service, and `plumesign`) and fixes missing pieces in one click. Can create a dedicated `GodotPod` WSL distro from the official Debian 12 image (`wsl --import`, no Microsoft Store).
- **Projects** — add any Godot 4 project (**C#** or **GDScript**), surface iOS build blockers (missing main scene, ETC2/ASTC texture import off, missing iOS export preset), and fix them safely in place with `.bak` backups. Configure bundle ID, version, auto-incrementing build number, renderer, PNG/SVG app icon, install method, and debug logging per project.
- **8-Stage Build Pipeline** — `Export PCK → Sync → C# AOT → Link → Assemble → Sign → Package → Install` (GDScript projects automatically skip Sync and C# AOT) with per-stage timing, live searchable logs, **Fast rebuild** (reuse previous NativeAOT dylib for asset-only edits), and one-click **Build & Run**. The optional Godot editor add-on adds **iPhone** and **Push** buttons to the editor toolbar plus a build log/device-status panel; **Push** replaces only the `.pck` for scene, GDScript, and asset changes (C# changes require Build & Run).
- **Device & Live Telemetry** — detects iPhone model, iOS version, jailbreak layout (rootless/rootful), and TrollStore over USB (`usbmuxd`, no `iproxy`) or SSH; install, launch, kill, uninstall, and watch live memory and CPU sparklines.
- **Diagnostics** — stream live Godot logs from the device and pull + symbolicate `.ips` crash reports and stackshots against your exact unstripped binary and C# NativeAOT dylib.
- **Coding Agents (MCP, Skill & CLI)** — one click registers the `godotpod` MCP server and skill with coding-agent CLIs found on your PC (`omp`, Claude Code, OpenCode, Antigravity, Codex, Copilot, Gemini, Cursor) so agents can inspect projects, build `.ipa`/`.deb` packages, and deploy builds.
- **Credential Safety** — SSH passwords live in Windows Credential Manager (never in config files), and Apple ID sideload sessions are owned exclusively by `plumesign`.

| Setup Doctor | Projects |
| :---: | :---: |
| ![Setup Doctor](docs/screenshots/setup.png) | ![Projects](docs/screenshots/projects.png) |
| **Device & Live Stats** | **Diagnostics & Symbolication** |
| ![Device](docs/screenshots/device.png) | ![Diagnostics](docs/screenshots/diagnostics.png) |

---

## Requirements

- **Windows 11** with **WSL2** (`wsl --install` once if you have never used WSL).
- **Godot 4.x .NET** editor for Windows (e.g. `winget install GodotEngine.GodotEngine.Mono`). Builds both C# and GDScript projects; matching iOS export templates are installed during Setup.
- [**uv**](https://docs.astral.sh/uv/) (`winget install astral-sh.uv`) — runs the Python USB/SSH device helper.
- **Apple Devices** (Microsoft Store) or **iTunes** — provides the Apple Mobile Device service (`usbmuxd`).
- An iPhone with an **A11 chip or newer** that is either:
  - **jailbroken** (rootless or rootful) with OpenSSH installed — installs a `.deb`,
  - running **TrollStore** — installs an `.ipa`, or
  - **not jailbroken** — sideloads an `.ipa` signed with a free Apple ID (see below).

  Or choose **Export .ipa only** to build packages without connecting a device.
- Several GB of free disk space inside WSL for SDKs, .NET, and the iOS toolchain.

---

## Quick Start

1. Download the Windows installer from [Releases](../../releases) and run it.
2. **Setup** → pick a WSL distro (or click **Create a dedicated GodotPod distro**), then click **Fix all**. The first run downloads the toolchain, iPhoneOS SDKs, .NET 9, and Godot iOS export templates.
3. Click **Detect** next to **Godot editor** to link your Godot .NET installation.
4. **Settings** → set your iPhone's root SSH password (default `alpine`, jailbroken devices) or sign in with an Apple ID for free sideloading.
5. **Projects** → **Add project**, pick the folder containing `project.godot`, apply any suggested fixes, and set a bundle ID.
6. Plug in your iPhone, unlock it, and tap **Trust**. Go to **Build** → **Build & Run**.
7. **Projects** → **Godot editor plugin** → reopen the project in Godot. The GodotPod toolbar adds **iPhone** (full build, install and launch) and **Push** (quick `.pck` update and relaunch). Push works after the app has been installed once; it does not include C# code changes. Set the project's install method to SSH `.deb` or TrollStore `.ipa` for **iPhone**.

---

## How It Works

```mermaid
flowchart LR
  subgraph Windows
    A[Godot 4 Editor<br/>--headless --export-pack] -->|game.pck| B
    G[GodotPod App<br/>Tauri 2 + React] -.drives.-> A
    G -.drives.-> B
    G -.drives.-> H
    H[device.py / plumesign<br/>usbmuxd → SSH or Sideload]
  end
  subgraph WSL2[WSL2 Distro]
    B[rsync project] --> C[dotnet publish<br/>NativeAOT ios-arm64<br/>game.dylib]
    C --> D[clang + ld64<br/>libgodot.a + MoltenVK<br/>iPhoneOS SDK]
    D --> E[Assemble .app<br/>Info.plist, pck, dylib, icon]
    E --> F[ldid sign<br/>entitlements]
    F --> P[.deb / .ipa]
  end
  P --> H
  H -->|dpkg -i / trollstorehelper / plumesign| I[(iPhone)]
```

- **Pipeline scripts** live in [`pipeline/`](pipeline) and are bundled with the app. They emit human-readable logs alongside machine events (`@@{"type":"stage",...}`) that drive the stepper, progress bars, artifacts, and device status. Every script can also be run directly from WSL.
- Games launch with `--rendering-method mobile --rendering-driver metal` by default: Forward+ shaders fail on A11 GPUs, whereas Mobile on Metal runs reliably.
- Jailbreak builds are signed with platform entitlements (no container, skip library validation, GPU user clients) so uncontained apps can access Metal on jailbroken devices.
- GodotPod only edits your project when asked (adding the *GodotPod iOS* preset or enabling ETC2/ASTC) and writes `export_presets.cfg.bak` / `project.godot.bak` first.

---

## No Jailbreak? Sideload with a Free Apple ID

Choose **Sideload · free Apple ID** as the project's install method. GodotPod switches to the `sideload` signing profile (public entitlements only) and installs the `.ipa` over USB using [plumesign](https://github.com/claration/impactor) (Impactor's MIT CLI).

1. **Setup** → *Windows* → **plumesign** → **Install** downloads a pinned `plumesign` binary into GodotPod's app data folder.
2. **Settings** → **Apple ID** → **Sign in** with your Apple ID, password, and 2FA code. `plumesign` owns the session directly — **GodotPod never stores your Apple ID password or tokens**. A secondary Apple ID works fine.
3. **Build & Install**. After the first install on iOS 16+, enable **Settings → Privacy & Security → Developer Mode** and reboot the iPhone. If iOS reports an untrusted developer, trust your Apple ID under **Settings → General → VPN & Device Management**.

Apple's free-tier limits apply: signatures expire after **7 days** (rebuild or reinstall to renew), max **3 sideloaded apps** per device, and a weekly cap on new App IDs. Without SSH, GodotPod can install builds but cannot launch/kill the app, poll live stats, stream logs, or pull crash reports.

| Apple ID Sign-In | Sideload on a Non-Jailbroken iPhone |
| :---: | :---: |
| ![Apple ID login](docs/screenshots/apple-id-login.png) | ![Sideload on a non-jailbroken iPhone](docs/screenshots/device-sideload.png) |

---

## Coding Agents (MCP, Skill & CLI)

**Settings → AI agents → Connect all** registers GodotPod with every supported agent CLI detected on your PC:

- an MCP stdio server (`GodotPod.exe mcp`) exposing `godotpod_status`, `godotpod_inspect_project`, `godotpod_build`, `godotpod_build_status`, and `godotpod_cancel_build` (long builds return within `wait_seconds` and poll cleanly without hitting client timeouts);
- the `godotpod` skill ([skills/godotpod/SKILL.md](skills/godotpod/SKILL.md)) guiding agents through project checks and builds.

| Agent | MCP Config | Skill Path |
| --- | --- | --- |
| omp | `~/.omp/agent/mcp.json` | `~/.omp/agent/skills/godotpod` |
| Claude Code | `~/.claude.json` | `~/.claude/skills/godotpod` |
| OpenCode | `~/.config/opencode/opencode.json` | `~/.config/opencode/skills/godotpod` |
| Antigravity CLI (`agy`) | `~/.gemini/config/mcp_config.json` | `~/.gemini/config/skills/godotpod` |
| Antigravity IDE | `~/.gemini/antigravity/mcp_config.json` | `~/.gemini/config/skills/godotpod` |
| Codex CLI | `~/.codex/config.toml` | `~/.codex/skills/godotpod` |
| GitHub Copilot CLI | `~/.copilot/mcp-config.json` | `~/.copilot/skills/godotpod` |
| Gemini CLI | `~/.gemini/settings.json` | `~/.gemini/skills/godotpod` |
| Cursor CLI | `~/.cursor/mcp.json` | `~/.cursor/skills/godotpod` |

The original config file is backed up once as `<file>.godotpod-backup`. Headless CLI usage:

```powershell
GodotPod.exe agents list                 # detected agents and connection state
GodotPod.exe agents install [omp claude] # all detected agents when omitted
GodotPod.exe build C:\path\to\game --install none --json | Out-String
```

---

## Limitations

- **No App Store / TestFlight.** Jailbreak builds are ad-hoc signed with `ldid`; free Apple ID sideloads expire after 7 days.
- **A11 or newer, Metal only.** Older chips and the OpenGL ES path are untested.
- **C# via NativeAOT.** Libraries requiring runtime code generation (`System.Reflection.Emit`, some reflection-heavy serializers) do not work on iOS — prefer source generators. GDScript-only projects skip NativeAOT and build directly.
- **Matching Godot versions.** Your Windows Godot editor version must match the iOS export template version installed in WSL.
- **Windows desktop app** (the underlying [`pipeline/`](pipeline) scripts are plain Bash and portable to Linux).

---

## Legal

GodotPod contains no Apple software and no Godot export templates. During setup, the scripts download the iPhoneOS SDKs, Theos toolchain, .NET SDK, and official Godot export templates from their public sources onto **your** machine; you are responsible for complying with their respective licenses.
GodotPod is not affiliated with, endorsed by, or sponsored by Apple Inc. or the Godot Engine project. "iPhone" and "iOS" are trademarks of Apple Inc.; "Godot" is a trademark of the Godot Foundation. Only install software on devices you own.

---

## Development

```bash
npm install
npm run dev          # UI in the browser with built-in mock backend (no Tauri needed)
npm run tauri dev    # real desktop app
npm run tauri build  # Windows NSIS/MSI installers in src-tauri/target/release/bundle/
```

- `src/` — React 19 UI. `src/lib/pipeline.ts` builds commands and parses `@@` events; `src/lib/mock.ts` replays realistic pipeline runs outside Tauri.
- `src-tauri/` — Rust backend: streaming child-process runner, config, Credential Manager secrets, Godot project inspection/edits, headless CLI builder, MCP server, and agent integrator.
- `pipeline/` — WSL Bash scripts, Obj-C++/plist templates, and `device.py` USB/SSH helper.

## Contributing

Issues and PRs are welcome! Please:

- Keep pipeline scripts idempotent and preserve the `@@` JSON event protocol.
- Never commit Apple SDKs, Godot templates, signing certificates, or personal paths.
- Run `npm run build` and `cargo check` (in `src-tauri/`) before opening a PR, and note how you tested on a device.

## License

[MIT](LICENSE) © 2026 GodotPod contributors
