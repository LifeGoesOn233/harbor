use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Instant;

use chrono::Utc;
use harbor_core::config::load_project_config;
use harbor_core::discovery::discover_project_repos;
use harbor_protocol::{
    CommandSpec, NodeRef, PortForwardSpec, ProcessState, Project, RegisterProjectRequest,
    SessionCapabilities, SessionFacts, SessionLocation, SessionSummary, SessionWorkload,
    TurnSource, TurnState, UpdateProjectRequest, WsServerEvent,
};
use rusqlite::{Connection, OptionalExtension, params};
use tokio::sync::broadcast;
use uuid::Uuid;

use crate::node::{NodeManager, normalize_endpoint};
use crate::pty::PtyManager;
use crate::ssh::SshManager;

#[derive(Clone)]
pub struct AppState {
    pub data_dir: PathBuf,
    pub started_at: Instant,
    db: Arc<Mutex<Connection>>,
    pub events_tx: broadcast::Sender<WsServerEvent>,
    pub pty: PtyManager,
    pub ssh: SshManager,
    pub nodes: NodeManager,
}

fn persist_exit(db: &Mutex<Connection>, id: &str, facts: &harbor_protocol::SessionFacts) {
    let conn = db.lock().expect("session database lock");
    if let Err(error) = conn.execute(
        "UPDATE sessions SET terminal_facts = ?1
         WHERE id = ?2 AND json_extract(terminal_facts, '$.generation') = ?3
           AND json_extract(terminal_facts, '$.seq') <= json_extract(?1, '$.seq')",
        params![serde_json::to_string(facts).expect("serialize facts"), id, facts.generation],
    ) {
        tracing::warn!(%error, "failed to persist process exit");
    }
}

impl AppState {
    pub fn open(data_dir: PathBuf, daemon_url: String) -> Result<Self, Box<dyn std::error::Error>> {
        std::fs::create_dir_all(&data_dir)?;
        let db_path = data_dir.join("state.db");
        let conn = Connection::open(db_path)?;

        init_and_migrate_db(&conn)?;

        let (events_tx, _) = broadcast::channel(1024);
        let db = Arc::new(Mutex::new(conn));
        let exit_db = db.clone();
        let mut pty = PtyManager::new(events_tx.clone(), daemon_url);
        pty.on_exit = Some(Arc::new(move |id, facts| {
            persist_exit(&exit_db, &id.to_string(), facts);
        }));
        let ssh = SshManager::new(events_tx.clone());
        let nodes = NodeManager::new(events_tx.clone());

        if tokio::runtime::Handle::try_current().is_ok() {
            let db_bg = db.clone();
            let mut rx = events_tx.subscribe();
            tokio::spawn(async move {
                loop {
                    match rx.recv().await {
                        Ok(WsServerEvent::SessionTitleChanged { session_id, title }) => {
                            if let Ok(conn) = db_bg.lock() {
                                let _ = conn.execute(
                                    "UPDATE sessions SET title = ?1 WHERE id = ?2 AND title_locked = 0",
                                    params![title, session_id],
                                );
                            }
                        }
                        Ok(WsServerEvent::SessionStateChanged { session_id, facts })
                            if facts.process != ProcessState::Running =>
                        {
                            persist_exit(&db_bg, &session_id, &facts);
                        }
                        Ok(_) => {}
                        Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => continue,
                        Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
                    }
                }
            });
        }

        Ok(Self {
            data_dir,
            started_at: Instant::now(),
            db,
            events_tx,
            pty,
            ssh,
            nodes,
        })
    }

