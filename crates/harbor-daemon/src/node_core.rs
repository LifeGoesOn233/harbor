use std::path::PathBuf;
use std::time::Instant;

use axum::Json;
use axum::http::StatusCode;
use bytes::Bytes;
use harbor_core::discovery::discover_project_repos;
use harbor_core::fs::{LocalWorkspaceFs, save_pasted_image};
use harbor_core::git::{
    checkout_repo_branch, collect_project_git_status, commit_repo, discard_repo_file,
    get_commit_diff, get_file_line_changes, get_repo_diff, get_repo_log, get_structured_diff,
    list_repo_branches, stage_repo_paths, sync_repo, unstage_repo_paths,
};
use harbor_core::path::expand_home_path;
use harbor_core::search::{quick_open_files, search_workspace_text};
use harbor_protocol::{
    AgentHookRequest, ApiError, CreateSessionRequest, FsListResponse, FsPasteImageResponse,
    FsQuickOpenResponse, FsReadResponse, FsSearchResponse, FsWriteRequest, FsWriteResponse,
    GitActionResponse, GitBranchesResponse, GitCheckoutRequest, GitCommitRequest, GitDiffResponse,
    GitDiscardRequest, GitFileLineChangesResponse, GitLogResponse, GitStageRequest,
    GitStructuredDiffResponse, GitSyncRequest, HealthResponse, NodeCreateSessionRequest,
    NodeDiscoverResponse, NodeRef, PROTOCOL_VERSION, PasteSessionRequest, ProjectGitStatusResponse,
    SessionHistoryResponse, SessionSummary, SessionTailResponse, WsServerEvent,
};
use tokio::sync::{broadcast, mpsc};
use uuid::Uuid;
use yawc::Frame;

use crate::pty::{PtyManager, PtySubscription, PtyWriteError, SpawnSessionTarget};
use crate::transport::ws::{
    WsBoxFuture, WsPtyError, WsPtyStream, WsPtySubscription, WsPtySyncMeta, WsSessionBackend,
};
use crate::turn::TurnTransition;
use crate::vt::{VtSnapshot, clamp_snapshot_max_rows};

pub type NodeCoreErr = (StatusCode, Json<ApiError>);

pub fn node_core_err(status: StatusCode, code: &str, message: impl Into<String>) -> NodeCoreErr {
    (
        status,
        Json(ApiError {
            code: code.into(),
            message: message.into(),
        }),
    )
}

/// Unified workspace + PTY execution core shared cleanly by Hub (`Local`) and Remote Node (`--mode node`).
#[derive(Clone)]
pub struct NodeCore {
    pub data_dir: PathBuf,
    pub started_at: Instant,
    pub events_tx: broadcast::Sender<WsServerEvent>,
    pub pty: PtyManager,
}

impl NodeCore {
    pub fn new(
        data_dir: PathBuf,
        daemon_url: String,
        events_tx: broadcast::Sender<WsServerEvent>,
        auth_token: Option<String>,
    ) -> Self {
        let pty = PtyManager::new(events_tx.clone(), daemon_url).with_auth_token(auth_token);
        Self {
            data_dir,
            started_at: Instant::now(),
            events_tx,
            pty,
        }
    }

    pub fn health(&self, mode: &str) -> HealthResponse {
        HealthResponse {
            status: "ok".into(),
            mode: mode.into(),
            version: env!("CARGO_PKG_VERSION").into(),
            protocol_version: PROTOCOL_VERSION,
            pid: std::process::id(),
            uptime_secs: self.started_at.elapsed().as_secs(),
            data_dir: self.data_dir.to_string_lossy().into_owned(),
        }
    }

    pub fn resolve_root_dir(&self, raw_root: &str) -> Result<PathBuf, NodeCoreErr> {
        let root = expand_home_path(raw_root);
        if !root.is_dir() {
            return Err(node_core_err(
                StatusCode::BAD_REQUEST,
                "invalid_root",
                format!("Workspace path '{raw_root}' does not exist or is not a directory"),
            ));
        }
        Ok(root)
    }

    pub fn discover(&self, raw_root: &str) -> Result<NodeDiscoverResponse, NodeCoreErr> {
        let root = self.resolve_root_dir(raw_root)?;
        let repos = discover_project_repos(&root).map_err(|e| {
            node_core_err(
                StatusCode::INTERNAL_SERVER_ERROR,
                "discover_error",
                e.to_string(),
            )
        })?;
        Ok(NodeDiscoverResponse { repos })
    }

