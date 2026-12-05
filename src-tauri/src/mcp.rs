//! `GodotPod mcp`: a Model Context Protocol server on stdio (newline-delimited JSON-RPC 2.0) so
//! coding agents can inspect Godot projects and build/install them for iOS through GodotPod.

use std::collections::HashMap;
use std::io::{BufRead, Write};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::Duration;

use serde_json::{json, Value};

use crate::headless::{self, Build, BuildRequest, BuildState};

const PROTOCOL: &str = "2025-06-18";
/// Long builds are polled: one call never blocks longer than this, so client tool timeouts don't hit.
const MAX_WAIT_SECS: u64 = 240;
const DEFAULT_WAIT_SECS: u64 = 50;

const INSTRUCTIONS: &str = "GodotPod builds Godot 4 projects (C# or GDScript) for iOS on Windows through WSL and can install them on a jailbroken/TrollStore iPhone. \
Start with godotpod_status. godotpod_build exports the .pck, compiles and packages an .ipa (or rootless .deb); it returns within wait_seconds with status running/succeeded/failed. \
While running, call godotpod_build_status with the build_id until it finishes. Artifacts are Windows paths in <project>\\build\\ios\\godotpod.";

struct Server {
    out: Mutex<std::io::Stdout>,
    builds: Mutex<HashMap<String, Arc<Build>>>,
}

impl Server {
    fn send(&self, msg: Value) {
        let mut out = self.out.lock().unwrap();
        let _ = writeln!(out, "{msg}");
        let _ = out.flush();
    }
}

pub fn serve() -> i32 {
    let server = Arc::new(Server { out: Mutex::new(std::io::stdout()), builds: Mutex::new(HashMap::new()) });
    let stdin = std::io::stdin();
    for line in stdin.lock().lines() {
        let Ok(line) = line else { break };
        if line.trim().is_empty() {
            continue;
        }
        let msg: Value = match serde_json::from_str(&line) {
            Ok(v) => v,
            Err(e) => {
                server.send(json!({ "jsonrpc": "2.0", "id": null, "error": { "code": -32700, "message": format!("parse error: {e}") } }));
                continue;
            }
        };
        let Some(id) = msg.get("id").cloned() else { continue }; // notifications need no reply
        let method = msg.get("method").and_then(Value::as_str).unwrap_or("").to_string();
        let params = msg.get("params").cloned().unwrap_or(Value::Null);
        match method.as_str() {
            "initialize" => {
                let version = params.get("protocolVersion").and_then(Value::as_str).unwrap_or(PROTOCOL);
                server.send(json!({ "jsonrpc": "2.0", "id": id, "result": {
                    "protocolVersion": version,
                    "capabilities": { "tools": {} },
                    "serverInfo": { "name": "godotpod", "version": env!("CARGO_PKG_VERSION") },
                    "instructions": INSTRUCTIONS,
                }}));
            }
            "ping" => server.send(json!({ "jsonrpc": "2.0", "id": id, "result": {} })),
            "tools/list" => server.send(json!({ "jsonrpc": "2.0", "id": id, "result": { "tools": tools() } })),
            "tools/call" => {
                // Each call on its own thread: a long build wait must not block cancel/status calls.
                let server = server.clone();
                thread::spawn(move || {
                    let name = params.get("name").and_then(Value::as_str).unwrap_or("").to_string();
                    let args = params.get("arguments").cloned().unwrap_or(json!({}));
                    let result = match call(&server, &name, &args) {
                        Ok(v) => json!({
                            "content": [{ "type": "text", "text": serde_json::to_string_pretty(&v).unwrap_or_default() }],
                            "structuredContent": v,
                            "isError": v.get("status").and_then(Value::as_str).is_some_and(|s| s == "failed" || s == "cancelled"),
                        }),
                        Err(e) => json!({ "content": [{ "type": "text", "text": e }], "isError": true }),
                    };
                    server.send(json!({ "jsonrpc": "2.0", "id": id, "result": result }));
                });
            }
            _ => server.send(json!({ "jsonrpc": "2.0", "id": id, "error": { "code": -32601, "message": format!("method not found: {method}") } })),
        }
    }
    // stdin closed: the client is gone; running builds stop with the process.
    for b in server.builds.lock().unwrap().values() {
        b.cancel();
    }
    0
}

