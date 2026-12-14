use serde::{Deserialize, Serialize};
use ts_rs::TS;

pub const PROTOCOL_VERSION: u32 = 5;
pub const DEFAULT_DAEMON_HOST: &str = "127.0.0.1";
pub const DEFAULT_DAEMON_PORT: u16 = 4747;

/// Binary WebSocket frame type markers (`[1B type][16B session UUID][payload]`).
pub const FRAME_PTY_OUTPUT: u8 = 0x01;
pub const FRAME_PTY_INPUT: u8 = 0x02;
pub const FRAME_PTY_RESIZE: u8 = 0x03;

/// Daemon runtime health returned by `GET /api/health`.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct HealthResponse {
    pub status: String,
    pub mode: String,
    pub version: String,
    pub protocol_version: u32,
    pub pid: u32,
    #[ts(type = "number")]
    pub uptime_secs: u64,
    pub data_dir: String,
}

/// Discovered Git repository inside a Project root directory.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct GitRepoRef {
    /// Path relative to the Project root (`"."` when the root itself is a repo).
    pub rel_path: String,
    /// Display name (directory basename or project name).
    pub name: String,
    /// Current branch name or detached short SHA.
    pub branch: Option<String>,
    /// True when `.git` is a gitdir pointer file created by `git worktree add`.
    pub is_worktree: bool,
    /// Resolved backing bare/common git dir when `is_worktree` is true.
    pub common_git_dir: Option<String>,
}

/// Port forwarding rule declared on a Remote Target.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct PortForwardSpec {
    pub name: String,
    pub remote_port: u16,
    pub local_port: u16,
}

/// Reusable command preset (local or remote deploy/run command).
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct CommandSpec {
    pub name: String,
    pub cmd: String,
}

/// Compute execution target for a Session or Node (local, L1 SSH, or L2 remote `harbor-daemon` Node).
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize, TS)]
#[serde(tag = "kind", rename_all = "snake_case")]
#[ts(export)]
pub enum NodeRef {
    Local,
    Ssh { ssh_host: String },
    RemoteDaemon { endpoint: String },
}

/// Remembered `(node, root_path)` location associated with a Project for 1-click Session creation.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct SessionLocation {
    pub id: String,
    pub label: String,
    pub node: NodeRef,
    pub root_path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub forward_ssh_host: Option<String>,
    pub commands: Vec<CommandSpec>,
    pub forwards: Vec<PortForwardSpec>,
}

/// Logical Project grouping 0..N persisted Sessions (local, SSH, or remote Harbor Nodes).
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct Project {
    pub id: String,
    pub name: String,
    pub pinned: bool,
    #[serde(default)]
    pub archived: bool,
    #[serde(default)]
    #[ts(optional = nullable)]
    pub icon_revision: Option<String>,
    pub locations: Vec<SessionLocation>,
    pub created_at: String,
}

/// Request payload for `POST /api/projects`.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct RegisterProjectRequest {
    pub name: Option<String>,
    #[serde(default)]
    pub root_path: Option<String>,
    #[serde(default)]
    pub node: Option<NodeRef>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub forward_ssh_host: Option<String>,
}

/// Request payload for `PATCH /api/projects/{id}`.
#[derive(Debug, Clone, Default, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct UpdateProjectRequest {
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub pinned: Option<bool>,
    #[serde(default)]
    pub archived: Option<bool>,
}

/// Request payload for `POST /api/projects/reorder`.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct ReorderProjectsRequest {
    pub project_ids: Vec<String>,
}

/// Request payload for `PATCH /api/sessions/{id}`.
#[derive(Debug, Clone, Default, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct UpdateSessionRequest {
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub archived: Option<bool>,
}

/// Workload classification for a terminal or agent session.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum SessionWorkload {
    Shell,
    AgentCli,
}

/// Truthful feature capabilities supported by a session's node runtime.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct SessionCapabilities {
    pub fs_list: bool,
    pub fs_read: bool,
    pub fs_write: bool,
    pub fs_raw: bool,
    pub fs_search: bool,
    pub paste_image: bool,
    pub git: bool,
    pub forwards: bool,
}

impl SessionCapabilities {
    pub fn for_node(node: &NodeRef) -> Self {
        Self::for_target(node, None)
    }