    pub async fn fs_list(
        &self,
        raw_root: &str,
        rel_path: &str,
    ) -> Result<FsListResponse, NodeCoreErr> {
        let root = self.resolve_root_dir(raw_root)?;
        LocalWorkspaceFs::new(root)
            .list_dir(rel_path)
            .await
            .map_err(|e| node_core_err(StatusCode::BAD_REQUEST, "fs_error", e.to_string()))
    }

    pub async fn fs_read(
        &self,
        raw_root: &str,
        rel_path: &str,
    ) -> Result<FsReadResponse, NodeCoreErr> {
        let root = self.resolve_root_dir(raw_root)?;
        LocalWorkspaceFs::new(root)
            .read_file(rel_path)
            .await
            .map_err(|e| node_core_err(StatusCode::BAD_REQUEST, "fs_error", e.to_string()))
    }

    pub async fn fs_raw(
        &self,
        raw_root: &str,
        rel_path: &str,
        headers: &axum::http::HeaderMap,
        gallery: bool,
    ) -> Result<axum::response::Response, NodeCoreErr> {
        let root = self.resolve_root_dir(raw_root)?;
        crate::transport::raw::serve_local_raw_file(&root, rel_path, headers, gallery).await
    }

    pub async fn fs_files(
        &self,
        raw_root: &str,
        q: &str,
        limit: usize,
    ) -> Result<FsQuickOpenResponse, NodeCoreErr> {
        let root = self.resolve_root_dir(raw_root)?;
        quick_open_files(&root, q, limit)
            .await
            .map_err(|e| node_core_err(StatusCode::BAD_REQUEST, "fs_search_error", e.to_string()))
    }

    pub async fn fs_search(
        &self,
        raw_root: &str,
        q: &str,
        case_sensitive: bool,
        regex: bool,
        limit: usize,
    ) -> Result<FsSearchResponse, NodeCoreErr> {
        let root = self.resolve_root_dir(raw_root)?;
        search_workspace_text(&root, q, case_sensitive, regex, limit)
            .await
            .map_err(|e| node_core_err(StatusCode::BAD_REQUEST, "fs_search_error", e.to_string()))
    }

    pub async fn fs_write(
        &self,
        raw_root: &str,
        req: &FsWriteRequest,
    ) -> Result<FsWriteResponse, NodeCoreErr> {
        let root = self.resolve_root_dir(raw_root)?;
        LocalWorkspaceFs::new(root)
            .write_file(&req.path, &req.content)
            .await
            .map_err(|e| node_core_err(StatusCode::BAD_REQUEST, "fs_write_error", e.to_string()))
    }

    pub async fn fs_paste_image(
        &self,
        session_id: &str,
        content_type: &str,
        body: &[u8],
    ) -> Result<FsPasteImageResponse, NodeCoreErr> {
        let path = save_pasted_image(session_id, content_type, body)
            .await
            .map_err(|e| {
                node_core_err(StatusCode::BAD_REQUEST, "paste_image_error", e.to_string())
            })?;
        Ok(FsPasteImageResponse { path })
    }

    pub async fn git_status(
        &self,
        raw_root: &str,
        project_id: &str,
        session_id: Option<String>,
    ) -> Result<ProjectGitStatusResponse, NodeCoreErr> {
        let root = self.resolve_root_dir(raw_root)?;
        let discovered = discover_project_repos(&root)
            .map_err(|e| node_core_err(StatusCode::BAD_REQUEST, "git_error", e.to_string()))?;
        let repos = collect_project_git_status(&root, &discovered)
            .await
            .map_err(|e| {
                node_core_err(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "git_error",
                    e.to_string(),
                )
            })?;
        Ok(ProjectGitStatusResponse {
            project_id: project_id.to_owned(),
            session_id,
            repos,
        })
    }

    pub async fn git_diff(
        &self,
        raw_root: &str,
        repo: &str,
        file: Option<&str>,
        staged: bool,
    ) -> Result<GitDiffResponse, NodeCoreErr> {
        let root = self.resolve_root_dir(raw_root)?;
        get_repo_diff(&root, repo, file, staged)
            .await
            .map_err(|e| node_core_err(StatusCode::BAD_REQUEST, "git_error", e.to_string()))
    }

