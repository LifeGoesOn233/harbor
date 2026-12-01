#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::net::TcpStream;
use std::process::{Command, Stdio};
use std::time::Duration;

use harbor_protocol::{DEFAULT_DAEMON_HOST, DEFAULT_DAEMON_PORT};

/// Checks if `harbor-daemon` is reachable; if not, attempts to spawn it detached
/// so running TUI sessions outlive the desktop window.
fn ensure_daemon_running() {
    let addr = format!("{DEFAULT_DAEMON_HOST}:{DEFAULT_DAEMON_PORT}");
    if TcpStream::connect_timeout(
        &addr.parse().expect("valid default daemon socket addr"),
        Duration::from_millis(150),
    )
    .is_ok()
    {
        return;
    }

    // Look for `harbor-daemon` next to the desktop binary or on PATH.
    let candidate = std::env::current_exe()
        .ok()
        .and_then(|exe| exe.parent().map(|dir| dir.join("harbor-daemon")))
        .filter(|p| p.is_file())
        .unwrap_or_else(|| "harbor-daemon".into());

    let _ = Command::new(candidate)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn();
}

#[tauri::command]
fn daemon_endpoint() -> String {
    format!("http://{DEFAULT_DAEMON_HOST}:{DEFAULT_DAEMON_PORT}")
}

fn main() {
    ensure_daemon_running();

    tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![daemon_endpoint])
        .run(tauri::generate_context!())
        .expect("error while running Harbor desktop shell");
}
