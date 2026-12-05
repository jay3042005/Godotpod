import { useEffect, useState } from "react";
import { RefreshCw, Wrench, Plus, TerminalSquare, FolderSearch, Sparkles, PackageOpen, X } from "lucide-react";
import { useStore } from "../store";
import { Button, Card, Chip, Field, PageHeader, Progress, StatusIcon, type Status } from "../components/ui";
import { LogConsole } from "../components/LogConsole";
import { atom, useAtom } from "../lib/atom";
import { LogStore } from "../lib/log";
import { invoke, pickFile } from "../lib/bridge";
import { CHECKS, PLUMESIGN_URL, PLUMESIGN_VERSION, dirName, joinWin, plumesignPath, runCollect, setupTask, startTask, toWsl, wslList, type Ctx, type TaskSpec } from "../lib/pipeline";
import type { GodotCandidate, PathStat } from "../lib/types";

interface FixState {
  status: "running" | "done" | "fail" | "skip";
  pct?: number;
  detail?: string;
}

const setupLog = new LogStore();
const fixes = atom<Record<string, FixState>>({});
const busy = atom<string | null>(null);
const drawer = atom(false);
const distros = atom<{ loading: boolean; list: string[]; error?: string; loaded: boolean }>({ loading: false, list: [], loaded: false });
const plumeState = atom<{ status: Status; detail: string }>({ status: "idle", detail: "Not checked" });
const uvState = atom<{ status: Status; detail: string }>({ status: "idle", detail: "Not checked" });

async function loadDistros() {
  distros.set((d) => ({ ...d, loading: true, error: undefined }));
  const r = await runCollect(wslList());
  const list = r.lines
    .map((l) => l.line.replace(/\0/g, "").trim())
    .filter((l) => l && !/^docker-desktop/i.test(l) && !/^Windows Subsystem/i.test(l));
  distros.set({
    loading: false,
    loaded: true,
    list: r.code === 0 ? list : [],
    error: r.code === 0 ? undefined : r.lines.map((l) => l.line).join(" ").trim() || "WSL is not installed (run: wsl --install)",
  });
}

async function checkUv() {
  uvState.set({ status: "running", detail: "Checking…" });
  const r = await runCollect({ program: "uv", args: ["--version"] });
  const out = r.lines.map((l) => l.line).join(" ").trim();
  uvState.set(
    r.code === 0
      ? { status: "ok", detail: out }
      : { status: "fail", detail: "uv not found — install: winget install astral-sh.uv" },
  );
}

/** plumesign is a Windows tool (free Apple ID sideload); GodotPod keeps a pinned copy in app data. */
async function checkPlumesign() {
  plumeState.set({ status: "running", detail: "Checking…" });
  const exe = plumesignPath(await invoke<string>("data_dir"));
  const st = await invoke<PathStat>("stat_path", { path: exe }).catch(() => null);
  if (!st?.exists) return plumeState.set({ status: "warn", detail: `Not installed — only needed to sideload without a jailbreak` });
  const r = await runCollect({ program: exe, args: ["--version"] });
  const out = r.lines.map((l) => l.line).join(" ").trim();
  plumeState.set(
    r.code === 0 && out.includes(PLUMESIGN_VERSION)
      ? { status: "ok", detail: out }
      : { status: "fail", detail: `Expected plumesign ${PLUMESIGN_VERSION}, got: ${out || `exit ${r.code}`}` },
  );
}

async function installPlumesign() {
  plumeState.set({ status: "running", detail: `Downloading plumesign ${PLUMESIGN_VERSION} from GitHub (claration/impactor)…` });
  const exe = plumesignPath(await invoke<string>("data_dir"));
  await invoke("make_dir", { path: dirName(exe) });
  const q = (s: string) => `'${s.replace(/'/g, "''")}'`;
  // Download next to the target, then swap, so a broken transfer never leaves a half-written exe.
  const ps = [
    "$ErrorActionPreference='Stop'",
    "$ProgressPreference='SilentlyContinue'",
    `Invoke-WebRequest -UseBasicParsing -Uri ${q(PLUMESIGN_URL)} -OutFile ${q(`${exe}.part`)}`,
    `Move-Item -Force ${q(`${exe}.part`)} ${q(exe)}`,
  ].join("; ");
  const r = await runCollect({ program: "powershell.exe", args: ["-NoProfile", "-NonInteractive", "-Command", ps] });
  if (r.code === 0) return checkPlumesign();
  plumeState.set({ status: "fail", detail: r.lines.map((l) => l.line).join(" ").trim() || `Download failed (exit ${r.code})` });
}

