//! Godot project inspection and the few safe edits GodotPod makes to it
//! (iOS export preset, ETC2/ASTC import flag). Every edit writes a `.bak` first.

use std::fs;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

pub const PRESET_NAME: &str = "GodotPod iOS";
const ETC2_KEY: &str = "textures/vram_compression/import_etc2_astc";

/// Minimal parser for Godot's ConfigFile format: `[section]` headers and `key=value`
/// entries, where values may continue over several lines (arrays, dictionaries).
struct Cfg {
    entries: Vec<(String, String, String)>,
}

impl Cfg {
    fn parse(text: &str) -> Self {
        let mut entries: Vec<(String, String, String)> = Vec::new();
        let mut section = String::new();
        for raw in text.lines() {
            let line = raw.trim();
            if line.is_empty() || line.starts_with(';') {
                continue;
            }
            if line.starts_with('[') && line.ends_with(']') {
                section = line[1..line.len() - 1].to_string();
                continue;
            }
            match split_key(line) {
                Some((k, v)) => entries.push((section.clone(), k.to_string(), v.to_string())),
                None => {
                    if let Some(last) = entries.last_mut() {
                        last.2.push('\n');
                        last.2.push_str(line);
                    }
                }
            }
        }
        Cfg { entries }
    }

    fn get(&self, section: &str, key: &str) -> Option<&str> {
        self.entries
            .iter()
            .find(|(s, k, _)| s == section && k == key)
            .map(|(_, _, v)| v.as_str())
    }

    fn sections(&self) -> Vec<&str> {
        let mut out: Vec<&str> = Vec::new();
        for (s, _, _) in &self.entries {
            if out.last() != Some(&s.as_str()) && !out.contains(&s.as_str()) {
                out.push(s);
            }
        }
        out
    }
}

fn split_key(line: &str) -> Option<(&str, &str)> {
    let eq = line.find('=')?;
    let key = &line[..eq];
    let valid = !key.is_empty()
        && key
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '/' | '.' | '-'));
    valid.then(|| (key, &line[eq + 1..]))
}

fn unquote(v: &str) -> String {
    let v = v.trim();
    if v.len() >= 2 && v.starts_with('"') && v.ends_with('"') {
        v[1..v.len() - 1].replace("\\\"", "\"")
    } else {
        v.to_string()
    }
}

