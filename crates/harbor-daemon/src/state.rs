use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use futures_util::future::join_all;
use harbor_core::config::load_project_config;
pub use harbor_core::config::resolve_data_dir;
use harbor_core::path::expand_home_path;
use harbor_protocol::{
    CommandSpec, NodeRef, PortForwardSpec, ProcessState, Project, RegisterProjectRequest,
    SessionCapabilities, SessionFacts, SessionSummary, UpdateProjectRequest, WsServerEvent,
};
use tokio::sync::broadcast;
use uuid::Uuid;

use crate::hub::remote_node::{NodeManager, RemoteNodeClient, normalize_endpoint};
use crate::hub::ssh_bootstrap::SshBootstrapManager;
use crate::node_core::NodeCore;
use crate::ssh::TunnelManager;
use crate::store::Store;
use crate::store::projects::PendingLocation;
use crate::store::sessions::RemoteKillTarget;

#[derive(Clone)]
pub struct AppState {
    pub store: Store,
    pub events_tx: broadcast::Sender<WsServerEvent>,
    pub local_core: NodeCore,
    pub tunnels: TunnelManager,
    pub nodes: NodeManager,
    pub ssh_bootstrap: SshBootstrapManager,
}

impl AppState {
    #[cfg(test)]
    pub fn open(data_dir: PathBuf, daemon_url: String) -> Result<Self, Box<dyn std::error::Error>> {
        Self::open_with_node_auth(data_dir, daemon_url, HashMap::new(), None)
    }

    pub fn open_with_node_auth(
        data_dir: PathBuf,
        daemon_url: String,
        endpoint_tokens: HashMap<String, String>,
        fallback_node_auth_token: Option<String>,
    ) -> Result<Self, Box<dyn std::error::Error>> {
        std::fs::create_dir_all(&data_dir)?;
        let store = Store::open(&data_dir.join("state.db"))?;
        let (events_tx, _) = broadcast::channel(1024);

        let mut local_core = NodeCore::new(data_dir.clone(), daemon_url, events_tx.clone(), None);
        let exit_store = store.clone();
        local_core.pty.on_exit = Some(Arc::new(move |id, facts| {
            exit_store.persist_terminal_facts(&id.to_string(), facts);
        }));

        let tunnels = TunnelManager::new(events_tx.clone());
        let nodes = NodeManager::new_with_auth_map(
            events_tx.clone(),
            endpoint_tokens,
            fallback_node_auth_token,
        );
        let ssh_bootstrap = SshBootstrapManager::new(nodes.clone());

        if tokio::runtime::Handle::try_current().is_ok() {
            let store_bg = store.clone();
            let local_bg = local_core.clone();
            let nodes_bg = nodes.clone();
            let mut rx = events_tx.subscribe();
            tokio::spawn(async move {
                loop {
                    match rx.recv().await {
                        Ok(WsServerEvent::SessionTitleChanged { session_id, title }) => {
                            store_bg.update_session_title_bg(&session_id, &title);
                        }
                        Ok(WsServerEvent::SessionStateChanged { session_id, facts })
                            if facts.process != ProcessState::Running =>
                        {
                            store_bg.persist_terminal_facts(&session_id, &facts);
                        }
                        Ok(_) => {}
                        Err(tokio::sync::broadcast::error::RecvError::Lagged(skipped)) => {
                            tracing::warn!(
                                skipped,
                                "State persistence subscriber lagged; reconciling terminal facts"
                            );
                            for session in local_bg
                                .list_sessions(None)
                                .into_iter()
                                .chain(nodes_bg.all_cached_sessions())
                            {
                                if session.facts.process != ProcessState::Running {
                                    store_bg.persist_terminal_facts(&session.id, &session.facts);
                                }
                            }
                        }
                        Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
                    }
                }
            });

            // Seed locked remote titles, warm direct remote routes, and reconnect active SSH nodes.
            let warm_store = store.clone();
            let warm_nodes = nodes.clone();
            let warm_ssh = ssh_bootstrap.clone();
            tokio::spawn(async move {
                for (sid, title) in warm_store.persisted_locked_remote_titles().await {
                    warm_nodes.set_locked_title(&sid, Some(title));
                }
                let routes = warm_store.stored_remote_routes().await;
                let endpoints = warm_store.remote_node_endpoints().await;
                warm_nodes.warm_routes(routes, endpoints);

                let ssh_hosts = warm_store.persisted_active_ssh_hosts().await;
                if !ssh_hosts.is_empty() {
                    let _ = join_all(ssh_hosts.into_iter().map(|host| {
                        let ssh = warm_ssh.clone();
                        async move {
                            let _ = ssh.ensure_node_timeout(&host, Duration::from_secs(8)).await;
                        }
                    }))
                    .await;
                }
            });
        }

        Ok(Self {
            store,
            events_tx,
            local_core,
            tunnels,
            nodes,
            ssh_bootstrap,
        })
    }

