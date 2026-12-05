import { useEffect, useState } from "react";
import { FolderSearch, FileSearch, KeyRound, Eye, EyeOff, Usb, Wifi, Check, FolderOpen } from "lucide-react";
import { useStore } from "../store";
import { Button, Card, Field, PageHeader } from "../components/ui";
import { invoke, pickFile } from "../lib/bridge";
import { ACCENTS, type GodotCandidate } from "../lib/types";
import { AppleIdCard } from "../components/AppleIdCard";
import { AgentsCard } from "../components/AgentsCard";

export function SettingsScreen() {
  const { cfg, setCfg, sshPassword, setSshPassword, ctx, toast, setScreen } = useStore();
  const [pw, setPw] = useState(sshPassword);
  const [show, setShow] = useState(false);
  const [candidates, setCandidates] = useState<GodotCandidate[] | null>(null);
  const t = cfg.transport;

  useEffect(() => setPw(sshPassword), [sshPassword]);

  const detect = async () => {
    const found = await invoke<GodotCandidate[]>("detect_godot").catch(() => []);
    setCandidates(found);
    if (!found.length) toast("No Godot editor found automatically.", "error");
  };

  const selectGodot = (path: string, version: string | null) => setCfg((c) => ({ ...c, godotPath: path, godotVersion: version ?? c.godotVersion }));

  return (
    <div className="page">
      <PageHeader title="Settings" />
      <div className="grid-2 align-start">
        <div className="stack">
          <Card title="Godot editor" subtitle="A Godot .NET editor is used headless on Windows to export the .pck.">
            <div className="form">
              <Field label="Editor executable" hint="Prefer the *_console.exe build so export output is captured.">
                <div className="row gap-s">
                  <input className="mono grow" value={cfg.godotPath} placeholder="Godot_v4.x-stable_mono_win64_console.exe" onChange={(e) => setCfg((c) => ({ ...c, godotPath: e.target.value }))} />
                  <Button
                    size="sm"
                    icon={<FileSearch size={13} />}
                    title="Browse"
                    onClick={async () => {
                      const f = await pickFile("Godot editor", [{ name: "Godot", extensions: ["exe"] }]);
                      if (f) selectGodot(f, f.match(/Godot_v([\d.]+)/i)?.[1]?.replace(/\.$/, "") ?? null);
                    }}
                  />
                  <Button size="sm" icon={<FolderSearch size={13} />} onClick={detect}>
                    Detect
                  </Button>
                </div>
              </Field>
              {candidates && candidates.length > 0 && (
                <div className="candidates">
                  {candidates.map((g) => (
                    <button key={g.path} className={`candidate ${g.path === cfg.godotPath ? "on" : ""}`} onClick={() => selectGodot(g.path, g.version)}>
                      {g.path === cfg.godotPath ? <Check size={13} /> : <span className="w13" />}
                      <span className="mono small ellipsis grow" title={g.path}>{g.path}</span>
                      <span className="small muted">{g.version ?? "?"} {g.mono ? ".NET" : ""} · {g.source}</span>
                    </button>
                  ))}
                </div>
              )}
              <Field label="Godot version" hint="Must match the iOS export template installed in WSL (e.g. 4.7.2).">
                <input className="mono" value={cfg.godotVersion} onChange={(e) => setCfg((c) => ({ ...c, godotVersion: e.target.value.trim() }))} />
              </Field>
            </div>
          </Card>

          <Card title="WSL">
            <div className="form">
              <Field label="Distro" hint={<button className="link small" onClick={() => setScreen("setup")}>Choose or create one in Setup</button>}>
                <input className="mono" value={cfg.distro} onChange={(e) => setCfg((c) => ({ ...c, distro: e.target.value.trim() }))} />
              </Field>
              <Field label="Bundled pipeline">
                <div className="row gap-s">
                  <input className="mono grow" readOnly value={ctx.resDir} />
                  <Button size="sm" icon={<FolderOpen size={13} />} onClick={() => invoke("open_path", { path: ctx.resDir }).catch((e) => toast(String(e), "error"))} />
                </div>
              </Field>
            </div>
          </Card>

          <AgentsCard />
        </div>

        <div className="stack">
          <AppleIdCard />

          <Card title="Device connection" subtitle="SSH to a jailbroken iPhone (OpenSSH, user root). Not needed for Apple ID sideloading.">
            <div className="form">
              <div className="option-cards two">
                <button className={`option-card ${t.mode === "usb" ? "on" : ""}`} onClick={() => setCfg((c) => ({ ...c, transport: { ...c.transport, mode: "usb" } }))}>
                  <Usb size={16} />
                  <strong>USB (usbmuxd)</strong>
                  <span className="muted small">Apple Mobile Device service, no iproxy</span>
                </button>
                <button className={`option-card ${t.mode === "tcp" ? "on" : ""}`} onClick={() => setCfg((c) => ({ ...c, transport: { ...c.transport, mode: "tcp" } }))}>
                  <Wifi size={16} />
                  <strong>Host : port</strong>
                  <span className="muted small">Wi-Fi or an existing iproxy</span>
                </button>
              </div>
              {t.mode === "usb" ? (
                <Field label="Device UDID (optional)" hint="Leave empty to use the first connected device.">
                  <input className="mono" value={t.udid} onChange={(e) => setCfg((c) => ({ ...c, transport: { ...c.transport, udid: e.target.value.trim() } }))} />
                </Field>
              ) : (
                <div className="grid-2 tight">
                  <Field label="Host">
                    <input className="mono" value={t.host} onChange={(e) => setCfg((c) => ({ ...c, transport: { ...c.transport, host: e.target.value.trim() } }))} />
                  </Field>
                  <Field label="Port">
                    <input className="mono" type="number" value={t.port} onChange={(e) => setCfg((c) => ({ ...c, transport: { ...c.transport, port: Number(e.target.value) || 22 } }))} />
                  </Field>
                </div>
              )}
              <Field label="Root password" hint="Stored in Windows Credential Manager, never in config files. Empty = default “alpine”.">
                <div className="row gap-s">
                  <div className="input-icon grow">
                    <KeyRound size={13} />
                    <input type={show ? "text" : "password"} value={pw} placeholder="alpine" onChange={(e) => setPw(e.target.value)} />
                    <button className="icon-btn" onClick={() => setShow(!show)} title={show ? "Hide" : "Show"}>
                      {show ? <EyeOff size={13} /> : <Eye size={13} />}
                    </button>
                  </div>
                  <Button
                    size="sm"
                    variant="primary"
                    disabled={pw === sshPassword}
                    onClick={() =>
                      setSshPassword(pw)
                        .then(() => toast("Password saved to Credential Manager", "ok"))
                        .catch((e) => toast(String(e), "error"))
                    }
                  >
                    Save
                  </Button>
                </div>
              </Field>
            </div>
          </Card>

          <Card title="Appearance">
            <Field label="Accent color">
              <div className="swatches">
                {ACCENTS.map((a) => (
                  <button key={a} className={`swatch ${cfg.accent === a ? "on" : ""}`} style={{ background: a }} onClick={() => setCfg((c) => ({ ...c, accent: a }))} title={a} />
                ))}
              </div>
            </Field>
          </Card>
        </div>
      </div>
    </div>
  );
}
