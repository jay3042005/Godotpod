//! Detect coding-agent CLIs (omp, Claude Code, OpenCode, Antigravity, Codex, …) and register
//! GodotPod with them: the `godotpod` MCP server (this executable, `mcp` mode) plus the
//! `godotpod` skill that explains when and how to use it.

use std::fs;
use std::path::{Path, PathBuf};

use serde::Serialize;
use serde_json::{json, Map, Value};

pub const SERVER: &str = "godotpod";
const SKILL: &str = include_str!("../../skills/godotpod/SKILL.md");

enum Mcp {
    /// `{ "<key>": { "godotpod": entry } }` in a JSON file.
    Json { file: &'static str, key: &'static str, entry: fn(&str) -> Value },
    /// `[mcp_servers.godotpod]` in Codex's config.toml.
    CodexToml { file: &'static str },
}

struct Agent {
    id: &'static str,
    name: &'static str,
    /// Executables that identify the agent on PATH.
    bins: &'static [&'static str],
    /// Home-relative directories whose presence also counts as installed (empty: PATH only).
    markers: &'static [&'static str],
    mcp: Mcp,
    /// Home-relative skills directory; the skill goes to `<dir>/godotpod/SKILL.md`.
    skills: &'static str,
}

fn stdio(exe: &str) -> Value {
    json!({ "command": exe, "args": ["mcp"] })
}

const AGENTS: &[Agent] = &[
    Agent {
        id: "omp",
        name: "omp (oh-my-pi)",
        bins: &["omp"],
        markers: &[".omp/agent"],
        mcp: Mcp::Json { file: ".omp/agent/mcp.json", key: "mcpServers", entry: |exe| json!({ "type": "stdio", "command": exe, "args": ["mcp"], "timeout": 300000 }) },
        skills: ".omp/agent/skills",
    },
    Agent {
        id: "claude",
        name: "Claude Code",
        bins: &["claude"],
        markers: &[".claude"],
        mcp: Mcp::Json { file: ".claude.json", key: "mcpServers", entry: |exe| json!({ "type": "stdio", "command": exe, "args": ["mcp"] }) },
        skills: ".claude/skills",
    },
    Agent {
        id: "opencode",
        name: "OpenCode",
        bins: &["opencode"],
        markers: &[".config/opencode"],
        mcp: Mcp::Json { file: ".config/opencode/opencode.json", key: "mcp", entry: |exe| json!({ "type": "local", "command": [exe, "mcp"], "enabled": true }) },
        skills: ".config/opencode/skills",
    },
    Agent {
        id: "agy",
        name: "Antigravity CLI (agy)",
        bins: &["agy"],
        markers: &[".gemini/antigravity-cli", ".gemini/config"],
        mcp: Mcp::Json { file: ".gemini/config/mcp_config.json", key: "mcpServers", entry: stdio },
        skills: ".gemini/config/skills",
    },
    Agent {
        id: "antigravity",
        name: "Antigravity IDE",
        bins: &["antigravity"],
        markers: &[".gemini/antigravity"],
        mcp: Mcp::Json { file: ".gemini/antigravity/mcp_config.json", key: "mcpServers", entry: stdio },
        skills: ".gemini/config/skills",
    },
    Agent {
        id: "codex",
        name: "Codex CLI",
        bins: &["codex"],
        markers: &[".codex"],
        mcp: Mcp::CodexToml { file: ".codex/config.toml" },
        skills: ".codex/skills",
    },
    Agent {
        id: "copilot",
        name: "GitHub Copilot CLI",
        bins: &["copilot"],
        markers: &[".copilot"],
        mcp: Mcp::Json { file: ".copilot/mcp-config.json", key: "mcpServers", entry: |exe| json!({ "type": "local", "command": exe, "args": ["mcp"], "tools": ["*"] }) },
        skills: ".copilot/skills",
    },
    Agent {
        id: "gemini",
        name: "Gemini CLI",
        bins: &["gemini"],
        markers: &[],
        mcp: Mcp::Json { file: ".gemini/settings.json", key: "mcpServers", entry: |exe| json!({ "command": exe, "args": ["mcp"], "timeout": 300000 }) },
        skills: ".gemini/skills",
    },
    Agent {
        id: "cursor",
        name: "Cursor CLI",
        bins: &["cursor-agent"],
        markers: &[".cursor"],
        mcp: Mcp::Json { file: ".cursor/mcp.json", key: "mcpServers", entry: stdio },
        skills: ".cursor/skills",
    },
];

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentStatus {
    pub id: &'static str,
    pub name: &'static str,
    pub detected: bool,
    /// Where it was found: the executable on PATH or the config directory.
    pub found_at: Option<String>,
    pub mcp_file: String,
    pub skill_file: String,
    pub mcp_installed: bool,
    pub skill_installed: bool,
    /// The registered command differs from this executable (GodotPod moved or another copy).
    pub mcp_stale: bool,
    pub error: Option<String>,
}

