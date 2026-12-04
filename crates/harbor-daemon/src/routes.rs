use std::collections::HashMap;
use std::path::{Path, PathBuf};

use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::{DefaultBodyLimit, Path as AxumPath, Query, State};
use axum::http::{HeaderMap, StatusCode, header};
use axum::response::IntoResponse;
use axum::routing::{get, patch, post};
use axum::{Json, Router};
use bytes::{BufMut, Bytes, BytesMut};
use futures_util::{SinkExt, StreamExt};
use harbor_core::config::load_project_config;
use harbor_core::discovery::discover_project_repos;
use harbor_core::fs::{
    LocalWorkspaceFs, MAX_RAW_FILE_BYTES, MAX_WRITE_FILE_BYTES, WorkspaceFs, save_pasted_image,
};
use harbor_core::git::{
    checkout_repo_branch, collect_project_git_status, commit_repo, discard_repo_file,
    get_commit_diff, get_file_line_changes, get_repo_diff, get_repo_log, get_structured_diff,
    list_repo_branches, stage_repo_paths, sync_repo, unstage_repo_paths,
};
use harbor_core::preset::builtin_presets;
use harbor_core::search::{quick_open_files, search_workspace_text};
use harbor_core::ssh_config::{discover_ssh_hosts, resolve_ssh_config_path, save_ssh_host_to};
use harbor_protocol::{
    AgentHookRequest, AgentPreset, ApiError, CreateSessionRequest, FRAME_PTY_INPUT,
    FRAME_PTY_OUTPUT, FRAME_PTY_RESIZE, FsListResponse, FsPasteImageResponse, FsQuickOpenResponse,
    FsReadResponse, FsSearchResponse, FsWriteRequest, FsWriteResponse, GitActionResponse,
    GitBranchesResponse, GitCheckoutRequest, GitCommitRequest, GitDiffResponse, GitDiscardRequest,
    GitFileLineChangesResponse, GitLogResponse, GitStageRequest, GitStructuredDiffResponse,
    GitSyncRequest, HealthResponse, NodeCreateSessionRequest, NodeRef, PROTOCOL_VERSION,
    PasteSessionRequest, PortForwardStatus, Project, ProjectGitStatusResponse,
    RegisterProjectRequest, ReorderProjectsRequest, RestartSessionRequest, SaveSshHostRequest,
    SessionState, SessionSummary, SshHostEntry, UpdateProjectRequest, UpdateSessionRequest,
    WsClientEvent, WsServerEvent,
};
use serde::Deserialize;
use tokio::sync::{broadcast, mpsc};
use tower_http::cors::CorsLayer;
use tower_http::trace::TraceLayer;
use uuid::Uuid;

use crate::node::{NodeManager, normalize_endpoint};
use crate::pty::{PtyManager, SpawnSessionTarget};
use crate::state::{AppState, validate_local_dir};

const PTY_COALESCE_WINDOW: std::time::Duration = std::time::Duration::from_millis(4);
const PTY_MAX_FRAME_BYTES: usize = 64 * 1024;

pub fn build_router(state: AppState) -> Router {
    Router::new()
        .route("/api/health", get(health))
        .route("/api/fonts", get(list_system_fonts))
        .route("/api/presets", get(list_presets))
        .route("/api/ssh/hosts", get(list_ssh_hosts).post(save_ssh_host))
        .route("/api/projects", get(list_projects).post(register_project))
        .route("/api/projects/reorder", post(reorder_projects))
        .route("/api/projects/{id}", patch(update_project).delete(delete_project))
        .route("/api/sessions", get(list_sessions).post(create_session))
        .route("/api/sessions/{id}", patch(update_session).delete(delete_session))
        .route("/api/sessions/{id}/stop", post(stop_session))
        .route("/api/sessions/{id}/restart", post(restart_session))
        .route("/api/sessions/{id}/paste", post(paste_session))
        .route("/api/sessions/{id}/fs/list", get(list_session_files))
        .route("/api/sessions/{id}/fs/read", get(read_session_file))
        .route("/api/sessions/{id}/fs/raw", get(read_session_raw_file))
        .route("/api/sessions/{id}/fs/files", get(quick_open_session_files))
        .route("/api/sessions/{id}/fs/search", get(search_session_files))
        .route(
            "/api/sessions/{id}/fs/write",
            post(write_session_file).layer(DefaultBodyLimit::max(MAX_WRITE_FILE_BYTES + 4096)),
        )
        .route(
            "/api/sessions/{id}/fs/paste-image",
            post(paste_session_image).layer(DefaultBodyLimit::max(MAX_RAW_FILE_BYTES + 4096)),
        )
        .route("/api/sessions/{id}/git/status", get(session_git_status))
        .route("/api/sessions/{id}/git/diff", get(session_git_diff))
        .route(
            "/api/sessions/{id}/git/structured-diff",
            get(session_git_structured_diff),
        )
        .route(
            "/api/sessions/{id}/git/file-changes",
            get(session_git_file_changes),
        )
        .route("/api/sessions/{id}/git/log", get(session_git_log))
        .route(
            "/api/sessions/{id}/git/commit-diff",
            get(session_git_commit_diff),
        )
        .route("/api/sessions/{id}/git/branches", get(session_git_branches))
        .route("/api/sessions/{id}/git/stage", post(session_git_stage))
        .route("/api/sessions/{id}/git/unstage", post(session_git_unstage))
        .route("/api/sessions/{id}/git/discard", post(session_git_discard))
        .route("/api/sessions/{id}/git/commit", post(session_git_commit))
        .route("/api/sessions/{id}/git/checkout", post(session_git_checkout))
        .route("/api/sessions/{id}/git/sync", post(session_git_sync))
        .route("/api/sessions/{id}/forwards", get(list_session_forwards))
        .route(
            "/api/sessions/{id}/forwards/{name}/start",
            post(start_session_forward),
        )
        .route(
            "/api/sessions/{id}/forwards/{name}/stop",
            post(stop_session_forward),
        )
        .route("/api/hooks/agent", post(agent_hook))
        .route("/ws", get(ws_handler))
        .layer(CorsLayer::permissive())
        .layer(TraceLayer::new_for_http())
        .with_state(state)
}

