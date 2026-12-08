use std::collections::HashMap;
use std::path::Path;

use axum::extract::{Path as AxumPath, Query, State};
use axum::http::StatusCode;
use axum::Json;
use harbor_core::config::load_project_config;
use harbor_core::discovery::discover_project_repos;
use harbor_core::preset::builtin_presets;
use harbor_protocol::{
    AgentHookRequest, CreateSessionRequest, NodeCreateSessionRequest, NodeRef,
    PasteSessionRequest, Project, RestartSessionRequest, SessionState, SessionSummary,
    UpdateSessionRequest, WsServerEvent,
};
use serde::Deserialize;
use uuid::Uuid;

use crate::node::normalize_endpoint;
use crate::pty::SpawnSessionTarget;
use crate::state::{AppState, validate_local_dir};

use super::{ApiErr, api_err};

#[derive(Debug, Deserialize)]
pub(super) struct SessionListQuery {
    project_id: Option<String>,
}

/// Merges SQLite stored sessions, local live PTYs, and remote `harbor-node` sessions.
pub(super) async fn collect_all_sessions(
    state: &AppState,
    project_id: Option<&str>,
) -> Vec<SessionSummary> {
    let stored = state.list_stored_sessions(project_id).unwrap_or_default();
    let mut by_id: HashMap<String, SessionSummary> =
        stored.into_iter().map(|s| (s.id.clone(), s)).collect();

    for live in state.pty.list_sessions(project_id) {
        by_id
            .entry(live.id.clone())
            .and_modify(|prev| {
                let mut merged = live.clone();
                if merged.commands.is_empty() {
                    merged.commands = prev.commands.clone();
                }
                if merged.forwards.is_empty() {
                    merged.forwards = prev.forwards.clone();
                }
                if merged.repos.is_empty() {
                    merged.repos = prev.repos.clone();
                }
                merged.archived = prev.archived;
                *prev = merged;
            })
            .or_insert(live);
    }

    let endpoints = state.remote_node_endpoints();
    if !endpoints.is_empty() {
        let remote_sessions = state.nodes.sync_sessions(&endpoints).await;
        let mut unlocked_titles: Vec<(String, String)> = Vec::new();
        for live in remote_sessions {
            if project_id.is_some_and(|pid| live.project_id != pid) {
                continue;
            }
            let title_locked = state.is_session_title_locked(&live.id);
            by_id
                .entry(live.id.clone())
                .and_modify(|prev| {
                    let mut merged = live.clone();
                    if !title_locked && !live.title.trim().is_empty() && live.title != prev.title {
                        unlocked_titles.push((live.id.clone(), live.title.clone()));
                    }
                    merge_remote_metadata(&mut merged, prev, title_locked);
                    *prev = merged;
                })
                .or_insert(live);
        }
        for (sid, next_title) in unlocked_titles {
            let _ = state.update_session_title(&sid, &next_title, false);
        }
    }

    let mut out = Vec::with_capacity(by_id.len());
    for (_, s) in by_id {
        out.push(state.hydrate_session(s).await);
    }
    out.sort_by(|a, b| a.created_at.cmp(&b.created_at));
    out
}

fn merge_remote_metadata(live: &mut SessionSummary, stored: &SessionSummary, title_locked: bool) {
    if (title_locked || live.title.trim().is_empty()) && !stored.title.is_empty() {
        live.title.clone_from(&stored.title);
    }
    if live.commands.is_empty() {
        live.commands.clone_from(&stored.commands);
    }
    if live.forwards.is_empty() {
        live.forwards.clone_from(&stored.forwards);
    }
    if live.repos.is_empty() {
        live.repos.clone_from(&stored.repos);
    }
    live.archived = stored.archived;
}

pub(super) async fn list_sessions(
    State(state): State<AppState>,
    Query(query): Query<SessionListQuery>,
) -> Json<Vec<SessionSummary>> {
    Json(collect_all_sessions(&state, query.project_id.as_deref()).await)
}