fn home() -> Result<PathBuf, String> {
    std::env::var_os("USERPROFILE")
        .or_else(|| std::env::var_os("HOME"))
        .map(PathBuf::from)
        .ok_or_else(|| "cannot find the home folder (USERPROFILE)".into())
}

fn exe_path() -> Result<String, String> {
    std::env::current_exe().map(crate::plain).map_err(|e| e.to_string())
}

fn which(bin: &str) -> Option<PathBuf> {
    let exts: Vec<String> = if cfg!(windows) {
        std::env::var("PATHEXT").unwrap_or(".EXE;.CMD;.BAT".into()).split(';').map(|e| e.to_lowercase()).collect()
    } else {
        vec![String::new()]
    };
    std::env::split_paths(&std::env::var_os("PATH")?).find_map(|dir| {
        exts.iter().map(|e| dir.join(format!("{bin}{e}"))).find(|p| p.is_file())
    })
}

fn read_json(path: &Path) -> Result<Value, String> {
    match fs::read_to_string(path) {
        Ok(t) if t.trim().is_empty() => Ok(json!({})),
        Ok(t) => serde_json::from_str(&t).map_err(|e| format!("{} is not plain JSON ({e}); edit it by hand", path.display())),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(json!({})),
        Err(e) => Err(format!("{}: {e}", path.display())),
    }
}

/// Keep the user's original once, then replace the file atomically.
fn write_file(path: &Path, text: &str) -> Result<(), String> {
    if let Some(dir) = path.parent() {
        fs::create_dir_all(dir).map_err(|e| format!("{}: {e}", dir.display()))?;
    }
    if path.is_file() {
        let backup = PathBuf::from(format!("{}.godotpod-backup", path.display()));
        if !backup.exists() {
            fs::copy(path, &backup).map_err(|e| format!("backing up {}: {e}", path.display()))?;
        }
    }
    let tmp = PathBuf::from(format!("{}.godotpod-tmp", path.display()));
    fs::write(&tmp, text).map_err(|e| format!("{}: {e}", tmp.display()))?;
    fs::rename(&tmp, path).map_err(|e| format!("{}: {e}", path.display()))
}

fn toml_str(s: &str) -> String {
    format!("\"{}\"", s.replace('\\', "\\\\").replace('"', "\\\""))
}

fn is_our_toml_header(line: &str) -> bool {
    let t = line.trim();
    t == "[mcp_servers.godotpod]" || t.starts_with("[mcp_servers.godotpod.")
}

/// Drop the `[mcp_servers.godotpod]` table (and its sub-tables) from config.toml text.
fn toml_without(text: &str) -> (String, Option<String>) {
    let mut out = Vec::new();
    let mut inside = false;
    let mut command = None;
    for line in text.lines() {
        let t = line.trim_start();
        if t.starts_with('[') {
            inside = is_our_toml_header(t);
        }
        if inside {
            if let Some(v) = t.strip_prefix("command").map(str::trim_start).and_then(|r| r.strip_prefix('=')) {
                let v = v.trim().trim_matches('"').replace("\\\\", "\\");
                command.get_or_insert(v);
            }
        } else {
            out.push(line);
        }
    }
    while out.last().is_some_and(|l| l.trim().is_empty()) {
        out.pop();
    }
    (out.join("\n"), command)
}