fn api_err(
    status: StatusCode,
    code: &str,
    message: impl Into<String>,
) -> (StatusCode, Json<ApiError>) {
    (
        status,
        Json(ApiError {
            code: code.into(),
            message: message.into(),
        }),
    )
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
) -> Result<(StatusCode, Json<SshHostEntry>), (StatusCode, Json<ApiError>)> {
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

async fn list_projects(
    State(state): State<AppState>,
) -> Result<Json<Vec<Project>>, (StatusCode, Json<ApiError>)> {
    state
        .list_projects()
        .await
        .map(Json)
        .map_err(|msg| api_err(StatusCode::INTERNAL_SERVER_ERROR, "db_error", msg))
}

async fn register_project(
    State(state): State<AppState>,
    Json(req): Json<RegisterProjectRequest>,
) -> Result<(StatusCode, Json<Project>), (StatusCode, Json<ApiError>)> {
    state
        .register_project(req)
        .await
        .map(|p| (StatusCode::CREATED, Json(p)))
        .map_err(|(code, msg)| {
            let status = StatusCode::from_u16(code).unwrap_or(StatusCode::BAD_REQUEST);
            api_err(status, "register_failed", msg)
        })
}

async fn reorder_projects(
    State(state): State<AppState>,
    Json(req): Json<ReorderProjectsRequest>,
) -> Result<StatusCode, (StatusCode, Json<ApiError>)> {
    state
        .reorder_projects(&req.project_ids)
        .await
        .map(|()| StatusCode::NO_CONTENT)
        .map_err(|msg| api_err(StatusCode::INTERNAL_SERVER_ERROR, "db_error", msg))
}

async fn update_project(
    State(state): State<AppState>,
    AxumPath(id): AxumPath<String>,
    Json(req): Json<UpdateProjectRequest>,
) -> Result<Json<Project>, (StatusCode, Json<ApiError>)> {
    match state.update_project(&id, req).await {
        Ok(Some(project)) => Ok(Json(project)),
        Ok(None) => Err(api_err(
            StatusCode::NOT_FOUND,
            "not_found",
            format!("Project '{id}' not found"),
        )),
        Err((code, msg)) => {
            let status = StatusCode::from_u16(code).unwrap_or(StatusCode::BAD_REQUEST);
            Err(api_err(status, "update_failed", msg))
        }
    }
}

async fn delete_project(
    State(state): State<AppState>,
    AxumPath(id): AxumPath<String>,
) -> Result<StatusCode, (StatusCode, Json<ApiError>)> {
    match state.delete_project(&id).await {
        Ok(true) => Ok(StatusCode::NO_CONTENT),
        Ok(false) => Err(api_err(
            StatusCode::NOT_FOUND,
            "not_found",
            format!("Project '{id}' not found"),
        )),
        Err(msg) => Err(api_err(StatusCode::INTERNAL_SERVER_ERROR, "db_error", msg)),
    }
}

#[derive(Debug, Deserialize)]
struct SessionListQuery {
    project_id: Option<String>,
}

async fn list_sessions(
    State(state): State<AppState>,
    Query(query): Query<SessionListQuery>,
) -> Json<Vec<SessionSummary>> {
    let stored = state
        .list_stored_sessions(query.project_id.as_deref())
        .unwrap_or_default();
    let mut by_id: HashMap<String, SessionSummary> = stored
        .into_iter()
        .map(|s| (s.id.clone(), s))
        .collect();

    for live in state.pty.list_sessions(query.project_id.as_deref()) {
        by_id
            .entry(live.id.clone())
            .and_modify(|prev| {
                let mut merged = live.clone();
                if merged.commands.is_empty() {
                    merged.commands = prev.commands.clone();
                }
                if merged.forwards.is_empty() {
                    merged.forwards = prev.forwards.clone();
                }
                if merged.repos.is_empty() {
                    merged.repos = prev.repos.clone();
                }
                merged.archived = prev.archived;
                *prev = merged;
            })
            .or_insert(live);
    }

    let endpoints = state.remote_node_endpoints();
    if !endpoints.is_empty() {
        let remote_sessions = state.nodes.sync_sessions(&endpoints).await;
        let mut unlocked_titles: Vec<(String, String)> = Vec::new();
        for live in remote_sessions {
            if query
                .project_id
                .as_deref()
                .is_some_and(|pid| live.project_id != pid)
            {
                continue;
            }
            let title_locked = state.is_session_title_locked(&live.id);
            by_id
                .entry(live.id.clone())
                .and_modify(|prev| {
                    let mut merged = live.clone();
                    if title_locked || live.title.trim().is_empty() {
                        if !prev.title.is_empty() {
                            merged.title = prev.title.clone();
                        }
                    } else if live.title != prev.title {
                        unlocked_titles.push((live.id.clone(), live.title.clone()));
                    }
                    if merged.commands.is_empty() {
                        merged.commands = prev.commands.clone();
                    }
                    if merged.forwards.is_empty() {
                        merged.forwards = prev.forwards.clone();
                    }
                    if merged.repos.is_empty() {
                        merged.repos = prev.repos.clone();
                    }
                    merged.archived = prev.archived;
                    *prev = merged;
                })
                .or_insert(live);
        }
        for (sid, next_title) in unlocked_titles {
            let _ = state.update_session_title(&sid, &next_title, false);
        }
    }

    let mut out = Vec::with_capacity(by_id.len());
    for (_, s) in by_id {
        out.push(state.hydrate_session(s).await);
    }
    out.sort_by(|a, b| a.created_at.cmp(&b.created_at));
    Json(out)
}

async fn resolve_session_summary(
    state: &AppState,
    id: &str,
) -> Result<SessionSummary, (StatusCode, Json<ApiError>)> {
    if let Some(mut live) = state
        .pty
        .list_sessions(None)
        .into_iter()
        .find(|s| s.id == id)
    {
        if let Ok(Some(stored)) = state.get_stored_session(id) {
            live.archived = stored.archived;
        }
        return Ok(state.hydrate_session(live).await);
    }

    if let Ok(Some(stored)) = state.get_stored_session(id) {
        return Ok(state.hydrate_session(stored).await);
    }

    let endpoints = state.remote_node_endpoints();
    if !endpoints.is_empty() {
        let remote_sessions = state.nodes.sync_sessions(&endpoints).await;
        if let Some(live) = remote_sessions.into_iter().find(|s| s.id == id) {
            return Ok(state.hydrate_session(live).await);
        }
    }

    Err(api_err(
        StatusCode::NOT_FOUND,
        "session_not_found",
        format!("Session '{id}' not found"),
    ))
}

async fn spawn_resolved_session(
    state: &AppState,
    project: &Project,
    forced_id: Option<Uuid>,
    mut req: CreateSessionRequest,
) -> Result<SessionSummary, (StatusCode, Json<ApiError>)> {
    let raw_root = req
        .root_path
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);

    let (node, raw_path, mut commands, mut forwards) = match raw_root {
        Some(path) => (
            req.node.clone().unwrap_or(NodeRef::Local),
            path,
            std::mem::take(&mut req.commands),
            std::mem::take(&mut req.forwards),
        ),
        None => {
            let loc = project.locations.first().ok_or_else(|| {
                api_err(
                    StatusCode::BAD_REQUEST,
                    "missing_location",
                    "Specify a directory path or add an initial location to the Project",
                )
            })?;
            (
                loc.node.clone(),
                loc.root_path.clone(),
                if req.commands.is_empty() {
                    loc.commands.clone()
                } else {
                    std::mem::take(&mut req.commands)
                },
                if req.forwards.is_empty() {
                    loc.forwards.clone()
                } else {
                    std::mem::take(&mut req.forwards)
                },
            )
        }
    };

    if let Some(loc) = project
        .locations
        .iter()
        .find(|l| l.node == node && l.root_path == raw_path)
    {
        if commands.is_empty() {
            commands = loc.commands.clone();
        }
        if forwards.is_empty() {
            forwards = loc.forwards.clone();
        }
    }

    let summary = match &node {
        NodeRef::Local => {
            let canonical = validate_local_dir(&raw_path).map_err(|(code, msg)| {
                let status = StatusCode::from_u16(code).unwrap_or(StatusCode::BAD_REQUEST);
                api_err(status, "invalid_path", msg)
            })?;
            let canonical_str = canonical.to_string_lossy().into_owned();
            let repos = discover_project_repos(&canonical)
                .map(|(_, r)| r)
                .unwrap_or_default();
            if commands.is_empty()
                && let Ok(Some(cfg)) = load_project_config(&canonical)
            {
                commands = cfg.commands.into_iter().map(Into::into).collect();
            }
            let target = SpawnSessionTarget {
                forced_session_id: forced_id,
                node: NodeRef::Local,
                root_path: canonical_str.clone(),
                is_node_runtime: false,
                title_locked: forced_id
                    .map(|id| state.is_session_title_locked(&id.to_string()))
                    .unwrap_or(false),
                repos,
                commands: commands.clone(),
                forwards: forwards.clone(),
            };
            req.node = Some(NodeRef::Local);
            req.root_path = Some(canonical_str);
            state
                .pty
                .spawn_session(target, req)
                .map_err(|msg| api_err(StatusCode::BAD_REQUEST, "pty_spawn_error", msg))?
        }
        NodeRef::Ssh { ssh_host } => {
            let host = ssh_host.trim().to_string();
            if host.is_empty() {
                return Err(api_err(
                    StatusCode::BAD_REQUEST,
                    "invalid_ssh_host",
                    "SSH host cannot be empty",
                ));
            }
            let ssh_node = NodeRef::Ssh { ssh_host: host };
            let target = SpawnSessionTarget {
                forced_session_id: forced_id,
                node: ssh_node.clone(),
                root_path: raw_path.clone(),
                is_node_runtime: false,
                title_locked: forced_id
                    .map(|id| state.is_session_title_locked(&id.to_string()))
                    .unwrap_or(false),
                repos: Vec::new(),
                commands: commands.clone(),
                forwards: forwards.clone(),
            };
            req.node = Some(ssh_node);
            req.root_path = Some(raw_path);
            state
                .pty
                .spawn_session(target, req)
                .map_err(|msg| api_err(StatusCode::BAD_REQUEST, "pty_spawn_error", msg))?
        }
        NodeRef::RemoteDaemon { endpoint } => {
            let norm = normalize_endpoint(endpoint);
            if norm.is_empty() {
                return Err(api_err(
                    StatusCode::BAD_REQUEST,
                    "invalid_node_endpoint",
                    "Harbor Node endpoint cannot be empty",
                ));
            }
            let global_id = forced_id.unwrap_or_else(Uuid::new_v4);
            let client = state.nodes.client_for(&norm);
            let mut summary = client
                .spawn_session(NodeCreateSessionRequest {
                    session_id: Some(global_id.to_string()),
                    project_id: project.id.clone(),
                    root_path: raw_path.clone(),
                    preset_id: req.preset_id,
                    command: req.command,
                    args: req.args,
                    cwd_rel: req.cwd_rel,
                    title: req.title,
                    cols: req.cols,
                    rows: req.rows,
                })
                .await
                .map_err(|msg| api_err(StatusCode::BAD_GATEWAY, "node_spawn_error", msg))?;
            summary.commands = commands.clone();
            summary.forwards = forwards.clone();
            state.nodes.register_session(global_id, &norm);
            summary
        }
    };

    let loc_label = Path::new(&summary.root_path)
        .file_name()
        .and_then(|n| n.to_str())
        .filter(|s| !s.is_empty())
        .unwrap_or("location")
        .to_string();
    state.record_project_location(
        &project.id,
        &loc_label,
        &summary.node,
        &summary.root_path,
        &summary.commands,
        &summary.forwards,
    );
    let _ = state.upsert_session(&summary);
    let _ = state.events_tx.send(WsServerEvent::ProjectsChanged);
    let _ = state.events_tx.send(WsServerEvent::SessionsChanged {
        project_id: project.id.clone(),
    });
    Ok(summary)
}

