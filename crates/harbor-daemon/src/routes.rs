use std::path::PathBuf;

use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::response::IntoResponse;
use axum::routing::{delete, get};
use axum::{Json, Router};
use futures_util::{SinkExt, StreamExt};
use harbor_core::fs::{LocalWorkspaceFs, WorkspaceFs};
use harbor_core::preset::builtin_presets;
use harbor_protocol::{
    AgentPreset, ApiError, FsListResponse, FsReadResponse, HealthResponse, PROTOCOL_VERSION,
    Project, RegisterProjectRequest, WsClientEvent, WsServerEvent,
};
use serde::Deserialize;
use tower_http::cors::CorsLayer;
use tower_http::trace::TraceLayer;

use crate::state::AppState;

pub fn build_router(state: AppState) -> Router {
    Router::new()
        .route("/api/health", get(health))
        .route("/api/presets", get(list_presets))
        .route("/api/projects", get(list_projects).post(register_project))
        .route("/api/projects/{id}", delete(delete_project))
        .route("/api/projects/{id}/fs/list", get(list_project_files))
        .route("/api/projects/{id}/fs/read", get(read_project_file))
        .route("/ws", get(ws_handler))
        .layer(CorsLayer::permissive())
        .layer(TraceLayer::new_for_http())
        .with_state(state)
}

async fn health(State(state): State<AppState>) -> Json<HealthResponse> {
    Json(HealthResponse {
        status: "ok".into(),
        version: env!("CARGO_PKG_VERSION").into(),
        protocol_version: PROTOCOL_VERSION,
        pid: std::process::id(),
        uptime_secs: state.started_at.elapsed().as_secs(),
        data_dir: state.data_dir.to_string_lossy().into_owned(),
    })
}

async fn list_presets() -> Json<Vec<AgentPreset>> {
    Json(builtin_presets())
}

async fn list_projects(
    State(state): State<AppState>,
) -> Result<Json<Vec<Project>>, (StatusCode, Json<ApiError>)> {
    state.list_projects().map(Json).map_err(|msg| {
        (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(ApiError {
                code: "db_error".into(),
                message: msg,
            }),
        )
    })
}

async fn register_project(
    State(state): State<AppState>,
    Json(req): Json<RegisterProjectRequest>,
) -> Result<(StatusCode, Json<Project>), (StatusCode, Json<ApiError>)> {
    state
        .register_project(&req.root_path, req.name)
        .map(|p| (StatusCode::CREATED, Json(p)))
        .map_err(|(code, msg)| {
            let status = StatusCode::from_u16(code).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
            (
                status,
                Json(ApiError {
                    code: format!("http_{code}"),
                    message: msg,
                }),
            )
        })
}

async fn delete_project(
    State(state): State<AppState>,
    Path(id): Path<String>,
) -> Result<StatusCode, (StatusCode, Json<ApiError>)> {
    match state.delete_project(&id) {
        Ok(true) => Ok(StatusCode::NO_CONTENT),
        Ok(false) => Err((
            StatusCode::NOT_FOUND,
            Json(ApiError {
                code: "not_found".into(),
                message: format!("Project '{id}' not found"),
            }),
        )),
        Err(msg) => Err((
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(ApiError {
                code: "db_error".into(),
                message: msg,
            }),
        )),
    }
}

#[derive(Debug, Deserialize)]
struct FsQuery {
    #[serde(default)]
    path: String,
}

async fn list_project_files(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Query(query): Query<FsQuery>,
) -> Result<Json<FsListResponse>, (StatusCode, Json<ApiError>)> {
    let project = state
        .get_project(&id)
        .map_err(|msg| {
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(ApiError {
                    code: "db_error".into(),
                    message: msg,
                }),
            )
        })?
        .ok_or_else(|| {
            (
                StatusCode::NOT_FOUND,
                Json(ApiError {
                    code: "not_found".into(),
                    message: format!("Project '{id}' not found"),
                }),
            )
        })?;

    let fs_driver = LocalWorkspaceFs::new(PathBuf::from(project.root_path));
    fs_driver.list_dir(&query.path).await.map(Json).map_err(|e| {
        (
            StatusCode::BAD_REQUEST,
            Json(ApiError {
                code: "fs_error".into(),
                message: e.to_string(),
            }),
        )
    })
}

async fn read_project_file(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Query(query): Query<FsQuery>,
) -> Result<Json<FsReadResponse>, (StatusCode, Json<ApiError>)> {
    let project = state
        .get_project(&id)
        .map_err(|msg| {
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(ApiError {
                    code: "db_error".into(),
                    message: msg,
                }),
            )
        })?
        .ok_or_else(|| {
            (
                StatusCode::NOT_FOUND,
                Json(ApiError {
                    code: "not_found".into(),
                    message: format!("Project '{id}' not found"),
                }),
            )
        })?;

    let fs_driver = LocalWorkspaceFs::new(PathBuf::from(project.root_path));
    fs_driver
        .read_file(&query.path)
        .await
        .map(Json)
        .map_err(|e| {
            (
                StatusCode::BAD_REQUEST,
                Json(ApiError {
                    code: "fs_error".into(),
                    message: e.to_string(),
                }),
            )
        })
}

async fn ws_handler(ws: WebSocketUpgrade, State(state): State<AppState>) -> impl IntoResponse {
    ws.on_upgrade(move |socket| handle_ws(socket, state))
}

async fn handle_ws(socket: WebSocket, state: AppState) {
    let (mut sender, mut receiver) = socket.split();
    let mut rx = state.events_tx.subscribe();

    let hello = WsServerEvent::Hello {
        version: env!("CARGO_PKG_VERSION").into(),
        protocol_version: PROTOCOL_VERSION,
    };
    if let Ok(text) = serde_json::to_string(&hello) {
        let _ = sender.send(Message::Text(text.into())).await;
    }

    let send_task = tokio::spawn(async move {
        while let Ok(evt) = rx.recv().await {
            if let Ok(text) = serde_json::to_string(&evt)
                && sender.send(Message::Text(text.into())).await.is_err()
            {
                break;
            }
        }
    });

    let events_tx = state.events_tx.clone();
    while let Some(Ok(msg)) = receiver.next().await {
        match msg {
            Message::Text(text) => {
                if let Ok(WsClientEvent::Ping { timestamp_ms }) =
                    serde_json::from_str::<WsClientEvent>(&text)
                {
                    let _ = events_tx.send(WsServerEvent::Pong { timestamp_ms });
                }
            }
            Message::Close(_) => break,
            _ => {}
        }
    }

    send_task.abort();
}
