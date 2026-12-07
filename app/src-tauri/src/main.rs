//! The desktop window for daemon-harness. All board logic stays in the daemon: this side only opens
//! the window and tells the page where the daemon's network door is and which token opens it.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use serde::Serialize;
use std::{
    env, fs,
    path::{Path, PathBuf},
};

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

#[derive(Serialize, Debug)]
struct Folder {
    name: String,
    path: String,
    /// A git repository (it holds `.git`): most likely a project.
    git: bool,
}

#[derive(Serialize, Debug)]
struct FolderListing {
    path: String,
    /// None at the root.
    parent: Option<String>,
    home: String,
    folders: Vec<Folder>,
}

/// The folders inside `dir` (not files), sorted by name; dot-folders only when `hidden`.
fn list_folders(dir: &Path, hidden: bool, home: &Path) -> Result<FolderListing, String> {
    let dir = fs::canonicalize(dir).map_err(|e| format!("Cannot open {}: {e}", dir.display()))?;
    let entries = fs::read_dir(&dir).map_err(|e| format!("Cannot read {}: {e}", dir.display()))?;
    let mut folders = Vec::new();
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        if !hidden && name.starts_with('.') {
            continue;
        }
        let path = entry.path();
        // Follows links, so a link to a folder counts as a folder.
        if !fs::metadata(&path).map(|m| m.is_dir()).unwrap_or(false) {
            continue;
        }
        let git = path.join(".git").exists();
        folders.push(Folder { name, path: path.to_string_lossy().into_owned(), git });
    }
    folders.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()).then(a.name.cmp(&b.name)));
    Ok(FolderListing {
        parent: dir.parent().map(|p| p.to_string_lossy().into_owned()),
        path: dir.to_string_lossy().into_owned(),
        home: home.to_string_lossy().into_owned(),
        folders,
    })
}

/// For the folder picker: the folders inside `path` (home when none is given).
#[tauri::command]
async fn list_dirs(path: Option<String>, hidden: bool) -> Result<FolderListing, String> {
    let home = home()?;
    let dir = path.filter(|p| !p.trim().is_empty()).map(PathBuf::from).unwrap_or_else(|| home.clone());
    list_folders(&dir, hidden, &home)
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
        .invoke_handler(tauri::generate_handler![connection, e2e_report, list_dirs])
        .run(tauri::generate_context!())
        .expect("the window could not start");
}

#[cfg(test)]
mod tests {
    use super::{list_folders, server_address};
    use std::{env, fs};

    #[test]
    fn reads_only_the_server_http_key() {
        let config = "api_key = \"sk-secret\"\n[providers.x]\nhttp = \"nope\"\n[server]\n# the door\nhttp = \"127.0.0.1:7700\"  # local\n[drivers.claude]\n";
        assert_eq!(server_address(config).as_deref(), Some("127.0.0.1:7700"));
        assert_eq!(server_address("[server]\n"), None);
        assert_eq!(server_address(""), None);
    }

    #[test]
    fn lists_folders_only_sorted_with_git_marks_and_hidden_on_request() {
        let root = env::temp_dir().join(format!("daemon-app-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        for d in ["Beta", "alpha/.git", ".secret", "gamma"] {
            fs::create_dir_all(root.join(d)).unwrap();
        }
        fs::write(root.join("notes.txt"), "a file, not a folder").unwrap();

        let l = list_folders(&root, false, &root).unwrap();
        let names: Vec<_> = l.folders.iter().map(|f| f.name.as_str()).collect();
        assert_eq!(names, ["alpha", "Beta", "gamma"]);
        assert!(l.folders[0].git && !l.folders[1].git);
        assert_eq!(l.parent.as_deref(), root.canonicalize().unwrap().parent().and_then(|p| p.to_str()));

        let l = list_folders(&root, true, &root).unwrap();
        assert!(l.folders.iter().any(|f| f.name == ".secret"));
        assert!(list_folders(&root.join("nope"), false, &root).unwrap_err().starts_with("Cannot open"));
        assert!(list_folders(std::path::Path::new("/"), false, &root).unwrap().parent.is_none());
        fs::remove_dir_all(&root).unwrap();
    }
}