    pub async fn list_projects(&self) -> Result<Vec<Project>, String> {
        let conn = self.db.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn
            .prepare(
                "SELECT id, name, pinned, archived, created_at, icon_revision
                 FROM projects
                 ORDER BY pinned DESC, sort_order ASC, created_at DESC",
            )
            .map_err(|e| e.to_string())?;

        let rows = stmt
            .query_map([], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, i64>(2)? != 0,
                    row.get::<_, i64>(3)? != 0,
                    row.get::<_, String>(4)?,
                    row.get::<_, Option<String>>(5)?,
                ))
            })
            .map_err(|e| e.to_string())?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())?;

        let mut projects = Vec::with_capacity(rows.len());
        for (id, name, pinned, archived, created_at, icon_revision) in rows {
            let locations = load_project_locations(&conn, &id)?;
            projects.push(Project {
                id,
                name,
                pinned,
                archived,
                icon_revision,
                locations,
                created_at,
            });
        }
        Ok(projects)
    }

    pub fn project_icon(&self, id: &str) -> Result<Option<(String, Vec<u8>)>, String> {
        let conn = self.db.lock().map_err(|e| e.to_string())?;
        conn.query_row(
            "SELECT icon_revision, icon_png FROM projects WHERE id = ?1 AND icon_png IS NOT NULL",
            [id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()
        .map_err(|e| e.to_string())
    }

    pub fn set_project_icon(&self, id: &str, png: Option<&[u8]>) -> Result<Option<Project>, String> {
        let conn = self.db.lock().map_err(|e| e.to_string())?;
        let revision = png.map(|_| Uuid::new_v4().to_string());
        let changed = conn.execute(
            "UPDATE projects SET icon_png = ?1, icon_revision = ?2 WHERE id = ?3",
            params![png, revision, id],
        ).map_err(|e| e.to_string())?;
        if changed == 0 {
            return Ok(None);
        }
        let _ = self.events_tx.send(WsServerEvent::ProjectsChanged);
        Self::load_project(&conn, id)
    }

    pub async fn get_project(&self, id: &str) -> Result<Option<Project>, String> {
        let conn = self.db.lock().map_err(|e| e.to_string())?;
        Self::load_project(&conn, id)
    }

    fn load_project(conn: &Connection, id: &str) -> Result<Option<Project>, String> {
        let found = conn
            .query_row(
                "SELECT id, name, pinned, archived, created_at, icon_revision FROM projects WHERE id = ?1",
                params![id],
                |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, String>(1)?,
                        row.get::<_, i64>(2)? != 0,
                        row.get::<_, i64>(3)? != 0,
                        row.get::<_, String>(4)?,
                        row.get::<_, Option<String>>(5)?,
                    ))
                },
            )
            .optional()
            .map_err(|e| e.to_string())?;

        match found {
            Some((id, name, pinned, archived, created_at, icon_revision)) => {
                let locations = load_project_locations(conn, &id)?;
                Ok(Some(Project {
                    id,
                    name,
                    pinned,
                    archived,
                    icon_revision,
                    locations,
                    created_at,
                }))
            }
            None => Ok(None),
        }
    }

    pub async fn register_project(&self, req: RegisterProjectRequest) -> Result<Project, (u16, String)> {
        let initial_root = req
            .root_path
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty());

        let (project_name, initial_locations) = if let Some(raw_path) = initial_root {
            let node = req.node.unwrap_or(NodeRef::Local);
            let mut extra_locations: Vec<PendingLocation> = Vec::new();
            let (derived_name, resolved_node, resolved_root, commands) = match node {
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
                            extra_locations.push(PendingLocation {
                                label: remote.name,
                                node: NodeRef::Ssh {
                                    ssh_host: remote.ssh_host,
                                },
                                root_path: remote.remote_path,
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
                    (name, NodeRef::Local, canonical_str, cmds)
                }
                NodeRef::Ssh { ssh_host } => {
                    let host = ssh_host.trim().to_string();
                    if host.is_empty() {
                        return Err((400, "SSH host cannot be empty".into()));
                    }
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
                    (name, NodeRef::Ssh { ssh_host: host }, raw_path.to_string(), Vec::new())
                }
                NodeRef::RemoteDaemon { endpoint } => {
                    let norm = normalize_endpoint(&endpoint);
                    if norm.is_empty() {
                        return Err((400, "Harbor Node endpoint cannot be empty".into()));
                    }
                    let client = self.nodes.client_for(&norm);
                    let _ = client.discover(raw_path).await.map_err(|e| (502, e))?;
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
                        Vec::new(),
                    )
                }
            };
            let mut all = vec![PendingLocation {
                label: derived_name.clone(),
                node: resolved_node,
                root_path: resolved_root,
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

        let project_id = Uuid::new_v4().to_string();
        let created_at = Utc::now().to_rfc3339();
        {
            let conn = self.db.lock().map_err(|e| (500, e.to_string()))?;
            let next_sort_order: i64 = conn
                .query_row(
                    "SELECT COALESCE(MIN(sort_order), 1) - 1 FROM projects",
                    [],
                    |row| row.get(0),
                )
                .unwrap_or(0);
            conn.execute(
                "INSERT INTO projects (id, name, pinned, sort_order, created_at) VALUES (?1, ?2, 0, ?3, ?4)",
                params![&project_id, &project_name, next_sort_order, &created_at],
            )
            .map_err(|e| (500, e.to_string()))?;

            for loc in &initial_locations {
                insert_or_update_location_conn(&conn, &project_id, loc, &created_at)
                    .map_err(|e| (500, e))?;
            }
        }

        let _ = self.events_tx.send(WsServerEvent::ProjectsChanged);
        self.get_project(&project_id)
            .await
            .map_err(|e| (500, e))?
            .ok_or_else(|| (500, "Failed to reload created project".into()))
    }

    pub async fn update_project(
        &self,
        id: &str,
        req: UpdateProjectRequest,
    ) -> Result<Option<Project>, (u16, String)> {
        let next_name_opt = if let Some(raw) = req.name {
            let trimmed = raw.trim().to_string();
            if trimmed.is_empty() {
                return Err((400, "Project name cannot be empty".into()));
            }
            Some(trimmed)
        } else {
            None
        };

        let found = {
            let conn = self.db.lock().map_err(|e| (500, e.to_string()))?;
            let current = conn
                .query_row(
                    "SELECT name, pinned, archived FROM projects WHERE id = ?1",
                    params![id],
                    |row| {
                        Ok((
                            row.get::<_, String>(0)?,
                            row.get::<_, i64>(1)? != 0,
                            row.get::<_, i64>(2)? != 0,
                        ))
                    },
                )
                .optional()
                .map_err(|e| (500, e.to_string()))?;

            let Some((curr_name, curr_pinned, curr_archived)) = current else {
                return Ok(None);
            };

            let next_name = next_name_opt.unwrap_or(curr_name);
            let next_pinned = req.pinned.unwrap_or(curr_pinned);
            let next_archived = req.archived.unwrap_or(curr_archived);
            conn.execute(
                "UPDATE projects SET name = ?1, pinned = ?2, archived = ?3 WHERE id = ?4",
                params![&next_name, i64::from(next_pinned), i64::from(next_archived), id],
            )
            .map_err(|e| (500, e.to_string()))?;
            true
        };

        if !found {
            return Ok(None);
        }

        if req.archived == Some(true) {
            for stopped in self.pty.kill_project_sessions(id) {
                self.upsert_session(&stopped).map_err(|msg| (500, msg))?;
            }
            if let Ok(stored) = self.list_stored_sessions(Some(id)) {
                for s in stored {
                    if let (NodeRef::RemoteDaemon { endpoint }, Ok(uuid)) =
                        (&s.node, Uuid::parse_str(&s.id))
                    {
                        let client = self.nodes.client_for(endpoint);
                        if let Ok((_, Some(stopped))) = client.kill_session(uuid).await {
                            let mut summary = s.clone();
                            summary.facts = stopped.facts;
                            self.upsert_session(&summary).map_err(|msg| (500, msg))?;
                        }
                        self.nodes.unregister_session(uuid);
                    }
                }
            }
            self.ssh.stop_project_forwards(id).await;
            let _ = self.events_tx.send(WsServerEvent::SessionsChanged {
                project_id: id.to_string(),
            });
        }

        let _ = self.events_tx.send(WsServerEvent::ProjectsChanged);
        self.get_project(id).await.map_err(|e| (500, e))
    }

    pub async fn reorder_projects(&self, project_ids: &[String]) -> Result<(), String> {
        {
            let conn = self.db.lock().map_err(|e| e.to_string())?;
            for (idx, pid) in project_ids.iter().enumerate() {
                conn.execute(
                    "UPDATE projects SET sort_order = ?1 WHERE id = ?2",
                    params![idx as i64, pid],
                )
                .map_err(|e| e.to_string())?;
            }
        }
        let _ = self.events_tx.send(WsServerEvent::ProjectsChanged);
        Ok(())
    }

    pub async fn delete_project(&self, id: &str) -> Result<bool, String> {
        self.pty.kill_project_sessions(id);
        let remote_targets: Vec<(Uuid, String)> = {
            let stored = self.list_stored_sessions(Some(id))?;
            stored
                .into_iter()
                .filter_map(|s| match s.node {
                    NodeRef::RemoteDaemon { endpoint } => {
                        Uuid::parse_str(&s.id).ok().map(|uuid| (uuid, endpoint))
                    }
                    _ => None,
                })
                .collect()
        };
        for (uuid, endpoint) in remote_targets {
            let client = self.nodes.client_for(&endpoint);
            let _ = client.kill_session(uuid).await;
            self.nodes.unregister_session(uuid);
        }
        self.ssh.stop_project_forwards(id).await;

        let affected = {
            let conn = self.db.lock().map_err(|e| e.to_string())?;
            conn.execute("DELETE FROM sessions WHERE project_id = ?1", params![id])
                .map_err(|e| e.to_string())?;
            conn.execute(
                "DELETE FROM project_locations WHERE project_id = ?1",
                params![id],
            )
            .map_err(|e| e.to_string())?;
            conn.execute("DELETE FROM projects WHERE id = ?1", params![id])
                .map_err(|e| e.to_string())?
        };
        if affected > 0 {
            let _ = self.events_tx.send(WsServerEvent::ProjectsChanged);
            let _ = self.events_tx.send(WsServerEvent::SessionsChanged {
                project_id: id.to_string(),
            });
        }
        Ok(affected > 0)
    }

    pub fn record_project_location(
        &self,
        project_id: &str,
        label: &str,
        node: &NodeRef,
        root_path: &str,
        commands: &[CommandSpec],
        forwards: &[PortForwardSpec],
    ) -> bool {
        let Ok(conn) = self.db.lock() else {
            return false;
        };
        let now = Utc::now().to_rfc3339();
        let loc = PendingLocation {
            label: label.to_string(),
            node: node.clone(),
            root_path: root_path.to_string(),
            commands: commands.to_vec(),
            forwards: forwards.to_vec(),
        };
        insert_or_update_location_conn(&conn, project_id, &loc, &now).unwrap_or(false)
    }

    pub fn persist_terminal_facts(&self, id: &str, facts: &harbor_protocol::SessionFacts) {
        persist_exit(&self.db, id, facts);
    }

    pub fn upsert_session(&self, summary: &SessionSummary) -> Result<(), String> {
        let conn = self.db.lock().map_err(|e| e.to_string())?;
        let (node_kind, node_target) = encode_node_ref(&summary.node);
        let kind_str = encode_session_workload(summary.workload);
        let args_json = serde_json::to_string(&summary.args).unwrap_or_else(|_| "[]".into());
        let cmds_json = serde_json::to_string(&summary.commands).unwrap_or_else(|_| "[]".into());
        let fwds_json = serde_json::to_string(&summary.forwards).unwrap_or_else(|_| "[]".into());
        let facts_json = serde_json::to_string(&summary.facts).expect("serialize facts");

        conn.execute(
            "INSERT INTO sessions (id, project_id, title, kind, node_kind, node_target, root_path, cwd, preset_id, command, args_json, commands_json, forwards_json, archived, created_at, terminal_facts)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16)
             ON CONFLICT(id) DO UPDATE SET
               title = excluded.title,
               kind = excluded.kind,
               node_kind = excluded.node_kind,
               node_target = excluded.node_target,
               root_path = excluded.root_path,
               cwd = excluded.cwd,
               preset_id = excluded.preset_id,
               command = excluded.command,
               args_json = excluded.args_json,
               commands_json = excluded.commands_json,
               forwards_json = excluded.forwards_json,
               archived = excluded.archived,
               terminal_facts = CASE
                 WHEN json_extract(sessions.terminal_facts, '$.generation') = json_extract(excluded.terminal_facts, '$.generation')
                   AND json_extract(sessions.terminal_facts, '$.seq') > json_extract(excluded.terminal_facts, '$.seq')
                 THEN sessions.terminal_facts ELSE excluded.terminal_facts END",
            params![
                &summary.id,
                &summary.project_id,
                &summary.title,
                kind_str,
                &node_kind,
                &node_target,
                &summary.root_path,
                &summary.cwd,
                &summary.preset_id,
                &summary.command,
                &args_json,
                &cmds_json,
                &fwds_json,
                i64::from(summary.archived),
                &summary.created_at,
                facts_json
            ],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    pub fn list_stored_sessions(&self, project_id: Option<&str>) -> Result<Vec<SessionSummary>, String> {
        let conn = self.db.lock().map_err(|e| e.to_string())?;
        let sql = if project_id.is_some() {
            "SELECT id, project_id, title, kind, node_kind, node_target, root_path, cwd, preset_id, command, args_json, commands_json, forwards_json, created_at, archived, terminal_facts
             FROM sessions WHERE project_id = ?1 ORDER BY created_at ASC"
        } else {
            "SELECT id, project_id, title, kind, node_kind, node_target, root_path, cwd, preset_id, command, args_json, commands_json, forwards_json, created_at, archived, terminal_facts
             FROM sessions ORDER BY created_at ASC"
        };
        let mut stmt = conn.prepare(sql).map_err(|e| e.to_string())?;
        let rows = if let Some(pid) = project_id {
            stmt.query_map(params![pid], map_stored_session_row)
        } else {
            stmt.query_map([], map_stored_session_row)
        }
        .map_err(|e| e.to_string())?;

        rows.collect::<Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())
    }

    pub fn get_stored_session(&self, id: &str) -> Result<Option<SessionSummary>, String> {
        let conn = self.db.lock().map_err(|e| e.to_string())?;
        conn.query_row(
            "SELECT id, project_id, title, kind, node_kind, node_target, root_path, cwd, preset_id, command, args_json, commands_json, forwards_json, created_at, archived, terminal_facts
             FROM sessions WHERE id = ?1",
            params![id],
            map_stored_session_row,
        )
        .optional()
        .map_err(|e| e.to_string())
    }

    /// Returns the persisted remote node endpoint when a session may still be live on that node.
    pub fn remote_owner_for_kill(&self, id: &str) -> Option<String> {
        let conn = self.db.lock().ok()?;
        let (node_kind, node_target, facts_raw): (String, String, Option<String>) = conn
            .query_row(
                "SELECT node_kind, node_target, terminal_facts FROM sessions WHERE id = ?1",
                params![id],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .optional()
            .ok()??;
        if node_kind != "remote_daemon" {
            return None;
        }
        let endpoint = normalize_endpoint(&node_target);
        if endpoint.is_empty() {
            return None;
        }
        if let Some(raw) = facts_raw
            && let Ok(facts) = serde_json::from_str::<SessionFacts>(&raw)
            && facts.process == ProcessState::Stopped
            && !facts.generation.starts_with("stored-")
        {
            return None;
        }
        Some(endpoint)
    }

    pub fn set_session_archived(&self, id: &str, archived: bool) -> Result<bool, String> {
        let conn = self.db.lock().map_err(|e| e.to_string())?;
        let affected = conn
            .execute(
                "UPDATE sessions SET archived = ?1 WHERE id = ?2",
                params![i64::from(archived), id],
            )
            .map_err(|e| e.to_string())?;
        Ok(affected > 0)
    }

    pub fn update_session_title(
        &self,
        id: &str,
        title: &str,
        lock_title: bool,
    ) -> Result<bool, String> {
        let conn = self.db.lock().map_err(|e| e.to_string())?;
        let affected = if lock_title {
            conn.execute(
                "UPDATE sessions SET title = ?1, title_locked = 1 WHERE id = ?2",
                params![title, id],
            )
        } else {
            conn.execute(
                "UPDATE sessions SET title = ?1 WHERE id = ?2 AND title_locked = 0",
                params![title, id],
            )
        }
        .map_err(|e| e.to_string())?;
        Ok(affected > 0)
    }

    pub fn is_session_title_locked(&self, id: &str) -> bool {
        let Ok(conn) = self.db.lock() else {
            return false;
        };
        conn.query_row(
            "SELECT title_locked FROM sessions WHERE id = ?1",
            params![id],
            |row| row.get::<_, i64>(0),
        )
        .map(|v| v != 0)
        .unwrap_or(false)
    }

    pub fn delete_stored_session(&self, id: &str) -> Result<bool, String> {
        let conn = self.db.lock().map_err(|e| e.to_string())?;
        let affected = conn
            .execute("DELETE FROM sessions WHERE id = ?1", params![id])
            .map_err(|e| e.to_string())?;
        Ok(affected > 0)
    }

    pub async fn hydrate_session(&self, mut s: SessionSummary) -> SessionSummary {
        s.capabilities = SessionCapabilities::for_node(&s.node);
        match &s.node {
            NodeRef::Local => {
                let root = PathBuf::from(&s.root_path);
                if root.is_dir() {
                    if s.repos.is_empty()
                        && let Ok(repos) = discover_project_repos(&root)
                    {
                        s.repos = repos;
                    }
                    if s.commands.is_empty()
                        && let Ok(Some(cfg)) = load_project_config(&root)
                    {
                        s.commands = cfg.commands.into_iter().map(Into::into).collect();
                    }
                }
            }
            NodeRef::RemoteDaemon { endpoint } => {
                if s.repos.is_empty() {
                    let client = self.nodes.client_for(endpoint);
                    if let Ok(disc) = client.discover(&s.root_path).await {
                        s.repos = disc.repos;
                    }
                }
            }
            NodeRef::Ssh { .. } => {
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
        s
    }

    pub fn remote_node_endpoints(&self) -> Vec<String> {
        let mut set = HashSet::new();
        if let Ok(conn) = self.db.lock() {
            for sql in [
                "SELECT DISTINCT node_target FROM sessions WHERE node_kind = 'remote_daemon' AND node_target != ''",
                "SELECT DISTINCT node_target FROM project_locations WHERE node_kind = 'remote_daemon' AND node_target != ''",
            ] {
                if let Ok(mut stmt) = conn.prepare(sql)
                    && let Ok(rows) = stmt.query_map([], |row| row.get::<_, String>(0))
                {
                    for ep in rows.flatten() {
                        set.insert(normalize_endpoint(&ep));
                    }
                }
            }
        }
        for ep in self.nodes.known_endpoints() {
            set.insert(normalize_endpoint(&ep));
        }
        set.into_iter().filter(|s| !s.is_empty()).collect()
    }

    pub async fn shutdown(&self) {
        for session in self.pty.list_sessions(None) {
            if let Ok(id) = Uuid::parse_str(&session.id)
                && let Ok(Some(stopped)) = self.pty.kill_session(id)
            {
                self.persist_terminal_facts(&session.id, &stopped.facts);
            }
        }
        self.pty.kill_all_sessions();
        self.ssh.shutdown_all().await;
        self.nodes.shutdown_all().await;
    }
}

pub fn validate_local_dir(raw_root_path: &str) -> Result<PathBuf, (u16, String)> {
    let expanded = expand_tilde(raw_root_path.trim());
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

fn init_and_migrate_db(conn: &Connection) -> Result<(), Box<dyn std::error::Error>> {
    conn.execute_batch("PRAGMA journal_mode = WAL;")?;

    let has_projects_table: bool = conn
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='projects')",
            [],
            |r| r.get(0),
        )?;

    let projects_has_legacy_root_path = if has_projects_table {
        let mut stmt = conn.prepare("PRAGMA table_info(projects)")?;
        let cols: Vec<String> = stmt
            .query_map([], |r| r.get::<_, String>(1))?
            .collect::<Result<Vec<_>, _>>()?;
        cols.iter().any(|c| c == "root_path")
    } else {
        false
    };

    conn.execute_batch(
        "
        CREATE TABLE IF NOT EXISTS project_locations (
            id            TEXT PRIMARY KEY,
            project_id    TEXT NOT NULL,
            label         TEXT NOT NULL,
            node_kind     TEXT NOT NULL,
            node_target   TEXT NOT NULL DEFAULT '',
            root_path     TEXT NOT NULL,
            commands_json TEXT NOT NULL DEFAULT '[]',
            forwards_json TEXT NOT NULL DEFAULT '[]',
            created_at    TEXT NOT NULL,
            UNIQUE(project_id, node_kind, node_target, root_path)
        );
        CREATE TABLE IF NOT EXISTS sessions (
            id            TEXT PRIMARY KEY,
            project_id    TEXT NOT NULL,
            title         TEXT NOT NULL,
            kind          TEXT NOT NULL,
            node_kind     TEXT NOT NULL,
            node_target   TEXT NOT NULL DEFAULT '',
            root_path     TEXT NOT NULL,
            cwd           TEXT NOT NULL,
            preset_id     TEXT,
            command       TEXT NOT NULL,
            args_json     TEXT NOT NULL DEFAULT '[]',
            commands_json TEXT NOT NULL DEFAULT '[]',
            forwards_json TEXT NOT NULL DEFAULT '[]',
            created_at    TEXT NOT NULL
        );
        ",
    )?;

    if projects_has_legacy_root_path {
        let has_workspaces_table: bool = conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='workspaces')",
            [],
            |r| r.get(0),
        )?;

        conn.execute_batch(
            "
            CREATE TABLE projects_v3 (
                id          TEXT PRIMARY KEY,
                name        TEXT NOT NULL,
                pinned      INTEGER NOT NULL DEFAULT 0,
                created_at  TEXT NOT NULL
            );
            INSERT INTO projects_v3 (id, name, pinned, created_at)
                SELECT id, name, pinned, created_at FROM projects;
            ",
        )?;

        if has_workspaces_table {
            conn.execute_batch(
                "
                INSERT OR IGNORE INTO project_locations
                    (id, project_id, label, node_kind, node_target, root_path, commands_json, forwards_json, created_at)
                SELECT id, project_id, name, node_kind, node_target, root_path, commands_json, forwards_json, created_at
                FROM workspaces;
                DROP TABLE workspaces;
                ",
            )?;
        }

        // Also seed legacy local `projects.root_path` rows that never had a workspaces entry.
        let mut stmt = conn.prepare(
            "SELECT id, name, root_path, created_at
             FROM projects
             WHERE root_path NOT LIKE 'virtual://%' AND root_path != ''",
        )?;
        let rows = stmt
            .query_map([], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, String>(3)?,
                ))
            })?
            .collect::<Result<Vec<_>, _>>()?;
        drop(stmt);

        for (project_id, name, root_path, created_at) in rows {
            let loc_id = Uuid::new_v4().to_string();
            conn.execute(
                "INSERT OR IGNORE INTO project_locations
                 (id, project_id, label, node_kind, node_target, root_path, commands_json, forwards_json, created_at)
                 VALUES (?1, ?2, ?3, 'local', '', ?4, '[]', '[]', ?5)",
                params![&loc_id, &project_id, &name, &root_path, &created_at],
            )?;
        }

        conn.execute_batch(
            "
            DROP TABLE projects;
            ALTER TABLE projects_v3 RENAME TO projects;
            ",
        )?;
    } else if !has_projects_table {
        conn.execute_batch(
            "
            CREATE TABLE projects (
                id          TEXT PRIMARY KEY,
                name        TEXT NOT NULL,
                pinned      INTEGER NOT NULL DEFAULT 0,
                sort_order  INTEGER NOT NULL DEFAULT 0,
                created_at  TEXT NOT NULL
            );
            ",
        )?;
    }

    if !table_has_column(conn, "projects", "sort_order")? {
        conn.execute_batch("ALTER TABLE projects ADD COLUMN sort_order INTEGER NOT NULL DEFAULT 0;")?;
        let mut stmt = conn.prepare("SELECT id FROM projects ORDER BY pinned DESC, created_at DESC")?;
        let ids: Vec<String> = stmt
            .query_map([], |r| r.get::<_, String>(0))?
            .collect::<Result<Vec<_>, _>>()?;
        drop(stmt);
        for (idx, pid) in ids.iter().enumerate() {
            conn.execute(
                "UPDATE projects SET sort_order = ?1 WHERE id = ?2",
                params![(idx + 1) as i64, pid],
            )?;
        }
    }

    if !table_has_column(conn, "projects", "archived")? {
        conn.execute_batch("ALTER TABLE projects ADD COLUMN archived INTEGER NOT NULL DEFAULT 0;")?;
    }

    if !table_has_column(conn, "projects", "icon_revision")? {
        conn.execute_batch("ALTER TABLE projects ADD COLUMN icon_revision TEXT;")?;
    }
    if !table_has_column(conn, "projects", "icon_png")? {
        conn.execute_batch("ALTER TABLE projects ADD COLUMN icon_png BLOB;")?;
    }

    if !table_has_column(conn, "sessions", "title_locked")? {
        conn.execute_batch("ALTER TABLE sessions ADD COLUMN title_locked INTEGER NOT NULL DEFAULT 0;")?;
    }

    if !table_has_column(conn, "sessions", "terminal_facts")? {
        conn.execute_batch("ALTER TABLE sessions ADD COLUMN terminal_facts TEXT;")?;
    }
    if !table_has_column(conn, "sessions", "archived")? {
        conn.execute_batch("ALTER TABLE sessions ADD COLUMN archived INTEGER NOT NULL DEFAULT 0;")?;
    }

    Ok(())
}

