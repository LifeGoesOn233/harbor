mod forwards;
mod fs;
mod git;
mod project_icons;
mod projects;
mod sessions;
mod ws;

use std::collections::HashMap;

use axum::extract::{DefaultBodyLimit, State};
use axum::http::StatusCode;
use axum::routing::{get, patch, post};
use axum::{Json, Router};
use harbor_core::fs::{MAX_RAW_FILE_BYTES, MAX_WRITE_FILE_BYTES};
use harbor_core::preset::builtin_presets;
use harbor_core::ssh_config::{discover_ssh_hosts, resolve_ssh_config_path, save_ssh_host_to};
use harbor_protocol::{
    AgentPreset, ApiError, HealthResponse, NodeRef, NodeRuntimeStatus, PROTOCOL_VERSION,
    ProcessState, RuntimeStatusResponse, SaveSshHostRequest, SshHostEntry,
};
use tower_http::cors::CorsLayer;
use tower_http::trace::TraceLayer;

use crate::state::AppState;

pub use fs::serve_local_raw_file;
pub use ws::serve_ws;

pub(super) type ApiErr = (StatusCode, Json<ApiError>);

pub(super) fn api_err(
    status: StatusCode,
    code: &str,
    message: impl Into<String>,
) -> ApiErr {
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
        .route("/api/projects", get(projects::list_projects).post(projects::register_project))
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
        .route("/api/sessions", get(sessions::list_sessions).post(sessions::create_session))
        .route(
            "/api/sessions/{id}",
            patch(sessions::update_session).delete(sessions::delete_session),
        )
        .route("/api/sessions/{id}/stop", post(sessions::stop_session))
        .route("/api/sessions/{id}/restart", post(sessions::restart_session))
        .route("/api/sessions/{id}/paste", post(sessions::paste_session))
        .route("/api/sessions/{id}/fs/list", get(fs::list_session_files))
        .route("/api/sessions/{id}/fs/read", get(fs::read_session_file))
        .route("/api/sessions/{id}/fs/raw", get(fs::read_session_raw_file))
        .route("/api/sessions/{id}/fs/gallery-asset", get(fs::read_session_raw_file))
        .route("/api/sessions/{id}/fs/files", get(fs::quick_open_session_files))
        .route("/api/sessions/{id}/fs/search", get(fs::search_session_files))
        .route(
            "/api/sessions/{id}/fs/write",
            post(fs::write_session_file)
                .layer(DefaultBodyLimit::max(MAX_WRITE_FILE_BYTES + 4096)),
        )
        .route(
            "/api/sessions/{id}/fs/paste-image",
            post(fs::paste_session_image)
                .layer(DefaultBodyLimit::max(MAX_RAW_FILE_BYTES + 4096)),
        )
        .route("/api/sessions/{id}/git/status", get(git::session_git_status))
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
        .route("/api/sessions/{id}/git/branches", get(git::session_git_branches))
        .route("/api/sessions/{id}/git/stage", post(git::session_git_stage))
        .route("/api/sessions/{id}/git/unstage", post(git::session_git_unstage))
        .route("/api/sessions/{id}/git/discard", post(git::session_git_discard))
        .route("/api/sessions/{id}/git/commit", post(git::session_git_commit))
        .route("/api/sessions/{id}/git/checkout", post(git::session_git_checkout))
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
        .layer(CorsLayer::permissive())
        .layer(TraceLayer::new_for_http())
        .with_state(state)
}

async fn health(State(state): State<AppState>) -> Json<HealthResponse> {
    Json(HealthResponse {
        status: "ok".into(),
        mode: "hub".into(),
        version: env!("CARGO_PKG_VERSION").into(),
        protocol_version: PROTOCOL_VERSION,
        pid: std::process::id(),
        uptime_secs: state.started_at.elapsed().as_secs(),
        data_dir: state.data_dir.to_string_lossy().into_owned(),
    })
}