    pub async fn git_structured_diff(
        &self,
        raw_root: &str,
        repo: &str,
        file: Option<&str>,
        staged: bool,
        commit: Option<&str>,
    ) -> Result<GitStructuredDiffResponse, NodeCoreErr> {
        let root = self.resolve_root_dir(raw_root)?;
        get_structured_diff(&root, repo, file, staged, commit)
            .await
            .map_err(|e| node_core_err(StatusCode::BAD_REQUEST, "git_error", e.to_string()))
    }

    pub async fn git_file_line_changes(
        &self,
        raw_root: &str,
        rel_path: &str,
    ) -> Result<GitFileLineChangesResponse, NodeCoreErr> {
        let root = self.resolve_root_dir(raw_root)?;
        get_file_line_changes(&root, rel_path)
            .await
            .map_err(|e| node_core_err(StatusCode::BAD_REQUEST, "git_error", e.to_string()))
    }

    pub async fn git_log(
        &self,
        raw_root: &str,
        repo: &str,
        limit: usize,
    ) -> Result<GitLogResponse, NodeCoreErr> {
        let root = self.resolve_root_dir(raw_root)?;
        get_repo_log(&root, repo, limit)
            .await
            .map_err(|e| node_core_err(StatusCode::BAD_REQUEST, "git_error", e.to_string()))
    }

    pub async fn git_commit_diff(
        &self,
        raw_root: &str,
        repo: &str,
        commit: &str,
    ) -> Result<GitDiffResponse, NodeCoreErr> {
        let root = self.resolve_root_dir(raw_root)?;
        get_commit_diff(&root, repo, commit)
            .await
            .map_err(|e| node_core_err(StatusCode::BAD_REQUEST, "git_error", e.to_string()))
    }

    pub async fn git_branches(
        &self,
        raw_root: &str,
        repo: &str,
    ) -> Result<GitBranchesResponse, NodeCoreErr> {
        let root = self.resolve_root_dir(raw_root)?;
        list_repo_branches(&root, repo)
            .await
            .map_err(|e| node_core_err(StatusCode::BAD_REQUEST, "git_error", e.to_string()))
    }

    pub async fn git_stage(
        &self,
        raw_root: &str,
        req: &GitStageRequest,
    ) -> Result<GitActionResponse, NodeCoreErr> {
        let root = self.resolve_root_dir(raw_root)?;
        stage_repo_paths(&root, &req.repo_rel_path, &req.paths)
            .await
            .map_err(|e| node_core_err(StatusCode::BAD_REQUEST, "git_error", e.to_string()))
    }

    pub async fn git_unstage(
        &self,
        raw_root: &str,
        req: &GitStageRequest,
    ) -> Result<GitActionResponse, NodeCoreErr> {
        let root = self.resolve_root_dir(raw_root)?;
        unstage_repo_paths(&root, &req.repo_rel_path, &req.paths)
            .await
            .map_err(|e| node_core_err(StatusCode::BAD_REQUEST, "git_error", e.to_string()))
    }

    pub async fn git_discard(
        &self,
        raw_root: &str,
        req: &GitDiscardRequest,
    ) -> Result<GitActionResponse, NodeCoreErr> {
        let root = self.resolve_root_dir(raw_root)?;
        discard_repo_file(&root, &req.repo_rel_path, &req.path, req.untracked)
            .await
            .map_err(|e| node_core_err(StatusCode::BAD_REQUEST, "git_error", e.to_string()))
    }

    pub async fn git_commit(
        &self,
        raw_root: &str,
        req: &GitCommitRequest,
    ) -> Result<GitActionResponse, NodeCoreErr> {
        let root = self.resolve_root_dir(raw_root)?;
        commit_repo(&root, &req.repo_rel_path, &req.message, req.stage_all)
            .await
            .map_err(|e| node_core_err(StatusCode::BAD_REQUEST, "git_error", e.to_string()))
    }

    pub async fn git_checkout(
        &self,
        raw_root: &str,
        req: &GitCheckoutRequest,
    ) -> Result<GitActionResponse, NodeCoreErr> {
        let root = self.resolve_root_dir(raw_root)?;
        checkout_repo_branch(&root, &req.repo_rel_path, &req.branch, req.create)
            .await
            .map_err(|e| node_core_err(StatusCode::BAD_REQUEST, "git_error", e.to_string()))
    }

