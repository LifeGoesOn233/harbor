use axum::Json;
use axum::extract::{Path as AxumPath, State};
use axum::http::StatusCode;
use harbor_protocol::{NodeRef, PortForwardStatus};

use crate::state::AppState;

use super::sessions::{ResolvedSessionTarget, resolve_session_target};
use super::{ApiErr, api_err, require_capability};

fn resolve_forward_ssh_host(target: &ResolvedSessionTarget) -> Result<String, ApiErr> {
    match &target.node {
        NodeRef::Ssh { ssh_host } => {
            let h = ssh_host.trim();
            if h.is_empty() {
                Err(require_capability(false, "forwards").unwrap_err())
            } else {
                Ok(h.to_string())
            }
        }
        NodeRef::RemoteDaemon { .. } => target
            .forward_ssh_host
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .ok_or_else(|| require_capability(false, "forwards").unwrap_err()),
        NodeRef::Local => Err(require_capability(false, "forwards").unwrap_err()),
    }
}

pub(super) async fn list_session_forwards(
    State(state): State<AppState>,
    AxumPath(id): AxumPath<String>,
) -> Result<Json<Vec<PortForwardStatus>>, ApiErr> {
    let target = resolve_session_target(&state, &id).await?;
    require_capability(target.capabilities.forwards, "forwards")?;
    let ssh_host = resolve_forward_ssh_host(&target)?;
    let list = state
        .tunnels
        .list_forwards_for_target(
            &target.project_id,
            Some(&target.id),
            &ssh_host,
            &target.root_path,
            &target.forwards,
        )
        .await;
    Ok(Json(list))
}

pub(super) async fn start_session_forward(
    State(state): State<AppState>,
    AxumPath((id, name)): AxumPath<(String, String)>,
) -> Result<Json<PortForwardStatus>, ApiErr> {
    let target = resolve_session_target(&state, &id).await?;
    require_capability(target.capabilities.forwards, "forwards")?;
    let ssh_host = resolve_forward_ssh_host(&target)?;
    let forward = target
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
        .tunnels
        .start_forward_for_target(
            &target.project_id,
            Some(&target.id),
            &ssh_host,
            &target.root_path,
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
    let target = resolve_session_target(&state, &id).await?;
    require_capability(target.capabilities.forwards, "forwards")?;
    let ssh_host = resolve_forward_ssh_host(&target)?;
    state
        .tunnels
        .stop_forward_for_target(
            &target.project_id,
            Some(&target.id),
            &ssh_host,
            &target.root_path,
            &name,
        )
        .await
        .map(Json)
        .map_err(|msg| api_err(StatusCode::BAD_REQUEST, "ssh_forward_error", msg))
}