fn tools() -> Value {
    let wait = json!({ "type": "integer", "minimum": 0, "maximum": MAX_WAIT_SECS, "description": format!("Seconds to wait for the build to finish before returning (default {DEFAULT_WAIT_SECS}). Poll godotpod_build_status while it is running.") });
    json!([
        {
            "name": "godotpod_status",
            "description": "GodotPod setup (WSL distro, Godot editor and version, device transport) and the Godot projects added to GodotPod with their iOS settings and last artifacts.",
            "inputSchema": { "type": "object", "properties": {} },
            "annotations": { "readOnlyHint": true },
        },
        {
            "name": "godotpod_inspect_project",
            "description": "Read a Godot project folder: name, assembly, C# or GDScript, renderer, main scene, ETC2/ASTC import, export presets, and what blocks an iOS build.",
            "inputSchema": { "type": "object", "required": ["project_path"], "properties": {
                "project_path": { "type": "string", "description": "Windows path of the folder containing project.godot." },
            }},
            "annotations": { "readOnlyHint": true },
        },
        {
            "name": "godotpod_build",
            "description": "Build a Godot 4 project (C# or GDScript) for iOS: Godot exports the .pck, WSL compiles C# with NativeAOT, links the Godot iOS engine, signs and packages an .ipa or rootless .deb, and optionally installs and launches it on the iPhone. Settings come from the project's GodotPod settings (or defaults); arguments override them. Adds a \"GodotPod iOS\" export preset to the project if it has none.",
            "inputSchema": { "type": "object", "required": ["project_path"], "properties": {
                "project_path": { "type": "string", "description": "Windows path of the folder containing project.godot." },
                "install": { "type": "string", "enum": ["none", "project", "ssh_deb", "trollstore_ipa"], "description": "none (default): only build. project: the install method set in GodotPod. ssh_deb: dpkg over SSH (jailbreak). trollstore_ipa: TrollStore." },
                "formats": { "type": "array", "items": { "type": "string", "enum": ["ipa", "deb"] }, "description": "Packages to produce (default: ipa, or deb for ssh_deb)." },
                "profile": { "type": "string", "enum": ["jailbreak", "sideload"], "description": "Signing profile: jailbreak (default) or sideload (.ipa with only public entitlements, for re-signing with a free Apple ID in the GodotPod app)." },
                "display_name": { "type": "string" },
                "bundle_id": { "type": "string", "description": "Reverse-DNS id, e.g. com.studio.game." },
                "version": { "type": "string", "description": "CFBundleShortVersionString, e.g. 1.0.0." },
                "build_number": { "type": "integer", "minimum": 1 },
                "fast_rebuild": { "type": "boolean", "description": "Reuse the previous C# NativeAOT library (only assets/scenes changed)." },
                "debug_log": { "type": "boolean", "description": "Run Godot with --verbose and write /var/mobile/Documents/<name>-godot.log on the device." },
                "wait_seconds": wait,
            }},
        },
        {
            "name": "godotpod_build_status",
            "description": "Stages, artifacts, error and recent log of a build started with godotpod_build; waits up to wait_seconds for it to finish.",
            "inputSchema": { "type": "object", "required": ["build_id"], "properties": {
                "build_id": { "type": "string" },
                "wait_seconds": wait,
                "log_lines": { "type": "integer", "minimum": 0, "maximum": 600, "description": "Recent log lines to include (default 40)." },
            }},
        },
        {
            "name": "godotpod_cancel_build",
            "description": "Cancel a running build.",
            "inputSchema": { "type": "object", "required": ["build_id"], "properties": { "build_id": { "type": "string" } } },
        },
    ])
}

fn arg_str(args: &Value, key: &str) -> Option<String> {
    args.get(key).and_then(Value::as_str).map(str::to_string).filter(|s| !s.is_empty())
}

fn wait_of(args: &Value) -> Duration {
    Duration::from_secs(args.get("wait_seconds").and_then(Value::as_u64).unwrap_or(DEFAULT_WAIT_SECS).min(MAX_WAIT_SECS))
}

fn report(s: &BuildState, log_lines: usize) -> Value {
    let mut v = serde_json::to_value(s).unwrap_or(Value::Null);
    v["buildId"] = json!(s.id);
    v["log"] = json!(s.log_tail(log_lines));
    if s.status == "running" {
        v["next"] = json!(format!("still running; call godotpod_build_status with build_id {}", s.id));
    }
    v
}

