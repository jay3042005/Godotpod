import { useEffect, useRef, useState } from "react";
import { RefreshCw, Smartphone, Download, Play, Square, Trash2, Activity, Usb, Wifi } from "lucide-react";
import { useStore } from "../store";
import { Button, Card, Chip, Empty, PageHeader, Toggle } from "../components/ui";
import { LogConsole } from "../components/LogConsole";
import { SideloadGuide } from "../components/AppleIdCard";
import { atom, useAtom } from "../lib/atom";
import { LogStore } from "../lib/log";
import { baseName, deviceTask, modelName, runCollect, startTask, type Ctx, type ProcEvent } from "../lib/pipeline";

const deviceLog = new LogStore();
const action = atom<string | null>(null);

interface Sample {
  t: number;
  rssKb: number;
  cpu: number;
}

const stats = atom<{ polling: boolean; proc: ProcEvent | null; samples: Sample[] }>({ polling: false, proc: null, samples: [] });

async function runAction(ctx: Ctx, label: string, args: string[]) {
  action.set(label);
  deviceLog.push("device", "stage", `${label}`);
  const code = await startTask(deviceTask(ctx, args), (l) => deviceLog.pushTask("device", l), "device").done;
  deviceLog.push("device", code === 0 ? "ok" : "error", code === 0 ? `${label}: done` : `${label}: failed (exit ${code})`);
  action.set(null);
  return code === 0;
}

function Sparkline({ id, values, min = 0, max, color }: { id: string; values: number[]; min?: number; max: number; color: string }) {
  if (values.length < 2) return <svg className="spark" />;
  const w = 240;
  const h = 48;
  const span = max - min || 1;
  const coords = values.map((v, i) => [
    (i / (values.length - 1)) * (w - 6) + 2,
    h - ((v - min) / span) * (h - 10) - 5,
  ] as const);
  const pts = coords.map(([x, y]) => `${x.toFixed(1)},${y.toFixed(1)}`).join(" ");
  const [lx, ly] = coords[coords.length - 1];
  const grad = `spark-grad-${id}`;
  return (
    <svg className="spark" viewBox={`0 0 ${w} ${h}`} preserveAspectRatio="none">
      <defs>
        <linearGradient id={grad} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor={color} stopOpacity="0.32" />
          <stop offset="100%" stopColor={color} stopOpacity="0" />
        </linearGradient>
      </defs>
      <polygon points={`2,${h} ${pts} ${lx.toFixed(1)},${h}`} fill={`url(#${grad})`} />
      <polyline points={pts} fill="none" stroke={color} strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
      <circle cx={lx} cy={ly} r="2.8" fill={color} />
    </svg>
  );
}

