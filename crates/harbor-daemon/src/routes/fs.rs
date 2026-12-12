use axum::Json;
use axum::body::{Body, to_bytes};
use axum::extract::{MatchedPath, Path as AxumPath, Query, State};
use axum::http::{HeaderMap, Method, StatusCode, header};
use axum::response::{IntoResponse, Response};
use harbor_core::fs::{MAX_RAW_FILE_BYTES, MAX_WRITE_FILE_BYTES};
use harbor_protocol::{FsWriteRequest, NodeRef};
use serde::Deserialize;

use crate::hub::remote_node::proxy::forward_to_node;
use crate::state::AppState;
use crate::transport::raw::serve_local_raw_file;

use super::sessions::resolve_session_target;
use super::{ApiErr, api_err, require_capability};

#[derive(Debug, Deserialize)]
pub(super) struct FsPathQuery {
    #[serde(default)]
    path: String,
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

pub(super) async fn list_session_files(
    State(state): State<AppState>,
    AxumPath(id): AxumPath<String>,
    Query(query): Query<FsPathQuery>,
) -> Result<Response, ApiErr> {
    let target = resolve_session_target(&state, &id).await?;
    require_capability(target.capabilities.fs_list, "fs_list")?;
    match &target.node {
        NodeRef::Local => state
            .local_core
            .fs_list(&target.root_path, &query.path)
            .await
            .map(|r| Json(r).into_response()),
        node => {
            let client = resolve_remote_or_err(&state, node).await?;
            Ok(forward_to_node(
                &client,
                Method::GET,
                "/node/fs/list",
                &[("root_path", &target.root_path), ("path", &query.path)],
                &HeaderMap::new(),
                Body::empty(),
            )
            .await)
        }
    }
}

pub(super) async fn read_session_file(
    State(state): State<AppState>,
    AxumPath(id): AxumPath<String>,
    Query(query): Query<FsPathQuery>,
) -> Result<Response, ApiErr> {
    let target = resolve_session_target(&state, &id).await?;
    require_capability(target.capabilities.fs_read, "fs_read")?;
    match &target.node {
        NodeRef::Local => state
            .local_core
            .fs_read(&target.root_path, &query.path)
            .await
            .map(|r| Json(r).into_response()),
        node => {
            let client = resolve_remote_or_err(&state, node).await?;
            Ok(forward_to_node(
                &client,
                Method::GET,
                "/node/fs/read",
                &[("root_path", &target.root_path), ("path", &query.path)],
                &HeaderMap::new(),
                Body::empty(),
            )
            .await)
        }
    }
}

pub(super) async fn read_session_raw_file(
    State(state): State<AppState>,
    AxumPath(id): AxumPath<String>,
    route: MatchedPath,
    headers: HeaderMap,
    Query(query): Query<FsPathQuery>,
) -> Result<Response, ApiErr> {
    let gallery = route.as_str().ends_with("/gallery-asset");
    let target = resolve_session_target(&state, &id).await?;
    require_capability(target.capabilities.fs_raw, "fs_raw")?;
    match &target.node {
        NodeRef::Local => {
            serve_local_raw_file(
                std::path::Path::new(&target.root_path),
                &query.path,
                &headers,
                gallery,
            )
            .await
        }
        node => {
            let client = resolve_remote_or_err(&state, node).await?;
            let node_path = if gallery {
                "/node/fs/gallery-asset"
            } else {
                "/node/fs/raw"
            };
            Ok(forward_to_node(
                &client,
                Method::GET,
                node_path,
                &[("root_path", &target.root_path), ("path", &query.path)],
                &headers,
                Body::empty(),
            )
            .await)
        }
    }
}

pub(super) async fn paste_session_image(
    State(state): State<AppState>,
    AxumPath(id): AxumPath<String>,
    headers: HeaderMap,
    body: Body,
) -> Result<Response, ApiErr> {
    let target = resolve_session_target(&state, &id).await?;
    require_capability(target.capabilities.paste_image, "paste_image")?;
    match &target.node {
        NodeRef::Local => {
            let content_type = headers
                .get(header::CONTENT_TYPE)
                .and_then(|v| v.to_str().ok())
                .unwrap_or("image/png")
                .to_string();
            let raw = to_bytes(body, MAX_RAW_FILE_BYTES + 4096)
                .await
                .map_err(|e| {
                    api_err(StatusCode::BAD_REQUEST, "paste_image_error", e.to_string())
                })?;
            state
                .local_core
                .fs_paste_image(&target.id, &content_type, &raw)
                .await
                .map(|r| Json(r).into_response())
        }
        node => {
            let client = resolve_remote_or_err(&state, node).await?;
            Ok(forward_to_node(
                &client,
                Method::POST,
                "/node/fs/paste-image",
                &[("session_id", &target.id)],
                &headers,
                body,
            )
            .await)
        }
    }
}

#[derive(Debug, Deserialize)]
pub(super) struct FsQuickOpenQuery {
    #[serde(default)]
    q: String,
    limit: Option<usize>,
}

pub(super) async fn quick_open_session_files(
    State(state): State<AppState>,
    AxumPath(id): AxumPath<String>,
    Query(query): Query<FsQuickOpenQuery>,
) -> Result<Response, ApiErr> {
    let target = resolve_session_target(&state, &id).await?;
    require_capability(target.capabilities.fs_search, "fs_search")?;
    let limit = query.limit.unwrap_or(80);
    match &target.node {
        NodeRef::Local => state
            .local_core
            .fs_files(&target.root_path, &query.q, limit)
            .await
            .map(|r| Json(r).into_response()),
        node => {
            let client = resolve_remote_or_err(&state, node).await?;
            let limit_str = limit.to_string();
            Ok(forward_to_node(
                &client,
                Method::GET,
                "/node/fs/files",
                &[
                    ("root_path", &target.root_path),
                    ("q", &query.q),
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
pub(super) struct FsSearchQuery {
    #[serde(default)]
    q: String,
    #[serde(default)]
    case_sensitive: bool,
    #[serde(default)]
    regex: bool,
    limit: Option<usize>,
}

pub(super) async fn search_session_files(
    State(state): State<AppState>,
    AxumPath(id): AxumPath<String>,
    Query(query): Query<FsSearchQuery>,
) -> Result<Response, ApiErr> {
    let target = resolve_session_target(&state, &id).await?;
    require_capability(target.capabilities.fs_search, "fs_search")?;
    let limit = query.limit.unwrap_or(100);
    match &target.node {
        NodeRef::Local => state
            .local_core
            .fs_search(
                &target.root_path,
                &query.q,
                query.case_sensitive,
                query.regex,
                limit,
            )
            .await
            .map(|r| Json(r).into_response()),
        node => {
            let client = resolve_remote_or_err(&state, node).await?;
            let cs = if query.case_sensitive {
                "true"
            } else {
                "false"
            };
            let rx = if query.regex { "true" } else { "false" };
            let limit_str = limit.to_string();
            Ok(forward_to_node(
                &client,
                Method::GET,
                "/node/fs/search",
                &[
                    ("root_path", &target.root_path),
                    ("q", &query.q),
                    ("case_sensitive", cs),
                    ("regex", rx),
                    ("limit", &limit_str),
                ],
                &HeaderMap::new(),
                Body::empty(),
            )
            .await)
        }
    }
}

pub(super) async fn write_session_file(
    State(state): State<AppState>,
    AxumPath(id): AxumPath<String>,
    headers: HeaderMap,
    body: Body,
) -> Result<Response, ApiErr> {
    let target = resolve_session_target(&state, &id).await?;
    require_capability(target.capabilities.fs_write, "fs_write")?;
    match &target.node {
        NodeRef::Local => {
            let raw = to_bytes(body, MAX_WRITE_FILE_BYTES + 4096)
                .await
                .map_err(|e| api_err(StatusCode::BAD_REQUEST, "fs_write_error", e.to_string()))?;
            let req: FsWriteRequest = serde_json::from_slice(&raw)
                .map_err(|e| api_err(StatusCode::BAD_REQUEST, "fs_write_error", e.to_string()))?;
            state
                .local_core
                .fs_write(&target.root_path, &req)
                .await
                .map(|r| Json(r).into_response())
        }
        node => {
            let client = resolve_remote_or_err(&state, node).await?;
            Ok(forward_to_node(
                &client,
                Method::POST,
                "/node/fs/write",
                &[("root_path", &target.root_path)],
                &headers,
                body,
            )
            .await)
        }
    }
}
