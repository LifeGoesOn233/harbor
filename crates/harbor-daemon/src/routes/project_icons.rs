use std::io::Cursor;

use axum::Json;
use axum::body::Bytes;
use axum::extract::{Path, Query, State};
use axum::http::{HeaderMap, StatusCode, header};
use axum::response::IntoResponse;
use harbor_protocol::Project;
use serde::Deserialize;

use super::{ApiErr, api_err};
use crate::state::AppState;

pub(super) const MAX_BYTES: usize = 64 * 1024;
const MAX_SIDE: u32 = 128;

// Check IHDR before the decoder prepares any image-sized buffers. The caller's
// pixel buffer is not included in the decoder's own working-memory budget.
fn validate_png(bytes: &[u8]) -> Result<(), &'static str> {
    const INVALID: &str = "Invalid or incomplete PNG";
    let mut decoder =
        png::Decoder::new_with_limits(Cursor::new(bytes), png::Limits { bytes: 1024 * 1024 });
    decoder.set_ignore_text_chunk(true);
    decoder.set_ignore_iccp_chunk(true);
    decoder.ignore_checksums(false);
    let header = decoder.read_header_info().map_err(|_| INVALID)?;
    if !(1..=MAX_SIDE).contains(&header.width) || !(1..=MAX_SIDE).contains(&header.height) {
        return Err("Project icon dimensions must not exceed 128 × 128 pixels");
    }
    let mut reader = decoder.read_info().map_err(|_| INVALID)?;
    if reader.info().animation_control.is_some() {
        return Err("Project icons must be static PNG images");
    }
    let size = reader.output_buffer_size().ok_or(INVALID)?;
    reader.next_frame(&mut vec![0; size]).map_err(|_| INVALID)?;
    reader.finish().map_err(|_| INVALID)
}

fn db_error(msg: String) -> ApiErr {
    api_err(StatusCode::INTERNAL_SERVER_ERROR, "db_error", msg)
}

#[derive(Deserialize)]
pub(super) struct IconQuery {
    rev: Option<String>,
}

pub(super) async fn get(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Query(query): Query<IconQuery>,
) -> Result<impl IntoResponse, ApiErr> {
    let (revision, bytes) = state
        .project_icon(&id)
        .await
        .map_err(db_error)?
        .ok_or_else(|| api_err(StatusCode::NOT_FOUND, "not_found", "Project icon not found"))?;
    let cache = if query.rev.as_ref() == Some(&revision) {
        "private, max-age=31536000, immutable"
    } else {
        "no-store"
    };
    Ok((
        [
            (header::CONTENT_TYPE, "image/png"),
            (header::X_CONTENT_TYPE_OPTIONS, "nosniff"),
            (header::CACHE_CONTROL, cache),
        ],
        bytes,
    ))
}

pub(super) async fn put(
    State(state): State<AppState>,
    Path(id): Path<String>,
    headers: HeaderMap,
    bytes: Bytes,
) -> Result<Json<Project>, ApiErr> {
    let is_png = headers
        .get(header::CONTENT_TYPE)
        .and_then(|h| h.to_str().ok())
        .and_then(|s| s.split(';').next())
        .is_some_and(|s| s.trim().eq_ignore_ascii_case("image/png"));
    if !is_png {
        return Err(api_err(
            StatusCode::UNSUPPORTED_MEDIA_TYPE,
            "unsupported_media_type",
            "Expected image/png",
        ));
    }
    validate_png(&bytes).map_err(|msg| api_err(StatusCode::BAD_REQUEST, "invalid_icon", msg))?;
    set_icon(&state, &id, Some(bytes.to_vec())).await
}

pub(super) async fn delete(
    State(state): State<AppState>,
    Path(id): Path<String>,
) -> Result<Json<Project>, ApiErr> {
    set_icon(&state, &id, None).await
}

