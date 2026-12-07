use std::path::{Path, PathBuf};

use axum::body::Body;
use axum::extract::{Path as AxumPath, Query, State};
use axum::http::{HeaderMap, StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::Json;
use bytes::Bytes;
use harbor_core::fs::{LocalWorkspaceFs, WorkspaceFs, parse_byte_range, save_pasted_image};
use harbor_core::search::{quick_open_files, search_workspace_text};
use harbor_protocol::{
    FsListResponse, FsPasteImageResponse, FsQuickOpenResponse, FsReadResponse, FsSearchResponse,
    FsWriteRequest, FsWriteResponse, NodeRef,
};
use serde::Deserialize;
use tokio::io::{AsyncReadExt, AsyncSeekExt};

use crate::state::AppState;

use super::sessions::resolve_session_summary;
use super::{ApiErr, api_err};

const RAW_STREAM_CHUNK_BYTES: usize = 64 * 1024;

#[derive(Debug, Deserialize)]
pub(super) struct FsPathQuery {
    #[serde(default)]
    path: String,
}

pub(super) async fn list_session_files(
    State(state): State<AppState>,
    AxumPath(id): AxumPath<String>,
    Query(query): Query<FsPathQuery>,
) -> Result<Json<FsListResponse>, ApiErr> {
    let session = resolve_session_summary(&state, &id).await?;
    match &session.node {
        NodeRef::Local => {
            let fs_driver = LocalWorkspaceFs::new(PathBuf::from(&session.root_path));
            fs_driver
                .list_dir(&query.path)
                .await
                .map(Json)
                .map_err(|e| api_err(StatusCode::BAD_REQUEST, "fs_error", e.to_string()))
        }
        NodeRef::Ssh { ssh_host } => state
            .ssh
            .list_dir(ssh_host, &session.root_path, &query.path)
            .await
            .map(Json)
            .map_err(|e| api_err(StatusCode::BAD_GATEWAY, "sftp_error", e.to_string())),
        NodeRef::RemoteDaemon { endpoint } => {
            let client = state.nodes.client_for(endpoint);
            client
                .list_dir(&session.root_path, &query.path)
                .await
                .map(Json)
                .map_err(|msg| api_err(StatusCode::BAD_GATEWAY, "node_fs_error", msg))
        }
    }
}

pub(super) async fn read_session_file(
    State(state): State<AppState>,
    AxumPath(id): AxumPath<String>,
    Query(query): Query<FsPathQuery>,
) -> Result<Json<FsReadResponse>, ApiErr> {
    let session = resolve_session_summary(&state, &id).await?;
    match &session.node {
        NodeRef::Local => {
            let fs_driver = LocalWorkspaceFs::new(PathBuf::from(&session.root_path));
            fs_driver
                .read_file(&query.path)
                .await
                .map(Json)
                .map_err(|e| api_err(StatusCode::BAD_REQUEST, "fs_error", e.to_string()))
        }
        NodeRef::Ssh { ssh_host } => state
            .ssh
            .read_file(ssh_host, &session.root_path, &query.path)
            .await
            .map(Json)
            .map_err(|e| api_err(StatusCode::BAD_GATEWAY, "sftp_error", e.to_string())),
        NodeRef::RemoteDaemon { endpoint } => {
            let client = state.nodes.client_for(endpoint);
            client
                .read_file(&session.root_path, &query.path)
                .await
                .map(Json)
                .map_err(|msg| api_err(StatusCode::BAD_GATEWAY, "node_fs_error", msg))
        }
    }
}

/// Serves a local workspace file with chunked streaming and HTTP `Range` (`206 Partial Content`) support.
pub async fn serve_local_raw_file(
    root: &Path,
    rel_path: &str,
    headers: &HeaderMap,
    gallery: bool,
) -> Result<Response, ApiErr> {
    let fs_driver = LocalWorkspaceFs::new(root.to_path_buf());
    let (mut file, total_len, mime) = if gallery {
        fs_driver.open_gallery_asset(rel_path).await
    } else {
        fs_driver.open_raw_file(rel_path).await
    }
    .map_err(|e| api_err(StatusCode::BAD_REQUEST, "fs_error", e.to_string()))?;

    let range_header = headers.get(header::RANGE).and_then(|v| v.to_str().ok());

    let (status, content_len, content_range) = if let Some(raw_range) = range_header {
        let Some((start, end)) = parse_byte_range(raw_range, total_len) else {
            return Ok(Response::builder()
                .status(StatusCode::RANGE_NOT_SATISFIABLE)
                .header(header::ACCEPT_RANGES, "bytes")
                .header(header::CONTENT_RANGE, format!("bytes */{total_len}"))
                .body(Body::empty())
                .unwrap_or_else(|_| StatusCode::RANGE_NOT_SATISFIABLE.into_response()));
        };
        file.seek(std::io::SeekFrom::Start(start))
            .await
            .map_err(|e| api_err(StatusCode::INTERNAL_SERVER_ERROR, "fs_error", e.to_string()))?;
        (
            StatusCode::PARTIAL_CONTENT,
            end - start + 1,
            Some(format!("bytes {start}-{end}/{total_len}")),
        )
    } else {
        (StatusCode::OK, total_len, None)
    };

    let stream = futures_util::stream::unfold((file, content_len), |(mut f, rem)| async move {
        if rem == 0 {
            return None;
        }
        let to_read = (rem as usize).min(RAW_STREAM_CHUNK_BYTES);
        let mut buf = vec![0u8; to_read];
        match f.read(&mut buf).await {
            Ok(0) => None,
            Ok(n) => {
                buf.truncate(n);
                Some((
                    Ok::<Bytes, std::io::Error>(Bytes::from(buf)),
                    (f, rem - n as u64),
                ))
            }
            Err(err) => Some((Err(err), (f, 0))),
        }
    });

    let mut builder = Response::builder()
        .status(status)
        .header(header::CONTENT_TYPE, mime)
        .header(header::ACCEPT_RANGES, "bytes")
        .header(header::CONTENT_LENGTH, content_len.to_string())
        .header(header::CONTENT_DISPOSITION, if gallery { "attachment" } else { "inline" })
        .header(header::CACHE_CONTROL, "no-cache");
    if let Some(cr) = content_range {
        builder = builder.header(header::CONTENT_RANGE, cr);
    }
    Ok(builder
        .body(Body::from_stream(stream))
        .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response()))
}

