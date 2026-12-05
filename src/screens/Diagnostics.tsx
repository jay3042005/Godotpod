import { useState } from "react";
import { Play, Square, RefreshCw, Bug, FileWarning, Copy, FolderOpen, ScrollText } from "lucide-react";
import { useStore } from "../store";
import { Button, Card, Chip, PageHeader, fmtBytes } from "../components/ui";
import { LogConsole } from "../components/LogConsole";
import { atom, useAtom } from "../lib/atom";
import { LogStore } from "../lib/log";
import { invoke } from "../lib/bridge";
import { baseName, deviceTask, joinWin, runCollect, startTask, type CrashEvent, type Ctx, type TaskHandle } from "../lib/pipeline";

const godotLog = new LogStore();
const BUG_TYPES: Record<string, string> = { "309": "crash", "288": "stackshot", "509": "stackshot", "202": "cpu_resource" };
const tail = atom<{ handle: TaskHandle | null; path: string }>({ handle: null, path: "" });
const crashes = atom<{ loading: boolean; list: CrashEvent[]; error?: string; loaded: boolean }>({ loading: false, list: [], loaded: false });
const report = atom<{ name: string; busy: boolean; lines: string[]; local: string; error?: string } | null>(null);

function startTail(ctx: Ctx, remote: string) {
  godotLog.push("tail", "stage", `tail -f ${remote}`);
  const h = startTask(deviceTask(ctx, ["tail", remote, "--lines", "200", "--follow"]), (l) => godotLog.pushTask("godot", l), "tail");
  tail.set({ handle: h, path: remote });
  h.done.then((code) => {
    godotLog.push("tail", code === 0 || code === null ? "info" : "error", `tail stopped${code ? ` (exit ${code})` : ""}`);
    tail.set((t) => (t.handle === h ? { handle: null, path: t.path } : t));
  });
}

async function loadCrashes(ctx: Ctx, proc: string) {
  crashes.set((c) => ({ ...c, loading: true, error: undefined }));
  const r = await runCollect(deviceTask(ctx, ["crashes", proc]));
  const list = r.events.filter((e): e is CrashEvent => e.type === "crash");
  crashes.set({ loading: false, loaded: true, list, error: r.code === 0 ? undefined : r.error ?? `device.py crashes exited with ${r.code}` });
}

/** The pulled report as-is, for types symbolicate can't parse (e.g. bug_type 202 cpu_resource). */
async function rawLines(local: string): Promise<string[]> {
  const text = await invoke<string>("read_text_file", { path: local, maxBytes: 1 << 20 }).catch((e) => String(e));
  return text.split(/\r?\n/);
}

async function symbolicate(ctx: Ctx, crash: CrashEvent, binary: string) {
  const name = crash.name;
  const dir = await invoke<string>("data_dir", { sub: "crashes" });
  const local = joinWin(dir, baseName(name));
  report.set({ name, busy: true, lines: [], local });
  const pull = await runCollect(deviceTask(ctx, ["pull-crash", name, local]));
  if (pull.code !== 0) {
    report.set({ name, busy: false, lines: pull.lines.map((l) => l.line), local, error: pull.error ?? "pull failed" });
    return;
  }
  if (crash.bugType === "202") {
    report.set({ name, busy: false, lines: await rawLines(local), local, error: "CPU-resource report (bug_type 202): shown as is, there are no frames to symbolicate." });
    return;
  }
  if (!binary) {
    report.set({ name, busy: false, lines: await rawLines(local), local, error: "Build the project once so GodotPod knows the unstripped binary needed to symbolicate. Showing the raw report." });
    return;
  }
  // The linked executable and the NativeAOT dylib (copied next to it, unsigned) both carry symbols.
  const args = ["symbolicate", local, "--distro", ctx.cfg.distro, "--binary", binary, "--binary", `${binary}.dylib`];
  const lines: string[] = [];
  const sym = await runCollect(deviceTask(ctx, args), (l) => {
    if (l.event || l.stream === "stderr") return;
    lines.push(l.line);
    report.set({ name, busy: true, lines: [...lines], local });
  });
  if (sym.code === 0) return report.set({ name, busy: false, lines, local });
  const why = sym.error ?? `symbolicate exited with ${sym.code}`;
  report.set({ name, busy: false, lines: await rawLines(local), local, error: `${why} — showing the raw report.` });
}

