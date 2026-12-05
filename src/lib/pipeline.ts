// Typed layer over the GodotPod pipeline: `@@{json}` event parsing, task streaming and
// builders for every command the UI runs (WSL scripts, device.py, Godot headless export).
import { invoke, listen } from "./bridge";
import type { AppConfig, Transport } from "./types";

export type CheckId =
  | "base_tools"
  | "theos"
  | "toolchain"
  | "sdk_headers"
  | "sdk_link"
  | "dotnet"
  | "wrappers"
  | "godot_templates";

export type StageStatus = "start" | "done" | "skip" | "fail";

export interface CheckEvent { type: "check"; id: CheckId; ok: boolean; detail: string; fix: string | null }
export interface StageEvent { type: "stage"; id: string; status: StageStatus; detail?: string }
export interface ProgressEvent { type: "progress"; id: string; pct: number }
export interface ArtifactEvent { type: "artifact"; kind: "deb" | "ipa"; path: string; size?: number; profile?: "jailbreak" | "sideload" }
export interface BinaryEvent { type: "binary"; path: string }
export interface DeviceEvent {
  type: "device";
  udid: string | null;
  connection: string;
  deviceId?: number;
  productId?: number;
  host?: string;
  port?: number;
}
export interface InfoEvent {
  type: "info";
  model: string | null;
  ios: string | null;
  build: string | null;
  jailbreak: "rootless" | "rootful" | "none";
  trollstore: boolean;
  trollstoreHelper: string | null;
  dpkg: boolean;
}
export interface ProcEvent { type: "proc"; pid: number | null; running: boolean; rssKb: number | null; cpu: number | null }
export interface CrashEvent { type: "crash"; name: string; time: string | null; size: number | null; bugType?: string | null }
export interface FrameEvent { type: "frame"; index?: number; image?: string; address?: string; symbol?: string; file?: string; line?: number }
export interface ErrorEvent { type: "error"; message: string; needsRoot?: boolean }

export type PipelineEvent =
  | CheckEvent
  | StageEvent
  | ProgressEvent
  | ArtifactEvent
  | BinaryEvent
  | DeviceEvent
  | InfoEvent
  | ProcEvent
  | CrashEvent
  | FrameEvent
  | ErrorEvent
  | DeviceActionEvent;

/** device.py confirmations: install/uninstall/launch results, pulled files, `exec` exit codes. */
export interface DeviceActionEvent {
  type: "installed" | "uninstalled" | "launched" | "pulled" | "exit";
  bundleId?: string;
  method?: string;
  path?: string | null;
  code?: number;
}

const KNOWN: Record<string, true> = {
  check: true, stage: true, progress: true, artifact: true, binary: true, device: true,
  info: true, proc: true, crash: true, frame: true, error: true,
  installed: true, uninstalled: true, launched: true, pulled: true, exit: true,
};

/** Parse a `@@{...}` machine line; returns null for plain log lines or unknown event types. */
export function parseEvent(line: string): PipelineEvent | null {
  const at = line.indexOf("@@{");
  if (at < 0 || line.slice(0, at).trim() !== "") return null;
  try {
    const v = JSON.parse(line.slice(at + 2));
    return v && typeof v === "object" && KNOWN[v.type] ? (v as PipelineEvent) : null;
  } catch {
    return null;
  }
}

export interface TaskLine {
  stream: "stdout" | "stderr";
  line: string;
  partial?: boolean;
  event: PipelineEvent | null;
  ts: number;
}

export interface TaskSpec {
  program: string;
  args: string[];
  cwd?: string;
  env?: Record<string, string>;
  stdin?: boolean;
}

export interface TaskHandle {
  id: string;
  /** Resolves with the exit code (null when killed), or -1 when the process failed to start. */
  done: Promise<number | null>;
  /** Resolves true once the process is running (stdin writable), false if it failed to start. */
  started: Promise<boolean>;
  cancel(): Promise<void>;
}

interface Route {
  onLine: (l: TaskLine) => void;
  onExit: (code: number | null) => void;
}

const routes = new Map<string, Route>();
let wired: Promise<void> | null = null;

function wire(): Promise<void> {
  return (wired ??= Promise.all([
    listen<{ id: string; stream: "stdout" | "stderr"; line: string; partial?: boolean }>("task-line", (p) => {
      routes.get(p.id)?.onLine({ stream: p.stream, line: p.line, partial: p.partial, event: parseEvent(p.line), ts: Date.now() });
    }),
    listen<{ id: string; code: number | null }>("task-exit", (p) => {
      const r = routes.get(p.id);
      routes.delete(p.id);
      r?.onExit(p.code);
    }),
  ]).then(() => undefined));
}