async fn create_session(
    State(state): State<AppState>,
    Json(req): Json<CreateSessionRequest>,
) -> Result<(StatusCode, Json<SessionSummary>), (StatusCode, Json<ApiError>)> {
    let project = state
        .get_project(&req.project_id)
        .await
        .map_err(|e| api_err(StatusCode::INTERNAL_SERVER_ERROR, "db_error", e))?
        .ok_or_else(|| {
            api_err(
                StatusCode::NOT_FOUND,
                "project_not_found",
                format!("Project '{}' not found", req.project_id),
            )
        })?;

    let created = spawn_resolved_session(&state, &project, None, req).await?;
    Ok((StatusCode::CREATED, Json(created)))
}

async fn kill_live_session(state: &AppState, uuid: Uuid) -> Result<bool, (StatusCode, Json<ApiError>)> {
    match state.pty.kill_session(uuid) {
        Ok(true) => return Ok(true),
        Ok(false) => {}
        Err(msg) => return Err(api_err(StatusCode::INTERNAL_SERVER_ERROR, "pty_error", msg)),
    }
    if let Some(client) = state.nodes.client_for_session(uuid) {
        let killed = client
            .kill_session(uuid)
            .await
            .map_err(|msg| api_err(StatusCode::BAD_GATEWAY, "node_pty_error", msg))?;
        state.nodes.unregister_session(uuid);
        return Ok(killed);
    }
    Ok(false)
}

async fn stop_session(
    State(state): State<AppState>,
    AxumPath(id): AxumPath<String>,
) -> Result<Json<SessionSummary>, (StatusCode, Json<ApiError>)> {
    let uuid = Uuid::parse_str(&id)
        .map_err(|_| api_err(StatusCode::BAD_REQUEST, "invalid_id", "Invalid session UUID"))?;
    let mut summary = resolve_session_summary(&state, &id).await?;
    let _ = state.upsert_session(&summary);
    let _ = kill_live_session(&state, uuid).await?;
    summary.state = SessionState::Stopped;
    summary.exit_code = None;
    let _ = state.events_tx.send(WsServerEvent::SessionStateChanged {
        session_id: id,
        state: SessionState::Stopped,
        exit_code: None,
    });
    let _ = state.events_tx.send(WsServerEvent::SessionsChanged {
        project_id: summary.project_id.clone(),
    });
    Ok(Json(summary))
}

async fn restart_session(
    State(state): State<AppState>,
    AxumPath(id): AxumPath<String>,
    body: Option<Json<RestartSessionRequest>>,
) -> Result<Json<SessionSummary>, (StatusCode, Json<ApiError>)> {
    let uuid = Uuid::parse_str(&id)
        .map_err(|_| api_err(StatusCode::BAD_REQUEST, "invalid_id", "Invalid session UUID"))?;
    let prev = resolve_session_summary(&state, &id).await?;
    let project = state
        .get_project(&prev.project_id)
        .await
        .map_err(|e| api_err(StatusCode::INTERNAL_SERVER_ERROR, "db_error", e))?
        .ok_or_else(|| {
            api_err(
                StatusCode::NOT_FOUND,
                "project_not_found",
                format!("Project '{}' not found", prev.project_id),
            )
        })?;

    let _ = kill_live_session(&state, uuid).await?;

    let resume = body.map(|b| b.0.resume).unwrap_or(false);
    let cwd_rel = if matches!(prev.node, NodeRef::Local | NodeRef::RemoteDaemon { .. })
        && prev.cwd != prev.root_path
    {
        Path::new(&prev.cwd)
            .strip_prefix(Path::new(&prev.root_path))
            .ok()
            .and_then(|p| p.to_str())
            .filter(|s| !s.is_empty())
            .map(str::to_string)
    } else {
        None
    };

    let presets = builtin_presets();
    let matched_preset = prev
        .preset_id
        .as_deref()
        .and_then(|pid| presets.iter().find(|p| p.id == pid));

    let (command, args) = if matches!(prev.node, NodeRef::Ssh { .. }) {
        if prev.preset_id.as_deref() == Some("shell") {
            (None, None)
        } else {
            (Some(prev.command.clone()), Some(prev.args.clone()))
        }
    } else if resume
        && let Some(preset) = matched_preset
        && let Some(resume_args) = &preset.resume_args
    {
        (None, Some(resume_args.clone()))
    } else if matched_preset.is_some() {
        (None, None)
    } else {
        (Some(prev.command.clone()), Some(prev.args.clone()))
    };

    let req = CreateSessionRequest {
        project_id: prev.project_id.clone(),
        node: Some(prev.node.clone()),
        root_path: Some(prev.root_path.clone()),
        preset_id: prev.preset_id.clone(),
        command,
        args,
        cwd_rel,
        title: Some(prev.title.clone()),
        commands: prev.commands.clone(),
        forwards: prev.forwards.clone(),
        cols: None,
        rows: None,
    };

    let restarted = spawn_resolved_session(&state, &project, Some(uuid), req).await?;
    Ok(Json(restarted))
}