    pub fn for_target(node: &NodeRef, forward_ssh_host: Option<&str>) -> Self {
        let forwards = match node {
            NodeRef::Local => false,
            NodeRef::Ssh { .. } => true,
            NodeRef::RemoteDaemon { .. } => forward_ssh_host.is_some_and(|h| !h.trim().is_empty()),
        };
        Self {
            fs_list: true,
            fs_read: true,
            fs_write: true,
            fs_raw: true,
            fs_search: true,
            paste_image: true,
            git: true,
            forwards,
        }
    }
}

/// Live or persisted activity status for a TUI agent or shell session.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum SessionState {
    Working,
    WaitingApproval,
    Idle,
    Done,
    Stopped,
    Exited,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum ProcessState {
    Running,
    Stopped,
    Exited,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum TurnState {
    Unknown,
    Working,
    NeedsInput,
    Approval,
    Blocked,
    Idle,
    Ended,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum TurnSource {
    None,
    Hook,
    Osc7501,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum TurnResult {
    Finished,
    Failed,
    Interrupted,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct TurnOutcome {
    pub id: String,
    pub result: TurnResult,
    #[ts(type = "number")]
    pub at_ms: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct SessionActivity {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional, type = "number")]
    pub last_input_ms: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional, type = "number")]
    pub last_output_ms: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct SessionFacts {
    pub generation: String,
    #[ts(type = "number")]
    pub seq: u64,
    pub process: ProcessState,
    pub turn: TurnState,
    pub source: TurnSource,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub exit_code: Option<i32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub turn_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub request_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub last_turn_outcome: Option<TurnOutcome>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub activity: Option<SessionActivity>,
}

/// A managed TUI Agent or Shell session persisted by Hub and executed on a Node.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct SessionSummary {
    pub facts: SessionFacts,
    pub capabilities: SessionCapabilities,
    pub id: String,
    pub project_id: String,
    pub title: String,
    pub workload: SessionWorkload,
    pub node: NodeRef,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub forward_ssh_host: Option<String>,
    pub root_path: String,
    pub preset_id: Option<String>,
    pub command: String,
    pub args: Vec<String>,
    pub cwd: String,
    pub repos: Vec<GitRepoRef>,
    pub commands: Vec<CommandSpec>,
    pub forwards: Vec<PortForwardSpec>,
    #[serde(default)]
    pub archived: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub agent_session_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub parent_session_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub role: Option<String>,
    pub created_at: String,
}

/// Read-only scrollback tail snapshot returned by `GET /api/sessions/{id}/tail`.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct SessionTailResponse {
    pub session_id: String,
    pub content: String,
    #[ts(type = "number")]
    pub total_bytes: u64,
    pub truncated: bool,
    pub stripped_ansi: bool,
}

/// Read-only full plain-text history returned by `GET /api/sessions/{id}/history`.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct SessionHistoryResponse {
    pub session_id: String,
    pub content: String,
    #[ts(type = "number")]
    pub total_lines: u64,
    pub truncated: bool,
}

/// Request payload for `POST /api/sessions`.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct CreateSessionRequest {
    pub project_id: String,
    #[serde(default)]
    pub node: Option<NodeRef>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub forward_ssh_host: Option<String>,
    #[serde(default)]
    pub root_path: Option<String>,
    pub preset_id: Option<String>,
    pub command: Option<String>,
    pub args: Option<Vec<String>>,
    /// Optional subpath relative to `root_path` (e.g., `"repo-core"`).
    pub cwd_rel: Option<String>,
    pub title: Option<String>,
    #[serde(default)]
    pub commands: Vec<CommandSpec>,
    #[serde(default)]
    pub forwards: Vec<PortForwardSpec>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub parent_session_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub role: Option<String>,
    pub cols: Option<u16>,
    pub rows: Option<u16>,
}

/// Request payload for `POST /api/sessions/{id}/restart`.
#[derive(Debug, Clone, Default, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct RestartSessionRequest {
    #[serde(default)]
    pub resume: bool,
}

/// Response returned by `GET /node/discover` on a remote Harbor Node.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct NodeDiscoverResponse {
    pub repos: Vec<GitRepoRef>,
}

