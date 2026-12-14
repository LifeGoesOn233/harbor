use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::time::Duration;

use axum::extract::{DefaultBodyLimit, MatchedPath, Path, Query, Request, State};
use axum::http::{HeaderMap, StatusCode, header};
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use axum::routing::{delete, get, post};
use axum::{Json, Router};
use bytes::Bytes;
use harbor_core::fs::{MAX_RAW_FILE_BYTES, MAX_WRITE_FILE_BYTES};
use harbor_protocol::{
    AgentHookRequest, ApiError, FsListResponse, FsPasteImageResponse, FsQuickOpenResponse,
    FsReadResponse, FsSearchResponse, FsWriteRequest, FsWriteResponse, GitActionResponse,
    GitBranchesResponse, GitCheckoutRequest, GitCommitRequest, GitDiffResponse, GitDiscardRequest,
    GitFileLineChangesResponse, GitLogResponse, GitStageRequest, GitStructuredDiffResponse,
    GitSyncRequest, HealthResponse, NodeCreateSessionRequest, NodeDiscoverResponse,
    PasteSessionRequest, ProjectGitStatusResponse, SessionHistoryResponse, SessionSummary,
    SessionTailResponse, WsServerEvent,
};
use serde::Deserialize;
use tokio::sync::broadcast;
use tokio::task::JoinHandle;
use tower_http::trace::TraceLayer;
use yawc::IncomingUpgrade;

use crate::node_core::{NodeCore, NodeCoreErr};
use crate::transport::ws::{harbor_ws_options, serve_ws};

/// Configuration for `harbor-daemon --mode node`.
#[derive(Debug, Clone, Default)]
pub struct NodeServerConfig {
    pub auth_token: Option<String>,
    pub idle_shutdown_secs: u64,
    pub orphan_timeout_secs: u64,
}

/// Stateless worker runtime owning local `NodeCore`, optional Bearer auth, and idle auto-shutdown.
#[derive(Clone)]
pub struct NodeRuntime {
    pub core: NodeCore,
    auth_token: Option<String>,
    active_hub_ws: Arc<AtomicUsize>,
    last_activity_ms: Arc<AtomicU64>,
    last_hub_seen_ms: Arc<AtomicU64>,
    idle_shutdown_secs: u64,
    orphan_timeout_secs: u64,
    shutdown_requested: Arc<AtomicBool>,
    shutdown_tx: broadcast::Sender<()>,
    idle_monitor: Arc<std::sync::Mutex<Option<JoinHandle<()>>>>,
}

impl NodeRuntime {
    pub fn open_with_config(
        data_dir: PathBuf,
        daemon_url: String,
        config: NodeServerConfig,
    ) -> Self {
        let (events_tx, _) = broadcast::channel::<WsServerEvent>(1024);
        let core = NodeCore::new(data_dir, daemon_url, events_tx, config.auth_token.clone());
        let (shutdown_tx, _) = broadcast::channel::<()>(8);
        Self {
            core,
            auth_token: config.auth_token,
            active_hub_ws: Arc::new(AtomicUsize::new(0)),
            last_activity_ms: Arc::new(AtomicU64::new(0)),
            last_hub_seen_ms: Arc::new(AtomicU64::new(0)),
            idle_shutdown_secs: config.idle_shutdown_secs,
            orphan_timeout_secs: config.orphan_timeout_secs,
            shutdown_requested: Arc::new(AtomicBool::new(false)),
            shutdown_tx,
            idle_monitor: Arc::new(std::sync::Mutex::new(None)),
        }
    }

    fn monotonic_ms(&self) -> u64 {
        self.core
            .started_at
            .elapsed()
            .as_millis()
            .min(u64::MAX as u128) as u64
    }

    pub fn touch_activity(&self) {
        self.last_activity_ms
            .store(self.monotonic_ms(), Ordering::Relaxed);
    }

    pub fn touch_hub_activity(&self) {
        let now = self.monotonic_ms();
        self.last_activity_ms.store(now, Ordering::Relaxed);
        self.last_hub_seen_ms.store(now, Ordering::Relaxed);
    }