let seq = 0;

export function startTask(spec: TaskSpec, onLine: (l: TaskLine) => void, prefix = "task"): TaskHandle {
  const id = `${prefix}-${Date.now().toString(36)}-${++seq}`;
  const { promise: done, resolve } = Promise.withResolvers<number | null>();
  const { promise: started, resolve: setStarted } = Promise.withResolvers<boolean>();
  wire().then(() => {
    routes.set(id, { onLine, onExit: resolve });
    invoke<number>("run_task", {
      id,
      program: spec.program,
      args: spec.args,
      cwd: spec.cwd ?? null,
      env: spec.env ?? null,
      stdin: spec.stdin ?? false,
    })
      .then(() => setStarted(true))
      .catch((e) => {
        routes.delete(id);
        onLine({ stream: "stderr", line: String(e), event: { type: "error", message: String(e) }, ts: Date.now() });
        setStarted(false);
        resolve(-1);
      });
  });
  return {
    id,
    done,
    started,
    cancel: async () => {
      await invoke("cancel_task", { id });
    },
  };
}

export async function writeTaskStdin(id: string, data: string): Promise<void> {
  await invoke("write_task_stdin", { id, data });
}

export const PLUMESIGN_VERSION = "2.7.3";
export const PLUMESIGN_URL = "https://github.com/claration/impactor/releases/download/v2.7.3/plumesign-windows-x86_64.exe";
/** GodotPod downloads its own pinned plumesign into `<app data>\tools`. */
export function plumesignPath(dataDir: string): string {
  return joinWin(dataDir, "tools", "plumesign.exe");
}

export function plumesignTask(path: string, args: string[], stdin = false): TaskSpec {
  return { program: path, args, stdin };
}

export interface AppleAccount {
  name: string;
  email: string;
  selected: boolean;
}

/** Parse `plumesign account list` log lines (` [First] email (selected)`). */
export function parseAccounts(lines: string[]): AppleAccount[] {
  return lines.flatMap((l) => {
    const m = l.match(/\s\[([^\]]*)\]\s+(\S+@\S+)(\s+\(selected\))?\s*$/);
    return m ? [{ name: m[1], email: m[2], selected: !!m[3] }] : [];
  });
}

/** A tool printed a question and is idle: worth offering an inline stdin prompt. */
export function looksLikePrompt(line: string): boolean {
  return /[:?]\s*$/.test(line.trim()) && !line.includes("@@{");
}

/** UDID for USB-only tools: the configured one, else the first USB device device.py lists. */
export async function resolveUdid(ctx: Ctx): Promise<string | null> {
  if (ctx.cfg.transport.mode === "usb" && ctx.cfg.transport.udid) return ctx.cfg.transport.udid;
  const usb: Ctx = { ...ctx, cfg: { ...ctx.cfg, transport: { ...ctx.cfg.transport, mode: "usb", udid: "" } } };
  const r = await runCollect(deviceTask(usb, ["list"]));
  return r.events.find((e): e is DeviceEvent => e.type === "device" && !!e.udid)?.udid ?? null;
}

export function sideloadTask(exe: string, ipa: string, udid: string): TaskSpec {
  return plumesignTask(exe, ["sign", "-p", ipa, "--apple-id", "--register-and-install", "--udid", udid], true);
}

/** Run a task to completion, collecting lines and events. */
export async function runCollect(spec: TaskSpec, onLine?: (l: TaskLine) => void) {
  const lines: TaskLine[] = [];
  const code = await startTask(spec, (l) => {
    lines.push(l);
    onLine?.(l);
  }).done;
  const events = lines.flatMap((l) => (l.event ? [l.event] : []));
  const error = events.find((e): e is ErrorEvent => e.type === "error")?.message;
  return { code, lines, events, error };
}

// ---------- paths ----------

/** `C:\a\b` -> `/mnt/c/a/b`; `\\wsl.localhost\distro\home\x` -> `/home/x`. */
export function toWsl(win: string): string {
  const unc = win.match(/^\\\\(?:wsl\$|wsl\.localhost)\\[^\\]+(\\.*)?$/i);
  if (unc) return (unc[1] ?? "/").replace(/\\/g, "/");
  const drive = win.match(/^([A-Za-z]):[\\/]?(.*)$/);
  if (drive) return `/mnt/${drive[1].toLowerCase()}/${drive[2].replace(/\\/g, "/")}`.replace(/\/+$/, "") || "/";
  return win.replace(/\\/g, "/");
}

