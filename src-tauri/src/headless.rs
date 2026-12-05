//! Window-less GodotPod: the same build pipeline as the Build screen (export PCK → build-ios.sh →
//! optional install), driven from the GodotPod config. Used by the `build` CLI and the MCP server.

use std::collections::VecDeque;
use std::fs;
use std::io::{BufRead, BufReader, Read};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::mpsc;
use std::sync::{Arc, Condvar, Mutex};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::Serialize;
use serde_json::{json, Value};

use crate::project::{self, PresetOptions, ProjectInfo};

pub const APP_IDENTIFIER: &str = "dev.godotpod.app";
const EXPORT_PRESET: &str = "GodotPod iOS";
/// Headless Godot can hang on editor plugins after writing the pack (same as the Build screen).
const KILL_AFTER_SAVEPACK: Duration = Duration::from_secs(3);
const LOG_KEEP: usize = 600;
const STAGES: [&str; 8] = ["export", "sync", "aot", "link", "assemble", "sign", "package", "install"];

// ---------------------------------------------------------------- environment

pub fn config_path() -> Result<PathBuf, String> {
    let appdata = std::env::var_os("APPDATA").ok_or("APPDATA is not set")?;
    Ok(PathBuf::from(appdata).join(APP_IDENTIFIER).join("config.json"))
}

pub fn load_config() -> Result<Value, String> {
    let path = config_path()?;
    let text = fs::read_to_string(&path)
        .map_err(|_| format!("no GodotPod config at {}; open GodotPod once and finish Setup", path.display()))?;
    serde_json::from_str(&text).map_err(|e| format!("{}: {e}", path.display()))
}

fn save_config(cfg: &Value) -> Result<(), String> {
    let path = config_path()?;
    let tmp = path.with_extension("json.tmp");
    let text = serde_json::to_string_pretty(cfg).map_err(|e| e.to_string())?;
    fs::write(&tmp, text).map_err(|e| e.to_string())?;
    fs::rename(&tmp, &path).map_err(|e| e.to_string())
}

/// The bundled `pipeline` folder: next to the executable (installed app), else `GODOTPOD_PIPELINE`.
pub fn pipeline_dir() -> Result<PathBuf, String> {
    if let Some(p) = std::env::var_os("GODOTPOD_PIPELINE") {
        return Ok(PathBuf::from(p));
    }
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    let dir = exe.parent().ok_or("executable has no parent folder")?.join("pipeline");
    if dir.join("build-ios.sh").is_file() {
        Ok(dir)
    } else {
        Err(format!("{} has no build-ios.sh (set GODOTPOD_PIPELINE to the pipeline folder)", dir.display()))
    }
}

fn str_of<'a>(v: &'a Value, key: &str) -> &'a str {
    v.get(key).and_then(Value::as_str).unwrap_or("")
}

fn norm_path(p: &str) -> String {
    p.trim_end_matches(['\\', '/']).replace('/', "\\").to_lowercase()
}

/// `C:\a\b` -> `/mnt/c/a/b`; `\\wsl.localhost\distro\home\x` -> `/home/x`.
pub fn to_wsl(win: &str) -> String {
    let lower = win.to_lowercase();
    for prefix in [r"\\wsl.localhost\", r"\\wsl$\"] {
        if lower.starts_with(prefix) {
            let rest = &win[prefix.len()..];
            return match rest.find('\\') {
                Some(i) => rest[i..].replace('\\', "/"),
                None => "/".into(),
            };
        }
    }
    let b = win.as_bytes();
    if b.len() >= 2 && b[0].is_ascii_alphabetic() && b[1] == b':' {
        let rest = win[2..].trim_start_matches(['\\', '/']).replace('\\', "/");
        let p = format!("/mnt/{}/{}", (b[0] as char).to_ascii_lowercase(), rest);
        let p = p.trim_end_matches('/');
        return if p.is_empty() { "/".into() } else { p.into() };
    }
    win.replace('\\', "/")
}

