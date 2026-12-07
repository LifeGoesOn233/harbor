use std::future::Future;
use std::path::PathBuf;

use axum::extract::{Path as AxumPath, Query, State};
use axum::http::StatusCode;
use axum::Json;
use harbor_core::discovery::discover_project_repos;
use harbor_core::CoreResult;
use harbor_core::git::{
    checkout_repo_branch, collect_project_git_status, commit_repo, discard_repo_file,
    get_commit_diff, get_file_line_changes, get_repo_diff, get_repo_log, get_structured_diff,
    list_repo_branches, stage_repo_paths, sync_repo, unstage_repo_paths,
};
use harbor_protocol::{
    GitActionResponse, GitBranchesResponse, GitCheckoutRequest, GitCommitRequest, GitDiffResponse,
    GitDiscardRequest, GitFileLineChangesResponse, GitLogResponse, GitStageRequest,
    GitStructuredDiffResponse, GitSyncRequest, NodeRef, ProjectGitStatusResponse,
};
use serde::{Deserialize, Serialize};

use crate::state::AppState;

use super::sessions::resolve_session_summary;
use super::{ApiErr, api_err};

fn default_repo() -> String {
    ".".into()
}

pub(super) async fn session_git_status(
    State(state): State<AppState>,
    AxumPath(id): AxumPath<String>,
) -> Result<Json<ProjectGitStatusResponse>, ApiErr> {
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
pub(super) struct GitDiffQuery {
    #[serde(default = "default_repo")]
    repo: String,
    file: Option<String>,
    #[serde(default)]
    staged: bool,
}

pub(super) async fn session_git_diff(
    State(state): State<AppState>,
    AxumPath(id): AxumPath<String>,
    Query(query): Query<GitDiffQuery>,
) -> Result<Json<GitDiffResponse>, ApiErr> {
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
pub(super) struct GitStructuredDiffQuery {
    #[serde(default = "default_repo")]
    repo: String,
    file: Option<String>,
    #[serde(default)]
    staged: bool,
    commit: Option<String>,
}

pub(super) async fn session_git_structured_diff(
    State(state): State<AppState>,
    AxumPath(id): AxumPath<String>,
    Query(query): Query<GitStructuredDiffQuery>,
) -> Result<Json<GitStructuredDiffResponse>, ApiErr> {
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
pub(super) struct GitFileChangesQuery {
    path: String,
}

pub(super) async fn session_git_file_changes(
    State(state): State<AppState>,
    AxumPath(id): AxumPath<String>,
    Query(query): Query<GitFileChangesQuery>,
) -> Result<Json<GitFileLineChangesResponse>, ApiErr> {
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
pub(super) struct GitRepoQuery {
    #[serde(default = "default_repo")]
    repo: String,
    limit: Option<usize>,
}

pub(super) async fn session_git_log(
    State(state): State<AppState>,
    AxumPath(id): AxumPath<String>,
    Query(query): Query<GitRepoQuery>,
) -> Result<Json<GitLogResponse>, ApiErr> {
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
        NodeRef::RemoteDaemon { endpoint } => state
            .nodes
            .client_for(endpoint)
            .git_log(&session.root_path, &query.repo, limit)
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

#[derive(Debug, Deserialize)]
pub(super) struct GitCommitDiffQuery {
    #[serde(default = "default_repo")]
    repo: String,
    commit: String,
}

pub(super) async fn session_git_commit_diff(
    State(state): State<AppState>,
    AxumPath(id): AxumPath<String>,
    Query(query): Query<GitCommitDiffQuery>,
) -> Result<Json<GitDiffResponse>, ApiErr> {
    let session = resolve_session_summary(&state, &id).await?;
    match &session.node {
        NodeRef::Local => {
            let root = PathBuf::from(&session.root_path);
            get_commit_diff(&root, &query.repo, &query.commit)
                .await
                .map(Json)
                .map_err(|e| api_err(StatusCode::BAD_REQUEST, "git_error", e.to_string()))
        }
        NodeRef::RemoteDaemon { endpoint } => state
            .nodes
            .client_for(endpoint)
            .git_commit_diff(&session.root_path, &query.repo, &query.commit)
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

pub(super) async fn session_git_branches(
    State(state): State<AppState>,
    AxumPath(id): AxumPath<String>,
    Query(query): Query<GitRepoQuery>,
) -> Result<Json<GitBranchesResponse>, ApiErr> {
    let session = resolve_session_summary(&state, &id).await?;
    match &session.node {
        NodeRef::Local => {
            let root = PathBuf::from(&session.root_path);
            list_repo_branches(&root, &query.repo)
                .await
                .map(Json)
                .map_err(|e| api_err(StatusCode::BAD_REQUEST, "git_error", e.to_string()))
        }
        NodeRef::RemoteDaemon { endpoint } => state
            .nodes
            .client_for(endpoint)
            .git_branches(&session.root_path, &query.repo)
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

/// Routes a mutating git action uniformly to local workspace execution or remote node proxy.
async fn dispatch_git_action<T, F, Fut>(
    state: &AppState,
    id: &str,
    action: &str,
    req: T,
    local_fn: F,
) -> Result<Json<GitActionResponse>, ApiErr>
where
    T: Serialize + Sync,
    F: FnOnce(PathBuf, T) -> Fut,
    Fut: Future<Output = CoreResult<GitActionResponse>>,
{
    let session = resolve_session_summary(state, id).await?;
    match &session.node {
        NodeRef::Local => local_fn(PathBuf::from(&session.root_path), req)
            .await
            .map(Json)
            .map_err(|e| api_err(StatusCode::BAD_REQUEST, "git_error", e.to_string())),
        NodeRef::RemoteDaemon { endpoint } => state
            .nodes
            .client_for(endpoint)
            .git_action(&session.root_path, action, &req)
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

pub(super) async fn session_git_stage(
    State(state): State<AppState>,
    AxumPath(id): AxumPath<String>,
    Json(req): Json<GitStageRequest>,
) -> Result<Json<GitActionResponse>, ApiErr> {
    dispatch_git_action(&state, &id, "stage", req, |root, req| async move {
        stage_repo_paths(&root, &req.repo_rel_path, &req.paths).await
    })
    .await
}

pub(super) async fn session_git_unstage(
    State(state): State<AppState>,
    AxumPath(id): AxumPath<String>,
    Json(req): Json<GitStageRequest>,
) -> Result<Json<GitActionResponse>, ApiErr> {
    dispatch_git_action(&state, &id, "unstage", req, |root, req| async move {
        unstage_repo_paths(&root, &req.repo_rel_path, &req.paths).await
    })
    .await
}

pub(super) async fn session_git_discard(
    State(state): State<AppState>,
    AxumPath(id): AxumPath<String>,
    Json(req): Json<GitDiscardRequest>,
) -> Result<Json<GitActionResponse>, ApiErr> {
    dispatch_git_action(&state, &id, "discard", req, |root, req| async move {
        discard_repo_file(&root, &req.repo_rel_path, &req.path, req.untracked).await
    })
    .await
}

pub(super) async fn session_git_commit(
    State(state): State<AppState>,
    AxumPath(id): AxumPath<String>,
    Json(req): Json<GitCommitRequest>,
) -> Result<Json<GitActionResponse>, ApiErr> {
    dispatch_git_action(&state, &id, "commit", req, |root, req| async move {
        commit_repo(&root, &req.repo_rel_path, &req.message, req.stage_all).await
    })
    .await
}

pub(super) async fn session_git_checkout(
    State(state): State<AppState>,
    AxumPath(id): AxumPath<String>,
    Json(req): Json<GitCheckoutRequest>,
) -> Result<Json<GitActionResponse>, ApiErr> {
    dispatch_git_action(&state, &id, "checkout", req, |root, req| async move {
        checkout_repo_branch(&root, &req.repo_rel_path, &req.branch, req.create).await
    })
    .await
}

pub(super) async fn session_git_sync(
    State(state): State<AppState>,
    AxumPath(id): AxumPath<String>,
    Json(req): Json<GitSyncRequest>,
) -> Result<Json<GitActionResponse>, ApiErr> {
    dispatch_git_action(&state, &id, "sync", req, |root, req| async move {
        sync_repo(&root, &req.repo_rel_path, req.action).await
    })
    .await
}