    pub async fn git_sync(
        &self,
        raw_root: &str,
        req: &GitSyncRequest,
    ) -> Result<GitActionResponse, NodeCoreErr> {
        let root = self.resolve_root_dir(raw_root)?;
        sync_repo(&root, &req.repo_rel_path, req.action)
            .await
            .map_err(|e| node_core_err(StatusCode::BAD_REQUEST, "git_error", e.to_string()))
    }

    pub fn list_sessions(&self, project_id: Option<&str>) -> Vec<SessionSummary> {
        self.pty.list_sessions(project_id)
    }

    pub fn session_summary(&self, id: Uuid) -> Option<SessionSummary> {
        self.pty.session_summary(id)
    }

    pub fn live_session_count(&self) -> usize {
        self.pty.live_session_count()
    }

    pub fn rename_session(
        &self,
        id: Uuid,
        title: String,
        lock_title: bool,
    ) -> Option<SessionSummary> {
        self.pty.rename_session(id, title, lock_title)
    }

    pub fn kill_project_sessions(&self, project_id: &str) -> Vec<SessionSummary> {
        self.pty.kill_project_sessions(project_id)
    }

    pub fn kill_session_uuid(&self, id: Uuid) -> Result<Option<SessionSummary>, String> {
        self.pty.kill_session(id)
    }

    pub async fn bracketed_paste_uuid(
        &self,
        id: Uuid,
        text: &str,
        submit: bool,
    ) -> Result<(), PtyWriteError> {
        self.pty.bracketed_paste(id, text, submit).await
    }

    #[allow(dead_code)]
    pub fn child_pid(&self, id: Uuid) -> Option<u32> {
        self.pty.child_pid(id)
    }

    #[allow(dead_code)]
    pub fn subscribe_transitions(&self) -> broadcast::Receiver<TurnTransition> {
        self.pty.subscribe_transitions()
    }

    pub async fn session_tail(
        &self,
        id: &str,
        max_bytes: usize,
        strip_ansi: bool,
    ) -> Result<SessionTailResponse, NodeCoreErr> {
        let uuid = Uuid::parse_str(id).map_err(|_| {
            node_core_err(
                StatusCode::BAD_REQUEST,
                "invalid_id",
                "Invalid session UUID",
            )
        })?;
        self.pty
            .read_scrollback_tail(uuid, max_bytes, strip_ansi)
            .await
            .ok_or_else(|| {
                node_core_err(
                    StatusCode::NOT_FOUND,
                    "not_found",
                    format!("Session '{id}' not found"),
                )
            })
    }

    pub async fn session_history(&self, id: &str) -> Result<SessionHistoryResponse, NodeCoreErr> {
        let uuid = Uuid::parse_str(id).map_err(|_| {
            node_core_err(
                StatusCode::BAD_REQUEST,
                "invalid_id",
                "Invalid session UUID",
            )
        })?;
        self.pty.read_full_history(uuid).await.ok_or_else(|| {
            node_core_err(
                StatusCode::NOT_FOUND,
                "not_found",
                format!("Session '{id}' not found"),
            )
        })
    }

    pub async fn session_snapshot_vt(
        &self,
        id: &str,
        max_rows: Option<u32>,
    ) -> Result<VtSnapshot, NodeCoreErr> {
        let uuid = Uuid::parse_str(id).map_err(|_| {
            node_core_err(
                StatusCode::BAD_REQUEST,
                "invalid_id",
                "Invalid session UUID",
            )
        })?;
        self.pty
            .snapshot_vt(uuid, clamp_snapshot_max_rows(max_rows))
            .await
            .ok_or_else(|| {
                node_core_err(
                    StatusCode::NOT_FOUND,
                    "not_found",
                    format!("Session '{id}' not found"),
                )
            })
    }

    pub fn apply_hook_uuid(&self, id: Uuid, req: &AgentHookRequest) -> Result<(), String> {
        self.pty.apply_hook_state(id, req)
    }

    pub async fn subscribe_pty_from(
        &self,
        id: Uuid,
        from_offset: Option<u64>,
        max_rows: Option<u32>,
    ) -> Option<PtySubscription> {
        self.pty.subscribe_from(id, from_offset, max_rows).await
    }

