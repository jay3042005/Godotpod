import { useEffect, useRef, useState } from "react";
import { Apple, LogIn, LogOut, RefreshCw, ShieldCheck, X } from "lucide-react";
import { useStore } from "../store";
import { Button, Card, Field } from "./ui";
import { invoke } from "../lib/bridge";
import { parseAccounts, plumesignPath, plumesignTask, runCollect, startTask, writeTaskStdin, type AppleAccount, type TaskHandle } from "../lib/pipeline";
import type { PathStat } from "../lib/types";

type Step = "credentials" | "signing-in" | "code" | "verifying";

/** Strip env_logger's `[time LEVEL target]` prefix. */
const clean = (line: string) => line.replace(/^\[[^\]]*\]\s*/, "").trim();

/**
 * Apple ID login for free sideloading. plumesign owns the session (its own data dir);
 * the password only lives in this dialog's state until it is written to plumesign's stdin.
 */
function LoginDialog({ exe, onClose, onDone }: { exe: string; onClose: () => void; onDone: () => void }) {
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [code, setCode] = useState("");
  const [step, setStep] = useState<Step>("credentials");
  const [codePrompt, setCodePrompt] = useState("");
  const [error, setError] = useState("");
  const task = useRef<TaskHandle | null>(null);

  useEffect(() => () => void task.current?.cancel(), []);

  const signIn = async () => {
    setError("");
    setStep("signing-in");
    let failure = "";
    const h = startTask(
      plumesignTask(exe, ["account", "login", "-u", email.trim()], true),
      (l) => {
        const text = clean(l.line);
        if (!text) return;
        // "Enter 2FA code: ", "Enter the code sent to your device…", "Enter the code sent via SMS: "
        if (/code/i.test(text) && /enter/i.test(text)) {
          setCodePrompt(/via SMS/i.test(text) ? "Enter the code Apple sent to your phone number by SMS." : "Enter the 6-digit code shown on your trusted Apple device.");
          setStep("code");
        } else if (/^Error:|\bERROR\b/.test(l.line)) {
          failure = text.replace(/^Error:\s*/, "");
        }
      },
      "plume-login",
    );
    task.current = h;
    if (await h.started) await writeTaskStdin(h.id, `${password}\n`).catch((e) => (failure = String(e)));
    setPassword("");
    const rc = await h.done;
    task.current = null;
    if (rc === 0) return onDone();
    setStep("credentials");
    setCode("");
    setError(failure || `Login failed (plumesign exited with ${rc}).`);
  };

  const submitCode = async () => {
    const h = task.current;
    if (!h) return;
    setStep("verifying");
    await writeTaskStdin(h.id, `${code.trim()}\n`).catch((e) => setError(String(e)));
    setCode("");
  };

  const busy = step === "signing-in" || step === "verifying";
  return (
    <div className="modal-backdrop" role="dialog" aria-modal="true" aria-label="Apple ID login">
      <form
        className="modal-card"
        onSubmit={(e) => {
          e.preventDefault();
          if (step === "credentials") signIn();
          else if (step === "code") submitCode();
        }}
      >
        <div className="row between">
          <h2>
            <Apple size={17} /> {step === "code" || step === "verifying" ? "Two-factor authentication" : "Sign in with Apple ID"}
          </h2>
          <button type="button" className="icon-btn" title="Cancel" onClick={onClose}>
            <X size={14} />
          </button>
        </div>
        {step === "code" || step === "verifying" ? (
          <>
            <p className="muted small">
              {codePrompt} Signing in as <span className="mono">{email}</span>.
            </p>
            <Field label="Verification code">
              <input className="mono" autoFocus inputMode="numeric" autoComplete="one-time-code" maxLength={8} value={code} placeholder="123456" onChange={(e) => setCode(e.target.value.replace(/\s/g, ""))} />
            </Field>
          </>
        ) : (
          <>
            <p className="muted small">
              A free Apple ID is enough. Use a secondary Apple ID if you prefer: apps are signed with a personal development certificate.
            </p>
            <Field label="Apple ID">
              <input type="email" autoFocus autoComplete="username" value={email} placeholder="name@example.com" disabled={busy} onChange={(e) => setEmail(e.target.value)} />
            </Field>
            <Field label="Password">
              <input type="password" autoComplete="current-password" value={password} disabled={busy} onChange={(e) => setPassword(e.target.value)} />
            </Field>
          </>
        )}
        {error && <div className="callout callout-error">{error}</div>}
        <p className="muted small row gap-xs">
          <ShieldCheck size={13} /> Sent to plumesign over stdin, never saved by GodotPod.
        </p>
        <div className="row gap-s end">
          <Button type="button" variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          {step === "code" || step === "verifying" ? (
            <Button type="submit" variant="primary" loading={step === "verifying"} disabled={code.length < 4}>
              Verify
            </Button>
          ) : (
            <Button type="submit" variant="primary" icon={<LogIn size={14} />} loading={busy} disabled={!/\S+@\S+/.test(email) || !password}>
              Sign in
            </Button>
          )}
        </div>
      </form>
    </div>
  );
}

