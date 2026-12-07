mod forwards;
mod fs;
mod git;
mod project_icons;
mod projects;
mod sessions;
mod ws;

use std::collections::HashMap;

use axum::extract::{DefaultBodyLimit, State};
use axum::http::StatusCode;
use axum::routing::{get, patch, post};
use axum::{Json, Router};
use harbor_core::fs::{MAX_RAW_FILE_BYTES, MAX_WRITE_FILE_BYTES};
use harbor_core::preset::builtin_presets;
use harbor_core::ssh_config::{discover_ssh_hosts, resolve_ssh_config_path, save_ssh_host_to};
use harbor_protocol::{
    AgentPreset, ApiError, HealthResponse, NodeRef, NodeRuntimeStatus, PROTOCOL_VERSION,
    RuntimeStatusResponse, SaveSshHostRequest, SessionState, SshHostEntry,
};
use tower_http::cors::CorsLayer;
use tower_http::trace::TraceLayer;

use crate::state::AppState;

pub use fs::serve_local_raw_file;
pub use ws::serve_ws;

pub(super) type ApiErr = (StatusCode, Json<ApiError>);

pub(super) fn api_err(
    status: StatusCode,
    code: &str,
    message: impl Into<String>,
) -> ApiErr {
    (
        status,
        Json(ApiError {
            code: code.into(),
            message: message.into(),
        }),
    )
}

pub fn build_router(state: AppState) -> Router {
    Router::new()
        .route("/api/health", get(health))
        .route("/api/runtime/status", get(runtime_status))
        .route("/api/fonts", get(list_system_fonts))
        .route("/api/presets", get(list_presets))
        .route("/api/ssh/hosts", get(list_ssh_hosts).post(save_ssh_host))
        .route("/api/projects", get(projects::list_projects).post(projects::register_project))
        .route("/api/projects/reorder", post(projects::reorder_projects))
        .route(
            "/api/projects/{id}",
            patch(projects::update_project).delete(projects::delete_project),
        )
        .route(
            "/api/projects/{id}/icon",
            get(project_icons::get)
                .put(project_icons::put)
                .delete(project_icons::delete)
                .layer(DefaultBodyLimit::max(project_icons::MAX_BYTES)),
        )
        .route("/api/sessions", get(sessions::list_sessions).post(sessions::create_session))
        .route(
            "/api/sessions/{id}",
            patch(sessions::update_session).delete(sessions::delete_session),
        )
        .route("/api/sessions/{id}/stop", post(sessions::stop_session))
        .route("/api/sessions/{id}/restart", post(sessions::restart_session))
        .route("/api/sessions/{id}/paste", post(sessions::paste_session))
        .route("/api/sessions/{id}/fs/list", get(fs::list_session_files))
        .route("/api/sessions/{id}/fs/read", get(fs::read_session_file))
        .route("/api/sessions/{id}/fs/raw", get(fs::read_session_raw_file))
        .route("/api/sessions/{id}/fs/gallery-asset", get(fs::read_session_raw_file))
        .route("/api/sessions/{id}/fs/files", get(fs::quick_open_session_files))
        .route("/api/sessions/{id}/fs/search", get(fs::search_session_files))
        .route(
            "/api/sessions/{id}/fs/write",
            post(fs::write_session_file)
                .layer(DefaultBodyLimit::max(MAX_WRITE_FILE_BYTES + 4096)),
        )
        .route(
            "/api/sessions/{id}/fs/paste-image",
            post(fs::paste_session_image)
                .layer(DefaultBodyLimit::max(MAX_RAW_FILE_BYTES + 4096)),
        )
        .route("/api/sessions/{id}/git/status", get(git::session_git_status))
        .route("/api/sessions/{id}/git/diff", get(git::session_git_diff))
        .route(
            "/api/sessions/{id}/git/structured-diff",
            get(git::session_git_structured_diff),
        )
        .route(
            "/api/sessions/{id}/git/file-changes",
            get(git::session_git_file_changes),
        )
        .route("/api/sessions/{id}/git/log", get(git::session_git_log))
        .route(
            "/api/sessions/{id}/git/commit-diff",
            get(git::session_git_commit_diff),
        )
        .route("/api/sessions/{id}/git/branches", get(git::session_git_branches))
        .route("/api/sessions/{id}/git/stage", post(git::session_git_stage))
        .route("/api/sessions/{id}/git/unstage", post(git::session_git_unstage))
        .route("/api/sessions/{id}/git/discard", post(git::session_git_discard))
        .route("/api/sessions/{id}/git/commit", post(git::session_git_commit))
        .route("/api/sessions/{id}/git/checkout", post(git::session_git_checkout))
        .route("/api/sessions/{id}/git/sync", post(git::session_git_sync))
        .route(
            "/api/sessions/{id}/forwards",
            get(forwards::list_session_forwards),
        )
        .route(
            "/api/sessions/{id}/forwards/{name}/start",
            post(forwards::start_session_forward),
        )
        .route(
            "/api/sessions/{id}/forwards/{name}/stop",
            post(forwards::stop_session_forward),
        )
        .route("/api/hooks/agent", post(sessions::agent_hook))
        .route("/ws", get(ws::ws_handler))
        .layer(CorsLayer::permissive())
        .layer(TraceLayer::new_for_http())
        .with_state(state)
}

