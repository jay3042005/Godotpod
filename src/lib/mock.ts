// Browser mock of the Tauri backend: lets the whole UI run via `npm run dev` without Tauri.
// Tasks replay realistic pipeline output (including `@@` events) with small delays.
import type { AgentStatus, AppConfig, GodotCandidate, PathStat, ProjectInfo } from "./types";
import { DEFAULT_CONFIG, defaultProjectSettings } from "./types";

const mockAgents: AgentStatus[] = [
  ["omp", "omp (oh-my-pi)", ".omp\\agent\\mcp.json", ".omp\\agent\\skills"],
  ["claude", "Claude Code", ".claude.json", ".claude\\skills"],
  ["opencode", "OpenCode", ".config\\opencode\\opencode.json", ".config\\opencode\\skills"],
  ["agy", "Antigravity CLI (agy)", ".gemini\\config\\mcp_config.json", ".gemini\\config\\skills"],
  ["codex", "Codex CLI", ".codex\\config.toml", ".codex\\skills"],
].map(([id, name, mcp, skills]) => ({
  id,
  name,
  detected: true,
  foundAt: `C:\\Users\\you\\${mcp}`,
  mcpFile: `C:\\Users\\you\\${mcp}`,
  skillFile: `C:\\Users\\you\\${skills}\\godotpod\\SKILL.md`,
  mcpInstalled: false,
  skillInstalled: false,
  mcpStale: false,
  error: null,
}));

type Handler = (payload: unknown) => void;
const listeners: Record<string, Set<Handler>> = {};

function emit(event: string, payload: unknown) {
  listeners[event]?.forEach((h) => h(payload));
}

export async function mockListen(event: string, handler: Handler) {
  (listeners[event] ??= new Set()).add(handler);
  return () => listeners[event]?.delete(handler);
}

export async function mockPick(kind: "folder" | "file", ext?: string): Promise<string | null> {
  if (kind === "folder") return "C:\\Users\\you\\Games\\SkyRunner";
  if (ext === "tpz") return "C:\\Users\\you\\Downloads\\Godot_v4.7.2-stable_mono_export_templates.tpz";
  return "C:\\Users\\you\\Games\\SkyRunner\\icon-1024.png";
}

// ---------- persistent mock state ----------

const LS = window.localStorage;
const fixedChecks = new Set<string>(JSON.parse(LS.getItem("godotpod.mock.fixed") ?? "[]"));
const projectState: Record<string, { etc2: boolean; preset: boolean }> = {};

const DEMO_PROJECT = "C:\\Users\\you\\Games\\Farmday";

function demoConfig(): AppConfig {
  const p = defaultProjectSettings(DEMO_PROJECT, inspect(DEMO_PROJECT));
  p.version = "0.2.0";
  p.build = 41;
  p.bundleId = "com.farmday.willowbrook";
  p.debugLog = true;
  return {
    ...DEFAULT_CONFIG,
    distro: "GodotPod",
    godotPath:
      "C:\\Users\\you\\AppData\\Local\\Microsoft\\WinGet\\Packages\\GodotEngine.GodotEngine.Mono_8wekyb3d8bbwe\\Godot_v4.7.2-stable_mono_win64\\Godot_v4.7.2-stable_mono_win64_console.exe",
    projects: [p],
    activeProject: DEMO_PROJECT,
  };
}

function inspect(path: string): ProjectInfo {
  const isDemo = path === DEMO_PROJECT;
  const name = path.split("\\").pop() || "Game";
  const st = (projectState[path] ??= { etc2: isDemo, preset: isDemo });
  const asm = name.toLowerCase();
  const presets = [
    { index: 0, name: "Windows Desktop", platform: "Windows Desktop", exportPath: `build/${asm}.exe`, bundleId: null },
    ...(st.preset
      ? [{ index: 1, name: "GodotPod iOS", platform: "iOS", exportPath: `build/ios/${asm}.pck`, bundleId: isDemo ? "com.farmday.willowbrook" : `com.godotpod.${asm}` }]
      : []),
  ];
  return {
    path,
    name,
    assemblyName: asm,
    features: ["4.7", "C#", isDemo ? "Forward Plus" : "Mobile"],
    godotVersion: "4.7",
    renderer: isDemo ? "Forward Plus" : "Mobile",
    isCsharp: true,
    csproj: asm,
    etc2Astc: st.etc2,
    icon: `${path}\\icon.png`,
    mainScene: "res://scenes/main.tscn",
    presets,
    iosPreset: presets.find((p) => p.platform === "iOS") ?? null,
    godotpodPreset: st.preset,
  };
}