    pub fn active_ws_count(&self) -> usize {
        self.active_hub_ws.load(Ordering::Relaxed)
    }

    pub fn subscribe_shutdown(&self) -> broadcast::Receiver<()> {
        self.shutdown_tx.subscribe()
    }

    pub fn trigger_shutdown(&self) {
        if !self.shutdown_requested.swap(true, Ordering::SeqCst) {
            let _ = self.shutdown_tx.send(());
        }
    }

    /// Spawns background idle + orphan watchdog for SSH-bootstrapped ephemeral nodes (Strategy ②).
    pub fn spawn_idle_monitor(&self) {
        if self.idle_shutdown_secs == 0 && self.orphan_timeout_secs == 0 {
            return;
        }
        let runtime = self.clone();
        let handle = tokio::spawn(async move {
            let mut interval = tokio::time::interval(Duration::from_millis(250));
            interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
            loop {
                interval.tick().await;
                if runtime.shutdown_requested.load(Ordering::Relaxed) {
                    break;
                }
                let live_ptys = runtime.core.live_session_count();
                let active_ws = runtime.active_ws_count();
                let now_ms = runtime.monotonic_ms();
                if active_ws > 0 {
                    runtime.touch_hub_activity();
                    continue;
                }
                if live_ptys > 0 {
                    // Live PTY keeps idle_shutdown_secs at bay, but does NOT mask Hub orphan disconnect.
                    runtime.touch_activity();
                } else if runtime.idle_shutdown_secs > 0 {
                    let last_ms = runtime.last_activity_ms.load(Ordering::Relaxed);
                    let idle_ms = now_ms.saturating_sub(last_ms);
                    if idle_ms >= runtime.idle_shutdown_secs.saturating_mul(1000) {
                        tracing::info!(
                            idle_secs = idle_ms / 1000,
                            "Harbor Node idle with 0 live PTYs and 0 Hub WS connections; shutting down cleanly"
                        );
                        runtime.trigger_shutdown();
                        break;
                    }
                }
                if runtime.orphan_timeout_secs > 0 {
                    let last_hub_ms = runtime.last_hub_seen_ms.load(Ordering::Relaxed);
                    let orphan_ms = now_ms.saturating_sub(last_hub_ms);
                    if orphan_ms >= runtime.orphan_timeout_secs.saturating_mul(1000) {
                        tracing::info!(
                            orphan_secs = orphan_ms / 1000,
                            live_ptys,
                            "Harbor Node orphan timeout reached; shutting down cleanly"
                        );
                        runtime.trigger_shutdown();
                        break;
                    }
                }
            }
        });
        if let Some(prev) = self
            .idle_monitor
            .lock()
            .expect("idle monitor lock")
            .replace(handle)
        {
            prev.abort();
        }
    }

    pub fn shutdown(&self) {
        if let Some(handle) = self.idle_monitor.lock().expect("idle monitor lock").take() {
            handle.abort();
        }
        self.core.shutdown();
    }
}

struct WsConnectionGuard {
    runtime: NodeRuntime,
}

impl WsConnectionGuard {
    fn new(runtime: NodeRuntime) -> Self {
        runtime.active_hub_ws.fetch_add(1, Ordering::Relaxed);
        runtime.touch_hub_activity();
        Self { runtime }
    }
}

impl Drop for WsConnectionGuard {
    fn drop(&mut self) {
        self.runtime.active_hub_ws.fetch_sub(1, Ordering::Relaxed);
        self.runtime.touch_hub_activity();
    }
}

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    let len_match = a.len() == b.len();
    let mut diff = 0u8;
    let max_len = a.len().max(b.len());
    for i in 0..max_len {
        let ba = a.get(i).copied().unwrap_or(0);
        let bb = b.get(i).copied().unwrap_or(0);
        diff |= ba ^ bb;
    }
    len_match && diff == 0
}

