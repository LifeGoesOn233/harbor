use axum::Json;
use axum::body::{Body, to_bytes};
use axum::extract::{Path as AxumPath, Query, State};
use axum::http::{HeaderMap, Method, StatusCode};
use axum::response::{IntoResponse, Response};
use harbor_protocol::{
    GitCheckoutRequest, GitCommitRequest, GitDiscardRequest, GitStageRequest, GitSyncRequest,
    NodeRef,
};
use serde::Deserialize;
use serde::de::DeserializeOwned;

use crate::hub::remote_node::proxy::forward_to_node;
use crate::state::AppState;

use super::sessions::resolve_session_target;
use super::{ApiErr, api_err, require_capability};

const MAX_GIT_JSON_BYTES: usize = 2 * 1024 * 1024;

fn default_repo() -> String {
    ".".into()
}

async fn resolve_remote_or_err(
    state: &AppState,
    node: &NodeRef,
) -> Result<std::sync::Arc<crate::hub::remote_node::RemoteNodeClient>, ApiErr> {
    state
        .resolve_remote_client(node)
        .await
        .map_err(|msg| api_err(StatusCode::BAD_GATEWAY, "node_unreachable", msg))
}

async fn parse_json_body<T: DeserializeOwned>(body: Body) -> Result<T, ApiErr> {
    let raw = to_bytes(body, MAX_GIT_JSON_BYTES)
        .await
        .map_err(|e| api_err(StatusCode::BAD_REQUEST, "git_error", e.to_string()))?;
    serde_json::from_slice(&raw)
        .map_err(|e| api_err(StatusCode::BAD_REQUEST, "git_error", e.to_string()))
}