// ---------- task scenarios ----------

type Step = [delayMs: number, line: string, stream?: "stdout" | "stderr"];
const running = new Map<string, { timers: number[]; finish: (code: number | null) => void }>();

const ev = (o: object) => `@@${JSON.stringify(o)}`;

function play(id: string, steps: Step[], code: number | null = 0, hangAfter = false) {
  let t = 0;
  const timers: number[] = [];
  const finish = (c: number | null) => {
    timers.forEach(clearTimeout);
    running.delete(id);
    emit("task-exit", { id, code: c });
  };
  running.set(id, { timers, finish });
  for (const [d, line, stream] of steps) {
    t += d;
    timers.push(window.setTimeout(() => emit("task-line", { id, stream: stream ?? "stdout", line }), t));
  }
  if (!hangAfter) timers.push(window.setTimeout(() => finish(code), t + 120));
}

function stream(id: string, gen: (i: number) => string, every: number) {
  let i = 0;
  const timers: number[] = [];
  const tick = () => {
    emit("task-line", { id, stream: "stdout", line: gen(i++) });
    timers.push(window.setTimeout(tick, every * (0.5 + Math.random())));
  };
  running.set(id, {
    timers,
    finish: (c) => {
      timers.forEach(clearTimeout);
      running.delete(id);
      emit("task-exit", { id, code: c });
    },
  });
  timers.push(window.setTimeout(tick, 200));
}

const CHECK_DETAIL: Record<string, [string, string]> = {
  base_tools: ["rsync 3.2.7, unzip 6.0, zip 3.0, curl 8.5, git 2.43, dpkg-deb 1.22", "missing: rsync zip"],
  theos: ["~/theos @ 2026-11-02", "~/theos not found"],
  toolchain: ["clang 11.1.0 (L1ghtmann), ld64 711, ldid 2.1.5", "toolchain not installed"],
  sdk_headers: ["iPhoneOS16.5.sdk", "iPhoneOS16.5.sdk missing"],
  sdk_link: ["iPhoneOS26.5.sdk", "iPhoneOS26.5.sdk missing"],
  dotnet: [".NET SDK 9.0.308 (ILCompiler ios-arm64 cached)", "dotnet not found in ~/.dotnet"],
  wrappers: ["~/bin/ios-clang, ~/fakexcode -> iPhoneOS16.5.sdk", "~/bin/ios-clang missing"],
  godot_templates: ["4.7.2.stable.mono ios template extracted", "Godot 4.7.2 iOS template not extracted (~/.godotpod/templates/4.7.2)"],
};

function doctorSteps(): Step[] {
  const steps: Step[] = [[150, "GodotPod doctor — distro GodotPod (Ubuntu 24.04.3 LTS), user dev"]];
  for (const id of Object.keys(CHECK_DETAIL)) {
    const ok = id !== "godot_templates" || fixedChecks.has(id);
    steps.push([220, ev({ type: "check", id, ok, detail: CHECK_DETAIL[id][ok ? 0 : 1], fix: ok ? null : id })]);
  }
  return steps;
}

function setupSteps(step: string): Step[] {
  const ids = step === "all" ? Object.keys(CHECK_DETAIL) : [step];
  const out: Step[] = [];
  for (const id of ids) {
    const already = id !== "godot_templates" || fixedChecks.has(id);
    if (already && step === "all") {
      out.push([80, ev({ type: "stage", id, status: "skip", detail: "already satisfied" })]);
      continue;
    }
    out.push([120, ev({ type: "stage", id, status: "start" })]);
    out.push([200, `== ${id}: downloading Godot_v4.7.2-stable_mono_export_templates.tpz (1.2 GB)`]);
    for (let pct = 5; pct <= 100; pct += 5) {
      out.push([140, ev({ type: "progress", id, pct })]);
      if (pct % 25 === 0) out.push([0, `   ${pct}%  ${Math.round(pct * 12.1)} MB / 1210 MB`]);
    }
    out.push([200, "   extracting templates/ios.zip -> ~/.godotpod/templates/4.7.2/tpl"]);
    out.push([300, "   libgodot.ios.release.xcframework, MoltenVK.xcframework OK"]);
    out.push([120, ev({ type: "stage", id, status: "done", detail: "4.7.2.stable.mono" })]);
    fixedChecks.add(id);
  }
  LS.setItem("godotpod.mock.fixed", JSON.stringify([...fixedChecks]));
  return out;
}

