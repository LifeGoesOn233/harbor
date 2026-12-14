use std::collections::HashMap;
use std::path::Path;
use std::time::Duration;

use axum::Json;
use axum::body::Body;
use axum::extract::{Path as AxumPath, Query, State};
use axum::http::{HeaderMap, Method, StatusCode};
use axum::response::{IntoResponse, Response};
use futures_util::future::join_all;
use harbor_core::config::load_project_config;
use harbor_core::discovery::discover_project_repos;
use harbor_core::preset::builtin_presets;
use harbor_protocol::{
    AgentHookRequest, CreateSessionRequest, NodeCreateSessionRequest, NodeRef, PasteSessionRequest,
    PortForwardSpec, ProcessState, Project, RestartSessionRequest, SessionCapabilities,
    SessionSummary, UpdateSessionRequest, WsServerEvent,
};
use serde::Deserialize;
use uuid::Uuid;

use crate::hub::remote_node::normalize_endpoint;
use crate::hub::remote_node::proxy::forward_to_node;
use crate::pty::{PtyWriteError, SpawnSessionTarget};
use crate::state::{AppState, validate_local_dir};
use crate::store::sessions::RemoteKillTarget;

use super::{ApiErr, api_err};

#[derive(Debug, Deserialize)]
pub(super) struct SessionListQuery {
    project_id: Option<String>,
}

#[derive(Debug, Deserialize)]
pub(super) struct SessionTailQuery {
    max_bytes: Option<usize>,
    strip_ansi: Option<bool>,
}

/// Lightweight routing target for data-plane endpoints (`fs/*`, `git/*`, `forwards/*`):
/// zero HTTP scans and zero repository discovery.
pub(super) struct ResolvedSessionTarget {
    pub id: String,
    pub project_id: String,
    pub node: NodeRef,
    pub root_path: String,
    pub forward_ssh_host: Option<String>,
    pub capabilities: SessionCapabilities,
    pub forwards: Vec<PortForwardSpec>,
}

impl From<SessionSummary> for ResolvedSessionTarget {
    fn from(s: SessionSummary) -> Self {
        let capabilities = SessionCapabilities::for_target(&s.node, s.forward_ssh_host.as_deref());
        Self {
            id: s.id,
            project_id: s.project_id,
            node: s.node,
            root_path: s.root_path,
            forward_ssh_host: s.forward_ssh_host,
            capabilities,
            forwards: s.forwards,
        }
    }
}

pub(super) async fn resolve_session_target(
    state: &AppState,
    id: &str,
) -> Result<ResolvedSessionTarget, ApiErr> {
    if let Ok(uuid) = Uuid::parse_str(id)
        && let Some(local) = state.local_core.session_summary(uuid)
    {
        return Ok(local.into());
    }

    if let Ok(Some(stored)) = state.get_stored_session(id).await {
        return Ok(stored.into());
    }

    for ep in state.nodes.known_endpoints() {
        let client = state.nodes.client_for(&ep);
        if let Some(cached) = client.cached_sessions().into_iter().find(|s| s.id == id) {
            return Ok(cached.into());
        }
    }

    Err(api_err(
        StatusCode::NOT_FOUND,
        "session_not_found",
        format!("Session '{id}' not found"),
    ))
}