fn table_has_column(conn: &Connection, table: &str, column: &str) -> Result<bool, rusqlite::Error> {
    let mut stmt = conn.prepare(&format!("PRAGMA table_info({table})"))?;
    let cols: Vec<String> = stmt
        .query_map([], |r| r.get::<_, String>(1))?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(cols.iter().any(|c| c == column))
}

fn encode_node_ref(node: &NodeRef) -> (&'static str, String) {
    match node {
        NodeRef::Local => ("local", String::new()),
        NodeRef::Ssh { ssh_host } => ("ssh", ssh_host.clone()),
        NodeRef::RemoteDaemon { endpoint } => ("remote_daemon", normalize_endpoint(endpoint)),
    }
}

fn decode_node_ref(kind: &str, target: &str) -> NodeRef {
    match kind {
        "ssh" => NodeRef::Ssh {
            ssh_host: target.to_string(),
        },
        "remote_daemon" => NodeRef::RemoteDaemon {
            endpoint: target.to_string(),
        },
        _ => NodeRef::Local,
    }
}

fn encode_session_workload(workload: SessionWorkload) -> &'static str {
    match workload {
        SessionWorkload::AgentCli => "agent_cli",
        SessionWorkload::Shell => "shell",
    }
}

fn decode_session_workload(kind: &str, preset_id: Option<&str>) -> SessionWorkload {
    match kind {
        "agent_cli" | "local_agent_tui" => SessionWorkload::AgentCli,
        "shell" | "local_shell" => SessionWorkload::Shell,
        "remote_ssh_shell" | "remote_node_pty" => {
            if preset_id == Some("shell") {
                SessionWorkload::Shell
            } else {
                SessionWorkload::AgentCli
            }
        }
        _ => SessionWorkload::Shell,
    }
}