/// `/mnt/c/a/b` -> `C:\a\b`; other Linux paths map to the distro's UNC share.
pub fn from_wsl(p: &str, distro: &str) -> String {
    if let Some(rest) = p.strip_prefix("/mnt/") {
        let mut chars = rest.chars();
        if let Some(d) = chars.next().filter(char::is_ascii_alphabetic) {
            let tail = chars.as_str();
            if tail.is_empty() || tail.starts_with('/') {
                let tail = if tail.is_empty() { "\\".to_string() } else { tail.replace('/', "\\") };
                return format!("{}:{tail}", d.to_ascii_uppercase());
            }
        }
    }
    format!(r"\\wsl.localhost\{distro}{}", p.replace('/', "\\"))
}

fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

pub fn no_window(cmd: &mut Command) {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }
    #[cfg(not(windows))]
    let _ = cmd;
}

fn kill_tree(pid: u32) {
    let mut cmd = if cfg!(windows) {
        let mut c = Command::new("taskkill");
        c.args(["/PID", &pid.to_string(), "/T", "/F"]);
        c
    } else {
        let mut c = Command::new("kill");
        c.args(["-9", &pid.to_string()]);
        c
    };
    cmd.stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
    no_window(&mut cmd);
    let _ = cmd.status();
}

fn ssh_password() -> String {
    keyring::Entry::new("GodotPod", "ssh_password")
        .ok()
        .and_then(|e| e.get_password().ok())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "alpine".into())
}

// ---------------------------------------------------------------- requests and state

/// What the caller may override; everything else comes from the project's GodotPod settings
/// (or the same defaults the Projects screen uses for a project that was never added).
#[derive(Default, Clone)]
pub struct BuildRequest {
    pub project: String,
    pub display_name: Option<String>,
    pub bundle_id: Option<String>,
    pub version: Option<String>,
    pub build: Option<u64>,
    /// `deb`, `ipa`
    pub formats: Option<Vec<String>>,
    /// `jailbreak` or `sideload` (signing profile)
    pub profile: Option<String>,
    /// `none`, `project` (the project's install method), `ssh_deb`, `trollstore_ipa`
    pub install: Option<String>,
    pub fast_rebuild: Option<bool>,
    pub debug_log: Option<bool>,
}

#[derive(Serialize, Clone)]
pub struct Stage {
    pub id: &'static str,
    pub status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}

#[derive(Serialize, Clone)]
pub struct Artifact {
    pub kind: String,
    pub profile: String,
    pub path: String,
    pub size: u64,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct BuildState {
    pub id: String,
    pub project: String,
    pub display_name: String,
    pub bundle_id: String,
    pub version: String,
    pub build: u64,
    /// running | succeeded | failed | cancelled
    pub status: String,
    pub stages: Vec<Stage>,
    pub artifacts: Vec<Artifact>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    pub started_ms: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub finished_ms: Option<u64>,
    #[serde(skip)]
    pub log: VecDeque<String>,
    #[serde(skip)]
    pid: Option<u32>,
    #[serde(skip)]
    cancel: bool,
}

impl BuildState {
    pub fn log_tail(&self, n: usize) -> Vec<String> {
        self.log.iter().skip(self.log.len().saturating_sub(n)).cloned().collect()
    }
}

/// A build shared between its worker thread and observers (CLI printer, MCP status calls).
pub struct Build {
    pub state: Mutex<BuildState>,
    pub changed: Condvar,
    printer: Option<Box<dyn Fn(&str) + Send + Sync>>,
}

impl Build {
    fn update(&self, f: impl FnOnce(&mut BuildState)) {
        f(&mut self.state.lock().unwrap());
        self.changed.notify_all();
    }

    fn log(&self, line: impl Into<String>) {
        let line = line.into();
        if let Some(p) = &self.printer {
            p(&line);
        }
        self.update(|s| {
            if s.log.len() == LOG_KEEP {
                s.log.pop_front();
            }
            s.log.push_back(line);
        });
    }