/// Registered command of our MCP entry, if any.
fn registered(agent: &Agent, home: &Path) -> Result<Option<String>, String> {
    match &agent.mcp {
        Mcp::Json { file, key, .. } => {
            let v = read_json(&home.join(file))?;
            let Some(e) = v.get(key).and_then(|m| m.get(SERVER)) else { return Ok(None) };
            let cmd = match e.get("command") {
                Some(Value::String(s)) => s.clone(),
                Some(Value::Array(a)) => a.first().and_then(Value::as_str).unwrap_or("").to_string(),
                _ => String::new(),
            };
            Ok(Some(cmd))
        }
        Mcp::CodexToml { file } => {
            let text = fs::read_to_string(home.join(file)).unwrap_or_default();
            if !text.lines().any(is_our_toml_header) {
                return Ok(None);
            }
            Ok(Some(toml_without(&text).1.unwrap_or_default()))
        }
    }
}

fn status(agent: &Agent, home: &Path, exe: &str) -> AgentStatus {
    let found_at = agent
        .bins
        .iter()
        .find_map(|b| which(b))
        .map(crate::plain)
        .or_else(|| agent.markers.iter().map(|m| home.join(m)).find(|p| p.is_dir()).map(crate::plain));
    let mcp_file = match &agent.mcp {
        Mcp::Json { file, .. } | Mcp::CodexToml { file } => home.join(file),
    };
    let skill_file = home.join(agent.skills).join(SERVER).join("SKILL.md");
    let (reg, error) = match registered(agent, home) {
        Ok(r) => (r, None),
        Err(e) => (None, Some(e)),
    };
    AgentStatus {
        id: agent.id,
        name: agent.name,
        detected: found_at.is_some(),
        found_at,
        mcp_file: crate::plain(mcp_file),
        skill_installed: skill_file.is_file(),
        skill_file: crate::plain(skill_file),
        mcp_installed: reg.is_some(),
        mcp_stale: reg.as_deref().is_some_and(|c| !c.eq_ignore_ascii_case(exe)),
        error,
    }
}

fn install_one(agent: &Agent, home: &Path, exe: &str) -> Result<(), String> {
    match &agent.mcp {
        Mcp::Json { file, key, entry } => {
            let path = home.join(file);
            let mut v = read_json(&path)?;
            let root = v.as_object_mut().ok_or(format!("{} is not a JSON object", path.display()))?;
            let servers = root.entry(*key).or_insert_with(|| Value::Object(Map::new()));
            let servers = servers.as_object_mut().ok_or(format!("\"{key}\" in {} is not an object", path.display()))?;
            servers.insert(SERVER.into(), entry(exe));
            write_file(&path, &(serde_json::to_string_pretty(&v).map_err(|e| e.to_string())? + "\n"))?;
        }
        Mcp::CodexToml { file } => {
            let path = home.join(file);
            let text = fs::read_to_string(&path).unwrap_or_default();
            let (mut rest, _) = toml_without(&text);
            if !rest.is_empty() {
                rest.push_str("\n\n");
            }
            rest.push_str(&format!(
                "[mcp_servers.{SERVER}]\ncommand = {}\nargs = [\"mcp\"]\nstartup_timeout_sec = 30\ntool_timeout_sec = 300\n",
                toml_str(exe)
            ));
            write_file(&path, &rest)?;
        }
    }
    let skill = home.join(agent.skills).join(SERVER).join("SKILL.md");
    // Our own file: replaced in place, no backup next to it (agents scan the skills folder).
    fs::create_dir_all(skill.parent().unwrap()).map_err(|e| format!("{}: {e}", skill.display()))?;
    fs::write(&skill, SKILL).map_err(|e| format!("{}: {e}", skill.display()))
}