/// Payload forwarded from Hub to a remote Harbor Node (`POST /node/sessions`).
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct NodeCreateSessionRequest {
    pub session_id: Option<String>,
    pub project_id: String,
    pub root_path: String,
    pub preset_id: Option<String>,
    pub command: Option<String>,
    pub args: Option<Vec<String>>,
    pub cwd_rel: Option<String>,
    pub title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent_session_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub role: Option<String>,
    pub cols: Option<u16>,
    pub rows: Option<u16>,
}

/// Request payload for `POST /api/sessions/{id}/paste` (uses terminal Bracketed Paste).
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct PasteSessionRequest {
    pub text: String,
    /// When true, appends a carriage return after pasting.
    #[serde(default)]
    pub submit: bool,
}

/// Built-in or user-configured TUI agent CLI preset.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct AgentPreset {
    pub id: String,
    pub name: String,
    pub command: String,
    pub args: Vec<String>,
    pub resume_args: Option<Vec<String>>,
    pub description: String,
}

/// Unified file tree entry returned by `WorkspaceFs` (Local or Remote SFTP).
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct FsEntry {
    pub name: String,
    pub rel_path: String,
    pub is_dir: bool,
    #[ts(type = "number")]
    pub size: u64,
    pub is_symlink: bool,
}

/// Response payload for `GET /api/sessions/{id}/fs/list`.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct FsListResponse {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub resolved_root: Option<String>,
    pub rel_path: String,
    pub entries: Vec<FsEntry>,
}

/// Response payload for `GET /api/sessions/{id}/fs/read`.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct FsReadResponse {
    pub rel_path: String,
    pub content: String,
    #[ts(type = "number")]
    pub size: u64,
    pub truncated: bool,
    pub is_binary: bool,
}

/// Response payload for `POST /api/sessions/{id}/fs/paste-image`.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct FsPasteImageResponse {
    pub path: String,
}

/// Response payload for `GET /api/sessions/{id}/fs/files` (Quick Open).
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct FsQuickOpenResponse {
    pub files: Vec<String>,
    pub truncated: bool,
}

/// Single line match returned in `FsSearchResponse`.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct FsSearchMatch {
    pub rel_path: String,
    #[ts(type = "number")]
    pub line_number: usize,
    pub line_text: String,
    #[ts(type = "number")]
    pub col_start: usize,
    #[ts(type = "number")]
    pub col_end: usize,
}

/// Response payload for `GET /api/sessions/{id}/fs/search` (cross-repo text search).
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct FsSearchResponse {
    pub query: String,
    pub matches: Vec<FsSearchMatch>,
    pub truncated: bool,
}

/// Request payload for `POST /api/sessions/{id}/fs/write`.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct FsWriteRequest {
    pub path: String,
    pub content: String,
}

/// Response payload for `POST /api/sessions/{id}/fs/write`.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct FsWriteResponse {
    pub rel_path: String,
    #[ts(type = "number")]
    pub size: u64,
}

/// Classification of a changed file in Git status.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum GitFileStatusKind {
    Modified,
    Added,
    Deleted,
    Renamed,
    Untracked,
    Conflicted,
}

/// Single changed file entry inside a Git repository.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct GitFileChange {
    pub path: String,
    pub old_path: Option<String>,
    pub status: GitFileStatusKind,
    pub staged: bool,
    pub unstaged: bool,
}

/// Live Git status summary for one repository inside a Project.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct RepoGitStatus {
    pub rel_path: String,
    pub name: String,
    pub branch: Option<String>,
    pub is_worktree: bool,
    pub common_git_dir: Option<String>,
    pub ahead: u32,
    pub behind: u32,
    pub changes: Vec<GitFileChange>,
}

/// Aggregated multi-repo Git status for `GET /api/sessions/{id}/git/status`.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct ProjectGitStatusResponse {
    pub project_id: String,
    #[serde(default)]
    pub session_id: Option<String>,
    pub repos: Vec<RepoGitStatus>,
}

/// Unified diff output for `GET /api/sessions/{id}/git/diff` or commit diff.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct GitDiffResponse {
    pub repo_rel_path: String,
    pub file_path: Option<String>,
    pub staged: bool,
    #[serde(default)]
    pub commit: Option<String>,
    pub diff: String,
}

/// Single file entry inside a structured Git diff response.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct GitFileDiffEntry {
    pub path: String,
    #[serde(default)]
    pub old_path: Option<String>,
    pub status: GitFileStatusKind,
    pub old_content: String,
    pub new_content: String,
    pub is_binary: bool,
    pub truncated: bool,
    pub additions: u32,
    pub deletions: u32,
}