async fn runtime_status(State(state): State<AppState>) -> Json<RuntimeStatusResponse> {
    let all_sessions = sessions::collect_all_sessions(&state, None).await;
    let active_sessions: Vec<_> = all_sessions.into_iter().filter(|s| !s.archived).collect();

    let total_session_count = active_sessions.len() as u32;
    let mut live_session_count = 0;
    let mut per_node_counts: HashMap<String, (u32, u32)> = HashMap::new();
    for s in &active_sessions {
        let live = u32::from(s.facts.process == ProcessState::Running);
        live_session_count += live;
        if let NodeRef::RemoteDaemon { endpoint } = &s.node {
            let norm = crate::node::normalize_endpoint(endpoint);
            let entry = per_node_counts.entry(norm).or_insert((0, 0));
            entry.0 += 1;
            entry.1 += live;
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

    let active_forwards = state.ssh.list_all_active_forwards().await;
    let active_ssh_hosts = state.ssh.active_ssh_hosts().await;

    Json(RuntimeStatusResponse {
        version: env!("CARGO_PKG_VERSION").into(),
        live_session_count,
        total_session_count,
        active_forward_count: active_forwards.len() as u32,
        active_ssh_hosts,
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
        .map_err(|e| api_err(StatusCode::INTERNAL_SERVER_ERROR, "join_error", e.to_string()))?
        .map(|entry| (StatusCode::CREATED, Json(entry)))
        .map_err(|msg| api_err(StatusCode::BAD_REQUEST, "ssh_config_error", msg))
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::body::{Body, to_bytes};
    use axum::http::Request;
    use harbor_protocol::{
        ProcessState, RegisterProjectRequest, SessionCapabilities, SessionFacts, SessionSummary,
        SessionWorkload, TurnSource, TurnState,
    };
    use tower::ServiceExt;
    use uuid::Uuid;

    #[tokio::test]
    async fn removes_fonts_and_enforces_capability_unsupported_501() {
        let dir = std::env::temp_dir().join(format!("hb-routes-cap-{}", Uuid::new_v4()));
        let plain_root = dir.join("plain");
        std::fs::create_dir_all(&plain_root).unwrap();

        let state = AppState::open(dir.clone(), "http://127.0.0.1:4747".into()).unwrap();
        let project = state
            .register_project(RegisterProjectRequest {
                name: Some("cap-test".into()),
                root_path: Some(plain_root.to_string_lossy().into_owned()),
                node: Some(NodeRef::Local),
            })
            .await
            .unwrap();

        let ssh_sid = Uuid::new_v4().to_string();
        state
            .upsert_session(&SessionSummary {
                id: ssh_sid.clone(),
                project_id: project.id.clone(),
                title: "SSH".into(),
                workload: SessionWorkload::Shell,
                capabilities: SessionCapabilities::for_node(&NodeRef::Ssh {
                    ssh_host: "gpu-box".into(),
                }),
                node: NodeRef::Ssh {
                    ssh_host: "gpu-box".into(),
                },
                root_path: "/data/app".into(),
                preset_id: Some("shell".into()),
                command: "ssh gpu-box".into(),
                args: Vec::new(),
                cwd: "gpu-box:/data/app".into(),
                facts: SessionFacts {
                    generation: "g-ssh".into(),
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
                created_at: chrono::Utc::now().to_rfc3339(),
            })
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
                created_at: chrono::Utc::now().to_rfc3339(),
            })
            .unwrap();

        let app = build_router(state.clone());

        // 1. /api/fonts is deleted (404)
        let res = app
            .clone()
            .oneshot(Request::builder().uri("/api/fonts").body(Body::empty()).unwrap())
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::NOT_FOUND);

        // 2. SSH session returns 501 capability_unsupported for git, fs/raw, fs/files, fs/search, fs/write, paste-image
        for (method, path, body) in [
            ("GET", format!("/api/sessions/{ssh_sid}/git/status"), Body::empty()),
            ("GET", format!("/api/sessions/{ssh_sid}/git/file-changes?path=a.txt"), Body::empty()),
            ("GET", format!("/api/sessions/{ssh_sid}/fs/raw?path=a.png"), Body::empty()),
            ("GET", format!("/api/sessions/{ssh_sid}/fs/files"), Body::empty()),
            ("GET", format!("/api/sessions/{ssh_sid}/fs/search?q=foo"), Body::empty()),
            (
                "POST",
                format!("/api/sessions/{ssh_sid}/fs/write"),
                Body::from(r#"{"path":"a.txt","content":"hi"}"#),
            ),
            (
                "POST",
                format!("/api/sessions/{ssh_sid}/fs/paste-image"),
                Body::from("png"),
            ),
        ] {
            let mut req = Request::builder().method(method).uri(&path);
            if method == "POST" && path.ends_with("/fs/write") {
                req = req.header("content-type", "application/json");
            }
            let resp = app.clone().oneshot(req.body(body).unwrap()).await.unwrap();
            assert_eq!(resp.status(), StatusCode::NOT_IMPLEMENTED, "expected 501 for {method} {path}");
            let bytes = to_bytes(resp.into_body(), 16 * 1024).await.unwrap();
            let err: ApiError = serde_json::from_slice(&bytes).unwrap();
            assert_eq!(err.code, "capability_unsupported");
        }

        // 3. Local plain dir returns 200 { repos: [] } for /git/status, and 501 for /forwards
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

        let fwd_resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri(format!("/api/sessions/{local_sid}/forwards"))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(fwd_resp.status(), StatusCode::NOT_IMPLEMENTED);
        let fwd_bytes = to_bytes(fwd_resp.into_body(), 16 * 1024).await.unwrap();
        let fwd_err: ApiError = serde_json::from_slice(&fwd_bytes).unwrap();
        assert_eq!(fwd_err.code, "capability_unsupported");

        state.shutdown().await;
        std::fs::remove_dir_all(&dir).ok();
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn remote_session_lifecycle_emits_single_hub_event_after_commit_and_forwards_natural_exit() {
        use crate::node::{NodeRuntime, build_node_router};
        use harbor_protocol::{SessionWorkload, WsServerEvent};

        let dir = std::env::temp_dir().join(format!("hb-remote-lifecycle-{}", Uuid::new_v4()));
        let remote_root = dir.join("remote-ws");
        std::fs::create_dir_all(&remote_root).unwrap();

        let node_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let node_endpoint = format!("http://{}", node_listener.local_addr().unwrap());
        let node_runtime = NodeRuntime::open(dir.join("node-data"), node_endpoint.clone());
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
            })
            .await
            .unwrap();

        let app = build_router(state.clone());
        // Pre-connect the RemoteNodeClient so initial connect snapshot runs before our test assertions.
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

        // 1. Create remote session via Hub -> exactly ONE SessionsChanged, after Hub SQLite persist.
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
        let created: harbor_protocol::SessionSummary =
            serde_json::from_slice(&to_bytes(create_resp.into_body(), 32 * 1024).await.unwrap())
                .unwrap();
        assert_eq!(created.workload, SessionWorkload::AgentCli);
        assert!(state.get_stored_session(&created.id).unwrap().is_some());

        tokio::time::sleep(std::time::Duration::from_millis(80)).await;
        let mut sessions_changed_count = 0usize;
        while let Ok(evt) = rx.try_recv() {
            if matches!(evt, WsServerEvent::SessionsChanged { ref project_id } if project_id == &project.id) {
                sessions_changed_count += 1;
            }
        }
        assert_eq!(sessions_changed_count, 1, "remote create must emit SessionsChanged once");

        // 2. Explicit stop via Hub -> exactly ONE SessionStateChanged(Stopped) + ONE SessionsChanged.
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
        assert_eq!(stopped_state_events, 1, "remote stop must emit SessionStateChanged once");
        assert_eq!(stopped_list_events, 1, "remote stop must emit SessionsChanged once");

        // 3. Natural exit of a remote session still forwards SessionStateChanged(Exited) through Hub.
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
        let short_lived: harbor_protocol::SessionSummary =
            serde_json::from_slice(&to_bytes(exit_resp.into_body(), 32 * 1024).await.unwrap())
                .unwrap();

        let exited = tokio::time::timeout(std::time::Duration::from_secs(3), async {
            loop {
                if let Ok(WsServerEvent::SessionStateChanged { session_id, facts }) = rx.recv().await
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
        use crate::node::{NodeRuntime, build_node_router};

        let dir = std::env::temp_dir().join(format!("hb-remote-restart-del-{}", Uuid::new_v4()));
        let remote_root = dir.join("remote-ws");
        std::fs::create_dir_all(&remote_root).unwrap();

        let node_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let node_endpoint = format!("http://{}", node_listener.local_addr().unwrap());
        let node_runtime = NodeRuntime::open(dir.join("node-data"), node_endpoint.clone());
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
            })
            .await
            .unwrap();
        let app1 = build_router(state1.clone());

        // Spawn two running remote sessions while Node is online.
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
            let created: harbor_protocol::SessionSummary =
                serde_json::from_slice(&to_bytes(create_resp.into_body(), 32 * 1024).await.unwrap())
                    .unwrap();
            created_ids.push(created.id);
        }
        assert_eq!(node_runtime.pty.list_sessions(None).len(), 2);

        // Shut down Hub 1 (Node keeps running).
        state1.shutdown().await;
        drop(app1);
        drop(state1);

        // Open fresh Hub 2 on same data_dir. Immediately DELETE first session without listing sessions first.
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
        assert!(state2.get_stored_session(first_id).unwrap().is_none());

        // Query Node directly: Remote 1 must have been killed!
        let remaining_on_node: Vec<harbor_protocol::SessionSummary> = reqwest::get(format!("{node_endpoint}/node/sessions"))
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

        // Shut down Node server, restart Hub 3, and verify DELETE returns 502 while preserving local record.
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
            state3.get_stored_session(second_id).unwrap().is_some(),
            "local session row must remain when owner Node cannot be reached"
        );

        state3.shutdown().await;
        std::fs::remove_dir_all(&dir).ok();
    }
}