    pub async fn resolve_remote_client(
        &self,
        node: &NodeRef,
    ) -> Result<Arc<RemoteNodeClient>, String> {
        match node {
            NodeRef::RemoteDaemon { endpoint } => Ok(self.nodes.client_for(endpoint)),
            NodeRef::Ssh { ssh_host } => {
                let (_ep, client) = self.ssh_bootstrap.ensure_node(ssh_host).await?;
                Ok(client)
            }
            NodeRef::Local => Err("Session runs on Local NodeCore, not a remote node".into()),
        }
    }

    pub async fn list_projects(&self) -> Result<Vec<Project>, String> {
        self.store.list_projects().await
    }

    pub async fn get_project(&self, id: &str) -> Result<Option<Project>, String> {
        self.store.get_project(id).await
    }

    pub async fn project_icon(&self, id: &str) -> Result<Option<(String, Vec<u8>)>, String> {
        self.store.project_icon(id).await
    }

    pub async fn set_project_icon(
        &self,
        id: &str,
        png: Option<Vec<u8>>,
    ) -> Result<Option<Project>, String> {
        let updated = self.store.set_project_icon(id, png).await?;
        if updated.is_some() {
            let _ = self.events_tx.send(WsServerEvent::ProjectsChanged);
        }
        Ok(updated)
    }

    pub async fn register_project(
        &self,
        req: RegisterProjectRequest,
    ) -> Result<Project, (u16, String)> {
        let forward_ssh_host = req
            .forward_ssh_host
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        if let Some(ref fwd_host) = forward_ssh_host {
            harbor_core::ssh_config::parse_ssh_target(fwd_host).map_err(|e| (400, e))?;
        }

        let initial_root = req
            .root_path
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty());

