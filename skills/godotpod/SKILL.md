---
name: godotpod
description: Build a Godot 4 game (C# or GDScript) for iOS on Windows with GodotPod — export, compile, sign and package an .ipa or jailbreak .deb, and install it on an iPhone. Use when the user asks to build/export a Godot project for iPhone/iOS, make an .ipa, or test a Godot game on their phone.
---

# GodotPod: Godot → iOS on Windows

GodotPod builds Godot 4 projects for iOS without a Mac: Godot exports the `.pck` on Windows, WSL
compiles C# with .NET NativeAOT (GDScript projects skip this), links the official Godot iOS engine
with an open-source Apple toolchain, signs with `ldid`, and packages an `.ipa` (TrollStore / sideload)
or a rootless `.deb` (jailbreak). It can then install and launch the app on the iPhone.

## Tools (MCP server `godotpod`)

| Tool | Use |
| --- | --- |
| `godotpod_status` | Setup (WSL distro, Godot editor/version, device transport) and the projects added to GodotPod. Call first. |
| `godotpod_inspect_project` | `project_path` → C#/GDScript, main scene, ETC2/ASTC, presets, `blockers`, `warnings`. |
| `godotpod_build` | `project_path` (+ optional `install`, `formats`, `profile`, `display_name`, `bundle_id`, `version`, `build_number`, `fast_rebuild`, `debug_log`, `wait_seconds`). |
| `godotpod_build_status` | `build_id` (+ `wait_seconds`, `log_lines`) until `status` is not `running`. |
| `godotpod_cancel_build` | `build_id`. |

## Workflow

1. `godotpod_status`. If the distro or Godot editor is empty, tell the user to finish **Setup** in the
   GodotPod app; agents cannot do the first-time toolchain install.
2. `godotpod_inspect_project` on the folder containing `project.godot`. Fix `blockers` first:
   - *no main scene*: set `run/main_scene="res://..."` under `[application]` in `project.godot`
     (pick the real entry scene; ask if unclear).
   - ETC2/ASTC off (warning, but iOS needs it): add
     `textures/vram_compression/import_etc2_astc=true` under `[rendering]`.
3. `godotpod_build`. Default `install` is `none` (only build). Use `install: "project"` to install the
   way the project is configured in GodotPod, or `trollstore_ipa` / `ssh_deb` explicitly. Only install
   on the phone when the user asked for it.
4. While `status` is `running`, call `godotpod_build_status` with the `build_id` (each call waits up to
   `wait_seconds`, default 50). A C# build takes several minutes the first time; GDScript ones about a
   minute (mostly the Godot export).
5. Report the artifact paths (`artifacts[].path`, Windows paths under `<project>\build\ios\godotpod`).

Settings not passed as arguments come from the project's GodotPod settings (Projects screen) or
defaults: bundle id `com.godotpod.<name>`, version `1.0.0`, Mobile renderer, Metal. A project without
a "GodotPod iOS" export preset gets one added to `export_presets.cfg` (backup kept). Builds of
projects added to GodotPod update their artifacts and auto-increment the build number like the app.

## CLI (when MCP is not available)

`GodotPod.exe` is a GUI app; pipe its output so the shell waits for it:

```powershell
& "<GodotPod.exe>" build "C:\path\to\project" --install none --json | Out-String
```

Options: `--install none|project|ssh_deb|trollstore_ipa`, `--formats ipa,deb`, `--profile jailbreak|sideload`,
`--display-name`, `--bundle-id`, `--version`, `--build`, `--fast`, `--debug-log`. Exit code 0 = built.

## Troubleshooting

- **Free Apple ID (no jailbreak)**: build with `profile: "sideload"`, then install from the GodotPod app
  (Apple ID sign-in and 2FA are interactive; agents can't do them).
- **Crash on launch**: rebuild with `debug_log: true`, install, and ask the user to open the app; the
  Godot log is `/var/mobile/Documents/<name>-godot.log` and crash reports are in GodotPod → Diagnostics.
- **"Failed to compile Metal library" in the log**: a shader the device GPU can't compile (often custom
  shaders on A11); the game keeps running but that material renders wrong.
- **`fast_rebuild`** reuses the last C# library; use it only when no C# code changed.
- **Build failures** come with a `log` tail; fix the cause in the project (missing main scene, script
  errors, unsupported NuGet packages) rather than retrying unchanged.