pub(super) async fn read_session_raw_file(
    State(state): State<AppState>,
    AxumPath(id): AxumPath<String>,
    route: axum::extract::MatchedPath,
    headers: HeaderMap,
    Query(query): Query<FsPathQuery>,
) -> Result<Response, ApiErr> {
    let gallery = route.as_str().ends_with("/gallery-asset");
    let session = resolve_session_summary(&state, &id).await?;
    match &session.node {
        NodeRef::Local => {
            serve_local_raw_file(Path::new(&session.root_path), &query.path, &headers, gallery).await
        }
        NodeRef::RemoteDaemon { endpoint } => {
            let client = state.nodes.client_for(endpoint);
            let range = headers.get(header::RANGE).and_then(|v| v.to_str().ok());
            let upstream = client
                .read_file_raw(&session.root_path, &query.path, range, gallery)
                .await
                .map_err(|msg| api_err(StatusCode::BAD_GATEWAY, "node_fs_error", msg))?;

            let status = StatusCode::from_u16(upstream.status().as_u16())
                .unwrap_or(StatusCode::OK);
            let content_type = upstream
                .headers()
                .get(header::CONTENT_TYPE)
                .and_then(|v| v.to_str().ok())
                .unwrap_or("application/octet-stream")
                .to_string();
            let content_length = upstream
                .headers()
                .get(header::CONTENT_LENGTH)
                .and_then(|v| v.to_str().ok())
                .map(str::to_string);
            let content_range = upstream
                .headers()
                .get(header::CONTENT_RANGE)
                .and_then(|v| v.to_str().ok())
                .map(str::to_string);
            let accept_ranges = upstream
                .headers()
                .get(header::ACCEPT_RANGES)
                .and_then(|v| v.to_str().ok())
                .unwrap_or("bytes")
                .to_string();

            let stream = futures_util::stream::unfold(upstream, |mut resp| async move {
                match resp.chunk().await {
                    Ok(Some(chunk)) => Some((Ok::<Bytes, std::io::Error>(chunk), resp)),
                    Ok(None) => None,
                    Err(err) => Some((Err(std::io::Error::other(err)), resp)),
                }
            });

            let mut builder = Response::builder()
                .status(status)
                .header(header::CONTENT_TYPE, content_type)
                .header(header::ACCEPT_RANGES, accept_ranges)
                .header(header::CONTENT_DISPOSITION, if gallery { "attachment" } else { "inline" })
                .header(header::CACHE_CONTROL, "no-cache");
            if let Some(cl) = content_length {
                builder = builder.header(header::CONTENT_LENGTH, cl);
            }
            if let Some(cr) = content_range {
                builder = builder.header(header::CONTENT_RANGE, cr);
            }
            Ok(builder
                .body(Body::from_stream(stream))
                .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response()))
        }
        NodeRef::Ssh { .. } => Err(api_err(
            StatusCode::BAD_REQUEST,
            "raw_fs_unavailable",
            "Raw file preview is unavailable on L1 SSH sessions",
        )),
    }
}

