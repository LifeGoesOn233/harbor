use std::path::Path;

use axum::Json;
use axum::body::Body;
use axum::http::{HeaderMap, StatusCode, header};
use axum::response::{IntoResponse, Response};
use bytes::Bytes;
use harbor_core::fs::{LocalWorkspaceFs, parse_byte_range};
use harbor_protocol::ApiError;
use tokio::io::{AsyncReadExt, AsyncSeekExt};

const RAW_STREAM_CHUNK_BYTES: usize = 64 * 1024;

type RawErr = (StatusCode, Json<ApiError>);

fn raw_err(status: StatusCode, code: &str, message: impl Into<String>) -> RawErr {
    (
        status,
        Json(ApiError {
            code: code.into(),
            message: message.into(),
        }),
    )
}

/// Serves a workspace file with chunked streaming and HTTP `Range` (`206 Partial Content`) support.
pub async fn serve_local_raw_file(
    root: &Path,
    rel_path: &str,
    headers: &HeaderMap,
    gallery: bool,
) -> Result<Response, RawErr> {
    let fs_driver = LocalWorkspaceFs::new(root.to_path_buf());
    let (mut file, total_len, mime) = if gallery {
        fs_driver.open_gallery_asset(rel_path).await
    } else {
        fs_driver.open_raw_file(rel_path).await
    }
    .map_err(|e| raw_err(StatusCode::BAD_REQUEST, "fs_error", e.to_string()))?;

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
            .map_err(|e| raw_err(StatusCode::INTERNAL_SERVER_ERROR, "fs_error", e.to_string()))?;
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
        .header(
            header::CONTENT_DISPOSITION,
            if gallery { "attachment" } else { "inline" },
        )
        .header(header::CACHE_CONTROL, "no-cache");
    if let Some(cr) = content_range {
        builder = builder.header(header::CONTENT_RANGE, cr);
    }
    Ok(builder
        .body(Body::from_stream(stream))
        .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response()))
}