async fn update_session(
    State(state): State<AppState>,
    AxumPath(id): AxumPath<String>,
    Json(req): Json<UpdateSessionRequest>,
) -> Result<Json<SessionSummary>, (StatusCode, Json<ApiError>)> {
    if req.title.is_none() && req.archived.is_none() {
        return Err(api_err(
            StatusCode::BAD_REQUEST,
            "invalid_update",
            "Expected at least one field (`title` or `archived`)",
        ));
    }

    let mut summary = resolve_session_summary(&state, &id).await?;

    if let Some(raw_title) = req.title.as_deref() {
        let title = raw_title.trim();
        if title.is_empty() {
            return Err(api_err(
                StatusCode::BAD_REQUEST,
                "invalid_title",
                "Session title cannot be empty",
            ));
        }
        let title = title.to_string();
        let _ = state
            .update_session_title(&id, &title, true)
            .map_err(|msg| api_err(StatusCode::INTERNAL_SERVER_ERROR, "db_error", msg))?;
        if let Ok(uuid) = Uuid::parse_str(&id) {
            let _ = state.pty.rename_session(uuid, title.clone(), true);
        }
        summary.title = title;
    }

    if let Some(archived) = req.archived {
        let _ = state.upsert_session(&summary);
        if archived && let Ok(uuid) = Uuid::parse_str(&id) {
            let _ = kill_live_session(&state, uuid).await?;
            summary.state = SessionState::Stopped;
            summary.exit_code = None;
            let _ = state.events_tx.send(WsServerEvent::SessionStateChanged {
                session_id: id.clone(),
                state: SessionState::Stopped,
                exit_code: None,
            });
        }
        let _ = state
            .set_session_archived(&id, archived)
            .map_err(|msg| api_err(StatusCode::INTERNAL_SERVER_ERROR, "db_error", msg))?;
        summary.archived = archived;
    }

    let _ = state.events_tx.send(WsServerEvent::SessionsChanged {
        project_id: summary.project_id.clone(),
    });
    Ok(Json(summary))
}

async fn delete_session(
    State(state): State<AppState>,
    AxumPath(id): AxumPath<String>,
) -> Result<StatusCode, (StatusCode, Json<ApiError>)> {
    let uuid = Uuid::parse_str(&id)
        .map_err(|_| api_err(StatusCode::BAD_REQUEST, "invalid_id", "Invalid session UUID"))?;
    let stored = state.get_stored_session(&id).ok().flatten();
    let killed = kill_live_session(&state, uuid).await?;
    let deleted = state.delete_stored_session(&id).unwrap_or(false);
    if killed || deleted {
        if let Some(s) = stored {
            let _ = state.events_tx.send(WsServerEvent::SessionsChanged {
                project_id: s.project_id,
            });
        }
        return Ok(StatusCode::NO_CONTENT);
    }
    Err(api_err(
        StatusCode::NOT_FOUND,
        "not_found",
        format!("Session '{id}' not found"),
    ))
}

#[derive(Debug, Deserialize)]
struct FsPathQuery {
    #[serde(default)]
    path: String,
}

async fn list_session_files(
    State(state): State<AppState>,
    AxumPath(id): AxumPath<String>,
    Query(query): Query<FsPathQuery>,
) -> Result<Json<FsListResponse>, (StatusCode, Json<ApiError>)> {
    let session = resolve_session_summary(&state, &id).await?;
    match &session.node {
        NodeRef::Local => {
            let fs_driver = LocalWorkspaceFs::new(PathBuf::from(&session.root_path));
            fs_driver
                .list_dir(&query.path)
                .await
                .map(Json)
                .map_err(|e| api_err(StatusCode::BAD_REQUEST, "fs_error", e.to_string()))
        }
        NodeRef::Ssh { ssh_host } => state
            .ssh
            .list_dir(ssh_host, &session.root_path, &query.path)
            .await
            .map(Json)
            .map_err(|e| api_err(StatusCode::BAD_GATEWAY, "sftp_error", e.to_string())),
        NodeRef::RemoteDaemon { endpoint } => {
            let client = state.nodes.client_for(endpoint);
            client
                .list_dir(&session.root_path, &query.path)
                .await
                .map(Json)
                .map_err(|msg| api_err(StatusCode::BAD_GATEWAY, "node_fs_error", msg))
        }
    }
}

async fn read_session_file(
    State(state): State<AppState>,
    AxumPath(id): AxumPath<String>,
    Query(query): Query<FsPathQuery>,
) -> Result<Json<FsReadResponse>, (StatusCode, Json<ApiError>)> {
    let session = resolve_session_summary(&state, &id).await?;
    match &session.node {
        NodeRef::Local => {
            let fs_driver = LocalWorkspaceFs::new(PathBuf::from(&session.root_path));
            fs_driver
                .read_file(&query.path)
                .await
                .map(Json)
                .map_err(|e| api_err(StatusCode::BAD_REQUEST, "fs_error", e.to_string()))
        }
        NodeRef::Ssh { ssh_host } => state
            .ssh
            .read_file(ssh_host, &session.root_path, &query.path)
            .await
            .map(Json)
            .map_err(|e| api_err(StatusCode::BAD_GATEWAY, "sftp_error", e.to_string())),
        NodeRef::RemoteDaemon { endpoint } => {
            let client = state.nodes.client_for(endpoint);
            client
                .read_file(&session.root_path, &query.path)
                .await
                .map(Json)
                .map_err(|msg| api_err(StatusCode::BAD_GATEWAY, "node_fs_error", msg))
        }
    }
}

async fn read_session_raw_file(
    State(state): State<AppState>,
    AxumPath(id): AxumPath<String>,
    Query(query): Query<FsPathQuery>,
) -> Result<impl IntoResponse, (StatusCode, Json<ApiError>)> {
    let session = resolve_session_summary(&state, &id).await?;
    match &session.node {
        NodeRef::Local => {
            let fs_driver = LocalWorkspaceFs::new(PathBuf::from(&session.root_path));
            let (bytes, mime) = fs_driver
                .read_file_raw(&query.path)
                .await
                .map_err(|e| api_err(StatusCode::BAD_REQUEST, "fs_error", e.to_string()))?;
            Ok((
                [
                    (header::CONTENT_TYPE, mime.to_string()),
                    (header::CACHE_CONTROL, "no-cache".to_string()),
                ],
                bytes,
            ))
        }
        NodeRef::RemoteDaemon { endpoint } => {
            let client = state.nodes.client_for(endpoint);
            let (bytes, mime) = client
                .read_file_raw(&session.root_path, &query.path)
                .await
                .map_err(|msg| api_err(StatusCode::BAD_GATEWAY, "node_fs_error", msg))?;
            Ok((
                [
                    (header::CONTENT_TYPE, mime),
                    (header::CACHE_CONTROL, "no-cache".to_string()),
                ],
                bytes.to_vec(),
            ))
        }
        NodeRef::Ssh { .. } => Err(api_err(
            StatusCode::BAD_REQUEST,
            "raw_fs_unavailable",
            "Raw file preview is unavailable on L1 SSH sessions",
        )),
    }
}

async fn paste_session_image(
    State(state): State<AppState>,
    AxumPath(id): AxumPath<String>,
    headers: HeaderMap,
    body: Bytes,
) -> Result<Json<FsPasteImageResponse>, (StatusCode, Json<ApiError>)> {
    let session = resolve_session_summary(&state, &id).await?;
    let content_type = headers
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("image/png")
        .to_string();

    match &session.node {
        NodeRef::Local => {
            let path = save_pasted_image(&session.id, &content_type, &body)
                .await
                .map_err(|e| api_err(StatusCode::BAD_REQUEST, "paste_image_error", e.to_string()))?;
            Ok(Json(FsPasteImageResponse { path }))
        }
        NodeRef::RemoteDaemon { endpoint } => {
            let client = state.nodes.client_for(endpoint);
            client
                .paste_image(&session.id, &content_type, body)
                .await
                .map(Json)
                .map_err(|msg| api_err(StatusCode::BAD_GATEWAY, "node_paste_image_error", msg))
        }
        NodeRef::Ssh { .. } => Err(api_err(
            StatusCode::BAD_REQUEST,
            "paste_image_unavailable",
            "Screenshot upload is unavailable on L1 SSH sessions",
        )),
    }
}