fn call(server: &Server, name: &str, args: &Value) -> Result<Value, String> {
    match name {
        "godotpod_status" => {
            let cfg = headless::load_config()?;
            let projects: Vec<Value> = cfg
                .get("projects")
                .and_then(Value::as_array)
                .map(|ps| {
                    ps.iter()
                        .map(|p| {
                            json!({
                                "path": p.get("path"), "displayName": p.get("displayName"), "bundleId": p.get("bundleId"),
                                "version": p.get("version"), "build": p.get("build"), "install": p.get("install"),
                                "artifacts": p.get("artifacts"),
                            })
                        })
                        .collect()
                })
                .unwrap_or_default();
            Ok(json!({
                "distro": cfg.get("distro"),
                "godotPath": cfg.get("godotPath"),
                "godotVersion": cfg.get("godotVersion"),
                "transport": cfg.get("transport"),
                "pipeline": headless::pipeline_dir().map(crate::plain).unwrap_or_else(|e| format!("missing: {e}")),
                "projects": projects,
                "configFile": headless::config_path().map(crate::plain).unwrap_or_default(),
            }))
        }
        "godotpod_inspect_project" => {
            let path = arg_str(args, "project_path").ok_or("project_path is required")?;
            let info = crate::project::inspect_project(path)?;
            let mut blockers = Vec::new();
            let mut warnings = Vec::new();
            if info.main_scene.is_none() {
                blockers.push("no main scene (application/run/main_scene)");
            }
            if !info.etc2_astc {
                warnings.push("ETC2/ASTC texture import is off (rendering/textures/vram_compression/import_etc2_astc=true is needed for iOS)");
            }
            if !info.godotpod_preset {
                warnings.push("no \"GodotPod iOS\" export preset; godotpod_build adds one");
            }
            let mut v = serde_json::to_value(&info).map_err(|e| e.to_string())?;
            v["blockers"] = json!(blockers);
            v["warnings"] = json!(warnings);
            Ok(v)
        }
        "godotpod_build" => {
            let req = BuildRequest {
                project: arg_str(args, "project_path").ok_or("project_path is required")?,
                display_name: arg_str(args, "display_name"),
                bundle_id: arg_str(args, "bundle_id"),
                version: arg_str(args, "version"),
                build: args.get("build_number").and_then(Value::as_u64),
                formats: args.get("formats").and_then(Value::as_array).map(|a| a.iter().filter_map(Value::as_str).map(str::to_string).collect()),
                profile: arg_str(args, "profile"),
                install: arg_str(args, "install"),
                fast_rebuild: args.get("fast_rebuild").and_then(Value::as_bool),
                debug_log: args.get("debug_log").and_then(Value::as_bool),
            };
            {
                let builds = server.builds.lock().unwrap();
                let key = req.project.trim_end_matches(['\\', '/']).to_lowercase();
                if let Some(b) = builds.values().find(|b| {
                    let s = b.state.lock().unwrap();
                    s.status == "running" && s.project.to_lowercase() == key
                }) {
                    let id = b.state.lock().unwrap().id.clone();
                    return Err(format!("a build of this project is already running (build_id {id})"));
                }
            }
            let build = headless::start(req, None)?;
            let id = build.state.lock().unwrap().id.clone();
            server.builds.lock().unwrap().insert(id, build.clone());
            Ok(report(&build.wait(wait_of(args)), 40))
        }
        "godotpod_build_status" => {
            let id = arg_str(args, "build_id").ok_or("build_id is required")?;
            let build = server.builds.lock().unwrap().get(&id).cloned().ok_or(format!("no build {id} in this session"))?;
            let lines = args.get("log_lines").and_then(Value::as_u64).unwrap_or(40).min(600) as usize;
            Ok(report(&build.wait(wait_of(args)), lines))
        }
        "godotpod_cancel_build" => {
            let id = arg_str(args, "build_id").ok_or("build_id is required")?;
            let build = server.builds.lock().unwrap().get(&id).cloned().ok_or(format!("no build {id} in this session"))?;
            build.cancel();
            Ok(report(&build.wait(Duration::from_secs(15)), 20))
        }
        _ => Err(format!("unknown tool {name}")),
    }
}