fn synthesized_stopped_facts(id: &str) -> SessionFacts {
    SessionFacts {
        generation: format!("stored-{id}"),
        seq: 0,
        process: ProcessState::Stopped,
        turn: TurnState::Unknown,
        source: TurnSource::None,
        exit_code: None,
        turn_id: None,
        request_id: None,
        last_turn_outcome: None,
        activity: None,
    }
}

fn map_stored_session_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<SessionSummary> {
    let id: String = row.get(0)?;
    let kind_raw: String = row.get(3)?;
    let node_kind: String = row.get(4)?;
    let node_target: String = row.get(5)?;
    let preset_id: Option<String> = row.get(8)?;
    let args_json: String = row.get(10)?;
    let cmds_json: String = row.get(11)?;
    let fwds_json: String = row.get(12)?;
    let archived: i64 = row.get(14)?;
    let facts = row
        .get::<_, Option<String>>(15)?
        .and_then(|s| serde_json::from_str::<SessionFacts>(&s).ok())
        .filter(|f| f.process != ProcessState::Running)
        .unwrap_or_else(|| synthesized_stopped_facts(&id));
    let node = decode_node_ref(&node_kind, &node_target);
    let capabilities = SessionCapabilities::for_node(&node);
    Ok(SessionSummary {
        id,
        project_id: row.get(1)?,
        title: row.get(2)?,
        workload: decode_session_workload(&kind_raw, preset_id.as_deref()),
        capabilities,
        node,
        root_path: row.get(6)?,
        cwd: row.get(7)?,
        preset_id,
        command: row.get(9)?,
        args: serde_json::from_str(&args_json).unwrap_or_default(),
        facts,
        repos: Vec::new(),
        commands: serde_json::from_str(&cmds_json).unwrap_or_default(),
        forwards: serde_json::from_str(&fwds_json).unwrap_or_default(),
        archived: archived != 0,
        created_at: row.get(13)?,
    })
}