fn extract_bearer_token(headers: &HeaderMap) -> Option<&str> {
    let raw = headers.get(header::AUTHORIZATION)?.to_str().ok()?.trim();
    raw.strip_prefix("Bearer ")
        .or_else(|| raw.strip_prefix("bearer "))
        .map(str::trim)
        .filter(|s| !s.is_empty())
}

async fn node_auth_middleware(
    State(state): State<NodeRuntime>,
    req: Request,
    next: Next,
) -> Response {
    let path = req.uri().path();
    let is_public = path == "/api/health" || path == "/node/health";
    if !is_public && let Some(expected) = state.auth_token.as_deref() {
        let provided = extract_bearer_token(req.headers());
        let valid =
            provided.is_some_and(|tok| constant_time_eq(tok.as_bytes(), expected.as_bytes()));
        if !valid {
            return (
                StatusCode::UNAUTHORIZED,
                Json(ApiError {
                    code: "unauthorized".into(),
                    message: "Missing or invalid Bearer auth token".into(),
                }),
            )
                .into_response();
        }
    }
    if !is_public {
        state.touch_hub_activity();
    }
    next.run(req).await
}

pub fn build_node_router(state: NodeRuntime) -> Router {
    let protected_state = state.clone();
    Router::new()
        .route("/api/health", get(node_health))
        .route("/node/health", get(node_health))
        .route("/node/shutdown", post(node_shutdown))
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
        .route("/node/sessions/{id}/tail", get(node_tail_session))
        .route("/node/sessions/{id}/history", get(node_history_session))
        .route("/node/sessions/{id}/snapshot", get(node_snapshot_session))
        .route("/node/hooks/agent", post(node_agent_hook))
        .route("/api/hooks/agent", post(node_agent_hook))
        .route("/node/ws", get(node_ws_handler))
        .route("/ws", get(node_ws_handler))
        .layer(middleware::from_fn_with_state(
            protected_state,
            node_auth_middleware,
        ))
        .layer(middleware::from_fn(
            crate::transport::origin::enforce_node_origin_middleware,
        ))
        .layer(TraceLayer::new_for_http())
        .with_state(state)
}

async fn node_health(State(state): State<NodeRuntime>) -> Json<HealthResponse> {
    Json(state.core.health("node"))
}

async fn node_shutdown(State(state): State<NodeRuntime>) -> StatusCode {
    tracing::info!("Received explicit POST /node/shutdown");
    state.trigger_shutdown();
    StatusCode::ACCEPTED
}

#[derive(Debug, Deserialize)]
struct RootPathQuery {
    root_path: String,
}

async fn node_discover(
    State(state): State<NodeRuntime>,
    Query(q): Query<RootPathQuery>,
) -> Result<Json<NodeDiscoverResponse>, NodeCoreErr> {
    state.core.discover(&q.root_path).map(Json)
}

#[derive(Debug, Deserialize)]
struct NodeFsQuery {
    root_path: String,
    #[serde(default)]
    path: String,
}

async fn node_fs_list(
    State(state): State<NodeRuntime>,
    Query(q): Query<NodeFsQuery>,
) -> Result<Json<FsListResponse>, NodeCoreErr> {
    state.core.fs_list(&q.root_path, &q.path).await.map(Json)
}

async fn node_fs_read(
    State(state): State<NodeRuntime>,
    Query(q): Query<NodeFsQuery>,
) -> Result<Json<FsReadResponse>, NodeCoreErr> {
    state.core.fs_read(&q.root_path, &q.path).await.map(Json)
}

async fn node_fs_raw(
    State(state): State<NodeRuntime>,
    route: MatchedPath,
    headers: HeaderMap,
    Query(q): Query<NodeFsQuery>,
) -> Result<Response, NodeCoreErr> {
    let gallery = route.as_str().ends_with("/gallery-asset");
    state
        .core
        .fs_raw(&q.root_path, &q.path, &headers, gallery)
        .await
}

#[derive(Debug, Deserialize)]
struct NodePasteImageQuery {
    session_id: String,
}

