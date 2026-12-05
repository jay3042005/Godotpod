<p align="center">
  <img src="public/icon.svg" width="96" alt="GodotPod icon" />
</p>

<h1 align="center">GodotPod</h1>

<p align="center">
  Build <b>Godot 4</b> games (<b>C# / .NET</b> or <b>GDScript</b>) for <b>iOS</b> on <b>Windows</b> — no Mac, no Xcode —
  and install them on a jailbroken iPhone in one click.
</p>

<p align="center">
  <img src="docs/screenshots/build.png" alt="GodotPod build screen" width="860" />
</p>

GodotPod is a desktop app (Tauri 2 + React) that drives a complete iOS build pipeline inside a
WSL2 Linux distro: Godot exports your game's `.pck` on Windows, C# code (if any) is compiled with
.NET NativeAOT for `ios-arm64`, the official Godot iOS engine library is linked with an open-source
Apple toolchain (Theos / ld64), the app is signed with `ldid` and packaged as a `.deb` or `.ipa`,
then pushed to the phone over USB.

## Features

- **Setup Doctor** — checks every piece of the toolchain (WSL distro, Theos, clang/ld64/ldid, iPhoneOS SDKs,
  .NET 9, Godot iOS templates, uv, Godot editor, Apple Mobile Device service) and fixes each one with a click.
  Can create a dedicated `GodotPod` WSL distro for you from the official Debian 12 image (`wsl --import`, no Microsoft Store).
- **Projects** — add any Godot 4 project (C# or GDScript), see what blocks an iOS build (no main scene, ETC2/ASTC import off,
  no iOS export preset) and fix it in place (backups are written first). Per-project bundle id, version,
  auto-incrementing build number, renderer, icon, install method and debug logging.
- **Build** — an 8-stage pipeline (Export PCK → Sync → C# AOT → Link → Assemble → Sign → Package → Install;
  GDScript projects skip Sync and C# AOT)
  with per-stage timing, a filterable live log, *Fast rebuild* (skip AOT when only assets changed) and
  **Build & Run**.
- **Device** — model, iOS version, jailbreak type and TrollStore detection; install / launch / kill /
  uninstall; live memory and CPU of your game.
- **Diagnostics** — tail the Godot log from the device and symbolicate crash reports (crashes and
  stackshots) against the exact binary you built, C# frames included.
- **AI agents** — one click registers a `godotpod` MCP server and skill with the coding-agent CLIs it
  finds (omp, Claude Code, OpenCode, Antigravity, Codex, Copilot, Gemini, Cursor), so an agent can
  build your project's `.ipa` / `.deb` and install it on the phone.
- SSH password stored in Windows Credential Manager, never in config files.

| Setup Doctor | Device |
| --- | --- |
| ![Setup](docs/screenshots/setup.png) | ![Device](docs/screenshots/device.png) |

## Requirements

- **Windows 11** with **WSL2** (`wsl --install` once, if you have never used WSL).
- **Godot 4.x .NET** editor for Windows (e.g. `winget install GodotEngine.GodotEngine.Mono`). It builds both
  C# and GDScript projects; the iOS export templates for the same Godot version are downloaded during setup.
- [**uv**](https://docs.astral.sh/uv/) (`winget install astral-sh.uv`) — runs the device helper.
- **Apple Devices** (Microsoft Store) or **iTunes**, which provide the Apple Mobile Device service (usbmuxd).
- An iPhone with an **A11 chip or newer** that is either
  - **jailbroken** (rootless or rootful) with OpenSSH installed — installs a `.deb`,
  - running **TrollStore** — installs an `.ipa`, or
  - **not jailbroken** — sideloads an `.ipa` signed with a free Apple ID (see below).

  Or choose *Export .ipa only* and install it however you like.
- Several GB of free disk space inside WSL for SDKs, .NET and the toolchain.

## Quick start

1. Download the installer from the [Releases](../../releases) page and run it.
2. **Setup** → pick a WSL distro (or *Create a dedicated GodotPod distro*), then **Fix all**. The first run
   downloads the toolchain, SDKs, .NET 9 and the Godot iOS templates; it takes a while.
3. Click **Detect** next to *Godot editor* so GodotPod finds your Godot .NET install.
4. **Settings** → set the iPhone's root SSH password (default `alpine`) and keep the transport on *USB*.
5. **Projects** → **Add project**, pick your project folder, apply the suggested fixes and set a bundle id.
6. Plug in the iPhone, unlock it and trust the computer. **Build** → **Build & Run**.

## How it works

```mermaid
flowchart LR
  subgraph Windows
    A[Godot .NET editor<br/>--headless --export-pack] -->|game.pck| B
    G[GodotPod app<br/>Tauri + React] -.drives.-> A
    G -.drives.-> B
    G -.drives.-> H
    H[device.py<br/>usbmuxd → SSH]
  end
  subgraph WSL2[WSL2 distro]
    B[rsync project] --> C[dotnet publish<br/>NativeAOT ios-arm64<br/>game.dylib]
    C --> D[clang + ld64<br/>libgodot.a + MoltenVK<br/>iPhoneOS SDK]
    D --> E[Assemble .app<br/>Info.plist, pck, dylib, icon]
    E --> F[ldid sign<br/>entitlements]
    F --> P[.deb / .ipa]
  end
  P --> H
  H -->|dpkg -i / trollstorehelper| I[(iPhone)]
```

- **Pipeline scripts** live in [`pipeline/`](pipeline) and are bundled with the app. They print
  human-readable log lines plus machine events (`@@{"type":"stage",...}`) that the UI turns into the stepper,
  progress bars, artifacts and device info. You can run them by hand from a WSL shell as well.
- The game launches with `--rendering-method mobile --rendering-driver metal` by default: Forward+ shaders do not
  compile on A11 GPUs, while the Mobile renderer on Metal works well.
- The app is signed with platform entitlements (no container, skip library validation, GPU user clients) so the
  uncontained app can open the GPU on a jailbroken device.
- GodotPod edits your project only when you ask it to (adding the *GodotPod iOS* export preset and enabling
  ETC2/ASTC import) and writes `export_presets.cfg.bak` / `project.godot.bak` first.

## No jailbreak? Sideload with a free Apple ID

Pick **Sideload · free Apple ID** as the install method of a project. GodotPod then builds with the
`sideload` signing profile (no jailbreak-only entitlements) and installs the `.ipa` over USB with
[plumesign](https://github.com/claration/impactor), the command-line tool of Impactor (MIT).

1. **Setup** → *Windows* → **plumesign** → **Install** downloads a pinned plumesign release into the app's data folder.
2. **Settings** → **Apple ID** → **Sign in**. Enter your Apple ID, password and the two-factor code.
   The login is handled by plumesign, which keeps the session; **GodotPod never stores your Apple ID password or tokens**.
   Using a secondary Apple ID is fine.
3. **Build & Install**. After the first install on iOS 16 or newer, turn on **Settings → Privacy & Security →
   Developer Mode** and restart the iPhone. If iOS reports an untrusted developer, trust your Apple ID under
   **Settings → General → VPN & Device Management**.

Limits of free Apple IDs (set by Apple): apps stop launching after **7 days** (build or install again to renew),
at most **3 sideloaded apps** per device, and a limited number of new app IDs per week. Without SSH, GodotPod
can install but cannot launch or kill the app, show live stats, stream logs or pull crash reports.

| ![Apple ID login](docs/screenshots/apple-id-login.png) | ![Sideload on a non-jailbroken iPhone](docs/screenshots/device-sideload.png) |
| --- | --- |

## Coding agents (MCP, skill and CLI)

**Settings → AI agents → Connect all** adds GodotPod to every agent CLI found on the PC. Each one gets:

- an MCP server entry running `GodotPod.exe mcp` (stdio), with the tools `godotpod_status`,
  `godotpod_inspect_project`, `godotpod_build`, `godotpod_build_status` and `godotpod_cancel_build`.
  A build returns within `wait_seconds` and is then polled, so long C# builds never hit a tool timeout;
- the `godotpod` skill ([skills/godotpod/SKILL.md](skills/godotpod/SKILL.md)), which tells the agent when and how to use them.

| Agent | MCP config | Skill |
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

The original config file is kept once as `<file>.godotpod-backup`. Builds use the project's settings
from the Projects screen (or defaults) and need a finished Setup; Apple ID sideload installs stay in
the app because sign-in and 2FA are interactive. The same is available from a terminal:

```powershell
GodotPod.exe agents list                 # detected agents and their connection state
GodotPod.exe agents install [omp claude] # all detected agents when no id is given
GodotPod.exe build C:\path\to\game --install none --json | Out-String
```

## Limitations

- **No App Store / TestFlight.** Jailbreak builds are fake-signed with `ldid`; sideload builds use a free
  development certificate and expire after 7 days.
- **A11 or newer, Metal only.** Older devices and the OpenGL path are not supported or tested.
- **C# via NativeAOT.** Libraries that need runtime code generation (`System.Reflection.Emit`, some serializers)
  do not work; prefer source generators. GDScript-only projects are not supported.
- **Godot versions** must match between the Windows editor and the iOS template set up in WSL.
- Windows only for now (the pipeline itself is plain bash and could run on any Linux).

## Legal

GodotPod contains no Apple software and no Godot export templates. During setup, the scripts download
the iPhoneOS SDKs, the Theos toolchain, the .NET SDK and the official Godot export templates from their
public sources onto **your** machine; you are responsible for complying with their licenses.
GodotPod is not affiliated with, endorsed by or sponsored by Apple Inc. or the Godot Engine project.
"iPhone" and "iOS" are trademarks of Apple Inc.; "Godot" is a trademark of the Godot Foundation.
Only install software on devices you own.

## Development

```bash
npm install
npm run dev          # UI in the browser with a built-in mock backend (no Tauri needed)
npm run tauri dev    # the real desktop app
npm run tauri build  # installers in src-tauri/target/release/bundle/
```

- `src/` — React UI. `src/lib/pipeline.ts` builds every command and parses `@@` events;
  `src/lib/mock.ts` replays realistic pipeline output when the UI runs outside Tauri.
- `src-tauri/` — Rust backend: process runner with live streaming and tree-kill, config, Credential Manager
  secrets, Godot project inspection and preset edits.
- `pipeline/` — bash scripts for WSL and the Python device helper.

## Contributing

Issues and pull requests are welcome. Please:

- Keep pipeline scripts idempotent and keep emitting the `@@` events the UI relies on.
- Never commit Apple SDKs, Godot templates, signing material or personal paths.
- Run `npm run build` and `cargo check` (in `src-tauri/`) before opening a PR, and describe how you tested on a device.

## License

[MIT](LICENSE) © 2026 GodotPod contributors
