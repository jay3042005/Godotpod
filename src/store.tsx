import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { invoke } from "./lib/bridge";
import { LogStore } from "./lib/log";
import {
  BUILD_STAGES,
  CHECKS,
  buildTask,
  deviceTask,
  doctorTask,
  fromWsl,
  godotExportTask,
  joinWin,
  runCollect,
  startTask,
  type BuildStageId,
  type CheckEvent,
  type CheckId,
  type Ctx,
  type DeviceEvent,
  type InfoEvent,
  type TaskHandle,
  type TaskLine,
  looksLikePrompt,
  plumesignPath,
  resolveUdid,
  sideloadTask,
  writeTaskStdin,
} from "./lib/pipeline";
import { DEFAULT_CONFIG, type AppConfig, type Artifact, type PathStat, type ProjectInfo, type ProjectSettings } from "./lib/types";

export type Screen = "setup" | "projects" | "build" | "device" | "diagnostics" | "settings";

export type StageStatus = "idle" | "running" | "done" | "skip" | "fail";
export interface StageState {
  status: StageStatus;
  startedAt?: number;
  endedAt?: number;
  detail?: string;
  pct?: number;
}
export type BuildResult = "success" | "failed" | "cancelled";

export interface BuildState {
  running: boolean;
  run: boolean;
  stages: Record<BuildStageId, StageState>;
  startedAt?: number;
  endedAt?: number;
  result?: BuildResult;
  error?: string;
}

export interface DeviceState {
  status: "unknown" | "checking" | "connected" | "none" | "error";
  devices: DeviceEvent[];
  info?: InfoEvent;
  error?: string;
  /** Set when the device is reachable over usbmux but `info` over SSH failed (not jailbroken). */
  sshError?: string;
}

export interface DoctorState {
  running: boolean;
  checks: Partial<Record<CheckId, CheckEvent>>;
  ranAt?: number;
  error?: string;
}

export interface Toast {
  id: number;
  kind: "ok" | "error" | "info";
  text: string;
}

/** A running tool printed a question and is waiting on stdin. */
export interface StdinPrompt {
  taskId: string;
  text: string;
}

export type Inspection = { info: ProjectInfo } | { error: string };

const idleStages = (): Record<BuildStageId, StageState> =>
  Object.fromEntries(BUILD_STAGES.map((s) => [s.id, { status: "idle" }])) as Record<BuildStageId, StageState>;

interface Store {
  ready: boolean;
  cfg: AppConfig;
  setCfg: (fn: (c: AppConfig) => AppConfig) => void;
  updateProject: (path: string, patch: Partial<ProjectSettings>) => void;
  project: ProjectSettings | undefined;
  ctx: Ctx;
  sshPassword: string;
  setSshPassword: (v: string) => Promise<void>;
  screen: Screen;
  setScreen: (s: Screen) => void;
  inspections: Record<string, Inspection>;
  refreshInspect: (path: string) => Promise<ProjectInfo | null>;
  device: DeviceState;
  refreshDevice: () => Promise<void>;
  doctor: DoctorState;
  runDoctor: (distro?: string) => Promise<void>;
  build: BuildState;
  buildLog: LogStore;
  startBuild: (run: boolean) => Promise<void>;
  cancelBuild: () => Promise<void>;
  toasts: Toast[];
  toast: (text: string, kind?: Toast["kind"]) => void;
  /** Sign + install an .ipa with plumesign (free Apple ID). Resolves with an error message, or null on success. */
  sideloadInstall: (ipa: string, push: (l: TaskLine) => void, onStart?: (h: TaskHandle) => void) => Promise<string | null>;
  stdinPrompt: StdinPrompt | null;
  answerPrompt: (value: string) => Promise<void>;
  /** True after a successful sideload until dismissed: show Developer Mode / trust guidance. */
  sideloadGuide: boolean;
  setSideloadGuide: (v: boolean) => void;
}

const StoreCtx = createContext<Store | null>(null);

export function useStore(): Store {
  const s = useContext(StoreCtx);
  if (!s) throw new Error("useStore outside StoreProvider");
  return s;
}

const KILL_AFTER_SAVEPACK_MS = 3000;