async fn node_fs_paste_image(
    State(state): State<NodeRuntime>,
    Query(q): Query<NodePasteImageQuery>,
    headers: HeaderMap,
    body: Bytes,
) -> Result<Json<FsPasteImageResponse>, NodeCoreErr> {
    let content_type = headers
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("image/png");
    state
        .core
        .fs_paste_image(&q.session_id, content_type, &body)
        .await
        .map(Json)
}

#[derive(Debug, Deserialize)]
struct NodeFsFilesQuery {
    root_path: String,
    #[serde(default)]
    q: String,
    limit: Option<usize>,
}

async fn node_fs_files(
    State(state): State<NodeRuntime>,
    Query(q): Query<NodeFsFilesQuery>,
) -> Result<Json<FsQuickOpenResponse>, NodeCoreErr> {
    state
        .core
        .fs_files(&q.root_path, &q.q, q.limit.unwrap_or(80))
        .await
        .map(Json)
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
    State(state): State<NodeRuntime>,
    Query(q): Query<NodeFsSearchQuery>,
) -> Result<Json<FsSearchResponse>, NodeCoreErr> {
    state
        .core
        .fs_search(
            &q.root_path,
            &q.q,
            q.case_sensitive,
            q.regex,
            q.limit.unwrap_or(100),
        )
        .await
        .map(Json)
}

async fn node_fs_write(
    State(state): State<NodeRuntime>,
    Query(q): Query<RootPathQuery>,
    Json(req): Json<FsWriteRequest>,
) -> Result<Json<FsWriteResponse>, NodeCoreErr> {
    state.core.fs_write(&q.root_path, &req).await.map(Json)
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
    State(state): State<NodeRuntime>,
    Query(q): Query<NodeGitStatusQuery>,
) -> Result<Json<ProjectGitStatusResponse>, NodeCoreErr> {
    state
        .core
        .git_status(
            &q.root_path,
            &q.project_id.unwrap_or_default(),
            q.session_id,
        )
        .await
        .map(Json)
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
    State(state): State<NodeRuntime>,
    Query(q): Query<NodeGitDiffQuery>,
) -> Result<Json<GitDiffResponse>, NodeCoreErr> {
    state
        .core
        .git_diff(&q.root_path, &q.repo, q.file.as_deref(), q.staged)
        .await
        .map(Json)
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
    State(state): State<NodeRuntime>,
    Query(q): Query<NodeGitStructuredDiffQuery>,
) -> Result<Json<GitStructuredDiffResponse>, NodeCoreErr> {
    state
        .core
        .git_structured_diff(
            &q.root_path,
            &q.repo,
            q.file.as_deref(),
            q.staged,
            q.commit.as_deref(),
        )
        .await
        .map(Json)
}

#[derive(Debug, Deserialize)]
struct NodeGitFileChangesQuery {
    root_path: String,
    path: String,
}

async fn node_git_file_changes(
    State(state): State<NodeRuntime>,
    Query(q): Query<NodeGitFileChangesQuery>,
) -> Result<Json<GitFileLineChangesResponse>, NodeCoreErr> {
    state
        .core
        .git_file_line_changes(&q.root_path, &q.path)
        .await
        .map(Json)
}

#[derive(Debug, Deserialize)]
struct NodeGitRepoQuery {
    root_path: String,
    #[serde(default = "default_dot")]
    repo: String,
    limit: Option<usize>,
}

async fn node_git_log(
    State(state): State<NodeRuntime>,
    Query(q): Query<NodeGitRepoQuery>,
) -> Result<Json<GitLogResponse>, NodeCoreErr> {
    state
        .core
        .git_log(&q.root_path, &q.repo, q.limit.unwrap_or(15))
        .await
        .map(Json)
}

#[derive(Debug, Deserialize)]
struct NodeGitCommitDiffQuery {
    root_path: String,
    #[serde(default = "default_dot")]
    repo: String,
    commit: String,
}