/** `/mnt/c/a/b` -> `C:\a\b`; other Linux paths map to the distro's UNC share. */
export function fromWsl(p: string, distro: string): string {
  const m = p.match(/^\/mnt\/([a-z])(\/.*)?$/i);
  if (m) return `${m[1].toUpperCase()}:${(m[2] ?? "\\").replace(/\//g, "\\")}`;
  return `\\\\wsl.localhost\\${distro}${p.replace(/\//g, "\\")}`;
}

export function joinWin(...parts: string[]): string {
  return parts
    .filter(Boolean)
    .map((p, i) => (i === 0 ? p.replace(/[\\/]+$/, "") : p.replace(/^[\\/]+|[\\/]+$/g, "")))
    .join("\\");
}

export function baseName(p: string): string {
  return p.split(/[\\/]/).filter(Boolean).pop() ?? p;
}

export function dirName(p: string): string {
  const i = Math.max(p.lastIndexOf("\\"), p.lastIndexOf("/"));
  return i > 0 ? p.slice(0, i) : p;
}

// ---------- command builders ----------

export interface Ctx {
  cfg: AppConfig;
  resDir: string;
  sshPassword: string;
}

export function wslList(): TaskSpec {
  return { program: "wsl.exe", args: ["-l", "-q"] };
}

export function wslScript(ctx: Ctx, script: string, args: string[], opts: { root?: boolean } = {}): TaskSpec {
  const user = opts.root ? ["-u", "root"] : [];
  return {
    program: "wsl.exe",
    args: ["-d", ctx.cfg.distro, ...user, "-e", "bash", `${toWsl(ctx.resDir)}/${script}`, ...args],
  };
}

export function doctorTask(ctx: Ctx): TaskSpec {
  return wslScript(ctx, "doctor.sh", ["--godot-version", ctx.cfg.godotVersion]);
}

export function setupTask(ctx: Ctx, step: string): TaskSpec {
  const args = ["--step", step, "--godot-version", ctx.cfg.godotVersion];
  if (ctx.cfg.templatesTpz) args.push("--templates-tpz", toWsl(ctx.cfg.templatesTpz));
  // apt needs root; every other step must run as the normal distro user (it installs into $HOME).
  return wslScript(ctx, "setup-wsl.sh", args, { root: step === "base_tools" });
}

export function transportArgs(t: Transport): string[] {
  if (t.mode === "tcp") return ["--host", t.host, "--port", String(t.port)];
  return t.udid ? ["--udid", t.udid] : [];
}

export function deviceTask(ctx: Ctx, args: string[]): TaskSpec {
  return {
    program: "uv",
    args: ["run", "--no-project", "--with", "paramiko", joinWin(ctx.resDir, "device.py"), ...transportArgs(ctx.cfg.transport), ...args],
    cwd: ctx.resDir,
    env: { GODOTPOD_SSH_PASSWORD: ctx.sshPassword || "alpine" },
  };
}

export const EXPORT_PRESET = "GodotPod iOS";

export function godotExportTask(ctx: Ctx, projectPath: string, pckPath: string): TaskSpec {
  return {
    program: ctx.cfg.godotPath,
    args: ["--headless", "--path", projectPath, "--export-pack", EXPORT_PRESET, pckPath],
    cwd: projectPath,
  };
}

export interface BuildArgs {
  projectPath: string;
  pckPath: string;
  outDir: string;
  name: string;
  displayName: string;
  bundleId: string;
  version: string;
  build: number;
  formats: string[];
  icon?: string;
  renderMethod: string;
  renderDriver: string;
  skipAot: boolean;
  debugLog: boolean;
  inPlace: boolean;
  profile: "jailbreak" | "sideload";
}

export function buildTask(ctx: Ctx, b: BuildArgs): TaskSpec {
  const args = [
    "--project", toWsl(b.projectPath),
    "--pck", toWsl(b.pckPath),
    "--out", toWsl(b.outDir),
    "--name", b.name,
    "--display-name", b.displayName,
    "--bundle-id", b.bundleId,
    "--version", b.version,
    "--build", String(b.build),
    "--godot-version", ctx.cfg.godotVersion,
    "--formats", b.formats.join(","),
    "--profile", b.profile,
    "--render-method", b.renderMethod,
    "--render-driver", b.renderDriver,
  ];
  if (b.icon) args.push("--icon", toWsl(b.icon));
  if (b.skipAot) args.push("--skip-aot");
  if (b.debugLog) args.push("--debug-log");
  if (b.inPlace) args.push("--in-place");
  return wslScript(ctx, "build-ios.sh", args);
}