    pub fn try_write_pty_input(&self, id: Uuid, data: &[u8]) -> Result<(), PtyWriteError> {
        self.pty.try_write_input(id, data)
    }

    pub fn resize_pty(&self, id: Uuid, cols: u16, rows: u16) -> Result<(), PtyWriteError> {
        self.pty.resize(id, cols, rows)
    }

    pub fn spawn_session(
        &self,
        target: SpawnSessionTarget,
        req: CreateSessionRequest,
    ) -> Result<SessionSummary, NodeCoreErr> {
        self.pty
            .spawn_session(target, req)
            .map_err(|msg| node_core_err(StatusCode::BAD_REQUEST, "pty_spawn_error", msg))
    }

    pub fn create_remote_session(
        &self,
        req: NodeCreateSessionRequest,
    ) -> Result<SessionSummary, NodeCoreErr> {
        let forced_session_id = req
            .session_id
            .as_deref()
            .map(|s| Uuid::parse_str(s.trim()))
            .transpose()
            .map_err(|_| {
                node_core_err(
                    StatusCode::BAD_REQUEST,
                    "invalid_id",
                    "Invalid session UUID",
                )
            })?;

        let root = expand_home_path(&req.root_path);
        let repos = if root.is_dir() {
            discover_project_repos(&root).unwrap_or_default()
        } else {
            Vec::new()
        };
        let resolved_root_str = root.to_string_lossy().into_owned();

        let target = SpawnSessionTarget {
            forced_session_id,
            node: NodeRef::Local,
            root_path: resolved_root_str.clone(),
            forward_ssh_host: None,
            title_locked: false,
            repos,
            commands: Vec::new(),
            forwards: Vec::new(),
            parent_session_id: req.parent_session_id.clone(),
            role: req.role.clone(),
        };
        let create_req = CreateSessionRequest {
            project_id: req.project_id,
            node: Some(NodeRef::Local),
            root_path: Some(resolved_root_str),
            forward_ssh_host: None,
            preset_id: req.preset_id,
            command: req.command,
            args: req.args,
            cwd_rel: req.cwd_rel,
            title: req.title,
            commands: Vec::new(),
            forwards: Vec::new(),
            parent_session_id: req.parent_session_id,
            role: req.role,
            cols: req.cols,
            rows: req.rows,
        };

        self.spawn_session(target, create_req)
    }

    pub fn kill_session(&self, id: &str) -> Result<SessionSummary, NodeCoreErr> {
        let uuid = Uuid::parse_str(id).map_err(|_| {
            node_core_err(
                StatusCode::BAD_REQUEST,
                "invalid_id",
                "Invalid session UUID",
            )
        })?;
        match self.pty.kill_session(uuid) {
            Ok(Some(summary)) => Ok(summary),
            Ok(None) => Err(node_core_err(
                StatusCode::NOT_FOUND,
                "not_found",
                format!("Session '{id}' not found"),
            )),
            Err(msg) => Err(node_core_err(
                StatusCode::INTERNAL_SERVER_ERROR,
                "pty_error",
                msg,
            )),
        }
    }

    pub async fn paste_session(
        &self,
        id: &str,
        req: &PasteSessionRequest,
    ) -> Result<(), NodeCoreErr> {
        let uuid = Uuid::parse_str(id).map_err(|_| {
            node_core_err(
                StatusCode::BAD_REQUEST,
                "invalid_id",
                "Invalid session UUID",
            )
        })?;
        self.pty
            .bracketed_paste(uuid, &req.text, req.submit)
            .await
            .map_err(|err| match err {
                PtyWriteError::NotFound => node_core_err(
                    StatusCode::NOT_FOUND,
                    "not_found",
                    format!("Session '{id}' not found"),
                ),
                PtyWriteError::QueueFull | PtyWriteError::Timeout => node_core_err(
                    StatusCode::SERVICE_UNAVAILABLE,
                    "pty_queue_full",
                    err.to_string(),
                ),
                PtyWriteError::Closed | PtyWriteError::Io(_) => {
                    node_core_err(StatusCode::BAD_REQUEST, "pty_write_error", err.to_string())
                }
            })
    }