/// Merges SQLite stored sessions, local live PTYs, and remote `harbor-node` sessions.
pub(super) async fn collect_all_sessions(
    state: &AppState,
    project_id: Option<&str>,
) -> Vec<SessionSummary> {
    let stored = state
        .list_stored_sessions(project_id)
        .await
        .unwrap_or_default();
    let mut by_id: HashMap<String, SessionSummary> =
        stored.into_iter().map(|s| (s.id.clone(), s)).collect();

    for live in state.local_core.list_sessions(project_id) {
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

    // Best-effort ensure persisted active SSH nodes are tunneled without waking stopped/archived ones.
    let ssh_hosts = state.store.persisted_active_ssh_hosts().await;
    if !ssh_hosts.is_empty() {
        let _ = join_all(ssh_hosts.into_iter().map(|host| async move {
            let _ = state
                .ssh_bootstrap
                .ensure_node_timeout(&host, Duration::from_secs(4))
                .await;
        }))
        .await;
    }

    let endpoints = state.remote_node_endpoints().await;
    if !endpoints.is_empty() {
        let remote_sessions = state.nodes.sync_sessions(&endpoints).await;
        let mut unlocked_titles: Vec<(String, String)> = Vec::new();
        for live in remote_sessions {
            if project_id.is_some_and(|pid| live.project_id != pid) {
                continue;
            }
            let title_locked = state.is_session_title_locked(&live.id).await;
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
            let _ = state.update_session_title(&sid, &next_title, false).await;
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
    if live.forward_ssh_host.is_none() {
        live.forward_ssh_host.clone_from(&stored.forward_ssh_host);
    }
    if live.agent_session_id.is_none() {
        live.agent_session_id.clone_from(&stored.agent_session_id);
    }
    if live.parent_session_id.is_none() {
        live.parent_session_id.clone_from(&stored.parent_session_id);
    }
    if live.role.is_none() {
        live.role.clone_from(&stored.role);
    }
    live.capabilities =
        SessionCapabilities::for_target(&live.node, live.forward_ssh_host.as_deref());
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
    if let Ok(uuid) = Uuid::parse_str(id)
        && let Some(mut live) = state.local_core.session_summary(uuid)
    {
        if let Ok(Some(stored)) = state.get_stored_session(id).await {
            live.archived = stored.archived;
        }
        return Ok(state.hydrate_session(live).await);
    }

    if let Ok(Some(stored)) = state.get_stored_session(id).await {
        if let Ok(client) = state.resolve_remote_client(&stored.node).await
            && let Ok(remote_sessions) = client.list_sessions().await
            && let Some(mut live) = remote_sessions.into_iter().find(|s| s.id == id)
        {
            let title_locked = state.is_session_title_locked(id).await;
            merge_remote_metadata(&mut live, &stored, title_locked);
            return Ok(state.hydrate_session(live).await);
        }
        return Ok(state.hydrate_session(stored).await);
    }

    let endpoints = state.remote_node_endpoints().await;
    if !endpoints.is_empty() {
        let remote_sessions = state.nodes.sync_sessions(&endpoints).await;
        if let Some(live) = remote_sessions.into_iter().find(|s| s.id == id) {
            return Ok(state.hydrate_session(live).await);
        }
    }

    Err(api_err(
        StatusCode::NOT_FOUND,
        "session_not_found",
        format!("Session '{id}' not found"),
    ))
}

fn normalize_node_ref(node: &NodeRef) -> NodeRef {
    match node {
        NodeRef::Local => NodeRef::Local,
        NodeRef::Ssh { ssh_host } => NodeRef::Ssh {
            ssh_host: ssh_host.trim().to_string(),
        },
        NodeRef::RemoteDaemon { endpoint } => NodeRef::RemoteDaemon {
            endpoint: normalize_endpoint(endpoint),
        },
    }
}

pub(super) async fn spawn_resolved_session(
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

    let (explicit_empty_fwd_ssh, req_fwd_ssh) = match req.forward_ssh_host.as_deref() {
        Some(raw) => {
            let trimmed = raw.trim();
            if trimmed.is_empty() {
                (true, None)
            } else {
                harbor_core::ssh_config::parse_ssh_target(trimmed)
                    .map_err(|msg| api_err(StatusCode::BAD_REQUEST, "invalid_ssh_target", msg))?;
                (false, Some(trimmed.to_string()))
            }
        }
        None => (false, None),
    };

    let requested_node = req.node.as_ref().map(normalize_node_ref);
    if let Some(NodeRef::Ssh { ref ssh_host }) = requested_node {
        harbor_core::ssh_config::parse_ssh_target(ssh_host)
            .map_err(|msg| api_err(StatusCode::BAD_REQUEST, "invalid_ssh_target", msg))?;
    }

    let (node, raw_path, mut commands, mut forwards, mut forward_ssh_host) = match raw_root {
        Some(path) => (
            requested_node.unwrap_or(NodeRef::Local),
            path,
            std::mem::take(&mut req.commands),
            std::mem::take(&mut req.forwards),
            req_fwd_ssh,
        ),
        None => {
            let loc = if let Some(ref target_node) = requested_node {
                project
                    .locations
                    .iter()
                    .find(|l| normalize_node_ref(&l.node) == *target_node)
                    .ok_or_else(|| {
                        api_err(
                            StatusCode::BAD_REQUEST,
                            "missing_location",
                            format!(
                                "No saved location for the requested node on project '{}'; specify --path / root_path",
                                project.name
                            ),
                        )
                    })?
            } else {
                project.locations.first().ok_or_else(|| {
                    api_err(
                        StatusCode::BAD_REQUEST,
                        "missing_location",
                        "Specify a directory path or add an initial location to the Project",
                    )
                })?
            };
            (
                normalize_node_ref(&loc.node),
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
                if explicit_empty_fwd_ssh {
                    None
                } else {
                    req_fwd_ssh.or_else(|| loc.forward_ssh_host.clone())
                },
            )
        }
    };

    if let Some(loc) = project
        .locations
        .iter()
        .find(|l| normalize_node_ref(&l.node) == node && l.root_path == raw_path)
    {
        if commands.is_empty() {
            commands = loc.commands.clone();
        }
        if forwards.is_empty() {
            forwards = loc.forwards.clone();
        }
        if !explicit_empty_fwd_ssh && forward_ssh_host.is_none() {
            forward_ssh_host = loc.forward_ssh_host.clone();
        }
    }

    let custom_title_locked = req
        .title
        .as_deref()
        .map(str::trim)
        .is_some_and(|t| !t.is_empty());
    let lock_remote_title = if !matches!(&node, NodeRef::Local) {
        custom_title_locked
            || if let Some(id) = forced_id {
                state.is_session_title_locked(&id.to_string()).await
            } else {
                false
            }
    } else {
        false
    };

    let summary = match &node {
        NodeRef::Local => {
            let canonical = validate_local_dir(&raw_path).map_err(|(code, msg)| {
                let status = StatusCode::from_u16(code).unwrap_or(StatusCode::BAD_REQUEST);
                api_err(status, "invalid_path", msg)
            })?;
            let canonical_str = canonical.to_string_lossy().into_owned();
            let repos = discover_project_repos(&canonical).unwrap_or_default();
            if commands.is_empty()
                && let Ok(Some(cfg)) = load_project_config(&canonical)
            {
                commands = cfg.commands.into_iter().map(Into::into).collect();
            }
            let title_locked = if let Some(id) = forced_id {
                state.is_session_title_locked(&id.to_string()).await
            } else {
                false
            };
            let target = SpawnSessionTarget {
                forced_session_id: forced_id,
                node: NodeRef::Local,
                root_path: canonical_str.clone(),
                forward_ssh_host: None,
                title_locked,
                repos,
                commands: commands.clone(),
                forwards: forwards.clone(),
                parent_session_id: req.parent_session_id.clone(),
                role: req.role.clone(),
            };
            req.node = Some(NodeRef::Local);
            req.root_path = Some(canonical_str);
            req.forward_ssh_host = None;
            state.local_core.spawn_session(target, req)?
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
            let (ep, client) = state
                .ssh_bootstrap
                .ensure_node(&host)
                .await
                .map_err(|msg| api_err(StatusCode::BAD_GATEWAY, "ssh_bootstrap_error", msg))?;

            let global_id = forced_id.unwrap_or_else(Uuid::new_v4);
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
                    parent_session_id: req.parent_session_id,
                    role: req.role,
                    cols: req.cols,
                    rows: req.rows,
                })
                .await
                .map_err(|e| e.into_api_err("node_spawn_error"))?;
            summary.commands = commands.clone();
            summary.forwards = forwards.clone();
            summary.node = NodeRef::Ssh { ssh_host: host };
            summary.forward_ssh_host = None;
            summary.capabilities = SessionCapabilities::for_target(&summary.node, None);
            state.nodes.register_session(global_id, &ep);
            state
                .nodes
                .record_session_generation(global_id, &summary.facts.generation);
            summary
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
                    parent_session_id: req.parent_session_id,
                    role: req.role,
                    cols: req.cols,
                    rows: req.rows,
                })
                .await
                .map_err(|e| e.into_api_err("node_spawn_error"))?;
            summary.commands = commands.clone();
            summary.forwards = forwards.clone();
            summary.node = NodeRef::RemoteDaemon {
                endpoint: norm.clone(),
            };
            if let Some(ref fwd_host) = forward_ssh_host {
                harbor_core::ssh_config::parse_ssh_target(fwd_host)
                    .map_err(|msg| api_err(StatusCode::BAD_REQUEST, "invalid_ssh_target", msg))?;
            }
            summary.forward_ssh_host = forward_ssh_host.clone();
            summary.capabilities =
                SessionCapabilities::for_target(&summary.node, summary.forward_ssh_host.as_deref());
            state.nodes.register_session(global_id, &norm);
            state
                .nodes
                .record_session_generation(global_id, &summary.facts.generation);
            summary
        }
    };

    let loc_label = Path::new(&summary.root_path)
        .file_name()
        .and_then(|n| n.to_str())
        .filter(|s| !s.is_empty())
        .unwrap_or("location")
        .to_string();
    let location_changed = state
        .record_project_location(
            &project.id,
            &loc_label,
            &summary.node,
            &summary.root_path,
            summary.forward_ssh_host.as_deref(),
            &summary.commands,
            &summary.forwards,
        )
        .await;
    if let Err(msg) = state.upsert_session(&summary).await {
        // Compensating cleanup: never leave an orphaned live PTY or route if SQLite insert fails.
        if let Ok(uuid) = Uuid::parse_str(&summary.id) {
            match &summary.node {
                NodeRef::Local => {
                    let _ = state.local_core.kill_session_uuid(uuid);
                }
                NodeRef::RemoteDaemon { .. } | NodeRef::Ssh { .. } => {
                    if let Ok(client) = state.resolve_remote_client(&summary.node).await {
                        let _ = client.kill_session(uuid).await;
                    }
                    state.nodes.unregister_session(uuid);
                }
            }
        }
        return Err(api_err(StatusCode::INTERNAL_SERVER_ERROR, "db_error", msg));
    }

    if lock_remote_title && !matches!(summary.node, NodeRef::Local) {
        state
            .nodes
            .set_locked_title(&summary.id, Some(summary.title.clone()));
    }

    let latest_live = match &summary.node {
        NodeRef::Local => Uuid::parse_str(&summary.id)
            .ok()
            .and_then(|id| state.local_core.session_summary(id)),
        NodeRef::RemoteDaemon { .. } | NodeRef::Ssh { .. } => {
            state.nodes.cached_session(&summary.id)
        }
    };
    let mut summary = summary;
    if let Some(live) = latest_live
        && live.facts.process != ProcessState::Running
        && summary.facts.generation == live.facts.generation
        && live.facts.seq >= summary.facts.seq
    {
        summary.facts = live.facts.clone();
        state.persist_terminal_facts(&summary.id, &live.facts);
    }

    if location_changed {
        let _ = state.events_tx.send(WsServerEvent::ProjectsChanged);
    }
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
    match state.local_core.kill_session_uuid(uuid) {
        Ok(Some(summary)) => return Ok((true, Some(summary))),
        Ok(None) => {}
        Err(msg) => return Err(api_err(StatusCode::INTERNAL_SERVER_ERROR, "pty_error", msg)),
    }

    let remote_client = if let Some(c) = state.nodes.client_for_session(uuid) {
        Some(c)
    } else if let Some(owner) = state.remote_owner_for_kill(&uuid.to_string()).await {
        match owner {
            RemoteKillTarget::RemoteDaemon(ep) => Some(state.nodes.client_for(&ep)),
            RemoteKillTarget::SshHost(host) => {
                let (_ep, client) = state
                    .ssh_bootstrap
                    .ensure_node(&host)
                    .await
                    .map_err(|msg| api_err(StatusCode::BAD_GATEWAY, "node_pty_error", msg))?;
                Some(client)
            }
        }
    } else {
        None
    };

    if let Some(client) = remote_client {
        let killed = client
            .kill_session(uuid)
            .await
            .map_err(|e| e.into_api_err("node_pty_error"))?;
        state.nodes.unregister_session(uuid);
        return Ok(killed);
    }
    Ok((false, None))
}