#[derive(Debug, Deserialize)]
struct FsQuickOpenQuery {
    #[serde(default)]
    q: String,
    limit: Option<usize>,
}

async fn quick_open_session_files(
    State(state): State<AppState>,
    AxumPath(id): AxumPath<String>,
    Query(query): Query<FsQuickOpenQuery>,
) -> Result<Json<FsQuickOpenResponse>, (StatusCode, Json<ApiError>)> {
    let session = resolve_session_summary(&state, &id).await?;
    let limit = query.limit.unwrap_or(80);
    match &session.node {
        NodeRef::Local => quick_open_files(Path::new(&session.root_path), &query.q, limit)
            .await
            .map(Json)
            .map_err(|e| api_err(StatusCode::BAD_REQUEST, "fs_search_error", e.to_string())),
        NodeRef::RemoteDaemon { endpoint } => state
            .nodes
            .client_for(endpoint)
            .quick_open_files(&session.root_path, &query.q, limit)
            .await
            .map(Json)
            .map_err(|msg| api_err(StatusCode::BAD_GATEWAY, "node_fs_error", msg)),
        NodeRef::Ssh { .. } => Err(api_err(
            StatusCode::BAD_REQUEST,
            "fs_search_unavailable",
            "Quick Open across workspace requires Local or Harbor Node",
        )),
    }
}

#[derive(Debug, Deserialize)]
struct FsSearchQuery {
    #[serde(default)]
    q: String,
    #[serde(default)]
    case_sensitive: bool,
    #[serde(default)]
    regex: bool,
    limit: Option<usize>,
}

async fn search_session_files(
    State(state): State<AppState>,
    AxumPath(id): AxumPath<String>,
    Query(query): Query<FsSearchQuery>,
) -> Result<Json<FsSearchResponse>, (StatusCode, Json<ApiError>)> {
    let session = resolve_session_summary(&state, &id).await?;
    let limit = query.limit.unwrap_or(100);
    match &session.node {
        NodeRef::Local => search_workspace_text(
            Path::new(&session.root_path),
            &query.q,
            query.case_sensitive,
            query.regex,
            limit,
        )
        .await
        .map(Json)
        .map_err(|e| api_err(StatusCode::BAD_REQUEST, "fs_search_error", e.to_string())),
        NodeRef::RemoteDaemon { endpoint } => state
            .nodes
            .client_for(endpoint)
            .search_workspace_text(
                &session.root_path,
                &query.q,
                query.case_sensitive,
                query.regex,
                limit,
            )
            .await
            .map(Json)
            .map_err(|msg| api_err(StatusCode::BAD_GATEWAY, "node_fs_error", msg)),
        NodeRef::Ssh { .. } => Err(api_err(
            StatusCode::BAD_REQUEST,
            "fs_search_unavailable",
            "Full-text workspace search requires Local or Harbor Node",
        )),
    }
}

async fn write_session_file(
    State(state): State<AppState>,
    AxumPath(id): AxumPath<String>,
    Json(req): Json<FsWriteRequest>,
) -> Result<Json<FsWriteResponse>, (StatusCode, Json<ApiError>)> {
    let session = resolve_session_summary(&state, &id).await?;
    match &session.node {
        NodeRef::Local => {
            let fs_driver = LocalWorkspaceFs::new(PathBuf::from(&session.root_path));
            fs_driver
                .write_file(&req.path, &req.content)
                .await
                .map(Json)
                .map_err(|e| api_err(StatusCode::BAD_REQUEST, "fs_write_error", e.to_string()))
        }
        NodeRef::RemoteDaemon { endpoint } => state
            .nodes
            .client_for(endpoint)
            .write_file(&session.root_path, &req)
            .await
            .map(Json)
            .map_err(|msg| api_err(StatusCode::BAD_GATEWAY, "node_fs_error", msg)),
        NodeRef::Ssh { .. } => Err(api_err(
            StatusCode::BAD_REQUEST,
            "fs_write_unavailable",
            "Inline file editing is available on Local and Harbor Node sessions",
        )),
    }
}

async fn session_git_status(
    State(state): State<AppState>,
    AxumPath(id): AxumPath<String>,
) -> Result<Json<ProjectGitStatusResponse>, (StatusCode, Json<ApiError>)> {
    let session = resolve_session_summary(&state, &id).await?;
    match &session.node {
        NodeRef::Local => {
            let root = PathBuf::from(&session.root_path);
            let (_, discovered) = discover_project_repos(&root)
                .map_err(|e| api_err(StatusCode::BAD_REQUEST, "git_error", e.to_string()))?;
            let repos = collect_project_git_status(&root, &discovered)
                .await
                .map_err(|e| {
                    api_err(StatusCode::INTERNAL_SERVER_ERROR, "git_error", e.to_string())
                })?;
            Ok(Json(ProjectGitStatusResponse {
                project_id: session.project_id,
                session_id: Some(session.id),
                repos,
            }))
        }
        NodeRef::RemoteDaemon { endpoint } => {
            let client = state.nodes.client_for(endpoint);
            client
                .git_status(&session.project_id, &session.id, &session.root_path)
                .await
                .map(Json)
                .map_err(|msg| api_err(StatusCode::BAD_GATEWAY, "node_git_error", msg))
        }
        NodeRef::Ssh { .. } => Ok(Json(ProjectGitStatusResponse {
            project_id: session.project_id,
            session_id: Some(session.id),
            repos: Vec::new(),
        })),
    }
}

#[derive(Debug, Deserialize)]
struct GitDiffQuery {
    #[serde(default = "default_repo")]
    repo: String,
    file: Option<String>,
    #[serde(default)]
    staged: bool,
}

fn default_repo() -> String {
    ".".into()
}

async fn session_git_diff(
    State(state): State<AppState>,
    AxumPath(id): AxumPath<String>,
    Query(query): Query<GitDiffQuery>,
) -> Result<Json<GitDiffResponse>, (StatusCode, Json<ApiError>)> {
    let session = resolve_session_summary(&state, &id).await?;
    match &session.node {
        NodeRef::Local => {
            let root = PathBuf::from(&session.root_path);
            get_repo_diff(&root, &query.repo, query.file.as_deref(), query.staged)
                .await
                .map(Json)
                .map_err(|e| api_err(StatusCode::BAD_REQUEST, "git_error", e.to_string()))
        }
        NodeRef::RemoteDaemon { endpoint } => {
            let client = state.nodes.client_for(endpoint);
            client
                .git_diff(
                    &session.root_path,
                    &query.repo,
                    query.file.as_deref(),
                    query.staged,
                )
                .await
                .map(Json)
                .map_err(|msg| api_err(StatusCode::BAD_GATEWAY, "node_git_error", msg))
        }
        NodeRef::Ssh { .. } => Err(api_err(
            StatusCode::BAD_REQUEST,
            "git_unavailable",
            "Git diff via HTTP is unavailable on L1 SSH sessions",
        )),
    }
}

#[derive(Debug, Deserialize)]
struct GitStructuredDiffQuery {
    #[serde(default = "default_repo")]
    repo: String,
    file: Option<String>,
    #[serde(default)]
    staged: bool,
    commit: Option<String>,
}

async fn session_git_structured_diff(
    State(state): State<AppState>,
    AxumPath(id): AxumPath<String>,
    Query(query): Query<GitStructuredDiffQuery>,
) -> Result<Json<GitStructuredDiffResponse>, (StatusCode, Json<ApiError>)> {
    let session = resolve_session_summary(&state, &id).await?;
    match &session.node {
        NodeRef::Local => {
            let root = PathBuf::from(&session.root_path);
            get_structured_diff(
                &root,
                &query.repo,
                query.file.as_deref(),
                query.staged,
                query.commit.as_deref(),
            )
            .await
            .map(Json)
            .map_err(|e| api_err(StatusCode::BAD_REQUEST, "git_error", e.to_string()))
        }
        NodeRef::RemoteDaemon { endpoint } => state
            .nodes
            .client_for(endpoint)
            .git_structured_diff(
                &session.root_path,
                &query.repo,
                query.file.as_deref(),
                query.staged,
                query.commit.as_deref(),
            )
            .await
            .map(Json)
            .map_err(|msg| api_err(StatusCode::BAD_GATEWAY, "node_git_error", msg)),
        NodeRef::Ssh { .. } => Err(api_err(
            StatusCode::BAD_REQUEST,
            "git_unavailable",
            "Git diff via HTTP is unavailable on L1 SSH sessions",
        )),
    }
}