export function StoreProvider({ children }: { children: ReactNode }) {
  const [ready, setReady] = useState(false);
  const [cfg, setCfgState] = useState<AppConfig>(DEFAULT_CONFIG);
  const [resDir, setResDir] = useState("");
  const [sshPassword, setSshPw] = useState("");
  const [screen, setScreen] = useState<Screen>("build");
  const [inspections, setInspections] = useState<Record<string, Inspection>>({});
  const [device, setDevice] = useState<DeviceState>({ status: "unknown", devices: [] });
  const [doctor, setDoctor] = useState<DoctorState>({ running: false, checks: {} });
  const [build, setBuild] = useState<BuildState>({ running: false, run: true, stages: idleStages() });
  const [toasts, setToasts] = useState<Toast[]>([]);
  const [stdinPrompt, setStdinPrompt] = useState<StdinPrompt | null>(null);
  const [sideloadGuide, setSideloadGuide] = useState(false);
  const stdinPromptRef = useRef(stdinPrompt);
  stdinPromptRef.current = stdinPrompt;
  const buildLog = useMemo(() => new LogStore(), []);
  const saveTimer = useRef<number>(0);
  const cfgRef = useRef(cfg);
  cfgRef.current = cfg;
  const buildHandle = useRef<TaskHandle | null>(null);
  const cancelled = useRef(false);

  const toast = useCallback((text: string, kind: Toast["kind"] = "info") => {
    const id = Date.now() + Math.random();
    setToasts((t) => [...t.slice(-3), { id, kind, text }]);
    setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), kind === "error" ? 7000 : 3500);
  }, []);

  useEffect(() => {
    (async () => {
      const [loaded, dir, pw] = await Promise.all([
        invoke<Partial<AppConfig> | null>("load_config").catch(() => null),
        invoke<string>("resource_dir").catch(() => ""),
        invoke<string | null>("get_secret", { key: "ssh_password" }).catch(() => null),
      ]);
      const merged: AppConfig = { ...DEFAULT_CONFIG, ...(loaded ?? {}) };
      merged.transport = { ...DEFAULT_CONFIG.transport, ...(loaded?.transport ?? {}) };
      if (!loaded) setScreen("setup");
      setCfgState(merged);
      setResDir(dir);
      setSshPw(pw ?? "");
      setReady(true);
    })();
  }, []);

  useEffect(() => {
    document.documentElement.style.setProperty("--accent", cfg.accent);
  }, [cfg.accent]);

  const setCfg = useCallback((fn: (c: AppConfig) => AppConfig) => {
    setCfgState((prev) => {
      const next = fn(prev);
      window.clearTimeout(saveTimer.current);
      saveTimer.current = window.setTimeout(() => {
        invoke("save_config", { cfg: next }).catch((e) => console.error("save_config", e));
      }, 300);
      return next;
    });
  }, []);

  const updateProject = useCallback(
    (path: string, patch: Partial<ProjectSettings>) =>
      setCfg((c) => ({ ...c, projects: c.projects.map((p) => (p.path === path ? { ...p, ...patch } : p)) })),
    [setCfg],
  );

  const setSshPassword = useCallback(async (v: string) => {
    await invoke("set_secret", { key: "ssh_password", val: v });
    setSshPw(v);
  }, []);

  const ctx = useMemo<Ctx>(() => ({ cfg, resDir, sshPassword }), [cfg, resDir, sshPassword]);
  const ctxRef = useRef(ctx);
  ctxRef.current = ctx;

  const project = cfg.projects.find((p) => p.path === cfg.activeProject) ?? cfg.projects[0];

  const refreshInspect = useCallback(async (path: string) => {
    try {
      const info = await invoke<ProjectInfo>("inspect_project", { path });
      setInspections((m) => ({ ...m, [path]: { info } }));
      return info;
    } catch (e) {
      setInspections((m) => ({ ...m, [path]: { error: String(e) } }));
      return null;
    }
  }, []);

  // Inspect each project once when it is added (not on every config change).
  useEffect(() => {
    if (!ready) return;
    cfg.projects.forEach((p) => {
      if (!inspections[p.path]) refreshInspect(p.path);
    });
  }, [ready, cfg.projects.length]);

  const refreshDevice = useCallback(async () => {
    setDevice((d) => ({ ...d, status: "checking", error: undefined }));
    const list = await runCollect(deviceTask(ctxRef.current, ["list"]));
    const devices = list.events.filter((e): e is DeviceEvent => e.type === "device");
    if (list.code !== 0 && devices.length === 0) {
      const last = list.lines.filter((l) => l.line.trim()).pop()?.line;
      setDevice({ status: "error", devices: [], error: list.error ?? last ?? `device.py exited with ${list.code}` });
      return;
    }
    if (devices.length === 0) {
      setDevice({ status: "none", devices: [] });
      return;
    }
    const info = await runCollect(deviceTask(ctxRef.current, ["info"]));
    const ie = info.events.find((e): e is InfoEvent => e.type === "info");
    const lastInfo = info.lines.filter((l) => !l.event && l.line.trim()).pop()?.line;
    setDevice({ status: "connected", devices, info: ie, sshError: ie ? undefined : info.error ?? lastInfo ?? `device.py info exited with ${info.code}` });
  }, []);

  const runDoctor = useCallback(async (distro?: string) => {
    const c = ctxRef.current;
    const dctx: Ctx = distro ? { ...c, cfg: { ...c.cfg, distro } } : c;
    if (!dctx.cfg.distro) {
      setDoctor({ running: false, checks: {}, error: "Choose a WSL distro first." });
      return;
    }
    setDoctor({ running: true, checks: {} });
    const r = await runCollect(doctorTask(dctx), (l) => {
      if (l.event?.type === "check") {
        const c = l.event;
        setDoctor((d) => ({ ...d, checks: { ...d.checks, [c.id]: c } }));
      }
    });
    const got = r.events.filter((e) => e.type === "check").length;
    const tail = r.lines.filter((l) => !l.event && l.line.trim()).slice(-3).map((l) => l.line).join("\n");
    setDoctor((d) => ({
      ...d,
      running: false,
      ranAt: Date.now(),
      error:
        got < CHECKS.length && r.code !== 0
          ? r.error ?? (tail || `doctor.sh exited with ${r.code}`)
          : undefined,
    }));
  }, []);

  const setStage = useCallback((id: BuildStageId, patch: Partial<StageState>) => {
    setBuild((b) => ({ ...b, stages: { ...b.stages, [id]: { ...b.stages[id], ...patch } } }));
  }, []);

  const sideloadInstall = useCallback(
    async (ipa: string, push: (l: TaskLine) => void, onStart?: (h: TaskHandle) => void): Promise<string | null> => {
      const c = ctxRef.current;
      const exe = plumesignPath(await invoke<string>("data_dir"));
      const st = await invoke<PathStat>("stat_path", { path: exe }).catch(() => null);
      if (!st?.exists) return "plumesign is not installed. Install it in Setup (Windows → plumesign).";
      const udid = await resolveUdid(c);
      if (!udid) return "No iPhone found over USB. Connect it, unlock it and tap “Trust”.";
      const strip = (s: string) => s.replace(/^\[[^\]]*\]\s*/, "").trim();
      let err = "";
      let timer = 0;
      const h = startTask(
        sideloadTask(exe, ipa, udid),
        (l) => {
          window.clearTimeout(timer);
          setStdinPrompt(null);
          push(l);
          if (/\bERROR\b|^Error:/.test(l.line)) err = strip(l.line);
          // A question followed by silence means plumesign waits on stdin.
          if (looksLikePrompt(l.line)) {
            const text = strip(l.line);
            timer = window.setTimeout(() => setStdinPrompt({ taskId: h.id, text }), l.partial ? 0 : 1200);
          }
        },
        "plumesign",
      );
      onStart?.(h);
      const rc = await h.done;
      window.clearTimeout(timer);
      setStdinPrompt(null);
      if (rc !== 0 && /no account|account login/i.test(err)) return "Sign in with your Apple ID first: Settings → Apple ID.";
      if (rc !== 0) return err || `plumesign sign exited with ${rc}.`;
      setSideloadGuide(true);
      return null;
    },
    [],
  );

  const answerPrompt = useCallback(async (value: string) => {
    const p = stdinPromptRef.current;
    if (!p) return;
    setStdinPrompt(null);
    await writeTaskStdin(p.taskId, `${value}\n`);
  }, []);

  const startBuild = useCallback(
    async (run: boolean) => {
      const c = ctxRef.current;
      const p = c.cfg.projects.find((x) => x.path === c.cfg.activeProject) ?? c.cfg.projects[0];
      const log = buildLog;
      const fail = (stage: BuildStageId | null, msg: string) => {
        if (stage) setStage(stage, { status: "fail", endedAt: Date.now(), detail: msg });
        log.push("godotpod", "error", msg);
        setBuild((b) => ({ ...b, running: false, endedAt: Date.now(), result: cancelled.current ? "cancelled" : "failed", error: msg }));
        if (!cancelled.current) toast(msg, "error");
      };
      if (!p) return toast("Add a Godot project first.", "error");
      if (!c.cfg.distro) return toast("Choose a WSL distro in Setup first.", "error");
      if (!c.cfg.godotPath) return toast("Set the Godot editor path in Settings first.", "error");

      cancelled.current = false;
      log.clear();
      setBuild({ running: true, run, stages: idleStages(), startedAt: Date.now() });

      const info = await refreshInspect(p.path);
      if (!info) return fail(null, `Cannot read ${p.path}\\project.godot`);
      if (!info.mainScene) return fail(null, "This project has no main scene (Project Settings → Application → Run → Main Scene); the game would quit on launch.");

      // 1. Export PCK on Windows with Godot headless.
      setStage("export", { status: "running", startedAt: Date.now() });
      log.push("export", "stage", "Export PCK");
      try {
        if (!info.godotpodPreset) {
          await invoke("ensure_ios_preset", {
            path: p.path,
            options: { assemblyName: info.assemblyName, bundleId: p.bundleId, version: p.version, build: p.build },
          });
          log.push("export", "info", 'Added "GodotPod iOS" preset to export_presets.cfg (backup: export_presets.cfg.bak)');
        }
      } catch (e) {
        return fail("export", `Could not add the iOS export preset: ${e}`);
      }
      const iosDir = joinWin(p.path, "build", "ios");
      const outDir = joinWin(iosDir, "godotpod");
      await invoke("make_dir", { path: outDir }).catch(() => undefined);
      const pck = joinWin(iosDir, `${info.assemblyName}.pck`);
      const t0 = Date.now();
      let savepackDone = false;
      const exp = startTask(
        godotExportTask(c, p.path, pck),
        (l) => {
          log.pushTask("export", l);
          if (!savepackDone && /savepack/i.test(l.line) && /DONE/.test(l.line)) {
            savepackDone = true;
            // Headless export may hang on editor plugins after writing the pack.
            setTimeout(() => exp.cancel(), KILL_AFTER_SAVEPACK_MS);
          }
        },
        "export",
      );
      buildHandle.current = exp;
      const expCode = await exp.done;
      if (cancelled.current) return fail("export", "Build cancelled.");
      const st = await invoke<PathStat>("stat_path", { path: pck });
      const fresh = st.exists && (st.modifiedMs ?? 0) >= t0 - 2000;
      if (!fresh || (expCode !== 0 && !savepackDone)) {
        return fail("export", `Godot did not export ${pck} (exit ${expCode}). Check the log above.`);
      }
      setStage("export", { status: "done", endedAt: Date.now(), detail: `${(st.size / 1048576).toFixed(1)} MB` });

      // 2. WSL build: sync → aot → link → assemble → sign → package.
      const formats = p.install === "ssh_deb" ? ["deb"] : ["ipa"];
      const artifacts: Artifact[] = [];
      let binary = "";
      let current: BuildStageId | null = null;
      let scriptError = "";
      const bt = startTask(
        buildTask(c, {
          projectPath: p.path,
          pckPath: pck,
          outDir,
          name: info.assemblyName,
          displayName: p.displayName,
          bundleId: p.bundleId,
          version: p.version,
          build: p.build,
          formats,
          icon: p.icon || undefined,
          renderMethod: p.renderMethod,
          renderDriver: p.renderDriver,
          skipAot: c.cfg.fastRebuild,
          debugLog: p.debugLog,
          inPlace: !!p.buildInPlace,
          profile: p.install === "sideload" ? "sideload" : "jailbreak",
        }),
        (l) => {
          const e = l.event;
          if (e?.type === "stage") {
            const id = e.id as BuildStageId;
            if (!BUILD_STAGES.some((s) => s.id === id)) return log.pushTask("build", l);
            const now = Date.now();
            if (e.status === "start") {
              current = id;
              log.push(id, "stage", BUILD_STAGES.find((s) => s.id === id)!.label);
              setStage(id, { status: "running", startedAt: now, detail: e.detail });
            } else {
              setStage(id, { status: e.status === "fail" ? "fail" : e.status, endedAt: now, detail: e.detail });
              if (e.status === "skip") log.push(id, "info", `skipped${e.detail ? `: ${e.detail}` : ""}`);
            }
            return;
          }
          if (e?.type === "progress") return setStage(e.id as BuildStageId, { pct: e.pct });
          if (e?.type === "artifact") artifacts.push({ kind: e.kind, path: fromWsl(e.path, c.cfg.distro), size: e.size, profile: e.profile, builtAt: Date.now() });
          if (e?.type === "binary") binary = e.path;
          if (e?.type === "error") scriptError = e.message;
          log.pushTask(current ?? "build", l);
        },
        "build",
      );
      buildHandle.current = bt;
      const code = await bt.done;
      if (cancelled.current) return fail(current, "Build cancelled.");
      if (code !== 0) return fail(current ?? "sync", scriptError || `build-ios.sh failed (exit ${code}).`);
      updateProject(p.path, {
        artifacts,
        binary: binary || p.binary,
        build: p.autoIncrement ? p.build + 1 : p.build,
      });

      // 3. Install + launch.
      const art = artifacts.find((a) => a.kind === (p.install === "ssh_deb" ? "deb" : "ipa"));
      if (!run || p.install === "ipa_only") {
        setStage("install", { status: "skip", detail: p.install === "ipa_only" ? "export only" : "build only" });
      } else if (!art) {
        return fail("install", "The build produced no installable artifact.");
      } else {
        setStage("install", { status: "running", startedAt: Date.now() });
        log.push("install", "stage", "Install");
        if (p.install === "sideload") {
          const err = await sideloadInstall(art.path, (l) => log.pushTask("install", l), (h) => (buildHandle.current = h));
          if (cancelled.current) return fail("install", "Build cancelled.");
          if (err) return fail("install", err);
          setStage("install", { status: "done", endedAt: Date.now(), detail: "installed — tap the icon on the iPhone" });
        } else {
          const cmd = p.install === "ssh_deb" ? "install-deb" : "install-ipa";
          for (const args of [[cmd, art.path], ["launch", p.bundleId]]) {
            let err = "";
            const h = startTask(deviceTask(c, args), (l) => {
              const e = l.event;
              if (e?.type === "progress" && e.id === "upload") setStage("install", { pct: e.pct });
              if (e?.type === "error") err = e.message;
              log.pushTask("install", l);
            }, "device");
            buildHandle.current = h;
            const rc = await h.done;
            if (cancelled.current) return fail("install", "Build cancelled.");
            if (rc !== 0) return fail("install", err || `device.py ${args[0]} failed (exit ${rc}).`);
          }
          setStage("install", { status: "done", endedAt: Date.now(), detail: "launched" });
        }
      }
      buildHandle.current = null;
      log.push("godotpod", "ok", `Build ${p.build} finished.`);
      setBuild((b) => ({ ...b, running: false, endedAt: Date.now(), result: "success" }));
      toast(`${p.displayName} ${p.version} (${p.build}) built${!run || p.install === "ipa_only" ? "" : p.install === "sideload" ? " and installed" : " and launched"}.`, "ok");
    },
    [buildLog, refreshInspect, setStage, sideloadInstall, toast, updateProject],
  );

  const cancelBuild = useCallback(async () => {
    cancelled.current = true;
    await buildHandle.current?.cancel();
  }, []);

  const value: Store = {
    ready,
    cfg,
    setCfg,
    updateProject,
    project,
    ctx,
    sshPassword,
    setSshPassword,
    screen,
    setScreen,
    inspections,
    refreshInspect,
    device,
    refreshDevice,
    doctor,
    runDoctor,
    build,
    buildLog,
    startBuild,
    cancelBuild,
    toasts,
    toast,
    sideloadInstall,
    stdinPrompt,
    answerPrompt,
    sideloadGuide,
    setSideloadGuide,
  };
  return <StoreCtx.Provider value={value}>{children}</StoreCtx.Provider>;
}