const exportSteps: Step[] = [
  [200, "Godot Engine v4.7.2.stable.mono.official.4b7e1f2a1 - https://godotengine.org"],
  [150, "Initializing .NET runtime: GodotSharp 4.7.2"],
  [300, "ERROR: Failed to build project. Check MSBuild panel for details.", "stderr"],
  [40, "   at: _build_project (modules/mono/editor/build_manager.cpp:212)", "stderr"],
  [250, "[   0% ] savepack | Started Exporting PCK..."],
  [300, "[  12% ] savepack | Storing File: res://.godot/imported/farm_tiles.png-1f2c.ctex"],
  [300, "[  38% ] savepack | Storing File: res://scenes/world/willowbrook.scn"],
  [300, "[  71% ] savepack | Storing File: res://.godot/exported/133200997/export-main.scn"],
  [300, "[  94% ] savepack | Storing File: res://.godot/global_script_class_cache.cfg"],
  [200, "[ DONE ] savepack"],
  [400, "Godot is still running editor plugins (headless export does not always exit)…"],
];

function buildSteps(args: string[]): Step[] {
  const skipAot = args.includes("--skip-aot");
  const formats = (args[args.indexOf("--formats") + 1] ?? "deb").split(",");
  const name = args[args.indexOf("--name") + 1] ?? "game";
  const bid = args[args.indexOf("--bundle-id") + 1] ?? "com.example.game";
  const out = args[args.indexOf("--out") + 1] ?? "/tmp/out";
  const st = (id: string, status: string, detail?: string) => ev({ type: "stage", id, status, ...(detail ? { detail } : {}) });
  const s: Step[] = [
    [150, `GodotPod build-ios — ${name} (${bid}) Godot 4.7.2`],
    [100, `work dir ~/.godotpod/work/${bid}`],
    [100, st("sync", "start")],
    [400, `sending incremental file list (1,284 files, 214.6 MB)`],
    [300, st("sync", "done", "1284 files")],
  ];
  if (skipAot) s.push([100, st("aot", "skip", "fast rebuild: reusing previous dylib")]);
  else
    s.push(
      [100, st("aot", "start")],
      [300, "cleaning .godot/mono/temp (stale mtimes from rsync)"],
      [600, `  Determining projects to restore...`],
      [700, `  ${name} -> ~/.godotpod/work/${bid}/project/.godot/mono/temp/bin/ExportRelease/ios-arm64/${name}.dll`],
      [900, `  Generating native code (ILCompiler 9.0.11, ios-arm64)`],
      [1100, `  ${name}.dylib 38.4 MB`],
      [200, st("aot", "done", `${name}.dylib 38.4 MB`)],
    );
  s.push(
    [100, st("link", "start")],
    [400, "clang -target arm64-apple-ios15.0 -c glue.mm"],
    [900, "ld64: linking libgodot.a + MoltenVK + libgodot_camera against iPhoneOS26.5.sdk"],
    [300, "ld: warning: building for iOS, but linking in object file built for newer iOS version"],
    [200, st("link", "done", "92.1 MB unstripped")],
    [100, st("assemble", "start")],
    [400, `${name}.app: Info.plist, ${name}.pck (214 MB), ${name}.dylib, Assets`],
    [200, st("assemble", "done")],
    [100, st("sign", "start")],
    [400, args.includes("sideload") ? "ldid -S (sideload profile: App Store-compatible entitlements, re-signed by plumesign)" : "ldid -Sentitlements.plist (platform-application, no-container, iokit-user-client-class)"],
    [200, st("sign", "done")],
    [100, st("package", "start")],
  );
  if (formats.includes("deb")) s.push([500, `dpkg-deb: building package '${bid}' in '${bid}_0.2.0-41_iphoneos-arm64.deb'.`]);
  const sideload = args.includes("sideload");
  const ipaName = sideload ? `${name}_0.2.0-41-sideload.ipa` : `${name}.ipa`;
  if (formats.includes("ipa")) s.push([400, `zip: Payload/${name}.app -> ${ipaName}`]);
  s.push([150, st("package", "done")]);
  if (formats.includes("deb")) s.push([20, ev({ type: "artifact", kind: "deb", path: `${out}/${bid}_0.2.0-41_iphoneos-arm64.deb`, size: 102_981_244, profile: "jailbreak" })]);
  if (formats.includes("ipa")) s.push([20, ev({ type: "artifact", kind: "ipa", path: `${out}/${ipaName}`, size: 101_220_871, profile: sideload ? "sideload" : "jailbreak" })]);
  s.push([20, ev({ type: "binary", path: `/home/dev/.godotpod/work/${bid}/obj/${name}` })]);
  s.push([100, "build finished in 2m 41s"]);
  return s;
}

