use std::collections::{HashMap, HashSet, VecDeque};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::{Duration, Instant};

use axum::extract::ws::WebSocketUpgrade;
use axum::extract::{DefaultBodyLimit, Path, Query, State};
use axum::http::{HeaderMap, StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::routing::{delete, get, post};
use axum::{Json, Router};
use bytes::Bytes;
use futures_util::{SinkExt, StreamExt};
use harbor_core::discovery::discover_project_repos;
use harbor_core::fs::{
    LocalWorkspaceFs, MAX_RAW_FILE_BYTES, MAX_WRITE_FILE_BYTES, WorkspaceFs, save_pasted_image,
};
use harbor_core::git::{
    checkout_repo_branch, collect_project_git_status, commit_repo, discard_repo_file,
    get_commit_diff, get_file_line_changes, get_repo_diff, get_repo_log, get_structured_diff,
    list_repo_branches, stage_repo_paths, sync_repo, unstage_repo_paths,
};
use harbor_core::search::{quick_open_files, search_workspace_text};
use harbor_protocol::{
    AgentHookRequest, ApiError, CreateSessionRequest, FsListResponse, FsPasteImageResponse,
    FsQuickOpenResponse, FsReadResponse, FsSearchResponse, FsWriteRequest, FsWriteResponse,
    GitActionResponse, GitBranchesResponse, GitCheckoutRequest, GitCommitRequest, GitDiffResponse,
    GitDiscardRequest, GitFileLineChangesResponse, GitLogResponse, GitStageRequest,
    GitStructuredDiffResponse, GitSyncRequest, HealthResponse, NodeCreateSessionRequest,
    NodeDiscoverResponse, NodeRef, PROTOCOL_VERSION, PasteSessionRequest, ProjectGitStatusResponse,
    SessionCapabilities, SessionFacts, SessionSummary, WsClientEvent, WsServerEvent,
};
use serde::{Deserialize, Serialize};
use tokio::sync::{Mutex, broadcast, mpsc};
use tokio::task::JoinHandle;
use tokio_tungstenite::connect_async;
use tokio_tungstenite::tungstenite::Message as TungsteniteMsg;
use tower_http::cors::CorsLayer;
use tower_http::trace::TraceLayer;
use uuid::Uuid;

use crate::pty::{PtyManager, SpawnSessionTarget};
use crate::routes::{serve_local_raw_file, serve_ws};

/// Runtime state for `harbor-daemon --mode node` (stateless worker owning only local PTY/FS/Git).
#[derive(Clone)]
pub struct NodeRuntime {
    pub data_dir: PathBuf,
    pub started_at: Instant,
    pub events_tx: broadcast::Sender<WsServerEvent>,
    pub pty: PtyManager,
}

impl NodeRuntime {
    pub fn open(data_dir: PathBuf, daemon_url: String) -> Self {
        let (events_tx, _) = broadcast::channel(1024);
        let pty = PtyManager::new(events_tx.clone(), daemon_url);
        Self {
            data_dir,
            started_at: Instant::now(),
            events_tx,
            pty,
        }
    }

    pub fn shutdown(&self) {
        self.pty.kill_all_sessions();
    }
}

pub fn build_node_router(state: NodeRuntime) -> Router {
    Router::new()
        .route("/api/health", get(node_health))
        .route("/node/health", get(node_health))
        .route("/node/discover", get(node_discover))
        .route("/node/fs/list", get(node_fs_list))
        .route("/node/fs/read", get(node_fs_read))
        .route("/node/fs/raw", get(node_fs_raw))
        .route("/node/fs/gallery-asset", get(node_fs_raw))
        .route("/node/fs/files", get(node_fs_files))
        .route("/node/fs/search", get(node_fs_search))
        .route(
            "/node/fs/write",
            post(node_fs_write).layer(DefaultBodyLimit::max(MAX_WRITE_FILE_BYTES + 4096)),
        )
        .route(
            "/node/fs/paste-image",
            post(node_fs_paste_image).layer(DefaultBodyLimit::max(MAX_RAW_FILE_BYTES + 4096)),
        )
        .route("/node/git/status", get(node_git_status))
        .route("/node/git/diff", get(node_git_diff))
        .route("/node/git/structured-diff", get(node_git_structured_diff))
        .route("/node/git/file-changes", get(node_git_file_changes))
        .route("/node/git/log", get(node_git_log))
        .route("/node/git/commit-diff", get(node_git_commit_diff))
        .route("/node/git/branches", get(node_git_branches))
        .route("/node/git/stage", post(node_git_stage))
        .route("/node/git/unstage", post(node_git_unstage))
        .route("/node/git/discard", post(node_git_discard))
        .route("/node/git/commit", post(node_git_commit))
        .route("/node/git/checkout", post(node_git_checkout))
        .route("/node/git/sync", post(node_git_sync))
        .route(
            "/node/sessions",
            get(node_list_sessions).post(node_create_session),
        )
        .route("/node/sessions/{id}", delete(node_delete_session))
        .route("/node/sessions/{id}/paste", post(node_paste_session))
        .route("/node/hooks/agent", post(node_agent_hook))
        .route("/api/hooks/agent", post(node_agent_hook))
        .route("/node/ws", get(node_ws_handler))
        .route("/ws", get(node_ws_handler))
        .layer(CorsLayer::permissive())
        .layer(TraceLayer::new_for_http())
        .with_state(state)
}

fn node_err(status: StatusCode, code: &str, message: impl Into<String>) -> (StatusCode, Json<ApiError>) {
    (
        status,
        Json(ApiError {
            code: code.into(),
            message: message.into(),
        }),
    )
}

async fn node_health(State(state): State<NodeRuntime>) -> Json<HealthResponse> {
    Json(HealthResponse {
        status: "ok".into(),
        mode: "node".into(),
        version: env!("CARGO_PKG_VERSION").into(),
        protocol_version: PROTOCOL_VERSION,
        pid: std::process::id(),
        uptime_secs: state.started_at.elapsed().as_secs(),
        data_dir: state.data_dir.to_string_lossy().into_owned(),
    })
}

#[derive(Debug, Deserialize)]
struct RootPathQuery {
    root_path: String,
}

async fn node_discover(
    Query(q): Query<RootPathQuery>,
) -> Result<Json<NodeDiscoverResponse>, (StatusCode, Json<ApiError>)> {
    let root = PathBuf::from(&q.root_path);
    if !root.is_dir() {
        return Err(node_err(
            StatusCode::BAD_REQUEST,
            "invalid_root",
            format!("Remote path '{}' is not a directory", q.root_path),
        ));
    }
    let repos = discover_project_repos(&root)
        .map_err(|e| node_err(StatusCode::INTERNAL_SERVER_ERROR, "discover_error", e.to_string()))?;
    Ok(Json(NodeDiscoverResponse { repos }))
}

#[derive(Debug, Deserialize)]
struct NodeFsQuery {
    root_path: String,
    #[serde(default)]
    path: String,
}

async fn node_fs_list(
    Query(q): Query<NodeFsQuery>,
) -> Result<Json<FsListResponse>, (StatusCode, Json<ApiError>)> {
    let fs_driver = LocalWorkspaceFs::new(PathBuf::from(&q.root_path));
    fs_driver
        .list_dir(&q.path)
        .await
        .map(Json)
        .map_err(|e| node_err(StatusCode::BAD_REQUEST, "fs_error", e.to_string()))
}

async fn node_fs_read(
    Query(q): Query<NodeFsQuery>,
) -> Result<Json<FsReadResponse>, (StatusCode, Json<ApiError>)> {
    let fs_driver = LocalWorkspaceFs::new(PathBuf::from(&q.root_path));
    fs_driver
        .read_file(&q.path)
        .await
        .map(Json)
        .map_err(|e| node_err(StatusCode::BAD_REQUEST, "fs_error", e.to_string()))
}

async fn node_fs_raw(
    route: axum::extract::MatchedPath,
    headers: HeaderMap,
    Query(q): Query<NodeFsQuery>,
) -> Result<Response, (StatusCode, Json<ApiError>)> {
    let gallery = route.as_str().ends_with("/gallery-asset");
    serve_local_raw_file(std::path::Path::new(&q.root_path), &q.path, &headers, gallery).await
}

#[derive(Debug, Deserialize)]
struct NodePasteImageQuery {
    session_id: String,
}

async fn node_fs_paste_image(
    Query(q): Query<NodePasteImageQuery>,
    headers: HeaderMap,
    body: Bytes,
) -> Result<Json<FsPasteImageResponse>, (StatusCode, Json<ApiError>)> {
    let content_type = headers
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("image/png");
    let path = save_pasted_image(&q.session_id, content_type, &body)
        .await
        .map_err(|e| node_err(StatusCode::BAD_REQUEST, "paste_image_error", e.to_string()))?;
    Ok(Json(FsPasteImageResponse { path }))
}

#[derive(Debug, Deserialize)]
struct NodeFsFilesQuery {
    root_path: String,
    #[serde(default)]
    q: String,
    limit: Option<usize>,
}

async fn node_fs_files(
    Query(q): Query<NodeFsFilesQuery>,
) -> Result<Json<FsQuickOpenResponse>, (StatusCode, Json<ApiError>)> {
    quick_open_files(
        std::path::Path::new(&q.root_path),
        &q.q,
        q.limit.unwrap_or(80),
    )
    .await
    .map(Json)
    .map_err(|e| node_err(StatusCode::BAD_REQUEST, "fs_search_error", e.to_string()))
}

#[derive(Debug, Deserialize)]
struct NodeFsSearchQuery {
    root_path: String,
    #[serde(default)]
    q: String,
    #[serde(default)]
    case_sensitive: bool,
    #[serde(default)]
    regex: bool,
    limit: Option<usize>,
}

async fn node_fs_search(
    Query(q): Query<NodeFsSearchQuery>,
) -> Result<Json<FsSearchResponse>, (StatusCode, Json<ApiError>)> {
    search_workspace_text(
        std::path::Path::new(&q.root_path),
        &q.q,
        q.case_sensitive,
        q.regex,
        q.limit.unwrap_or(100),
    )
    .await
    .map(Json)
    .map_err(|e| node_err(StatusCode::BAD_REQUEST, "fs_search_error", e.to_string()))
}

async fn node_fs_write(
    Query(q): Query<RootPathQuery>,
    Json(req): Json<FsWriteRequest>,
) -> Result<Json<FsWriteResponse>, (StatusCode, Json<ApiError>)> {
    let fs_driver = LocalWorkspaceFs::new(PathBuf::from(&q.root_path));
    fs_driver
        .write_file(&req.path, &req.content)
        .await
        .map(Json)
        .map_err(|e| node_err(StatusCode::BAD_REQUEST, "fs_write_error", e.to_string()))
}

#[derive(Debug, Deserialize)]
struct NodeGitStatusQuery {
    root_path: String,
    #[serde(default)]
    project_id: Option<String>,
    #[serde(default)]
    session_id: Option<String>,
}

async fn node_git_status(
    Query(q): Query<NodeGitStatusQuery>,
) -> Result<Json<ProjectGitStatusResponse>, (StatusCode, Json<ApiError>)> {
    let root = PathBuf::from(&q.root_path);
    let discovered = discover_project_repos(&root)
        .map_err(|e| node_err(StatusCode::BAD_REQUEST, "git_error", e.to_string()))?;
    let repos = collect_project_git_status(&root, &discovered)
        .await
        .map_err(|e| node_err(StatusCode::INTERNAL_SERVER_ERROR, "git_error", e.to_string()))?;
    Ok(Json(ProjectGitStatusResponse {
        project_id: q.project_id.unwrap_or_default(),
        session_id: q.session_id,
        repos,
    }))
}

#[derive(Debug, Deserialize)]
struct NodeGitDiffQuery {
    root_path: String,
    #[serde(default = "default_dot")]
    repo: String,
    file: Option<String>,
    #[serde(default)]
    staged: bool,
}

fn default_dot() -> String {
    ".".into()
}

async fn node_git_diff(
    Query(q): Query<NodeGitDiffQuery>,
) -> Result<Json<GitDiffResponse>, (StatusCode, Json<ApiError>)> {
    let root = PathBuf::from(&q.root_path);
    get_repo_diff(&root, &q.repo, q.file.as_deref(), q.staged)
        .await
        .map(Json)
        .map_err(|e| node_err(StatusCode::BAD_REQUEST, "git_error", e.to_string()))
}

#[derive(Debug, Deserialize)]
struct NodeGitStructuredDiffQuery {
    root_path: String,
    #[serde(default = "default_dot")]
    repo: String,
    file: Option<String>,
    #[serde(default)]
    staged: bool,
    commit: Option<String>,
}

async fn node_git_structured_diff(
    Query(q): Query<NodeGitStructuredDiffQuery>,
) -> Result<Json<GitStructuredDiffResponse>, (StatusCode, Json<ApiError>)> {
    let root = PathBuf::from(&q.root_path);
    get_structured_diff(
        &root,
        &q.repo,
        q.file.as_deref(),
        q.staged,
        q.commit.as_deref(),
    )
    .await
    .map(Json)
    .map_err(|e| node_err(StatusCode::BAD_REQUEST, "git_error", e.to_string()))
}

#[derive(Debug, Deserialize)]
struct NodeGitFileChangesQuery {
    root_path: String,
    path: String,
}

async fn node_git_file_changes(
    Query(q): Query<NodeGitFileChangesQuery>,
) -> Result<Json<GitFileLineChangesResponse>, (StatusCode, Json<ApiError>)> {
    let root = PathBuf::from(&q.root_path);
    get_file_line_changes(&root, &q.path)
        .await
        .map(Json)
        .map_err(|e| node_err(StatusCode::BAD_REQUEST, "git_error", e.to_string()))
}

#[derive(Debug, Deserialize)]
struct NodeGitRepoQuery {
    root_path: String,
    #[serde(default = "default_dot")]
    repo: String,
    limit: Option<usize>,
}

async fn node_git_log(
    Query(q): Query<NodeGitRepoQuery>,
) -> Result<Json<GitLogResponse>, (StatusCode, Json<ApiError>)> {
    let root = PathBuf::from(&q.root_path);
    get_repo_log(&root, &q.repo, q.limit.unwrap_or(15))
        .await
        .map(Json)
        .map_err(|e| node_err(StatusCode::BAD_REQUEST, "git_error", e.to_string()))
}

#[derive(Debug, Deserialize)]
struct NodeGitCommitDiffQuery {
    root_path: String,
    #[serde(default = "default_dot")]
    repo: String,
    commit: String,
}

async fn node_git_commit_diff(
    Query(q): Query<NodeGitCommitDiffQuery>,
) -> Result<Json<GitDiffResponse>, (StatusCode, Json<ApiError>)> {
    let root = PathBuf::from(&q.root_path);
    get_commit_diff(&root, &q.repo, &q.commit)
        .await
        .map(Json)
        .map_err(|e| node_err(StatusCode::BAD_REQUEST, "git_error", e.to_string()))
}

async fn node_git_branches(
    Query(q): Query<NodeGitRepoQuery>,
) -> Result<Json<GitBranchesResponse>, (StatusCode, Json<ApiError>)> {
    let root = PathBuf::from(&q.root_path);
    list_repo_branches(&root, &q.repo)
        .await
        .map(Json)
        .map_err(|e| node_err(StatusCode::BAD_REQUEST, "git_error", e.to_string()))
}

async fn node_git_stage(
    Query(q): Query<RootPathQuery>,
    Json(req): Json<GitStageRequest>,
) -> Result<Json<GitActionResponse>, (StatusCode, Json<ApiError>)> {
    let root = PathBuf::from(&q.root_path);
    stage_repo_paths(&root, &req.repo_rel_path, &req.paths)
        .await
        .map(Json)
        .map_err(|e| node_err(StatusCode::BAD_REQUEST, "git_error", e.to_string()))
}

async fn node_git_unstage(
    Query(q): Query<RootPathQuery>,
    Json(req): Json<GitStageRequest>,
) -> Result<Json<GitActionResponse>, (StatusCode, Json<ApiError>)> {
    let root = PathBuf::from(&q.root_path);
    unstage_repo_paths(&root, &req.repo_rel_path, &req.paths)
        .await
        .map(Json)
        .map_err(|e| node_err(StatusCode::BAD_REQUEST, "git_error", e.to_string()))
}

async fn node_git_discard(
    Query(q): Query<RootPathQuery>,
    Json(req): Json<GitDiscardRequest>,
) -> Result<Json<GitActionResponse>, (StatusCode, Json<ApiError>)> {
    let root = PathBuf::from(&q.root_path);
    discard_repo_file(&root, &req.repo_rel_path, &req.path, req.untracked)
        .await
        .map(Json)
        .map_err(|e| node_err(StatusCode::BAD_REQUEST, "git_error", e.to_string()))
}

async fn node_git_commit(
    Query(q): Query<RootPathQuery>,
    Json(req): Json<GitCommitRequest>,
) -> Result<Json<GitActionResponse>, (StatusCode, Json<ApiError>)> {
    let root = PathBuf::from(&q.root_path);
    commit_repo(&root, &req.repo_rel_path, &req.message, req.stage_all)
        .await
        .map(Json)
        .map_err(|e| node_err(StatusCode::BAD_REQUEST, "git_error", e.to_string()))
}

async fn node_git_checkout(
    Query(q): Query<RootPathQuery>,
    Json(req): Json<GitCheckoutRequest>,
) -> Result<Json<GitActionResponse>, (StatusCode, Json<ApiError>)> {
    let root = PathBuf::from(&q.root_path);
    checkout_repo_branch(&root, &req.repo_rel_path, &req.branch, req.create)
        .await
        .map(Json)
        .map_err(|e| node_err(StatusCode::BAD_REQUEST, "git_error", e.to_string()))
}

async fn node_git_sync(
    Query(q): Query<RootPathQuery>,
    Json(req): Json<GitSyncRequest>,
) -> Result<Json<GitActionResponse>, (StatusCode, Json<ApiError>)> {
    let root = PathBuf::from(&q.root_path);
    sync_repo(&root, &req.repo_rel_path, req.action)
        .await
        .map(Json)
        .map_err(|e| node_err(StatusCode::BAD_REQUEST, "git_error", e.to_string()))
}

async fn node_list_sessions(State(state): State<NodeRuntime>) -> Json<Vec<SessionSummary>> {
    Json(state.pty.list_sessions(None))
}

async fn node_create_session(
    State(state): State<NodeRuntime>,
    Json(req): Json<NodeCreateSessionRequest>,
) -> Result<(StatusCode, Json<SessionSummary>), (StatusCode, Json<ApiError>)> {
    let forced_session_id = req
        .session_id
        .as_deref()
        .map(|s| Uuid::parse_str(s.trim()))
        .transpose()
        .map_err(|_| node_err(StatusCode::BAD_REQUEST, "invalid_id", "Invalid session UUID"))?;

    let root = PathBuf::from(&req.root_path);
    let repos = if root.is_dir() {
        discover_project_repos(&root).unwrap_or_default()
    } else {
        Vec::new()
    };

    let target = SpawnSessionTarget {
        forced_session_id,
        node: NodeRef::Local,
        root_path: req.root_path.clone(),
        title_locked: false,
        repos,
        commands: Vec::new(),
        forwards: Vec::new(),
    };
    let create_req = CreateSessionRequest {
        project_id: req.project_id,
        node: Some(NodeRef::Local),
        root_path: Some(req.root_path),
        preset_id: req.preset_id,
        command: req.command,
        args: req.args,
        cwd_rel: req.cwd_rel,
        title: req.title,
        commands: Vec::new(),
        forwards: Vec::new(),
        cols: req.cols,
        rows: req.rows,
    };

    state
        .pty
        .spawn_session(target, create_req)
        .map(|s| (StatusCode::CREATED, Json(s)))
        .map_err(|msg| node_err(StatusCode::BAD_REQUEST, "pty_spawn_error", msg))
}

async fn node_delete_session(
    State(state): State<NodeRuntime>,
    Path(id): Path<String>,
) -> Result<Json<SessionSummary>, (StatusCode, Json<ApiError>)> {
    let uuid = Uuid::parse_str(&id)
        .map_err(|_| node_err(StatusCode::BAD_REQUEST, "invalid_id", "Invalid session UUID"))?;
    match state.pty.kill_session(uuid) {
        Ok(Some(summary)) => Ok(Json(summary)),
        Ok(None) => Err(node_err(
            StatusCode::NOT_FOUND,
            "not_found",
            format!("Session '{id}' not found"),
        )),
        Err(msg) => Err(node_err(StatusCode::INTERNAL_SERVER_ERROR, "pty_error", msg)),
    }
}

async fn node_paste_session(
    State(state): State<NodeRuntime>,
    Path(id): Path<String>,
    Json(req): Json<PasteSessionRequest>,
) -> Result<StatusCode, (StatusCode, Json<ApiError>)> {
    let uuid = Uuid::parse_str(&id)
        .map_err(|_| node_err(StatusCode::BAD_REQUEST, "invalid_id", "Invalid session UUID"))?;
    state
        .pty
        .bracketed_paste(uuid, &req.text, req.submit)
        .map(|_| StatusCode::NO_CONTENT)
        .map_err(|msg| node_err(StatusCode::BAD_REQUEST, "pty_write_error", msg))
}

async fn node_agent_hook(
    State(state): State<NodeRuntime>,
    Json(req): Json<AgentHookRequest>,
) -> Result<StatusCode, (StatusCode, Json<ApiError>)> {
    let uuid = Uuid::parse_str(req.session_id.trim())
        .map_err(|_| node_err(StatusCode::BAD_REQUEST, "invalid_id", "Invalid session UUID"))?;
    state
        .pty
        .apply_hook_state(uuid, &req)
        .map(|_| StatusCode::NO_CONTENT)
        .map_err(|msg| node_err(StatusCode::NOT_FOUND, "not_found", msg))
}

async fn node_ws_handler(ws: WebSocketUpgrade, State(state): State<NodeRuntime>) -> impl IntoResponse {
    ws.on_upgrade(move |socket| serve_ws(socket, state.pty, state.events_tx, None))
}

// ============================================================================
// Hub-side RemoteNodeClient & Connection-Pool Deduplicating NodeManager
// ============================================================================

pub fn normalize_endpoint(raw: &str) -> String {
    let trimmed = raw.trim().trim_end_matches('/');
    if trimmed.starts_with("http://") || trimmed.starts_with("https://") {
        trimmed.to_string()
    } else {
        format!("http://{trimmed}")
    }
}

pub fn http_to_ws_url(endpoint: &str, path_suffix: &str) -> String {
    let normalized = normalize_endpoint(endpoint);
    let ws_base = if let Some(rest) = normalized.strip_prefix("https://") {
        format!("wss://{rest}")
    } else if let Some(rest) = normalized.strip_prefix("http://") {
        format!("ws://{rest}")
    } else {
        format!("ws://{normalized}")
    };
    format!("{ws_base}{path_suffix}")
}

const MAX_PENDING_GENERATIONS: usize = 256;

struct PendingState {
    id: String,
    facts: SessionFacts,
}

#[derive(Default)]
struct NodeSnapshots {
    sessions: HashMap<String, SessionSummary>,
    // Most recently updated last. A generation is authoritative only after an owner snapshot.
    pending: VecDeque<PendingState>,
}

impl NodeSnapshots {
    fn observe(&mut self, id: &str, facts: &SessionFacts) -> bool {
        let session = self.sessions.get_mut(id);
        let unknown_session = session.is_none();
        if let Some(s) = session {
            let different_generation = s.facts.generation != facts.generation;
            if !different_generation {
                if s.facts.seq > facts.seq {
                    return false;
                }
                s.facts = facts.clone();
                return true;
            }
        }
        if let Some(i) = self
            .pending
            .iter()
            .position(|p| p.id == id && p.facts.generation == facts.generation)
        {
            if self.pending[i].facts.seq >= facts.seq {
                return false;
            }
            self.pending.remove(i);
        } else if self.pending.len() == MAX_PENDING_GENERATIONS {
            self.pending.pop_front();
        }
        self.pending.push_back(PendingState {
            id: id.into(),
            facts: facts.clone(),
        });
        unknown_session
    }

    fn reconcile(&mut self, s: &mut SessionSummary) {
        let same_generation = self
            .sessions
            .get(&s.id)
            .is_some_and(|prev| prev.facts.generation == s.facts.generation);
        let mut latest: Option<SessionFacts> = None;
        self.pending.retain(|p| {
            if p.id != s.id {
                return true;
            }
            if p.facts.generation != s.facts.generation {
                // An in-flight snapshot can still describe the previously cached generation.
                return same_generation;
            }
            if p.facts.seq > s.facts.seq {
                latest = Some(p.facts.clone());
            }
            false
        });
        if let Some(facts) = latest {
            s.facts = facts;
        }
        if let Some(prev) = self.sessions.get(&s.id)
            && prev.facts.generation == s.facts.generation
            && prev.facts.seq > s.facts.seq
        {
            s.facts = prev.facts.clone();
        }
    }
}

/// Shared helper to read and validate the initial `Hello` frame on a Hub→Node WS connection.
async fn read_node_hello<S>(stream: &mut S) -> Result<u32, String>
where
    S: futures_util::Stream<
            Item = Result<TungsteniteMsg, tokio_tungstenite::tungstenite::Error>,
        > + Unpin,
{
    tokio::time::timeout(Duration::from_secs(5), async {
        while let Some(frame) = stream.next().await {
            match frame {
                Ok(TungsteniteMsg::Text(txt)) => {
                    let evt = serde_json::from_str::<WsServerEvent>(&txt)
                        .map_err(|e| format!("Invalid Node hello payload: {e}"))?;
                    if let WsServerEvent::Hello { protocol_version, .. } = evt {
                        return Ok(protocol_version);
                    }
                    return Err("Expected Hello frame from Node WebSocket".to_string());
                }
                Ok(TungsteniteMsg::Ping(_) | TungsteniteMsg::Pong(_)) => continue,
                Ok(TungsteniteMsg::Close(cf)) => {
                    let reason = cf.map(|c| c.reason.to_string()).unwrap_or_default();
                    return Err(if reason.is_empty() {
                        "Node WebSocket closed before Hello".to_string()
                    } else {
                        reason
                    });
                }
                Ok(_) => return Err("Unexpected binary frame before Node Hello".to_string()),
                Err(e) => return Err(format!("Node WebSocket handshake error: {e}")),
            }
        }
        Err("Node WebSocket closed before Hello".to_string())
    })
    .await
    .map_err(|_| "Timed out waiting for Node WebSocket Hello".to_string())?
}

const NODE_RESYNC_RETRY_DELAY: Duration = Duration::from_millis(500);

/// Deduplicated Hub-side client for one remote `harbor-daemon --mode node` instance.
pub struct RemoteNodeClient {
    pub endpoint: String,
    http: reqwest::Client,
    out_tx: mpsc::Sender<TungsteniteMsg>,
    connected: Arc<AtomicBool>,
    last_error: Arc<StdMutex<Option<String>>>,
    control_task: Mutex<Option<JoinHandle<()>>>,
    snapshots: Arc<StdMutex<NodeSnapshots>>,
    snapshot_requests: Arc<Mutex<()>>,
}

impl RemoteNodeClient {
    async fn sync_sessions_and_notify(
        control_requests: &Mutex<()>,
        control_http: &reqwest::Client,
        control_endpoint: &str,
        snapshots_task: &StdMutex<NodeSnapshots>,
        events_tx: &broadcast::Sender<WsServerEvent>,
    ) -> Result<(), String> {
        let _request = control_requests.lock().await;
        let old_projects: HashSet<_> = snapshots_task
            .lock()
            .expect("node snapshots")
            .sessions
            .values()
            .map(|s| s.project_id.clone())
            .collect();
        let fresh = Self::fetch_sessions(control_http, control_endpoint, snapshots_task).await?;
        let mut projects = old_projects;
        projects.extend(fresh.into_iter().map(|s| s.project_id));
        for project_id in projects {
            let _ = events_tx.send(WsServerEvent::SessionsChanged { project_id });
        }
        Ok(())
    }

    fn new(endpoint: String, events_tx: broadcast::Sender<WsServerEvent>) -> Self {
        let http = reqwest::Client::builder()
            .connect_timeout(Duration::from_secs(3))
            .timeout(Duration::from_secs(15))
            .build()
            .expect("reqwest client builder");

        let (out_tx, mut out_rx) = mpsc::channel::<TungsteniteMsg>(512);
        let ws_url = http_to_ws_url(&endpoint, "/node/ws");
        let connected = Arc::new(AtomicBool::new(false));
        let last_error = Arc::new(StdMutex::new(None::<String>));
        let snapshots = Arc::new(StdMutex::new(NodeSnapshots::default()));
        let snapshot_requests = Arc::new(Mutex::new(()));
        let control_requests = snapshot_requests.clone();
        let control_http = http.clone();
        let control_endpoint = endpoint.clone();
        let snapshots_task = snapshots.clone();
        let connected_task = Arc::clone(&connected);
        let last_error_task = Arc::clone(&last_error);

        let task = tokio::spawn(async move {
            loop {
                let ws_stream = match connect_async(&ws_url).await {
                    Ok((ws_stream, _)) => ws_stream,
                    Err(err) => {
                        let was_connected = connected_task.swap(false, Ordering::Relaxed);
                        let msg = err.to_string();
                        let changed = {
                            let mut slot = last_error_task.lock().expect("node error lock");
                            let diff = slot.as_deref() != Some(msg.as_str());
                            *slot = Some(msg);
                            diff
                        };
                        if was_connected || changed {
                            let _ = events_tx.send(WsServerEvent::NodesChanged);
                        }
                        // Drain stale buffered input frames while offline so channel doesn't stall
                        while out_rx.try_recv().is_ok() {}
                        tokio::time::sleep(Duration::from_secs(2)).await;
                        continue;
                    }
                };

                let (mut sink, mut stream) = ws_stream.split();
                let hello_proto = match read_node_hello(&mut stream).await {
                    Ok(v) => v,
                    Err(msg) => {
                        let was_connected = connected_task.swap(false, Ordering::Relaxed);
                        let changed = {
                            let mut slot = last_error_task.lock().expect("node error lock");
                            let diff = slot.as_deref() != Some(msg.as_str());
                            *slot = Some(msg);
                            diff
                        };
                        if was_connected || changed {
                            let _ = events_tx.send(WsServerEvent::NodesChanged);
                        }
                        while out_rx.try_recv().is_ok() {}
                        tokio::time::sleep(Duration::from_secs(2)).await;
                        continue;
                    }
                };
                if hello_proto != PROTOCOL_VERSION {
                    let msg = format!(
                        "Incompatible Node protocol v{hello_proto}; Hub requires v{PROTOCOL_VERSION}"
                    );
                    let was_connected = connected_task.swap(false, Ordering::Relaxed);
                    let changed = {
                        let mut slot = last_error_task.lock().expect("node error lock");
                        let diff = slot.as_deref() != Some(msg.as_str());
                        *slot = Some(msg);
                        diff
                    };
                    if was_connected || changed {
                        let _ = events_tx.send(WsServerEvent::NodesChanged);
                    }
                    while out_rx.try_recv().is_ok() {}
                    tokio::time::sleep(Duration::from_secs(2)).await;
                    continue;
                }

                connected_task.store(true, Ordering::Relaxed);
                {
                    let mut slot = last_error_task.lock().expect("node error lock");
                    *slot = None;
                }
                let _ = events_tx.send(WsServerEvent::NodesChanged);

                let mut resync_pending = false;
                let retry_sleep = tokio::time::sleep(NODE_RESYNC_RETRY_DELAY);
                tokio::pin!(retry_sleep);

                if let Err(err) = Self::sync_sessions_and_notify(
                    &control_requests,
                    &control_http,
                    &control_endpoint,
                    &snapshots_task,
                    &events_tx,
                )
                .await
                {
                    tracing::warn!(
                        endpoint = %control_endpoint,
                        %err,
                        "initial node session snapshot failed; scheduling retry"
                    );
                    retry_sleep
                        .as_mut()
                        .reset(tokio::time::Instant::now() + NODE_RESYNC_RETRY_DELAY);
                    resync_pending = true;
                }
                loop {
                    tokio::select! {
                        () = &mut retry_sleep, if resync_pending => {
                            match Self::sync_sessions_and_notify(
                                &control_requests,
                                &control_http,
                                &control_endpoint,
                                &snapshots_task,
                                &events_tx,
                            )
                            .await
                            {
                                Ok(()) => {
                                    resync_pending = false;
                                }
                                Err(err) => {
                                    tracing::warn!(
                                        endpoint = %control_endpoint,
                                        %err,
                                        "deferred node resync retry failed"
                                    );
                                    retry_sleep
                                        .as_mut()
                                        .reset(tokio::time::Instant::now() + NODE_RESYNC_RETRY_DELAY);
                                }
                            }
                        }
                        Some(msg) = out_rx.recv() => {
                            if sink.send(msg).await.is_err() {
                                let mut slot = last_error_task.lock().expect("node error lock");
                                *slot = Some("Failed to send WebSocket frame to node".to_string());
                                break;
                            }
                        }
                        incoming = stream.next() => {
                            match incoming {
                                Some(Ok(TungsteniteMsg::Text(txt))) => {
                                    if let Ok(evt) = serde_json::from_str::<WsServerEvent>(&txt) {
                                        if matches!(evt, WsServerEvent::ResyncRequired) {
                                            match Self::sync_sessions_and_notify(
                                                &control_requests,
                                                &control_http,
                                                &control_endpoint,
                                                &snapshots_task,
                                                &events_tx,
                                            )
                                            .await
                                            {
                                                Ok(()) => {
                                                    resync_pending = false;
                                                }
                                                Err(err) => {
                                                    tracing::warn!(
                                                        endpoint = %control_endpoint,
                                                        %err,
                                                        "resync_required snapshot failed; scheduling retry"
                                                    );
                                                    retry_sleep
                                                        .as_mut()
                                                        .reset(tokio::time::Instant::now() + NODE_RESYNC_RETRY_DELAY);
                                                    resync_pending = true;
                                                }
                                            }
                                            continue;
                                        }
                                        if let WsServerEvent::SessionStateChanged { session_id, facts } = &evt
                                            && !snapshots_task.lock().expect("node snapshots").observe(session_id, facts)
                                        {
                                            continue;
                                        }
                                        match evt {
                                            WsServerEvent::SessionStateChanged { .. }
                                            | WsServerEvent::SessionTitleChanged { .. }
                                            | WsServerEvent::SessionNotification { .. } => {
                                                let _ = events_tx.send(evt);
                                            }
                                            _ => {}
                                        }
                                    }
                                }
                                Some(Ok(TungsteniteMsg::Close(frame))) => {
                                    if let Some(cf) = frame && !cf.reason.is_empty() {
                                        let mut slot = last_error_task.lock().expect("node error lock");
                                        *slot = Some(cf.reason.to_string());
                                    }
                                    break;
                                }
                                Some(Err(err)) => {
                                    let mut slot = last_error_task.lock().expect("node error lock");
                                    *slot = Some(err.to_string());
                                    break;
                                }
                                None => break,
                                _ => {}
                            }
                        }
                    }
                }
                connected_task.store(false, Ordering::Relaxed);
                let _ = events_tx.send(WsServerEvent::NodesChanged);
                tokio::time::sleep(Duration::from_secs(1)).await;
            }
        });

        Self {
            endpoint,
            http,
            out_tx,
            connected,
            last_error,
            snapshots,
            snapshot_requests,
            control_task: Mutex::new(Some(task)),
        }
    }

    pub fn is_connected(&self) -> bool {
        self.connected.load(Ordering::Relaxed)
    }

    pub fn last_error(&self) -> Option<String> {
        self.last_error.lock().expect("node error lock").clone()
    }

    pub async fn shutdown(&self) {
        if let Some(handle) = self.control_task.lock().await.take() {
            handle.abort();
        }
    }

    async fn decode_api_error(res: reqwest::Response) -> String {
        let status = res.status();
        if let Ok(err) = res.json::<ApiError>().await
            && !err.message.is_empty()
        {
            return err.message;
        }
        format!("Remote node returned HTTP {status}")
    }

    pub async fn discover(&self, root_path: &str) -> Result<NodeDiscoverResponse, String> {
        let res = self
            .http
            .get(format!("{}/node/discover", self.endpoint))
            .query(&[("root_path", root_path)])
            .timeout(Duration::from_secs(3))
            .send()
            .await
            .map_err(|e| format!("Node '{}' unreachable: {e}", self.endpoint))?;
        if !res.status().is_success() {
            return Err(Self::decode_api_error(res).await);
        }
        res.json::<NodeDiscoverResponse>()
            .await
            .map_err(|e| format!("Invalid discover payload: {e}"))
    }

    pub async fn list_dir(&self, root_path: &str, rel_path: &str) -> Result<FsListResponse, String> {
        let res = self
            .http
            .get(format!("{}/node/fs/list", self.endpoint))
            .query(&[("root_path", root_path), ("path", rel_path)])
            .send()
            .await
            .map_err(|e| format!("Node fs/list failed: {e}"))?;
        if !res.status().is_success() {
            return Err(Self::decode_api_error(res).await);
        }
        res.json::<FsListResponse>()
            .await
            .map_err(|e| format!("Invalid fs/list response: {e}"))
    }

    pub async fn read_file(&self, root_path: &str, rel_path: &str) -> Result<FsReadResponse, String> {
        let res = self
            .http
            .get(format!("{}/node/fs/read", self.endpoint))
            .query(&[("root_path", root_path), ("path", rel_path)])
            .send()
            .await
            .map_err(|e| format!("Node fs/read failed: {e}"))?;
        if !res.status().is_success() {
            return Err(Self::decode_api_error(res).await);
        }
        res.json::<FsReadResponse>()
            .await
            .map_err(|e| format!("Invalid fs/read response: {e}"))
    }

    pub async fn read_file_raw(
        &self,
        root_path: &str,
        rel_path: &str,
        range: Option<&str>,
        gallery: bool,
    ) -> Result<reqwest::Response, String> {
        let route = if gallery { "gallery-asset" } else { "raw" };
        let mut req = self
            .http
            .get(format!("{}/node/fs/{route}", self.endpoint))
            .query(&[("root_path", root_path), ("path", rel_path)])
            .timeout(Duration::from_secs(300));
        if let Some(r) = range {
            req = req.header(header::RANGE, r);
        }
        let res = req
            .send()
            .await
            .map_err(|e| format!("Node fs/raw failed: {e}"))?;
        if !res.status().is_success() && res.status() != reqwest::StatusCode::RANGE_NOT_SATISFIABLE {
            return Err(Self::decode_api_error(res).await);
        }
        Ok(res)
    }

    pub async fn paste_image(
        &self,
        session_id: &str,
        content_type: &str,
        bytes: Bytes,
    ) -> Result<FsPasteImageResponse, String> {
        let res = self
            .http
            .post(format!("{}/node/fs/paste-image", self.endpoint))
            .query(&[("session_id", session_id)])
            .header(header::CONTENT_TYPE, content_type)
            .body(bytes)
            .send()
            .await
            .map_err(|e| format!("Node fs/paste-image failed: {e}"))?;
        if !res.status().is_success() {
            return Err(Self::decode_api_error(res).await);
        }
        res.json::<FsPasteImageResponse>()
            .await
            .map_err(|e| format!("Invalid fs/paste-image response: {e}"))
    }

    pub async fn quick_open_files(
        &self,
        root_path: &str,
        q: &str,
        limit: usize,
    ) -> Result<FsQuickOpenResponse, String> {
        let limit_str = limit.to_string();
        let res = self
            .http
            .get(format!("{}/node/fs/files", self.endpoint))
            .query(&[("root_path", root_path), ("q", q), ("limit", &limit_str)])
            .send()
            .await
            .map_err(|e| format!("Node fs/files failed: {e}"))?;
        if !res.status().is_success() {
            return Err(Self::decode_api_error(res).await);
        }
        res.json::<FsQuickOpenResponse>()
            .await
            .map_err(|e| format!("Invalid fs/files response: {e}"))
    }

    pub async fn search_workspace_text(
        &self,
        root_path: &str,
        q: &str,
        case_sensitive: bool,
        regex: bool,
        limit: usize,
    ) -> Result<FsSearchResponse, String> {
        let limit_str = limit.to_string();
        let cs_str = if case_sensitive { "true" } else { "false" };
        let rx_str = if regex { "true" } else { "false" };
        let res = self
            .http
            .get(format!("{}/node/fs/search", self.endpoint))
            .query(&[
                ("root_path", root_path),
                ("q", q),
                ("case_sensitive", cs_str),
                ("regex", rx_str),
                ("limit", &limit_str),
            ])
            .send()
            .await
            .map_err(|e| format!("Node fs/search failed: {e}"))?;
        if !res.status().is_success() {
            return Err(Self::decode_api_error(res).await);
        }
        res.json::<FsSearchResponse>()
            .await
            .map_err(|e| format!("Invalid fs/search response: {e}"))
    }

    pub async fn write_file(
        &self,
        root_path: &str,
        req: &FsWriteRequest,
    ) -> Result<FsWriteResponse, String> {
        let res = self
            .http
            .post(format!("{}/node/fs/write", self.endpoint))
            .query(&[("root_path", root_path)])
            .json(req)
            .send()
            .await
            .map_err(|e| format!("Node fs/write failed: {e}"))?;
        if !res.status().is_success() {
            return Err(Self::decode_api_error(res).await);
        }
        res.json::<FsWriteResponse>()
            .await
            .map_err(|e| format!("Invalid fs/write response: {e}"))
    }

    pub async fn git_status(
        &self,
        project_id: &str,
        session_id: &str,
        root_path: &str,
    ) -> Result<ProjectGitStatusResponse, String> {
        let res = self
            .http
            .get(format!("{}/node/git/status", self.endpoint))
            .query(&[
                ("root_path", root_path),
                ("project_id", project_id),
                ("session_id", session_id),
            ])
            .send()
            .await
            .map_err(|e| format!("Node git/status failed: {e}"))?;
        if !res.status().is_success() {
            return Err(Self::decode_api_error(res).await);
        }
        res.json::<ProjectGitStatusResponse>()
            .await
            .map_err(|e| format!("Invalid git/status response: {e}"))
    }

    pub async fn git_diff(
        &self,
        root_path: &str,
        repo: &str,
        file: Option<&str>,
        staged: bool,
    ) -> Result<GitDiffResponse, String> {
        let staged_str = if staged { "true" } else { "false" };
        let mut params = vec![
            ("root_path", root_path),
            ("repo", repo),
            ("staged", staged_str),
        ];
        if let Some(f) = file {
            params.push(("file", f));
        }
        let res = self
            .http
            .get(format!("{}/node/git/diff", self.endpoint))
            .query(&params)
            .send()
            .await
            .map_err(|e| format!("Node git/diff failed: {e}"))?;
        if !res.status().is_success() {
            return Err(Self::decode_api_error(res).await);
        }
        res.json::<GitDiffResponse>()
            .await
            .map_err(|e| format!("Invalid git/diff response: {e}"))
    }

    pub async fn git_structured_diff(
        &self,
        root_path: &str,
        repo: &str,
        file: Option<&str>,
        staged: bool,
        commit: Option<&str>,
    ) -> Result<GitStructuredDiffResponse, String> {
        let staged_str = if staged { "true" } else { "false" };
        let mut params = vec![
            ("root_path", root_path),
            ("repo", repo),
            ("staged", staged_str),
        ];
        if let Some(f) = file {
            params.push(("file", f));
        }
        if let Some(c) = commit {
            params.push(("commit", c));
        }
        let res = self
            .http
            .get(format!("{}/node/git/structured-diff", self.endpoint))
            .query(&params)
            .send()
            .await
            .map_err(|e| format!("Node git/structured-diff failed: {e}"))?;
        if !res.status().is_success() {
            return Err(Self::decode_api_error(res).await);
        }
        res.json::<GitStructuredDiffResponse>()
            .await
            .map_err(|e| format!("Invalid git/structured-diff response: {e}"))
    }

    pub async fn git_file_line_changes(
        &self,
        root_path: &str,
        rel_path: &str,
    ) -> Result<GitFileLineChangesResponse, String> {
        let res = self
            .http
            .get(format!("{}/node/git/file-changes", self.endpoint))
            .query(&[("root_path", root_path), ("path", rel_path)])
            .send()
            .await
            .map_err(|e| format!("Node git/file-changes failed: {e}"))?;
        if !res.status().is_success() {
            return Err(Self::decode_api_error(res).await);
        }
        res.json::<GitFileLineChangesResponse>()
            .await
            .map_err(|e| format!("Invalid git/file-changes response: {e}"))
    }

    pub async fn git_log(
        &self,
        root_path: &str,
        repo: &str,
        limit: usize,
    ) -> Result<GitLogResponse, String> {
        let limit_str = limit.to_string();
        let res = self
            .http
            .get(format!("{}/node/git/log", self.endpoint))
            .query(&[
                ("root_path", root_path),
                ("repo", repo),
                ("limit", limit_str.as_str()),
            ])
            .send()
            .await
            .map_err(|e| format!("Node git/log failed: {e}"))?;
        if !res.status().is_success() {
            return Err(Self::decode_api_error(res).await);
        }
        res.json::<GitLogResponse>()
            .await
            .map_err(|e| format!("Invalid git/log response: {e}"))
    }

    pub async fn git_commit_diff(
        &self,
        root_path: &str,
        repo: &str,
        commit: &str,
    ) -> Result<GitDiffResponse, String> {
        let res = self
            .http
            .get(format!("{}/node/git/commit-diff", self.endpoint))
            .query(&[("root_path", root_path), ("repo", repo), ("commit", commit)])
            .send()
            .await
            .map_err(|e| format!("Node git/commit-diff failed: {e}"))?;
        if !res.status().is_success() {
            return Err(Self::decode_api_error(res).await);
        }
        res.json::<GitDiffResponse>()
            .await
            .map_err(|e| format!("Invalid git/commit-diff response: {e}"))
    }

    pub async fn git_branches(
        &self,
        root_path: &str,
        repo: &str,
    ) -> Result<GitBranchesResponse, String> {
        let res = self
            .http
            .get(format!("{}/node/git/branches", self.endpoint))
            .query(&[("root_path", root_path), ("repo", repo)])
            .send()
            .await
            .map_err(|e| format!("Node git/branches failed: {e}"))?;
        if !res.status().is_success() {
            return Err(Self::decode_api_error(res).await);
        }
        res.json::<GitBranchesResponse>()
            .await
            .map_err(|e| format!("Invalid git/branches response: {e}"))
    }

    pub async fn git_action<T: Serialize + ?Sized>(
        &self,
        root_path: &str,
        action: &str,
        body: &T,
    ) -> Result<GitActionResponse, String> {
        let res = self
            .http
            .post(format!("{}/node/git/{action}", self.endpoint))
            .query(&[("root_path", root_path)])
            .json(body)
            .send()
            .await
            .map_err(|e| format!("Node git/{action} failed: {e}"))?;
        if !res.status().is_success() {
            return Err(Self::decode_api_error(res).await);
        }
        res.json::<GitActionResponse>()
            .await
            .map_err(|e| format!("Invalid git/{action} response: {e}"))
    }

    pub async fn list_sessions(&self) -> Result<Vec<SessionSummary>, String> {
        let _request = self.snapshot_requests.lock().await;
        Self::fetch_sessions(&self.http, &self.endpoint, &self.snapshots).await
    }

    async fn fetch_sessions(
        http: &reqwest::Client,
        endpoint: &str,
        snapshots: &StdMutex<NodeSnapshots>,
    ) -> Result<Vec<SessionSummary>, String> {
        let res = http
            .get(format!("{endpoint}/node/sessions"))
            .timeout(Duration::from_secs(3))
            .send()
            .await
            .map_err(|e| format!("Node sessions failed: {e}"))?;
        if !res.status().is_success() {
            return Err(Self::decode_api_error(res).await);
        }
        let mut sessions = res
            .json::<Vec<SessionSummary>>()
            .await
            .map_err(|e| format!("Invalid sessions response: {e}"))?;
        for s in &mut sessions {
            s.node = NodeRef::RemoteDaemon {
                endpoint: endpoint.to_owned(),
            };
            s.capabilities = SessionCapabilities::for_node(&s.node);
        }
        let mut cache = snapshots.lock().expect("node snapshots");
        for s in &mut sessions {
            cache.reconcile(s);
        }
        cache.sessions = sessions.iter().map(|s| (s.id.clone(), s.clone())).collect();
        let NodeSnapshots { sessions: known, pending } = &mut *cache;
        pending.retain(|p| known.contains_key(&p.id));
        Ok(sessions)
    }

    pub async fn spawn_session(
        &self,
        req: NodeCreateSessionRequest,
    ) -> Result<SessionSummary, String> {
        let _request = self.snapshot_requests.lock().await;
        let res = self
            .http
            .post(format!("{}/node/sessions", self.endpoint))
            .json(&req)
            .send()
            .await
            .map_err(|e| format!("Node create session failed: {e}"))?;
        if !res.status().is_success() {
            return Err(Self::decode_api_error(res).await);
        }
        let mut summary = res
            .json::<SessionSummary>()
            .await
            .map_err(|e| format!("Invalid created session response: {e}"))?;
        summary.node = NodeRef::RemoteDaemon {
            endpoint: self.endpoint.clone(),
        };
        summary.capabilities = SessionCapabilities::for_node(&summary.node);
        let mut cache = self.snapshots.lock().expect("node snapshots");
        cache.reconcile(&mut summary);
        cache.sessions.insert(summary.id.clone(), summary.clone());
        Ok(summary)
    }

    pub async fn kill_session(&self, id: Uuid) -> Result<(bool, Option<SessionSummary>), String> {
        let _request = self.snapshot_requests.lock().await;
        let res = self
            .http
            .delete(format!("{}/node/sessions/{id}", self.endpoint))
            .send()
            .await
            .map_err(|e| format!("Node delete session failed: {e}"))?;
        if res.status() == StatusCode::NOT_FOUND {
            return Ok((false, None));
        }
        if !res.status().is_success() {
            return Err(Self::decode_api_error(res).await);
        }
        self.snapshots
            .lock()
            .expect("node snapshots")
            .sessions
            .remove(&id.to_string());
        let summary = res
            .json()
            .await
            .map_err(|e| format!("Invalid stopped session: {e}"))?;
        Ok((true, Some(summary)))
    }

    pub async fn paste_session(&self, id: Uuid, req: &PasteSessionRequest) -> Result<(), String> {
        let res = self
            .http
            .post(format!("{}/node/sessions/{id}/paste", self.endpoint))
            .json(req)
            .send()
            .await
            .map_err(|e| format!("Node paste failed: {e}"))?;
        if !res.status().is_success() {
            return Err(Self::decode_api_error(res).await);
        }
        Ok(())
    }

    pub async fn apply_hook(&self, req: &AgentHookRequest) -> Result<bool, String> {
        let res = self
            .http
            .post(format!("{}/node/hooks/agent", self.endpoint))
            .json(req)
            .send()
            .await
            .map_err(|e| format!("Node hook failed: {e}"))?;
        if res.status() == StatusCode::NOT_FOUND {
            return Ok(false);
        }
        if !res.status().is_success() {
            return Err(Self::decode_api_error(res).await);
        }
        Ok(true)
    }

    /// Sends a raw Harbor Binary WS frame (`0x02` input or `0x03` resize) to the remote node.
    pub fn forward_binary_frame(&self, frame: Bytes) {
        let _ = self.out_tx.try_send(TungsteniteMsg::Binary(frame));
    }

    /// Opens a dedicated PTY stream subscription to the remote node (`SubscribeSession`) so every
    /// browser tab receives a clean 2 MiB scrollback replay followed by live `0x01` binary chunks.
    pub async fn subscribe_pty_stream(&self, session_id: Uuid) -> Result<mpsc::Receiver<Bytes>, String> {
        let ws_url = http_to_ws_url(&self.endpoint, "/node/ws");
        let (ws_stream, _) = connect_async(&ws_url)
            .await
            .map_err(|e| format!("Node WS connect failed: {e}"))?;
        let (mut sink, mut stream) = ws_stream.split();

        let sub_evt = WsClientEvent::SubscribeSession {
            session_id: session_id.to_string(),
        };
        let sub_text = serde_json::to_string(&sub_evt)
            .map_err(|e| format!("Serialize subscribe failed: {e}"))?;
        sink.send(TungsteniteMsg::Text(sub_text.into()))
            .await
            .map_err(|e| format!("Node WS subscribe failed: {e}"))?;

        let (frame_tx, frame_rx) = mpsc::channel::<Bytes>(512);
        tokio::spawn(async move {
            let _keep_sink = sink;
            loop {
                let msg = tokio::select! {
                    // Unsubscribe must close the upstream socket even if the stopped PTY is silent.
                    _ = frame_tx.closed() => break,
                    msg = stream.next() => msg,
                };
                let Some(Ok(msg)) = msg else { break };
                if let TungsteniteMsg::Binary(bin) = msg
                    && frame_tx.send(bin).await.is_err()
                {
                    break;
                }
            }
        });

        Ok(frame_rx)
    }
}

/// Manages deduplicated Hub→Node client connections and `session_id -> endpoint` routing.
#[derive(Clone)]
pub struct NodeManager {
    clients: Arc<StdMutex<HashMap<String, Arc<RemoteNodeClient>>>>,
    session_routes: Arc<StdMutex<HashMap<Uuid, String>>>,
    events_tx: broadcast::Sender<WsServerEvent>,
}

impl NodeManager {
    pub fn new(events_tx: broadcast::Sender<WsServerEvent>) -> Self {
        Self {
            clients: Arc::new(StdMutex::new(HashMap::new())),
            session_routes: Arc::new(StdMutex::new(HashMap::new())),
            events_tx,
        }
    }

    pub fn client_for(&self, endpoint: &str) -> Arc<RemoteNodeClient> {
        let norm = normalize_endpoint(endpoint);
        let mut map = self.clients.lock().expect("node clients lock");
        map.entry(norm.clone())
            .or_insert_with(|| Arc::new(RemoteNodeClient::new(norm, self.events_tx.clone())))
            .clone()
    }

    pub fn register_session(&self, session_id: Uuid, endpoint: &str) {
        let norm = normalize_endpoint(endpoint);
        self.session_routes
            .lock()
            .expect("session routes lock")
            .insert(session_id, norm);
    }

    pub fn unregister_session(&self, session_id: Uuid) {
        self.session_routes
            .lock()
            .expect("session routes lock")
            .remove(&session_id);
    }

    pub fn client_for_session(&self, session_id: Uuid) -> Option<Arc<RemoteNodeClient>> {
        let endpoint = {
            let routes = self.session_routes.lock().expect("session routes lock");
            routes.get(&session_id).cloned()
        }?;
        Some(self.client_for(&endpoint))
    }

    pub fn forward_binary_if_remote(&self, session_id: Uuid, frame: Bytes) -> bool {
        let Some(client) = self.client_for_session(session_id) else {
            return false;
        };
        client.forward_binary_frame(frame);
        true
    }

    pub async fn sync_sessions(&self, endpoints: &[String]) -> Vec<SessionSummary> {
        let unique: HashSet<String> = endpoints.iter().map(|e| normalize_endpoint(e)).collect();
        let mut all = Vec::new();
        for ep in unique {
            let client = self.client_for(&ep);
            if let Ok(sessions) = client.list_sessions().await {
                for s in &sessions {
                    if let Ok(uuid) = Uuid::parse_str(&s.id) {
                        self.register_session(uuid, &ep);
                    }
                }
                all.extend(sessions);
            } else {
                // Losing observability is not a process exit. NodesChanged carries connectivity.
                all.extend(
                    client
                        .snapshots
                        .lock()
                        .expect("node snapshots")
                        .sessions
                        .values()
                        .cloned(),
                );
            }
        }
        all
    }

    pub fn known_endpoints(&self) -> Vec<String> {
        self.clients
            .lock()
            .expect("node clients lock")
            .keys()
            .cloned()
            .collect()
    }

    pub fn node_statuses(&self) -> Vec<(String, bool, Option<String>)> {
        let mut statuses: Vec<_> = self
            .clients
            .lock()
            .expect("node clients lock")
            .iter()
            .map(|(endpoint, client)| (endpoint.clone(), client.is_connected(), client.last_error()))
            .collect();
        statuses.sort_by(|a, b| a.0.cmp(&b.0));
        statuses
    }

    pub async fn shutdown_all(&self) {
        let all_clients: Vec<Arc<RemoteNodeClient>> = {
            let mut map = self.clients.lock().expect("node clients lock");
            map.drain().map(|(_, c)| c).collect()
        };
        self.session_routes
            .lock()
            .expect("session routes lock")
            .clear();
        for client in all_clients {
            client.shutdown().await;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(unix)]
    #[tokio::test]
    async fn reconnect_uses_owner_snapshot_without_replaying_notifications() {
        use harbor_protocol::{SessionState, TurnState};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let endpoint = format!("http://{}", listener.local_addr().unwrap());
        let node = NodeRuntime::open(std::env::temp_dir(), endpoint.clone());
        let (online, availability) = tokio::sync::watch::channel(true);
        // Provide a controllable network boundary in front of the real PTY owner.
        let ws_node = node.clone();
        let sockets = availability.clone();
        let inner = Router::new().route("/node/sessions",get(node_list_sessions).post(node_create_session)).route("/node/hooks/agent",post(node_agent_hook)).with_state(node.clone()).route("/node/ws", get(move |ws: WebSocketUpgrade| {
            let mut available = sockets.clone();
            available.borrow_and_update();
            let ws_node = ws_node.clone();
            async move { ws.on_upgrade(move |mut socket| async move {
                let mut events = ws_node.events_tx.subscribe();
                let hello = serde_json::to_string(&WsServerEvent::Hello {
                    version: "test".into(),
                    protocol_version: PROTOCOL_VERSION,
                })
                .unwrap();
                if socket.send(axum::extract::ws::Message::Text(hello.into())).await.is_err() {
                    return;
                }
                loop { tokio::select! {
                    _ = available.changed() => break,
                    Ok(event) = events.recv() => {
                        let text = serde_json::to_string(&event).unwrap();
                        if socket.send(axum::extract::ws::Message::Text(text.into())).await.is_err() { break; }
                    }
                } }
            }) }
        }));
        let app = Router::new()
            .fallback_service(inner)
            .layer(axum::middleware::from_fn(
                move |req: axum::extract::Request, next: axum::middleware::Next| {
                    let reachable = *availability.borrow();
                    async move {
                        if !reachable {
                            return StatusCode::SERVICE_UNAVAILABLE.into_response();
                        }
                        next.run(req).await
                    }
                },
            ));
        let server = tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });
        let (tx, mut events) = broadcast::channel(128);
        let nodes = NodeManager::new(tx);
        let client = nodes.client_for(&endpoint);
        let wait_connected = |wanted| {
            let client = client.clone();
            async move {
                tokio::time::timeout(Duration::from_secs(8), async {
                    while client.connected.load(Ordering::Relaxed) != wanted {
                        tokio::time::sleep(Duration::from_millis(10)).await;
                    }
                })
                .await
                .unwrap();
            }
        };
        wait_connected(true).await;
        let session = client
            .spawn_session(
                serde_json::from_value(
                    serde_json::json!({"project_id":"p","root_path":"/tmp","command":"/bin/cat"}),
                )
                .unwrap(),
            )
            .await
            .unwrap();
        let id = Uuid::parse_str(&session.id).unwrap();
        let mut hook: AgentHookRequest = serde_json::from_value(serde_json::json!({"session_id":session.id,"state":"working","generation":session.facts.generation})).unwrap();
        client.apply_hook(&hook).await.unwrap();
        tokio::time::timeout(Duration::from_secs(3), async { loop { if matches!(events.recv().await.unwrap(), WsServerEvent::SessionStateChanged { facts, .. } if facts.turn == TurnState::Working) { break; } } }).await.unwrap();
        let endpoints = [endpoint];
        let before = nodes.sync_sessions(&endpoints).await.remove(0).facts;
        online.send(false).unwrap();
        wait_connected(false).await;
        hook.state = SessionState::Done;
        node.pty.apply_hook_state(id, &hook).unwrap();
        let stale = nodes.sync_sessions(&endpoints).await.remove(0).facts;
        assert_eq!(stale, before);
        online.send(true).unwrap();
        wait_connected(true).await;
        let fresh = tokio::time::timeout(Duration::from_secs(3), async {
            loop {
                match events.recv().await.unwrap() {
                    WsServerEvent::SessionsChanged { .. } => {
                        let cache = client.snapshots.lock().unwrap();
                        if let Some(s) = cache.sessions.get(&session.id)
                            && s.facts.turn == TurnState::Ended
                        {
                            break s.facts.clone();
                        }
                    }
                    WsServerEvent::SessionNotification { .. } => panic!("replayed notification"),
                    _ => {}
                }
            }
        })
        .await
        .unwrap();
        assert_eq!(fresh.generation, before.generation);
        assert!(fresh.seq > before.seq && fresh.last_turn_outcome.is_some());
        assert_eq!(fresh.turn, TurnState::Ended);
        while let Ok(evt) = events.try_recv() {
            assert!(!matches!(evt, WsServerEvent::SessionNotification { .. }));
        }
        nodes.shutdown_all().await;
        node.shutdown();
        server.abort();
    }

    #[test]
    fn initial_summary_keeps_early_events_from_its_own_generation() {
        use crate::turn::TurnTracker;
        use harbor_protocol::ProcessState;
        let mut cache = NodeSnapshots::default();
        let mut tracker = TurnTracker::new("current".into());
        let mut summary: SessionSummary = serde_json::from_value(serde_json::json!({
            "id": "s", "project_id": "p", "title": "test", "workload": "shell",
            "capabilities": SessionCapabilities::for_node(&NodeRef::Local),
            "node": {"kind": "local"}, "root_path": "/tmp", "command": "sh", "args": [],
            "cwd": "/tmp", "created_at": "now", "facts": tracker.facts,
            "repos": [], "commands": [], "forwards": [], "archived": false
        }))
        .unwrap();
        tracker.terminate(ProcessState::Exited, Some(7));
        assert!(cache.observe("s", &tracker.facts));
        cache.reconcile(&mut summary);
        assert_eq!(summary.facts, tracker.facts);
        cache.sessions.insert("s".into(), summary);
        let old = TurnTracker::new("previous".into());
        assert!(!cache.observe("s", &old.facts));
        assert_eq!(cache.sessions["s"].facts.exit_code, Some(7));
    }

    #[test]
    fn cached_generation_waits_for_owner_before_applying_early_state() {
        use crate::turn::TurnTracker;
        use harbor_protocol::ProcessState;

        let old = TurnTracker::new("old".into()).facts;
        let mut summary: SessionSummary = serde_json::from_value(serde_json::json!({
            "id": "s", "project_id": "p", "title": "test", "workload": "shell",
            "capabilities": SessionCapabilities::for_node(&NodeRef::Local),
            "node": {"kind": "local"}, "root_path": "/tmp", "command": "sh", "args": [],
            "cwd": "/tmp", "created_at": "now", "facts": old,
            "repos": [], "commands": [], "forwards": [], "archived": false
        }))
        .unwrap();
        let mut cache = NodeSnapshots::default();
        cache.sessions.insert(summary.id.clone(), summary.clone());
        let mut tracker = TurnTracker::new("new".into());
        let snapshot = tracker.facts.clone();
        tracker.terminate(ProcessState::Exited, Some(9));
        let latest = tracker.facts;
        assert!(!cache.observe("s", &latest));
        assert!(!cache.observe("s", &snapshot));
        cache.reconcile(&mut summary);
        assert_eq!(summary.facts, old);
        assert_eq!(cache.sessions["s"].facts.process, ProcessState::Running);
        summary.facts = snapshot;
        cache.reconcile(&mut summary);
        assert_eq!(summary.facts, latest);
        assert_eq!(summary.facts.process, ProcessState::Exited);
        assert_eq!(summary.facts.exit_code, Some(9));
        assert!(cache.pending.is_empty());
    }

    #[test]
    fn early_state_cache_evicts_oldest_generation() {
        let mut cache = NodeSnapshots::default();
        for i in 0..=MAX_PENDING_GENERATIONS {
            let facts = crate::turn::TurnTracker::new(i.to_string()).facts;
            cache.observe("s", &facts);
        }
        assert_eq!(cache.pending.len(), MAX_PENDING_GENERATIONS);
        assert_eq!(cache.pending.front().unwrap().facts.generation, "1");
    }

    #[test]
    fn normalizes_endpoints_and_ws_urls() {
        assert_eq!(normalize_endpoint("10.0.0.5:4748/"), "http://10.0.0.5:4748");
        assert_eq!(
            http_to_ws_url("https://gpu.internal:4748/", "/node/ws"),
            "wss://gpu.internal:4748/node/ws"
        );
        assert_eq!(
            http_to_ws_url("http://127.0.0.1:4748", "/node/ws"),
            "ws://127.0.0.1:4748/node/ws"
        );
    }

    #[tokio::test]
    async fn dropping_pty_subscription_disconnects_a_silent_node_stream() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let endpoint = format!("http://{}", listener.local_addr().unwrap());
        let peer = tokio::spawn(async move {
            let (socket, _) = listener.accept().await.unwrap();
            let mut ws = tokio_tungstenite::accept_async(socket).await.unwrap();
            assert!(matches!(ws.next().await, Some(Ok(TungsteniteMsg::Text(_)))));
            assert!(!matches!(ws.next().await, Some(Ok(msg)) if !msg.is_close()));
        });
        let (tx, _) = broadcast::channel(8);
        let client = RemoteNodeClient::new(endpoint, tx);
        drop(client.subscribe_pty_stream(Uuid::new_v4()).await.unwrap());
        tokio::time::timeout(std::time::Duration::from_secs(3), peer)
            .await.expect("upstream still connected after unsubscribe").unwrap();
    }

    #[tokio::test]
    async fn deduplicates_node_clients_by_normalized_endpoint() {
        let (tx, _) = broadcast::channel(8);
        let mgr = NodeManager::new(tx);
        let c1 = mgr.client_for("http://127.0.0.1:49999/");
        let c2 = mgr.client_for("127.0.0.1:49999");
        assert!(Arc::ptr_eq(&c1, &c2));
        mgr.shutdown_all().await;
    }

    #[tokio::test]
    async fn rejects_incompatible_node_hello_without_marking_connected_or_fetching_sessions() {
        use std::sync::atomic::AtomicUsize;

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let endpoint = format!("http://{}", listener.local_addr().unwrap());
        let session_fetches = Arc::new(AtomicUsize::new(0));
        let fetch_count = session_fetches.clone();

        let app = Router::new()
            .route(
                "/node/sessions",
                get(move || {
                    let fetch_count = fetch_count.clone();
                    async move {
                        fetch_count.fetch_add(1, Ordering::Relaxed);
                        Json(Vec::<SessionSummary>::new())
                    }
                }),
            )
            .route(
                "/node/ws",
                get(|ws: WebSocketUpgrade| async move {
                    ws.on_upgrade(|mut socket| async move {
                        let bad_hello = serde_json::to_string(&WsServerEvent::Hello {
                            version: "0.2.0".into(),
                            protocol_version: PROTOCOL_VERSION - 1,
                        })
                        .unwrap();
                        let _ = socket
                            .send(axum::extract::ws::Message::Text(bad_hello.into()))
                            .await;
                        tokio::time::sleep(Duration::from_secs(2)).await;
                    })
                }),
            );
        let server = tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });

        let (tx, mut events) = broadcast::channel(16);
        let mgr = NodeManager::new(tx);
        let client = mgr.client_for(&endpoint);

        let err = tokio::time::timeout(Duration::from_secs(3), async {
            loop {
                if let Some(msg) = client.last_error() {
                    break msg;
                }
                let _ = events.recv().await;
            }
        })
        .await
        .unwrap();

        assert!(err.contains("Incompatible Node protocol"));
        assert!(!client.is_connected());
        assert_eq!(session_fetches.load(Ordering::Relaxed), 0);

        mgr.shutdown_all().await;
        server.abort();
    }

    #[tokio::test]
    async fn retries_session_resync_after_resync_required_fetch_failure() {
        use std::sync::atomic::AtomicUsize;

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let endpoint = format!("http://{}", listener.local_addr().unwrap());
        let fetch_attempts = Arc::new(AtomicUsize::new(0));
        let attempts_handler = fetch_attempts.clone();
        let (ws_cmd_tx, ws_cmd_rx) = tokio::sync::watch::channel(false);

        let expected_session: SessionSummary = serde_json::from_value(serde_json::json!({
            "id": Uuid::new_v4().to_string(),
            "project_id": "proj-resync-retry",
            "title": "Recovered Session",
            "workload": "shell",
            "capabilities": SessionCapabilities::for_node(&NodeRef::Local),
            "node": {"kind": "local"},
            "root_path": "/tmp",
            "command": "sh",
            "args": [],
            "cwd": "/tmp",
            "created_at": "2026-01-01T00:00:00Z",
            "facts": crate::turn::TurnTracker::new("gen-r".into()).facts,
            "repos": [],
            "commands": [],
            "forwards": [],
            "archived": false
        }))
        .unwrap();
        let returned_session = expected_session.clone();

        let app = Router::new()
            .route(
                "/node/sessions",
                get(move || {
                    let attempts_handler = attempts_handler.clone();
                    let returned_session = returned_session.clone();
                    async move {
                        let attempt = attempts_handler.fetch_add(1, Ordering::Relaxed) + 1;
                        if attempt == 1 {
                            (StatusCode::OK, Json(Vec::<SessionSummary>::new())).into_response()
                        } else if attempt == 2 {
                            (
                                StatusCode::INTERNAL_SERVER_ERROR,
                                Json(ApiError {
                                    code: "transient".into(),
                                    message: "temporary failure".into(),
                                }),
                            )
                                .into_response()
                        } else {
                            (StatusCode::OK, Json(vec![returned_session])).into_response()
                        }
                    }
                }),
            )
            .route(
                "/node/ws",
                get(move |ws: WebSocketUpgrade| {
                    let mut ws_cmd_rx = ws_cmd_rx.clone();
                    async move {
                        ws.on_upgrade(move |mut socket| async move {
                            let hello = serde_json::to_string(&WsServerEvent::Hello {
                                version: "0.2.1".into(),
                                protocol_version: PROTOCOL_VERSION,
                            })
                            .unwrap();
                            let _ = socket
                                .send(axum::extract::ws::Message::Text(hello.into()))
                                .await;
                            let _ = ws_cmd_rx.wait_for(|v| *v).await;
                            let resync = serde_json::to_string(&WsServerEvent::ResyncRequired).unwrap();
                            let _ = socket
                                .send(axum::extract::ws::Message::Text(resync.into()))
                                .await;
                            tokio::time::sleep(Duration::from_secs(5)).await;
                        })
                    }
                }),
            );
        let server = tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });

        let (tx, mut events) = broadcast::channel(32);
        let mgr = NodeManager::new(tx);
        let client = mgr.client_for(&endpoint);

        tokio::time::timeout(Duration::from_secs(3), async {
            while !client.is_connected() || fetch_attempts.load(Ordering::Relaxed) < 1 {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();
        while events.try_recv().is_ok() {}

        // Trigger ResyncRequired; attempt #2 fails with 500, attempt #3 (retry) succeeds.
        ws_cmd_tx.send(true).unwrap();

        tokio::time::timeout(Duration::from_secs(4), async {
            loop {
                if let Ok(WsServerEvent::SessionsChanged { project_id }) = events.recv().await
                    && project_id == "proj-resync-retry"
                {
                    break;
                }
            }
        })
        .await
        .unwrap();

        assert!(fetch_attempts.load(Ordering::Relaxed) >= 3);
        assert!(
            client
                .snapshots
                .lock()
                .unwrap()
                .sessions
                .contains_key(&expected_session.id)
        );

        mgr.shutdown_all().await;
        server.abort();
    }
}
