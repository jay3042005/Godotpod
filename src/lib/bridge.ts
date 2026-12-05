// Single entry point to the Tauri backend. Outside Tauri (plain `npm run dev` in a browser)
// every call is routed to an in-memory mock that replays realistic pipeline output.
import { invoke as tauriInvoke } from "@tauri-apps/api/core";
import { listen as tauriListen, type UnlistenFn } from "@tauri-apps/api/event";
import { open } from "@tauri-apps/plugin-dialog";
import type * as MockModule from "./mock";

export const isTauri = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;

type Handler<T> = (payload: T) => void;

// Loaded lazily so the browser mock never ships in the code path of the real app.
let mockModule: Promise<typeof MockModule> | null = null;
const mock = () => (mockModule ??= import("./mock"));

export async function invoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  if (isTauri) return tauriInvoke<T>(cmd, args);
  return (await mock()).mockInvoke<T>(cmd, args ?? {});
}

export async function listen<T>(event: string, handler: Handler<T>): Promise<UnlistenFn> {
  if (isTauri) return tauriListen<T>(event, (e) => handler(e.payload));
  return (await mock()).mockListen(event, handler as Handler<unknown>);
}

export async function pickFolder(title: string): Promise<string | null> {
  if (!isTauri) return (await mock()).mockPick("folder");
  const r = await open({ directory: true, multiple: false, title });
  return typeof r === "string" ? r : null;
}

export async function pickFile(
  title: string,
  filters: { name: string; extensions: string[] }[],
): Promise<string | null> {
  if (!isTauri) return (await mock()).mockPick("file", filters[0]?.extensions[0]);
  const r = await open({ directory: false, multiple: false, title, filters });
  return typeof r === "string" ? r : null;
}