    pub fn apply_hook(&self, req: &AgentHookRequest) -> Result<(), NodeCoreErr> {
        if req.generation.trim().is_empty() {
            return Err(node_core_err(
                StatusCode::BAD_REQUEST,
                "invalid_hook",
                "Hook generation is required",
            ));
        }
        let uuid = Uuid::parse_str(req.session_id.trim()).map_err(|_| {
            node_core_err(
                StatusCode::BAD_REQUEST,
                "invalid_id",
                "Invalid session UUID",
            )
        })?;
        self.pty
            .apply_hook_state(uuid, req)
            .map_err(|msg| node_core_err(StatusCode::NOT_FOUND, "not_found", msg))
    }

    pub fn shutdown(&self) {
        self.pty.kill_all_sessions();
    }
}

impl From<PtyWriteError> for WsPtyError {
    fn from(err: PtyWriteError) -> Self {
        match err {
            PtyWriteError::NotFound => Self::NotFound,
            PtyWriteError::QueueFull => Self::QueueFull,
            PtyWriteError::Timeout => Self::Timeout,
            PtyWriteError::Closed => Self::Closed,
            PtyWriteError::Io(msg) => Self::Internal(msg),
        }
    }
}

impl WsSessionBackend for NodeCore {
    fn subscribe_events(&self) -> broadcast::Receiver<WsServerEvent> {
        self.events_tx.subscribe()
    }

    fn subscribe_pty(
        &self,
        session_id: Uuid,
        from_offset: Option<u64>,
        max_rows: Option<u32>,
    ) -> WsBoxFuture<'_, Result<WsPtySubscription, WsPtyError>> {
        Box::pin(async move {
            let sub = self
                .subscribe_pty_from(session_id, from_offset, max_rows)
                .await
                .ok_or(WsPtyError::NotFound)?;
            let snapshot_bytes = if sub.kind == harbor_protocol::PtySyncKind::Snapshot {
                sub.initial_bytes.len() as u64
            } else {
                0
            };
            Ok(WsPtySubscription {
                initial_sync: Some(WsPtySyncMeta {
                    kind: sub.kind,
                    start_offset: sub.start_offset,
                    end_offset: sub.end_offset,
                    reset: sub.reset,
                    cols: sub.cols,
                    rows: sub.rows,
                    snapshot_bytes,
                    snapshot_rows: sub.snapshot_rows,
                    total_rows: sub.total_rows,
                    truncated_history: sub.truncated_history,
                }),
                initial_bytes: sub.initial_bytes,
                stream: WsPtyStream::Local(sub.live_rx),
                guard: None,
            })
        })
    }

    fn snapshot_pty(
        &self,
        session_id: Uuid,
    ) -> WsBoxFuture<'_, Result<(WsPtySyncMeta, Bytes), WsPtyError>> {
        Box::pin(async move {
            let snap = self
                .pty
                .snapshot_vt(session_id, clamp_snapshot_max_rows(None))
                .await
                .ok_or(WsPtyError::NotFound)?;
            let meta = WsPtySyncMeta {
                kind: harbor_protocol::PtySyncKind::Snapshot,
                start_offset: snap.applied_offset,
                end_offset: snap.applied_offset,
                reset: true,
                cols: snap.cols,
                rows: snap.rows,
                snapshot_bytes: snap.bytes.len() as u64,
                snapshot_rows: snap.snapshot_rows,
                total_rows: snap.total_rows,
                truncated_history: snap.truncated_history,
            };
            Ok((meta, snap.bytes))
        })
    }

    fn write_pty(
        &self,
        session_id: Uuid,
        _raw_frame: Bytes,
        payload: Bytes,
        _err_tx: mpsc::Sender<Frame>,
    ) -> WsBoxFuture<'_, Result<(), WsPtyError>> {
        Box::pin(async move {
            self.try_write_pty_input(session_id, &payload)
                .map_err(WsPtyError::from)
        })
    }

    fn resize_pty(
        &self,
        session_id: Uuid,
        cols: u16,
        rows: u16,
        _raw_frame: Bytes,
        _err_tx: mpsc::Sender<Frame>,
    ) -> WsBoxFuture<'_, Result<(), WsPtyError>> {
        Box::pin(async move {
            self.resize_pty(session_id, cols, rows)
                .map_err(WsPtyError::from)
        })
    }
}