#[derive(Debug, Deserialize)]
struct GitFileChangesQuery {
    path: String,
}

async fn session_git_file_changes(
    State(state): State<AppState>,
    AxumPath(id): AxumPath<String>,
    Query(query): Query<GitFileChangesQuery>,
) -> Result<Json<GitFileLineChangesResponse>, (StatusCode, Json<ApiError>)> {
    let session = resolve_session_summary(&state, &id).await?;
    match &session.node {
        NodeRef::Local => {
            let root = PathBuf::from(&session.root_path);
            get_file_line_changes(&root, &query.path)
                .await
                .map(Json)
                .map_err(|e| api_err(StatusCode::BAD_REQUEST, "git_error", e.to_string()))
        }
        NodeRef::RemoteDaemon { endpoint } => state
            .nodes
            .client_for(endpoint)
            .git_file_line_changes(&session.root_path, &query.path)
            .await
            .map(Json)
            .map_err(|msg| api_err(StatusCode::BAD_GATEWAY, "node_git_error", msg)),
        NodeRef::Ssh { .. } => Ok(Json(GitFileLineChangesResponse {
            rel_path: query.path,
            repo_rel_path: None,
            added: Vec::new(),
            modified: Vec::new(),
            deleted_after: Vec::new(),
        })),
    }
}

#[derive(Debug, Deserialize)]
struct GitRepoQuery {
    #[serde(default = "default_repo")]
    repo: String,
    limit: Option<usize>,
}

async fn session_git_log(
    State(state): State<AppState>,
    AxumPath(id): AxumPath<String>,
    Query(query): Query<GitRepoQuery>,
) -> Result<Json<GitLogResponse>, (StatusCode, Json<ApiError>)> {
    let session = resolve_session_summary(&state, &id).await?;
    let limit = query.limit.unwrap_or(15);
    match &session.node {
        NodeRef::Local => {
            let root = PathBuf::from(&session.root_path);
            get_repo_log(&root, &query.repo, limit)
                .await
                .map(Json)
                .map_err(|e| api_err(StatusCode::BAD_REQUEST, "git_error", e.to_string()))
        }
        NodeRef::RemoteDaemon { endpoint } => {
            let client = state.nodes.client_for(endpoint);
            client
                .git_log(&session.root_path, &query.repo, limit)
                .await
                .map(Json)
                .map_err(|msg| api_err(StatusCode::BAD_GATEWAY, "node_git_error", msg))
        }
        NodeRef::Ssh { .. } => Err(api_err(
            StatusCode::BAD_REQUEST,
            "git_unavailable",
            "Git operations via HTTP are unavailable on L1 SSH sessions",
        )),
    }
}

#[derive(Debug, Deserialize)]
struct GitCommitDiffQuery {
    #[serde(default = "default_repo")]
    repo: String,
    commit: String,
}

async fn session_git_commit_diff(
    State(state): State<AppState>,
    AxumPath(id): AxumPath<String>,
    Query(query): Query<GitCommitDiffQuery>,
) -> Result<Json<GitDiffResponse>, (StatusCode, Json<ApiError>)> {
    let session = resolve_session_summary(&state, &id).await?;
    match &session.node {
        NodeRef::Local => {
            let root = PathBuf::from(&session.root_path);
            get_commit_diff(&root, &query.repo, &query.commit)
                .await
                .map(Json)
                .map_err(|e| api_err(StatusCode::BAD_REQUEST, "git_error", e.to_string()))
        }
        NodeRef::RemoteDaemon { endpoint } => {
            let client = state.nodes.client_for(endpoint);
            client
                .git_commit_diff(&session.root_path, &query.repo, &query.commit)
                .await
                .map(Json)
                .map_err(|msg| api_err(StatusCode::BAD_GATEWAY, "node_git_error", msg))
        }
        NodeRef::Ssh { .. } => Err(api_err(
            StatusCode::BAD_REQUEST,
            "git_unavailable",
            "Git operations via HTTP are unavailable on L1 SSH sessions",
        )),
    }
}

async fn session_git_branches(
    State(state): State<AppState>,
    AxumPath(id): AxumPath<String>,
    Query(query): Query<GitRepoQuery>,
) -> Result<Json<GitBranchesResponse>, (StatusCode, Json<ApiError>)> {
    let session = resolve_session_summary(&state, &id).await?;
    match &session.node {
        NodeRef::Local => {
            let root = PathBuf::from(&session.root_path);
            list_repo_branches(&root, &query.repo)
                .await
                .map(Json)
                .map_err(|e| api_err(StatusCode::BAD_REQUEST, "git_error", e.to_string()))
        }
        NodeRef::RemoteDaemon { endpoint } => {
            let client = state.nodes.client_for(endpoint);
            client
                .git_branches(&session.root_path, &query.repo)
                .await
                .map(Json)
                .map_err(|msg| api_err(StatusCode::BAD_GATEWAY, "node_git_error", msg))
        }
        NodeRef::Ssh { .. } => Err(api_err(
            StatusCode::BAD_REQUEST,
            "git_unavailable",
            "Git operations via HTTP are unavailable on L1 SSH sessions",
        )),
    }
}

async fn session_git_stage(
    State(state): State<AppState>,
    AxumPath(id): AxumPath<String>,
    Json(req): Json<GitStageRequest>,
) -> Result<Json<GitActionResponse>, (StatusCode, Json<ApiError>)> {
    let session = resolve_session_summary(&state, &id).await?;
    match &session.node {
        NodeRef::Local => {
            let root = PathBuf::from(&session.root_path);
            stage_repo_paths(&root, &req.repo_rel_path, &req.paths)
                .await
                .map(Json)
                .map_err(|e| api_err(StatusCode::BAD_REQUEST, "git_error", e.to_string()))
        }
        NodeRef::RemoteDaemon { endpoint } => state
            .nodes
            .client_for(endpoint)
            .git_action(&session.root_path, "stage", &req)
            .await
            .map(Json)
            .map_err(|msg| api_err(StatusCode::BAD_GATEWAY, "node_git_error", msg)),
        NodeRef::Ssh { .. } => Err(api_err(
            StatusCode::BAD_REQUEST,
            "git_unavailable",
            "Git operations via HTTP are unavailable on L1 SSH sessions",
        )),
    }
}

async fn session_git_unstage(
    State(state): State<AppState>,
    AxumPath(id): AxumPath<String>,
    Json(req): Json<GitStageRequest>,
) -> Result<Json<GitActionResponse>, (StatusCode, Json<ApiError>)> {
    let session = resolve_session_summary(&state, &id).await?;
    match &session.node {
        NodeRef::Local => {
            let root = PathBuf::from(&session.root_path);
            unstage_repo_paths(&root, &req.repo_rel_path, &req.paths)
                .await
                .map(Json)
                .map_err(|e| api_err(StatusCode::BAD_REQUEST, "git_error", e.to_string()))
        }
        NodeRef::RemoteDaemon { endpoint } => state
            .nodes
            .client_for(endpoint)
            .git_action(&session.root_path, "unstage", &req)
            .await
            .map(Json)
            .map_err(|msg| api_err(StatusCode::BAD_GATEWAY, "node_git_error", msg)),
        NodeRef::Ssh { .. } => Err(api_err(
            StatusCode::BAD_REQUEST,
            "git_unavailable",
            "Git operations via HTTP are unavailable on L1 SSH sessions",
        )),
    }
}