export const BUILD_STAGES = [
  { id: "export", label: "Export PCK", hint: "Godot headless on Windows" },
  { id: "sync", label: "Sync", hint: "rsync project into WSL" },
  { id: "aot", label: "C# AOT", hint: "NativeAOT ios-arm64" },
  { id: "link", label: "Link", hint: "Theos ld64 + libgodot" },
  { id: "assemble", label: "Assemble", hint: ".app bundle" },
  { id: "sign", label: "Sign", hint: "ldid + entitlements" },
  { id: "package", label: "Package", hint: ".deb / .ipa" },
  { id: "install", label: "Install", hint: "push to device" },
] as const;

export type BuildStageId = (typeof BUILD_STAGES)[number]["id"];

export const CHECKS: { id: CheckId; label: string; hint: string }[] = [
  { id: "base_tools", label: "Base tools", hint: "rsync, unzip, zip, curl, git, dpkg-deb" },
  { id: "theos", label: "Theos", hint: "~/theos build system" },
  { id: "toolchain", label: "iOS toolchain", hint: "clang, ld64, ldid, llvm-symbolizer" },
  { id: "sdk_headers", label: "SDK headers", hint: "iPhoneOS 16.5 (compile)" },
  { id: "sdk_link", label: "SDK link", hint: "iPhoneOS 26.5 (link)" },
  { id: "dotnet", label: ".NET SDK", hint: ".NET 9 with ILCompiler" },
  { id: "wrappers", label: "Wrappers", hint: "ios-clang + fakexcode" },
  { id: "godot_templates", label: "Godot iOS template", hint: "libgodot.a for your Godot version" },
];

const MODELS: Record<string, string> = {
  "iPhone8,1": "iPhone 6s", "iPhone8,2": "iPhone 6s Plus", "iPhone8,4": "iPhone SE",
  "iPhone9,1": "iPhone 7", "iPhone9,3": "iPhone 7", "iPhone9,2": "iPhone 7 Plus", "iPhone9,4": "iPhone 7 Plus",
  "iPhone10,1": "iPhone 8", "iPhone10,4": "iPhone 8", "iPhone10,2": "iPhone 8 Plus", "iPhone10,5": "iPhone 8 Plus",
  "iPhone10,3": "iPhone X", "iPhone10,6": "iPhone X",
  "iPhone11,2": "iPhone XS", "iPhone11,4": "iPhone XS Max", "iPhone11,6": "iPhone XS Max", "iPhone11,8": "iPhone XR",
  "iPhone12,1": "iPhone 11", "iPhone12,3": "iPhone 11 Pro", "iPhone12,5": "iPhone 11 Pro Max", "iPhone12,8": "iPhone SE (2nd gen)",
  "iPhone13,1": "iPhone 12 mini", "iPhone13,2": "iPhone 12", "iPhone13,3": "iPhone 12 Pro", "iPhone13,4": "iPhone 12 Pro Max",
  "iPhone14,4": "iPhone 13 mini", "iPhone14,5": "iPhone 13", "iPhone14,2": "iPhone 13 Pro", "iPhone14,3": "iPhone 13 Pro Max",
  "iPhone14,6": "iPhone SE (3rd gen)", "iPhone14,7": "iPhone 14", "iPhone14,8": "iPhone 14 Plus",
  "iPhone15,2": "iPhone 14 Pro", "iPhone15,3": "iPhone 14 Pro Max", "iPhone15,4": "iPhone 15", "iPhone15,5": "iPhone 15 Plus",
  "iPhone16,1": "iPhone 15 Pro", "iPhone16,2": "iPhone 15 Pro Max",
  "iPhone17,1": "iPhone 16 Pro", "iPhone17,2": "iPhone 16 Pro Max", "iPhone17,3": "iPhone 16", "iPhone17,4": "iPhone 16 Plus", "iPhone17,5": "iPhone 16e",
};

/** Marketing name for a hardware identifier (`iPhone10,6` -> `iPhone X`). */
export function modelName(machine: string | null | undefined): string {
  if (!machine) return "iPhone";
  return MODELS[machine] ?? machine;
}