async fn record_stopped(
    state: &AppState,
    summary: &mut SessionSummary,
    final_snapshot: Option<SessionSummary>,
) -> Result<(), ApiErr> {
    if let Some(final_snapshot) = final_snapshot {
        summary.facts = final_snapshot.facts;
    } else if summary.facts.process == ProcessState::Running {
        summary.facts.process = ProcessState::Stopped;
        summary.facts.exit_code = None;
        summary.facts.turn = harbor_protocol::TurnState::Unknown;
        summary.facts.turn_id = None;
        summary.facts.request_id = None;
        summary.facts.seq += 1;
    }
    state
        .upsert_session(summary)
        .await
        .map_err(|msg| api_err(StatusCode::INTERNAL_SERVER_ERROR, "db_error", msg))?;
    let _ = state.events_tx.send(WsServerEvent::SessionStateChanged {
        session_id: summary.id.clone(),
        facts: summary.facts.clone(),
    });
    Ok(())
}

pub(super) async fn stop_session(
    State(state): State<AppState>,
    AxumPath(id): AxumPath<String>,
) -> Result<Json<SessionSummary>, ApiErr> {
    let uuid = Uuid::parse_str(&id).map_err(|_| {
        api_err(
            StatusCode::BAD_REQUEST,
            "invalid_id",
            "Invalid session UUID",
        )
    })?;
    let mut summary = resolve_session_summary(&state, &id).await?;
    let (_, final_snapshot) = kill_live_session(&state, uuid).await?;
    record_stopped(&state, &mut summary, final_snapshot).await?;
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
    let uuid = Uuid::parse_str(&id).map_err(|_| {
        api_err(
            StatusCode::BAD_REQUEST,
            "invalid_id",
            "Invalid session UUID",
        )
    })?;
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
    record_stopped(&state, &mut prev, stopped).await?;

    let resume = body.map(|b| b.0.resume).unwrap_or(false);
    let cwd_rel = if prev.cwd != prev.root_path {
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

    let (command, args) = if resume
        && let Some(preset) = matched_preset
        && let Some(resume_args) = &preset.resume_args
    {
        (None, Some(resume_args.clone()))
    } else if matched_preset.is_some() {
        let custom_args = (!prev.args.is_empty()).then(|| prev.args.clone());
        (None, custom_args)
    } else {
        (Some(prev.command.clone()), Some(prev.args.clone()))
    };

    let req = CreateSessionRequest {
        project_id: prev.project_id.clone(),
        node: Some(prev.node.clone()),
        forward_ssh_host: Some(prev.forward_ssh_host.clone().unwrap_or_default()),
        root_path: Some(prev.root_path.clone()),
        preset_id: prev.preset_id.clone(),
        command,
        args,
        cwd_rel,
        title: Some(prev.title.clone()),
        commands: prev.commands.clone(),
        forwards: prev.forwards.clone(),
        parent_session_id: prev.parent_session_id.clone(),
        role: prev.role.clone(),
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
            .await
            .map_err(|msg| api_err(StatusCode::INTERNAL_SERVER_ERROR, "db_error", msg))?;
        if let Ok(uuid) = Uuid::parse_str(&id) {
            let _ = state.local_core.rename_session(uuid, title.clone(), true);
        }
        state.nodes.set_locked_title(&id, Some(title.clone()));
        summary.title = title;
    }

    if let Some(archived) = req.archived {
        if archived && let Ok(uuid) = Uuid::parse_str(&id) {
            let (_, final_snapshot) = kill_live_session(&state, uuid).await?;
            record_stopped(&state, &mut summary, final_snapshot).await?;
        } else if state.get_stored_session(&id).await.ok().flatten().is_none() {
            let _ = state.upsert_session(&summary).await;
        }
        let _ = state
            .set_session_archived(&id, archived)
            .await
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
    let uuid = Uuid::parse_str(&id).map_err(|_| {
        api_err(
            StatusCode::BAD_REQUEST,
            "invalid_id",
            "Invalid session UUID",
        )
    })?;
    let stored = state.get_stored_session(&id).await.ok().flatten();
    let (killed, _) = kill_live_session(&state, uuid).await?;
    let deleted = state.delete_stored_session(&id).await.unwrap_or(false);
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
    let uuid = Uuid::parse_str(&id).map_err(|_| {
        api_err(
            StatusCode::BAD_REQUEST,
            "invalid_id",
            "Invalid session UUID",
        )
    })?;
    match state
        .local_core
        .bracketed_paste_uuid(uuid, &req.text, req.submit)
        .await
    {
        Ok(()) => return Ok(StatusCode::NO_CONTENT),
        Err(PtyWriteError::NotFound) => {}
        Err(err @ (PtyWriteError::QueueFull | PtyWriteError::Timeout)) => {
            return Err(api_err(
                StatusCode::SERVICE_UNAVAILABLE,
                "pty_queue_full",
                err.to_string(),
            ));
        }
        Err(err @ (PtyWriteError::Closed | PtyWriteError::Io(_))) => {
            return Err(api_err(
                StatusCode::BAD_REQUEST,
                "pty_write_error",
                err.to_string(),
            ));
        }
    }
    let client = if let Some(c) = state.nodes.client_for_session(uuid) {
        c
    } else if let Ok(target) = resolve_session_target(&state, &id).await
        && !matches!(target.node, NodeRef::Local)
    {
        state
            .resolve_remote_client(&target.node)
            .await
            .map_err(|msg| api_err(StatusCode::BAD_GATEWAY, "node_paste_error", msg))?
    } else {
        return Err(api_err(
            StatusCode::BAD_REQUEST,
            "pty_write_error",
            format!("session '{id}' is not active"),
        ));
    };

    client
        .paste_session(uuid, &req)
        .await
        .map(|_| StatusCode::NO_CONTENT)
        .map_err(|e| e.into_api_err("node_paste_error"))
}

pub(super) async fn tail_session(
    State(state): State<AppState>,
    AxumPath(id): AxumPath<String>,
    Query(query): Query<SessionTailQuery>,
    headers: HeaderMap,
) -> Response {
    let max_bytes = query.max_bytes.unwrap_or(32_768);
    let strip_ansi = query.strip_ansi.unwrap_or(false);
    if let Ok(uuid) = Uuid::parse_str(&id)
        && state.local_core.session_summary(uuid).is_some()
    {
        return match state
            .local_core
            .session_tail(&id, max_bytes, strip_ansi)
            .await
        {
            Ok(tail) => (StatusCode::OK, Json(tail)).into_response(),
            Err(err) => err.into_response(),
        };
    }

    let target = match resolve_session_target(&state, &id).await {
        Ok(t) => t,
        Err(err) => return err.into_response(),
    };
    if matches!(target.node, NodeRef::Local) {
        return api_err(
            StatusCode::NOT_FOUND,
            "not_found",
            format!("Session '{id}' is not running locally"),
        )
        .into_response();
    }

    let client = match state.resolve_remote_client(&target.node).await {
        Ok(c) => c,
        Err(msg) => {
            return api_err(StatusCode::BAD_GATEWAY, "node_tail_error", msg).into_response();
        }
    };
    let max_str = max_bytes.to_string();
    let strip_str = strip_ansi.to_string();
    forward_to_node(
        &client,
        Method::GET,
        &format!("/node/sessions/{id}/tail"),
        &[
            ("max_bytes", max_str.as_str()),
            ("strip_ansi", strip_str.as_str()),
        ],
        &headers,
        Body::empty(),
    )
    .await
}

pub(super) async fn history_session(
    State(state): State<AppState>,
    AxumPath(id): AxumPath<String>,
    headers: HeaderMap,
) -> Response {
    if let Ok(uuid) = Uuid::parse_str(&id)
        && state.local_core.session_summary(uuid).is_some()
    {
        return match state.local_core.session_history(&id).await {
            Ok(hist) => (StatusCode::OK, Json(hist)).into_response(),
            Err(err) => err.into_response(),
        };
    }

    let target = match resolve_session_target(&state, &id).await {
        Ok(t) => t,
        Err(err) => return err.into_response(),
    };
    if matches!(target.node, NodeRef::Local) {
        return api_err(
            StatusCode::NOT_FOUND,
            "not_found",
            format!("Session '{id}' is not running locally"),
        )
        .into_response();
    }

    let client = match state.resolve_remote_client(&target.node).await {
        Ok(c) => c,
        Err(msg) => {
            return api_err(StatusCode::BAD_GATEWAY, "node_history_error", msg).into_response();
        }
    };
    forward_to_node(
        &client,
        Method::GET,
        &format!("/node/sessions/{id}/history"),
        &[],
        &headers,
        Body::empty(),
    )
    .await
}

pub(super) async fn agent_hook(
    State(state): State<AppState>,
    Json(req): Json<AgentHookRequest>,
) -> Result<StatusCode, ApiErr> {
    if req.generation.trim().is_empty() {
        return Err(api_err(
            StatusCode::BAD_REQUEST,
            "invalid_hook",
            "Hook generation is required",
        ));
    }
    let uuid = Uuid::parse_str(req.session_id.trim()).map_err(|_| {
        api_err(
            StatusCode::BAD_REQUEST,
            "invalid_id",
            "Invalid session UUID",
        )
    })?;
    if state.local_core.apply_hook_uuid(uuid, &req).is_ok() {
        if let Some(agent_sid) = req
            .agent_session_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            let _ = state
                .store
                .update_agent_session_id(&req.session_id, agent_sid)
                .await;
        }
        return Ok(StatusCode::NO_CONTENT);
    }
    if let Some(client) = state.nodes.client_for_session(uuid) {
        match client.apply_hook(&req).await {
            Ok(true) => {
                if let Some(agent_sid) = req
                    .agent_session_id
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                {
                    {
                        let mut cache = client.snapshots.lock().expect("node snapshots");
                        if let Some(s) = cache.sessions.get_mut(&req.session_id) {
                            s.agent_session_id = Some(agent_sid.to_owned());
                        }
                    }
                    let _ = state
                        .store
                        .update_agent_session_id(&req.session_id, agent_sid)
                        .await;
                }
                return Ok(StatusCode::NO_CONTENT);
            }
            Ok(false) => {}
            Err(err) => return Err(err.into_api_err("node_hook_error")),
        }
    }
    Err(api_err(
        StatusCode::NOT_FOUND,
        "not_found",
        format!("session '{}' not found", req.session_id),
    ))
}
