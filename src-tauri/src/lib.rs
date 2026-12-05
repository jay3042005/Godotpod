mod agents;
mod headless;
mod mcp;
mod project;
mod tasks;

use std::fs;
use std::path::{Path, PathBuf};

use serde::Serialize;
use serde_json::Value;
use tauri::{AppHandle, Manager};

const KEYRING_SERVICE: &str = "GodotPod";

/// Strip the Windows verbatim prefix (`\\?\C:\...`) so paths are usable by WSL and tools.
fn plain(p: PathBuf) -> String {
    let s = p.to_string_lossy();
    match s.strip_prefix(r"\\?\") {
        Some(rest) if !rest.starts_with("UNC\\") => rest.to_string(),
        _ => s.into_owned(),
    }
}

fn config_file(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app.path().app_config_dir().map_err(|e| e.to_string())?;
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir.join("config.json"))
}

#[tauri::command]
fn load_config(app: AppHandle) -> Result<Value, String> {
    let file = config_file(&app)?;
    match fs::read_to_string(&file) {
        Ok(text) => serde_json::from_str(&text).map_err(|e| format!("{}: {e}", file.display())),
        Err(_) => Ok(Value::Null),
    }
}

#[tauri::command]
fn save_config(app: AppHandle, cfg: Value) -> Result<(), String> {
    let file = config_file(&app)?;
    let tmp = file.with_extension("json.tmp");
    let text = serde_json::to_string_pretty(&cfg).map_err(|e| e.to_string())?;
    fs::write(&tmp, text).map_err(|e| e.to_string())?;
    fs::rename(&tmp, &file).map_err(|e| e.to_string())
}

#[tauri::command]
fn get_secret(key: String) -> Result<Option<String>, String> {
    let entry = keyring::Entry::new(KEYRING_SERVICE, &key).map_err(|e| e.to_string())?;
    match entry.get_password() {
        Ok(v) => Ok(Some(v)),
        Err(keyring::Error::NoEntry) => Ok(None),
        Err(e) => Err(e.to_string()),
    }
}

/// Store a secret in Windows Credential Manager; an empty value deletes it.
#[tauri::command]
fn set_secret(key: String, val: String) -> Result<(), String> {
    let entry = keyring::Entry::new(KEYRING_SERVICE, &key).map_err(|e| e.to_string())?;
    if val.is_empty() {
        return match entry.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(e) => Err(e.to_string()),
        };
    }
    entry.set_password(&val).map_err(|e| e.to_string())
}

/// Absolute Windows path of the bundled `pipeline` folder.
#[tauri::command]
fn resource_dir(app: AppHandle) -> Result<String, String> {
    let dir = app.path().resource_dir().map_err(|e| e.to_string())?;
    Ok(plain(dir.join("pipeline")))
}

/// Per-user data folder (crash reports, exported logs), created on demand.
#[tauri::command]
fn data_dir(app: AppHandle, sub: Option<String>) -> Result<String, String> {
    let mut dir = app.path().app_local_data_dir().map_err(|e| e.to_string())?;
    if let Some(s) = sub.filter(|s| !s.is_empty()) {
        dir.push(s);
    }
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(plain(dir))
}

#[tauri::command]
fn make_dir(path: String) -> Result<(), String> {
    fs::create_dir_all(&path).map_err(|e| format!("{path}: {e}"))
}