struct PendingLocation {
    label: String,
    node: NodeRef,
    root_path: String,
    commands: Vec<CommandSpec>,
    forwards: Vec<PortForwardSpec>,
}

fn insert_or_update_location_conn(
    conn: &Connection,
    project_id: &str,
    loc: &PendingLocation,
    created_at: &str,
) -> Result<bool, String> {
    let (node_kind, node_target) = encode_node_ref(&loc.node);
    let cmd_json = serde_json::to_string(&loc.commands).unwrap_or_else(|_| "[]".into());
    let fwd_json = serde_json::to_string(&loc.forwards).unwrap_or_else(|_| "[]".into());
    let existing = conn
        .query_row(
            "SELECT commands_json, forwards_json
             FROM project_locations
             WHERE project_id = ?1 AND node_kind = ?2 AND node_target = ?3 AND root_path = ?4",
            params![project_id, &node_kind, &node_target, &loc.root_path],
            |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)),
        )
        .optional()
        .map_err(|e| e.to_string())?;

    if let Some((prev_cmd, prev_fwd)) = existing {
        let next_cmd = if cmd_json != "[]" { &cmd_json } else { &prev_cmd };
        let next_fwd = if fwd_json != "[]" { &fwd_json } else { &prev_fwd };
        if next_cmd == &prev_cmd && next_fwd == &prev_fwd {
            return Ok(false);
        }
        conn.execute(
            "UPDATE project_locations
             SET commands_json = ?1, forwards_json = ?2
             WHERE project_id = ?3 AND node_kind = ?4 AND node_target = ?5 AND root_path = ?6",
            params![
                next_cmd,
                next_fwd,
                project_id,
                &node_kind,
                &node_target,
                &loc.root_path
            ],
        )
        .map_err(|e| e.to_string())?;
        return Ok(true);
    }

    let id = Uuid::new_v4().to_string();
    conn.execute(
        "INSERT INTO project_locations
            (id, project_id, label, node_kind, node_target, root_path, commands_json, forwards_json, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
        params![
            &id,
            project_id,
            &loc.label,
            &node_kind,
            &node_target,
            &loc.root_path,
            &cmd_json,
            &fwd_json,
            created_at
        ],
    )
    .map_err(|e| e.to_string())?;
    Ok(true)
}