    fn stage(&self, id: &str, status: &str, detail: Option<String>) {
        if let Some(d) = &detail {
            self.log(format!("[{id}] {status}: {d}"));
        } else {
            self.log(format!("[{id}] {status}"));
        }
        self.update(|s| {
            if let Some(st) = s.stages.iter_mut().find(|x| x.id == id) {
                st.status = status.into();
                st.detail = detail;
            }
        });
    }

    fn cancelled(&self) -> bool {
        self.state.lock().unwrap().cancel
    }

    pub fn cancel(&self) {
        let pid = {
            let mut s = self.state.lock().unwrap();
            s.cancel = true;
            s.pid
        };
        if let Some(pid) = pid {
            kill_tree(pid);
        }
        self.changed.notify_all();
    }

    /// Wait until the build leaves `running` or `timeout` passes; returns the latest state.
    pub fn wait(&self, timeout: Duration) -> BuildState {
        let deadline = Instant::now() + timeout;
        let mut s = self.state.lock().unwrap();
        while s.status == "running" {
            let left = deadline.saturating_duration_since(Instant::now());
            if left.is_zero() {
                break;
            }
            s = self.changed.wait_timeout(s, left).unwrap().0;
        }
        s.clone()
    }
}

// ---------------------------------------------------------------- resolution

struct Plan {
    cfg: Value,
    project_index: Option<usize>,
    path: String,
    info: ProjectInfo,
    display_name: String,
    bundle_id: String,
    version: String,
    build: u64,
    auto_increment: bool,
    formats: Vec<String>,
    profile: String,
    install: String,
    icon: String,
    render_method: String,
    render_driver: String,
    debug_log: bool,
    in_place: bool,
    fast_rebuild: bool,
}

fn plan(req: &BuildRequest) -> Result<Plan, String> {
    let cfg = load_config()?;
    if str_of(&cfg, "distro").is_empty() {
        return Err("no WSL distro configured; finish Setup in GodotPod first".into());
    }
    if str_of(&cfg, "godotPath").is_empty() {
        return Err("no Godot editor configured; set it in GodotPod → Settings".into());
    }
    let path = req.project.trim().trim_end_matches(['\\', '/']).to_string();
    if !Path::new(&path).join("project.godot").is_file() {
        return Err(format!("no project.godot in {path}"));
    }
    let info = project::inspect_project(path.clone())?;
    if info.main_scene.is_none() {
        return Err("this project has no main scene (Project Settings → Application → Run → Main Scene); the game would quit on launch".into());
    }
    let projects = cfg.get("projects").and_then(Value::as_array).cloned().unwrap_or_default();
    let project_index = projects.iter().position(|p| norm_path(str_of(p, "path")) == norm_path(&path));
    let saved = project_index.map(|i| projects[i].clone()).unwrap_or(Value::Null);
    let slug: String = info.assembly_name.to_lowercase().chars().filter(char::is_ascii_alphanumeric).collect();
    let slug = if slug.is_empty() { "game".to_string() } else { slug };
    let pick = |key: &str, default: String| -> String {
        match str_of(&saved, key) {
            "" => default,
            v => v.to_string(),
        }
    };
    let display_name = req.display_name.clone().unwrap_or_else(|| pick("displayName", info.name.clone()));
    let bundle_id = req.bundle_id.clone().unwrap_or_else(|| {
        pick("bundleId", info.ios_preset.as_ref().and_then(|p| p.bundle_id.clone()).unwrap_or(format!("com.godotpod.{slug}")))
    });
    let version = req.version.clone().unwrap_or_else(|| pick("version", "1.0.0".into()));
    let build = req.build.unwrap_or_else(|| saved.get("build").and_then(Value::as_u64).unwrap_or(1));
    let project_install = pick("install", "ipa_only".into());
    let install = match req.install.as_deref().unwrap_or("none") {
        "none" => "none".to_string(),
        "project" => match project_install.as_str() {
            "ipa_only" => "none".to_string(),
            m => m.to_string(),
        },
        m @ ("ssh_deb" | "trollstore_ipa") => m.to_string(),
        "sideload" => {
            return Err("sideload installs need an interactive Apple ID sign-in; build with profile \"sideload\" here and install from the GodotPod app".into())
        }
        m => return Err(format!("unknown install method {m:?} (none, project, ssh_deb, trollstore_ipa)")),
    };
    if install == "sideload" {
        return Err("this project installs by Apple ID sideload, which needs the interactive GodotPod app; use install \"none\" to only build".into());
    }
    let profile = req.profile.clone().unwrap_or_else(|| if project_install == "sideload" { "sideload".into() } else { "jailbreak".into() });
    if profile != "jailbreak" && profile != "sideload" {
        return Err(format!("unknown profile {profile:?} (jailbreak, sideload)"));
    }
    let mut formats = req.formats.clone().unwrap_or_else(|| vec![if install == "ssh_deb" { "deb".into() } else { "ipa".into() }]);
    if install == "ssh_deb" && !formats.iter().any(|f| f == "deb") {
        formats.push("deb".into());
    }
    if install == "trollstore_ipa" && !formats.iter().any(|f| f == "ipa") {
        formats.push("ipa".into());
    }
    if let Some(f) = formats.iter().find(|f| *f != "deb" && *f != "ipa") {
        return Err(format!("unknown format {f:?} (deb, ipa)"));
    }
    if profile == "sideload" && formats.iter().any(|f| f == "deb") {
        return Err("the sideload profile builds an .ipa only".into());
    }
    let fast_rebuild = req.fast_rebuild.unwrap_or_else(|| cfg.get("fastRebuild").and_then(Value::as_bool).unwrap_or(false));
    Ok(Plan {
        auto_increment: saved.get("autoIncrement").and_then(Value::as_bool).unwrap_or(false),
        icon: pick("icon", info.icon.clone().unwrap_or_default()),
        render_method: pick("renderMethod", "mobile".into()),
        render_driver: pick("renderDriver", "metal".into()),
        debug_log: req.debug_log.unwrap_or_else(|| saved.get("debugLog").and_then(Value::as_bool).unwrap_or(false)),
        in_place: saved.get("buildInPlace").and_then(Value::as_bool).unwrap_or(false),
        cfg,
        project_index,
        path,
        info,
        display_name,
        bundle_id,
        version,
        build,
        formats,
        profile,
        install,
        fast_rebuild,
    })
}

// ---------------------------------------------------------------- running

/// Validate and start a build on a worker thread. `printer` receives every log line as it happens.
pub fn start(req: BuildRequest, printer: Option<Box<dyn Fn(&str) + Send + Sync>>) -> Result<Arc<Build>, String> {
    let plan = plan(&req)?;
    let state = BuildState {
        id: format!("b{}", now_ms()),
        project: plan.path.clone(),
        display_name: plan.display_name.clone(),
        bundle_id: plan.bundle_id.clone(),
        version: plan.version.clone(),
        build: plan.build,
        status: "running".into(),
        stages: STAGES.iter().map(|id| Stage { id, status: "pending".into(), detail: None }).collect(),
        artifacts: Vec::new(),
        error: None,
        started_ms: now_ms(),
        finished_ms: None,
        log: VecDeque::new(),
        pid: None,
        cancel: false,
    };
    let build = Arc::new(Build { state: Mutex::new(state), changed: Condvar::new(), printer });
    let worker = build.clone();
    thread::spawn(move || {
        let result = run(&worker, plan);
        let cancelled = worker.cancelled();
        if let Err(e) = &result {
            worker.log(format!("error: {e}"));
        }
        worker.update(|s| {
            s.finished_ms = Some(now_ms());
            s.pid = None;
            match result {
                Ok(()) => s.status = "succeeded".into(),
                Err(e) => {
                    s.status = if cancelled { "cancelled".into() } else { "failed".into() };
                    s.error = Some(if cancelled { "build cancelled".into() } else { e });
                    for st in s.stages.iter_mut().filter(|x| x.status == "running") {
                        st.status = "fail".into();
                    }
                }
            }
        });
    });
    Ok(build)
}

enum Flow {
    Continue,
    KillAfter(Duration),
}

/// Run a process to completion, feeding each decoded output line to `on_line`.
fn run_proc(b: &Build, mut cmd: Command, mut on_line: impl FnMut(&str) -> Flow) -> Result<i32, String> {
    if b.cancelled() {
        return Err("build cancelled".into());
    }
    cmd.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped());
    no_window(&mut cmd);
    let program = cmd.get_program().to_string_lossy().into_owned();
    let mut child = cmd.spawn().map_err(|e| format!("cannot start {program}: {e}"))?;
    b.update(|s| s.pid = Some(child.id()));
    let (tx, rx) = mpsc::channel::<String>();
    let mut readers = Vec::new();
    for stream in [child.stdout.take().map(|s| Box::new(s) as Box<dyn Read + Send>), child.stderr.take().map(|s| Box::new(s) as Box<dyn Read + Send>)]
        .into_iter()
        .flatten()
    {
        let tx = tx.clone();
        readers.push(thread::spawn(move || {
            let mut r = BufReader::new(stream);
            let mut buf = Vec::new();
            while r.read_until(b'\n', &mut buf).map(|n| n > 0).unwrap_or(false) {
                let s = String::from_utf8_lossy(&buf);
                let s = s.trim_end_matches(['\n', '\r']);
                let line = if s.contains('\0') { s.replace('\0', "") } else { s.to_string() };
                if tx.send(line).is_err() {
                    break;
                }
                buf.clear();
            }
        }));
    }
    drop(tx);
    let mut kill_at: Option<Instant> = None;
    loop {
        let wait = kill_at.map(|t| t.saturating_duration_since(Instant::now())).unwrap_or(Duration::from_millis(500));
        match rx.recv_timeout(wait) {
            Ok(line) => {
                if let Flow::KillAfter(d) = on_line(&line) {
                    kill_at.get_or_insert(Instant::now() + d);
                }
            }
            Err(mpsc::RecvTimeoutError::Disconnected) => break,
            Err(mpsc::RecvTimeoutError::Timeout) => {}
        }
        if kill_at.is_some_and(|t| Instant::now() >= t) {
            kill_tree(child.id());
            kill_at = None;
        }
        if b.cancelled() {
            kill_tree(child.id());
        }
    }
    for r in readers {
        let _ = r.join();
    }
    let status = child.wait().map_err(|e| e.to_string())?;
    b.update(|s| s.pid = None);
    if b.cancelled() {
        return Err("build cancelled".into());
    }
    Ok(status.code().unwrap_or(-1))
}