pub(super) async fn resolve_session_summary(
    state: &AppState,
    id: &str,
) -> Result<SessionSummary, ApiErr> {
    if let Some(mut live) = state
        .pty
        .list_sessions(None)
        .into_iter()
        .find(|s| s.id == id)
    {
        if let Ok(Some(stored)) = state.get_stored_session(id) {
            live.archived = stored.archived;
        }
        return Ok(state.hydrate_session(live).await);
    }

    let endpoints = state.remote_node_endpoints();
    if !endpoints.is_empty() {
        let remote_sessions = state.nodes.sync_sessions(&endpoints).await;
        if let Some(mut live) = remote_sessions.into_iter().find(|s| s.id == id) {
            if let Ok(Some(stored)) = state.get_stored_session(id) {
                merge_remote_metadata(&mut live, &stored, state.is_session_title_locked(id));
            }
            return Ok(state.hydrate_session(live).await);
        }
    }

    if let Ok(Some(stored)) = state.get_stored_session(id) {
        return Ok(state.hydrate_session(stored).await);
    }

    Err(api_err(
        StatusCode::NOT_FOUND,
        "session_not_found",
        format!("Session '{id}' not found"),
    ))
}

async fn spawn_resolved_session(
    state: &AppState,
    project: &Project,
    forced_id: Option<Uuid>,
    mut req: CreateSessionRequest,
) -> Result<SessionSummary, ApiErr> {
    let raw_root = req
        .root_path
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);

    let (node, raw_path, mut commands, mut forwards) = match raw_root {
        Some(path) => (
            req.node.clone().unwrap_or(NodeRef::Local),
            path,
            std::mem::take(&mut req.commands),
            std::mem::take(&mut req.forwards),
        ),
        None => {
            let loc = project.locations.first().ok_or_else(|| {
                api_err(
                    StatusCode::BAD_REQUEST,
                    "missing_location",
                    "Specify a directory path or add an initial location to the Project",
                )
            })?;
            (
                loc.node.clone(),
                loc.root_path.clone(),
                if req.commands.is_empty() {
                    loc.commands.clone()
                } else {
                    std::mem::take(&mut req.commands)
                },
                if req.forwards.is_empty() {
                    loc.forwards.clone()
                } else {
                    std::mem::take(&mut req.forwards)
                },
            )
        }
    };

    if let Some(loc) = project
        .locations
        .iter()
        .find(|l| l.node == node && l.root_path == raw_path)
    {
        if commands.is_empty() {
            commands = loc.commands.clone();
        }
        if forwards.is_empty() {
            forwards = loc.forwards.clone();
        }
    }

    let summary = match &node {
        NodeRef::Local => {
            let canonical = validate_local_dir(&raw_path).map_err(|(code, msg)| {
                let status = StatusCode::from_u16(code).unwrap_or(StatusCode::BAD_REQUEST);
                api_err(status, "invalid_path", msg)
            })?;
            let canonical_str = canonical.to_string_lossy().into_owned();
            let repos = discover_project_repos(&canonical)
                .map(|(_, r)| r)
                .unwrap_or_default();
            if commands.is_empty()
                && let Ok(Some(cfg)) = load_project_config(&canonical)
            {
                commands = cfg.commands.into_iter().map(Into::into).collect();
            }
            let target = SpawnSessionTarget {
                forced_session_id: forced_id,
                node: NodeRef::Local,
                root_path: canonical_str.clone(),
                is_node_runtime: false,
                title_locked: forced_id
                    .map(|id| state.is_session_title_locked(&id.to_string()))
                    .unwrap_or(false),
                repos,
                commands: commands.clone(),
                forwards: forwards.clone(),
            };
            req.node = Some(NodeRef::Local);
            req.root_path = Some(canonical_str);
            state
                .pty
                .spawn_session(target, req)
                .map_err(|msg| api_err(StatusCode::BAD_REQUEST, "pty_spawn_error", msg))?
        }
        NodeRef::Ssh { ssh_host } => {
            let host = ssh_host.trim().to_string();
            if host.is_empty() {
                return Err(api_err(
                    StatusCode::BAD_REQUEST,
                    "invalid_ssh_host",
                    "SSH host cannot be empty",
                ));
            }
            let ssh_node = NodeRef::Ssh { ssh_host: host };
            let target = SpawnSessionTarget {
                forced_session_id: forced_id,
                node: ssh_node.clone(),
                root_path: raw_path.clone(),
                is_node_runtime: false,
                title_locked: forced_id
                    .map(|id| state.is_session_title_locked(&id.to_string()))
                    .unwrap_or(false),
                repos: Vec::new(),
                commands: commands.clone(),
                forwards: forwards.clone(),
            };
            req.node = Some(ssh_node);
            req.root_path = Some(raw_path);
            state
                .pty
                .spawn_session(target, req)
                .map_err(|msg| api_err(StatusCode::BAD_REQUEST, "pty_spawn_error", msg))?
        }
        NodeRef::RemoteDaemon { endpoint } => {
            let norm = normalize_endpoint(endpoint);
            if norm.is_empty() {
                return Err(api_err(
                    StatusCode::BAD_REQUEST,
                    "invalid_node_endpoint",
                    "Harbor Node endpoint cannot be empty",
                ));
            }
            let global_id = forced_id.unwrap_or_else(Uuid::new_v4);
            let client = state.nodes.client_for(&norm);
            let mut summary = client
                .spawn_session(NodeCreateSessionRequest {
                    session_id: Some(global_id.to_string()),
                    project_id: project.id.clone(),
                    root_path: raw_path.clone(),
                    preset_id: req.preset_id,
                    command: req.command,
                    args: req.args,
                    cwd_rel: req.cwd_rel,
                    title: req.title,
                    cols: req.cols,
                    rows: req.rows,
                })
                .await
                .map_err(|msg| api_err(StatusCode::BAD_GATEWAY, "node_spawn_error", msg))?;
            summary.commands = commands.clone();
            summary.forwards = forwards.clone();
            state.nodes.register_session(global_id, &norm);
            summary
        }
    };

    let loc_label = Path::new(&summary.root_path)
        .file_name()
        .and_then(|n| n.to_str())
        .filter(|s| !s.is_empty())
        .unwrap_or("location")
        .to_string();
    state.record_project_location(
        &project.id,
        &loc_label,
        &summary.node,
        &summary.root_path,
        &summary.commands,
        &summary.forwards,
    );
    state
        .upsert_session(&summary)
        .map_err(|msg| api_err(StatusCode::INTERNAL_SERVER_ERROR, "db_error", msg))?;
    // The PTY may already have exited before the initial database insert.
    if let Ok(id) = Uuid::parse_str(&summary.id)
        && let Some(live) = state.pty.session_summary(id)
        && let Some(f) = live.facts
        && f.process != harbor_protocol::ProcessState::Running
        && summary
            .facts
            .as_ref()
            .is_some_and(|initial| initial.generation == f.generation)
    {
        state.persist_terminal_facts(&summary.id, &f);
    }
    let _ = state.events_tx.send(WsServerEvent::ProjectsChanged);
    let _ = state.events_tx.send(WsServerEvent::SessionsChanged {
        project_id: project.id.clone(),
    });
    Ok(summary)
}