export function AppleIdCard() {
  const { toast, setScreen } = useStore();
  const [exe, setExe] = useState("");
  const [installed, setInstalled] = useState<boolean | null>(null);
  const [accounts, setAccounts] = useState<AppleAccount[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [login, setLogin] = useState(false);

  const refresh = async () => {
    setLoading(true);
    const path = plumesignPath(await invoke<string>("data_dir"));
    setExe(path);
    const st = await invoke<PathStat>("stat_path", { path }).catch(() => null);
    setInstalled(!!st?.exists);
    if (st?.exists) {
      const r = await runCollect(plumesignTask(path, ["account", "list"]));
      setAccounts(r.code === 0 ? parseAccounts(r.lines.map((l) => l.line)) : []);
    }
    setLoading(false);
  };

  useEffect(() => {
    refresh();
  }, []);

  const logout = async () => {
    const r = await runCollect(plumesignTask(exe, ["account", "logout"]));
    if (r.code === 0) toast("Signed out of the Apple ID.", "ok");
    else toast(clean(r.lines.map((l) => l.line).filter(Boolean).pop() ?? "Logout failed"), "error");
    refresh();
  };

  const current = accounts?.find((a) => a.selected) ?? accounts?.[0];
  return (
    <Card
      title={
        <span className="row gap-s">
          <Apple size={15} /> Apple ID (free sideload)
        </span>
      }
      subtitle="Signs builds for non-jailbroken iPhones with plumesign (Impactor). The session is kept by plumesign; GodotPod stores no Apple password or token."
      actions={<Button size="sm" variant="ghost" icon={<RefreshCw size={13} className={loading ? "spin" : ""} />} onClick={refresh} />}
    >
      <div className="stack">
        {installed === false ? (
          <div className="callout callout-warn row between">
            <span>plumesign is not installed yet.</span>
            <Button size="sm" onClick={() => setScreen("setup")}>
              Install in Setup
            </Button>
          </div>
        ) : current ? (
          <div className="account-row">
            <span className="avatar-s">{(current.name || current.email).slice(0, 1).toUpperCase()}</span>
            <div className="grow min0">
              <strong>{current.name || "Apple ID"}</strong>
              <div className="muted small mono ellipsis">{current.email}</div>
            </div>
            {accounts && accounts.length > 1 && <span className="muted small">+{accounts.length - 1} more</span>}
            <Button size="sm" variant="ghost" icon={<LogOut size={13} />} onClick={logout}>
              Sign out
            </Button>
          </div>
        ) : (
          <div className="account-row">
            <span className="avatar-s">?</span>
            <div className="grow min0">
              <strong>Not signed in</strong>
              <div className="muted small">Needed for the “Sideload · free Apple ID” install method.</div>
            </div>
            <Button size="sm" variant="primary" icon={<LogIn size={13} />} disabled={!installed} onClick={() => setLogin(true)}>
              Sign in
            </Button>
          </div>
        )}
        <ul className="muted small hints">
          <li>Free Apple ID apps expire after 7 days — rebuild or reinstall to renew. At most 3 sideloaded apps per device.</li>
          <li>iOS 16+: enable Settings → Privacy &amp; Security → Developer Mode after the first install.</li>
        </ul>
      </div>
      {login && (
        <LoginDialog
          exe={exe}
          onClose={() => setLogin(false)}
          onDone={() => {
            setLogin(false);
            toast("Signed in. plumesign saved the session.", "ok");
            refresh();
          }}
        />
      )}
    </Card>
  );
}

/** Shown after the first successful sideload: what iOS needs before the app opens. */
export function SideloadGuide() {
  const { sideloadGuide, setSideloadGuide } = useStore();
  if (!sideloadGuide) return null;
  return (
    <div className="callout callout-info">
      <div className="row between">
        <strong>Installed with your Apple ID — before the first launch:</strong>
        <button className="icon-btn" title="Dismiss" onClick={() => setSideloadGuide(false)}>
          <X size={13} />
        </button>
      </div>
      <ol className="guide">
        <li>iOS 16+: Settings → Privacy &amp; Security → Developer Mode → on, then restart the iPhone and confirm.</li>
        <li>If iOS says “Untrusted Developer”: Settings → General → VPN &amp; Device Management → your Apple ID → Trust.</li>
        <li>The signature lasts 7 days; build or install again to renew it.</li>
      </ol>
    </div>
  );
}