fn run(b: &Build, plan: Plan) -> Result<(), String> {
    let distro = str_of(&plan.cfg, "distro").to_string();
    let godot = str_of(&plan.cfg, "godotPath").to_string();
    let godot_version = match str_of(&plan.cfg, "godotVersion") {
        "" => "4.7.2".to_string(),
        v => v.to_string(),
    };
    let res = pipeline_dir()?;
    let res_s = crate::plain(res.clone());
    b.log(format!(
        "GodotPod headless build: {} ({}) {} ({}), {}, formats {}, install {}",
        plan.display_name,
        plan.bundle_id,
        plan.version,
        plan.build,
        if plan.info.is_csharp { "C#" } else { "GDScript" },
        plan.formats.join(","),
        plan.install
    ));
    if !plan.info.etc2_astc {
        b.log("warning: ETC2/ASTC texture import is off (rendering/textures/vram_compression/import_etc2_astc); iOS textures may be missing");
    }

    // 1. Export PCK on Windows with Godot headless.
    b.stage("export", "running", None);
    if !plan.info.godotpod_preset {
        project::ensure_ios_preset(
            plan.path.clone(),
            PresetOptions {
                assembly_name: plan.info.assembly_name.clone(),
                bundle_id: plan.bundle_id.clone(),
                version: plan.version.clone(),
                build: plan.build as u32,
            },
        )
        .map_err(|e| format!("could not add the iOS export preset: {e}"))?;
        b.log("Added \"GodotPod iOS\" preset to export_presets.cfg (backup: export_presets.cfg.bak)");
    }
    let ios_dir = Path::new(&plan.path).join("build").join("ios");
    let out_dir = ios_dir.join("godotpod");
    fs::create_dir_all(&out_dir).map_err(|e| format!("{}: {e}", out_dir.display()))?;
    let pck = ios_dir.join(format!("{}.pck", plan.info.assembly_name));
    let t0 = SystemTime::now();
    let mut cmd = Command::new(&godot);
    cmd.args(["--headless", "--path", &plan.path, "--export-pack", EXPORT_PRESET]).arg(&pck).current_dir(&plan.path);
    let mut savepack_done = false;
    let code = run_proc(b, cmd, |line| {
        b.log(format!("[export] {line}"));
        if !savepack_done && line.to_lowercase().contains("savepack") && line.contains("DONE") {
            savepack_done = true;
            return Flow::KillAfter(KILL_AFTER_SAVEPACK);
        }
        Flow::Continue
    })?;
    let meta = fs::metadata(&pck).ok();
    let fresh = meta
        .as_ref()
        .and_then(|m| m.modified().ok())
        .is_some_and(|m| m + Duration::from_secs(2) >= t0);
    if !fresh || (code != 0 && !savepack_done) {
        let msg = format!("Godot did not export {} (exit {code})", pck.display());
        b.stage("export", "fail", Some(msg.clone()));
        return Err(msg);
    }
    let pck_mb = meta.map(|m| m.len() as f64 / 1_048_576.0).unwrap_or(0.0);
    b.stage("export", "done", Some(format!("{pck_mb:.1} MB")));

    // 2. WSL build: sync → aot → link → assemble → sign → package.
    let pck_s = crate::plain(pck.clone());
    let out_s = crate::plain(out_dir.clone());
    let mut args: Vec<String> = vec![
        "-d".into(),
        distro.clone(),
        "-e".into(),
        "bash".into(),
        format!("{}/build-ios.sh", to_wsl(&res_s)),
    ];
    for (k, v) in [
        ("--project", to_wsl(&plan.path)),
        ("--pck", to_wsl(&pck_s)),
        ("--out", to_wsl(&out_s)),
        ("--name", plan.info.assembly_name.clone()),
        ("--display-name", plan.display_name.clone()),
        ("--bundle-id", plan.bundle_id.clone()),
        ("--version", plan.version.clone()),
        ("--build", plan.build.to_string()),
        ("--godot-version", godot_version),
        ("--formats", plan.formats.join(",")),
        ("--profile", plan.profile.clone()),
        ("--render-method", plan.render_method.clone()),
        ("--render-driver", plan.render_driver.clone()),
    ] {
        args.push(k.into());
        args.push(v);
    }
    if !plan.icon.is_empty() {
        args.push("--icon".into());
        args.push(to_wsl(&plan.icon));
    }
    if plan.fast_rebuild {
        args.push("--skip-aot".into());
    }
    if plan.debug_log {
        args.push("--debug-log".into());
    }
    if plan.in_place {
        args.push("--in-place".into());
    }
    let mut cmd = Command::new("wsl.exe");
    cmd.args(&args);
    let mut artifacts: Vec<Artifact> = Vec::new();
    let mut binary = String::new();
    let mut script_error = String::new();
    let mut current = String::new();
    let code = run_proc(b, cmd, |line| {
        let Some(ev) = line.strip_prefix("@@").and_then(|j| serde_json::from_str::<Value>(j).ok()) else {
            b.log(line);
            return Flow::Continue;
        };
        match str_of(&ev, "type") {
            "stage" => {
                let id = str_of(&ev, "id");
                if let Some(id) = STAGES.iter().find(|s| **s == id) {
                    let status = match str_of(&ev, "status") {
                        "start" => "running",
                        s => s,
                    };
                    if status == "running" {
                        current = id.to_string();
                    }
                    let detail = ev.get("detail").and_then(Value::as_str).map(str::to_string);
                    b.stage(id, status, detail);
                }
            }
            "artifact" => artifacts.push(Artifact {
                kind: str_of(&ev, "kind").into(),
                profile: str_of(&ev, "profile").into(),
                path: from_wsl(str_of(&ev, "path"), &distro),
                size: ev.get("size").and_then(Value::as_u64).unwrap_or(0),
            }),
            "binary" => binary = str_of(&ev, "path").into(),
            "error" => script_error = str_of(&ev, "message").into(),
            "progress" => {}
            _ => b.log(line),
        }
        Flow::Continue
    })?;
    if code != 0 {
        let msg = if script_error.is_empty() { format!("build-ios.sh failed (exit {code})") } else { script_error };
        if !current.is_empty() {
            b.stage(STAGES.iter().find(|s| **s == current).unwrap(), "fail", Some(msg.clone()));
        }
        return Err(msg);
    }
    for a in &artifacts {
        b.log(format!("artifact {} ({}): {} ({} bytes)", a.kind, a.profile, a.path, a.size));
    }
    b.update(|s| s.artifacts = artifacts.clone());

    // Same bookkeeping as the Build screen, for projects added to GodotPod.
    if let Some(i) = plan.project_index {
        let mut cfg = load_config().unwrap_or(plan.cfg.clone());
        if let Some(p) = cfg.get_mut("projects").and_then(|v| v.get_mut(i)).filter(|p| norm_path(str_of(p, "path")) == norm_path(&plan.path)) {
            let built_at = now_ms();
            p["artifacts"] = json!(artifacts
                .iter()
                .map(|a| json!({ "kind": a.kind, "path": a.path, "size": a.size, "profile": a.profile, "builtAt": built_at }))
                .collect::<Vec<_>>());
            if !binary.is_empty() {
                p["binary"] = json!(binary);
            }
            if plan.auto_increment {
                p["build"] = json!(plan.build + 1);
            }
            if let Err(e) = save_config(&cfg) {
                b.log(format!("warning: could not update the GodotPod config: {e}"));
            }
        }
    }

    // 3. Install + launch.
    if plan.install == "none" {
        b.stage("install", "skip", Some("build only".into()));
        return Ok(());
    }
    let (cmd_name, kind) = if plan.install == "ssh_deb" { ("install-deb", "deb") } else { ("install-ipa", "ipa") };
    let art = artifacts.iter().find(|a| a.kind == kind).ok_or("the build produced no installable artifact")?;
    b.stage("install", "running", None);
    let transport = plan.cfg.get("transport").cloned().unwrap_or(Value::Null);
    let mut transport_args: Vec<String> = Vec::new();
    if str_of(&transport, "mode") == "tcp" {
        transport_args.extend(["--host".into(), str_of(&transport, "host").into(), "--port".into()]);
        transport_args.push(transport.get("port").and_then(Value::as_u64).unwrap_or(2222).to_string());
    } else if !str_of(&transport, "udid").is_empty() {
        transport_args.extend(["--udid".into(), str_of(&transport, "udid").into()]);
    }
    let device_py = res.join("device.py");
    for step in [vec![cmd_name.to_string(), art.path.clone()], vec!["launch".to_string(), plan.bundle_id.clone()]] {
        let mut cmd = Command::new("uv");
        cmd.args(["run", "--no-project", "--with", "paramiko"])
            .arg(&device_py)
            .args(&transport_args)
            .args(&step)
            .current_dir(&res)
            .env("GODOTPOD_SSH_PASSWORD", ssh_password());
        let mut err = String::new();
        let code = run_proc(b, cmd, |line| {
            match line.strip_prefix("@@").and_then(|j| serde_json::from_str::<Value>(j).ok()) {
                Some(ev) if str_of(&ev, "type") == "error" => err = str_of(&ev, "message").into(),
                Some(ev) if str_of(&ev, "type") == "progress" => {}
                _ => b.log(format!("[install] {line}")),
            }
            Flow::Continue
        })?;
        if code != 0 {
            let msg = if err.is_empty() { format!("device.py {} failed (exit {code})", step[0]) } else { err };
            b.stage("install", "fail", Some(msg.clone()));
            return Err(msg);
        }
    }
    b.stage("install", "done", Some("launched".into()));
    Ok(())
}