/// Read a (possibly large) text file, keeping at most `max_bytes` from the start.
#[tauri::command]
fn read_text_file(path: String, max_bytes: Option<usize>) -> Result<String, String> {
    let bytes = fs::read(&path).map_err(|e| format!("{path}: {e}"))?;
    let cap = max_bytes.unwrap_or(4 << 20).min(bytes.len());
    Ok(String::from_utf8_lossy(&bytes[..cap]).into_owned())
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct PathStat {
    exists: bool,
    is_dir: bool,
    size: u64,
    modified_ms: Option<u64>,
}

#[tauri::command]
fn stat_path(path: String) -> PathStat {
    match fs::metadata(&path) {
        Ok(m) => PathStat {
            exists: true,
            is_dir: m.is_dir(),
            size: m.len(),
            modified_ms: m
                .modified()
                .ok()
                .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                .map(|d| d.as_millis() as u64),
        },
        Err(_) => PathStat { exists: false, is_dir: false, size: 0, modified_ms: None },
    }
}

/// Reveal a file in Explorer (selected) or open a folder.
#[tauri::command]
fn open_path(path: String) -> Result<(), String> {
    let p = Path::new(&path);
    if !p.exists() {
        return Err(format!("{path} does not exist"));
    }
    #[cfg(windows)]
    {
        let mut cmd = std::process::Command::new("explorer.exe");
        if p.is_file() {
            use std::os::windows::process::CommandExt;
            cmd.raw_arg(format!("/select,\"{path}\""));
        } else {
            cmd.arg(&path);
        }
        cmd.spawn().map_err(|e| e.to_string())?;
    }
    #[cfg(target_os = "macos")]
    std::process::Command::new("open").arg(&path).spawn().map_err(|e| e.to_string())?;
    #[cfg(all(unix, not(target_os = "macos")))]
    std::process::Command::new("xdg-open").arg(&path).spawn().map_err(|e| e.to_string())?;
    Ok(())
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct GodotCandidate {
    path: String,
    version: Option<String>,
    mono: bool,
    source: &'static str,
}

/// `Godot_v4.7.2-stable_mono_win64_console.exe` -> `4.7.2`
fn version_from_name(name: &str) -> Option<String> {
    let rest = name.strip_prefix("Godot_v")?;
    let v: String = rest.chars().take_while(|c| c.is_ascii_digit() || *c == '.').collect();
    (!v.is_empty()).then(|| v.trim_end_matches('.').to_string())
}

fn scan_godot_dir(dir: &Path, depth: u32, source: &'static str, out: &mut Vec<GodotCandidate>) {
    let Ok(rd) = fs::read_dir(dir) else { return };
    for e in rd.flatten() {
        let p = e.path();
        if p.is_dir() {
            if depth > 0 {
                scan_godot_dir(&p, depth - 1, source, out);
            }
            continue;
        }
        let name = e.file_name().to_string_lossy().into_owned();
        let lower = name.to_ascii_lowercase();
        if lower.starts_with("godot_v") && lower.ends_with(".exe") {
            // Prefer the console build: it streams export output to our pipes.
            let console = lower.ends_with("_console.exe");
            let sibling_console = !console && p.with_file_name(name.replace(".exe", "_console.exe")).exists();
            if sibling_console {
                continue;
            }
            out.push(GodotCandidate {
                path: plain(p.clone()),
                version: version_from_name(&name),
                mono: lower.contains("mono"),
                source,
            });
        }
    }
}

/// Find installed Godot editors: WinGet packages, then `godot*.exe` on PATH.
#[tauri::command]
fn detect_godot() -> Vec<GodotCandidate> {
    let mut out = Vec::new();
    if let Ok(local) = std::env::var("LOCALAPPDATA") {
        let pkgs = Path::new(&local).join("Microsoft").join("WinGet").join("Packages");
        if let Ok(rd) = fs::read_dir(&pkgs) {
            for e in rd.flatten() {
                if e.file_name().to_string_lossy().starts_with("GodotEngine.GodotEngine") {
                    scan_godot_dir(&e.path(), 2, "winget", &mut out);
                }
            }
        }
    }
    if let Some(path) = std::env::var_os("PATH") {
        for dir in std::env::split_paths(&path) {
            for exe in ["godot.exe", "godot-mono.exe", "godot4.exe"] {
                let p = dir.join(exe);
                if p.is_file() && !out.iter().any(|c| Path::new(&c.path) == p) {
                    let real = fs::canonicalize(&p).unwrap_or_else(|_| p.clone());
                    let real_name = real.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
                    out.push(GodotCandidate {
                        path: plain(p),
                        version: version_from_name(&real_name),
                        mono: real_name.to_ascii_lowercase().contains("mono"),
                        source: "path",
                    });
                }
            }
        }
    }
    out.sort_by(|a, b| b.mono.cmp(&a.mono).then(b.version.cmp(&a.version)));
    out
}

const CLI_USAGE: &str = "GodotPod — build Godot 4 games for iOS on Windows

  GodotPod                 open the app
  GodotPod build ...       build a project without the window (GodotPod build --help)
  GodotPod mcp             MCP server on stdio for coding agents
  GodotPod agents ...      register the MCP server and skill with coding agents (list|install|uninstall)";

/// Release builds are GUI-subsystem executables: when started from a terminal without redirection
/// they have no stdout, so attach to the parent console for CLI output.
#[cfg(windows)]
fn attach_console() {
    use windows_sys::Win32::System::Console::{AttachConsole, GetStdHandle, ATTACH_PARENT_PROCESS, STD_OUTPUT_HANDLE};
    // SAFETY: plain Win32 calls without pointers.
    unsafe {
        let h = GetStdHandle(STD_OUTPUT_HANDLE);
        if h.is_null() || h == windows_sys::Win32::Foundation::INVALID_HANDLE_VALUE {
            AttachConsole(ATTACH_PARENT_PROCESS);
        }
    }
}
#[cfg(not(windows))]
fn attach_console() {}

/// Command-line modes. `None` means: start the app window.
pub fn cli(args: &[String]) -> Option<i32> {
    let (cmd, rest) = args.split_first()?;
    let help = |a: &[String]| a.iter().any(|x| x == "--help" || x == "-h");
    match cmd.as_str() {
        "mcp" => Some(mcp::serve()),
        "build" => {
            attach_console();
            if help(rest) {
                println!("{}", headless::BUILD_USAGE);
                return Some(0);
            }
            Some(headless::cli_build(rest))
        }
        "agents" => {
            attach_console();
            if help(rest) {
                println!("{}", agents::USAGE);
                return Some(0);
            }
            Some(agents::cli(rest))
        }
        "--help" | "-h" | "help" => {
            attach_console();
            println!("{CLI_USAGE}");
            Some(0)
        }
        _ => None,
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .manage(tasks::Tasks::default())
        .invoke_handler(tauri::generate_handler![
            tasks::run_task,
            tasks::write_task_stdin,
            tasks::cancel_task,
            load_config,
            save_config,
            get_secret,
            set_secret,
            resource_dir,
            data_dir,
            make_dir,
            read_text_file,
            stat_path,
            open_path,
            detect_godot,
            project::inspect_project,
            project::ensure_ios_preset,
            project::enable_etc2_astc,
            agents::agents_list,
            agents::agents_install,
            agents::agents_uninstall,
        ])
        .run(tauri::generate_context!())
        .expect("error while running GodotPod");
}