async fn health(State(state): State<AppState>) -> Json<HealthResponse> {
    Json(HealthResponse {
        status: "ok".into(),
        mode: "hub".into(),
        version: env!("CARGO_PKG_VERSION").into(),
        protocol_version: PROTOCOL_VERSION,
        pid: std::process::id(),
        uptime_secs: state.started_at.elapsed().as_secs(),
        data_dir: state.data_dir.to_string_lossy().into_owned(),
    })
}

async fn runtime_status(State(state): State<AppState>) -> Json<RuntimeStatusResponse> {
    let all_sessions = sessions::collect_all_sessions(&state, None).await;
    let active_sessions: Vec<_> = all_sessions.into_iter().filter(|s| !s.archived).collect();

    let total_session_count = active_sessions.len() as u32;
    let mut live_session_count = 0;
    let mut per_node_counts: HashMap<String, (u32, u32)> = HashMap::new();
    for s in &active_sessions {
        let live = u32::from(!matches!(s.state, SessionState::Stopped | SessionState::Exited));
        live_session_count += live;
        if let NodeRef::RemoteDaemon { endpoint } = &s.node {
            let norm = crate::node::normalize_endpoint(endpoint);
            let entry = per_node_counts.entry(norm).or_insert((0, 0));
            entry.0 += 1;
            entry.1 += live;
        }
    }

    let nodes = state
        .nodes
        .node_statuses()
        .into_iter()
        .map(|(endpoint, connected, last_error)| {
            let (session_count, live_count) =
                per_node_counts.get(&endpoint).copied().unwrap_or((0, 0));
            NodeRuntimeStatus {
                endpoint,
                connected,
                session_count,
                live_session_count: live_count,
                last_error,
            }
        })
        .collect();

    let active_forwards = state.ssh.list_all_active_forwards().await;
    let active_ssh_hosts = state.ssh.active_ssh_hosts().await;

    Json(RuntimeStatusResponse {
        version: env!("CARGO_PKG_VERSION").into(),
        live_session_count,
        total_session_count,
        active_forward_count: active_forwards.len() as u32,
        active_ssh_hosts,
        nodes,
    })
}

async fn list_presets() -> Json<Vec<AgentPreset>> {
    Json(builtin_presets())
}

async fn list_system_fonts() -> Json<Vec<String>> {
    let fonts = tokio::task::spawn_blocking(discover_system_fonts)
        .await
        .unwrap_or_default();
    Json(fonts)
}

fn discover_system_fonts() -> Vec<String> {
    let Ok(output) = std::process::Command::new("fc-list")
        .args([":", "family"])
        .output()
    else {
        return Vec::new();
    };
    if !output.status.success() {
        return Vec::new();
    }
    let stdout = String::from_utf8_lossy(&output.stdout);
    let mut seen = std::collections::HashSet::new();
    let mut fonts = Vec::new();
    for line in stdout.lines() {
        for part in line.split(',') {
            let name = part.trim();
            if name.is_empty() {
                continue;
            }
            if seen.insert(name.to_lowercase()) {
                fonts.push(name.to_string());
            }
        }
    }
    fn rank(name: &str) -> (u8, String) {
        let lower = name.to_lowercase();
        let is_maple_nf = lower.contains("maple") && lower.contains("nf");
        let is_nerd = lower.contains("nerd") || lower.contains(" nf");
        let is_mono = lower.contains("mono")
            || lower.contains("code")
            || lower.contains("consolas")
            || lower.contains("menlo")
            || lower.contains("iosevka")
            || lower.contains("fira")
            || lower.contains("meslo")
            || lower.contains("hack")
            || lower.contains("sarasa");
        let bucket = if is_maple_nf {
            0
        } else if is_nerd {
            1
        } else if is_mono {
            2
        } else {
            3
        };
        (bucket, lower)
    }
    fonts.sort_by_key(|a| rank(a));
    fonts
}

async fn list_ssh_hosts() -> Json<Vec<SshHostEntry>> {
    let hosts = tokio::task::spawn_blocking(discover_ssh_hosts)
        .await
        .unwrap_or_default();
    Json(hosts)
}

async fn save_ssh_host(
    Json(req): Json<SaveSshHostRequest>,
) -> Result<(StatusCode, Json<SshHostEntry>), ApiErr> {
    let Some(cfg_path) = resolve_ssh_config_path() else {
        return Err(api_err(
            StatusCode::INTERNAL_SERVER_ERROR,
            "ssh_config_missing",
            "Unable to locate ~/.ssh/config",
        ));
    };
    tokio::task::spawn_blocking(move || save_ssh_host_to(&cfg_path, &req))
        .await
        .map_err(|e| api_err(StatusCode::INTERNAL_SERVER_ERROR, "join_error", e.to_string()))?
        .map(|entry| (StatusCode::CREATED, Json(entry)))
        .map_err(|msg| api_err(StatusCode::BAD_REQUEST, "ssh_config_error", msg))
}