pub(super) async fn session_git_status(
    State(state): State<AppState>,
    AxumPath(id): AxumPath<String>,
) -> Result<Response, ApiErr> {
    let target = resolve_session_target(&state, &id).await?;
    require_capability(target.capabilities.git, "git")?;
    match &target.node {
        NodeRef::Local => state
            .local_core
            .git_status(&target.root_path, &target.project_id, Some(target.id))
            .await
            .map(|r| Json(r).into_response()),
        node => {
            let client = resolve_remote_or_err(&state, node).await?;
            Ok(forward_to_node(
                &client,
                Method::GET,
                "/node/git/status",
                &[
                    ("root_path", &target.root_path),
                    ("project_id", &target.project_id),
                    ("session_id", &target.id),
                ],
                &HeaderMap::new(),
                Body::empty(),
            )
            .await)
        }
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
) -> Result<Response, ApiErr> {
    let target = resolve_session_target(&state, &id).await?;
    require_capability(target.capabilities.git, "git")?;
    match &target.node {
        NodeRef::Local => state
            .local_core
            .git_diff(
                &target.root_path,
                &query.repo,
                query.file.as_deref(),
                query.staged,
            )
            .await
            .map(|r| Json(r).into_response()),
        node => {
            let client = resolve_remote_or_err(&state, node).await?;
            let staged_str = if query.staged { "true" } else { "false" };
            let mut params = vec![
                ("root_path", target.root_path.as_str()),
                ("repo", query.repo.as_str()),
                ("staged", staged_str),
            ];
            if let Some(f) = query.file.as_deref() {
                params.push(("file", f));
            }
            Ok(forward_to_node(
                &client,
                Method::GET,
                "/node/git/diff",
                &params,
                &HeaderMap::new(),
                Body::empty(),
            )
            .await)
        }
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
) -> Result<Response, ApiErr> {
    let target = resolve_session_target(&state, &id).await?;
    require_capability(target.capabilities.git, "git")?;
    match &target.node {
        NodeRef::Local => state
            .local_core
            .git_structured_diff(
                &target.root_path,
                &query.repo,
                query.file.as_deref(),
                query.staged,
                query.commit.as_deref(),
            )
            .await
            .map(|r| Json(r).into_response()),
        node => {
            let client = resolve_remote_or_err(&state, node).await?;
            let staged_str = if query.staged { "true" } else { "false" };
            let mut params = vec![
                ("root_path", target.root_path.as_str()),
                ("repo", query.repo.as_str()),
                ("staged", staged_str),
            ];
            if let Some(f) = query.file.as_deref() {
                params.push(("file", f));
            }
            if let Some(c) = query.commit.as_deref() {
                params.push(("commit", c));
            }
            Ok(forward_to_node(
                &client,
                Method::GET,
                "/node/git/structured-diff",
                &params,
                &HeaderMap::new(),
                Body::empty(),
            )
            .await)
        }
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
) -> Result<Response, ApiErr> {
    let target = resolve_session_target(&state, &id).await?;
    require_capability(target.capabilities.git, "git")?;
    match &target.node {
        NodeRef::Local => state
            .local_core
            .git_file_line_changes(&target.root_path, &query.path)
            .await
            .map(|r| Json(r).into_response()),
        node => {
            let client = resolve_remote_or_err(&state, node).await?;
            Ok(forward_to_node(
                &client,
                Method::GET,
                "/node/git/file-changes",
                &[("root_path", &target.root_path), ("path", &query.path)],
                &HeaderMap::new(),
                Body::empty(),
            )
            .await)
        }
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
) -> Result<Response, ApiErr> {
    let target = resolve_session_target(&state, &id).await?;
    require_capability(target.capabilities.git, "git")?;
    let limit = query.limit.unwrap_or(15);
    match &target.node {
        NodeRef::Local => state
            .local_core
            .git_log(&target.root_path, &query.repo, limit)
            .await
            .map(|r| Json(r).into_response()),
        node => {
            let client = resolve_remote_or_err(&state, node).await?;
            let limit_str = limit.to_string();
            Ok(forward_to_node(
                &client,
                Method::GET,
                "/node/git/log",
                &[
                    ("root_path", &target.root_path),
                    ("repo", &query.repo),
                    ("limit", &limit_str),
                ],
                &HeaderMap::new(),
                Body::empty(),
            )
            .await)
        }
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
) -> Result<Response, ApiErr> {
    let target = resolve_session_target(&state, &id).await?;
    require_capability(target.capabilities.git, "git")?;
    match &target.node {
        NodeRef::Local => state
            .local_core
            .git_commit_diff(&target.root_path, &query.repo, &query.commit)
            .await
            .map(|r| Json(r).into_response()),
        node => {
            let client = resolve_remote_or_err(&state, node).await?;
            Ok(forward_to_node(
                &client,
                Method::GET,
                "/node/git/commit-diff",
                &[
                    ("root_path", &target.root_path),
                    ("repo", &query.repo),
                    ("commit", &query.commit),
                ],
                &HeaderMap::new(),
                Body::empty(),
            )
            .await)
        }
    }
}

pub(super) async fn session_git_branches(
    State(state): State<AppState>,
    AxumPath(id): AxumPath<String>,
    Query(query): Query<GitRepoQuery>,
) -> Result<Response, ApiErr> {
    let target = resolve_session_target(&state, &id).await?;
    require_capability(target.capabilities.git, "git")?;
    match &target.node {
        NodeRef::Local => state
            .local_core
            .git_branches(&target.root_path, &query.repo)
            .await
            .map(|r| Json(r).into_response()),
        node => {
            let client = resolve_remote_or_err(&state, node).await?;
            Ok(forward_to_node(
                &client,
                Method::GET,
                "/node/git/branches",
                &[("root_path", &target.root_path), ("repo", &query.repo)],
                &HeaderMap::new(),
                Body::empty(),
            )
            .await)
        }
    }
}

async fn proxy_remote_git_post(
    state: &AppState,
    node: &NodeRef,
    root_path: &str,
    node_path: &str,
    headers: &HeaderMap,
    body: Body,
) -> Result<Response, ApiErr> {
    let client = resolve_remote_or_err(state, node).await?;
    Ok(forward_to_node(
        &client,
        Method::POST,
        node_path,
        &[("root_path", root_path)],
        headers,
        body,
    )
    .await)
}

pub(super) async fn session_git_stage(
    State(state): State<AppState>,
    AxumPath(id): AxumPath<String>,
    headers: HeaderMap,
    body: Body,
) -> Result<Response, ApiErr> {
    let target = resolve_session_target(&state, &id).await?;
    require_capability(target.capabilities.git, "git")?;
    match &target.node {
        NodeRef::Local => {
            let req: GitStageRequest = parse_json_body(body).await?;
            state
                .local_core
                .git_stage(&target.root_path, &req)
                .await
                .map(|r| Json(r).into_response())
        }
        node => {
            proxy_remote_git_post(
                &state,
                node,
                &target.root_path,
                "/node/git/stage",
                &headers,
                body,
            )
            .await
        }
    }
}

pub(super) async fn session_git_unstage(
    State(state): State<AppState>,
    AxumPath(id): AxumPath<String>,
    headers: HeaderMap,
    body: Body,
) -> Result<Response, ApiErr> {
    let target = resolve_session_target(&state, &id).await?;
    require_capability(target.capabilities.git, "git")?;
    match &target.node {
        NodeRef::Local => {
            let req: GitStageRequest = parse_json_body(body).await?;
            state
                .local_core
                .git_unstage(&target.root_path, &req)
                .await
                .map(|r| Json(r).into_response())
        }
        node => {
            proxy_remote_git_post(
                &state,
                node,
                &target.root_path,
                "/node/git/unstage",
                &headers,
                body,
            )
            .await
        }
    }
}

pub(super) async fn session_git_discard(
    State(state): State<AppState>,
    AxumPath(id): AxumPath<String>,
    headers: HeaderMap,
    body: Body,
) -> Result<Response, ApiErr> {
    let target = resolve_session_target(&state, &id).await?;
    require_capability(target.capabilities.git, "git")?;
    match &target.node {
        NodeRef::Local => {
            let req: GitDiscardRequest = parse_json_body(body).await?;
            state
                .local_core
                .git_discard(&target.root_path, &req)
                .await
                .map(|r| Json(r).into_response())
        }
        node => {
            proxy_remote_git_post(
                &state,
                node,
                &target.root_path,
                "/node/git/discard",
                &headers,
                body,
            )
            .await
        }
    }
}

pub(super) async fn session_git_commit(
    State(state): State<AppState>,
    AxumPath(id): AxumPath<String>,
    headers: HeaderMap,
    body: Body,
) -> Result<Response, ApiErr> {
    let target = resolve_session_target(&state, &id).await?;
    require_capability(target.capabilities.git, "git")?;
    match &target.node {
        NodeRef::Local => {
            let req: GitCommitRequest = parse_json_body(body).await?;
            state
                .local_core
                .git_commit(&target.root_path, &req)
                .await
                .map(|r| Json(r).into_response())
        }
        node => {
            proxy_remote_git_post(
                &state,
                node,
                &target.root_path,
                "/node/git/commit",
                &headers,
                body,
            )
            .await
        }
    }
}

pub(super) async fn session_git_checkout(
    State(state): State<AppState>,
    AxumPath(id): AxumPath<String>,
    headers: HeaderMap,
    body: Body,
) -> Result<Response, ApiErr> {
    let target = resolve_session_target(&state, &id).await?;
    require_capability(target.capabilities.git, "git")?;
    match &target.node {
        NodeRef::Local => {
            let req: GitCheckoutRequest = parse_json_body(body).await?;
            state
                .local_core
                .git_checkout(&target.root_path, &req)
                .await
                .map(|r| Json(r).into_response())
        }
        node => {
            proxy_remote_git_post(
                &state,
                node,
                &target.root_path,
                "/node/git/checkout",
                &headers,
                body,
            )
            .await
        }
    }
}

pub(super) async fn session_git_sync(
    State(state): State<AppState>,
    AxumPath(id): AxumPath<String>,
    headers: HeaderMap,
    body: Body,
) -> Result<Response, ApiErr> {
    let target = resolve_session_target(&state, &id).await?;
    require_capability(target.capabilities.git, "git")?;
    match &target.node {
        NodeRef::Local => {
            let req: GitSyncRequest = parse_json_body(body).await?;
            state
                .local_core
                .git_sync(&target.root_path, &req)
                .await
                .map(|r| Json(r).into_response())
        }
        node => {
            proxy_remote_git_post(
                &state,
                node,
                &target.root_path,
                "/node/git/sync",
                &headers,
                body,
            )
            .await
        }
    }
}
