import { useEffect, useRef, type ReactNode } from "react";
import {
  Stethoscope,
  FolderKanban,
  Hammer,
  Smartphone,
  Activity,
  Settings as SettingsIcon,
  ChevronDown,
  RefreshCw,
  CheckCircle2,
  XCircle,
  Info,
} from "lucide-react";
import { useStore, type Screen } from "./store";
import { Chip } from "./components/ui";
import { CHECKS, modelName } from "./lib/pipeline";
import { isTauri } from "./lib/bridge";
import { SetupScreen } from "./screens/Setup";
import { ProjectsScreen } from "./screens/Projects";
import { BuildScreen } from "./screens/Build";
import { DeviceScreen } from "./screens/Device";
import { DiagnosticsScreen } from "./screens/Diagnostics";
import { SettingsScreen } from "./screens/Settings";

const NAV_GROUPS: { label: string; items: { id: Screen; label: string; icon: typeof Hammer }[] }[] = [
  {
    label: "Workflow",
    items: [
      { id: "setup", label: "Setup", icon: Stethoscope },
      { id: "projects", label: "Projects", icon: FolderKanban },
      { id: "build", label: "Build", icon: Hammer },
    ],
  },
  {
    label: "Device",
    items: [
      { id: "device", label: "Device", icon: Smartphone },
      { id: "diagnostics", label: "Diagnostics", icon: Activity },
    ],
  },
  {
    label: "System",
    items: [{ id: "settings", label: "Settings", icon: SettingsIcon }],
  },
];

const cleanCapture = typeof window !== "undefined" && new URLSearchParams(window.location.search).has("clean");

function Sidebar() {
  const { screen, setScreen, build, doctor, device } = useStore();
  const failing = CHECKS.filter((c) => doctor.checks[c.id]?.ok === false).length;
  const badge: Partial<Record<Screen, ReactNode>> = {
    setup: failing > 0 ? <span className="nav-badge warn">{failing}</span> : null,
    build: build.running ? <span className="nav-pulse" /> : null,
    device: device.status === "connected" ? <span className={`nav-dot ${device.info ? "ok" : "warn"}`} title={device.info ? undefined : "No SSH: sideload only"} /> : null,
  };
  return (
    <nav className="sidebar">
      <div className="brand">
        <img src="/icon.svg" alt="" width={30} height={30} />
        <div>
          <strong>GodotPod</strong>
          <span>Godot 4 → iOS</span>
        </div>
      </div>
      <div className="nav">
        {NAV_GROUPS.map((group) => (
          <div key={group.label} className="nav-group">
            <span className="nav-group-label">{group.label}</span>
            {group.items.map(({ id, label, icon: Icon }) => (
              <button key={id} className={`nav-item ${screen === id ? "active" : ""}`} onClick={() => setScreen(id)}>
                <Icon size={16} />
                <span>{label}</span>
                {badge[id]}
              </button>
            ))}
          </div>
        ))}
      </div>
      <div className="sidebar-foot">
        {!isTauri && !cleanCapture && <Chip tone="warn">Browser preview · mock data</Chip>}
        <div className="sidebar-meta">
          <span className="mono">v0.1.0</span>
          <span>MIT</span>
        </div>
      </div>
    </nav>
  );
}

function Header() {
  const { cfg, setCfg, project, device, refreshDevice, doctor, build, setScreen } = useStore();
  const checks = Object.values(doctor.checks);
  const toolchain =
    doctor.running ? (
      <Chip tone="info" dot>Checking toolchain…</Chip>
    ) : checks.length === 0 ? (
      <Chip tone="muted" dot>Toolchain not checked</Chip>
    ) : checks.every((c) => c.ok) ? (
      <Chip tone="ok" dot>Toolchain ready</Chip>
    ) : (
      <Chip tone="warn" dot>{checks.filter((c) => !c.ok).length} setup issue(s)</Chip>
    );

  const dev =
    device.status === "checking" ? (
      <Chip tone="info" dot>Looking for device…</Chip>
    ) : device.status === "connected" && device.info ? (
      <Chip tone="ok" dot title={device.devices[0]?.udid ?? device.devices[0]?.host}>
        {modelName(device.info.model)} · iOS {device.info.ios ?? "?"}
      </Chip>
    ) : device.status === "connected" ? (
      <Chip tone="warn" dot title={`Not jailbroken (SSH unavailable): sideload only\n${device.sshError ?? ""}`}>
        iPhone · no SSH
      </Chip>
    ) : device.status === "error" ? (
      <Chip tone="error" dot title={device.error}>Device error</Chip>
    ) : device.status === "none" ? (
      <Chip tone="muted" dot>No device</Chip>
    ) : (
      <Chip tone="muted" dot>Device unknown</Chip>
    );

  return (
    <header className="topbar">
      <div className="project-switch">
        <span className="muted small">Project</span>
        {cfg.projects.length ? (
          <div className="select-wrap">
            <select value={project?.path ?? ""} onChange={(e) => setCfg((c) => ({ ...c, activeProject: e.target.value }))}>
              {cfg.projects.map((p) => (
                <option key={p.path} value={p.path}>
                  {p.displayName}
                </option>
              ))}
            </select>
            <ChevronDown size={14} />
          </div>
        ) : (
          <button className="link" onClick={() => setScreen("projects")}>Add a project</button>
        )}
        {project && <span className="muted small mono">{project.version} ({project.build})</span>}
      </div>
      <div className="row gap-s">
        {build.running && <Chip tone="accent" dot>Building…</Chip>}
        <button className="chip-btn" onClick={() => setScreen("setup")}>{toolchain}</button>
        <button className="chip-btn" onClick={() => refreshDevice()} title="Refresh device">
          {dev}
          <RefreshCw size={12} className={device.status === "checking" ? "spin muted" : "muted"} />
        </button>
      </div>
    </header>
  );
}

function Toasts() {
  const { toasts } = useStore();
  return (
    <div className="toasts">
      {toasts.map((t) => (
        <div key={t.id} className={`toast toast-${t.kind}`}>
          {t.kind === "ok" ? <CheckCircle2 size={16} /> : t.kind === "error" ? <XCircle size={16} /> : <Info size={16} />}
          <span>{t.text}</span>
        </div>
      ))}
    </div>
  );
}

export default function App() {
  const { ready, screen, refreshDevice, runDoctor, cfg } = useStore();
  const booted = useRef(false);

  useEffect(() => {
    if (!ready || booted.current) return;
    booted.current = true;
    refreshDevice();
    if (cfg.distro) runDoctor();
  }, [ready]);

  if (!ready) return <div className="boot" />;
  return (
    <div className="app">
      <Sidebar />
      <div className="main">
        <Header />
        <main className="content">
          {screen === "setup" && <SetupScreen />}
          {screen === "projects" && <ProjectsScreen />}
          {screen === "build" && <BuildScreen />}
          {screen === "device" && <DeviceScreen />}
          {screen === "diagnostics" && <DiagnosticsScreen />}
          {screen === "settings" && <SettingsScreen />}
        </main>
      </div>
      <Toasts />
    </div>
  );
}
