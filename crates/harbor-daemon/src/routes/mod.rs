mod forwards;
mod fs;
mod git;
mod project_icons;
mod projects;
mod sessions;
mod ws;

use std::collections::{BTreeSet, HashMap};

use axum::extract::{DefaultBodyLimit, State};
use axum::http::StatusCode;
use axum::routing::{get, patch, post};
use axum::{Json, Router};
use harbor_core::fs::{MAX_RAW_FILE_BYTES, MAX_WRITE_FILE_BYTES};
use harbor_core::preset::builtin_presets;
use harbor_core::ssh_config::{discover_ssh_hosts, resolve_ssh_config_path, save_ssh_host_to};
use harbor_protocol::{
    AgentPreset, ApiError, HealthResponse, NodeRef, NodeRuntimeStatus, ProcessState,
    RuntimeStatusResponse, SaveSshHostRequest, SshHostEntry,
};
use tower_http::trace::TraceLayer;

use crate::hub::remote_node::normalize_endpoint;
use crate::state::AppState;

pub(super) type ApiErr = (StatusCode, Json<ApiError>);

pub(super) fn api_err(status: StatusCode, code: &str, message: impl Into<String>) -> ApiErr {
    (
        status,
        Json(ApiError {
            code: code.into(),
            message: message.into(),
        }),
    )
}

pub(super) fn require_capability(supported: bool, capability: &str) -> Result<(), ApiErr> {
    if supported {
        Ok(())
    } else {
        Err(api_err(
            StatusCode::NOT_IMPLEMENTED,
            "capability_unsupported",
            format!("Session does not support capability '{capability}'"),
        ))
    }
}

pub fn build_router(state: AppState) -> Router {
    Router::new()
        .route("/api/health", get(health))
        .route("/api/runtime/status", get(runtime_status))
        .route("/api/presets", get(list_presets))
        .route("/api/ssh/hosts", get(list_ssh_hosts).post(save_ssh_host))
        .route(
            "/api/projects",
            get(projects::list_projects).post(projects::register_project),
        )
        .route("/api/projects/reorder", post(projects::reorder_projects))
        .route(
            "/api/projects/{id}",
            patch(projects::update_project).delete(projects::delete_project),
        )
        .route(
            "/api/projects/{id}/icon",
            get(project_icons::get)
                .put(project_icons::put)
                .delete(project_icons::delete)
                .layer(DefaultBodyLimit::max(project_icons::MAX_BYTES)),
        )
        .route(
            "/api/sessions",
            get(sessions::list_sessions).post(sessions::create_session),
        )
        .route(
            "/api/sessions/{id}",
            patch(sessions::update_session).delete(sessions::delete_session),
        )
        .route("/api/sessions/{id}/stop", post(sessions::stop_session))
        .route(
            "/api/sessions/{id}/restart",
            post(sessions::restart_session),
        )
        .route("/api/sessions/{id}/paste", post(sessions::paste_session))
        .route("/api/sessions/{id}/tail", get(sessions::tail_session))
        .route("/api/sessions/{id}/history", get(sessions::history_session))
        .route("/api/sessions/{id}/fs/list", get(fs::list_session_files))
        .route("/api/sessions/{id}/fs/read", get(fs::read_session_file))
        .route("/api/sessions/{id}/fs/raw", get(fs::read_session_raw_file))
        .route(
            "/api/sessions/{id}/fs/gallery-asset",
            get(fs::read_session_raw_file),
        )
        .route(
            "/api/sessions/{id}/fs/files",
            get(fs::quick_open_session_files),
        )
        .route(
            "/api/sessions/{id}/fs/search",
            get(fs::search_session_files),
        )
        .route(
            "/api/sessions/{id}/fs/write",
            post(fs::write_session_file).layer(DefaultBodyLimit::max(MAX_WRITE_FILE_BYTES + 4096)),
        )
        .route(
            "/api/sessions/{id}/fs/paste-image",
            post(fs::paste_session_image).layer(DefaultBodyLimit::max(MAX_RAW_FILE_BYTES + 4096)),
        )
        .route(
            "/api/sessions/{id}/git/status",
            get(git::session_git_status),
        )
        .route("/api/sessions/{id}/git/diff", get(git::session_git_diff))
        .route(
            "/api/sessions/{id}/git/structured-diff",
            get(git::session_git_structured_diff),
        )
        .route(
            "/api/sessions/{id}/git/file-changes",
            get(git::session_git_file_changes),
        )
        .route("/api/sessions/{id}/git/log", get(git::session_git_log))
        .route(
            "/api/sessions/{id}/git/commit-diff",
            get(git::session_git_commit_diff),
        )
        .route(
            "/api/sessions/{id}/git/branches",
            get(git::session_git_branches),
        )
        .route("/api/sessions/{id}/git/stage", post(git::session_git_stage))
        .route(
            "/api/sessions/{id}/git/unstage",
            post(git::session_git_unstage),
        )
        .route(
            "/api/sessions/{id}/git/discard",
            post(git::session_git_discard),
        )
        .route(
            "/api/sessions/{id}/git/commit",
            post(git::session_git_commit),
        )
        .route(
            "/api/sessions/{id}/git/checkout",
            post(git::session_git_checkout),
        )
        .route("/api/sessions/{id}/git/sync", post(git::session_git_sync))
        .route(
            "/api/sessions/{id}/forwards",
            get(forwards::list_session_forwards),
        )
        .route(
            "/api/sessions/{id}/forwards/{name}/start",
            post(forwards::start_session_forward),
        )
        .route(
            "/api/sessions/{id}/forwards/{name}/stop",
            post(forwards::stop_session_forward),
        )
        .route("/api/hooks/agent", post(sessions::agent_hook))
        .route("/ws", get(ws::ws_handler))
        .layer(crate::transport::origin::hub_cors_layer())
        .layer(axum::middleware::from_fn(
            crate::transport::origin::enforce_hub_origin_middleware,
        ))
        .layer(TraceLayer::new_for_http())
        .with_state(state)
}

async fn health(State(state): State<AppState>) -> Json<HealthResponse> {
    Json(state.local_core.health("hub"))
}

async fn runtime_status(State(state): State<AppState>) -> Json<RuntimeStatusResponse> {
    // Pure in-memory + SQLite aggregation: polling runtime status must never trigger SSH or remote HTTP.
    let mut by_id: HashMap<String, harbor_protocol::SessionSummary> = HashMap::new();
    for s in state.list_stored_sessions(None).await.unwrap_or_default() {
        by_id.insert(s.id.clone(), s);
    }
    for s in state.nodes.all_cached_sessions() {
        let archived = by_id.get(&s.id).is_some_and(|prev| prev.archived);
        let mut merged = s;
        merged.archived = archived;
        by_id.insert(merged.id.clone(), merged);
    }
    for s in state.local_core.list_sessions(None) {
        let archived = by_id.get(&s.id).is_some_and(|prev| prev.archived);
        let mut merged = s;
        merged.archived = archived;
        by_id.insert(merged.id.clone(), merged);
    }
    let active_sessions: Vec<_> = by_id.into_values().filter(|s| !s.archived).collect();

    let total_session_count = active_sessions.len() as u32;
    let mut live_session_count = 0;
    let mut per_node_counts: HashMap<String, (u32, u32)> = HashMap::new();
    for s in &active_sessions {
        let live = u32::from(s.facts.process == ProcessState::Running);
        live_session_count += live;
        match &s.node {
            NodeRef::RemoteDaemon { endpoint } => {
                let norm = normalize_endpoint(endpoint);
                let entry = per_node_counts.entry(norm).or_insert((0, 0));
                entry.0 += 1;
                entry.1 += live;
            }
            NodeRef::Ssh { ssh_host } => {
                if let Some((ep, _)) = state.ssh_bootstrap.endpoint_for_host(ssh_host).await {
                    let norm = normalize_endpoint(&ep);
                    let entry = per_node_counts.entry(norm).or_insert((0, 0));
                    entry.0 += 1;
                    entry.1 += live;
                }
            }
            NodeRef::Local => {}
        }
    }

    let nodes = state
        .nodes
        .node_statuses()
        .into_iter()
        .map(|(endpoint, connected, last_error)| {
            let (session_count, live_count) =
                per_node_counts.get(&endpoint).copied().unwrap_or((0, 0));
            NodeRuntimeStatus {
                endpoint,
                connected,
                session_count,
                live_session_count: live_count,
                last_error,
            }
        })
        .collect();

    let active_forwards = state.tunnels.list_all_active_forwards().await;
    let mut ssh_hosts = BTreeSet::new();
    for h in state.tunnels.active_ssh_hosts().await {
        ssh_hosts.insert(h);
    }
    for h in state.ssh_bootstrap.active_ssh_hosts().await {
        ssh_hosts.insert(h);
    }

    Json(RuntimeStatusResponse {
        version: env!("CARGO_PKG_VERSION").into(),
        live_session_count,
        total_session_count,
        active_forward_count: active_forwards.len() as u32,
        active_ssh_hosts: ssh_hosts.into_iter().collect(),
        nodes,
    })
}