pub(super) async fn create_session(
    State(state): State<AppState>,
    Json(req): Json<CreateSessionRequest>,
) -> Result<(StatusCode, Json<SessionSummary>), ApiErr> {
    let project = state
        .get_project(&req.project_id)
        .await
        .map_err(|e| api_err(StatusCode::INTERNAL_SERVER_ERROR, "db_error", e))?
        .ok_or_else(|| {
            api_err(
                StatusCode::NOT_FOUND,
                "project_not_found",
                format!("Project '{}' not found", req.project_id),
            )
        })?;

    let created = spawn_resolved_session(&state, &project, None, req).await?;
    Ok((StatusCode::CREATED, Json(created)))
}

async fn kill_live_session(
    state: &AppState,
    uuid: Uuid,
) -> Result<(bool, Option<SessionSummary>), ApiErr> {
    match state.pty.kill_session(uuid) {
        Ok(Some(summary)) => return Ok((true, Some(summary))),
        Ok(None) => {}
        Err(msg) => return Err(api_err(StatusCode::INTERNAL_SERVER_ERROR, "pty_error", msg)),
    }
    // A restarted Hub may know the owner from storage before its first successful list.
    let remote = state.nodes.client_for_session(uuid).or_else(|| {
        let stored = state.get_stored_session(&uuid.to_string()).ok().flatten()?;
        if stored
            .facts
            .as_ref()
            .is_some_and(|f| f.process == harbor_protocol::ProcessState::Stopped)
        {
            return None;
        }
        match stored.node {
            NodeRef::RemoteDaemon { endpoint } => Some(state.nodes.client_for(&endpoint)),
            _ => None,
        }
    });
    if let Some(client) = remote {
        let killed = client
            .kill_session(uuid)
            .await
            .map_err(|msg| api_err(StatusCode::BAD_GATEWAY, "node_pty_error", msg))?;
        state.nodes.unregister_session(uuid);
        return Ok(killed);
    }
    Ok((false, None))
}