// ---------------------------------------------------------------- CLI

pub fn parse_build_args(args: &[String]) -> Result<BuildRequest, String> {
    let mut req = BuildRequest::default();
    let mut it = args.iter();
    while let Some(a) = it.next() {
        let mut val = |name: &str| it.next().cloned().ok_or(format!("{name} needs a value"));
        match a.as_str() {
            "--project" => req.project = val(a)?,
            "--display-name" => req.display_name = Some(val(a)?),
            "--bundle-id" => req.bundle_id = Some(val(a)?),
            "--version" => req.version = Some(val(a)?),
            "--build" => req.build = Some(val(a)?.parse().map_err(|_| "--build must be a number")?),
            "--formats" => req.formats = Some(val(a)?.split(',').map(str::trim).filter(|s| !s.is_empty()).map(str::to_string).collect()),
            "--profile" => req.profile = Some(val(a)?),
            "--install" => req.install = Some(val(a)?),
            "--fast" => req.fast_rebuild = Some(true),
            "--debug-log" => req.debug_log = Some(true),
            s if !s.starts_with("--") && req.project.is_empty() => req.project = s.to_string(),
            s => return Err(format!("unknown argument {s}")),
        }
    }
    if req.project.is_empty() {
        return Err("missing project folder".into());
    }
    Ok(req)
}