fn load_project_locations(
    conn: &Connection,
    project_id: &str,
) -> Result<Vec<SessionLocation>, String> {
    let mut stmt = conn
        .prepare(
            "SELECT id, label, node_kind, node_target, root_path, commands_json, forwards_json
             FROM project_locations
             WHERE project_id = ?1
             ORDER BY created_at ASC",
        )
        .map_err(|e| e.to_string())?;

    let rows = stmt
        .query_map(params![project_id], |row| {
            let nk: String = row.get(2)?;
            let nt: String = row.get(3)?;
            let cmd_json: String = row.get(5)?;
            let fwd_json: String = row.get(6)?;
            Ok(SessionLocation {
                id: row.get(0)?,
                label: row.get(1)?,
                node: decode_node_ref(&nk, &nt),
                root_path: row.get(4)?,
                commands: serde_json::from_str(&cmd_json).unwrap_or_default(),
                forwards: serde_json::from_str(&fwd_json).unwrap_or_default(),
            })
        })
        .map_err(|e| e.to_string())?;

    rows.collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())
}

fn expand_tilde(path: &str) -> PathBuf {
    if let Some(rest) = path.strip_prefix("~/")
        && let Some(home) = std::env::var_os("HOME")
    {
        return PathBuf::from(home).join(rest);
    }
    if path == "~"
        && let Some(home) = std::env::var_os("HOME")
    {
        return PathBuf::from(home);
    }
    PathBuf::from(path)
}