fn uninstall_one(agent: &Agent, home: &Path) -> Result<(), String> {
    match &agent.mcp {
        Mcp::Json { file, key, .. } => {
            let path = home.join(file);
            if path.is_file() {
                let mut v = read_json(&path)?;
                let removed = v.get_mut(*key).and_then(Value::as_object_mut).and_then(|m| m.remove(SERVER)).is_some();
                if removed {
                    write_file(&path, &(serde_json::to_string_pretty(&v).map_err(|e| e.to_string())? + "\n"))?;
                }
            }
        }
        Mcp::CodexToml { file } => {
            let path = home.join(file);
            let text = fs::read_to_string(&path).unwrap_or_default();
            if text.lines().any(is_our_toml_header) {
                write_file(&path, &(toml_without(&text).0 + "\n"))?;
            }
        }
    }
    let dir = home.join(agent.skills).join(SERVER);
    let skill = dir.join("SKILL.md");
    if skill.is_file() {
        fs::remove_file(&skill).map_err(|e| format!("{}: {e}", skill.display()))?;
        let _ = fs::remove_dir(&dir); // only if empty
    }
    Ok(())
}

pub fn list() -> Result<Vec<AgentStatus>, String> {
    let home = home()?;
    let exe = exe_path()?;
    Ok(AGENTS.iter().map(|a| status(a, &home, &exe)).collect())
}

/// Register with the given agents (all detected ones when `ids` is empty).
pub fn install(ids: &[String]) -> Result<Vec<AgentStatus>, String> {
    change(ids, true)
}

pub fn uninstall(ids: &[String]) -> Result<Vec<AgentStatus>, String> {
    change(ids, false)
}

fn change(ids: &[String], add: bool) -> Result<Vec<AgentStatus>, String> {
    let home = home()?;
    let exe = exe_path()?;
    if let Some(bad) = ids.iter().find(|id| !AGENTS.iter().any(|a| a.id == id.as_str())) {
        return Err(format!("unknown agent {bad:?}; known: {}", AGENTS.iter().map(|a| a.id).collect::<Vec<_>>().join(", ")));
    }
    let mut out = Vec::new();
    for a in AGENTS {
        let selected = if ids.is_empty() {
            if add { status(a, &home, &exe).detected } else { true }
        } else {
            ids.iter().any(|id| id == a.id)
        };
        let result = if !selected {
            Ok(())
        } else if add {
            install_one(a, &home, &exe)
        } else {
            uninstall_one(a, &home)
        };
        let mut s = status(a, &home, &exe);
        if let Err(e) = result {
            s.error = Some(e);
        }
        out.push(s);
    }
    Ok(out)
}

#[tauri::command]
pub fn agents_list() -> Result<Vec<AgentStatus>, String> {
    list()
}

#[tauri::command]
pub fn agents_install(ids: Vec<String>) -> Result<Vec<AgentStatus>, String> {
    install(&ids)
}

#[tauri::command]
pub fn agents_uninstall(ids: Vec<String>) -> Result<Vec<AgentStatus>, String> {
    uninstall(&ids)
}

pub const USAGE: &str = "usage: GodotPod agents [list|install|uninstall] [agent-id ...]
  install with no ids registers GodotPod with every detected agent; uninstall with no ids removes it everywhere.";

/// `GodotPod agents ...`
pub fn cli(args: &[String]) -> i32 {
    let (cmd, ids) = match args.split_first() {
        Some((c, rest)) => (c.as_str(), rest.to_vec()),
        None => ("list", Vec::new()),
    };
    let result = match cmd {
        "list" => list(),
        "install" => install(&ids),
        "uninstall" => uninstall(&ids),
        _ => {
            eprintln!("{USAGE}");
            return 2;
        }
    };
    match result {
        Ok(list) => {
            let mut failed = false;
            for s in list {
                let state = match (s.mcp_installed, s.skill_installed) {
                    (true, true) if s.mcp_stale => "connected (other GodotPod path)",
                    (true, true) => "connected",
                    (false, false) => "not connected",
                    _ => "partly connected",
                };
                println!(
                    "{:<12} {:<24} {:<10} {}",
                    s.id,
                    s.name,
                    if s.detected { "detected" } else { "-" },
                    state
                );
                if let Some(e) = s.error {
                    failed = true;
                    println!("             error: {e}");
                }
            }
            i32::from(failed)
        }
        Err(e) => {
            eprintln!("error: {e}");
            1
        }
    }
}