/** Run one task streaming into the setup log; stage/progress events update fix rows. */
async function runLogged(label: string, spec: TaskSpec): Promise<{ code: number | null; needsRoot: boolean }> {
  let needsRoot = false;
  setupLog.push("setup", "stage", label);
  setupLog.push("setup", "event", `$ ${spec.program} ${spec.args.join(" ")}`);
  const h = startTask(spec, (l) => {
    const e = l.event;
    if (e?.type === "stage") {
      fixes.set((f) => ({
        ...f,
        [e.id]: { status: e.status === "start" ? "running" : e.status, pct: e.status === "done" ? 100 : f[e.id]?.pct, detail: e.detail },
      }));
    } else if (e?.type === "progress") {
      fixes.set((f) => ({ ...f, [e.id]: { ...(f[e.id] ?? { status: "running" }), pct: e.pct } }));
    } else if (e?.type === "error" && e.needsRoot) {
      needsRoot = true;
    }
    setupLog.pushTask("setup", l);
  }, "setup");
  const code = await h.done;
  setupLog.push("setup", code === 0 ? "ok" : "error", `${label}: ${code === 0 ? "finished" : `failed (exit ${code})`}`);
  return { code, needsRoot };
}

async function fix(ctx: Ctx, step: string, rerunDoctor: () => Promise<void>) {
  busy.set(step);
  drawer.set(true);
  if (step !== "all") fixes.set((f) => ({ ...f, [step]: { status: "running", pct: 0 } }));
  let { code, needsRoot } = await runLogged(step === "all" ? "Fix all" : `Fix ${step}`, setupTask(ctx, step));
  if (step === "all" && needsRoot) {
    // apt needs root and the user has no passwordless sudo: install base tools as root, then continue.
    setupLog.push("setup", "info", "base_tools needs root — running that step as root, then the rest as your user.");
    if ((await runLogged("Fix base_tools (root)", setupTask(ctx, "base_tools"))).code === 0) {
      code = (await runLogged("Fix all", setupTask(ctx, "all"))).code;
    }
  }
  if (code !== 0 && step !== "all") fixes.set((f) => ({ ...f, [step]: { ...f[step], status: "fail" } }));
  busy.set(null);
  await rerunDoctor();
}

/** Same recipe as a hand-made build distro: official Debian 12 rootfs + `wsl --import` (no Microsoft
 *  Store or `wsl --install`), then a user with passwordless sudo and the wsl.conf the pipeline needs. */