fn record_stopped(
    state: &AppState,
    summary: &mut SessionSummary,
    final_snapshot: Option<SessionSummary>,
) -> Result<(), ApiErr> {
    if let Some(final_snapshot) = final_snapshot {
        summary.state = final_snapshot.state;
        summary.exit_code = final_snapshot.exit_code;
        summary.facts = final_snapshot.facts;
    } else if summary
        .facts
        .as_ref()
        .is_none_or(|f| f.process == harbor_protocol::ProcessState::Running)
    {
        summary.state = SessionState::Stopped;
        summary.exit_code = None;
        summary.facts = None; // Legacy owner cannot supply a sequenced terminal fact.
    }
    state
        .upsert_session(summary)
        .map_err(|msg| api_err(StatusCode::INTERNAL_SERVER_ERROR, "db_error", msg))?;
    let _ = state.events_tx.send(WsServerEvent::SessionStateChanged {
        session_id: summary.id.clone(),
        state: summary.state,
        exit_code: summary.exit_code,
        facts: summary.facts.clone(),
    });
    Ok(())
}

pub(super) async fn stop_session(
    State(state): State<AppState>,
    AxumPath(id): AxumPath<String>,
) -> Result<Json<SessionSummary>, ApiErr> {
    let uuid = Uuid::parse_str(&id)
        .map_err(|_| api_err(StatusCode::BAD_REQUEST, "invalid_id", "Invalid session UUID"))?;
    let mut summary = resolve_session_summary(&state, &id).await?;
    let (_, final_snapshot) = kill_live_session(&state, uuid).await?;
    record_stopped(&state, &mut summary, final_snapshot)?;
    let _ = state.events_tx.send(WsServerEvent::SessionsChanged {
        project_id: summary.project_id.clone(),
    });
    Ok(Json(summary))
}

pub(super) async fn restart_session(
    State(state): State<AppState>,
    AxumPath(id): AxumPath<String>,
    body: Option<Json<RestartSessionRequest>>,
) -> Result<Json<SessionSummary>, ApiErr> {
    let uuid = Uuid::parse_str(&id)
        .map_err(|_| api_err(StatusCode::BAD_REQUEST, "invalid_id", "Invalid session UUID"))?;
    let mut prev = resolve_session_summary(&state, &id).await?;
    let project = state
        .get_project(&prev.project_id)
        .await
        .map_err(|e| api_err(StatusCode::INTERNAL_SERVER_ERROR, "db_error", e))?
        .ok_or_else(|| {
            api_err(
                StatusCode::NOT_FOUND,
                "project_not_found",
                format!("Project '{}' not found", prev.project_id),
            )
        })?;

    let (_, stopped) = kill_live_session(&state, uuid).await?;
    record_stopped(&state, &mut prev, stopped)?;

    let resume = body.map(|b| b.0.resume).unwrap_or(false);
    let cwd_rel = if matches!(prev.node, NodeRef::Local | NodeRef::RemoteDaemon { .. })
        && prev.cwd != prev.root_path
    {
        Path::new(&prev.cwd)
            .strip_prefix(Path::new(&prev.root_path))
            .ok()
            .and_then(|p| p.to_str())
            .filter(|s| !s.is_empty())
            .map(str::to_string)
    } else {
        None
    };

    let presets = builtin_presets();
    let matched_preset = prev
        .preset_id
        .as_deref()
        .and_then(|pid| presets.iter().find(|p| p.id == pid));

    let (command, args) = if matches!(prev.node, NodeRef::Ssh { .. }) {
        if prev.preset_id.as_deref() == Some("shell") {
            (None, None)
        } else {
            (Some(prev.command.clone()), Some(prev.args.clone()))
        }
    } else if resume
        && let Some(preset) = matched_preset
        && let Some(resume_args) = &preset.resume_args
    {
        (None, Some(resume_args.clone()))
    } else if matched_preset.is_some() {
        (None, None)
    } else {
        (Some(prev.command.clone()), Some(prev.args.clone()))
    };

    let req = CreateSessionRequest {
        project_id: prev.project_id.clone(),
        node: Some(prev.node.clone()),
        root_path: Some(prev.root_path.clone()),
        preset_id: prev.preset_id.clone(),
        command,
        args,
        cwd_rel,
        title: Some(prev.title.clone()),
        commands: prev.commands.clone(),
        forwards: prev.forwards.clone(),
        cols: None,
        rows: None,
    };

    let restarted = spawn_resolved_session(&state, &project, Some(uuid), req).await?;
    Ok(Json(restarted))
}