        let (project_name, initial_locations) = if let Some(raw_path) = initial_root {
            let node = req.node.unwrap_or(NodeRef::Local);
            let mut extra_locations: Vec<PendingLocation> = Vec::new();
            let (derived_name, resolved_node, resolved_root, resolved_fwd_ssh, commands) =
                match node {
                    NodeRef::Local => {
                        let canonical = validate_local_dir(raw_path)?;
                        let canonical_str = canonical.to_string_lossy().into_owned();
                        let config = load_project_config(&canonical).ok().flatten();
                        let cfg_name = config.as_ref().and_then(|c| c.name.clone());
                        let cmds: Vec<CommandSpec> = config
                            .as_ref()
                            .map(|c| c.commands.iter().cloned().map(Into::into).collect())
                            .unwrap_or_default();
                        if let Some(cfg) = config {
                            for remote in cfg.remotes {
                                if let Err(err) =
                                    harbor_core::ssh_config::parse_ssh_target(&remote.ssh_host)
                                {
                                    tracing::warn!(
                                        ssh_host = %remote.ssh_host,
                                        error = %err,
                                        "Skipping .harbor.toml remote with invalid SSH target"
                                    );
                                    continue;
                                }
                                extra_locations.push(PendingLocation {
                                    label: remote.name,
                                    node: NodeRef::Ssh {
                                        ssh_host: remote.ssh_host,
                                    },
                                    root_path: remote.remote_path,
                                    forward_ssh_host: None,
                                    commands: remote.commands.into_iter().map(Into::into).collect(),
                                    forwards: remote.forwards.into_iter().map(Into::into).collect(),
                                });
                            }
                        }
                        let fallback = canonical
                            .file_name()
                            .and_then(|n| n.to_str())
                            .unwrap_or("project")
                            .to_string();
                        let name = req
                            .name
                            .as_deref()
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .map(str::to_string)
                            .or(cfg_name)
                            .unwrap_or(fallback);
                        (name, NodeRef::Local, canonical_str, None, cmds)
                    }
                    NodeRef::Ssh { ssh_host } => {
                        let host = ssh_host.trim().to_string();
                        if host.is_empty() {
                            return Err((400, "SSH host cannot be empty".into()));
                        }
                        harbor_core::ssh_config::parse_ssh_target(&host).map_err(|e| (400, e))?;
                        let fallback = Path::new(raw_path)
                            .file_name()
                            .and_then(|n| n.to_str())
                            .unwrap_or(&host)
                            .to_string();
                        let name = req
                            .name
                            .as_deref()
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .map(str::to_string)
                            .unwrap_or(fallback);
                        (
                            name,
                            NodeRef::Ssh { ssh_host: host },
                            raw_path.to_string(),
                            None,
                            Vec::new(),
                        )
                    }
                    NodeRef::RemoteDaemon { endpoint } => {
                        let norm = normalize_endpoint(&endpoint);
                        if norm.is_empty() {
                            return Err((400, "Harbor Node endpoint cannot be empty".into()));
                        }
                        let client = self.nodes.client_for(&norm);
                        let _ = client
                            .discover(raw_path)
                            .await
                            .map_err(|e| e.into_status_message())?;
                        let fallback = Path::new(raw_path)
                            .file_name()
                            .and_then(|n| n.to_str())
                            .unwrap_or("remote")
                            .to_string();
                        let name = req
                            .name
                            .as_deref()
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .map(str::to_string)
                            .unwrap_or(fallback);
                        (
                            name,
                            NodeRef::RemoteDaemon { endpoint: norm },
                            raw_path.to_string(),
                            forward_ssh_host,
                            Vec::new(),
                        )
                    }
                };
            let mut all = vec![PendingLocation {
                label: derived_name.clone(),
                node: resolved_node,
                root_path: resolved_root,
                forward_ssh_host: resolved_fwd_ssh,
                commands,
                forwards: Vec::new(),
            }];
            all.extend(extra_locations);
            (derived_name, all)
        } else {
            let name = req
                .name
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| {
                    (
                        400,
                        "Project name or initial directory path is required".to_string(),
                    )
                })?
                .to_string();
            (name, Vec::new())
        };

        let project = self
            .store
            .insert_project_with_locations(&project_name, initial_locations)
            .await
            .map_err(|e| (500, e))?;

        let _ = self.events_tx.send(WsServerEvent::ProjectsChanged);
        Ok(project)
    }

    pub async fn update_project(
        &self,
        id: &str,
        req: UpdateProjectRequest,
    ) -> Result<Option<Project>, (u16, String)> {
        let archiving = req.archived == Some(true);
        let updated = self.store.update_project_fields(id, req).await?;
        let Some(project) = updated else {
            return Ok(None);
        };

        if archiving {
            for stopped in self.local_core.kill_project_sessions(id) {
                let _ = self.store.upsert_session(&stopped).await;
            }
            if let Ok(stored) = self.store.list_stored_sessions(Some(id)).await {
                for s in stored {
                    if let Ok(uuid) = Uuid::parse_str(&s.id)
                        && !matches!(s.node, NodeRef::Local)
                        && let Ok(client) = self.resolve_remote_client(&s.node).await
                    {
                        if let Ok((_, Some(stopped))) = client.kill_session(uuid).await {
                            let mut summary = s.clone();
                            summary.facts = stopped.facts;
                            let _ = self.store.upsert_session(&summary).await;
                        }
                        self.nodes.unregister_session(uuid);
                    }
                }
            }
            self.tunnels.stop_project_forwards(id).await;
            let _ = self.events_tx.send(WsServerEvent::SessionsChanged {
                project_id: id.to_string(),
            });
        }

        let _ = self.events_tx.send(WsServerEvent::ProjectsChanged);
        Ok(Some(project))
    }

    pub async fn reorder_projects(&self, project_ids: &[String]) -> Result<(), String> {
        self.store.reorder_projects(project_ids).await?;
        let _ = self.events_tx.send(WsServerEvent::ProjectsChanged);
        Ok(())
    }

    pub async fn delete_project(&self, id: &str) -> Result<bool, String> {
        self.local_core.kill_project_sessions(id);
        let stored = self.store.list_stored_sessions(Some(id)).await?;
        for s in stored {
            if let Ok(uuid) = Uuid::parse_str(&s.id)
                && !matches!(s.node, NodeRef::Local)
            {
                if let Ok(client) = self.resolve_remote_client(&s.node).await {
                    let _ = client.kill_session(uuid).await;
                }
                self.nodes.unregister_session(uuid);
            }
        }
        self.tunnels.stop_project_forwards(id).await;

        let affected = self.store.delete_project_rows(id).await?;
        if affected {
            let _ = self.events_tx.send(WsServerEvent::ProjectsChanged);
            let _ = self.events_tx.send(WsServerEvent::SessionsChanged {
                project_id: id.to_string(),
            });
        }
        Ok(affected)
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn record_project_location(
        &self,
        project_id: &str,
        label: &str,
        node: &NodeRef,
        root_path: &str,
        forward_ssh_host: Option<&str>,
        commands: &[CommandSpec],
        forwards: &[PortForwardSpec],
    ) -> bool {
        let loc = PendingLocation {
            label: label.to_string(),
            node: node.clone(),
            root_path: root_path.to_string(),
            forward_ssh_host: forward_ssh_host.map(str::to_string),
            commands: commands.to_vec(),
            forwards: forwards.to_vec(),
        };
        self.store
            .record_project_location(project_id, loc)
            .await
            .unwrap_or(false)
    }

    pub fn persist_terminal_facts(&self, id: &str, facts: &SessionFacts) {
        self.store.persist_terminal_facts(id, facts);
    }

    pub async fn upsert_session(&self, summary: &SessionSummary) -> Result<(), String> {
        self.store.upsert_session(summary).await
    }

    pub async fn list_stored_sessions(
        &self,
        project_id: Option<&str>,
    ) -> Result<Vec<SessionSummary>, String> {
        self.store.list_stored_sessions(project_id).await
    }

    pub async fn get_stored_session(&self, id: &str) -> Result<Option<SessionSummary>, String> {
        self.store.get_stored_session(id).await
    }

    pub async fn remote_owner_for_kill(&self, id: &str) -> Option<RemoteKillTarget> {
        self.store.remote_owner_for_kill(id).await
    }

    pub async fn set_session_archived(&self, id: &str, archived: bool) -> Result<bool, String> {
        self.store.set_session_archived(id, archived).await
    }

    pub async fn update_session_title(
        &self,
        id: &str,
        title: &str,
        lock_title: bool,
    ) -> Result<bool, String> {
        self.store.update_session_title(id, title, lock_title).await
    }

    pub async fn is_session_title_locked(&self, id: &str) -> bool {
        self.store.is_session_title_locked(id).await
    }

    pub async fn delete_stored_session(&self, id: &str) -> Result<bool, String> {
        self.store.delete_stored_session(id).await
    }

    pub async fn hydrate_session(&self, mut s: SessionSummary) -> SessionSummary {
        match &s.node {
            NodeRef::Local => {
                let root = PathBuf::from(&s.root_path);
                if root.is_dir()
                    && s.commands.is_empty()
                    && let Ok(Some(cfg)) = load_project_config(&root)
                {
                    s.commands = cfg.commands.into_iter().map(Into::into).collect();
                }
            }
            NodeRef::RemoteDaemon { .. } | NodeRef::Ssh { .. } => {
                if (s.commands.is_empty() || s.forwards.is_empty())
                    && let Ok(Some(proj)) = self.get_project(&s.project_id).await
                    && let Some(loc) = proj
                        .locations
                        .iter()
                        .find(|l| l.node == s.node && l.root_path == s.root_path)
                {
                    if s.commands.is_empty() {
                        s.commands = loc.commands.clone();
                    }
                    if s.forwards.is_empty() {
                        s.forwards = loc.forwards.clone();
                    }
                }
            }
        }
        s.capabilities = SessionCapabilities::for_target(&s.node, s.forward_ssh_host.as_deref());
        s
    }

    pub async fn remote_node_endpoints(&self) -> Vec<String> {
        let mut set: HashSet<String> = self
            .store
            .remote_node_endpoints()
            .await
            .into_iter()
            .collect();
        for ep in self.nodes.known_endpoints() {
            set.insert(normalize_endpoint(&ep));
        }
        set.into_iter().filter(|s| !s.is_empty()).collect()
    }

    pub async fn shutdown(&self) {
        for session in self.local_core.list_sessions(None) {
            if let Ok(id) = Uuid::parse_str(&session.id)
                && let Ok(Some(stopped)) = self.local_core.kill_session_uuid(id)
            {
                self.persist_terminal_facts(&session.id, &stopped.facts);
            }
        }
        self.local_core.shutdown();
        self.tunnels.shutdown_all().await;
        self.nodes.shutdown_all().await;
        self.ssh_bootstrap.shutdown_all().await;
        self.store.flush().await;
    }
}

