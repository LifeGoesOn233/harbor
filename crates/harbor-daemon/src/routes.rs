use std::collections::HashMap;
use std::path::PathBuf;

use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::response::IntoResponse;
use axum::routing::{delete, get, post};
use axum::{Json, Router};
use bytes::{BufMut, Bytes, BytesMut};
use futures_util::{SinkExt, StreamExt};
use harbor_core::fs::{LocalWorkspaceFs, WorkspaceFs};
use harbor_core::git::{collect_project_git_status, get_repo_diff};
use harbor_core::preset::builtin_presets;
use harbor_core::ssh_config::discover_ssh_hosts;
use harbor_protocol::{
    AgentHookRequest, AgentPreset, ApiError, CreateSessionRequest, FRAME_PTY_INPUT,
    FRAME_PTY_OUTPUT, FRAME_PTY_RESIZE, FsListResponse, FsReadResponse, GitDiffResponse,
    HealthResponse, PROTOCOL_VERSION, PasteSessionRequest, PortForwardStatus, Project,
    ProjectGitStatusResponse, RegisterProjectRequest, SessionSummary, SshHostEntry, WsClientEvent,
    WsServerEvent,
};
use serde::Deserialize;
use tokio::sync::mpsc;
use tower_http::cors::CorsLayer;
use tower_http::trace::TraceLayer;
use uuid::Uuid;

use crate::state::AppState;

const PTY_COALESCE_WINDOW: std::time::Duration = std::time::Duration::from_millis(4);
const PTY_MAX_FRAME_BYTES: usize = 64 * 1024;

pub fn build_router(state: AppState) -> Router {
    Router::new()
        .route("/api/health", get(health))
        .route("/api/presets", get(list_presets))
        .route("/api/ssh/hosts", get(list_ssh_hosts))
        .route("/api/projects", get(list_projects).post(register_project))
        .route("/api/projects/{id}", delete(delete_project))
        .route("/api/projects/{id}/fs/list", get(list_project_files))
        .route("/api/projects/{id}/fs/read", get(read_project_file))
        .route("/api/projects/{id}/git/status", get(project_git_status))
        .route("/api/projects/{id}/git/diff", get(project_git_diff))
        .route(
            "/api/projects/{id}/remotes/{remote_id}/forwards",
            get(list_remote_forwards),
        )
        .route(
            "/api/projects/{id}/remotes/{remote_id}/forwards/{name}/start",
            post(start_remote_forward),
        )
        .route(
            "/api/projects/{id}/remotes/{remote_id}/forwards/{name}/stop",
            post(stop_remote_forward),
        )
        .route("/api/sessions", get(list_sessions).post(create_session))
        .route("/api/sessions/{id}", delete(delete_session))
        .route("/api/sessions/{id}/paste", post(paste_session))
        .route("/api/hooks/agent", post(agent_hook))
        .route("/ws", get(ws_handler))
        .layer(CorsLayer::permissive())
        .layer(TraceLayer::new_for_http())
        .with_state(state)
}

