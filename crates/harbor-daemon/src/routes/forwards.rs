use axum::extract::{Path as AxumPath, State};
use axum::http::StatusCode;
use axum::Json;
use harbor_protocol::{NodeRef, PortForwardStatus};

use crate::state::AppState;

use super::sessions::resolve_session_summary;
use super::{ApiErr, api_err, require_capability};

pub(super) async fn list_session_forwards(
    State(state): State<AppState>,
    AxumPath(id): AxumPath<String>,
) -> Result<Json<Vec<PortForwardStatus>>, ApiErr> {
    let session = resolve_session_summary(&state, &id).await?;
    require_capability(session.capabilities.forwards, "forwards")?;
    match &session.node {
        NodeRef::Ssh { ssh_host } => {
            let list = state
                .ssh
                .list_forwards_for_target(
                    &session.project_id,
                    Some(&session.id),
                    ssh_host,
                    &session.root_path,
                    &session.forwards,
                )
                .await;
            Ok(Json(list))
        }
        _ => Err(require_capability(false, "forwards").unwrap_err()),
    }
}

pub(super) async fn start_session_forward(
    State(state): State<AppState>,
    AxumPath((id, name)): AxumPath<(String, String)>,
) -> Result<Json<PortForwardStatus>, ApiErr> {
    let session = resolve_session_summary(&state, &id).await?;
    require_capability(session.capabilities.forwards, "forwards")?;
    let NodeRef::Ssh { ssh_host } = &session.node else {
        return Err(require_capability(false, "forwards").unwrap_err());
    };
    let forward = session
        .forwards
        .iter()
        .find(|f| f.name == name)
        .ok_or_else(|| {
            api_err(
                StatusCode::NOT_FOUND,
                "not_found",
                format!("Forward '{name}' not declared for this target"),
            )
        })?;
    state
        .ssh
        .start_forward_for_target(
            &session.project_id,
            Some(&session.id),
            ssh_host,
            &session.root_path,
            forward,
        )
        .await
        .map(Json)
        .map_err(|msg| api_err(StatusCode::BAD_GATEWAY, "ssh_forward_error", msg))
}

pub(super) async fn stop_session_forward(
    State(state): State<AppState>,
    AxumPath((id, name)): AxumPath<(String, String)>,
) -> Result<Json<PortForwardStatus>, ApiErr> {
    let session = resolve_session_summary(&state, &id).await?;
    require_capability(session.capabilities.forwards, "forwards")?;
    let NodeRef::Ssh { ssh_host } = &session.node else {
        return Err(require_capability(false, "forwards").unwrap_err());
    };
    state
        .ssh
        .stop_forward_for_target(
            &session.project_id,
            Some(&session.id),
            ssh_host,
            &session.root_path,
            &name,
        )
        .await
        .map(Json)
        .map_err(|msg| api_err(StatusCode::BAD_REQUEST, "ssh_forward_error", msg))
}