pub const BUILD_USAGE: &str = "usage: GodotPod build <project-folder> [--install none|project|ssh_deb|trollstore_ipa] [--formats ipa,deb]
       [--profile jailbreak|sideload] [--display-name S] [--bundle-id ID] [--version X.Y.Z] [--build N]
       [--fast] [--debug-log] [--json]";

/// `GodotPod build ...`: stream the log, print the result, exit 0 on success.
pub fn cli_build(args: &[String]) -> i32 {
    let json_out = args.iter().any(|a| a == "--json");
    let rest: Vec<String> = args.iter().filter(|a| *a != "--json").cloned().collect();
    let req = match parse_build_args(&rest) {
        Ok(r) => r,
        Err(e) => {
            eprintln!("error: {e}\n{BUILD_USAGE}");
            return 2;
        }
    };
    let printer: Box<dyn Fn(&str) + Send + Sync> = Box::new(|l| println!("{l}"));
    let build = match start(req, Some(printer)) {
        Ok(b) => b,
        Err(e) => {
            eprintln!("error: {e}");
            return 1;
        }
    };
    let s = loop {
        let s = build.wait(Duration::from_secs(3600));
        if s.status != "running" {
            break s;
        }
    };
    if json_out {
        println!("{}", serde_json::to_string(&s).unwrap_or_default());
    } else if s.status == "succeeded" {
        for a in &s.artifacts {
            println!("built {}: {}", a.kind, a.path);
        }
    } else {
        eprintln!("{}: {}", s.status, s.error.as_deref().unwrap_or(""));
    }
    if s.status == "succeeded" { 0 } else { 1 }
}