async fn set_icon(
    state: &AppState,
    id: &str,
    bytes: Option<Vec<u8>>,
) -> Result<Json<Project>, ApiErr> {
    state
        .set_project_icon(id, bytes)
        .await
        .map_err(db_error)?
        .map(Json)
        .ok_or_else(|| api_err(StatusCode::NOT_FOUND, "not_found", "Project not found"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{
        Router,
        body::{Body, to_bytes},
        http::{Method, Request},
        response::Response,
    };
    use harbor_protocol::{RegisterProjectRequest, WsServerEvent};
    use tower::ServiceExt;

    fn png(width: u32, height: u32) -> Vec<u8> {
        let mut data = Vec::new();
        let mut writer = png::Encoder::new(&mut data, width, height)
            .write_header()
            .unwrap();
        writer
            .write_image_data(&vec![0; (width * height) as usize])
            .unwrap();
        writer.finish().unwrap();
        data
    }

    #[test]
    fn decodes_entire_static_png_with_bounded_dimensions() {
        let data = png(128, 128);
        validate_png(&data).unwrap();
        assert!(validate_png(&png(129, 1)).is_err());
        assert!(validate_png(&png(1, 129)).is_err());
        assert!(validate_png(&data[..33]).is_err()); // Only signature + IHDR.
        assert!(validate_png(&data[..data.len() - 12]).is_err()); // Missing IEND.
        assert!(validate_png(b"not a PNG").is_err());
    }

    async fn request(app: &Router, method: Method, uri: &str, body: Vec<u8>) -> Response {
        app.clone()
            .oneshot(
                Request::builder()
                    .method(method)
                    .uri(uri)
                    .header(header::CONTENT_TYPE, "image/png")
                    .body(Body::from(body))
                    .unwrap(),
            )
            .await
            .unwrap()
    }

    async fn read_project(response: Response) -> Project {
        assert_eq!(response.status(), StatusCode::OK);
        serde_json::from_slice(&to_bytes(response.into_body(), 4096).await.unwrap()).unwrap()
    }

    #[tokio::test]
    async fn icon_api_persists_notifies_and_cleans_up() {
        let dir = std::env::temp_dir().join(format!("hb-icon-{}", uuid::Uuid::new_v4()));
        let open = || AppState::open(dir.clone(), String::new()).unwrap();
        let state = open();
        let project = state
            .register_project(RegisterProjectRequest {
                name: Some("alpha".into()),
                root_path: None,
                node: None,
                forward_ssh_host: None,
            })
            .await
            .unwrap();
        let url = format!("/api/projects/{}/icon", project.id);
        let mut events = state.events_tx.subscribe();
        let app = super::super::build_router(state);
        let data = png(2, 3);
        assert_eq!(
            request(&app, Method::GET, &url, vec![]).await.status(),
            StatusCode::NOT_FOUND
        );
        let added = read_project(request(&app, Method::PUT, &url, data.clone()).await).await;
        assert!(matches!(
            events.try_recv(),
            Ok(WsServerEvent::ProjectsChanged)
        ));
        let revision = added.icon_revision.unwrap();
        drop(app);
        let state = open();
        assert_eq!(
            state.list_projects().await.unwrap()[0]
                .icon_revision
                .as_ref(),
            Some(&revision)
        );
        let app = super::super::build_router(state.clone());
        let get = request(&app, Method::GET, &format!("{url}?rev={revision}"), vec![]).await;
        assert_eq!(get.headers()[header::CONTENT_TYPE], "image/png");
        assert!(
            get.headers()[header::CACHE_CONTROL]
                .to_str()
                .unwrap()
                .contains("immutable")
        );
        assert_eq!(to_bytes(get.into_body(), MAX_BYTES).await.unwrap(), data);
        assert_eq!(
            request(&app, Method::PUT, &url, vec![0; MAX_BYTES + 1])
                .await
                .status(),
            StatusCode::PAYLOAD_TOO_LARGE
        );
        assert_eq!(
            request(&app, Method::PUT, &url, vec![0; MAX_BYTES])
                .await
                .status(),
            StatusCode::BAD_REQUEST
        );
        assert_eq!(
            state.project_icon(&project.id).await.unwrap(),
            Some((revision.clone(), data.clone()))
        );
        let mut events = state.events_tx.subscribe();
        assert!(
            read_project(request(&app, Method::DELETE, &url, vec![]).await)
                .await
                .icon_revision
                .is_none()
        );
        assert!(matches!(
            events.try_recv(),
            Ok(WsServerEvent::ProjectsChanged)
        ));
        assert_eq!(
            request(&app, Method::GET, &url, vec![]).await.status(),
            StatusCode::NOT_FOUND
        );
        let replaced = read_project(request(&app, Method::PUT, &url, data.clone()).await).await;
        assert_ne!(replaced.icon_revision.unwrap(), revision);
        assert!(state.delete_project(&project.id).await.unwrap());
        assert_eq!(
            request(&app, Method::GET, &url, vec![]).await.status(),
            StatusCode::NOT_FOUND
        );
        assert_eq!(
            request(&app, Method::PUT, &url, data).await.status(),
            StatusCode::NOT_FOUND
        );
        assert_eq!(
            request(&app, Method::DELETE, &url, vec![]).await.status(),
            StatusCode::NOT_FOUND
        );
        std::fs::remove_dir_all(dir).unwrap();
    }
}
