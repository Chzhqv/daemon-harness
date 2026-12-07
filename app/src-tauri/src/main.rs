//! The desktop window for daemon-harness. All board logic stays in the daemon: this side only opens
//! the window and tells the page where the daemon's network door is and which token opens it.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use serde::Serialize;
use std::{env, fs, path::PathBuf};

#[derive(Serialize)]
struct Connection {
    url: String,
    token: String,
    /// Set when DAEMON_APP_E2E=1: the page runs its self-test and reports with `e2e_report`.
    e2e: bool,
    /// For the self-test: the folder its test board uses.
    e2e_cwd: Option<String>,
}

fn home() -> Result<PathBuf, String> {
    env::var_os("HOME").map(PathBuf::from).ok_or_else(|| "HOME is not set".to_string())
}

/// `http = "host:port"` from the `[server]` table of ~/.daemon/config.toml. A small reader: only that
/// one key is needed, and the file's other lines (API keys among them) are never kept.
fn server_address(config: &str) -> Option<String> {
    let mut in_server = false;
    for raw in config.lines() {
        let line = raw.split('#').next().unwrap_or("").trim();
        if line.starts_with('[') {
            in_server = line == "[server]";
            continue;
        }
        if !in_server {
            continue;
        }
        if let Some((key, value)) = line.split_once('=') {
            if key.trim() == "http" {
                let v = value.trim().trim_matches('"').trim_matches('\'').to_string();
                if !v.is_empty() {
                    return Some(v);
                }
            }
        }
    }
    None
}

/// Where the daemon's door is and the owner token, read fresh each time the page asks.
#[tauri::command]
fn connection() -> Result<Connection, String> {
    let home = home()?;
    let config_path = home.join(".daemon").join("config.toml");
    let config = fs::read_to_string(&config_path).unwrap_or_default();
    let address = env::var("DAEMON_APP_ADDRESS").ok().or_else(|| server_address(&config)).ok_or_else(|| {
        format!(
            "The daemon's network door is off. Add these two lines to {} and restart the daemon:\n\n[server]\nhttp = \"127.0.0.1:7700\"",
            config_path.display()
        )
    })?;
    let address = address.replacen("0.0.0.0:", "127.0.0.1:", 1);
    let token_path = home.join(".local/state/daemon-harness/token");
    let token = fs::read_to_string(&token_path)
        .map_err(|_| format!("No token at {}: start the daemon once with the network door on (daemon daemon run).", token_path.display()))?
        .trim()
        .to_string();
    Ok(Connection {
        url: format!("http://{address}"),
        token,
        e2e: env::var("DAEMON_APP_E2E").as_deref() == Ok("1"),
        e2e_cwd: env::var("DAEMON_APP_E2E_CWD").ok(),
    })
}

/// The self-test's result: printed for whoever started the app, which then exits 0 (all passed) or 1.
#[tauri::command]
fn e2e_report(app: tauri::AppHandle, ok: bool, lines: Vec<String>) {
    if env::var("DAEMON_APP_E2E").as_deref() != Ok("1") {
        return;
    }
    for line in &lines {
        println!("{line}");
    }
    println!("E2E {}", if ok { "PASSED" } else { "FAILED" });
    app.exit(if ok { 0 } else { 1 });
}

fn main() {
    tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![connection, e2e_report])
        .run(tauri::generate_context!())
        .expect("the window could not start");
}

#[cfg(test)]
mod tests {
    use super::server_address;

    #[test]
    fn reads_only_the_server_http_key() {
        let config = "api_key = \"sk-secret\"\n[providers.x]\nhttp = \"nope\"\n[server]\n# the door\nhttp = \"127.0.0.1:7700\"  # local\n[drivers.claude]\n";
        assert_eq!(server_address(config).as_deref(), Some("127.0.0.1:7700"));
        assert_eq!(server_address("[server]\n"), None);
        assert_eq!(server_address(""), None);
    }
}