async fn node_git_commit_diff(
    State(state): State<NodeRuntime>,
    Query(q): Query<NodeGitCommitDiffQuery>,
) -> Result<Json<GitDiffResponse>, NodeCoreErr> {
    state
        .core
        .git_commit_diff(&q.root_path, &q.repo, &q.commit)
        .await
        .map(Json)
}

async fn node_git_branches(
    State(state): State<NodeRuntime>,
    Query(q): Query<NodeGitRepoQuery>,
) -> Result<Json<GitBranchesResponse>, NodeCoreErr> {
    state
        .core
        .git_branches(&q.root_path, &q.repo)
        .await
        .map(Json)
}

async fn node_git_stage(
    State(state): State<NodeRuntime>,
    Query(q): Query<RootPathQuery>,
    Json(req): Json<GitStageRequest>,
) -> Result<Json<GitActionResponse>, NodeCoreErr> {
    state.core.git_stage(&q.root_path, &req).await.map(Json)
}

async fn node_git_unstage(
    State(state): State<NodeRuntime>,
    Query(q): Query<RootPathQuery>,
    Json(req): Json<GitStageRequest>,
) -> Result<Json<GitActionResponse>, NodeCoreErr> {
    state.core.git_unstage(&q.root_path, &req).await.map(Json)
}

async fn node_git_discard(
    State(state): State<NodeRuntime>,
    Query(q): Query<RootPathQuery>,
    Json(req): Json<GitDiscardRequest>,
) -> Result<Json<GitActionResponse>, NodeCoreErr> {
    state.core.git_discard(&q.root_path, &req).await.map(Json)
}

async fn node_git_commit(
    State(state): State<NodeRuntime>,
    Query(q): Query<RootPathQuery>,
    Json(req): Json<GitCommitRequest>,
) -> Result<Json<GitActionResponse>, NodeCoreErr> {
    state.core.git_commit(&q.root_path, &req).await.map(Json)
}

async fn node_git_checkout(
    State(state): State<NodeRuntime>,
    Query(q): Query<RootPathQuery>,
    Json(req): Json<GitCheckoutRequest>,
) -> Result<Json<GitActionResponse>, NodeCoreErr> {
    state.core.git_checkout(&q.root_path, &req).await.map(Json)
}

async fn node_git_sync(
    State(state): State<NodeRuntime>,
    Query(q): Query<RootPathQuery>,
    Json(req): Json<GitSyncRequest>,
) -> Result<Json<GitActionResponse>, NodeCoreErr> {
    state.core.git_sync(&q.root_path, &req).await.map(Json)
}

async fn node_list_sessions(State(state): State<NodeRuntime>) -> Json<Vec<SessionSummary>> {
    Json(state.core.list_sessions(None))
}

async fn node_create_session(
    State(state): State<NodeRuntime>,
    Json(req): Json<NodeCreateSessionRequest>,
) -> Result<(StatusCode, Json<SessionSummary>), NodeCoreErr> {
    state
        .core
        .create_remote_session(req)
        .map(|s| (StatusCode::CREATED, Json(s)))
}

async fn node_delete_session(
    State(state): State<NodeRuntime>,
    Path(id): Path<String>,
) -> Result<Json<SessionSummary>, NodeCoreErr> {
    state.core.kill_session(&id).map(Json)
}

#[derive(Debug, Deserialize)]
struct NodeTailQuery {
    max_bytes: Option<usize>,
    strip_ansi: Option<bool>,
}

async fn node_tail_session(
    State(state): State<NodeRuntime>,
    Path(id): Path<String>,
    Query(query): Query<NodeTailQuery>,
) -> Result<Json<SessionTailResponse>, NodeCoreErr> {
    let max_bytes = query.max_bytes.unwrap_or(32_768);
    let strip_ansi = query.strip_ansi.unwrap_or(false);
    state
        .core
        .session_tail(&id, max_bytes, strip_ansi)
        .await
        .map(Json)
}