async fn session_git_discard(
    State(state): State<AppState>,
    AxumPath(id): AxumPath<String>,
    Json(req): Json<GitDiscardRequest>,
) -> Result<Json<GitActionResponse>, (StatusCode, Json<ApiError>)> {
    let session = resolve_session_summary(&state, &id).await?;
    match &session.node {
        NodeRef::Local => {
            let root = PathBuf::from(&session.root_path);
            discard_repo_file(&root, &req.repo_rel_path, &req.path, req.untracked)
                .await
                .map(Json)
                .map_err(|e| api_err(StatusCode::BAD_REQUEST, "git_error", e.to_string()))
        }
        NodeRef::RemoteDaemon { endpoint } => state
            .nodes
            .client_for(endpoint)
            .git_action(&session.root_path, "discard", &req)
            .await
            .map(Json)
            .map_err(|msg| api_err(StatusCode::BAD_GATEWAY, "node_git_error", msg)),
        NodeRef::Ssh { .. } => Err(api_err(
            StatusCode::BAD_REQUEST,
            "git_unavailable",
            "Git operations via HTTP are unavailable on L1 SSH sessions",
        )),
    }
}

async fn session_git_commit(
    State(state): State<AppState>,
    AxumPath(id): AxumPath<String>,
    Json(req): Json<GitCommitRequest>,
) -> Result<Json<GitActionResponse>, (StatusCode, Json<ApiError>)> {
    let session = resolve_session_summary(&state, &id).await?;
    match &session.node {
        NodeRef::Local => {
            let root = PathBuf::from(&session.root_path);
            commit_repo(&root, &req.repo_rel_path, &req.message, req.stage_all)
                .await
                .map(Json)
                .map_err(|e| api_err(StatusCode::BAD_REQUEST, "git_error", e.to_string()))
        }
        NodeRef::RemoteDaemon { endpoint } => state
            .nodes
            .client_for(endpoint)
            .git_action(&session.root_path, "commit", &req)
            .await
            .map(Json)
            .map_err(|msg| api_err(StatusCode::BAD_GATEWAY, "node_git_error", msg)),
        NodeRef::Ssh { .. } => Err(api_err(
            StatusCode::BAD_REQUEST,
            "git_unavailable",
            "Git operations via HTTP are unavailable on L1 SSH sessions",
        )),
    }
}

async fn session_git_checkout(
    State(state): State<AppState>,
    AxumPath(id): AxumPath<String>,
    Json(req): Json<GitCheckoutRequest>,
) -> Result<Json<GitActionResponse>, (StatusCode, Json<ApiError>)> {
    let session = resolve_session_summary(&state, &id).await?;
    match &session.node {
        NodeRef::Local => {
            let root = PathBuf::from(&session.root_path);
            checkout_repo_branch(&root, &req.repo_rel_path, &req.branch, req.create)
                .await
                .map(Json)
                .map_err(|e| api_err(StatusCode::BAD_REQUEST, "git_error", e.to_string()))
        }
        NodeRef::RemoteDaemon { endpoint } => state
            .nodes
            .client_for(endpoint)
            .git_action(&session.root_path, "checkout", &req)
            .await
            .map(Json)
            .map_err(|msg| api_err(StatusCode::BAD_GATEWAY, "node_git_error", msg)),
        NodeRef::Ssh { .. } => Err(api_err(
            StatusCode::BAD_REQUEST,
            "git_unavailable",
            "Git operations via HTTP are unavailable on L1 SSH sessions",
        )),
    }
}

async fn session_git_sync(
    State(state): State<AppState>,
    AxumPath(id): AxumPath<String>,
    Json(req): Json<GitSyncRequest>,
) -> Result<Json<GitActionResponse>, (StatusCode, Json<ApiError>)> {
    let session = resolve_session_summary(&state, &id).await?;
    match &session.node {
        NodeRef::Local => {
            let root = PathBuf::from(&session.root_path);
            sync_repo(&root, &req.repo_rel_path, req.action)
                .await
                .map(Json)
                .map_err(|e| api_err(StatusCode::BAD_REQUEST, "git_error", e.to_string()))
        }
        NodeRef::RemoteDaemon { endpoint } => state
            .nodes
            .client_for(endpoint)
            .git_action(&session.root_path, "sync", &req)
            .await
            .map(Json)
            .map_err(|msg| api_err(StatusCode::BAD_GATEWAY, "node_git_error", msg)),
        NodeRef::Ssh { .. } => Err(api_err(
            StatusCode::BAD_REQUEST,
            "git_unavailable",
            "Git operations via HTTP are unavailable on L1 SSH sessions",
        )),
    }
}

async fn list_session_forwards(
    State(state): State<AppState>,
    AxumPath(id): AxumPath<String>,
) -> Result<Json<Vec<PortForwardStatus>>, (StatusCode, Json<ApiError>)> {
    let session = resolve_session_summary(&state, &id).await?;
    match &session.node {
        NodeRef::Ssh { ssh_host } => {
            let list = state
                .ssh
                .list_forwards_for_target(
                    &session.project_id,
                    Some(&session.id),
                    ssh_host,
                    &session.root_path,
                    &session.forwards,
                )
                .await;
            Ok(Json(list))
        }
        _ => Ok(Json(Vec::new())),
    }
}

async fn start_session_forward(
    State(state): State<AppState>,
    AxumPath((id, name)): AxumPath<(String, String)>,
) -> Result<Json<PortForwardStatus>, (StatusCode, Json<ApiError>)> {
    let session = resolve_session_summary(&state, &id).await?;
    let NodeRef::Ssh { ssh_host } = &session.node else {
        return Err(api_err(
            StatusCode::BAD_REQUEST,
            "not_ssh_session",
            "Port forwarding requires an SSH session",
        ));
    };
    let forward = session
        .forwards
        .iter()
        .find(|f| f.name == name)
        .ok_or_else(|| {
            api_err(
                StatusCode::NOT_FOUND,
                "not_found",
                format!("Forward '{name}' not declared for this target"),
            )
        })?;
    state
        .ssh
        .start_forward_for_target(
            &session.project_id,
            Some(&session.id),
            ssh_host,
            &session.root_path,
            forward,
        )
        .await
        .map(Json)
        .map_err(|msg| api_err(StatusCode::BAD_GATEWAY, "ssh_forward_error", msg))
}

async fn stop_session_forward(
    State(state): State<AppState>,
    AxumPath((id, name)): AxumPath<(String, String)>,
) -> Result<Json<PortForwardStatus>, (StatusCode, Json<ApiError>)> {
    let session = resolve_session_summary(&state, &id).await?;
    let NodeRef::Ssh { ssh_host } = &session.node else {
        return Err(api_err(
            StatusCode::BAD_REQUEST,
            "not_ssh_session",
            "Port forwarding requires an SSH session",
        ));
    };
    state
        .ssh
        .stop_forward_for_target(
            &session.project_id,
            Some(&session.id),
            ssh_host,
            &session.root_path,
            &name,
        )
        .await
        .map(Json)
        .map_err(|msg| api_err(StatusCode::BAD_REQUEST, "ssh_forward_error", msg))
}

async fn paste_session(
    State(state): State<AppState>,
    AxumPath(id): AxumPath<String>,
    Json(req): Json<PasteSessionRequest>,
) -> Result<StatusCode, (StatusCode, Json<ApiError>)> {
    let uuid = Uuid::parse_str(&id)
        .map_err(|_| api_err(StatusCode::BAD_REQUEST, "invalid_id", "Invalid session UUID"))?;
    if state.pty.bracketed_paste(uuid, &req.text, req.submit).is_ok() {
        return Ok(StatusCode::NO_CONTENT);
    }
    if let Some(client) = state.nodes.client_for_session(uuid) {
        client
            .paste_session(uuid, &req)
            .await
            .map(|_| StatusCode::NO_CONTENT)
            .map_err(|msg| api_err(StatusCode::BAD_GATEWAY, "node_paste_error", msg))
    } else {
        Err(api_err(
            StatusCode::BAD_REQUEST,
            "pty_write_error",
            format!("session '{id}' is not active"),
        ))
    }
}

