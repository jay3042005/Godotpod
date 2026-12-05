import { useState } from "react";
import { FolderPlus, FolderOpen, RefreshCw, Trash2, AlertTriangle, XCircle, Info, CheckCircle2, ImagePlus, Terminal, Package, Download, FolderKanban, Apple, Smartphone } from "lucide-react";
import { useStore } from "../store";
import { Button, Card, Chip, Empty, Field, PageHeader, Toggle } from "../components/ui";
import { invoke, pickFile, pickFolder } from "../lib/bridge";
import { baseName } from "../lib/pipeline";
import { defaultProjectSettings, type InstallMethod, type ProjectInfo, type ProjectSettings, type RenderDriver, type RenderMethod } from "../lib/types";

const BUNDLE_RE = /^[A-Za-z][A-Za-z0-9-]*(\.[A-Za-z0-9-]+)+$/;
const VERSION_RE = /^\d+(\.\d+){0,2}$/;

const INSTALL: { id: InstallMethod; label: string; hint: string; icon: typeof Terminal }[] = [
  { id: "ssh_deb", label: "SSH · .deb", hint: "dpkg install over SSH (jailbreak)", icon: Terminal },
  { id: "trollstore_ipa", label: "TrollStore · .ipa", hint: "trollstorehelper install", icon: Package },
  { id: "sideload", label: "Sideload · free Apple ID", hint: "No jailbreak · 7 days · max 3 apps", icon: Apple },
  { id: "ipa_only", label: "Export .ipa only", hint: "no device needed", icon: Download },
];

interface Warning {
  tone: "error" | "warn" | "info";
  text: string;
  fix?: { label: string; run: () => Promise<void> };
}

function warningsFor(info: ProjectInfo, p: ProjectSettings, godotVersion: string, actions: { etc2: () => Promise<void>; preset: () => Promise<void> }): Warning[] {
  const w: Warning[] = [];
  if (!info.mainScene) w.push({ tone: "error", text: "No main scene (application/run/main_scene). Set one in Project Settings → Application → Run; the game quits on launch without it." });
  if (!info.etc2Astc)
    w.push({ tone: "warn", text: "ETC2/ASTC texture import is off — iOS needs it (rendering/textures/vram_compression/import_etc2_astc).", fix: { label: "Enable", run: actions.etc2 } });
  if (!info.godotpodPreset)
    w.push({ tone: "warn", text: 'No "GodotPod iOS" export preset. One is added automatically on build, or add it now.', fix: { label: "Add preset", run: actions.preset } });
  if (info.godotVersion && !godotVersion.startsWith(info.godotVersion))
    w.push({ tone: "warn", text: `Project targets Godot ${info.godotVersion} but the configured editor is ${godotVersion}.` });
  if (info.renderer === "Forward Plus" && p.renderMethod === "mobile")
    w.push({ tone: "info", text: "Project uses Forward+; the iOS build launches with the Mobile renderer (Forward+ shaders fail on A11)." });
  if (!BUNDLE_RE.test(p.bundleId)) w.push({ tone: "error", text: `Bundle id "${p.bundleId}" is not valid (reverse-DNS, e.g. com.studio.game).` });
  return w;
}

