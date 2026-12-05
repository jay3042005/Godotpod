// Prevents an additional console window on Windows in release.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    match godotpod_lib::cli(&args) {
        Some(code) => std::process::exit(code),
        None => godotpod_lib::run(),
    }
}