async fn agent_hook(
    State(state): State<AppState>,
    Json(req): Json<AgentHookRequest>,
) -> Result<StatusCode, (StatusCode, Json<ApiError>)> {
    let uuid = Uuid::parse_str(req.session_id.trim())
        .map_err(|_| api_err(StatusCode::BAD_REQUEST, "invalid_id", "Invalid session UUID"))?;
    if state
        .pty
        .apply_hook_state(uuid, req.state, req.message.clone(), req.title.clone())
        .is_ok()
    {
        return Ok(StatusCode::NO_CONTENT);
    }
    if let Some(client) = state.nodes.client_for_session(uuid) {
        match client.apply_hook(&req).await {
            Ok(true) => return Ok(StatusCode::NO_CONTENT),
            Ok(false) => {}
            Err(msg) => return Err(api_err(StatusCode::BAD_GATEWAY, "node_hook_error", msg)),
        }
    }
    Err(api_err(
        StatusCode::NOT_FOUND,
        "not_found",
        format!("session '{}' not found", req.session_id),
    ))
}

fn encode_pty_output_frame(session_id: Uuid, chunk: &[u8]) -> Bytes {
    let mut buf = BytesMut::with_capacity(1 + 16 + chunk.len());
    buf.put_u8(FRAME_PTY_OUTPUT);
    buf.put_slice(session_id.as_bytes());
    buf.put_slice(chunk);
    buf.freeze()
}

async fn ws_handler(ws: WebSocketUpgrade, State(state): State<AppState>) -> impl IntoResponse {
    ws.on_upgrade(move |socket| serve_ws(socket, state.pty, state.events_tx, Some(state.nodes)))
}

pub async fn serve_ws(
    socket: WebSocket,
    pty: PtyManager,
    events_tx: broadcast::Sender<WsServerEvent>,
    nodes: Option<NodeManager>,
) {
    let (mut ws_sink, mut ws_stream) = socket.split();
    let (out_tx, mut out_rx) = mpsc::channel::<Message>(512);

    let hello = WsServerEvent::Hello {
        version: env!("CARGO_PKG_VERSION").into(),
        protocol_version: PROTOCOL_VERSION,
    };
    if let Ok(text) = serde_json::to_string(&hello) {
        let _ = out_tx.send(Message::Text(text.into())).await;
    }

    let writer_task = tokio::spawn(async move {
        while let Some(msg) = out_rx.recv().await {
            if ws_sink.send(msg).await.is_err() {
                break;
            }
        }
    });

    let mut events_rx = events_tx.subscribe();
    let events_out_tx = out_tx.clone();
    let events_task = tokio::spawn(async move {
        while let Ok(evt) = events_rx.recv().await {
            if let Ok(text) = serde_json::to_string(&evt)
                && events_out_tx.send(Message::Text(text.into())).await.is_err()
            {
                break;
            }
        }
    });

    let mut pty_subs: HashMap<Uuid, tokio::task::JoinHandle<()>> = HashMap::new();

    while let Some(Ok(msg)) = ws_stream.next().await {
        match msg {
            Message::Text(text) => {
                if let Ok(evt) = serde_json::from_str::<WsClientEvent>(&text) {
                    match evt {
                        WsClientEvent::Ping { timestamp_ms } => {
                            if let Ok(pong) =
                                serde_json::to_string(&WsServerEvent::Pong { timestamp_ms })
                            {
                                let _ = out_tx.send(Message::Text(pong.into())).await;
                            }
                        }
                        WsClientEvent::SubscribeSession { session_id } => {
                            if let Ok(uuid) = Uuid::parse_str(&session_id) {
                                if let Some(prev) = pty_subs.remove(&uuid) {
                                    prev.abort();
                                }
                                if let Some((snapshot, mut live_rx)) = pty.subscribe(uuid) {
                                    let sub_tx = out_tx.clone();
                                    let handle = tokio::spawn(async move {
                                        for slice in snapshot.chunks(PTY_MAX_FRAME_BYTES) {
                                            let frame = encode_pty_output_frame(uuid, slice);
                                            if sub_tx.send(Message::Binary(frame)).await.is_err() {
                                                return;
                                            }
                                        }
                                        let mut pending = BytesMut::with_capacity(8192);
                                        loop {
                                            let first = match live_rx.recv().await {
                                                Ok(chunk) => chunk,
                                                Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {
                                                    continue;
                                                }
                                                Err(_) => break,
                                            };
                                            pending.clear();
                                            pending.extend_from_slice(&first);

                                            if pending.len() < PTY_MAX_FRAME_BYTES {
                                                let timer = tokio::time::sleep(PTY_COALESCE_WINDOW);
                                                tokio::pin!(timer);
                                                loop {
                                                    tokio::select! {
                                                        _ = &mut timer => break,
                                                        res = live_rx.recv() => {
                                                            match res {
                                                                Ok(chunk) => {
                                                                    pending.extend_from_slice(&chunk);
                                                                    if pending.len() >= PTY_MAX_FRAME_BYTES {
                                                                        break;
                                                                    }
                                                                }
                                                                Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {
                                                                    continue;
                                                                }
                                                                Err(_) => break,
                                                            }
                                                        }
                                                    }
                                                }
                                            }

                                            for slice in pending.chunks(PTY_MAX_FRAME_BYTES) {
                                                let frame = encode_pty_output_frame(uuid, slice);
                                                if sub_tx
                                                    .send(Message::Binary(frame))
                                                    .await
                                                    .is_err()
                                                {
                                                    return;
                                                }
                                            }
                                        }
                                    });
                                    pty_subs.insert(uuid, handle);
                                } else if let Some(node_mgr) = nodes.as_ref()
                                    && let Some(client) = node_mgr.client_for_session(uuid)
                                    && let Ok(mut remote_rx) = client.subscribe_pty_stream(uuid).await
                                {
                                    let sub_tx = out_tx.clone();
                                    let handle = tokio::spawn(async move {
                                        while let Some(frame) = remote_rx.recv().await {
                                            if sub_tx.send(Message::Binary(frame)).await.is_err() {
                                                break;
                                            }
                                        }
                                    });
                                    pty_subs.insert(uuid, handle);
                                }
                            }
                        }
                        WsClientEvent::UnsubscribeSession { session_id } => {
                            if let Ok(uuid) = Uuid::parse_str(&session_id)
                                && let Some(handle) = pty_subs.remove(&uuid)
                            {
                                handle.abort();
                            }
                        }
                    }
                }
            }
            Message::Binary(data) => {
                if data.len() >= 17 {
                    let frame_type = data[0];
                    if let Ok(uuid) = Uuid::from_slice(&data[1..17]) {
                        let payload = &data[17..];
                        let handled_locally = match frame_type {
                            FRAME_PTY_INPUT => pty.write_input(uuid, payload).is_ok(),
                            FRAME_PTY_RESIZE if payload.len() >= 4 => {
                                let cols = u16::from_be_bytes([payload[0], payload[1]]);
                                let rows = u16::from_be_bytes([payload[2], payload[3]]);
                                pty.resize(uuid, cols, rows).is_ok()
                            }
                            _ => false,
                        };
                        if !handled_locally
                            && matches!(frame_type, FRAME_PTY_INPUT | FRAME_PTY_RESIZE)
                            && let Some(node_mgr) = nodes.as_ref()
                        {
                            node_mgr.forward_binary_if_remote(uuid, data);
                        }
                    }
                }
            }
            Message::Close(_) => break,
            _ => {}
        }
    }

    for (_, handle) in pty_subs {
        handle.abort();
    }
    events_task.abort();
    writer_task.abort();
}
