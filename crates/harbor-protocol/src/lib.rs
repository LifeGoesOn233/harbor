use serde::{Deserialize, Serialize};
use ts_rs::TS;

pub const PROTOCOL_VERSION: u32 = 1;
pub const DEFAULT_DAEMON_HOST: &str = "127.0.0.1";
pub const DEFAULT_DAEMON_PORT: u16 = 4747;

/// Daemon runtime health returned by `GET /api/health`.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct HealthResponse {
    pub status: String,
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

/// Zero-invasion SSH/SFTP remote target attached to a Project.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct RemoteTarget {
    pub id: String,
    pub name: String,
    /// SSH Host alias from `~/.ssh/config` or `user@host`.
    pub ssh_host: String,
    pub remote_path: String,
    pub forwards: Vec<PortForwardSpec>,
    pub commands: Vec<CommandSpec>,
}

/// Layout mode inferred from auto-discovered Git repositories.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum ProjectLayoutKind {
    PlainDir,
    SingleRepo,
    MultiRepo,
}

/// A top-level Project (itself a flat local workspace root, no extra workspace nesting).
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct Project {
    pub id: String,
    pub name: String,
    pub root_path: String,
    pub pinned: bool,
    pub layout_kind: ProjectLayoutKind,
    pub repos: Vec<GitRepoRef>,
    pub remotes: Vec<RemoteTarget>,
    pub commands: Vec<CommandSpec>,
    pub has_config_file: bool,
    pub created_at: String,
}

/// Request payload for `POST /api/projects`.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct RegisterProjectRequest {
    pub root_path: String,
    pub name: Option<String>,
}

/// Kind of terminal / agent session running under a Project.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum SessionKind {
    LocalAgentTui,
    LocalShell,
    RemoteSshShell,
}

/// Live activity status for a TUI agent or shell session.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum SessionState {
    Working,
    WaitingApproval,
    Idle,
    Done,
    Exited,
}

/// A managed TUI Agent or Shell session owned by `harbor-daemon`.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct SessionSummary {
    pub id: String,
    pub project_id: String,
    pub title: String,
    pub kind: SessionKind,
    pub preset_id: Option<String>,
    pub remote_target_id: Option<String>,
    pub cwd: String,
    pub state: SessionState,
    pub created_at: String,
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

/// Response payload for `GET /api/projects/:id/fs/list`.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct FsListResponse {
    pub rel_path: String,
    pub entries: Vec<FsEntry>,
}

/// Response payload for `GET /api/projects/:id/fs/read`.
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

/// Standard API error envelope.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct ApiError {
    pub code: String,
    pub message: String,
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
    SessionStateChanged {
        session_id: String,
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
}