const GODOT_LOG = [
  "Godot Engine v4.7.2.stable.mono.official - https://godotengine.org",
  "Metal 3.1 - Forward Mobile - Using Device #0: Apple - Apple A11 GPU",
  "[GameState] loaded save slot 1 (day 23, spring)",
  "[Catalog] 214 items, 38 crops, 12 animals",
  "[Sfx] audio driver CoreAudio, mix rate 48000",
  "[UiJuice] reduced motion: false",
  "WARNING: Shader cache miss: res://shaders/water.gdshader (compiling)",
  "[GameState] autosave ok (14 ms)",
  "[Farm] watered 6 tiles",
];

function deviceSteps(args: string[]): Step[] | "tail" {
  const cmds = ["list", "info", "install-deb", "install-ipa", "uninstall", "launch", "kill", "ps", "tail", "crashes", "pull-crash", "symbolicate", "exec"];
  const ci = args.findIndex((a) => cmds.includes(a));
  const cmd = args[ci];
  const rest = args.slice(ci + 1);
  const pre: Step[] = [[120, "Installed 4 packages in 9ms", "stderr"]];
  switch (cmd) {
    case "list":
      return [...pre, [300, ev({ type: "device", udid: "00008010-001A2B3C4D5E602E", deviceId: 3, connection: "USB", productId: 4776, locationId: 0 })]];
    case "info":
      return [
        ...pre,
        [200, "ssh root@usbmux:22 ok"],
        [400, ev({ type: "info", model: "iPhone10,6", ios: "16.7.10", build: "20H350", jailbreak: "rootless", trollstore: true, trollstoreHelper: "/var/containers/Bundle/Application/…/TrollStore.app/trollstorehelper", dpkg: true })],
      ];
    case "install-deb":
      return [...pre, [300, `upload ${rest[0]?.split("\\").pop()} (98.2 MB) 100%`], [600, "dpkg -i: Unpacking com.farmday.willowbrook (0.2.0-41) over (0.2.0-40) ..."], [400, "Setting up com.farmday.willowbrook (0.2.0-41) ..."], [300, "uicache -p /var/jb/Applications/farmday.app"], [100, "installed"]];
    case "install-ipa":
      return [...pre, [300, "upload farmday.ipa 100%"], [800, "trollstorehelper install: success"]];
    case "launch":
      return [...pre, [300, `launched ${rest[0]} (pid 2381)`]];
    case "kill":
      return [...pre, [200, `killed ${rest[0]}`]];
    case "uninstall":
      return [...pre, [500, `removed ${rest[0]}`]];
    case "ps": {
      const running = Math.random() > 0.08;
      return [[150, ev({ type: "proc", pid: running ? 2381 : null, running, rssKb: running ? Math.round(410000 + Math.random() * 40000) : null, cpu: running ? Math.round(Math.random() * 600) / 10 + 18 : null })]];
    }
    case "crashes":
      return [
        ...pre,
        [300, ev({ type: "crash", name: "farmday-2026-12-05-101422.ips", time: "2026-12-05 10:14:22", size: 48211, bugType: "309" })],
        [20, ev({ type: "crash", name: "farmday-2026-12-04-224310.ips", time: "2026-12-04 22:43:10", size: 51877, bugType: "309" })],
        [20, ev({ type: "crash", name: "farmday.cpu_resource-2026-12-04-120015.ips", time: "2026-12-04 12:00:15", size: 9120, bugType: "202" })],
        [20, ev({ type: "crash", name: "stacks+farmday-2026-12-03-090102.ips", time: "2026-12-03 09:01:02", size: 120334, bugType: "509" })],
      ];
    case "pull-crash":
      return [...pre, [300, `pulled ${rest[0]} -> ${rest[1]}`]];
    case "symbolicate":
      return [
        ...pre,
        [300, "Incident: farmday (com.farmday.willowbrook) 0.2.0 (41) — iPhone10,6 iOS 16.7.10"],
        [20, "Exception: EXC_BAD_ACCESS (SIGSEGV) KERN_INVALID_ADDRESS at 0x0000000000000018"],
        [20, "Triggered by Thread 0 (main)"],
        [20, ""],
        [20, "Thread 0 Crashed:"],
        [60, "  0  farmday        0x0000000102a4c3f0  Node::get_child(int, bool) const  (scene/main/node.cpp:1712)"],
        [60, "  1  farmday        0x0000000102b11a28  GodotSharp interop: godot_icall_Node_get_child"],
        [60, "  2  farmday.dylib  0x0000000108f2a114  Farmday_Scripts_Ui_InventoryPanel__Refresh  (InventoryPanel.cs:88)"],
        [60, "  3  farmday.dylib  0x0000000108f29e80  Farmday_Scripts_Ui_InventoryPanel___Ready  (InventoryPanel.cs:41)"],
        [60, "  4  farmday        0x0000000102a3b2c4  Node::_propagate_ready()  (scene/main/node.cpp:268)"],
        [60, "  5  farmday        0x0000000102a3b2a0  Node::_propagate_ready()  (scene/main/node.cpp:261)"],
        [60, "  6  farmday        0x0000000102c80e18  SceneTree::process(double)  (scene/main/scene_tree.cpp:612)"],
        [60, "  7  farmday        0x00000001025e10dc  Main::iteration()  (main/main.cpp:4711)"],
        [60, "  8  farmday        0x00000001025b8f40  -[GDTView drawView]  (platform/ios/godot_view.mm:211)"],
        [20, "  9  QuartzCore     0x00000001a8c1e2b0  CA::Display::DisplayLinkItem::dispatch_ + 48"],
        [20, ""],
        [20, "9 of 10 app frames symbolized with llvm-symbolizer"],
      ];
    case "tail":
      return "tail";
    default:
      return [...pre, [200, "ok"]];
  }
}