export function DeviceScreen() {
  const { ctx, cfg, project, device, refreshDevice, inspections, toast, setScreen, sideloadInstall, stdinPrompt, answerPrompt } = useStore();
  const [busy] = useAtom(action);
  const [st, setSt] = useAtom(stats);
  const [accent, setAccent] = useState("#6aa8ff");
  const ctxRef = useRef(ctx);
  ctxRef.current = ctx;

  const insp = project ? inspections[project.path] : undefined;
  const procName = insp && "info" in insp ? insp.info.assemblyName : "";

  useEffect(() => {
    setAccent(getComputedStyle(document.documentElement).getPropertyValue("--accent").trim() || "#6aa8ff");
  }, [cfg.accent]);

  const info = device.info;
  const dev = device.devices[0];
  const connected = device.status === "connected";
  // usbmux sees the phone but SSH `info` failed: treat it as not jailbroken (sideload only).
  const ssh = connected && !!info;

  useEffect(() => {
    if (!st.polling || !procName || !ssh) return;
    let stop = false;
    const tick = async () => {
      const r = await runCollect(deviceTask(ctxRef.current, ["ps", procName]));
      const p = r.events.find((e): e is ProcEvent => e.type === "proc") ?? null;
      if (stop) return;
      setSt((s) => ({
        ...s,
        proc: p,
        samples: p?.running ? [...s.samples.slice(-59), { t: Date.now(), rssKb: p.rssKb ?? 0, cpu: p.cpu ?? 0 }] : s.samples,
      }));
      if (!stop) timer = window.setTimeout(tick, 2000);
    };
    let timer = window.setTimeout(tick, 0);
    return () => {
      stop = true;
      clearTimeout(timer);
    };
  }, [st.polling, procName, ssh]);

  const sideload = project?.install === "sideload";
  const art = sideload
    ? project?.artifacts.find((a) => a.kind === "ipa" && a.profile === "sideload") ?? project?.artifacts.find((a) => a.kind === "ipa")
    : project?.artifacts.find((a) => a.kind === (project.install === "ssh_deb" ? "deb" : "ipa")) ?? project?.artifacts[0];
  const needsSsh = ssh ? undefined : connected ? "Needs SSH — only available on a jailbroken iPhone" : "Connect an iPhone first";
  const installSideload = async () => {
    if (!art) return;
    action.set("Install");
    deviceLog.push("device", "stage", "Sideload with Apple ID (plumesign)");
    const err = await sideloadInstall(art.path, (l) => deviceLog.pushTask("device", l));
    deviceLog.push("device", err ? "error" : "ok", err ?? "Sideload: installed");
    action.set(null);
    toast(err ?? "Installed. Follow the steps below before the first launch.", err ? "error" : "ok");
  };
  const rss = st.samples.map((s) => s.rssKb / 1024);
  const cpu = st.samples.map((s) => s.cpu);

  return (
    <div className="page">
      <PageHeader
        title="Device"
        subtitle={cfg.transport.mode === "usb" ? "USB via Apple Mobile Device (usbmuxd) · SSH for jailbroken devices" : `SSH via ${cfg.transport.host}:${cfg.transport.port}`}
        actions={
          <Button icon={<RefreshCw size={14} className={device.status === "checking" ? "spin" : ""} />} onClick={refreshDevice}>
            Refresh
          </Button>
        }
      />

      <div className="grid-2 align-start">
        <Card title="Connected iPhone">
          {connected && dev ? (
            <div className="device-card">
              <div className="device-hero">
                <div className="device-art">
                  <span className="device-island" />
                  <Smartphone size={26} strokeWidth={1.5} />
                  <span className="device-home" />
                </div>
                <div>
                  <h2>{modelName(info?.model)}</h2>
                  <p className="muted">
                    {info ? (
                      <>
                        <span className="mono">{info.model ?? "?"}</span> · iOS {info.ios ?? "?"} {info.build && <span className="mono">({info.build})</span>}
                      </>
                    ) : (
                      "Not jailbroken (SSH unavailable)"
                    )}
                  </p>
                  <div className="chips">
                    <Chip tone="info">
                      {dev.connection === "USB" ? <Usb size={11} /> : <Wifi size={11} />} {dev.connection}
                    </Chip>
                    {info ? (
                      <>
                        <Chip tone={info.jailbreak === "none" ? "warn" : "ok"}>{info.jailbreak === "none" ? "not jailbroken" : `${info.jailbreak} jailbreak`}</Chip>
                        <Chip tone={info.trollstore ? "ok" : "muted"}>{info.trollstore ? "TrollStore" : "no TrollStore"}</Chip>
                        <Chip tone={info.dpkg ? "ok" : "muted"}>{info.dpkg ? "dpkg" : "no dpkg"}</Chip>
                      </>
                    ) : (
                      <>
                        <Chip tone="warn">no SSH</Chip>
                        <Chip tone="accent">sideload only</Chip>
                      </>
                    )}
                  </div>
                </div>
              </div>
              <dl className="kv">
                <dt>UDID</dt>
                <dd className="mono small">{dev.udid ?? `${dev.host}:${dev.port}`}</dd>
                {info && (
                  <>
                    <dt>TrollStore helper</dt>
                    <dd className="mono small ellipsis" title={info.trollstoreHelper ?? ""}>{info.trollstoreHelper ?? "—"}</dd>
                  </>
                )}
              </dl>
              {device.sshError && (
                <div className="callout callout-warn" title={device.sshError}>
                  SSH is not reachable, so this iPhone is treated as not jailbroken. Use the “Sideload · free Apple ID” install method
                  (Projects). Launch, kill, live stats, logs and crash reports need SSH.
                  {!sideload && (
                    <>
                      {" "}
                      <button className="link small" onClick={() => setScreen("projects")}>Switch install method</button>
                    </>
                  )}
                </div>
              )}
              {device.error && <div className="callout callout-warn">{device.error}</div>}
            </div>
          ) : (
            <Empty icon={<Smartphone size={26} />} title={device.status === "checking" ? "Looking for devices…" : device.status === "error" ? "Cannot reach the device service" : "No iPhone found"}>
              {device.status === "error" && <p className="text-error small mono">{device.error}</p>}
              <ul className="muted small hints">
                <li>Connect the iPhone by USB, unlock it and tap “Trust”.</li>
                <li>Install Apple Devices / iTunes so the Apple Mobile Device service runs.</li>
                <li>Jailbroken: OpenSSH installed and the root password set in Settings. Not jailbroken: sideload with a free Apple ID.</li>
              </ul>
              <Button size="sm" onClick={() => setScreen("settings")}>Connection settings</Button>
            </Empty>
          )}
        </Card>

        <Card title={project ? `${project.displayName}` : "App"} subtitle={project ? <span className="mono">{project.bundleId}</span> : "Add a project first."}>
          {project && (
            <>
              <div className="action-grid">
                {sideload ? (
                  <Button
                    variant="primary"
                    icon={<Download size={14} />}
                    disabled={!connected || !art || !!busy}
                    loading={busy === "Install"}
                    title={!connected ? "Connect an iPhone first" : art ? art.path : "Build first"}
                    onClick={installSideload}
                  >
                    Sideload .ipa
                  </Button>
                ) : (
                  <Button
                    variant="primary"
                    icon={<Download size={14} />}
                    disabled={!ssh || !art || !!busy || project.install === "ipa_only"}
                    loading={busy === "Install"}
                    title={needsSsh ?? (art ? art.path : "Build first")}
                    onClick={() => art && runAction(ctx, "Install", [art.kind === "deb" ? "install-deb" : "install-ipa", art.path]).then((ok) => ok && toast("Installed", "ok"))}
                  >
                    Install {art ? `.${art.kind}` : ""}
                  </Button>
                )}
                <Button icon={<Play size={14} />} disabled={!ssh || !!busy} title={needsSsh} loading={busy === "Launch"} onClick={() => runAction(ctx, "Launch", ["launch", project.bundleId])}>
                  Launch
                </Button>
                <Button icon={<Square size={13} />} disabled={!ssh || !!busy || !procName} title={needsSsh} loading={busy === "Kill"} onClick={() => runAction(ctx, "Kill", ["kill", procName])}>
                  Kill
                </Button>
                <Button
                  variant="danger"
                  icon={<Trash2 size={13} />}
                  disabled={!ssh || !!busy}
                  title={needsSsh ?? "Uninstall from the device"}
                  loading={busy === "Uninstall"}
                  onClick={() => {
                    if (confirm(`Uninstall ${project.bundleId} from the device?`)) runAction(ctx, "Uninstall", ["uninstall", project.bundleId]);
                  }}
                >
                  Uninstall
                </Button>
              </div>
              <p className="muted small">{art ? <>Latest artifact: <span className="mono">{baseName(art.path)}</span></> : "No artifact yet — build first."}</p>
              <SideloadGuide />

              <div className="proc-panel">
                <div className="row between">
                  <strong className="row gap-xs">
                    <Activity size={14} /> Process <span className="mono muted">{procName || "—"}</span>
                  </strong>
                  <span title={needsSsh}>
                    <Toggle checked={st.polling && ssh} disabled={!ssh} onChange={(v) => setSt((s) => ({ ...s, polling: v, samples: v ? [] : s.samples }))} label="Live stats" />
                  </span>
                </div>
                <div className="proc-stats">
                  <div className="stat">
                    <span className="muted small">Status</span>
                    <strong className={st.proc?.running ? "text-ok" : "muted"}>{st.proc ? (st.proc.running ? "running" : "not running") : "—"}</strong>
                  </div>
                  <div className="stat">
                    <span className="muted small">PID</span>
                    <strong className="mono">{st.proc?.pid ?? "—"}</strong>
                  </div>
                  <div className="stat">
                    <span className="muted small">Memory</span>
                    <strong className="mono">{st.proc?.rssKb ? `${(st.proc.rssKb / 1024).toFixed(0)} MB` : "—"}</strong>
                  </div>
                  <div className="stat">
                    <span className="muted small">CPU</span>
                    <strong className="mono">{st.proc?.cpu != null ? `${st.proc.cpu.toFixed(1)}%` : "—"}</strong>
                  </div>
                </div>
                <div className="sparks">
                  <div className="spark-box">
                    <span className="muted small">Memory (MB)</span>
                    <Sparkline id="mem" values={rss} min={Math.min(...rss) * 0.9} max={Math.max(...rss) * 1.05} color={accent} />
                  </div>
                  <div className="spark-box">
                    <span className="muted small">CPU (%)</span>
                    <Sparkline id="cpu" values={cpu} max={Math.max(100, ...cpu)} color="#36d399" />
                  </div>
                </div>
              </div>
            </>
          )}
        </Card>
      </div>

      <Card title="Device output">
        <LogConsole store={deviceLog} height={240} showSource={false} prompt={stdinPrompt && { text: stdinPrompt.text, onSubmit: answerPrompt }} emptyText="Output of install / launch / kill appears here." onClear={() => deviceLog.clear()} />
      </Card>
    </div>
  );
}
