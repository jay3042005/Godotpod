import { useEffect, useState } from "react";
import { Play, Hammer, Square, Zap, FolderOpen, FileArchive, Package } from "lucide-react";
import { useStore, type StageState } from "../store";
import { Button, Card, Chip, Empty, PageHeader, Progress, StatusIcon, Toggle, fmtBytes, fmtDuration, type Status } from "../components/ui";
import { LogConsole } from "../components/LogConsole";
import { SideloadGuide } from "../components/AppleIdCard";
import { BUILD_STAGES, baseName, dirName } from "../lib/pipeline";
import { invoke } from "../lib/bridge";

const STATUS_MAP: Record<StageState["status"], Status> = { idle: "idle", running: "running", done: "ok", skip: "skip", fail: "fail" };

function useTicker(active: boolean) {
  const [, setT] = useState(0);
  useEffect(() => {
    if (!active) return;
    const i = setInterval(() => setT((t) => t + 1), 250);
    return () => clearInterval(i);
  }, [active]);
}

export function BuildScreen() {
  const { cfg, setCfg, project, build, buildLog, startBuild, cancelBuild, setScreen, inspections, toast, stdinPrompt, answerPrompt } = useStore();
  useTicker(build.running);

  if (!project)
    return (
      <div className="page">
        <PageHeader title="Build" />
        <Empty icon={<Hammer size={28} />} title="No project selected">
          <Button variant="primary" onClick={() => setScreen("projects")}>Add a project</Button>
        </Empty>
      </div>
    );

  const insp = inspections[project.path];
  const asm = insp && "info" in insp ? insp.info.assemblyName : "";
  const now = Date.now();
  const total = build.startedAt ? (build.endedAt ?? now) - build.startedAt : 0;
  const runLabel = project.install === "ipa_only" ? "Build .ipa" : project.install === "sideload" ? "Build & Install" : "Build & Run";

  return (
    <div className="page page-fill">
      <PageHeader
        title="Build"
        subtitle={
          <>
            {project.displayName} <span className="mono">{project.version} ({project.build})</span> · {project.bundleId}
          </>
        }
        actions={
          <>
            <Toggle
              checked={cfg.fastRebuild}
              onChange={(v) => setCfg((c) => ({ ...c, fastRebuild: v }))}
              label={
                <span className="row gap-xs">
                  <Zap size={13} /> Fast rebuild
                </span>
              }
              hint="Skip C# AOT (assets/scenes only)"
            />
            {build.running ? (
              <Button variant="danger" size="lg" icon={<Square size={14} />} onClick={cancelBuild}>
                Cancel
              </Button>
            ) : (
              <>
                {project.install !== "ipa_only" && (
                  <Button size="lg" icon={<Hammer size={15} />} onClick={() => startBuild(false)}>
                    Build only
                  </Button>
                )}
                <Button variant="primary" size="lg" icon={<Play size={15} />} onClick={() => startBuild(true)}>
                  {runLabel}
                </Button>
              </>
            )}
          </>
        }
      />

      <div className="stepper">
        {BUILD_STAGES.map((s) => {
          const st = build.stages[s.id];
          const dur = st.startedAt ? (st.endedAt ?? (st.status === "running" ? now : st.startedAt)) - st.startedAt : 0;
          return (
            <div key={s.id} className={`step step-${st.status}`}>
              <div className="step-top">
                <StatusIcon status={STATUS_MAP[st.status]} size={20} />
                <span className="step-time mono">{st.status === "skip" ? "skipped" : dur ? fmtDuration(dur) : ""}</span>
              </div>
              <strong>{s.label}</strong>
              <span className="muted small ellipsis" title={st.detail ?? s.hint}>
                {st.detail ?? s.hint}
              </span>
              {st.status === "running" && st.pct !== undefined && <Progress pct={st.pct} />}
            </div>
          );
        })}
      </div>

      <div className="build-body">
        <div className="build-log">
          <div className="build-summary">
            {build.running ? (
              <Chip tone="accent" dot>
                Building · {fmtDuration(total)}
              </Chip>
            ) : build.result === "success" ? (
              <Chip tone="ok" dot>Succeeded in {fmtDuration(total)}</Chip>
            ) : build.result === "failed" ? (
              <Chip tone="error" dot>Failed after {fmtDuration(total)}</Chip>
            ) : build.result === "cancelled" ? (
              <Chip tone="muted" dot>Cancelled</Chip>
            ) : (
              <Chip tone="muted" dot>Idle</Chip>
            )}
            {build.error && <span className="small text-error ellipsis" title={build.error}>{build.error}</span>}
          </div>
          <LogConsole store={buildLog} prompt={stdinPrompt && { text: stdinPrompt.text, onSubmit: answerPrompt }} emptyText={`Press “${runLabel}” to export, compile, sign and ${project.install === "ipa_only" ? "package" : "install"} ${project.displayName}.`} />
        </div>

        <div className="build-side">
          <SideloadGuide />
          <Card title="Artifacts" subtitle={project.artifacts.length ? `Build ${project.autoIncrement ? project.build - 1 : project.build}` : undefined}>
            {project.artifacts.length === 0 ? (
              <p className="muted small">Nothing built yet.</p>
            ) : (
              <div className="artifacts">
                {project.artifacts.map((a) => (
                  <div key={a.path} className="artifact">
                    {a.kind === "deb" ? <Package size={16} /> : <FileArchive size={16} />}
                    <div className="grow min0">
                      <div className="mono small ellipsis" title={a.path}>{baseName(a.path)}</div>
                      <div className="muted small">
                        .{a.kind}
                        {a.size ? ` · ${fmtBytes(a.size)}` : ""} · {new Date(a.builtAt).toLocaleString([], { dateStyle: "short", timeStyle: "short" })}
                      </div>
                    </div>
                    <Button size="sm" variant="ghost" icon={<FolderOpen size={13} />} title="Show in folder" onClick={() => invoke("open_path", { path: a.path }).catch((e) => toast(String(e), "error"))} />
                  </div>
                ))}
                <Button size="sm" variant="ghost" icon={<FolderOpen size={13} />} onClick={() => invoke("open_path", { path: dirName(project.artifacts[0].path) }).catch((e) => toast(String(e), "error"))}>
                  Open output folder
                </Button>
              </div>
            )}
          </Card>
          <Card title="Configuration">
            <dl className="kv">
              <dt>Executable</dt>
              <dd className="mono">{asm || "—"}</dd>
              <dt>Renderer</dt>
              <dd className="mono">{project.renderMethod} / {project.renderDriver}</dd>
              <dt>Install</dt>
              <dd>{project.install === "ssh_deb" ? "SSH · .deb" : project.install === "trollstore_ipa" ? "TrollStore · .ipa" : project.install === "sideload" ? "Sideload · Apple ID" : ".ipa only"}</dd>
              <dt>Debug log</dt>
              <dd>{project.debugLog ? "on" : "off"}</dd>
              <dt>WSL distro</dt>
              <dd className="mono">{cfg.distro || "—"}</dd>
              <dt>Godot</dt>
              <dd className="mono">{cfg.godotVersion}</dd>
            </dl>
            <Button size="sm" variant="ghost" onClick={() => setScreen("projects")}>
              Edit project settings
            </Button>
          </Card>
        </div>
      </div>
    </div>
  );
}