/// `PackedStringArray("4.7", "C#", "Forward Plus")` -> ["4.7", "C#", "Forward Plus"]
fn string_array(v: &str) -> Vec<String> {
    let inner = match (v.find('('), v.rfind(')')) {
        (Some(a), Some(b)) if b > a => &v[a + 1..b],
        _ => return Vec::new(),
    };
    inner
        .split(',')
        .map(unquote)
        .filter(|s| !s.is_empty())
        .collect()
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct PresetInfo {
    pub index: u32,
    pub name: String,
    pub platform: String,
    pub export_path: String,
    pub bundle_id: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectInfo {
    pub path: String,
    pub name: String,
    pub assembly_name: String,
    pub features: Vec<String>,
    pub godot_version: Option<String>,
    pub renderer: Option<String>,
    pub is_csharp: bool,
    pub csproj: Option<String>,
    pub etc2_astc: bool,
    pub icon: Option<String>,
    pub main_scene: Option<String>,
    pub presets: Vec<PresetInfo>,
    pub ios_preset: Option<PresetInfo>,
    pub godotpod_preset: bool,
}

fn project_file(dir: &Path) -> PathBuf {
    dir.join("project.godot")
}

fn read_presets(dir: &Path) -> Vec<PresetInfo> {
    let Ok(text) = fs::read_to_string(dir.join("export_presets.cfg")) else {
        return Vec::new();
    };
    let cfg = Cfg::parse(&text);
    cfg.sections()
        .into_iter()
        .filter_map(|s| {
            let idx: u32 = s.strip_prefix("preset.")?.parse().ok()?;
            Some(PresetInfo {
                index: idx,
                name: unquote(cfg.get(s, "name").unwrap_or("")),
                platform: unquote(cfg.get(s, "platform").unwrap_or("")),
                export_path: unquote(cfg.get(s, "export_path").unwrap_or("")),
                bundle_id: cfg
                    .get(&format!("{s}.options"), "application/bundle_identifier")
                    .map(unquote),
            })
        })
        .collect()
}

fn res_to_abs(dir: &Path, res: &str) -> String {
    match res.strip_prefix("res://") {
        Some(rel) => dir.join(rel.replace('/', std::path::MAIN_SEPARATOR_STR)).to_string_lossy().into_owned(),
        None => res.to_string(),
    }
}

fn find_csproj(dir: &Path) -> Option<String> {
    fs::read_dir(dir)
        .ok()?
        .filter_map(|e| e.ok())
        .map(|e| e.path())
        .find(|p| p.extension().is_some_and(|x| x.eq_ignore_ascii_case("csproj")))
        .and_then(|p| p.file_stem().map(|s| s.to_string_lossy().into_owned()))
}

#[tauri::command]
pub fn inspect_project(path: String) -> Result<ProjectInfo, String> {
    let dir = PathBuf::from(&path);
    let text = fs::read_to_string(project_file(&dir))
        .map_err(|e| format!("{path} is not a Godot project (project.godot: {e})"))?;
    let cfg = Cfg::parse(&text);

    let name = cfg
        .get("application", "config/name")
        .map(unquote)
        .unwrap_or_else(|| {
            dir.file_name()
                .map(|s| s.to_string_lossy().into_owned())
                .unwrap_or_default()
        });
    let features = cfg
        .get("application", "config/features")
        .map(string_array)
        .unwrap_or_default();
    let csproj = find_csproj(&dir);
    let assembly_name = cfg
        .get("dotnet", "project/assembly_name")
        .map(unquote)
        .or_else(|| csproj.clone())
        .unwrap_or_else(|| {
            // GDScript projects: the file name of the app binary/.pck, so ASCII only.
            let n: String = name.chars().filter(|c| c.is_ascii_alphanumeric() || *c == '_').collect();
            if n.is_empty() { "game".into() } else { n }
        });
    let is_csharp = features.iter().any(|f| f == "C#") || csproj.is_some();
    let godot_version = features
        .iter()
        .find(|f| f.chars().next().is_some_and(|c| c.is_ascii_digit()))
        .cloned();
    let renderer = features
        .iter()
        .find(|f| matches!(f.as_str(), "Forward Plus" | "Mobile" | "GL Compatibility"))
        .cloned();
    let etc2_astc = cfg
        .get("rendering", ETC2_KEY)
        .is_some_and(|v| v.trim() == "true");
    let icon = cfg
        .get("application", "config/icon")
        .map(unquote)
        .map(|r| res_to_abs(&dir, &r));
    let main_scene = cfg.get("application", "run/main_scene").map(unquote);

    let presets = read_presets(&dir);
    let godotpod_preset = presets
        .iter()
        .any(|p| p.name == PRESET_NAME && p.platform == "iOS");
    let ios_preset = presets
        .iter()
        .find(|p| p.name == PRESET_NAME && p.platform == "iOS")
        .or_else(|| presets.iter().find(|p| p.platform == "iOS"))
        .cloned();

    Ok(ProjectInfo {
        path,
        name,
        assembly_name,
        features,
        godot_version,
        renderer,
        is_csharp,
        csproj,
        etc2_astc,
        icon,
        main_scene,
        presets,
        ios_preset,
        godotpod_preset,
    })
}

fn backup(file: &Path) -> Result<(), String> {
    if file.exists() {
        let mut bak = file.as_os_str().to_owned();
        bak.push(".bak");
        fs::copy(file, PathBuf::from(bak)).map_err(|e| format!("backup of {} failed: {e}", file.display()))?;
    }
    Ok(())
}

fn esc(v: &str) -> String {
    v.replace('\\', "\\\\").replace('"', "\\\"")
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PresetOptions {
    pub assembly_name: String,
    pub bundle_id: String,
    pub version: String,
    pub build: u32,
}

/// Append a "GodotPod iOS" preset (mirrors a working Godot iOS preset with
/// `export_project_only=true`) unless one already exists. Returns the preset name.
#[tauri::command]
pub fn ensure_ios_preset(path: String, options: PresetOptions) -> Result<String, String> {
    let dir = PathBuf::from(&path);
    if !project_file(&dir).exists() {
        return Err(format!("{path} is not a Godot project"));
    }
    let presets = read_presets(&dir);
    if presets.iter().any(|p| p.name == PRESET_NAME && p.platform == "iOS") {
        return Ok(PRESET_NAME.into());
    }
    let file = dir.join("export_presets.cfg");
    backup(&file)?;
    let n = presets.iter().map(|p| p.index + 1).max().unwrap_or(0);
    let mut text = fs::read_to_string(&file).unwrap_or_default();
    if !text.is_empty() && !text.ends_with('\n') {
        text.push('\n');
    }
    if !text.is_empty() {
        text.push('\n');
    }
    let name = esc(&options.assembly_name);
    text.push_str(&format!(
        r#"[preset.{n}]

name="{PRESET_NAME}"
platform="iOS"
runnable=false
advanced_options=false
dedicated_server=false
custom_features=""
export_filter="all_resources"
include_filter=""
exclude_filter="build/*"
export_path="build/ios/{name}.pck"
patches=PackedStringArray()
encryption_include_filters=""
encryption_exclude_filters=""
seed=0
encrypt_pck=false
encrypt_directory=false
script_export_mode=2

[preset.{n}.options]

application/app_store_team_id="0000000000"
application/bundle_identifier="{bundle}"
application/short_version="{version}"
application/version="{build}"
application/min_ios_version="15.0"
application/export_project_only=true
dotnet/include_scripts_content=false
dotnet/include_debug_symbols=false
dotnet/embed_build_outputs=false
"#,
        bundle = esc(&options.bundle_id),
        version = esc(&options.version),
        build = options.build,
    ));
    fs::write(&file, text).map_err(|e| format!("writing {}: {e}", file.display()))?;
    Ok(PRESET_NAME.into())
}

/// Set `rendering/textures/vram_compression/import_etc2_astc=true` in project.godot.
#[tauri::command]
pub fn enable_etc2_astc(path: String) -> Result<(), String> {
    let file = project_file(Path::new(&path));
    let text = fs::read_to_string(&file).map_err(|e| format!("{}: {e}", file.display()))?;
    let entry = format!("{ETC2_KEY}=true");
    let mut lines: Vec<String> = text.lines().map(str::to_string).collect();
    let mut section = String::new();
    let mut rendering_end: Option<usize> = None;
    let mut done = false;
    for (i, line) in lines.iter_mut().enumerate() {
        let t = line.trim();
        if t.starts_with('[') && t.ends_with(']') {
            section = t[1..t.len() - 1].to_string();
            continue;
        }
        if section == "rendering" {
            if t.starts_with(&format!("{ETC2_KEY}=")) {
                *line = entry.clone();
                done = true;
                break;
            }
            if !t.is_empty() {
                rendering_end = Some(i);
            }
        }
    }
    if !done {
        match rendering_end {
            Some(i) => lines.insert(i + 1, entry),
            None => {
                if lines.last().is_some_and(|l| !l.trim().is_empty()) {
                    lines.push(String::new());
                }
                lines.push("[rendering]".into());
                lines.push(String::new());
                lines.push(entry);
            }
        }
    }
    backup(&file)?;
    let mut out = lines.join("\n");
    out.push('\n');
    fs::write(&file, out).map_err(|e| format!("writing {}: {e}", file.display()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_features_and_multiline() {
        let cfg = Cfg::parse(
            "config_version=5\n[application]\nconfig/name=\"Farm \\\"day\\\"\"\nconfig/features=PackedStringArray(\"4.7\", \"C#\", \"Mobile\")\n[input]\nui={\n\"deadzone\": 0.5\n}\n[rendering]\ntextures/vram_compression/import_etc2_astc=true\n",
        );
        assert_eq!(unquote(cfg.get("application", "config/name").unwrap()), "Farm \"day\"");
        assert_eq!(
            string_array(cfg.get("application", "config/features").unwrap()),
            vec!["4.7", "C#", "Mobile"]
        );
        assert_eq!(cfg.get("rendering", ETC2_KEY), Some("true"));
    }
}
