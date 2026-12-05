//! Child-process runner: streams stdout/stderr lines and idle partial prompts as `task-line`
//! events, and reports completion as `task-exit`. `cancel_task` kills the process tree.
use std::collections::HashMap;
use std::process::Stdio;
use std::sync::Mutex;
use std::time::Duration;

use serde::Serialize;
use tauri::{AppHandle, Emitter, State};
use tokio::io::{AsyncBufReadExt, AsyncRead, BufReader};
use tokio::process::Command;

#[cfg(windows)]
pub const CREATE_NO_WINDOW: u32 = 0x0800_0000;

#[derive(Default)]
pub struct Tasks(Mutex<HashMap<String, TaskEntry>>);

#[derive(Default)]
struct TaskEntry {
    pid: u32,
    stdin: Option<std::sync::Arc<tokio::sync::Mutex<tokio::process::ChildStdin>>>,
}

#[derive(Clone, Serialize)]
struct LinePayload<'a> {
    id: &'a str,
    stream: &'static str,
    line: String,
    partial: bool,
}

#[derive(Clone, Serialize)]
struct ExitPayload {
    id: String,
    code: Option<i32>,
}

/// Apply platform flags so no console window flashes for spawned children.
pub fn no_window(cmd: &mut Command) {
    #[cfg(windows)]
    cmd.creation_flags(CREATE_NO_WINDOW);
    #[cfg(not(windows))]
    let _ = cmd;
}

/// Decode one raw line: WSL tools sometimes emit UTF-16 (NUL-interleaved) text, and
/// Windows tools end lines with CR.
fn decode(buf: &[u8]) -> String {
    let s = String::from_utf8_lossy(buf);
    let s = s.trim_end_matches(['\n', '\r']);
    if s.contains('\0') {
        s.replace('\0', "")
    } else {
        s.to_string()
    }
}

/// Stream `reader` as lines. With `interactive` (stdin piped), a line left unterminated for
/// 250 ms is flushed as `partial` so prompts like `Enter password: ` reach the UI; other tasks
/// keep whole lines, so slow writers never get split mid-line.
async fn pump<R: AsyncRead + Unpin>(app: AppHandle, id: String, stream: &'static str, reader: R, interactive: bool) {
    let mut reader = BufReader::new(reader);
    let mut buf = Vec::with_capacity(256);
    loop {
        let read = reader.read_until(b'\n', &mut buf);
        // `read_until` is cancel safe: bytes read before the timeout stay in `buf`.
        let res = if interactive { tokio::time::timeout(Duration::from_millis(250), read).await } else { Ok(read.await) };
        match res {
            Ok(Ok(0)) | Ok(Err(_)) => break,
            Ok(Ok(_)) => {
                let line = decode(&buf);
                buf.clear();
                let _ = app.emit("task-line", LinePayload { id: &id, stream, line, partial: false });
            }
            Err(_) if !buf.is_empty() => {
                let line = decode(&buf);
                buf.clear();
                let _ = app.emit("task-line", LinePayload { id: &id, stream, line, partial: true });
            }
            Err(_) => {}
        }
    }
    if !buf.is_empty() {
        let line = decode(&buf);
        let _ = app.emit("task-line", LinePayload { id: &id, stream, line, partial: true });
    }
}

#[tauri::command]
pub async fn run_task(
    app: AppHandle,
    tasks: State<'_, Tasks>,
    id: String,
    program: String,
    args: Vec<String>,
    cwd: Option<String>,
    env: Option<HashMap<String, String>>,
    stdin: Option<bool>,
) -> Result<u32, String> {
    if tasks.0.lock().unwrap().contains_key(&id) {
        return Err(format!("task '{id}' is already running"));
    }
    let interactive = stdin.unwrap_or(false);
    let mut cmd = Command::new(&program);
    cmd.args(&args)
        .stdin(if interactive { Stdio::piped() } else { Stdio::null() })
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .env("WSL_UTF8", "1")
        .env("PYTHONUNBUFFERED", "1")
        .env("PYTHONIOENCODING", "utf-8")
        .kill_on_drop(false);
    if let Some(dir) = cwd.filter(|d| !d.is_empty()) {
        cmd.current_dir(dir);
    }
    if let Some(vars) = env {
        cmd.envs(vars);
    }
    no_window(&mut cmd);
    let mut child = cmd.spawn().map_err(|e| format!("failed to start '{program}': {e}"))?;
    let pid = child.id().unwrap_or(0);
    let input = child.stdin.take().map(|s| std::sync::Arc::new(tokio::sync::Mutex::new(s)));
    tasks.0.lock().unwrap().insert(id.clone(), TaskEntry { pid, stdin: input });
    let out = child.stdout.take().map(|s| tauri::async_runtime::spawn(pump(app.clone(), id.clone(), "stdout", s, interactive)));
    let err = child.stderr.take().map(|s| tauri::async_runtime::spawn(pump(app.clone(), id.clone(), "stderr", s, interactive)));
    let app2 = app.clone();
    tauri::async_runtime::spawn(async move {
        let code = child.wait().await.ok().and_then(|s| s.code());
        for h in [out, err].into_iter().flatten() {
            let _ = tokio::time::timeout(Duration::from_secs(2), h).await;
        }
        use tauri::Manager;
        app2.state::<Tasks>().0.lock().unwrap().remove(&id);
        let _ = app2.emit("task-exit", ExitPayload { id, code });
    });
    Ok(pid)
}

#[tauri::command]
pub async fn cancel_task(tasks: State<'_, Tasks>, id: String) -> Result<bool, String> {
    let pid = match tasks.0.lock().unwrap().get(&id).map(|e| e.pid) {
        Some(p) if p != 0 => p,
        _ => return Ok(false),
    };
    kill_tree(pid).await;
    Ok(true)
}

#[tauri::command]
pub async fn write_task_stdin(tasks: State<'_, Tasks>, id: String, data: String) -> Result<(), String> {
    let handle = tasks
        .0
        .lock()
        .unwrap()
        .get(&id)
        .and_then(|entry| entry.stdin.clone())
        .ok_or_else(|| format!("task '{id}' has no open stdin"))?;
    use tokio::io::AsyncWriteExt;
    let mut stdin = handle.lock().await;
    stdin.write_all(data.as_bytes()).await.map_err(|e| e.to_string())?;
    stdin.flush().await.map_err(|e| e.to_string())
}

#[cfg(windows)]
async fn kill_tree(pid: u32) {
    let mut cmd = Command::new("taskkill");
    cmd.args(["/PID", &pid.to_string(), "/T", "/F"])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    no_window(&mut cmd);
    let _ = cmd.status().await;
}

#[cfg(not(windows))]
async fn kill_tree(pid: u32) {
    let _ = Command::new("pkill")
        .args(["-TERM", "-P", &pid.to_string()])
        .status()
        .await;
    let _ = Command::new("kill").args(["-9", &pid.to_string()]).status().await;
}