pub(super) async fn update_session(
    State(state): State<AppState>,
    AxumPath(id): AxumPath<String>,
    Json(req): Json<UpdateSessionRequest>,
) -> Result<Json<SessionSummary>, ApiErr> {
    if req.title.is_none() && req.archived.is_none() {
        return Err(api_err(
            StatusCode::BAD_REQUEST,
            "invalid_update",
            "Expected at least one field (`title` or `archived`)",
        ));
    }

    let mut summary = resolve_session_summary(&state, &id).await?;

    if let Some(raw_title) = req.title.as_deref() {
        let title = raw_title.trim();
        if title.is_empty() {
            return Err(api_err(
                StatusCode::BAD_REQUEST,
                "invalid_title",
                "Session title cannot be empty",
            ));
        }
        let title = title.to_string();
        let _ = state
            .update_session_title(&id, &title, true)
            .map_err(|msg| api_err(StatusCode::INTERNAL_SERVER_ERROR, "db_error", msg))?;
        if let Ok(uuid) = Uuid::parse_str(&id) {
            let _ = state.pty.rename_session(uuid, title.clone(), true);
        }
        summary.title = title;
    }

    if let Some(archived) = req.archived {
        let _ = state.upsert_session(&summary);
        if archived && let Ok(uuid) = Uuid::parse_str(&id) {
            let (_, final_snapshot) = kill_live_session(&state, uuid).await?;
            record_stopped(&state, &mut summary, final_snapshot)?;
        }
        let _ = state
            .set_session_archived(&id, archived)
            .map_err(|msg| api_err(StatusCode::INTERNAL_SERVER_ERROR, "db_error", msg))?;
        summary.archived = archived;
    }

    let _ = state.events_tx.send(WsServerEvent::SessionsChanged {
        project_id: summary.project_id.clone(),
    });
    Ok(Json(summary))
}

pub(super) async fn delete_session(
    State(state): State<AppState>,
    AxumPath(id): AxumPath<String>,
) -> Result<StatusCode, ApiErr> {
    let uuid = Uuid::parse_str(&id)
        .map_err(|_| api_err(StatusCode::BAD_REQUEST, "invalid_id", "Invalid session UUID"))?;
    let stored = state.get_stored_session(&id).ok().flatten();
    let (killed, _) = kill_live_session(&state, uuid).await?;
    let deleted = state.delete_stored_session(&id).unwrap_or(false);
    if killed || deleted {
        if let Some(s) = stored {
            let _ = state.events_tx.send(WsServerEvent::SessionsChanged {
                project_id: s.project_id,
            });
        }
        return Ok(StatusCode::NO_CONTENT);
    }
    Err(api_err(
        StatusCode::NOT_FOUND,
        "not_found",
        format!("Session '{id}' not found"),
    ))
}

pub(super) async fn paste_session(
    State(state): State<AppState>,
    AxumPath(id): AxumPath<String>,
    Json(req): Json<PasteSessionRequest>,
) -> Result<StatusCode, ApiErr> {
    let uuid = Uuid::parse_str(&id)
        .map_err(|_| api_err(StatusCode::BAD_REQUEST, "invalid_id", "Invalid session UUID"))?;
    if state.pty.bracketed_paste(uuid, &req.text, req.submit).is_ok() {
        return Ok(StatusCode::NO_CONTENT);
    }
    if let Some(client) = state.nodes.client_for_session(uuid) {
        client
            .paste_session(uuid, &req)
            .await
            .map(|_| StatusCode::NO_CONTENT)
            .map_err(|msg| api_err(StatusCode::BAD_GATEWAY, "node_paste_error", msg))
    } else {
        Err(api_err(
            StatusCode::BAD_REQUEST,
            "pty_write_error",
            format!("session '{id}' is not active"),
        ))
    }
}

pub(super) async fn agent_hook(
    State(state): State<AppState>,
    Json(req): Json<AgentHookRequest>,
) -> Result<StatusCode, ApiErr> {
    let uuid = Uuid::parse_str(req.session_id.trim()).map_err(|_| {
        api_err(
            StatusCode::BAD_REQUEST,
            "invalid_id",
            "Invalid session UUID",
        )
    })?;
    if state.pty.apply_hook_state(uuid, &req).is_ok() {
        return Ok(StatusCode::NO_CONTENT);
    }
    if let Some(client) = state.nodes.client_for_session(uuid) {
        match client.apply_hook(&req).await {
            Ok(true) => return Ok(StatusCode::NO_CONTENT),
            Ok(false) => {}
            Err(msg) => return Err(api_err(StatusCode::BAD_GATEWAY, "node_hook_error", msg)),
        }
    }
    Err(api_err(
        StatusCode::NOT_FOUND,
        "not_found",
        format!("session '{}' not found", req.session_id),
    ))
}
