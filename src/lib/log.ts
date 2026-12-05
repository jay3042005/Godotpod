import { useSyncExternalStore } from "react";
import type { TaskLine } from "./pipeline";

export type LogLevel = "info" | "warn" | "error" | "event" | "stage" | "ok";

export interface LogLine {
  id: number;
  ts: number;
  source: string;
  level: LogLevel;
  text: string;
}

const MAX = 20000;
let nextId = 1;

/** Append-only log with throttled change notifications (keeps React renders cheap). */
export class LogStore {
  lines: LogLine[] = [];
  version = 0;
  private subs = new Set<() => void>();
  private scheduled = false;

  push(source: string, level: LogLevel, text: string, ts = Date.now()) {
    this.lines.push({ id: nextId++, ts, source, level, text });
    if (this.lines.length > MAX) this.lines.splice(0, this.lines.length - MAX);
    this.schedule();
  }

  /** Classify and append one task line; `@@` events are kept as dim "event" lines. */
  pushTask(source: string, l: TaskLine) {
    this.push(source, classify(l), l.line, l.ts);
  }

  clear() {
    this.lines = [];
    this.schedule();
  }

  subscribe = (fn: () => void) => {
    this.subs.add(fn);
    return () => this.subs.delete(fn);
  };

  getVersion = () => this.version;

  private schedule() {
    if (this.scheduled) return;
    this.scheduled = true;
    setTimeout(() => {
      this.scheduled = false;
      this.version++;
      this.subs.forEach((f) => f());
    }, 60);
  }
}

export function classify(l: TaskLine): LogLevel {
  if (l.event) return l.event.type === "error" ? "error" : "event";
  const t = l.line;
  if (/\b(error|failed|fatal|exception)\b/i.test(t)) return "error";
  if (/\bwarn(ing)?\b/i.test(t)) return "warn";
  return "info";
}

export function useLog(store: LogStore): { lines: LogLine[]; version: number } {
  const version = useSyncExternalStore(store.subscribe, store.getVersion);
  return { lines: store.lines, version };
}