/// Structured multi-file Git diff for side-by-side and inline merge viewers.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct GitStructuredDiffResponse {
    pub repo_rel_path: String,
    #[serde(default)]
    pub file_path: Option<String>,
    pub staged: bool,
    #[serde(default)]
    pub commit: Option<String>,
    #[serde(default)]
    pub commit_subject: Option<String>,
    #[serde(default)]
    pub commit_author: Option<String>,
    #[serde(default)]
    pub commit_date: Option<String>,
    pub files: Vec<GitFileDiffEntry>,
    pub truncated_files: bool,
}

/// Line-level Git working-tree changes against HEAD (1-based line numbers) for gutter markers.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct GitFileLineChangesResponse {
    pub rel_path: String,
    #[serde(default)]
    pub repo_rel_path: Option<String>,
    pub added: Vec<u32>,
    pub modified: Vec<u32>,
    pub deleted_after: Vec<u32>,
}

/// Single commit summary returned in `GitLogResponse`.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct GitCommitEntry {
    pub hash: String,
    pub short_hash: String,
    pub author: String,
    pub relative_time: String,
    pub subject: String,
}

/// Recent commit log for a repository (`GET /api/sessions/{id}/git/log`).
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct GitLogResponse {
    pub repo_rel_path: String,
    pub commits: Vec<GitCommitEntry>,
}

/// Local branch entry returned in `GitBranchesResponse`.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct GitBranchEntry {
    pub name: String,
    pub current: bool,
    pub upstream: Option<String>,
    pub commit_short: Option<String>,
    pub subject: Option<String>,
}

/// Branch list summary for a repository (`GET /api/sessions/{id}/git/branches`).
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct GitBranchesResponse {
    pub repo_rel_path: String,
    pub current: Option<String>,
    pub detached: bool,
    pub branches: Vec<GitBranchEntry>,
}

/// Request payload for `POST /api/sessions/{id}/git/stage` and `/git/unstage`.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct GitStageRequest {
    pub repo_rel_path: String,
    /// When empty, targets all modified/untracked/staged files in the repository.
    #[serde(default)]
    pub paths: Vec<String>,
}

/// Request payload for `POST /api/sessions/{id}/git/discard`.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct GitDiscardRequest {
    pub repo_rel_path: String,
    pub path: String,
    #[serde(default)]
    pub untracked: bool,
}

/// Request payload for `POST /api/sessions/{id}/git/commit`.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct GitCommitRequest {
    pub repo_rel_path: String,
    pub message: String,
    #[serde(default)]
    pub stage_all: bool,
}

/// Request payload for `POST /api/sessions/{id}/git/checkout`.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct GitCheckoutRequest {
    pub repo_rel_path: String,
    pub branch: String,
    #[serde(default)]
    pub create: bool,
}

/// Remote synchronization action supported on a Git repository.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum GitSyncAction {
    Fetch,
    Pull,
    Push,
}

/// Request payload for `POST /api/sessions/{id}/git/sync`.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct GitSyncRequest {
    pub repo_rel_path: String,
    pub action: GitSyncAction,
}

/// Generic result returned by mutating Git operations.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct GitActionResponse {
    pub repo_rel_path: String,
    pub summary: String,
    pub output: String,
}

/// Standard API error envelope.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct ApiError {
    pub code: String,
    pub message: String,
}

/// Discovered host entry from `~/.ssh/config`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct SshHostEntry {
    pub host: String,
    pub host_name: Option<String>,
    pub user: Option<String>,
    pub port: Option<u16>,
    #[serde(default)]
    pub identity_file: Option<String>,
}

/// Request payload for `POST /api/ssh/hosts` (save or update an alias in `~/.ssh/config`).
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct SaveSshHostRequest {
    pub alias: String,
    pub host_name: String,
    #[serde(default)]
    pub user: Option<String>,
    #[serde(default)]
    pub port: Option<u16>,
    #[serde(default)]
    pub identity_file: Option<String>,
}

/// Runtime status for a managed SSH local port forward (`ssh -N -L`), deduplicated by `target_key`.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct PortForwardStatus {
    pub project_id: String,
    #[serde(default)]
    pub session_id: Option<String>,
    pub target_key: String,
    pub name: String,
    pub local_port: u16,
    pub remote_port: u16,
    pub active: bool,
    pub error: Option<String>,
}