// `?device=nojb`: the phone is visible over usbmux but SSH fails (not jailbroken).
const NOJB = new URLSearchParams(location.search).get("device") === "nojb";
const APPLE_ID_KEY = "godotpod.mock.appleid";
const stdinWaiters = new Map<string, (data: string) => void>();
const say = (id: string, line: string, stream: "stdout" | "stderr" = "stderr", partial = false) => emit("task-line", { id, stream, line, partial });
const plog = (msg: string, target = "account") => `[2026-12-04T11:02:17Z INFO  plumesign::commands::${target}] ${msg}`;

function plumesign(id: string, args: string[]) {
  if (args[0] === "--version") return play(id, [[120, "plumesign 2.7.3"]]);
  const email = LS.getItem(APPLE_ID_KEY);
  if (args[0] === "account" && args[1] === "list")
    return play(id, [[250, email ? plog(` [Jamie] ${email} (selected)`) : plog("No accounts found. Use 'plumesign account login' to add one."), "stderr"]]);
  if (args[0] === "account" && args[1] === "logout") {
    LS.removeItem(APPLE_ID_KEY);
    return play(id, [[300, plog("Successfully logged out and removed account."), "stderr"]]);
  }
  if (args[0] === "account" && args[1] === "login") {
    const user = args[args.indexOf("-u") + 1];
    const finish = (code: number | null) => {
      running.delete(id);
      stdinWaiters.delete(id);
      emit("task-exit", { id, code });
    };
    running.set(id, { timers: [], finish });
    window.setTimeout(() => say(id, "Enter password: ", "stdout", true), 120);
    stdinWaiters.set(id, (pw) => {
      if (!pw) {
        say(id, "Error: Authentication failed: empty password");
        return finish(1);
      }
      window.setTimeout(() => say(id, plog("Logging in...")), 250);
      window.setTimeout(() => {
        say(id, plog("Enter 2FA code: "));
        stdinWaiters.set(id, (code) => {
          if (!/^\d{6}$/.test(code)) {
            say(id, "Error: Authentication failed: incorrect verification code");
            return finish(1);
          }
          window.setTimeout(() => {
            LS.setItem(APPLE_ID_KEY, user);
            say(id, plog("Successfully logged in and account saved."));
            finish(0);
          }, 900);
        });
      }, 1300);
    });
    return;
  }
  if (args[0] === "sign") {
    if (!email) return play(id, [[300, "Error: No account selected. Run `plumesign account login` first.", "stderr"]], 1);
    const ipa = args[args.indexOf("-p") + 1]?.split(/[\\/]/).pop();
    const udid = args[args.indexOf("--udid") + 1];
    // `?signprompt=1`: the session expired and plumesign asks for a fresh 2FA code mid-sign.
    if (new URLSearchParams(location.search).has("signprompt")) {
      running.set(id, { timers: [], finish: (c) => (running.delete(id), stdinWaiters.delete(id), emit("task-exit", { id, code: c })) });
      window.setTimeout(() => say(id, plog(`Session for ${email} expired, re-authenticating`, "sign")), 300);
      window.setTimeout(() => say(id, plog("Enter 2FA code: ")), 900);
      stdinWaiters.set(id, (code) => {
        say(id, plog(`Verified (${code.length} digits). Installing to ${udid}... 100%`, "sign"));
        say(id, plog("Installed successfully.", "sign"));
        running.get(id)?.finish(0);
      });
      return;
    }
    return play(id, [
      [300, plog(`Using account ${email} (team 7XK2M4QH9P, free)`, "sign"), "stderr"],
      [500, plog(`Registering device ${udid}`, "sign"), "stderr"],
      [600, plog("App ID com.farmday.willowbrook.7XK2M4QH9P ready (2 of 3 app slots used this week)", "sign"), "stderr"],
      [700, plog("Provisioning profile issued, expires in 7 days", "sign"), "stderr"],
      [900, plog(`Signing ${ipa}: Payload/farmday.app, Frameworks/farmday.framework`, "sign"), "stderr"],
      [800, plog(`Installing to ${udid}... 100%`, "sign"), "stderr"],
      [300, plog("Installed successfully.", "sign"), "stderr"],
    ]);
  }
  return play(id, [[200, `plumesign ${args.join(" ")}`]]);
}