#[cfg(test)]
mod tests {
    use super::*;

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

        // Re-opening migrated DB must succeed idempotently.
        drop(state);
        let state2 = AppState::open(dir.clone(), "http://127.0.0.1:4747".into()).unwrap();
        assert_eq!(state2.list_projects().await.unwrap().len(), 1);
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
            })
            .await
            .unwrap();
        tokio::time::sleep(std::time::Duration::from_millis(5)).await;
        let p2 = state
            .register_project(RegisterProjectRequest {
                name: Some("second".into()),
                root_path: None,
                node: None,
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
                root_path: dir.to_string_lossy().into_owned(),
                preset_id: Some("shell".into()),
                command: "/bin/bash".into(),
                args: vec!["-l".into()],
                cwd: dir.to_string_lossy().into_owned(),
                repos: Vec::new(),
                commands: Vec::new(),
                forwards: Vec::new(),
                archived: false,
                created_at: Utc::now().to_rfc3339(),
            })
            .unwrap();
        assert!(!state.get_stored_session(&sid).unwrap().unwrap().archived);
        assert!(state.set_session_archived(&sid, true).unwrap());
        assert!(state.get_stored_session(&sid).unwrap().unwrap().archived);
        assert!(state.set_session_archived(&sid, false).unwrap());
        assert!(!state.get_stored_session(&sid).unwrap().unwrap().archived);
        assert!(state.update_session_title(&sid, "Review Shell", true).unwrap());
        assert_eq!(
            state.get_stored_session(&sid).unwrap().unwrap().title,
            "Review Shell"
        );
        // Once manually locked, non-locked background updates must not overwrite user title.
        assert!(!state.update_session_title(&sid, "Ignored OSC Title", false).unwrap());
        assert_eq!(
            state.get_stored_session(&sid).unwrap().unwrap().title,
            "Review Shell"
        );

        state.reorder_projects(&[p2.id.clone(), p1.id.clone()]).await.unwrap();
        let reordered = state.list_projects().await.unwrap();
        // Pinned p1 still comes before unpinned p2; verify unpinned reorder works too
        assert_eq!(reordered[0].id, p1.id);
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
        state.reorder_projects(&[p2.id.clone(), p1.id.clone()]).await.unwrap();
        let after = state.list_projects().await.unwrap();
        assert_eq!(after[0].id, p2.id);
        assert_eq!(after[1].id, p1.id);

        std::fs::remove_dir_all(&dir).ok();
    }

    #[tokio::test]
    async fn reads_legacy_v3_session_rows_with_synthesized_facts_and_capabilities() {
        let dir = std::env::temp_dir().join(format!("hb-legacy-sess-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let state = AppState::open(dir.clone(), "http://127.0.0.1:4747".into()).unwrap();
        {
            let conn = state.db.lock().unwrap();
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
        }

        let sessions = state.list_stored_sessions(Some("p-leg")).unwrap();
        assert_eq!(sessions.len(), 4);

        let agent = sessions.iter().find(|s| s.id == "s-agent").unwrap();
        assert_eq!(agent.workload, SessionWorkload::AgentCli);
        assert_eq!(agent.facts.process, ProcessState::Stopped);
        assert_eq!(agent.facts.generation, "stored-s-agent");
        assert!(agent.capabilities.git && agent.capabilities.fs_write);

        let ssh = sessions.iter().find(|s| s.id == "s-ssh").unwrap();
        assert_eq!(ssh.workload, SessionWorkload::Shell);
        assert_eq!(ssh.facts.process, ProcessState::Stopped);
        assert!(ssh.capabilities.fs_list && ssh.capabilities.forwards && !ssh.capabilities.git);

        let ssh_custom = sessions.iter().find(|s| s.id == "s-ssh-custom").unwrap();
        assert_eq!(ssh_custom.workload, SessionWorkload::AgentCli);

        let node_custom = sessions.iter().find(|s| s.id == "s-node-custom").unwrap();
        assert_eq!(node_custom.workload, SessionWorkload::AgentCli);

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
                })
                .await
                .unwrap();

            let mut rx = state.events_tx.subscribe();
            let spawned = state
                .pty
                .spawn_session(
                    crate::pty::SpawnSessionTarget {
                        forced_session_id: None,
                        node: NodeRef::Local,
                        root_path: dir.to_string_lossy().into_owned(),
                        title_locked: false,
                        repos: Vec::new(),
                        commands: Vec::new(),
                        forwards: Vec::new(),
                    },
                    harbor_protocol::CreateSessionRequest {
                        project_id: project.id.clone(),
                        node: Some(NodeRef::Local),
                        root_path: Some(dir.to_string_lossy().into_owned()),
                        preset_id: None,
                        command: Some("/bin/sh".into()),
                        args: Some(vec!["-c".into(), "exit 7".into()]),
                        cwd_rel: None,
                        title: Some("Exit 7".into()),
                        commands: Vec::new(),
                        forwards: Vec::new(),
                        cols: Some(80),
                        rows: Some(24),
                    },
                )
                .unwrap();
            state.upsert_session(&spawned).unwrap();
            if let Ok(uuid) = Uuid::parse_str(&spawned.id)
                && let Some(live) = state.pty.session_summary(uuid)
                && live.facts.process != ProcessState::Running
                && live.facts.generation == spawned.facts.generation
            {
                state.persist_terminal_facts(&spawned.id, &live.facts);
            }

            let exited_facts = if let Some(stored) = state.get_stored_session(&spawned.id).unwrap()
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

        // Reopen database cleanly: Exited(7) must survive Hub restart.
        let reopened = AppState::open(dir.clone(), "http://127.0.0.1:4747".into()).unwrap();
        let after_restart = reopened.get_stored_session(&session_id).unwrap().unwrap();
        assert_eq!(after_restart.facts.process, ProcessState::Exited);
        assert_eq!(after_restart.facts.exit_code, Some(7));

        // Simulate session restart with a new generation: stale callbacks from old generation must be ignored.
        restarted_summary.facts.generation = "gen-restarted-2".into();
        restarted_summary.facts.seq = 0;
        restarted_summary.facts.process = ProcessState::Running;
        restarted_summary.facts.exit_code = None;
        reopened.upsert_session(&restarted_summary).unwrap();

        let mut stale_exit = old_exit_facts.clone();
        stale_exit.seq += 100;
        reopened.persist_terminal_facts(&session_id, &stale_exit);
        reopened.shutdown().await;

        let reopened_again = AppState::open(dir.clone(), "http://127.0.0.1:4747".into()).unwrap();
        let after_second_restart = reopened_again
            .get_stored_session(&session_id)
            .unwrap()
            .unwrap();
        // Raw row was still gen-restarted-2 (Running), so reopened maps Running -> synthesized Stopped,
        // never leaking the stale Exited(7) from the old generation.
        assert_eq!(after_second_restart.facts.process, ProcessState::Stopped);
        assert_eq!(after_second_restart.facts.exit_code, None);
        reopened_again.shutdown().await;
        std::fs::remove_dir_all(&dir).ok();
    }
}