pub fn validate_local_dir(raw_root_path: &str) -> Result<PathBuf, (u16, String)> {
    let expanded = expand_home_path(raw_root_path.trim());
    let canonical = std::fs::canonicalize(&expanded).map_err(|e| {
        (
            400,
            format!(
                "Path '{}' does not exist or cannot be accessed: {e}",
                raw_root_path
            ),
        )
    })?;
    if !canonical.is_dir() {
        return Err((
            400,
            format!("Path '{}' is not a directory", canonical.display()),
        ));
    }
    Ok(canonical)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::sessions::synthesized_stopped_facts;
    use chrono::Utc;
    use harbor_protocol::SessionWorkload;
    use rusqlite::Connection;

    #[tokio::test]
    async fn migrates_v2_projects_and_workspaces_idempotently() {
        let dir = std::env::temp_dir().join(format!("hb-migrate-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let db_path = dir.join("state.db");
        {
            let conn = Connection::open(&db_path).unwrap();
            conn.execute_batch(
                "
                CREATE TABLE projects (
                    id TEXT PRIMARY KEY,
                    name TEXT NOT NULL,
                    root_path TEXT NOT NULL UNIQUE,
                    pinned INTEGER NOT NULL DEFAULT 0,
                    created_at TEXT NOT NULL
                );
                CREATE TABLE workspaces (
                    id TEXT PRIMARY KEY,
                    project_id TEXT NOT NULL,
                    name TEXT NOT NULL,
                    node_kind TEXT NOT NULL,
                    node_target TEXT NOT NULL DEFAULT '',
                    root_path TEXT NOT NULL,
                    is_default INTEGER NOT NULL DEFAULT 0,
                    commands_json TEXT NOT NULL DEFAULT '[]',
                    forwards_json TEXT NOT NULL DEFAULT '[]',
                    created_at TEXT NOT NULL
                );
                INSERT INTO projects (id, name, root_path, pinned, created_at)
                VALUES ('p1', 'alpha', '/tmp/alpha', 1, '2026-01-01T00:00:00Z');
                INSERT INTO workspaces (id, project_id, name, node_kind, node_target, root_path, is_default, commands_json, forwards_json, created_at)
                VALUES ('w1', 'p1', 'alpha', 'local', '', '/tmp/alpha', 1, '[]', '[]', '2026-01-01T00:00:00Z');
                INSERT INTO workspaces (id, project_id, name, node_kind, node_target, root_path, is_default, commands_json, forwards_json, created_at)
                VALUES ('w2', 'p1', 'gpu', 'remote_daemon', 'http://127.0.0.1:4748', '/ws/remote', 0, '[]', '[]', '2026-01-01T00:01:00Z');
                ",
            )
            .unwrap();
        }

        let state = AppState::open(dir.clone(), "http://127.0.0.1:4747".into()).unwrap();
        let projects = state.list_projects().await.unwrap();
        assert_eq!(projects.len(), 1);
        assert_eq!(projects[0].name, "alpha");
        assert_eq!(projects[0].icon_revision, None);
        assert!(projects[0].pinned);
        assert_eq!(projects[0].locations.len(), 2);
        assert_eq!(projects[0].locations[0].root_path, "/tmp/alpha");
        assert_eq!(
            projects[0].locations[1].node,
            NodeRef::RemoteDaemon {
                endpoint: "http://127.0.0.1:4748".into()
            }
        );

        state.shutdown().await;
        let state2 = AppState::open(dir.clone(), "http://127.0.0.1:4747".into()).unwrap();
        assert_eq!(state2.list_projects().await.unwrap().len(), 1);
        state2.shutdown().await;
        std::fs::remove_dir_all(&dir).ok();
    }

    #[tokio::test]
    async fn updates_project_pin_name_and_session_title() {
        let dir = std::env::temp_dir().join(format!("hb-update-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let state = AppState::open(dir.clone(), "http://127.0.0.1:4747".into()).unwrap();

        let p1 = state
            .register_project(RegisterProjectRequest {
                name: Some("first".into()),
                root_path: None,
                node: None,
                forward_ssh_host: None,
            })
            .await
            .unwrap();
        tokio::time::sleep(std::time::Duration::from_millis(5)).await;
        let p2 = state
            .register_project(RegisterProjectRequest {
                name: Some("second".into()),
                root_path: None,
                node: None,
                forward_ssh_host: None,
            })
            .await
            .unwrap();

        let err = state
            .update_project(
                &p1.id,
                UpdateProjectRequest {
                    name: Some("   ".into()),
                    ..Default::default()
                },
            )
            .await
            .unwrap_err();
        assert_eq!(err.0, 400);

        let updated = state
            .update_project(
                &p1.id,
                UpdateProjectRequest {
                    name: Some("first-renamed".into()),
                    pinned: Some(true),
                    archived: None,
                },
            )
            .await
            .unwrap()
            .unwrap();
        assert_eq!(updated.name, "first-renamed");
        assert!(updated.pinned);
        assert!(!updated.archived);

        let archived_proj = state
            .update_project(
                &p1.id,
                UpdateProjectRequest {
                    archived: Some(true),
                    ..Default::default()
                },
            )
            .await
            .unwrap()
            .unwrap();
        assert!(archived_proj.archived);
        let restored_proj = state
            .update_project(
                &p1.id,
                UpdateProjectRequest {
                    archived: Some(false),
                    ..Default::default()
                },
            )
            .await
            .unwrap()
            .unwrap();
        assert!(!restored_proj.archived);

        let ordered = state.list_projects().await.unwrap();
        assert_eq!(ordered[0].id, p1.id);
        assert_eq!(ordered[1].id, p2.id);

        let sid = Uuid::new_v4().to_string();
        state
            .upsert_session(&SessionSummary {
                facts: synthesized_stopped_facts(&sid),
                capabilities: SessionCapabilities::for_node(&NodeRef::Local),
                id: sid.clone(),
                project_id: p1.id.clone(),
                title: "Shell".into(),
                workload: SessionWorkload::Shell,
                node: NodeRef::Local,
                forward_ssh_host: None,
                root_path: dir.to_string_lossy().into_owned(),
                preset_id: Some("shell".into()),
                command: "/bin/bash".into(),
                args: vec!["-l".into()],
                cwd: dir.to_string_lossy().into_owned(),
                repos: Vec::new(),
                commands: Vec::new(),
                forwards: Vec::new(),
                archived: false,
                agent_session_id: None,
                parent_session_id: None,
                role: None,
                created_at: Utc::now().to_rfc3339(),
            })
            .await
            .unwrap();
        assert!(
            !state
                .get_stored_session(&sid)
                .await
                .unwrap()
                .unwrap()
                .archived
        );
        assert!(state.set_session_archived(&sid, true).await.unwrap());
        assert!(
            state
                .get_stored_session(&sid)
                .await
                .unwrap()
                .unwrap()
                .archived
        );
        assert!(state.set_session_archived(&sid, false).await.unwrap());
        assert!(
            !state
                .get_stored_session(&sid)
                .await
                .unwrap()
                .unwrap()
                .archived
        );
        assert!(
            state
                .update_session_title(&sid, "Review Shell", true)
                .await
                .unwrap()
        );
        assert_eq!(
            state.get_stored_session(&sid).await.unwrap().unwrap().title,
            "Review Shell"
        );
        assert!(
            !state
                .update_session_title(&sid, "Ignored OSC Title", false)
                .await
                .unwrap()
        );
        assert_eq!(
            state.get_stored_session(&sid).await.unwrap().unwrap().title,
            "Review Shell"
        );

        let _ = state
            .update_project(
                &p1.id,
                UpdateProjectRequest {
                    pinned: Some(false),
                    ..Default::default()
                },
            )
            .await
            .unwrap();
        state
            .reorder_projects(&[p2.id.clone(), p1.id.clone()])
            .await
            .unwrap();
        let after = state.list_projects().await.unwrap();
        assert_eq!(after[0].id, p2.id);
        assert_eq!(after[1].id, p1.id);

        state.shutdown().await;
        std::fs::remove_dir_all(&dir).ok();
    }

    #[tokio::test]
    async fn reads_legacy_v3_session_rows_and_persists_forward_ssh_host() {
        let dir = std::env::temp_dir().join(format!("hb-legacy-sess-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let state = AppState::open(dir.clone(), "http://127.0.0.1:4747".into()).unwrap();
        state
            .store
            .with_conn(|conn| {
                let ver: i64 = conn
                    .query_row("PRAGMA user_version", [], |r| r.get(0))
                    .unwrap();
                assert_eq!(ver, crate::store::migrations::CURRENT_SCHEMA_VERSION);
                conn.execute(
                    "INSERT INTO projects (id, name, pinned, sort_order, created_at)
                     VALUES ('p-leg', 'legacy-proj', 0, 1, '2026-01-01T00:00:00Z')",
                    [],
                )
                .unwrap();
                conn.execute(
                    "INSERT INTO sessions (id, project_id, title, kind, node_kind, node_target, root_path, cwd, preset_id, command, created_at, terminal_facts)
                     VALUES
                     ('s-agent', 'p-leg', 'Claude Legacy', 'local_agent_tui', 'local', '', '/tmp', '/tmp', 'claude-code', 'claude', '2026-01-01T00:00:00Z', NULL),
                     ('s-ssh', 'p-leg', 'GPU SSH', 'remote_ssh_shell', 'ssh', 'gpu-box', '/data', '/data', 'shell', 'ssh gpu-box', '2026-01-01T00:01:00Z', NULL),
                     ('s-ssh-custom', 'p-leg', 'SSH Claude', 'remote_ssh_shell', 'ssh', 'gpu-box', '/data', '/data', NULL, 'claude --continue', '2026-01-01T00:02:00Z', NULL),
                     ('s-node-custom', 'p-leg', 'Node Codex', 'remote_node_pty', 'remote_daemon', 'http://127.0.0.1:4748', '/data', '/data', NULL, 'codex', '2026-01-01T00:03:00Z', NULL)",
                    [],
                )
                .unwrap();
            })
            .await
            .unwrap();

        let sessions = state.list_stored_sessions(Some("p-leg")).await.unwrap();
        assert_eq!(sessions.len(), 4);

        let agent = sessions.iter().find(|s| s.id == "s-agent").unwrap();
        assert_eq!(agent.workload, SessionWorkload::AgentCli);
        assert_eq!(agent.facts.process, ProcessState::Stopped);
        assert_eq!(agent.facts.generation, "stored-s-agent");
        assert!(agent.capabilities.git && agent.capabilities.fs_write);

        // Wave 2: SSH NodeCore sessions now expose full git/fs + forwards capabilities.
        let ssh = sessions.iter().find(|s| s.id == "s-ssh").unwrap();
        assert_eq!(ssh.workload, SessionWorkload::Shell);
        assert_eq!(ssh.facts.process, ProcessState::Stopped);
        assert!(ssh.capabilities.fs_list && ssh.capabilities.forwards && ssh.capabilities.git);

        let ssh_custom = sessions.iter().find(|s| s.id == "s-ssh-custom").unwrap();
        assert_eq!(ssh_custom.workload, SessionWorkload::AgentCli);

        let node_custom = sessions.iter().find(|s| s.id == "s-node-custom").unwrap();
        assert_eq!(node_custom.workload, SessionWorkload::AgentCli);
        assert!(!node_custom.capabilities.forwards);

        // Decoupled forward_ssh_host on a RemoteDaemon session enables forwards.
        let mut with_fwd = node_custom.clone();
        with_fwd.forward_ssh_host = Some("bastion-tunnel".into());
        with_fwd.capabilities =
            SessionCapabilities::for_target(&with_fwd.node, with_fwd.forward_ssh_host.as_deref());
        assert!(with_fwd.capabilities.forwards);
        state.upsert_session(&with_fwd).await.unwrap();
        let reloaded = state
            .get_stored_session("s-node-custom")
            .await
            .unwrap()
            .unwrap();
        assert_eq!(reloaded.forward_ssh_host.as_deref(), Some("bastion-tunnel"));
        assert!(reloaded.capabilities.forwards);

        state.shutdown().await;
        std::fs::remove_dir_all(&dir).ok();
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn local_natural_exit_persists_across_hub_restart_and_rejects_stale_generation() {
        let dir = std::env::temp_dir().join(format!("hb-exit-persist-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();

        let (session_id, old_exit_facts, mut restarted_summary) = {
            let state = AppState::open(dir.clone(), "http://127.0.0.1:4747".into()).unwrap();
            let project = state
                .register_project(RegisterProjectRequest {
                    name: Some("exit-persist".into()),
                    root_path: None,
                    node: None,
                    forward_ssh_host: None,
                })
                .await
                .unwrap();

            let mut rx = state.events_tx.subscribe();
            let spawned = state
                .local_core
                .spawn_session(
                    crate::pty::SpawnSessionTarget {
                        forced_session_id: None,
                        node: NodeRef::Local,
                        root_path: dir.to_string_lossy().into_owned(),
                        forward_ssh_host: None,
                        title_locked: false,
                        repos: Vec::new(),
                        commands: Vec::new(),
                        forwards: Vec::new(),
                        parent_session_id: None,
                        role: None,
                    },
                    harbor_protocol::CreateSessionRequest {
                        project_id: project.id.clone(),
                        node: Some(NodeRef::Local),
                        root_path: Some(dir.to_string_lossy().into_owned()),
                        forward_ssh_host: None,
                        preset_id: None,
                        command: Some("/bin/sh".into()),
                        args: Some(vec!["-c".into(), "exit 7".into()]),
                        cwd_rel: None,
                        title: Some("Exit 7".into()),
                        commands: Vec::new(),
                        forwards: Vec::new(),
                        parent_session_id: None,
                        role: None,
                        cols: Some(80),
                        rows: Some(24),
                    },
                )
                .unwrap();
            state.upsert_session(&spawned).await.unwrap();
            if let Ok(uuid) = Uuid::parse_str(&spawned.id)
                && let Some(live) = state.local_core.session_summary(uuid)
                && live.facts.process != ProcessState::Running
                && live.facts.generation == spawned.facts.generation
            {
                state.persist_terminal_facts(&spawned.id, &live.facts);
            }

            let exited_facts = if let Some(stored) =
                state.get_stored_session(&spawned.id).await.unwrap()
                && stored.facts.process == ProcessState::Exited
            {
                stored.facts
            } else {
                tokio::time::timeout(std::time::Duration::from_secs(3), async {
                    loop {
                        if let Ok(WsServerEvent::SessionStateChanged { session_id, facts }) =
                            rx.recv().await
                            && session_id == spawned.id
                            && facts.process == ProcessState::Exited
                        {
                            break facts;
                        }
                    }
                })
                .await
                .unwrap()
            };
            assert_eq!(exited_facts.process, ProcessState::Exited);
            assert_eq!(exited_facts.exit_code, Some(7));
            state.shutdown().await;
            let sid = spawned.id.clone();
            (sid, exited_facts, spawned)
        };

        let reopened = AppState::open(dir.clone(), "http://127.0.0.1:4747".into()).unwrap();
        let after_restart = reopened
            .get_stored_session(&session_id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(after_restart.facts.process, ProcessState::Exited);
        assert_eq!(after_restart.facts.exit_code, Some(7));

        restarted_summary.facts.generation = "gen-restarted-2".into();
        restarted_summary.facts.seq = 0;
        restarted_summary.facts.process = ProcessState::Running;
        restarted_summary.facts.exit_code = None;
        reopened.upsert_session(&restarted_summary).await.unwrap();

        let mut stale_exit = old_exit_facts.clone();
        stale_exit.seq += 100;
        reopened.persist_terminal_facts(&session_id, &stale_exit);
        reopened.shutdown().await;

        let reopened_again = AppState::open(dir.clone(), "http://127.0.0.1:4747".into()).unwrap();
        let after_second_restart = reopened_again
            .get_stored_session(&session_id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(after_second_restart.facts.process, ProcessState::Stopped);
        assert_eq!(after_second_restart.facts.exit_code, None);
        reopened_again.shutdown().await;
        std::fs::remove_dir_all(&dir).ok();
    }
}
