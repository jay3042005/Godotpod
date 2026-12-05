import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Copy, Search, Trash2, ArrowDownToLine, CornerDownLeft } from "lucide-react";
import { useLog, type LogLine, type LogStore } from "../lib/log";

const RENDER_LIMIT = 3000;

type LevelFilter = "all" | "warn" | "error";

export function LogConsole({
  store,
  height,
  emptyText = "No output yet.",
  showSource = true,
  onClear,
  prompt,
}: {
  store: LogStore;
  height?: number | string;
  emptyText?: string;
  showSource?: boolean;
  onClear?: () => void;
  /** A running tool is waiting on stdin: show an input under the output. */
  prompt?: { text: string; onSubmit: (value: string) => void } | null;
}) {
  const { lines, version } = useLog(store);
  const [query, setQuery] = useState("");
  const [level, setLevel] = useState<LevelFilter>("all");
  const [events, setEvents] = useState(false);
  const [stick, setStick] = useState(true);
  const [copied, setCopied] = useState(false);
  const [answer, setAnswer] = useState("");
  const box = useRef<HTMLDivElement>(null);

  const visible = useMemo(() => {
    const q = query.toLowerCase();
    const out: LogLine[] = [];
    for (let i = lines.length - 1; i >= 0 && out.length < RENDER_LIMIT; i--) {
      const l = lines[i];
      if (!events && l.level === "event") continue;
      if (level === "error" && l.level !== "error") continue;
      if (level === "warn" && l.level !== "warn" && l.level !== "error") continue;
      if (q && !l.text.toLowerCase().includes(q) && !l.source.includes(q)) continue;
      out.push(l);
    }
    return out.reverse();
    // `version` tracks appends to the shared lines array.
  }, [lines, version, query, level, events]);

  const counts = useMemo(() => {
    let w = 0;
    let e = 0;
    for (const l of lines) {
      if (l.level === "warn") w++;
      else if (l.level === "error") e++;
    }
    return { w, e };
  }, [lines, version]);

  useLayoutEffect(() => {
    if (stick && box.current) box.current.scrollTop = box.current.scrollHeight;
  }, [visible, stick]);

  useEffect(() => {
    if (!copied) return;
    const t = setTimeout(() => setCopied(false), 1400);
    return () => clearTimeout(t);
  }, [copied]);

  const copy = async () => {
    const text = visible.map((l) => (showSource ? `[${l.source}] ${l.text}` : l.text)).join("\n");
    await navigator.clipboard.writeText(text);
    setCopied(true);
  };

  return (
    <div className="console" style={{ height }}>
      <div className="console-bar">
        <div className="console-search">
          <Search size={13} />
          <input placeholder="Filter output…" value={query} onChange={(e) => setQuery(e.target.value)} />
        </div>
        <div className="seg">
          {(["all", "warn", "error"] as const).map((l) => (
            <button key={l} className={level === l ? "on" : ""} onClick={() => setLevel(l)}>
              {l === "all" ? "All" : l === "warn" ? `Warnings ${counts.w}` : `Errors ${counts.e}`}
            </button>
          ))}
        </div>
        <button className={`icon-btn ${events ? "on" : ""}`} title="Show @@ machine events" onClick={() => setEvents(!events)}>
          @@
        </button>
        <button className={`icon-btn ${stick ? "on" : ""}`} title="Auto-scroll" onClick={() => setStick(!stick)}>
          <ArrowDownToLine size={14} />
        </button>
        <button className="icon-btn" title="Copy visible lines" onClick={copy}>
          {copied ? <span className="small">Copied</span> : <Copy size={14} />}
        </button>
        {onClear && (
          <button className="icon-btn" title="Clear" onClick={onClear}>
            <Trash2 size={14} />
          </button>
        )}
      </div>
      <div
        className="console-body"
        ref={box}
        onScroll={(e) => {
          const el = e.currentTarget;
          const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
          if (atBottom !== stick) setStick(atBottom);
        }}
      >
        {visible.length === 0 ? (
          <div className="console-empty">{emptyText}</div>
        ) : (
          visible.map((l) =>
            l.level === "stage" ? (
              <div key={l.id} className="ln ln-stage">
                <span>▸ {l.text}</span>
              </div>
            ) : (
              <div key={l.id} className={`ln ln-${l.level}`}>
                <span className="ln-time">{new Date(l.ts).toLocaleTimeString([], { hour12: false })}</span>
                {showSource && <span className="ln-src">{l.source}</span>}
                <span className="ln-text">{l.text}</span>
              </div>
            ),
          )
        )}
      </div>
      {prompt && (
        <form
          className="console-prompt"
          onSubmit={(e) => {
            e.preventDefault();
            prompt.onSubmit(answer);
            setAnswer("");
          }}
        >
          <span className="mono small ellipsis" title={prompt.text}>{prompt.text}</span>
          <input className="mono grow" autoFocus value={answer} placeholder="type a reply and press Enter" onChange={(e) => setAnswer(e.target.value)} />
          <button className="icon-btn" type="submit" title="Send to the process (stdin)">
            <CornerDownLeft size={14} />
          </button>
        </form>
      )}
    </div>
  );
}
