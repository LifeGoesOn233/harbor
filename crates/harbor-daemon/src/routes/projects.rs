use axum::Json;
use axum::extract::{Path as AxumPath, State};
use axum::http::StatusCode;
use harbor_protocol::{
    Project, RegisterProjectRequest, ReorderProjectsRequest, UpdateProjectRequest,
};

use crate::state::AppState;

use super::{ApiErr, api_err};

pub(super) async fn list_projects(
    State(state): State<AppState>,
) -> Result<Json<Vec<Project>>, ApiErr> {
    state
        .list_projects()
        .await
        .map(Json)
        .map_err(|msg| api_err(StatusCode::INTERNAL_SERVER_ERROR, "db_error", msg))
}

pub(super) async fn register_project(
    State(state): State<AppState>,
    Json(req): Json<RegisterProjectRequest>,
) -> Result<(StatusCode, Json<Project>), ApiErr> {
    state
        .register_project(req)
        .await
        .map(|p| (StatusCode::CREATED, Json(p)))
        .map_err(|(code, msg)| {
            let status = StatusCode::from_u16(code).unwrap_or(StatusCode::BAD_REQUEST);
            api_err(status, "register_failed", msg)
        })
}

pub(super) async fn reorder_projects(
    State(state): State<AppState>,
    Json(req): Json<ReorderProjectsRequest>,
) -> Result<StatusCode, ApiErr> {
    state
        .reorder_projects(&req.project_ids)
        .await
        .map(|()| StatusCode::NO_CONTENT)
        .map_err(|msg| api_err(StatusCode::INTERNAL_SERVER_ERROR, "db_error", msg))
}

pub(super) async fn update_project(
    State(state): State<AppState>,
    AxumPath(id): AxumPath<String>,
    Json(req): Json<UpdateProjectRequest>,
) -> Result<Json<Project>, ApiErr> {
    match state.update_project(&id, req).await {
        Ok(Some(project)) => Ok(Json(project)),
        Ok(None) => Err(api_err(
            StatusCode::NOT_FOUND,
            "not_found",
            format!("Project '{id}' not found"),
        )),
        Err((code, msg)) => {
            let status = StatusCode::from_u16(code).unwrap_or(StatusCode::BAD_REQUEST);
            Err(api_err(status, "update_failed", msg))
        }
    }
}

pub(super) async fn delete_project(
    State(state): State<AppState>,
    AxumPath(id): AxumPath<String>,
) -> Result<StatusCode, ApiErr> {
    match state.delete_project(&id).await {
        Ok(true) => Ok(StatusCode::NO_CONTENT),
        Ok(false) => Err(api_err(
            StatusCode::NOT_FOUND,
            "not_found",
            format!("Project '{id}' not found"),
        )),
        Err(msg) => Err(api_err(StatusCode::INTERNAL_SERVER_ERROR, "db_error", msg)),
    }
}