export function DiagnosticsScreen() {
  const { ctx, project, inspections, updateProject, device, toast } = useStore();
  const [t] = useAtom(tail);
  const [cr] = useAtom(crashes);
  const [rep] = useAtom(report);
  const [copied, setCopied] = useState(false);

  const insp = project ? inspections[project.path] : undefined;
  const asm = insp && "info" in insp ? insp.info.assemblyName : "";
  const remote = asm ? `/var/mobile/Documents/${asm}-godot.log` : "";
  const connected = device.status === "connected";
  const ssh = connected && !!device.info;
  const needsSsh = connected && !ssh ? "Needs SSH — only available on a jailbroken iPhone" : undefined;

  return (
    <div className="page">
      <PageHeader title="Diagnostics" subtitle="Live Godot log from the device and symbolicated crash reports." />

      <Card
        title={
          <span className="row gap-s">
            <ScrollText size={15} /> Godot log {t.handle && <Chip tone="ok" dot>live</Chip>}
          </span>
        }
        subtitle={remote ? <span className="mono">{remote}</span> : "Add a C# project first."}
        actions={
          t.handle ? (
            <Button size="sm" variant="danger" icon={<Square size={12} />} onClick={() => t.handle?.cancel()}>
              Stop
            </Button>
          ) : (
            <Button size="sm" variant="primary" icon={<Play size={13} />} disabled={!remote || !ssh} title={needsSsh} onClick={() => startTail(ctx, remote)}>
              Tail log
            </Button>
          )
        }
      >
        {project && !project.debugLog && (
          <div className="callout callout-warn row between">
            <span>Debug log is off for {project.displayName}. Enable it and rebuild so Godot writes the log file.</span>
            <Button size="sm" onClick={() => updateProject(project.path, { debugLog: true })}>
              Enable debug log
            </Button>
          </div>
        )}
        <LogConsole store={godotLog} height={300} showSource={false} emptyText="Start tailing to stream the game's log." onClear={() => godotLog.clear()} />
      </Card>

      <div className="grid-diag">
        <Card
          title={
            <span className="row gap-s">
              <FileWarning size={15} /> Crash reports
            </span>
          }
          subtitle={asm ? <>Reports for <span className="mono">{asm}</span> in /var/mobile/Library/Logs/CrashReporter</> : undefined}
          actions={
            <Button size="sm" icon={<RefreshCw size={13} className={cr.loading ? "spin" : ""} />} disabled={!asm || !ssh} title={needsSsh} onClick={() => loadCrashes(ctx, asm)}>
              Refresh
            </Button>
          }
        >
          {cr.error && <div className="callout callout-error">{cr.error}</div>}
          {!cr.loaded && !cr.loading && <p className="muted small">{ssh ? "Press Refresh to list crash reports." : connected ? "Crash reports need SSH (jailbroken iPhone)." : "Connect a device to list crash reports."}</p>}
          {cr.loaded && cr.list.length === 0 && <p className="muted small">No crash reports. 🎉</p>}
          <div className="crash-list">
            {cr.list.map((c) => (
              <button key={c.name} className={`crash ${rep?.name === c.name ? "on" : ""}`} onClick={() => symbolicate(ctx, c, project?.binary ?? "")}>
                <Bug size={14} />
                <div className="grow min0">
                  <div className="mono small ellipsis">{c.name}</div>
                  <div className="muted small">
                    {c.time ?? "unknown time"}
                    {c.size != null && ` · ${fmtBytes(c.size)}`}
                    {c.bugType && ` · ${BUG_TYPES[c.bugType] ?? `bug_type ${c.bugType}`}`}
                  </div>
                </div>
                <span className="link small">Symbolicate</span>
              </button>
            ))}
          </div>
          {project && !project.binary && <p className="muted small">Build once so GodotPod knows the unstripped binary used for symbols.</p>}
        </Card>

        <Card
          title="Symbolicated report"
          subtitle={rep ? <span className="mono">{rep.name}</span> : "Pick a crash report."}
          actions={
            rep && (
              <>
                <Button size="sm" variant="ghost" icon={<FolderOpen size={13} />} disabled={rep.busy} onClick={() => invoke("open_path", { path: rep.local }).catch((e) => toast(String(e), "error"))} />
                <Button
                  size="sm"
                  variant="ghost"
                  icon={<Copy size={13} />}
                  onClick={async () => {
                    await navigator.clipboard.writeText(rep.lines.join("\n"));
                    setCopied(true);
                    setTimeout(() => setCopied(false), 1200);
                  }}
                >
                  {copied ? "Copied" : undefined}
                </Button>
              </>
            )
          }
        >
          {rep?.error && <div className="callout callout-error">{rep.error}</div>}
          <pre className="report">
            {rep?.busy && rep.lines.length === 0 ? "Pulling and symbolicating…" : rep?.lines.map((l, i) => <ReportLine key={i} text={l} app={asm} />)}
          </pre>
        </Card>
      </div>
    </div>
  );
}

function ReportLine({ text, app }: { text: string; app: string }) {
  const isFrame = /^\s*\d+\s+\S+\s+0x[0-9a-f]+/i.test(text);
  const isApp = !!app && isFrame && new RegExp(`^\\s*\\d+\\s+${app}(\\.dylib)?\\s`).test(text);
  const cls = /Crashed:|Exception|Triggered by/.test(text) ? "rl-head" : isApp ? "rl-app" : isFrame ? "rl-sys" : "";
  return <div className={cls}>{text || " "}</div>;
}