export function ProjectsScreen() {
  const { cfg, setCfg, project, updateProject, inspections, refreshInspect, toast, setScreen } = useStore();
  const [adding, setAdding] = useState(false);
  const [fixing, setFixing] = useState<string | null>(null);

  const add = async () => {
    const dir = await pickFolder("Choose a Godot project folder");
    if (!dir) return;
    if (cfg.projects.some((p) => p.path.toLowerCase() === dir.toLowerCase())) {
      setCfg((c) => ({ ...c, activeProject: dir }));
      return;
    }
    setAdding(true);
    const info = await refreshInspect(dir);
    setAdding(false);
    if (!info) return toast(`${dir} has no project.godot.`, "error");
    setCfg((c) => ({ ...c, projects: [...c.projects, defaultProjectSettings(dir, info)], activeProject: dir }));
    toast(`Added ${info.name}`, "ok");
  };

  const remove = (path: string) =>
    setCfg((c) => {
      const projects = c.projects.filter((p) => p.path !== path);
      return { ...c, projects, activeProject: c.activeProject === path ? projects[0]?.path ?? "" : c.activeProject };
    });

  if (cfg.projects.length === 0)
    return (
      <div className="page">
        <PageHeader title="Projects" subtitle="Godot 4 projects (C# or GDScript) you build for iOS." />
        <Empty icon={<FolderKanban size={28} />} title="No projects yet">
          <p className="muted">Pick the folder that contains your project.godot.</p>
          <Button variant="primary" icon={<FolderPlus size={15} />} loading={adding} onClick={add}>
            Add Godot project
          </Button>
        </Empty>
      </div>
    );

  const p = project!;
  const insp = inspections[p.path];
  const info = insp && "info" in insp ? insp.info : null;
  const runFix = async (key: string, fn: () => Promise<unknown>, ok: string) => {
    setFixing(key);
    try {
      await fn();
      toast(ok, "ok");
    } catch (e) {
      toast(String(e), "error");
    }
    setFixing(null);
    await refreshInspect(p.path);
  };
  const warnings = info
    ? warningsFor(info, p, cfg.godotVersion, {
        etc2: () => runFix("Enable", () => invoke("enable_etc2_astc", { path: p.path }), "ETC2/ASTC enabled (backup: project.godot.bak). Reimport happens on next export."),
        preset: () =>
          runFix(
            "Add preset",
            () => invoke("ensure_ios_preset", { path: p.path, options: { assemblyName: info.assemblyName, bundleId: p.bundleId, version: p.version, build: p.build } }),
            'Added "GodotPod iOS" preset (backup: export_presets.cfg.bak).',
          ),
      })
    : [];
  const set = (patch: Partial<ProjectSettings>) => updateProject(p.path, patch);

  return (
    <div className="page">
      <PageHeader
        title="Projects"
        subtitle="Godot 4 projects (C# or GDScript) you build for iOS."
        actions={
          <Button variant="primary" icon={<FolderPlus size={15} />} loading={adding} onClick={add}>
            Add project
          </Button>
        }
      />

      <div className="project-tiles">
        {cfg.projects.map((x) => {
          const i = inspections[x.path];
          const bad = i && "error" in i;
          return (
            <button key={x.path} className={`project-tile ${x.path === p.path ? "on" : ""}`} onClick={() => setCfg((c) => ({ ...c, activeProject: x.path }))}>
              <span className="avatar">{x.displayName.slice(0, 2).toUpperCase()}</span>
              <span className="tile-text">
                <strong>{x.displayName}</strong>
                <span className="muted small mono ellipsis">{x.bundleId}</span>
              </span>
              {bad ? <XCircle size={15} className="text-error" /> : <span className="muted small mono">{x.version}</span>}
            </button>
          );
        })}
      </div>

      <div className="grid-2 align-start">
        <Card
          title={info?.name ?? baseName(p.path)}
          subtitle={<span className="mono">{p.path}</span>}
          actions={
            <>
              <Button size="sm" variant="ghost" icon={<FolderOpen size={13} />} onClick={() => invoke("open_path", { path: p.path }).catch((e) => toast(String(e), "error"))} />
              <Button size="sm" variant="ghost" icon={<RefreshCw size={13} />} onClick={() => refreshInspect(p.path)} />
            </>
          }
        >
          {insp && "error" in insp && <div className="callout callout-error">{insp.error}</div>}
          {info && (
            <>
              <div className="chips">
                {info.godotVersion && <Chip tone="info">Godot {info.godotVersion}</Chip>}
                <Chip tone="ok">{info.isCsharp ? `C# · ${info.assemblyName}` : "GDScript"}</Chip>
                {info.renderer && <Chip>{info.renderer}</Chip>}
                <Chip tone={info.etc2Astc ? "ok" : "warn"}>ETC2/ASTC {info.etc2Astc ? "on" : "off"}</Chip>
                <Chip tone={info.godotpodPreset ? "ok" : "warn"}>{info.godotpodPreset ? "iOS preset" : "no iOS preset"}</Chip>
              </div>
              <dl className="kv">
                <dt>Assembly</dt>
                <dd className="mono">{info.assemblyName}</dd>
                <dt>Main scene</dt>
                <dd className="mono">{info.mainScene ?? "—"}</dd>
                <dt>Presets</dt>
                <dd>{info.presets.length ? info.presets.map((x) => x.name).join(", ") : "none"}</dd>
              </dl>
              <div className="warnings">
                {warnings.length === 0 && (
                  <div className="warning ok">
                    <CheckCircle2 size={15} />
                    <span>Ready to build for iOS.</span>
                  </div>
                )}
                {warnings.map((w) => (
                  <div key={w.text} className={`warning ${w.tone}`}>
                    {w.tone === "error" ? <XCircle size={15} /> : w.tone === "warn" ? <AlertTriangle size={15} /> : <Info size={15} />}
                    <span>{w.text}</span>
                    {w.fix && (
                      <Button size="sm" variant="primary" loading={fixing === w.fix.label} onClick={w.fix.run}>
                        {w.fix.label}
                      </Button>
                    )}
                  </div>
                ))}
              </div>
            </>
          )}
          <div className="card-foot">
            <Button size="sm" variant="ghost" icon={<Trash2 size={13} />} onClick={() => remove(p.path)}>
              Remove from GodotPod
            </Button>
            <Button
              size="sm"
              icon={<Smartphone size={13} />}
              title="Adds iPhone / Push buttons and a GodotPod panel to the Godot editor (addons/godotpod)"
              onClick={() =>
                invoke<string>("install_godot_plugin", { project: p.path })
                  .then((msg) => toast(msg, "ok"))
                  .catch((e) => toast(String(e), "error"))
              }
            >
              Godot editor plugin
            </Button>
            <Button size="sm" variant="primary" onClick={() => setScreen("build")}>
              Go to Build
            </Button>
          </div>
        </Card>

        <Card title="iOS app settings" subtitle="Used for Info.plist, the package and the device install.">
          <div className="form">
            <Field label="Display name">
              <input value={p.displayName} onChange={(e) => set({ displayName: e.target.value })} />
            </Field>
            <Field label="Bundle identifier" hint={!BUNDLE_RE.test(p.bundleId) ? <span className="text-error">reverse-DNS, e.g. com.studio.game</span> : undefined}>
              <input className="mono" value={p.bundleId} onChange={(e) => set({ bundleId: e.target.value.trim() })} />
            </Field>
            <div className="grid-2 tight">
              <Field label="Version" hint={!VERSION_RE.test(p.version) ? <span className="text-error">x.y.z</span> : undefined}>
                <input className="mono" value={p.version} onChange={(e) => set({ version: e.target.value.trim() })} />
              </Field>
              <Field label="Build number">
                <input className="mono" type="number" min={1} value={p.build} onChange={(e) => set({ build: Math.max(1, Number(e.target.value) || 1) })} />
              </Field>
            </div>
            <Toggle checked={p.autoIncrement} onChange={(v) => set({ autoIncrement: v })} label="Auto-increment build number" hint="After every successful build." />
            <div className="grid-2 tight">
              <Field label="Renderer">
                <select value={p.renderMethod} onChange={(e) => set({ renderMethod: e.target.value as RenderMethod })}>
                  <option value="mobile">Mobile (recommended)</option>
                  <option value="forward_plus">Forward+ (A12+ only)</option>
                  <option value="gl_compatibility">Compatibility (GLES3)</option>
                </select>
              </Field>
              <Field label="Driver">
                <select value={p.renderDriver} onChange={(e) => set({ renderDriver: e.target.value as RenderDriver })}>
                  <option value="metal">Metal (recommended)</option>
                  <option value="vulkan">Vulkan via MoltenVK</option>
                  <option value="opengl3">OpenGL ES 3</option>
                </select>
              </Field>
            </div>
            <Field label="App icon (PNG or SVG)">
              <div className="row gap-s">
                <input className="mono grow" value={p.icon} placeholder="project icon" onChange={(e) => set({ icon: e.target.value })} />
                <Button
                  size="sm"
                  icon={<ImagePlus size={13} />}
                  onClick={async () => {
                    const f = await pickFile("App icon", [{ name: "PNG or SVG image", extensions: ["png", "svg"] }]);
                    if (f) set({ icon: f });
                  }}
                />
              </div>
            </Field>
            <div className="field">
              <span className="field-label">Install method</span>
              <div className="option-cards two">
                {INSTALL.map(({ id, label, hint, icon: Icon }) => (
                  <button key={id} className={`option-card ${p.install === id ? "on" : ""}`} onClick={() => set({ install: id })}>
                    <Icon size={16} />
                    <strong>{label}</strong>
                    <span className="muted small">{hint}</span>
                  </button>
                ))}
              </div>
            </div>
            <Toggle
              checked={p.debugLog}
              onChange={(v) => set({ debugLog: v })}
              label="Debug log"
              hint={<>Godot runs with --verbose and writes /var/mobile/Documents/{info?.assemblyName ?? "<name>"}-godot.log (see Diagnostics).</>}
            />
            <Toggle
              checked={!!p.buildInPlace}
              onChange={(v) => set({ buildInPlace: v })}
              label="Build in place (no sync)"
              hint="Skip copying the project into WSL and build from the Windows folder directly. Slower C# builds over /mnt/c, and iOS build files are written to the project's .godot folder. Don't build in the Godot editor at the same time."
            />
          </div>
        </Card>
      </div>
    </div>
  );
}