async function createDistro(ctx: Ctx, name: string, user: string, onDone: (name: string) => void) {
  busy.set("create");
  drawer.set(true);
  const steps: [string, TaskSpec][] = [
    [
      `Download Debian 12 and import it as "${name}"`,
      { program: "powershell.exe", args: ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", joinWin(ctx.resDir, "create-distro.ps1"), "-Name", name] },
    ],
    [`Create user ${user}`, { program: "wsl.exe", args: ["-d", name, "-u", "root", "-e", "bash", `${toWsl(ctx.resDir)}/provision-distro.sh`, user] }],
    ["Restart distro", { program: "wsl.exe", args: ["--terminate", name] }],
  ];
  for (const [label, spec] of steps) {
    if ((await runLogged(label, spec)).code !== 0) {
      busy.set(null);
      return;
    }
  }
  busy.set(null);
  await loadDistros();
  onDone(name);
}

export function SetupScreen() {
  const { cfg, setCfg, ctx, doctor, runDoctor, device, refreshDevice, toast } = useStore();
  const [fx] = useAtom(fixes);
  const [busyStep] = useAtom(busy);
  const [open, setOpen] = useAtom(drawer);
  const [ds] = useAtom(distros);
  const [uv] = useAtom(uvState);
  const [plume] = useAtom(plumeState);
  const [creating, setCreating] = useState(false);
  const [newName, setNewName] = useState("GodotPod");
  const [newUser, setNewUser] = useState("dev");
  const [detecting, setDetecting] = useState(false);

  useEffect(() => {
    if (!ds.loaded && !ds.loading) loadDistros();
    if (uv.status === "idle") checkUv();
    if (plume.status === "idle") checkPlumesign();
  }, []);

  const chooseDistro = (d: string) => {
    setCfg((c) => ({ ...c, distro: d }));
    runDoctor(d);
  };

  const detectGodot = async () => {
    setDetecting(true);
    const found = await invoke<GodotCandidate[]>("detect_godot").catch(() => []);
    setDetecting(false);
    const best = found.find((g) => g.mono) ?? found[0];
    if (!best) return toast("No Godot editor found. Install Godot .NET or pick the .exe in Settings.", "error");
    setCfg((c) => ({ ...c, godotPath: best.path, godotVersion: best.version ?? c.godotVersion }));
    toast(`Using Godot ${best.version ?? ""} ${best.mono ? ".NET" : "(not .NET!)"}`, best.mono ? "ok" : "error");
  };

  const failing = CHECKS.filter((c) => doctor.checks[c.id] && !doctor.checks[c.id]!.ok);
  const okCount = CHECKS.filter((c) => doctor.checks[c.id]?.ok).length;

  const godotStatus: Status = cfg.godotPath ? (/mono/i.test(cfg.godotPath) ? "ok" : "warn") : "fail";
  const devStatus: Status =
    device.status === "connected" ? "ok" : device.status === "none" ? "warn" : device.status === "checking" ? "running" : device.status === "error" ? "fail" : "idle";

  return (
    <div className={`page ${open ? "with-drawer" : ""}`}>
      <PageHeader
        title="Setup Doctor"
        subtitle="Everything GodotPod needs on Windows and inside WSL. Each problem has a one-click fix."
        actions={
          <>
            <Button icon={<TerminalSquare size={15} />} onClick={() => setOpen(!open)}>
              {open ? "Hide log" : "Show log"}
            </Button>
            <Button
              variant="primary"
              icon={<Sparkles size={15} />}
              disabled={!cfg.distro || !!busyStep || doctor.running}
              loading={busyStep === "all"}
              onClick={() => fix(ctx, "all", runDoctor)}
            >
              Fix all
            </Button>
          </>
        }
      />

      <div className="grid-2">
        <Card
          title="WSL distro"
          subtitle="The Linux environment that holds the iOS toolchain."
          actions={<Button size="sm" variant="ghost" icon={<RefreshCw size={13} className={ds.loading ? "spin" : ""} />} onClick={loadDistros} />}
        >
          {ds.error ? (
            <div className="callout callout-error">{ds.error}</div>
          ) : (
            <div className="distro-list">
              {ds.list.map((d) => (
                <button key={d} className={`distro ${cfg.distro === d ? "on" : ""}`} onClick={() => chooseDistro(d)}>
                  <span className="radio" />
                  <span className="mono">{d}</span>
                  {cfg.distro === d && <Chip tone="accent">active</Chip>}
                </button>
              ))}
              {ds.loaded && ds.list.length === 0 && <p className="muted small">No distros yet. Create one below.</p>}
            </div>
          )}
          {creating ? (
            <div className="create-box">
              <div className="grid-2 tight">
                <Field label="Distro name">
                  <input value={newName} onChange={(e) => setNewName(e.target.value.replace(/[^\w.-]/g, ""))} />
                </Field>
                <Field label="Linux user">
                  <input value={newUser} onChange={(e) => setNewUser(e.target.value.replace(/[^a-z0-9_-]/g, ""))} />
                </Field>
              </div>
              <p className="muted small">Downloads the official Debian 12 image (~30 MB) and imports it with wsl --import — no Microsoft Store needed. The user gets passwordless sudo. Needs a few GB of disk.</p>
              <div className="row gap-s">
                <Button
                  variant="primary"
                  size="sm"
                  loading={busyStep === "create"}
                  disabled={!newName || !newUser || !!busyStep}
                  onClick={() =>
                    createDistro(ctx, newName, newUser, (n) => {
                      setCreating(false);
                      chooseDistro(n);
                    })
                  }
                >
                  Create distro
                </Button>
                <Button size="sm" variant="ghost" onClick={() => setCreating(false)}>Cancel</Button>
              </div>
            </div>
          ) : (
            <Button size="sm" variant="ghost" icon={<Plus size={14} />} onClick={() => setCreating(true)}>
              Create a dedicated GodotPod distro
            </Button>
          )}
        </Card>

        <Card title="Windows" subtitle="Host-side tools used for export and device access.">
          <div className="check-list compact">
            <div className="check-row">
              <StatusIcon status={uv.status} />
              <div className="check-main">
                <strong>uv (Python runner)</strong>
                <span className="muted small">{uv.detail}</span>
              </div>
              <Button size="sm" variant="ghost" onClick={checkUv}>Check</Button>
            </div>
            <div className="check-row">
              <StatusIcon status={godotStatus} />
              <div className="check-main">
                <strong>Godot editor (.NET) {cfg.godotPath && <span className="muted">· {cfg.godotVersion}</span>}</strong>
                <span className="muted small ellipsis" title={cfg.godotPath}>
                  {cfg.godotPath || "Not set — needed for headless PCK export"}
                  {cfg.godotPath && godotStatus === "warn" ? " (not a .NET build?)" : ""}
                </span>
              </div>
              <Button size="sm" variant="ghost" icon={<FolderSearch size={13} />} loading={detecting} onClick={detectGodot}>
                Detect
              </Button>
            </div>
            <div className="check-row">
              <StatusIcon status={plume.status} />
              <div className="check-main">
                <strong>plumesign (free Apple ID sideload)</strong>
                <span className="muted small">{plume.detail}</span>
              </div>
              {plume.status === "ok" ? <Button size="sm" variant="ghost" onClick={checkPlumesign}>Check</Button> : <Button size="sm" variant="primary" loading={plume.status === "running"} onClick={installPlumesign}>{plume.status === "fail" ? "Reinstall" : "Install"}</Button>}
            </div>
            <div className="check-row">
              <StatusIcon status={devStatus} />
              <div className="check-main">
                <strong>Apple Mobile Device service</strong>
                <span className="muted small ellipsis" title={device.error}>
                  {device.status === "connected"
                    ? `usbmuxd reachable · ${device.devices.length} device(s)`
                    : device.status === "none"
                      ? "usbmuxd reachable · no iPhone plugged in"
                      : device.status === "error"
                        ? device.error
                        : "Install iTunes / Apple Devices from the Microsoft Store"}
                </span>
              </div>
              <Button size="sm" variant="ghost" onClick={refreshDevice}>Check</Button>
            </div>
          </div>
        </Card>
      </div>

      <Card
        title={
          <span className="row gap-s">
            iOS toolchain in WSL
            {doctor.ranAt && (
              <Chip tone={failing.length ? "warn" : "ok"}>
                {okCount}/{CHECKS.length} ready
              </Chip>
            )}
          </span>
        }
        subtitle={cfg.distro ? <>Checked inside <span className="mono">{cfg.distro}</span> for Godot {cfg.godotVersion}.</> : "Choose a distro first."}
        actions={
          <Button size="sm" icon={<RefreshCw size={13} />} loading={doctor.running} disabled={!cfg.distro || !!busyStep} onClick={() => runDoctor()}>
            Re-run doctor
          </Button>
        }
      >
        {doctor.error && <div className="callout callout-error">{doctor.error}</div>}
        <div className="check-list">
          {CHECKS.map((c) => {
            const r = doctor.checks[c.id];
            const f = fx[c.id];
            const fixing = f?.status === "running";
            const status: Status = fixing ? "running" : r ? (r.ok ? "ok" : "fail") : doctor.running ? "running" : "idle";
            return (
              <div key={c.id} className={`check-row ${r && !r.ok ? "bad" : ""}`}>
                <StatusIcon status={status} />
                <div className="check-main">
                  <strong>{c.label}</strong>
                  <span className="muted small">{c.hint}</span>
                </div>
                <div className="check-detail">
                  {fixing ? (
                    <div className="fix-progress">
                      <Progress pct={f.pct ?? 0} />
                      <span className="small muted mono">{f.pct ?? 0}%</span>
                    </div>
                  ) : (
                    <span className={`small ${r && !r.ok ? "text-error" : "muted"} mono ellipsis`} title={r?.detail}>
                      {r?.detail ?? ""}
                    </span>
                  )}
                </div>
                <div className="check-action">
                  {r && !r.ok && (
                    <Button size="sm" variant="primary" icon={<Wrench size={13} />} loading={fixing} disabled={!!busyStep && !fixing} onClick={() => fix(ctx, r.fix ?? c.id, runDoctor)}>
                      Fix
                    </Button>
                  )}
                </div>
              </div>
            );
          })}
        </div>
        <div className="tpz-row">
          <PackageOpen size={15} className="muted" />
          <span className="small muted">Godot export templates:</span>
          {cfg.templatesTpz ? (
            <>
              <span className="small mono ellipsis" title={cfg.templatesTpz}>{cfg.templatesTpz}</span>
              <button className="link small" onClick={() => setCfg((c) => ({ ...c, templatesTpz: "" }))}>use download</button>
            </>
          ) : (
            <span className="small">downloaded from godotengine.org during setup</span>
          )}
          <button
            className="link small"
            onClick={async () => {
              const f = await pickFile("Godot export templates", [{ name: "Godot templates", extensions: ["tpz"] }]);
              if (f) setCfg((c) => ({ ...c, templatesTpz: f }));
            }}
          >
            use a local .tpz…
          </button>
        </div>
      </Card>

      {open && (
        <div className="drawer">
          <div className="drawer-head">
            <strong>Setup log</strong>
            {busyStep && <Chip tone="accent" dot>running {busyStep}</Chip>}
            <span className="spacer" />
            <button className="icon-btn" onClick={() => setOpen(false)}>
              <X size={15} />
            </button>
          </div>
          <LogConsole store={setupLog} showSource={false} emptyText="Fix output appears here." onClear={() => setupLog.clear()} />
        </div>
      )}
    </div>
  );
}