function startMockTask(id: string, program: string, args: string[]) {
  const joined = [program, ...args].join(" ");
  if (/wsl(\.exe)?$/i.test(program) && args[0] === "-l") {
    return play(id, [[200, "Ubuntu-24.04"], [10, "GodotPod"], [10, "docker-desktop"]]);
  }
  if (/wsl(\.exe)?$/i.test(program) && args[0] === "--install") {
    return play(id, [[300, "Downloading: Ubuntu 24.04 LTS"], [1200, "Installing: Ubuntu 24.04 LTS"], [900, "Distribution successfully installed. It can be launched via 'wsl.exe -d GodotPod'"]]);
  }
  if (joined.includes("doctor.sh")) return play(id, doctorSteps());
  if (joined.includes("setup-wsl.sh")) return play(id, setupSteps(args[args.indexOf("--step") + 1] ?? "all"));
  if (joined.includes("build-ios.sh")) return play(id, buildSteps(args));
  if (args.includes("--export-pack")) return play(id, exportSteps, 0, true);
  if (/plumesign(\.exe)?$/i.test(program)) return plumesign(id, args);
  if (NOJB && joined.includes("device.py") && args.includes("info"))
    return play(id, [[120, "Installed 4 packages in 9ms", "stderr"], [700, "ssh root@127.0.0.1:2222: [Errno 10061] connection refused", "stderr"], [10, ev({ type: "error", message: "SSH unavailable: connection refused (OpenSSH not installed or device not jailbroken)" })]], 1);
  if (joined.includes("device.py")) {
    const steps = deviceSteps(args);
    if (steps === "tail") return stream(id, (i) => GODOT_LOG[i % GODOT_LOG.length], 900);
    return play(id, steps);
  }
  if (program === "uv" && args[0] === "--version") return play(id, [[150, "uv 0.9.12 (5c4d1b2 2026-11-20)"]]);
  if (program.toLowerCase().includes("godot") && args.includes("--version")) return play(id, [[200, "4.7.2.stable.mono.official.4b7e1f2a1"]]);
  return play(id, [[200, `$ ${joined}`]]);
}

