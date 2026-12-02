use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::{Arc, Mutex as StdMutex};
use std::time::{Duration, Instant};

use axum::extract::ws::WebSocketUpgrade;
use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::response::IntoResponse;
use axum::routing::{delete, get, post};
use axum::{Json, Router};
use bytes::Bytes;
use futures_util::{SinkExt, StreamExt};
use harbor_core::discovery::discover_project_repos;
use harbor_core::fs::{LocalWorkspaceFs, WorkspaceFs};
use harbor_core::git::{collect_project_git_status, get_repo_diff};
use harbor_protocol::{
    AgentHookRequest, ApiError, CreateSessionRequest, FsListResponse, FsReadResponse,
    GitDiffResponse, HealthResponse, NodeCreateSessionRequest, NodeDiscoverResponse, NodeRef,
    PROTOCOL_VERSION, PasteSessionRequest, ProjectGitStatusResponse, SessionSummary,
    WsClientEvent, WsServerEvent,
};
use serde::Deserialize;
use tokio::sync::{Mutex, broadcast, mpsc};
use tokio::task::JoinHandle;
use tokio_tungstenite::connect_async;
use tokio_tungstenite::tungstenite::Message as TungsteniteMsg;
use tower_http::cors::CorsLayer;
use tower_http::trace::TraceLayer;
use uuid::Uuid;

use crate::pty::{PtyManager, SpawnSessionTarget};
use crate::routes::serve_ws;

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
        let (events_tx, _) = broadcast::channel(256);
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
        .route("/node/git/status", get(node_git_status))
        .route("/node/git/diff", get(node_git_diff))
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
    let (layout_kind, repos) = discover_project_repos(&root)
        .map_err(|e| node_err(StatusCode::INTERNAL_SERVER_ERROR, "discover_error", e.to_string()))?;
    Ok(Json(NodeDiscoverResponse { layout_kind, repos }))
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
    let (_, discovered) = discover_project_repos(&root)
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
        discover_project_repos(&root).map(|(_, r)| r).unwrap_or_default()
    } else {
        Vec::new()
    };

    let target = SpawnSessionTarget {
        forced_session_id,
        node: NodeRef::Local,
        root_path: req.root_path.clone(),
        is_node_runtime: true,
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
) -> Result<StatusCode, (StatusCode, Json<ApiError>)> {
    let uuid = Uuid::parse_str(&id)
        .map_err(|_| node_err(StatusCode::BAD_REQUEST, "invalid_id", "Invalid session UUID"))?;
    match state.pty.kill_session(uuid) {
        Ok(true) => Ok(StatusCode::NO_CONTENT),
        Ok(false) => Err(node_err(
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
        .apply_hook_state(uuid, req.state, req.message)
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

/// Deduplicated Hub-side client for one remote `harbor-daemon --mode node` instance.
pub struct RemoteNodeClient {
    pub endpoint: String,
    http: reqwest::Client,
    out_tx: mpsc::Sender<TungsteniteMsg>,
    control_task: Mutex<Option<JoinHandle<()>>>,
}

impl RemoteNodeClient {
    fn new(endpoint: String, events_tx: broadcast::Sender<WsServerEvent>) -> Self {
        let http = reqwest::Client::builder()
            .connect_timeout(Duration::from_secs(3))
            .timeout(Duration::from_secs(15))
            .build()
            .expect("reqwest client builder");

        let (out_tx, mut out_rx) = mpsc::channel::<TungsteniteMsg>(512);
        let ws_url = http_to_ws_url(&endpoint, "/node/ws");

        let task = tokio::spawn(async move {
            loop {
                let Ok((ws_stream, _)) = connect_async(&ws_url).await else {
                    // Drain stale buffered input frames while offline so channel doesn't stall
                    while out_rx.try_recv().is_ok() {}
                    tokio::time::sleep(Duration::from_secs(2)).await;
                    continue;
                };

                let (mut sink, mut stream) = ws_stream.split();
                loop {
                    tokio::select! {
                        Some(msg) = out_rx.recv() => {
                            if sink.send(msg).await.is_err() {
                                break;
                            }
                        }
                        incoming = stream.next() => {
                            match incoming {
                                Some(Ok(TungsteniteMsg::Text(txt))) => {
                                    if let Ok(evt) = serde_json::from_str::<WsServerEvent>(&txt) {
                                        match evt {
                                            WsServerEvent::SessionsChanged { .. }
                                            | WsServerEvent::SessionStateChanged { .. }
                                            | WsServerEvent::SessionNotification { .. } => {
                                                let _ = events_tx.send(evt);
                                            }
                                            _ => {}
                                        }
                                    }
                                }
                                Some(Ok(TungsteniteMsg::Close(_))) | Some(Err(_)) | None => break,
                                _ => {}
                            }
                        }
                    }
                }
                tokio::time::sleep(Duration::from_secs(1)).await;
            }
        });

        Self {
            endpoint,
            http,
            out_tx,
            control_task: Mutex::new(Some(task)),
        }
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

    pub async fn list_sessions(&self) -> Result<Vec<SessionSummary>, String> {
        let res = self
            .http
            .get(format!("{}/node/sessions", self.endpoint))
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
                endpoint: self.endpoint.clone(),
            };
        }
        Ok(sessions)
    }

    pub async fn spawn_session(
        &self,
        req: NodeCreateSessionRequest,
    ) -> Result<SessionSummary, String> {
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
        Ok(summary)
    }

    pub async fn kill_session(&self, id: Uuid) -> Result<bool, String> {
        let res = self
            .http
            .delete(format!("{}/node/sessions/{id}", self.endpoint))
            .send()
            .await
            .map_err(|e| format!("Node delete session failed: {e}"))?;
        if res.status() == StatusCode::NOT_FOUND {
            return Ok(false);
        }
        if !res.status().is_success() {
            return Err(Self::decode_api_error(res).await);
        }
        Ok(true)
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
            while let Some(Ok(msg)) = stream.next().await {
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
    async fn deduplicates_node_clients_by_normalized_endpoint() {
        let (tx, _) = broadcast::channel(8);
        let mgr = NodeManager::new(tx);
        let c1 = mgr.client_for("http://127.0.0.1:49999/");
        let c2 = mgr.client_for("127.0.0.1:49999");
        assert!(Arc::ptr_eq(&c1, &c2));
        mgr.shutdown_all().await;
    }
}
