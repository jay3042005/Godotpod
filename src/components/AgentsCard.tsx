import { useCallback, useEffect, useState } from "react";
import { Bot, Plug, RefreshCw, Unplug } from "lucide-react";
import { Button, Card, Chip } from "./ui";
import { invoke } from "../lib/bridge";
import { useStore } from "../store";
import type { AgentStatus } from "../lib/types";

/** Register GodotPod's MCP server + skill with the coding-agent CLIs found on this PC. */
export function AgentsCard() {
  const { toast } = useStore();
  const [agents, setAgents] = useState<AgentStatus[] | null>(null);
  const [busy, setBusy] = useState(false);

  const refresh = useCallback(async () => {
    setAgents(await invoke<AgentStatus[]>("agents_list").catch((e) => (toast(String(e), "error"), [])));
  }, [toast]);

  useEffect(() => void refresh(), [refresh]);

  const change = async (cmd: "agents_install" | "agents_uninstall", ids: string[]) => {
    setBusy(true);
    try {
      const list = await invoke<AgentStatus[]>(cmd, { ids });
      setAgents(list);
      const errors = list.filter((a) => a.error && (ids.length === 0 || ids.includes(a.id)));
      if (errors.length) toast(errors.map((a) => `${a.name}: ${a.error}`).join("\n"), "error");
      else toast(cmd === "agents_install" ? "GodotPod connected. Restart the agent to load it." : "GodotPod removed from the agent.", "ok");
    } catch (e) {
      toast(String(e), "error");
    } finally {
      setBusy(false);
    }
  };

  const detected = agents?.filter((a) => a.detected) ?? [];
  const shown = agents?.filter((a) => a.detected || a.mcpInstalled || a.skillInstalled) ?? [];

  return (
    <Card
      title="AI agents"
      subtitle="Lets coding agents build your Godot projects for iOS: adds the GodotPod MCP server and skill to each agent CLI found on this PC."
      actions={
        <div className="row gap-s">
          <Button size="sm" icon={<RefreshCw size={13} />} title="Detect again" onClick={refresh} disabled={busy} />
          <Button size="sm" icon={<Plug size={13} />} onClick={() => change("agents_install", [])} disabled={busy || detected.length === 0}>
            Connect all
          </Button>
        </div>
      }
    >
      {agents === null ? (
        <div className="small muted">Detecting agents…</div>
      ) : shown.length === 0 ? (
        <div className="small muted">No agent CLI found (omp, Claude Code, OpenCode, Antigravity, Codex, Copilot, Gemini, Cursor).</div>
      ) : (
        <div className="stack gap-s">
          {shown.map((a) => {
            const connected = a.mcpInstalled && a.skillInstalled;
            return (
              <div key={a.id} className="row gap-s">
                <Bot size={15} className="muted" />
                <div className="grow min0">
                  <div>{a.name}</div>
                  <div className="mono small muted ellipsis" title={`${a.mcpFile}\n${a.skillFile}`}>{a.foundAt ?? a.mcpFile}</div>
                  {a.error && <div className="small text-error">{a.error}</div>}
                </div>
                {connected ? (
                  <Chip tone={a.mcpStale ? "warn" : "ok"} title={a.mcpStale ? "Registered for another GodotPod.exe; connect again to use this one." : undefined}>
                    {a.mcpStale ? "other path" : "connected"}
                  </Chip>
                ) : a.mcpInstalled || a.skillInstalled ? (
                  <Chip tone="warn">partly</Chip>
                ) : null}
                {connected && !a.mcpStale ? (
                  <Button size="sm" icon={<Unplug size={13} />} onClick={() => change("agents_uninstall", [a.id])} disabled={busy}>
                    Remove
                  </Button>
                ) : (
                  <Button size="sm" icon={<Plug size={13} />} onClick={() => change("agents_install", [a.id])} disabled={busy}>
                    Connect
                  </Button>
                )}
              </div>
            );
          })}
        </div>
      )}
    </Card>
  );
}