/// Live connection health summary for a registered remote `harbor-node` endpoint.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct NodeRuntimeStatus {
    pub endpoint: String,
    pub connected: bool,
    pub session_count: u32,
    pub live_session_count: u32,
    #[serde(default)]
    pub last_error: Option<String>,
}

/// Aggregated hub runtime telemetry returned by `GET /api/runtime/status`.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct RuntimeStatusResponse {
    pub version: String,
    pub live_session_count: u32,
    pub total_session_count: u32,
    pub active_forward_count: u32,
    #[serde(default)]
    pub active_ssh_hosts: Vec<String>,
    #[serde(default)]
    pub nodes: Vec<NodeRuntimeStatus>,
}

/// Payload for `POST /api/hooks/agent` (L1 CLI lifecycle hook callback).
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AgentHookRequest {
    pub generation: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub turn_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub request_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub result: Option<TurnResult>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent_session_id: Option<String>,

    pub session_id: String,
    pub state: TurnState,
    #[serde(default)]
    pub message: Option<String>,
    #[serde(default)]
    pub title: Option<String>,
}

/// Whether a `PtySync` header introduces a clean Shadow VT snapshot or a raw byte delta.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum PtySyncKind {
    Snapshot,
    Delta,
}

/// JSON WebSocket events pushed from `harbor-daemon` to clients.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(tag = "type", rename_all = "snake_case")]
#[ts(export)]
pub enum WsServerEvent {
    Hello {
        version: String,
        protocol_version: u32,
    },
    Pong {
        #[ts(type = "number")]
        timestamp_ms: u64,
    },
    ProjectsChanged,
    SessionsChanged {
        project_id: String,
    },
    SessionStateChanged {
        session_id: String,
        facts: SessionFacts,
    },
    SessionTitleChanged {
        session_id: String,
        title: String,
    },
    PortForwardsChanged {
        project_id: String,
    },
    NodesChanged,
    ResyncRequired,
    PtySync {
        session_id: String,
        kind: PtySyncKind,
        #[ts(type = "number")]
        start_offset: u64,
        #[ts(type = "number")]
        end_offset: u64,
        reset: bool,
        cols: u16,
        rows: u16,
        #[ts(type = "number")]
        snapshot_bytes: u64,
        snapshot_rows: u32,
        total_rows: u32,
        truncated_history: bool,
    },
    PtyInputError {
        session_id: String,
        code: String,
        message: String,
    },
    SessionNotification {
        session_id: String,
        project_id: String,
        title: String,
        body: String,
        state: SessionState,
    },
}

/// JSON WebSocket events sent from clients to `harbor-daemon`.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(tag = "type", rename_all = "snake_case")]
#[ts(export)]
pub enum WsClientEvent {
    Ping {
        #[ts(type = "number")]
        timestamp_ms: u64,
    },
    SubscribeSession {
        session_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional, type = "number")]
        from_offset: Option<u64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        max_rows: Option<u32>,
    },
    UnsubscribeSession {
        session_id: String,
    },
    PtyAck {
        session_id: String,
        consumed_bytes: u32,
    },
    FocusSession {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        session_id: Option<String>,
    },
}

#[cfg(test)]
mod protocol_v5_tests {
    use super::*;

    #[test]
    fn capabilities_match_node_kind() {
        let local = SessionCapabilities::for_node(&NodeRef::Local);
        assert!(
            local.git && local.fs_write && local.fs_raw && local.fs_search && local.paste_image
        );
        assert!(!local.forwards);

        let remote_bare = SessionCapabilities::for_node(&NodeRef::RemoteDaemon {
            endpoint: "http://127.0.0.1:4748".into(),
        });
        assert_eq!(remote_bare, local);

        let remote_with_ssh = SessionCapabilities::for_target(
            &NodeRef::RemoteDaemon {
                endpoint: "http://127.0.0.1:4748".into(),
            },
            Some("bastion"),
        );
        assert!(remote_with_ssh.git && remote_with_ssh.fs_write && remote_with_ssh.forwards);

        let ssh = SessionCapabilities::for_node(&NodeRef::Ssh {
            ssh_host: "gpu-box".into(),
        });
        assert!(
            ssh.git
                && ssh.fs_write
                && ssh.fs_raw
                && ssh.fs_search
                && ssh.paste_image
                && ssh.forwards
        );
    }