fn api_err(status: StatusCode, code: &str, message: impl Into<String>) -> (StatusCode, Json<ApiError>) {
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

async fn list_ssh_hosts() -> Json<Vec<SshHostEntry>> {
    Json(discover_ssh_hosts())
}

async fn list_projects(
    State(state): State<AppState>,
) -> Result<Json<Vec<Project>>, (StatusCode, Json<ApiError>)> {
    state
        .list_projects()
        .map(Json)
        .map_err(|msg| api_err(StatusCode::INTERNAL_SERVER_ERROR, "db_error", msg))
}

async fn register_project(
    State(state): State<AppState>,
    Json(req): Json<RegisterProjectRequest>,
) -> Result<(StatusCode, Json<Project>), (StatusCode, Json<ApiError>)> {
    state
        .register_project(&req.root_path, req.name)
        .map(|p| (StatusCode::CREATED, Json(p)))
        .map_err(|(code, msg)| {
            let status = StatusCode::from_u16(code).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
            api_err(status, &format!("http_{code}"), msg)
        })
}

async fn delete_project(
    State(state): State<AppState>,
    Path(id): Path<String>,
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

fn load_project_or_404(
    state: &AppState,
    id: &str,
) -> Result<Project, (StatusCode, Json<ApiError>)> {
    state
        .get_project(id)
        .map_err(|msg| api_err(StatusCode::INTERNAL_SERVER_ERROR, "db_error", msg))?
        .ok_or_else(|| {
            api_err(
                StatusCode::NOT_FOUND,
                "not_found",
                format!("Project '{id}' not found"),
            )
        })
}

#[derive(Debug, Deserialize)]
struct FsQuery {
    #[serde(default)]
    path: String,
    remote_id: Option<String>,
}

async fn list_project_files(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Query(query): Query<FsQuery>,
) -> Result<Json<FsListResponse>, (StatusCode, Json<ApiError>)> {
    let project = load_project_or_404(&state, &id)?;
    if let Some(remote_id) = query.remote_id.as_deref().filter(|r| !r.is_empty() && *r != "local") {
        let remote = project
            .remotes
            .iter()
            .find(|r| r.id == remote_id)
            .ok_or_else(|| {
                api_err(
                    StatusCode::NOT_FOUND,
                    "remote_not_found",
                    format!("Remote target '{remote_id}' not found"),
                )
            })?;
        return state
            .ssh
            .list_dir(&remote.ssh_host, &remote.remote_path, &query.path)
            .await
            .map(Json)
            .map_err(|e| api_err(StatusCode::BAD_GATEWAY, "sftp_error", e.to_string()));
    }

    let fs_driver = LocalWorkspaceFs::new(PathBuf::from(project.root_path));
    fs_driver
        .list_dir(&query.path)
        .await
        .map(Json)
        .map_err(|e| api_err(StatusCode::BAD_REQUEST, "fs_error", e.to_string()))
}

async fn read_project_file(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Query(query): Query<FsQuery>,
) -> Result<Json<FsReadResponse>, (StatusCode, Json<ApiError>)> {
    let project = load_project_or_404(&state, &id)?;
    if let Some(remote_id) = query.remote_id.as_deref().filter(|r| !r.is_empty() && *r != "local") {
        let remote = project
            .remotes
            .iter()
            .find(|r| r.id == remote_id)
            .ok_or_else(|| {
                api_err(
                    StatusCode::NOT_FOUND,
                    "remote_not_found",
                    format!("Remote target '{remote_id}' not found"),
                )
            })?;
        return state
            .ssh
            .read_file(&remote.ssh_host, &remote.remote_path, &query.path)
            .await
            .map(Json)
            .map_err(|e| api_err(StatusCode::BAD_GATEWAY, "sftp_error", e.to_string()));
    }

    let fs_driver = LocalWorkspaceFs::new(PathBuf::from(project.root_path));
    fs_driver
        .read_file(&query.path)
        .await
        .map(Json)
        .map_err(|e| api_err(StatusCode::BAD_REQUEST, "fs_error", e.to_string()))
}

async fn project_git_status(
    State(state): State<AppState>,
    Path(id): Path<String>,
) -> Result<Json<ProjectGitStatusResponse>, (StatusCode, Json<ApiError>)> {
    let project = load_project_or_404(&state, &id)?;
    let root = PathBuf::from(&project.root_path);
    let repos = collect_project_git_status(&root, &project.repos)
        .await
        .map_err(|e| api_err(StatusCode::INTERNAL_SERVER_ERROR, "git_error", e.to_string()))?;
    Ok(Json(ProjectGitStatusResponse {
        project_id: project.id,
        repos,
    }))
}

#[derive(Debug, Deserialize)]
struct GitDiffQuery {
    #[serde(default = "default_dot")]
    repo: String,
    file: Option<String>,
    #[serde(default)]
    staged: bool,
}

fn default_dot() -> String {
    ".".into()
}

async fn project_git_diff(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Query(query): Query<GitDiffQuery>,
) -> Result<Json<GitDiffResponse>, (StatusCode, Json<ApiError>)> {
    let project = load_project_or_404(&state, &id)?;
    let root = PathBuf::from(&project.root_path);
    get_repo_diff(&root, &query.repo, query.file.as_deref(), query.staged)
        .await
        .map(Json)
        .map_err(|e| api_err(StatusCode::BAD_REQUEST, "git_error", e.to_string()))
}

async fn list_remote_forwards(
    State(state): State<AppState>,
    Path((id, remote_id)): Path<(String, String)>,
) -> Result<Json<Vec<PortForwardStatus>>, (StatusCode, Json<ApiError>)> {
    let project = load_project_or_404(&state, &id)?;
    if !project.remotes.iter().any(|r| r.id == remote_id) {
        return Err(api_err(
            StatusCode::NOT_FOUND,
            "remote_not_found",
            format!("Remote target '{remote_id}' not found"),
        ));
    }
    Ok(Json(state.ssh.list_forwards(&project, &remote_id).await))
}

async fn start_remote_forward(
    State(state): State<AppState>,
    Path((id, remote_id, name)): Path<(String, String, String)>,
) -> Result<Json<PortForwardStatus>, (StatusCode, Json<ApiError>)> {
    let project = load_project_or_404(&state, &id)?;
    let remote = project
        .remotes
        .iter()
        .find(|r| r.id == remote_id)
        .ok_or_else(|| {
            api_err(
                StatusCode::NOT_FOUND,
                "remote_not_found",
                format!("Remote target '{remote_id}' not found"),
            )
        })?;
    let forward = remote
        .forwards
        .iter()
        .find(|f| f.name == name)
        .ok_or_else(|| {
            api_err(
                StatusCode::NOT_FOUND,
                "forward_not_found",
                format!("Port forward '{name}' not found"),
            )
        })?;

    state
        .ssh
        .start_forward(&project.id, remote, forward)
        .await
        .map(Json)
        .map_err(|msg| api_err(StatusCode::BAD_GATEWAY, "ssh_forward_error", msg))
}

async fn stop_remote_forward(
    State(state): State<AppState>,
    Path((id, remote_id, name)): Path<(String, String, String)>,
) -> Result<Json<PortForwardStatus>, (StatusCode, Json<ApiError>)> {
    let project = load_project_or_404(&state, &id)?;
    state
        .ssh
        .stop_forward(&project.id, &remote_id, &name)
        .await
        .map(Json)
        .map_err(|msg| api_err(StatusCode::BAD_REQUEST, "ssh_forward_error", msg))
}

#[derive(Debug, Deserialize)]
struct SessionListQuery {
    project_id: Option<String>,
}

async fn list_sessions(
    State(state): State<AppState>,
    Query(query): Query<SessionListQuery>,
) -> Json<Vec<SessionSummary>> {
    Json(state.pty.list_sessions(query.project_id.as_deref()))
}

async fn create_session(
    State(state): State<AppState>,
    Json(req): Json<CreateSessionRequest>,
) -> Result<(StatusCode, Json<SessionSummary>), (StatusCode, Json<ApiError>)> {
    let project = load_project_or_404(&state, &req.project_id)?;
    let remote = match req.remote_target_id.as_deref() {
        Some(rid) => {
            let found = project.remotes.iter().find(|r| r.id == rid).cloned().ok_or_else(|| {
                api_err(
                    StatusCode::NOT_FOUND,
                    "remote_not_found",
                    format!("Remote target '{rid}' not found"),
                )
            })?;
            Some(found)
        }
        None => None,
    };
    let root = PathBuf::from(&project.root_path);
    state
        .pty
        .spawn_session(&root, remote.as_ref(), req)
        .map(|s| (StatusCode::CREATED, Json(s)))
        .map_err(|msg| api_err(StatusCode::BAD_REQUEST, "pty_spawn_error", msg))
}

async fn delete_session(
    State(state): State<AppState>,
    Path(id): Path<String>,
) -> Result<StatusCode, (StatusCode, Json<ApiError>)> {
    let uuid = Uuid::parse_str(&id)
        .map_err(|_| api_err(StatusCode::BAD_REQUEST, "invalid_id", "Invalid session UUID"))?;
    match state.pty.kill_session(uuid) {
        Ok(true) => Ok(StatusCode::NO_CONTENT),
        Ok(false) => Err(api_err(
            StatusCode::NOT_FOUND,
            "not_found",
            format!("Session '{id}' not found"),
        )),
        Err(msg) => Err(api_err(StatusCode::INTERNAL_SERVER_ERROR, "pty_error", msg)),
    }
}

async fn paste_session(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Json(req): Json<PasteSessionRequest>,
) -> Result<StatusCode, (StatusCode, Json<ApiError>)> {
    let uuid = Uuid::parse_str(&id)
        .map_err(|_| api_err(StatusCode::BAD_REQUEST, "invalid_id", "Invalid session UUID"))?;
    state
        .pty
        .bracketed_paste(uuid, &req.text, req.submit)
        .map(|_| StatusCode::NO_CONTENT)
        .map_err(|msg| api_err(StatusCode::BAD_REQUEST, "pty_write_error", msg))
}

async fn agent_hook(
    State(state): State<AppState>,
    Json(req): Json<AgentHookRequest>,
) -> Result<StatusCode, (StatusCode, Json<ApiError>)> {
    let uuid = Uuid::parse_str(req.session_id.trim())
        .map_err(|_| api_err(StatusCode::BAD_REQUEST, "invalid_id", "Invalid session UUID"))?;
    state
        .pty
        .apply_hook_state(uuid, req.state, req.message)
        .map(|_| StatusCode::NO_CONTENT)
        .map_err(|msg| api_err(StatusCode::NOT_FOUND, "not_found", msg))
}

fn encode_pty_output_frame(session_id: Uuid, chunk: &[u8]) -> Bytes {
    let mut buf = BytesMut::with_capacity(1 + 16 + chunk.len());
    buf.put_u8(FRAME_PTY_OUTPUT);
    buf.put_slice(session_id.as_bytes());
    buf.put_slice(chunk);
    buf.freeze()
}

async fn ws_handler(ws: WebSocketUpgrade, State(state): State<AppState>) -> impl IntoResponse {
    ws.on_upgrade(move |socket| handle_ws(socket, state))
}

async fn handle_ws(socket: WebSocket, state: AppState) {
    let (mut ws_sink, mut ws_stream) = socket.split();
    let (out_tx, mut out_rx) = mpsc::channel::<Message>(512);

    // Send initial handshake
    let hello = WsServerEvent::Hello {
        version: env!("CARGO_PKG_VERSION").into(),
        protocol_version: PROTOCOL_VERSION,
    };
    if let Ok(text) = serde_json::to_string(&hello) {
        let _ = out_tx.send(Message::Text(text.into())).await;
    }

    // Dedicated writer task draining `out_rx` into the WebSocket sink
    let writer_task = tokio::spawn(async move {
        while let Some(msg) = out_rx.recv().await {
            if ws_sink.send(msg).await.is_err() {
                break;
            }
        }
    });

    // Forward global daemon control events
    let mut events_rx = state.events_tx.subscribe();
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

    // Per-connection PTY session stream subscriptions (aborted on disconnect; PTYs stay alive!)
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
                                if let Some((snapshot, mut live_rx)) = state.pty.subscribe(uuid) {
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
                        match frame_type {
                            FRAME_PTY_INPUT => {
                                let _ = state.pty.write_input(uuid, payload);
                            }
                            FRAME_PTY_RESIZE if payload.len() >= 4 => {
                                let cols = u16::from_be_bytes([payload[0], payload[1]]);
                                let rows = u16::from_be_bytes([payload[2], payload[3]]);
                                let _ = state.pty.resize(uuid, cols, rows);
                            }
                            _ => {}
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