// ---------- invoke ----------

export async function mockInvoke<T>(cmd: string, a: Record<string, unknown>): Promise<T> {
  await new Promise((r) => setTimeout(r, 40));
  const r = ((): unknown => {
    switch (cmd) {
      case "run_task":
        startMockTask(a.id as string, a.program as string, a.args as string[]);
        return 4242;
      case "write_task_stdin": {
        const w = stdinWaiters.get(a.id as string);
        stdinWaiters.delete(a.id as string);
        w?.((a.data as string).replace(/\r?\n$/, ""));
        return null;
      }
      case "cancel_task": {
        const t = running.get(a.id as string);
        t?.finish(null);
        return !!t;
      }
      case "load_config": {
        const raw = LS.getItem("godotpod.config");
        return raw ? JSON.parse(raw) : demoConfig();
      }
      case "save_config":
        LS.setItem("godotpod.config", JSON.stringify(a.cfg));
        return null;
      case "get_secret":
        return LS.getItem(`godotpod.secret.${a.key}`);
      case "set_secret":
        if (a.val) LS.setItem(`godotpod.secret.${a.key}`, a.val as string);
        else LS.removeItem(`godotpod.secret.${a.key}`);
        return null;
      case "resource_dir":
        return "C:\\Program Files\\GodotPod\\pipeline";
      case "data_dir":
        return `C:\\Users\\you\\AppData\\Local\\dev.godotpod.app${a.sub ? `\\${a.sub}` : ""}`;
      case "read_text_file":
        return `{"bug_type":"202","os_version":"iPhone OS 16.7.10 (20H350)","name":"farmday"}
Date/Time:        2026-12-04 12:00:15 +0100
Event:            cpu usage
Action taken:     none
CPU:              90 seconds cpu time over 104 seconds (87% cpu average), exceeding limit of 80% cpu over 180 seconds
Heaviest stack for the target process:
  41  ??? (farmday + 10766364) [0x102a4c3f0]`;
      case "make_dir":
      case "open_path":
        return null;
      case "stat_path":
        return { exists: true, isDir: false, size: 98_214_512, modifiedMs: Date.now() } satisfies PathStat;
      case "detect_godot":
        return [
          { path: demoConfig().godotPath, version: "4.7.2", mono: true, source: "winget" },
          { path: "C:\\Users\\you\\AppData\\Local\\Microsoft\\WinGet\\Links\\godot.exe", version: "4.7.2", mono: true, source: "path" },
        ] satisfies GodotCandidate[];
      case "inspect_project":
        return inspect(a.path as string);
      case "ensure_ios_preset":
        (projectState[a.path as string] ??= { etc2: false, preset: false }).preset = true;
        return "GodotPod iOS";
      case "enable_etc2_astc":
        (projectState[a.path as string] ??= { etc2: false, preset: false }).etc2 = true;
        return null;
      case "agents_list":
      case "agents_install":
      case "agents_uninstall": {
        const ids = (a.ids as string[] | undefined) ?? [];
        for (const ag of mockAgents) {
          const hit = ids.length ? ids.includes(ag.id) : cmd === "agents_uninstall" || ag.detected;
          if (hit && cmd !== "agents_list") ag.mcpInstalled = ag.skillInstalled = cmd === "agents_install";
        }
        return mockAgents.map((x) => ({ ...x }));
      }
      default:
        throw new Error(`mock: unknown command ${cmd}`);
    }
  })();
  return r as T;
}