    #[test]
    fn resync_required_serializes_with_expected_tag() {
        let json = serde_json::to_value(WsServerEvent::ResyncRequired).unwrap();
        assert_eq!(json, serde_json::json!({ "type": "resync_required" }));
    }

    #[test]
    fn documented_v4_hook_and_session_state_changed_contracts_match() {
        let hook_json = serde_json::json!({
            "session_id": "11111111-1111-4111-8111-111111111111",
            "generation": "22222222-2222-4222-8222-222222222222",
            "state": "working",
            "turn_id": "turn-1",
            "title": "Fixing tunnel rebuild"
        });
        let parsed_hook: AgentHookRequest = serde_json::from_value(hook_json).unwrap();
        assert_eq!(
            parsed_hook.generation,
            "22222222-2222-4222-8222-222222222222"
        );
        assert_eq!(parsed_hook.state, TurnState::Working);
        assert_eq!(parsed_hook.turn_id.as_deref(), Some("turn-1"));

        let missing_gen_hook = serde_json::json!({
            "session_id": "11111111-1111-4111-8111-111111111111",
            "state": "working"
        });
        assert!(serde_json::from_value::<AgentHookRequest>(missing_gen_hook).is_err());

        let ws_evt_json = serde_json::json!({
            "type": "session_state_changed",
            "session_id": "11111111-1111-4111-8111-111111111111",
            "facts": {
                "generation": "22222222-2222-4222-8222-222222222222",
                "seq": 3,
                "process": "running",
                "turn": "ended",
                "source": "hook",
                "turn_id": "turn-1",
                "last_turn_outcome": {
                    "id": "outcome-1",
                    "result": "finished",
                    "at_ms": 1760000000000i64
                }
            }
        });
        let parsed_evt: WsServerEvent = serde_json::from_value(ws_evt_json.clone()).unwrap();
        match &parsed_evt {
            WsServerEvent::SessionStateChanged { session_id, facts } => {
                assert_eq!(session_id, "11111111-1111-4111-8111-111111111111");
                assert_eq!(facts.turn, TurnState::Ended);
                assert_eq!(facts.source, TurnSource::Hook);
                assert_eq!(
                    facts.last_turn_outcome.as_ref().map(|o| o.result),
                    Some(TurnResult::Finished)
                );
            }
            other => panic!("unexpected ws event: {other:?}"),
        }
        assert!(ws_evt_json.get("capabilities").is_none());
    }

    #[test]
    fn v5_pty_sync_and_client_flow_control_contracts_serialize() {
        assert_eq!(PROTOCOL_VERSION, 5);

        let sync = serde_json::to_value(WsServerEvent::PtySync {
            session_id: "s-1".into(),
            kind: PtySyncKind::Snapshot,
            start_offset: 1200,
            end_offset: 1200,
            reset: true,
            cols: 120,
            rows: 36,
            snapshot_bytes: 4096,
            snapshot_rows: 10000,
            total_rows: 24500,
            truncated_history: true,
        })
        .unwrap();
        assert_eq!(sync["type"], "pty_sync");
        assert_eq!(sync["kind"], "snapshot");
        assert_eq!(sync["cols"], 120);
        assert_eq!(sync["rows"], 36);
        assert_eq!(sync["snapshot_bytes"], 4096);
        assert_eq!(sync["truncated_history"], true);

        let ack: WsClientEvent = serde_json::from_value(serde_json::json!({
            "type": "pty_ack",
            "session_id": "s-1",
            "consumed_bytes": 16384
        }))
        .unwrap();
        assert!(matches!(
            ack,
            WsClientEvent::PtyAck {
                consumed_bytes: 16384,
                ..
            }
        ));

        let focus: WsClientEvent = serde_json::from_value(serde_json::json!({
            "type": "focus_session",
            "session_id": "s-1"
        }))
        .unwrap();
        assert!(matches!(
            focus,
            WsClientEvent::FocusSession {
                session_id: Some(_)
            }
        ));

        let hist = serde_json::to_value(SessionHistoryResponse {
            session_id: "s-1".into(),
            content: "line1\nline2".into(),
            total_lines: 2,
            truncated: false,
        })
        .unwrap();
        assert_eq!(hist["total_lines"], 2);
    }
}
