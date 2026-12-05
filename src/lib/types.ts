export type InstallMethod = "ssh_deb" | "trollstore_ipa" | "sideload" | "ipa_only";
export type RenderMethod = "mobile" | "forward_plus" | "gl_compatibility";
export type RenderDriver = "metal" | "vulkan" | "opengl3";

export interface ProjectSettings {
  path: string;
  displayName: string;
  bundleId: string;
  version: string;
  build: number;
  autoIncrement: boolean;
  renderMethod: RenderMethod;
  renderDriver: RenderDriver;
  icon: string;
  install: InstallMethod;
  debugLog: boolean;
  /** Build straight from the Windows project dir instead of an rsync'd copy in WSL. */
  buildInPlace?: boolean;
  /** Windows paths of the last build's artifacts. */
  artifacts: Artifact[];
  /** WSL path of the unstripped linked executable (for symbolication). */
  binary: string;
}

export interface Artifact {
  kind: string;
  path: string;
  size?: number;
  /** build-ios.sh signing profile (sideload builds carry only App Store-compatible entitlements). */
  profile?: "jailbreak" | "sideload";
  builtAt: number;
}

export interface Transport {
  mode: "usb" | "tcp";
  udid: string;
  host: string;
  port: number;
}

export interface AppConfig {
  version: 1;
  distro: string;
  godotPath: string;
  godotVersion: string;
  templatesTpz: string;
  transport: Transport;
  accent: string;
  fastRebuild: boolean;
  projects: ProjectSettings[];
  activeProject: string;
}

export interface PresetInfo {
  index: number;
  name: string;
  platform: string;
  exportPath: string;
  bundleId: string | null;
}

export interface ProjectInfo {
  path: string;
  name: string;
  assemblyName: string;
  features: string[];
  godotVersion: string | null;
  renderer: string | null;
  isCsharp: boolean;
  csproj: string | null;
  etc2Astc: boolean;
  icon: string | null;
  mainScene: string | null;
  presets: PresetInfo[];
  iosPreset: PresetInfo | null;
  godotpodPreset: boolean;
}

export interface GodotCandidate {
  path: string;
  version: string | null;
  mono: boolean;
  source: string;
}

/** A coding-agent CLI and whether GodotPod's MCP server + skill are registered with it. */
export interface AgentStatus {
  id: string;
  name: string;
  detected: boolean;
  foundAt: string | null;
  mcpFile: string;
  skillFile: string;
  mcpInstalled: boolean;
  skillInstalled: boolean;
  mcpStale: boolean;
  error: string | null;
}

export interface PathStat {
  exists: boolean;
  isDir: boolean;
  size: number;
  modifiedMs: number | null;
}

export const ACCENTS = ["#6aa8ff", "#7c5cff", "#2fd4a7", "#ff8a4c", "#ff5c8a", "#e6c34a"];

export const DEFAULT_CONFIG: AppConfig = {
  version: 1,
  distro: "",
  godotPath: "",
  godotVersion: "4.7.2",
  templatesTpz: "",
  transport: { mode: "usb", udid: "", host: "127.0.0.1", port: 2222 },
  accent: ACCENTS[0],
  fastRebuild: false,
  projects: [],
  activeProject: "",
};

export function defaultProjectSettings(path: string, info: ProjectInfo | null): ProjectSettings {
  const slug = (info?.assemblyName || "game").toLowerCase().replace(/[^a-z0-9]/g, "");
  return {
    path,
    displayName: info?.name || slug,
    bundleId: info?.iosPreset?.bundleId || `com.godotpod.${slug || "game"}`,
    version: "1.0.0",
    build: 1,
    autoIncrement: true,
    renderMethod: "mobile",
    renderDriver: "metal",
    icon: info?.icon ?? "",
    install: "ssh_deb",
    debugLog: false,
    buildInPlace: false,
    artifacts: [],
    binary: "",
  };
}