async fn node_history_session(
    State(state): State<NodeRuntime>,
    Path(id): Path<String>,
) -> Result<Json<SessionHistoryResponse>, NodeCoreErr> {
    state.core.session_history(&id).await.map(Json)
}

#[derive(Debug, Deserialize)]
struct SnapshotQuery {
    max_rows: Option<u32>,
}

async fn node_snapshot_session(
    State(state): State<NodeRuntime>,
    Path(id): Path<String>,
    Query(query): Query<SnapshotQuery>,
) -> Result<Response, NodeCoreErr> {
    let snap = state.core.session_snapshot_vt(&id, query.max_rows).await?;
    let mut headers = HeaderMap::new();
    headers.insert("x-harbor-cols", snap.cols.into());
    headers.insert("x-harbor-rows", snap.rows.into());
    headers.insert("x-harbor-snapshot-rows", snap.snapshot_rows.into());
    headers.insert("x-harbor-total-rows", snap.total_rows.into());
    headers.insert(
        "x-harbor-truncated-history",
        if snap.truncated_history {
            "true"
        } else {
            "false"
        }
        .parse()
        .expect("static header"),
    );
    headers.insert(
        "x-harbor-applied-offset",
        snap.applied_offset
            .to_string()
            .parse()
            .expect("numeric header"),
    );
    Ok((StatusCode::OK, headers, snap.bytes).into_response())
}

async fn node_paste_session(
    State(state): State<NodeRuntime>,
    Path(id): Path<String>,
    Json(req): Json<PasteSessionRequest>,
) -> Result<StatusCode, NodeCoreErr> {
    state
        .core
        .paste_session(&id, &req)
        .await
        .map(|_| StatusCode::NO_CONTENT)
}

async fn node_agent_hook(
    State(state): State<NodeRuntime>,
    Json(req): Json<AgentHookRequest>,
) -> Result<StatusCode, NodeCoreErr> {
    state.core.apply_hook(&req).map(|_| StatusCode::NO_CONTENT)
}