async fn list_presets() -> Json<Vec<AgentPreset>> {
    Json(builtin_presets())
}

async fn list_ssh_hosts() -> Json<Vec<SshHostEntry>> {
    let hosts = tokio::task::spawn_blocking(discover_ssh_hosts)
        .await
        .unwrap_or_default();
    Json(hosts)
}

async fn save_ssh_host(
    Json(req): Json<SaveSshHostRequest>,
) -> Result<(StatusCode, Json<SshHostEntry>), ApiErr> {
    let Some(cfg_path) = resolve_ssh_config_path() else {
        return Err(api_err(
            StatusCode::INTERNAL_SERVER_ERROR,
            "ssh_config_missing",
            "Unable to locate ~/.ssh/config",
        ));
    };
    tokio::task::spawn_blocking(move || save_ssh_host_to(&cfg_path, &req))
        .await
        .map_err(|e| {
            api_err(
                StatusCode::INTERNAL_SERVER_ERROR,
                "join_error",
                e.to_string(),
            )
        })?
        .map(|entry| (StatusCode::CREATED, Json(entry)))
        .map_err(|msg| api_err(StatusCode::BAD_REQUEST, "ssh_config_error", msg))
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::body::{Body, to_bytes};
    use axum::http::Request;
    use futures_util::{SinkExt, StreamExt};
    use harbor_protocol::{
        FRAME_PTY_OUTPUT, ProcessState, PtySyncKind, RegisterProjectRequest, SessionCapabilities,
        SessionFacts, SessionHistoryResponse, SessionSummary, SessionWorkload, TurnSource,
        TurnState, WsClientEvent, WsServerEvent,
    };
    use tower::ServiceExt;
    use uuid::Uuid;
    use yawc::{Frame, OpCode, WebSocket};

    use crate::transport::ws::harbor_ws_options;

    #[tokio::test]
    async fn enforces_capabilities_including_decoupled_forward_ssh_host() {
        let dir = std::env::temp_dir().join(format!("hb-routes-cap-{}", Uuid::new_v4()));
        let plain_root = dir.join("plain");
        std::fs::create_dir_all(&plain_root).unwrap();

        let state = AppState::open(dir.clone(), "http://127.0.0.1:4747".into()).unwrap();
        let project = state
            .register_project(RegisterProjectRequest {
                name: Some("cap-test".into()),
                root_path: Some(plain_root.to_string_lossy().into_owned()),
                node: Some(NodeRef::Local),
                forward_ssh_host: None,
            })
            .await
            .unwrap();

        let local_sid = Uuid::new_v4().to_string();
        state
            .upsert_session(&SessionSummary {
                id: local_sid.clone(),
                project_id: project.id.clone(),
                title: "Local".into(),
                workload: SessionWorkload::Shell,
                capabilities: SessionCapabilities::for_node(&NodeRef::Local),
                node: NodeRef::Local,
                forward_ssh_host: None,
                root_path: plain_root.to_string_lossy().into_owned(),
                preset_id: Some("shell".into()),
                command: "/bin/sh".into(),
                args: Vec::new(),
                cwd: plain_root.to_string_lossy().into_owned(),
                facts: SessionFacts {
                    generation: "g-loc".into(),
                    seq: 0,
                    process: ProcessState::Stopped,
                    turn: TurnState::Unknown,
                    source: TurnSource::None,
                    exit_code: None,
                    turn_id: None,
                    request_id: None,
                    last_turn_outcome: None,
                    activity: None,
                },
                repos: Vec::new(),
                commands: Vec::new(),
                forwards: Vec::new(),
                archived: false,
                agent_session_id: None,
                parent_session_id: None,
                role: None,
                created_at: chrono::Utc::now().to_rfc3339(),
            })
            .await
            .unwrap();

        let bare_node = NodeRef::RemoteDaemon {
            endpoint: "http://127.0.0.1:49991".into(),
        };
        let bare_sid = Uuid::new_v4().to_string();
        state
            .upsert_session(&SessionSummary {
                id: bare_sid.clone(),
                project_id: project.id.clone(),
                title: "Bare HTTP Node".into(),
                workload: SessionWorkload::Shell,
                capabilities: SessionCapabilities::for_target(&bare_node, None),
                node: bare_node.clone(),
                forward_ssh_host: None,
                root_path: "/workspace".into(),
                preset_id: Some("shell".into()),
                command: "sh".into(),
                args: Vec::new(),
                cwd: "/workspace".into(),
                facts: SessionFacts {
                    generation: "g-bare".into(),
                    seq: 0,
                    process: ProcessState::Stopped,
                    turn: TurnState::Unknown,
                    source: TurnSource::None,
                    exit_code: None,
                    turn_id: None,
                    request_id: None,
                    last_turn_outcome: None,
                    activity: None,
                },
                repos: Vec::new(),
                commands: Vec::new(),
                forwards: Vec::new(),
                archived: false,
                agent_session_id: None,
                parent_session_id: None,
                role: None,
                created_at: chrono::Utc::now().to_rfc3339(),
            })
            .await
            .unwrap();

        let tunneled_sid = Uuid::new_v4().to_string();
        state
            .upsert_session(&SessionSummary {
                id: tunneled_sid.clone(),
                project_id: project.id.clone(),
                title: "HTTP Node + SSH Forward Host".into(),
                workload: SessionWorkload::Shell,
                capabilities: SessionCapabilities::for_target(&bare_node, Some("bastion")),
                node: bare_node,
                forward_ssh_host: Some("bastion".into()),
                root_path: "/workspace".into(),
                preset_id: Some("shell".into()),
                command: "sh".into(),
                args: Vec::new(),
                cwd: "/workspace".into(),
                facts: SessionFacts {
                    generation: "g-tun".into(),
                    seq: 0,
                    process: ProcessState::Stopped,
                    turn: TurnState::Unknown,
                    source: TurnSource::None,
                    exit_code: None,
                    turn_id: None,
                    request_id: None,
                    last_turn_outcome: None,
                    activity: None,
                },
                repos: Vec::new(),
                commands: Vec::new(),
                forwards: Vec::new(),
                archived: false,
                agent_session_id: None,
                parent_session_id: None,
                role: None,
                created_at: chrono::Utc::now().to_rfc3339(),
            })
            .await
            .unwrap();

        let app = build_router(state.clone());

        // 1. /api/fonts is deleted (404)
        let res = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/api/fonts")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::NOT_FOUND);

        // 2. Local plain dir returns 200 { repos: [] } for /git/status, and 501 for /forwards
        let git_resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri(format!("/api/sessions/{local_sid}/git/status"))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(git_resp.status(), StatusCode::OK);
        let git_bytes = to_bytes(git_resp.into_body(), 16 * 1024).await.unwrap();
        let git_json: serde_json::Value = serde_json::from_slice(&git_bytes).unwrap();
        assert_eq!(git_json["repos"], serde_json::json!([]));

        for sid in [&local_sid, &bare_sid] {
            let fwd_resp = app
                .clone()
                .oneshot(
                    Request::builder()
                        .uri(format!("/api/sessions/{sid}/forwards"))
                        .body(Body::empty())
                        .unwrap(),
                )
                .await
                .unwrap();
            assert_eq!(fwd_resp.status(), StatusCode::NOT_IMPLEMENTED);
            let fwd_bytes = to_bytes(fwd_resp.into_body(), 16 * 1024).await.unwrap();
            let fwd_err: ApiError = serde_json::from_slice(&fwd_bytes).unwrap();
            assert_eq!(fwd_err.code, "capability_unsupported");
        }

        // 3. RemoteDaemon with decoupled forward_ssh_host supports /forwards -> 200 []
        let fwd_ok = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri(format!("/api/sessions/{tunneled_sid}/forwards"))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(fwd_ok.status(), StatusCode::OK);
        let ok_bytes = to_bytes(fwd_ok.into_body(), 16 * 1024).await.unwrap();
        assert_eq!(
            serde_json::from_slice::<serde_json::Value>(&ok_bytes).unwrap(),
            serde_json::json!([])
        );

        state.shutdown().await;
        std::fs::remove_dir_all(&dir).ok();
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn remote_proxy_preserves_upstream_status_and_multiplexes_ws_subscribers() {
        use crate::node::{NodeRuntime, NodeServerConfig, build_node_router};

        let dir = std::env::temp_dir().join(format!("hb-proxy-mplex-{}", Uuid::new_v4()));
        let remote_root = dir.join("remote-ws");
        std::fs::create_dir_all(&remote_root).unwrap();

        let node_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let node_endpoint = format!("http://{}", node_listener.local_addr().unwrap());
        let node_runtime = NodeRuntime::open_with_config(
            dir.join("node-data"),
            node_endpoint.clone(),
            NodeServerConfig {
                auth_token: Some("node-secret".into()),
                ..Default::default()
            },
        );
        let node_app = build_node_router(node_runtime.clone());
        let node_server = tokio::spawn(async move {
            axum::serve(node_listener, node_app).await.unwrap();
        });

        let state = AppState::open_with_node_auth(
            dir.clone(),
            "http://127.0.0.1:4747".into(),
            std::collections::HashMap::new(),
            Some("node-secret".into()),
        )
        .unwrap();
        let project = state
            .register_project(RegisterProjectRequest {
                name: Some("proxy-ws".into()),
                root_path: None,
                node: None,
                forward_ssh_host: None,
            })
            .await
            .unwrap();

        let hub_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let hub_addr = hub_listener.local_addr().unwrap();
        let app = build_router(state.clone());
        let hub_server = tokio::spawn(async move {
            axum::serve(hub_listener, app.clone()).await.unwrap();
        });

        let create_res = reqwest::Client::new()
            .post(format!("http://{hub_addr}/api/sessions"))
            .json(&serde_json::json!({
                "project_id": project.id,
                "node": { "kind": "remote_daemon", "endpoint": node_endpoint },
                "root_path": remote_root.to_string_lossy(),
                "command": "/bin/sh",
                "args": ["-c", "echo MULTIPLEX_OK; sleep 3"]
            }))
            .send()
            .await
            .unwrap();
        assert_eq!(create_res.status(), StatusCode::CREATED);
        let created: SessionSummary = create_res.json().await.unwrap();

        // 1. Proxy preserves upstream 400 status (missing file), never collapsing to 502.
        let read_missing = reqwest::get(format!(
            "http://{hub_addr}/api/sessions/{}/fs/read?path=does-not-exist.txt",
            created.id
        ))
        .await
        .unwrap();
        assert_eq!(read_missing.status(), StatusCode::BAD_REQUEST);
        let err_json: ApiError = read_missing.json().await.unwrap();
        assert_eq!(err_json.code, "fs_error");

        // 2. Two independent browser WebSocket tabs subscribe to the same remote session via 1 Hub->Node WS.
        let mut ws1 = WebSocket::connect(format!("ws://{hub_addr}/ws").parse().unwrap())
            .with_options(harbor_ws_options())
            .await
            .unwrap();
        let mut ws2 = WebSocket::connect(format!("ws://{hub_addr}/ws").parse().unwrap())
            .with_options(harbor_ws_options())
            .await
            .unwrap();
        let _ = ws1.next().await;
        let _ = ws2.next().await;

        let sub_msg = serde_json::to_string(&WsClientEvent::SubscribeSession {
            session_id: created.id.clone(),
            from_offset: None,
            max_rows: None,
        })
        .unwrap();
        ws1.send(Frame::text(sub_msg.clone())).await.unwrap();
        ws2.send(Frame::text(sub_msg)).await.unwrap();

        assert_eq!(node_runtime.active_ws_count(), 1);

        let sid_bytes = Uuid::parse_str(&created.id).unwrap();
        for ws in [&mut ws1, &mut ws2] {
            let found = tokio::time::timeout(std::time::Duration::from_secs(4), async {
                let mut acc = Vec::new();
                while let Some(msg) = ws.next().await {
                    if msg.opcode() == OpCode::Binary {
                        let bin = msg.payload();
                        if bin.first() == Some(&FRAME_PTY_OUTPUT)
                            && bin.len() >= 17
                            && bin[1..17] == *sid_bytes.as_bytes()
                        {
                            acc.extend_from_slice(&bin[17..]);
                            if String::from_utf8_lossy(&acc).contains("MULTIPLEX_OK") {
                                return true;
                            }
                        }
                    }
                }
                false
            })
            .await
            .unwrap();
            assert!(
                found,
                "subscriber did not receive multiplexed remote PTY output"
            );
        }

        drop(ws1);
        drop(ws2);
        state.shutdown().await;
        node_runtime.shutdown();
        hub_server.abort();
        node_server.abort();
        std::fs::remove_dir_all(&dir).ok();
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn remote_session_lifecycle_emits_single_hub_event_after_commit_and_forwards_natural_exit()
     {
        use crate::node::{NodeRuntime, NodeServerConfig, build_node_router};

        let dir = std::env::temp_dir().join(format!("hb-remote-lifecycle-{}", Uuid::new_v4()));
        let remote_root = dir.join("remote-ws");
        std::fs::create_dir_all(&remote_root).unwrap();

        let node_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let node_endpoint = format!("http://{}", node_listener.local_addr().unwrap());
        let node_runtime = NodeRuntime::open_with_config(
            dir.join("node-data"),
            node_endpoint.clone(),
            NodeServerConfig {
                auth_token: None,
                ..Default::default()
            },
        );
        let node_app = build_node_router(node_runtime.clone());
        let node_server = tokio::spawn(async move {
            axum::serve(node_listener, node_app).await.unwrap();
        });

        let state = AppState::open(dir.clone(), "http://127.0.0.1:4747".into()).unwrap();
        let project = state
            .register_project(RegisterProjectRequest {
                name: Some("remote-life".into()),
                root_path: None,
                node: None,
                forward_ssh_host: None,
            })
            .await
            .unwrap();

        let app = build_router(state.clone());
        let client = state.nodes.client_for(&node_endpoint);
        tokio::time::timeout(std::time::Duration::from_secs(5), async {
            while !client.is_connected() {
                tokio::time::sleep(std::time::Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();
        tokio::time::sleep(std::time::Duration::from_millis(30)).await;

        let mut rx = state.events_tx.subscribe();

        let create_resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/api/sessions")
                    .header("content-type", "application/json")
                    .body(Body::from(
                        serde_json::to_vec(&serde_json::json!({
                            "project_id": project.id,
                            "node": { "kind": "remote_daemon", "endpoint": node_endpoint },
                            "root_path": remote_root.to_string_lossy(),
                            "command": "/bin/cat",
                            "args": []
                        }))
                        .unwrap(),
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(create_resp.status(), StatusCode::CREATED);
        let created: SessionSummary =
            serde_json::from_slice(&to_bytes(create_resp.into_body(), 32 * 1024).await.unwrap())
                .unwrap();
        assert_eq!(created.workload, SessionWorkload::AgentCli);
        assert!(
            state
                .get_stored_session(&created.id)
                .await
                .unwrap()
                .is_some()
        );

        tokio::time::sleep(std::time::Duration::from_millis(80)).await;
        let mut sessions_changed_count = 0usize;
        while let Ok(evt) = rx.try_recv() {
            if matches!(evt, WsServerEvent::SessionsChanged { ref project_id } if project_id == &project.id)
            {
                sessions_changed_count += 1;
            }
        }
        assert_eq!(
            sessions_changed_count, 1,
            "remote create must emit SessionsChanged once"
        );

        let stop_resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri(format!("/api/sessions/{}/stop", created.id))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(stop_resp.status(), StatusCode::OK);

        tokio::time::sleep(std::time::Duration::from_millis(80)).await;
        let mut stopped_state_events = 0usize;
        let mut stopped_list_events = 0usize;
        while let Ok(evt) = rx.try_recv() {
            match evt {
                WsServerEvent::SessionStateChanged { session_id, facts }
                    if session_id == created.id && facts.process == ProcessState::Stopped =>
                {
                    stopped_state_events += 1;
                }
                WsServerEvent::SessionsChanged { project_id } if project_id == project.id => {
                    stopped_list_events += 1;
                }
                _ => {}
            }
        }
        assert_eq!(
            stopped_state_events, 1,
            "remote stop must emit SessionStateChanged once"
        );
        assert_eq!(
            stopped_list_events, 1,
            "remote stop must emit SessionsChanged once"
        );

        let exit_resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/api/sessions")
                    .header("content-type", "application/json")
                    .body(Body::from(
                        serde_json::to_vec(&serde_json::json!({
                            "project_id": project.id,
                            "node": { "kind": "remote_daemon", "endpoint": node_endpoint },
                            "root_path": remote_root.to_string_lossy(),
                            "command": "/bin/sh",
                            "args": ["-c", "exit 5"]
                        }))
                        .unwrap(),
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(exit_resp.status(), StatusCode::CREATED);
        let short_lived: SessionSummary =
            serde_json::from_slice(&to_bytes(exit_resp.into_body(), 32 * 1024).await.unwrap())
                .unwrap();

        let exited = tokio::time::timeout(std::time::Duration::from_secs(3), async {
            loop {
                if let Ok(WsServerEvent::SessionStateChanged { session_id, facts }) =
                    rx.recv().await
                    && session_id == short_lived.id
                    && facts.process == ProcessState::Exited
                {
                    break facts;
                }
            }
        })
        .await
        .unwrap();
        assert_eq!(exited.exit_code, Some(5));

        state.shutdown().await;
        node_runtime.shutdown();
        node_server.abort();
        std::fs::remove_dir_all(&dir).ok();
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn delete_remote_session_after_hub_restart_kills_node_pty_and_preserves_row_on_failure() {
        use crate::node::{NodeRuntime, NodeServerConfig, build_node_router};

        let dir = std::env::temp_dir().join(format!("hb-remote-restart-del-{}", Uuid::new_v4()));
        let remote_root = dir.join("remote-ws");
        std::fs::create_dir_all(&remote_root).unwrap();

        let node_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let node_endpoint = format!("http://{}", node_listener.local_addr().unwrap());
        let node_runtime = NodeRuntime::open_with_config(
            dir.join("node-data"),
            node_endpoint.clone(),
            NodeServerConfig {
                auth_token: None,
                ..Default::default()
            },
        );
        let node_app = build_node_router(node_runtime.clone());
        let node_server = tokio::spawn(async move {
            axum::serve(node_listener, node_app).await.unwrap();
        });

        let state1 = AppState::open(dir.clone(), "http://127.0.0.1:4747".into()).unwrap();
        let project = state1
            .register_project(RegisterProjectRequest {
                name: Some("remote-del".into()),
                root_path: None,
                node: None,
                forward_ssh_host: None,
            })
            .await
            .unwrap();
        let app1 = build_router(state1.clone());

        let mut created_ids = Vec::new();
        for title in ["Remote 1", "Remote 2"] {
            let create_resp = app1
                .clone()
                .oneshot(
                    Request::builder()
                        .method("POST")
                        .uri("/api/sessions")
                        .header("content-type", "application/json")
                        .body(Body::from(
                            serde_json::to_vec(&serde_json::json!({
                                "project_id": project.id,
                                "node": { "kind": "remote_daemon", "endpoint": node_endpoint },
                                "root_path": remote_root.to_string_lossy(),
                                "command": "/bin/cat",
                                "args": [],
                                "title": title
                            }))
                            .unwrap(),
                        ))
                        .unwrap(),
                )
                .await
                .unwrap();
            assert_eq!(create_resp.status(), StatusCode::CREATED);
            let created: SessionSummary = serde_json::from_slice(
                &to_bytes(create_resp.into_body(), 32 * 1024).await.unwrap(),
            )
            .unwrap();
            created_ids.push(created.id);
        }
        assert_eq!(node_runtime.core.pty.list_sessions(None).len(), 2);

        state1.shutdown().await;
        drop(app1);
        drop(state1);

        let state2 = AppState::open(dir.clone(), "http://127.0.0.1:4747".into()).unwrap();
        let app2 = build_router(state2.clone());
        let first_id = &created_ids[0];
        let del_resp = app2
            .clone()
            .oneshot(
                Request::builder()
                    .method("DELETE")
                    .uri(format!("/api/sessions/{first_id}"))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(del_resp.status(), StatusCode::NO_CONTENT);
        assert!(state2.get_stored_session(first_id).await.unwrap().is_none());

        let remaining_on_node: Vec<SessionSummary> =
            reqwest::get(format!("{node_endpoint}/node/sessions"))
                .await
                .unwrap()
                .json()
                .await
                .unwrap();
        assert_eq!(remaining_on_node.len(), 1);
        assert_eq!(remaining_on_node[0].id, created_ids[1]);

        state2.shutdown().await;
        drop(app2);
        drop(state2);

        node_server.abort();
        node_runtime.shutdown();
        let state3 = AppState::open(dir.clone(), "http://127.0.0.1:4747".into()).unwrap();
        let app3 = build_router(state3.clone());
        let second_id = &created_ids[1];
        let fail_del = app3
            .clone()
            .oneshot(
                Request::builder()
                    .method("DELETE")
                    .uri(format!("/api/sessions/{second_id}"))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(fail_del.status(), StatusCode::BAD_GATEWAY);
        assert!(
            state3
                .get_stored_session(second_id)
                .await
                .unwrap()
                .is_some(),
            "local session row must remain when owner Node cannot be reached"
        );

        state3.shutdown().await;
        std::fs::remove_dir_all(&dir).ok();
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn remote_spawn_compensates_if_sqlite_insert_fails() {
        use crate::node::{NodeRuntime, NodeServerConfig, build_node_router};

        let dir = std::env::temp_dir().join(format!("hb-compensate-{}", Uuid::new_v4()));
        let remote_root = dir.join("remote-ws");
        std::fs::create_dir_all(&remote_root).unwrap();

        let node_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let node_endpoint = format!("http://{}", node_listener.local_addr().unwrap());
        let node_runtime = NodeRuntime::open_with_config(
            dir.join("node-data"),
            node_endpoint.clone(),
            NodeServerConfig {
                auth_token: None,
                ..Default::default()
            },
        );
        let node_app = build_node_router(node_runtime.clone());
        let node_server = tokio::spawn(async move {
            axum::serve(node_listener, node_app).await.unwrap();
        });

        let state = AppState::open(dir.clone(), "http://127.0.0.1:4747".into()).unwrap();
        let project = state
            .register_project(RegisterProjectRequest {
                name: Some("race-proj".into()),
                root_path: Some(remote_root.to_string_lossy().into_owned()),
                node: Some(NodeRef::RemoteDaemon {
                    endpoint: node_endpoint.clone(),
                }),
                forward_ssh_host: Some("bastion".into()),
            })
            .await
            .unwrap();

        // Simulate concurrent project deletion before upsert_session runs.
        assert!(state.delete_project(&project.id).await.unwrap());

        let req = harbor_protocol::CreateSessionRequest {
            project_id: project.id.clone(),
            node: Some(NodeRef::RemoteDaemon {
                endpoint: node_endpoint.clone(),
            }),
            forward_ssh_host: None,
            root_path: Some(remote_root.to_string_lossy().into_owned()),
            preset_id: Some("shell".into()),
            command: None,
            args: None,
            cwd_rel: None,
            title: Some("Race".into()),
            commands: Vec::new(),
            forwards: Vec::new(),
            parent_session_id: None,
            role: None,
            cols: Some(80),
            rows: Some(24),
        };
        let res =
            crate::routes::sessions::spawn_resolved_session(&state, &project, None, req).await;
        assert!(res.is_err(), "FK violation must reject session persistence");
        let (status, err) = res.unwrap_err();
        assert_eq!(status, StatusCode::INTERNAL_SERVER_ERROR);
        assert_eq!(err.0.code, "db_error");

        // Compensating cleanup must leave 0 live sessions on the Node and 0 stored sessions on Hub.
        let remote_sessions: Vec<SessionSummary> =
            reqwest::get(format!("{node_endpoint}/node/sessions"))
                .await
                .unwrap()
                .json()
                .await
                .unwrap();
        assert!(
            remote_sessions.is_empty(),
            "remote PTY must be killed by compensating cleanup when DB insert fails"
        );
        assert!(state.list_stored_sessions(None).await.unwrap().is_empty());

        node_server.abort();
        node_runtime.shutdown();
        state.shutdown().await;
        std::fs::remove_dir_all(&dir).ok();
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn forward_ssh_host_explicit_empty_is_never_backfilled_and_stays_consistent() {
        use crate::node::{NodeRuntime, NodeServerConfig, build_node_router};

        let dir = std::env::temp_dir().join(format!("hb-fwd-host-clear-{}", Uuid::new_v4()));
        let remote_root = dir.join("remote-ws");
        std::fs::create_dir_all(&remote_root).unwrap();

        let node_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let node_endpoint = format!("http://{}", node_listener.local_addr().unwrap());
        let node_runtime = NodeRuntime::open_with_config(
            dir.join("node-data"),
            node_endpoint.clone(),
            NodeServerConfig {
                auth_token: None,
                ..Default::default()
            },
        );
        let node_app = build_node_router(node_runtime.clone());
        let node_server = tokio::spawn(async move {
            axum::serve(node_listener, node_app).await.unwrap();
        });

        let state = AppState::open(dir.clone(), "http://127.0.0.1:4747".into()).unwrap();
        let project = state
            .register_project(RegisterProjectRequest {
                name: Some("fwd-clear".into()),
                root_path: Some(remote_root.to_string_lossy().into_owned()),
                node: Some(NodeRef::RemoteDaemon {
                    endpoint: node_endpoint.clone(),
                }),
                forward_ssh_host: Some("bastion-loc".into()),
            })
            .await
            .unwrap();

        let app = build_router(state.clone());
        // Explicit empty forward_ssh_host clears inheritance from project location.
        let create_resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/api/sessions")
                    .header("content-type", "application/json")
                    .body(Body::from(
                        serde_json::json!({
                            "project_id": project.id,
                            "node": { "kind": "remote_daemon", "endpoint": node_endpoint },
                            "forward_ssh_host": "",
                            "root_path": remote_root.to_string_lossy(),
                            "preset_id": "shell"
                        })
                        .to_string(),
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(create_resp.status(), StatusCode::CREATED);
        let created: SessionSummary =
            serde_json::from_slice(&to_bytes(create_resp.into_body(), 16 * 1024).await.unwrap())
                .unwrap();
        assert_eq!(created.forward_ssh_host, None);
        assert!(!created.capabilities.forwards);

        // Listing sessions must not backfill from project_locations.forward_ssh_host.
        let list_resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri(format!("/api/sessions?project_id={}", project.id))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(list_resp.status(), StatusCode::OK);
        let listed: Vec<SessionSummary> =
            serde_json::from_slice(&to_bytes(list_resp.into_body(), 32 * 1024).await.unwrap())
                .unwrap();
        let found = listed.iter().find(|s| s.id == created.id).unwrap();
        assert_eq!(found.forward_ssh_host, None);
        assert!(!found.capabilities.forwards);

        // Restart preserves explicit empty forward_ssh_host as None.
        let restart_resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri(format!("/api/sessions/{}/restart", created.id))
                    .header("content-type", "application/json")
                    .body(Body::from("{}"))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(restart_resp.status(), StatusCode::OK);
        let restarted: SessionSummary =
            serde_json::from_slice(&to_bytes(restart_resp.into_body(), 16 * 1024).await.unwrap())
                .unwrap();
        assert_eq!(restarted.forward_ssh_host, None);
        assert!(!restarted.capabilities.forwards);

        // /forwards route consistently returns 501.
        let fwd_resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri(format!("/api/sessions/{}/forwards", created.id))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(fwd_resp.status(), StatusCode::NOT_IMPLEMENTED);

        node_server.abort();
        node_runtime.shutdown();
        state.shutdown().await;
        std::fs::remove_dir_all(&dir).ok();
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn session_tail_and_strict_agent_hook_work_locally_and_across_remote_nodes() {
        use crate::node::{NodeRuntime, NodeServerConfig, build_node_router};

        let dir = std::env::temp_dir().join(format!("hb-tail-hook-{}", Uuid::new_v4()));
        let local_root = dir.join("local-ws");
        let remote_root = dir.join("remote-ws");
        std::fs::create_dir_all(&local_root).unwrap();
        std::fs::create_dir_all(&remote_root).unwrap();

        let node_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let node_endpoint = format!("http://{}", node_listener.local_addr().unwrap());
        let node_runtime = NodeRuntime::open_with_config(
            dir.join("node-data"),
            node_endpoint.clone(),
            NodeServerConfig {
                auth_token: None,
                ..Default::default()
            },
        );
        let node_app = build_node_router(node_runtime.clone());
        let node_server = tokio::spawn(async move {
            axum::serve(node_listener, node_app).await.unwrap();
        });

        let state = AppState::open(dir.clone(), "http://127.0.0.1:4747".into()).unwrap();
        let project = state
            .register_project(RegisterProjectRequest {
                name: Some("tail-hook".into()),
                root_path: None,
                node: None,
                forward_ssh_host: None,
            })
            .await
            .unwrap();
        let app = build_router(state.clone());

        let create_sess = |body: serde_json::Value| {
            let app = app.clone();
            async move {
                let res = app
                    .oneshot(
                        Request::builder()
                            .method("POST")
                            .uri("/api/sessions")
                            .header("content-type", "application/json")
                            .body(Body::from(body.to_string()))
                            .unwrap(),
                    )
                    .await
                    .unwrap();
                assert_eq!(res.status(), StatusCode::CREATED);
                serde_json::from_slice::<SessionSummary>(
                    &to_bytes(res.into_body(), 32 * 1024).await.unwrap(),
                )
                .unwrap()
            }
        };

        let local = create_sess(serde_json::json!({
            "project_id": project.id,
            "node": { "kind": "local" },
            "root_path": local_root.to_string_lossy(),
            "command": "/bin/sh",
            "args": ["-c", "printf '\\033[32mLOCAL_TAIL_OK\\033[0m\\n'; sleep 5"],
            "parent_session_id": "parent-1",
            "role": "worker"
        }))
        .await;
        assert_eq!(local.parent_session_id.as_deref(), Some("parent-1"));
        assert_eq!(local.role.as_deref(), Some("worker"));

        let remote = create_sess(serde_json::json!({
            "project_id": project.id,
            "node": { "kind": "remote_daemon", "endpoint": node_endpoint },
            "root_path": remote_root.to_string_lossy(),
            "command": "/bin/sh",
            "args": ["-c", "printf '\\033[36mREMOTE_TAIL_OK\\033[0m\\n'; sleep 5"],
            "parent_session_id": local.id,
            "role": "subagent"
        }))
        .await;
        assert_eq!(remote.parent_session_id.as_deref(), Some(local.id.as_str()));
        assert_eq!(remote.role.as_deref(), Some("subagent"));

        // Wait briefly for initial scrollback on both PTYs.
        tokio::time::sleep(std::time::Duration::from_millis(250)).await;

        let local_raw: harbor_protocol::SessionTailResponse = serde_json::from_slice(
            &to_bytes(
                app.clone()
                    .oneshot(
                        Request::builder()
                            .uri(format!("/api/sessions/{}/tail?max_bytes=4096", local.id))
                            .body(Body::empty())
                            .unwrap(),
                    )
                    .await
                    .unwrap()
                    .into_body(),
                32 * 1024,
            )
            .await
            .unwrap(),
        )
        .unwrap();
        assert!(!local_raw.stripped_ansi);
        assert!(local_raw.content.contains("LOCAL_TAIL_OK"));

        let remote_clean: harbor_protocol::SessionTailResponse = serde_json::from_slice(
            &to_bytes(
                app.clone()
                    .oneshot(
                        Request::builder()
                            .uri(format!(
                                "/api/sessions/{}/tail?max_bytes=4096&strip_ansi=true",
                                remote.id
                            ))
                            .body(Body::empty())
                            .unwrap(),
                    )
                    .await
                    .unwrap()
                    .into_body(),
                32 * 1024,
            )
            .await
            .unwrap(),
        )
        .unwrap();
        assert!(remote_clean.stripped_ansi);
        assert!(remote_clean.content.contains("REMOTE_TAIL_OK"));
        assert!(!remote_clean.content.contains("\x1b[36m"));

        // Strict hook rejects empty generation (400) and accepts TurnState::NeedsInput directly.
        let empty_gen = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/api/hooks/agent")
                    .header("content-type", "application/json")
                    .body(Body::from(
                        serde_json::json!({
                            "session_id": local.id,
                            "generation": "",
                            "state": "needs_input"
                        })
                        .to_string(),
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(empty_gen.status(), StatusCode::BAD_REQUEST);

        let needs_input_res = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/api/hooks/agent")
                    .header("content-type", "application/json")
                    .body(Body::from(
                        serde_json::json!({
                            "session_id": remote.id,
                            "generation": remote.facts.generation,
                            "state": "needs_input",
                            "message": "Clarify target branch"
                        })
                        .to_string(),
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(needs_input_res.status(), StatusCode::NO_CONTENT);

        let updated_sessions: Vec<SessionSummary> = serde_json::from_slice(
            &to_bytes(
                app.oneshot(
                    Request::builder()
                        .uri(format!("/api/sessions?project_id={}", project.id))
                        .body(Body::empty())
                        .unwrap(),
                )
                .await
                .unwrap()
                .into_body(),
                32 * 1024,
            )
            .await
            .unwrap(),
        )
        .unwrap();
        let updated_remote = updated_sessions.iter().find(|s| s.id == remote.id).unwrap();
        assert_eq!(updated_remote.facts.turn, TurnState::NeedsInput);

        node_server.abort();
        node_runtime.shutdown();
        state.shutdown().await;
        std::fs::remove_dir_all(&dir).ok();
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn create_session_honors_explicit_node_without_root_path_and_rejects_missing_location() {
        use crate::node::{NodeRuntime, NodeServerConfig, build_node_router};

        let dir = std::env::temp_dir().join(format!("hb-node-loc-{}", Uuid::new_v4()));
        let local_root = dir.join("local-ws");
        let remote_root = dir.join("remote-ws");
        std::fs::create_dir_all(&local_root).unwrap();
        std::fs::create_dir_all(&remote_root).unwrap();

        let node_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let node_endpoint = format!("http://{}", node_listener.local_addr().unwrap());
        let node_runtime = NodeRuntime::open_with_config(
            dir.join("node-data"),
            node_endpoint.clone(),
            NodeServerConfig {
                auth_token: None,
                ..Default::default()
            },
        );
        let node_app = build_node_router(node_runtime.clone());
        let node_server = tokio::spawn(async move {
            axum::serve(node_listener, node_app).await.unwrap();
        });

        let state = AppState::open(dir.clone(), "http://127.0.0.1:4747".into()).unwrap();
        let project = state
            .register_project(RegisterProjectRequest {
                name: Some("multi-loc".into()),
                root_path: Some(local_root.to_string_lossy().into_owned()),
                node: Some(NodeRef::Local),
                forward_ssh_host: None,
            })
            .await
            .unwrap();
        state
            .record_project_location(
                &project.id,
                "remote-ws",
                &NodeRef::RemoteDaemon {
                    endpoint: node_endpoint.clone(),
                },
                &remote_root.to_string_lossy(),
                None,
                &[],
                &[],
            )
            .await;

        let client = state.nodes.client_for(&node_endpoint);
        tokio::time::timeout(std::time::Duration::from_secs(5), async {
            while !client.is_connected() {
                tokio::time::sleep(std::time::Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();

        let app = build_router(state.clone());

        // Omit root_path while targeting RemoteDaemon -> must resolve RemoteDaemon location, NOT Local[0].
        let remote_res = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/api/sessions")
                    .header("content-type", "application/json")
                    .body(Body::from(
                        serde_json::json!({
                            "project_id": project.id,
                            "node": { "kind": "remote_daemon", "endpoint": format!("{node_endpoint}/") },
                            "command": "/bin/cat",
                            "args": []
                        })
                        .to_string(),
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(remote_res.status(), StatusCode::CREATED);
        let remote_sess: SessionSummary =
            serde_json::from_slice(&to_bytes(remote_res.into_body(), 32 * 1024).await.unwrap())
                .unwrap();
        assert_eq!(
            remote_sess.node,
            NodeRef::RemoteDaemon {
                endpoint: node_endpoint.clone()
            }
        );
        assert_eq!(remote_sess.root_path, remote_root.to_string_lossy());

        // Omit root_path while targeting an unregistered SSH host -> 400 missing_location, 0 created.
        let missing_res = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/api/sessions")
                    .header("content-type", "application/json")
                    .body(Body::from(
                        serde_json::json!({
                            "project_id": project.id,
                            "node": { "kind": "ssh", "ssh_host": "nonexistent-ssh" },
                            "command": "/bin/cat",
                            "args": []
                        })
                        .to_string(),
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(missing_res.status(), StatusCode::BAD_REQUEST);
        let err: ApiError =
            serde_json::from_slice(&to_bytes(missing_res.into_body(), 16 * 1024).await.unwrap())
                .unwrap();
        assert_eq!(err.code, "missing_location");
        assert_eq!(state.local_core.pty.list_sessions(None).len(), 0);
        assert_eq!(node_runtime.core.pty.list_sessions(None).len(), 1);

        node_server.abort();
        node_runtime.shutdown();
        state.shutdown().await;
        std::fs::remove_dir_all(&dir).ok();
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn remote_first_subscribe_forwards_true_node_pty_sync_boundary_and_live_io() {
        use crate::node::{NodeRuntime, NodeServerConfig, build_node_router};
        use futures_util::{SinkExt, StreamExt};
        use harbor_protocol::{
            FRAME_PTY_INPUT, FRAME_PTY_OUTPUT, SessionTailResponse, WsClientEvent,
        };

        let dir = std::env::temp_dir().join(format!("hb-remote-sync-{}", Uuid::new_v4()));
        let remote_root = dir.join("remote-ws");
        std::fs::create_dir_all(&remote_root).unwrap();

        let node_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let node_endpoint = format!("http://{}", node_listener.local_addr().unwrap());
        let node_runtime = NodeRuntime::open_with_config(
            dir.join("node-data"),
            node_endpoint.clone(),
            NodeServerConfig {
                auth_token: None,
                ..Default::default()
            },
        );
        let node_app = build_node_router(node_runtime.clone());
        let node_server = tokio::spawn(async move {
            axum::serve(node_listener, node_app).await.unwrap();
        });

        let state = AppState::open(dir.clone(), "http://127.0.0.1:4747".into()).unwrap();
        let project = state
            .register_project(RegisterProjectRequest {
                name: Some("remote-sync".into()),
                root_path: None,
                node: None,
                forward_ssh_host: None,
            })
            .await
            .unwrap();

        let hub_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let hub_addr = hub_listener.local_addr().unwrap();
        let app = build_router(state.clone());
        let hub_server = tokio::spawn(async move {
            axum::serve(hub_listener, app).await.unwrap();
        });

        let create_res = reqwest::Client::new()
            .post(format!("http://{hub_addr}/api/sessions"))
            .json(&serde_json::json!({
                "project_id": project.id,
                "node": { "kind": "remote_daemon", "endpoint": node_endpoint },
                "root_path": remote_root.to_string_lossy(),
                "command": "/bin/sh",
                "args": ["-c", "printf 'HIST_LINE_1\\n'; while IFS= read -r line; do printf 'LIVE:%s\\n' \"$line\"; done"]
            }))
            .send()
            .await
            .unwrap();
        assert_eq!(create_res.status(), StatusCode::CREATED);
        let created: SessionSummary = create_res.json().await.unwrap();
        let sid_uuid = Uuid::parse_str(&created.id).unwrap();

        // Confirm Node already produced history while Hub cache has never subscribed yet.
        tokio::time::timeout(std::time::Duration::from_secs(4), async {
            loop {
                let tail: SessionTailResponse = reqwest::get(format!(
                    "{node_endpoint}/node/sessions/{}/tail?raw=true",
                    created.id
                ))
                .await
                .unwrap()
                .json()
                .await
                .unwrap();
                if tail.content.contains("HIST_LINE_1") {
                    break;
                }
                tokio::time::sleep(std::time::Duration::from_millis(20)).await;
            }
        })
        .await
        .unwrap();

        // First subscribe over Hub WS must receive PtySync BEFORE HIST_LINE_1 binary frames.
        let mut ws1 = WebSocket::connect(format!("ws://{hub_addr}/ws").parse().unwrap())
            .with_options(harbor_ws_options())
            .await
            .unwrap();
        let _ = ws1.next().await;
        ws1.send(Frame::text(
            serde_json::to_string(&WsClientEvent::SubscribeSession {
                session_id: created.id.clone(),
                from_offset: None,
                max_rows: None,
            })
            .unwrap(),
        ))
        .await
        .unwrap();

        let (first_sync_end, seen_hist_in_ws1) =
            tokio::time::timeout(std::time::Duration::from_secs(4), async {
                let mut sync_info: Option<(PtySyncKind, u64, u64)> = None;
                let mut buf = Vec::new();
                while let Some(msg) = ws1.next().await {
                    match msg.opcode() {
                        OpCode::Text => {
                            if let Ok(WsServerEvent::PtySync {
                                session_id,
                                kind,
                                start_offset,
                                end_offset,
                                ..
                            }) = serde_json::from_str::<WsServerEvent>(msg.as_str())
                                && session_id == created.id
                            {
                                assert!(
                                    buf.is_empty(),
                                    "PtySync must arrive BEFORE snapshot binary bytes"
                                );
                                sync_info = Some((kind, start_offset, end_offset));
                            }
                        }
                        OpCode::Binary
                            if msg.payload().first() == Some(&FRAME_PTY_OUTPUT)
                                && msg.payload().len() >= 17
                                && msg.payload()[1..17] == *sid_uuid.as_bytes() =>
                        {
                            buf.extend_from_slice(&msg.payload()[17..]);
                            if let Some((_kind, _s, e)) = sync_info
                                && String::from_utf8_lossy(&buf).contains("HIST_LINE_1")
                            {
                                assert!(
                                    e >= 12,
                                    "expected non-zero Node snapshot end_offset, got {e}"
                                );
                                return (e, buf);
                            }
                        }
                        _ => {}
                    }
                }
                panic!("ws1 closed before receiving PtySync and history");
            })
            .await
            .unwrap();
        assert!(!seen_hist_in_ws1.is_empty());

        // Remote /api/sessions/{id}/history returns full plain-text history.
        let hist_res: SessionHistoryResponse = reqwest::get(format!(
            "http://{hub_addr}/api/sessions/{}/history",
            created.id
        ))
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
        assert!(hist_res.content.contains("HIST_LINE_1"));

        // Live bytes after snapshot succeed cleanly.
        let mut live_in = Vec::with_capacity(17 + 6);
        live_in.push(FRAME_PTY_INPUT);
        live_in.extend_from_slice(sid_uuid.as_bytes());
        live_in.extend_from_slice(b"ping1\n");
        ws1.send(Frame::binary(live_in)).await.unwrap();
        let got_live1 = tokio::time::timeout(std::time::Duration::from_secs(4), async {
            let mut acc = Vec::new();
            while let Some(msg) = ws1.next().await {
                if msg.opcode() == OpCode::Binary {
                    let bin = msg.payload();
                    if bin.first() == Some(&FRAME_PTY_OUTPUT)
                        && bin.len() >= 17
                        && bin[1..17] == *sid_uuid.as_bytes()
                    {
                        acc.extend_from_slice(&bin[17..]);
                        if String::from_utf8_lossy(&acc).contains("LIVE:ping1") {
                            return true;
                        }
                    }
                }
            }
            false
        })
        .await
        .unwrap();
        assert!(got_live1);

        // Drop ws1 so Hub unsubscribes and Hub cache is cleared, then reconnect with ws2.
        drop(ws1);
        tokio::time::sleep(std::time::Duration::from_millis(80)).await;

        let mut ws2 = WebSocket::connect(format!("ws://{hub_addr}/ws").parse().unwrap())
            .with_options(harbor_ws_options())
            .await
            .unwrap();
        let _ = ws2.next().await;
        ws2.send(Frame::text(
            serde_json::to_string(&WsClientEvent::SubscribeSession {
                session_id: created.id.clone(),
                from_offset: None,
                max_rows: None,
            })
            .unwrap(),
        ))
        .await
        .unwrap();

        tokio::time::timeout(std::time::Duration::from_secs(4), async {
            let mut sync_info: Option<(PtySyncKind, u64, u64, bool)> = None;
            let mut buf = Vec::new();
            while let Some(msg) = ws2.next().await {
                match msg.opcode() {
                    OpCode::Text => {
                        if let Ok(WsServerEvent::PtySync {
                            session_id,
                            kind,
                            start_offset,
                            end_offset,
                            reset,
                            ..
                        }) = serde_json::from_str::<WsServerEvent>(msg.as_str())
                            && session_id == created.id
                        {
                            assert!(buf.is_empty(), "second PtySync must arrive BEFORE snapshot");
                            sync_info = Some((kind, start_offset, end_offset, reset));
                        }
                    }
                    OpCode::Binary
                        if msg.payload().first() == Some(&FRAME_PTY_OUTPUT)
                            && msg.payload().len() >= 17
                            && msg.payload()[1..17] == *sid_uuid.as_bytes() =>
                    {
                        buf.extend_from_slice(&msg.payload()[17..]);
                        if let Some((kind, _s, e, reset)) = sync_info
                            && String::from_utf8_lossy(&buf).contains("LIVE:ping1")
                        {
                            assert!(e > first_sync_end);
                            assert_eq!(kind, PtySyncKind::Snapshot);
                            assert!(reset, "cold re-attach must deliver a VT snapshot reset");
                            return;
                        }
                    }
                    _ => {}
                }
            }
            panic!("ws2 closed before receiving PtySync and history");
        })
        .await
        .unwrap();

        hub_server.abort();
        node_server.abort();
        node_runtime.shutdown();
        state.shutdown().await;
        std::fs::remove_dir_all(&dir).ok();
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn paste_route_returns_error_when_local_pty_is_closed() {
        let dir = std::env::temp_dir().join(format!("hb-paste-closed-{}", Uuid::new_v4()));
        let ws = dir.join("ws");
        std::fs::create_dir_all(&ws).unwrap();
        let state = AppState::open(dir.clone(), "http://127.0.0.1:4747".into()).unwrap();
        let project = state
            .register_project(RegisterProjectRequest {
                name: Some("paste-closed".into()),
                root_path: Some(ws.to_string_lossy().into_owned()),
                node: Some(NodeRef::Local),
                forward_ssh_host: None,
            })
            .await
            .unwrap();

        let mut rx = state.events_tx.subscribe();
        let app = build_router(state.clone());
        let create_res = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/api/sessions")
                    .header("content-type", "application/json")
                    .body(Body::from(
                        serde_json::json!({
                            "project_id": project.id,
                            "command": "/bin/sh",
                            "args": ["-c", "exit 0"]
                        })
                        .to_string(),
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(create_res.status(), StatusCode::CREATED);
        let created: SessionSummary =
            serde_json::from_slice(&to_bytes(create_res.into_body(), 32 * 1024).await.unwrap())
                .unwrap();

        tokio::time::timeout(std::time::Duration::from_secs(3), async {
            loop {
                if let Ok(WsServerEvent::SessionStateChanged { session_id, facts }) =
                    rx.recv().await
                    && session_id == created.id
                    && facts.process == ProcessState::Exited
                {
                    break;
                }
            }
        })
        .await
        .unwrap();

        let paste_res = app
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri(format!("/api/sessions/{}/paste", created.id))
                    .header("content-type", "application/json")
                    .body(Body::from(
                        serde_json::json!({ "text": "hello", "submit": true }).to_string(),
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(paste_res.status(), StatusCode::BAD_REQUEST);
        let err: ApiError =
            serde_json::from_slice(&to_bytes(paste_res.into_body(), 16 * 1024).await.unwrap())
                .unwrap();
        assert_eq!(err.code, "pty_write_error");

        state.shutdown().await;
        std::fs::remove_dir_all(&dir).ok();
    }

    #[tokio::test]
    async fn rejects_malicious_ssh_targets_and_untrusted_origins() {
        use crate::node::{NodeRuntime, NodeServerConfig, build_node_router};

        let dir = std::env::temp_dir().join(format!("hb-sec-guards-{}", Uuid::new_v4()));
        let ws = dir.join("ws");
        std::fs::create_dir_all(&ws).unwrap();

        let state = AppState::open(dir.clone(), "http://127.0.0.1:4747".into()).unwrap();
        let app = build_router(state.clone());

        // 1. Register project with option-injecting ssh_host / forward_ssh_host fails with 400.
        let bad_proj = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/api/projects")
                    .header("content-type", "application/json")
                    .body(Body::from(
                        serde_json::json!({
                            "name": "evil",
                            "root_path": "/tmp/ws",
                            "node": { "kind": "ssh", "ssh_host": "-oProxyCommand=id" }
                        })
                        .to_string(),
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(bad_proj.status(), StatusCode::BAD_REQUEST);

        let bad_fwd_proj = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/api/projects")
                    .header("content-type", "application/json")
                    .body(Body::from(
                        serde_json::json!({
                            "name": "evil-fwd",
                            "root_path": "/tmp/ws",
                            "node": { "kind": "remote_daemon", "endpoint": "http://127.0.0.1:49999" },
                            "forward_ssh_host": "-oProxyCommand=id"
                        })
                        .to_string(),
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(bad_fwd_proj.status(), StatusCode::BAD_REQUEST);

        let proj = state
            .register_project(RegisterProjectRequest {
                name: Some("safe-proj".into()),
                root_path: Some(ws.to_string_lossy().into_owned()),
                node: Some(NodeRef::Local),
                forward_ssh_host: None,
            })
            .await
            .unwrap();

        let bad_sess = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/api/sessions")
                    .header("content-type", "application/json")
                    .body(Body::from(
                        serde_json::json!({
                            "project_id": proj.id,
                            "node": { "kind": "ssh", "ssh_host": "-F/tmp/evil" },
                            "root_path": "/tmp/ws"
                        })
                        .to_string(),
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(bad_sess.status(), StatusCode::BAD_REQUEST);

        // 2. Untrusted Origin receives 403 without ACAO header on REST and WS routes.
        for (method, uri) in [
            ("POST", "/api/projects"),
            ("GET", "/ws"),
            ("OPTIONS", "/api/projects"),
        ] {
            for bad_origin in ["https://evil.example", "http://127.0.0.1.evil.example"] {
                let res = app
                    .clone()
                    .oneshot(
                        Request::builder()
                            .method(method)
                            .uri(uri)
                            .header("origin", bad_origin)
                            .body(Body::empty())
                            .unwrap(),
                    )
                    .await
                    .unwrap();
                assert_eq!(
                    res.status(),
                    StatusCode::FORBIDDEN,
                    "expected 403 for {method} {uri} origin={bad_origin}"
                );
                assert!(res.headers().get("access-control-allow-origin").is_none());
            }
        }

        // 3. Trusted loopback, Electron file:// ('null'), and origin-less CLI requests succeed.
        for allowed in [Some("http://127.0.0.1:5173"), Some("null"), None] {
            let mut builder = Request::builder().method("GET").uri("/api/health");
            if let Some(org) = allowed {
                builder = builder.header("origin", org);
            }
            let res = app
                .clone()
                .oneshot(builder.body(Body::empty()).unwrap())
                .await
                .unwrap();
            assert_eq!(res.status(), StatusCode::OK);
            if let Some(org) = allowed {
                assert_eq!(
                    res.headers()
                        .get("access-control-allow-origin")
                        .and_then(|v| v.to_str().ok()),
                    Some(org)
                );
            }
        }

        // 4. Node router also denies browser origins by default while allowing direct Hub/no-Origin calls.
        let node_runtime = NodeRuntime::open_with_config(
            dir.join("node-data"),
            "http://127.0.0.1:4748".into(),
            NodeServerConfig::default(),
        );
        let node_app = build_node_router(node_runtime.clone());
        let node_evil = node_app
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/node/health")
                    .header("origin", "https://evil.example")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(node_evil.status(), StatusCode::FORBIDDEN);
        let node_ok = node_app
            .oneshot(
                Request::builder()
                    .uri("/node/health")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(node_ok.status(), StatusCode::OK);

        node_runtime.shutdown();
        state.shutdown().await;
        std::fs::remove_dir_all(&dir).ok();
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn agent_hook_persists_agent_session_id_into_sqlite() {
        let dir = std::env::temp_dir().join(format!("hb-hook-agent-sid-{}", Uuid::new_v4()));
        let ws = dir.join("ws");
        std::fs::create_dir_all(&ws).unwrap();
        let state = AppState::open(dir.clone(), "http://127.0.0.1:4747".into()).unwrap();
        let project = state
            .register_project(RegisterProjectRequest {
                name: Some("hook-sid".into()),
                root_path: Some(ws.to_string_lossy().into_owned()),
                node: Some(NodeRef::Local),
                forward_ssh_host: None,
            })
            .await
            .unwrap();

        let app = build_router(state.clone());
        let create_res = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/api/sessions")
                    .header("content-type", "application/json")
                    .body(Body::from(
                        serde_json::json!({
                            "project_id": project.id,
                            "command": "/bin/sh",
                            "args": ["-c", "sleep 5"]
                        })
                        .to_string(),
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(create_res.status(), StatusCode::CREATED);
        let body = to_bytes(create_res.into_body(), usize::MAX).await.unwrap();
        let created: SessionSummary = serde_json::from_slice(&body).unwrap();

        let hook_res = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/api/hooks/agent")
                    .header("content-type", "application/json")
                    .body(Body::from(
                        serde_json::json!({
                            "session_id": created.id,
                            "generation": created.facts.generation,
                            "state": "working",
                            "agent_session_id": "claude-sid-42"
                        })
                        .to_string(),
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(hook_res.status(), StatusCode::NO_CONTENT);

        let uuid = Uuid::parse_str(&created.id).unwrap();
        assert_eq!(
            state
                .local_core
                .session_summary(uuid)
                .unwrap()
                .agent_session_id
                .as_deref(),
            Some("claude-sid-42")
        );
        let stored = state
            .get_stored_session(&created.id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(stored.agent_session_id.as_deref(), Some("claude-sid-42"));

        state.shutdown().await;
        std::fs::remove_dir_all(&dir).ok();
    }
}