pub(super) async fn paste_session_image(
    State(state): State<AppState>,
    AxumPath(id): AxumPath<String>,
    headers: HeaderMap,
    body: Bytes,
) -> Result<Json<FsPasteImageResponse>, ApiErr> {
    let session = resolve_session_summary(&state, &id).await?;
    let content_type = headers
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("image/png")
        .to_string();

    match &session.node {
        NodeRef::Local => {
            let path = save_pasted_image(&session.id, &content_type, &body)
                .await
                .map_err(|e| api_err(StatusCode::BAD_REQUEST, "paste_image_error", e.to_string()))?;
            Ok(Json(FsPasteImageResponse { path }))
        }
        NodeRef::RemoteDaemon { endpoint } => {
            let client = state.nodes.client_for(endpoint);
            client
                .paste_image(&session.id, &content_type, body)
                .await
                .map(Json)
                .map_err(|msg| api_err(StatusCode::BAD_GATEWAY, "node_paste_image_error", msg))
        }
        NodeRef::Ssh { .. } => Err(api_err(
            StatusCode::BAD_REQUEST,
            "paste_image_unavailable",
            "Screenshot upload is unavailable on L1 SSH sessions",
        )),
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
) -> Result<Json<FsQuickOpenResponse>, ApiErr> {
    let session = resolve_session_summary(&state, &id).await?;
    let limit = query.limit.unwrap_or(80);
    match &session.node {
        NodeRef::Local => quick_open_files(Path::new(&session.root_path), &query.q, limit)
            .await
            .map(Json)
            .map_err(|e| api_err(StatusCode::BAD_REQUEST, "fs_search_error", e.to_string())),
        NodeRef::RemoteDaemon { endpoint } => state
            .nodes
            .client_for(endpoint)
            .quick_open_files(&session.root_path, &query.q, limit)
            .await
            .map(Json)
            .map_err(|msg| api_err(StatusCode::BAD_GATEWAY, "node_fs_error", msg)),
        NodeRef::Ssh { .. } => Err(api_err(
            StatusCode::BAD_REQUEST,
            "fs_search_unavailable",
            "Quick Open across workspace requires Local or Harbor Node",
        )),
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
) -> Result<Json<FsSearchResponse>, ApiErr> {
    let session = resolve_session_summary(&state, &id).await?;
    let limit = query.limit.unwrap_or(100);
    match &session.node {
        NodeRef::Local => search_workspace_text(
            Path::new(&session.root_path),
            &query.q,
            query.case_sensitive,
            query.regex,
            limit,
        )
        .await
        .map(Json)
        .map_err(|e| api_err(StatusCode::BAD_REQUEST, "fs_search_error", e.to_string())),
        NodeRef::RemoteDaemon { endpoint } => state
            .nodes
            .client_for(endpoint)
            .search_workspace_text(
                &session.root_path,
                &query.q,
                query.case_sensitive,
                query.regex,
                limit,
            )
            .await
            .map(Json)
            .map_err(|msg| api_err(StatusCode::BAD_GATEWAY, "node_fs_error", msg)),
        NodeRef::Ssh { .. } => Err(api_err(
            StatusCode::BAD_REQUEST,
            "fs_search_unavailable",
            "Full-text workspace search requires Local or Harbor Node",
        )),
    }
}

pub(super) async fn write_session_file(
    State(state): State<AppState>,
    AxumPath(id): AxumPath<String>,
    Json(req): Json<FsWriteRequest>,
) -> Result<Json<FsWriteResponse>, ApiErr> {
    let session = resolve_session_summary(&state, &id).await?;
    match &session.node {
        NodeRef::Local => {
            let fs_driver = LocalWorkspaceFs::new(PathBuf::from(&session.root_path));
            fs_driver
                .write_file(&req.path, &req.content)
                .await
                .map(Json)
                .map_err(|e| api_err(StatusCode::BAD_REQUEST, "fs_write_error", e.to_string()))
        }
        NodeRef::RemoteDaemon { endpoint } => state
            .nodes
            .client_for(endpoint)
            .write_file(&session.root_path, &req)
            .await
            .map(Json)
            .map_err(|msg| api_err(StatusCode::BAD_GATEWAY, "node_fs_error", msg)),
        NodeRef::Ssh { .. } => Err(api_err(
            StatusCode::BAD_REQUEST,
            "fs_write_unavailable",
            "Inline file editing is available on Local and Harbor Node sessions",
        )),
    }
}