async fn node_ws_handler(
    ws: IncomingUpgrade,
    State(state): State<NodeRuntime>,
) -> impl IntoResponse {
    match ws.upgrade(harbor_ws_options()) {
        Ok((resp, fut)) => {
            tokio::spawn(async move {
                let _guard = WsConnectionGuard::new(state.clone());
                if let Ok(socket) = fut.await {
                    serve_ws(socket, std::sync::Arc::new(state.core.clone())).await;
                }
            });
            resp.into_response()
        }
        Err(err) => (
            StatusCode::BAD_REQUEST,
            format!("WebSocket upgrade failed: {err}"),
        )
            .into_response(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::body::Body;
    use axum::http::Request as HttpRequest;
    use harbor_protocol::NodeRef;
    use tower::ServiceExt;

    #[tokio::test]
    async fn auth_middleware_allows_health_and_rejects_unauthenticated_node_requests() {
        let dir = tempfile::tempdir().unwrap();
        let rt = NodeRuntime::open_with_config(
            dir.path().to_path_buf(),
            "http://127.0.0.1:0".into(),
            NodeServerConfig {
                auth_token: Some("secret-token-xyz".into()),
                idle_shutdown_secs: 0,
                orphan_timeout_secs: 0,
            },
        );
        let app = build_node_router(rt);

        let health = app
            .clone()
            .oneshot(
                HttpRequest::builder()
                    .uri("/node/health")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(health.status(), StatusCode::OK);

        let unauth = app
            .clone()
            .oneshot(
                HttpRequest::builder()
                    .uri("/node/sessions")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(unauth.status(), StatusCode::UNAUTHORIZED);

        let wrong = app
            .clone()
            .oneshot(
                HttpRequest::builder()
                    .uri("/node/sessions")
                    .header(header::AUTHORIZATION, "Bearer wrong-token")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(wrong.status(), StatusCode::UNAUTHORIZED);

        let ok = app
            .oneshot(
                HttpRequest::builder()
                    .uri("/node/sessions")
                    .header(header::AUTHORIZATION, "Bearer secret-token-xyz")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(ok.status(), StatusCode::OK);
    }

    #[tokio::test]
    async fn node_shutdown_endpoint_triggers_shutdown_signal() {
        let dir = tempfile::tempdir().unwrap();
        let rt = NodeRuntime::open_with_config(
            dir.path().to_path_buf(),
            "http://127.0.0.1:0".into(),
            NodeServerConfig {
                auth_token: Some("tok".into()),
                ..Default::default()
            },
        );
        let mut rx = rt.subscribe_shutdown();
        let app = build_node_router(rt);

        let res = app
            .oneshot(
                HttpRequest::builder()
                    .method("POST")
                    .uri("/node/shutdown")
                    .header(header::AUTHORIZATION, "Bearer tok")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::ACCEPTED);
        assert!(
            tokio::time::timeout(Duration::from_secs(1), rx.recv())
                .await
                .is_ok()
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn idle_monitor_stays_alive_with_live_pty_and_shuts_down_when_idle() {
        let dir = tempfile::tempdir().unwrap();
        let rt = NodeRuntime::open_with_config(
            dir.path().to_path_buf(),
            "http://127.0.0.1:0".into(),
            NodeServerConfig {
                auth_token: None,
                idle_shutdown_secs: 1,
                orphan_timeout_secs: 0,
            },
        );
        let mut rx = rt.subscribe_shutdown();
        rt.spawn_idle_monitor();

        let summary = rt
            .core
            .spawn_session(
                crate::pty::SpawnSessionTarget {
                    forced_session_id: None,
                    node: NodeRef::Local,
                    root_path: dir.path().to_string_lossy().into_owned(),
                    forward_ssh_host: None,
                    title_locked: false,
                    repos: vec![],
                    commands: vec![],
                    forwards: vec![],
                    parent_session_id: None,
                    role: None,
                },
                serde_json::from_value(serde_json::json!({
                    "project_id": "p",
                    "command": "/bin/sh",
                    "args": ["-c", "sleep 5"]
                }))
                .unwrap(),
            )
            .unwrap();

        // Even past idle_shutdown_secs, a live PTY must keep NodeRuntime alive.
        tokio::time::sleep(Duration::from_millis(1300)).await;
        assert!(matches!(
            rx.try_recv(),
            Err(broadcast::error::TryRecvError::Empty)
        ));

        rt.core.kill_session(&summary.id).unwrap();
        // Once live PTY reaches 0 and no Hub WS is connected, shutdown fires promptly.
        assert!(
            tokio::time::timeout(Duration::from_secs(3), rx.recv())
                .await
                .is_ok()
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn orphan_timeout_fires_even_with_live_pty_when_no_hub_is_connected() {
        let dir = tempfile::tempdir().unwrap();
        let rt = NodeRuntime::open_with_config(
            dir.path().to_path_buf(),
            "http://127.0.0.1:0".into(),
            NodeServerConfig {
                auth_token: None,
                idle_shutdown_secs: 60,
                orphan_timeout_secs: 1,
            },
        );
        let mut rx = rt.subscribe_shutdown();
        rt.spawn_idle_monitor();

        let summary = rt
            .core
            .spawn_session(
                crate::pty::SpawnSessionTarget {
                    forced_session_id: None,
                    node: NodeRef::Local,
                    root_path: dir.path().to_string_lossy().into_owned(),
                    forward_ssh_host: None,
                    title_locked: false,
                    repos: vec![],
                    commands: vec![],
                    forwards: vec![],
                    parent_session_id: None,
                    role: None,
                },
                serde_json::from_value(serde_json::json!({
                    "project_id": "p",
                    "command": "/bin/sh",
                    "args": ["-c", "sleep 5"]
                }))
                .unwrap(),
            )
            .unwrap();

        assert!(
            tokio::time::timeout(Duration::from_secs(3), rx.recv())
                .await
                .is_ok(),
            "orphan timeout should trigger when Hub is absent even with live PTY"
        );
        let _ = rt.core.kill_session(&summary.id);
    }
}
