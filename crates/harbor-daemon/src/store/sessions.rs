use std::collections::HashSet;

use harbor_protocol::{
    NodeRef, ProcessState, SessionCapabilities, SessionFacts, SessionSummary, SessionWorkload,
    TurnSource, TurnState,
};
use rusqlite::{Connection, OptionalExtension, params};
use uuid::Uuid;

use super::Store;
use crate::hub::remote_node::normalize_endpoint;

#[derive(Debug, Clone)]
pub enum RemoteKillTarget {
    RemoteDaemon(String),
    SshHost(String),
}

pub fn persist_exit_conn(conn: &Connection, id: &str, facts: &SessionFacts) {
    if let Err(error) = conn.execute(
        "UPDATE sessions SET terminal_facts = ?1
         WHERE id = ?2 AND json_extract(terminal_facts, '$.generation') = ?3
           AND json_extract(terminal_facts, '$.seq') <= json_extract(?1, '$.seq')",
        params![
            serde_json::to_string(facts).expect("serialize facts"),
            id,
            facts.generation
        ],
    ) {
        tracing::warn!(%error, "failed to persist process exit");
    }
}

pub fn encode_node_ref(node: &NodeRef) -> (&'static str, String) {
    match node {
        NodeRef::Local => ("local", String::new()),
        NodeRef::Ssh { ssh_host } => ("ssh", ssh_host.clone()),
        NodeRef::RemoteDaemon { endpoint } => ("remote_daemon", normalize_endpoint(endpoint)),
    }
}

pub fn decode_node_ref(kind: &str, target: &str) -> NodeRef {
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

pub fn synthesized_stopped_facts(id: &str) -> SessionFacts {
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
    let forward_ssh_host: Option<String> = row
        .get::<_, Option<String>>(16)?
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let agent_session_id: Option<String> = row
        .get::<_, Option<String>>(17)?
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let parent_session_id: Option<String> = row
        .get::<_, Option<String>>(18)?
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let role: Option<String> = row
        .get::<_, Option<String>>(19)?
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let node = decode_node_ref(&node_kind, &node_target);
    let capabilities = SessionCapabilities::for_target(&node, forward_ssh_host.as_deref());
    Ok(SessionSummary {
        id,
        project_id: row.get(1)?,
        title: row.get(2)?,
        workload: decode_session_workload(&kind_raw, preset_id.as_deref()),
        capabilities,
        node,
        forward_ssh_host,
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
        agent_session_id,
        parent_session_id,
        role,
        created_at: row.get(13)?,
    })
}

const SESSION_SELECT_COLS: &str = "id, project_id, title, kind, node_kind, node_target, root_path, cwd, preset_id, command, args_json, commands_json, forwards_json, created_at, archived, terminal_facts, forward_ssh_host, agent_session_id, parent_session_id, role";

impl Store {
    pub fn persist_terminal_facts(&self, id: &str, facts: &SessionFacts) {
        let id = id.to_string();
        let facts = facts.clone();
        self.fire_and_forget(move |conn| persist_exit_conn(conn, &id, &facts));
    }

    pub fn update_session_title_bg(&self, id: &str, title: &str) {
        let id = id.to_string();
        let title = title.to_string();
        self.fire_and_forget(move |conn| {
            let _ = conn.execute(
                "UPDATE sessions SET title = ?1 WHERE id = ?2 AND title_locked = 0",
                params![title, id],
            );
        });
    }

    pub async fn upsert_session(&self, summary: &SessionSummary) -> Result<(), String> {
        let summary = summary.clone();
        self.with_conn(move |conn| {
            let (node_kind, node_target) = encode_node_ref(&summary.node);
            let kind_str = encode_session_workload(summary.workload);
            let args_json = serde_json::to_string(&summary.args).unwrap_or_else(|_| "[]".into());
            let cmds_json =
                serde_json::to_string(&summary.commands).unwrap_or_else(|_| "[]".into());
            let fwds_json =
                serde_json::to_string(&summary.forwards).unwrap_or_else(|_| "[]".into());
            let fwd_ssh = summary
                .forward_ssh_host
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string);
            let agent_session_id = summary
                .agent_session_id
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string);
            let parent_session_id = summary
                .parent_session_id
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string);
            let role = summary
                .role
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string);
            let facts_json = serde_json::to_string(&summary.facts).expect("serialize facts");

            conn.execute(
                "INSERT INTO sessions (id, project_id, title, kind, node_kind, node_target, root_path, cwd, preset_id, command, args_json, commands_json, forwards_json, archived, created_at, terminal_facts, forward_ssh_host, agent_session_id, parent_session_id, role)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20)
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
                   forward_ssh_host = excluded.forward_ssh_host,
                   agent_session_id = COALESCE(excluded.agent_session_id, sessions.agent_session_id),
                   parent_session_id = COALESCE(excluded.parent_session_id, sessions.parent_session_id),
                   role = COALESCE(excluded.role, sessions.role),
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
                    facts_json,
                    fwd_ssh,
                    agent_session_id,
                    parent_session_id,
                    role,
                ],
            )
            .map_err(|e| e.to_string())?;
            Ok(())
        })
        .await?
    }

    pub async fn list_stored_sessions(
        &self,
        project_id: Option<&str>,
    ) -> Result<Vec<SessionSummary>, String> {
        let project_id = project_id.map(str::to_string);
        self.with_conn(move |conn| {
            if let Some(pid) = project_id {
                let sql = format!(
                    "SELECT {SESSION_SELECT_COLS} FROM sessions WHERE project_id = ?1 ORDER BY created_at ASC"
                );
                let mut stmt = conn.prepare(&sql).map_err(|e| e.to_string())?;
                let rows = stmt
                    .query_map(params![pid], map_stored_session_row)
                    .map_err(|e| e.to_string())?;
                rows.collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string())
            } else {
                let sql = format!("SELECT {SESSION_SELECT_COLS} FROM sessions ORDER BY created_at ASC");
                let mut stmt = conn.prepare(&sql).map_err(|e| e.to_string())?;
                let rows = stmt
                    .query_map([], map_stored_session_row)
                    .map_err(|e| e.to_string())?;
                rows.collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string())
            }
        })
        .await?
    }

    pub async fn get_stored_session(&self, id: &str) -> Result<Option<SessionSummary>, String> {
        let id = id.to_string();
        self.with_conn(move |conn| {
            let sql = format!("SELECT {SESSION_SELECT_COLS} FROM sessions WHERE id = ?1");
            conn.query_row(&sql, params![id], map_stored_session_row)
                .optional()
                .map_err(|e| e.to_string())
        })
        .await?
    }

    /// Returns the persisted remote owner when a stored remote session (`remote_daemon` or `ssh`)
    /// may still have a live PTY on that remote node.
    pub async fn remote_owner_for_kill(&self, id: &str) -> Option<RemoteKillTarget> {
        let id = id.to_string();
        self.with_conn(move |conn| {
            let (node_kind, node_target, facts_raw): (String, String, Option<String>) = conn
                .query_row(
                    "SELECT node_kind, node_target, terminal_facts FROM sessions WHERE id = ?1",
                    params![id],
                    |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
                )
                .optional()
                .ok()??;
            if let Some(raw) = facts_raw
                && let Ok(facts) = serde_json::from_str::<SessionFacts>(&raw)
                && matches!(facts.process, ProcessState::Stopped | ProcessState::Exited)
                && !facts.generation.starts_with("stored-")
            {
                return None;
            }
            match node_kind.as_str() {
                "remote_daemon" => {
                    let ep = normalize_endpoint(&node_target);
                    (!ep.is_empty()).then_some(RemoteKillTarget::RemoteDaemon(ep))
                }
                "ssh" => {
                    let host = node_target.trim().to_string();
                    (!host.is_empty()).then_some(RemoteKillTarget::SshHost(host))
                }
                _ => None,
            }
        })
        .await
        .ok()
        .flatten()
    }

    pub async fn set_session_archived(&self, id: &str, archived: bool) -> Result<bool, String> {
        let id = id.to_string();
        self.with_conn(move |conn| {
            let affected = conn
                .execute(
                    "UPDATE sessions SET archived = ?1 WHERE id = ?2",
                    params![i64::from(archived), id],
                )
                .map_err(|e| e.to_string())?;
            Ok(affected > 0)
        })
        .await?
    }

    pub async fn update_session_title(
        &self,
        id: &str,
        title: &str,
        lock_title: bool,
    ) -> Result<bool, String> {
        let id = id.to_string();
        let title = title.to_string();
        self.with_conn(move |conn| {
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
        })
        .await?
    }

    pub async fn update_agent_session_id(
        &self,
        id: &str,
        agent_session_id: &str,
    ) -> Result<bool, String> {
        let id = id.to_string();
        let agent_session_id = agent_session_id.to_string();
        self.with_conn(move |conn| {
            let affected = conn
                .execute(
                    "UPDATE sessions SET agent_session_id = ?1 WHERE id = ?2",
                    params![agent_session_id, id],
                )
                .map_err(|e| e.to_string())?;
            Ok(affected > 0)
        })
        .await?
    }

    pub async fn persisted_locked_remote_titles(&self) -> Vec<(String, String)> {
        self.with_conn(|conn| {
            let mut out = Vec::new();
            if let Ok(mut stmt) = conn.prepare(
                "SELECT id, title FROM sessions WHERE title_locked = 1 AND node_kind != 'local' AND title != ''",
            ) && let Ok(rows) = stmt.query_map([], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)))
            {
                for item in rows.flatten() {
                    out.push(item);
                }
            }
            out
        })
        .await
        .unwrap_or_default()
    }

    pub async fn is_session_title_locked(&self, id: &str) -> bool {
        let id = id.to_string();
        self.with_conn(move |conn| {
            conn.query_row(
                "SELECT title_locked FROM sessions WHERE id = ?1",
                params![id],
                |row| row.get::<_, i64>(0),
            )
            .map(|v| v != 0)
            .unwrap_or(false)
        })
        .await
        .unwrap_or(false)
    }

    pub async fn delete_stored_session(&self, id: &str) -> Result<bool, String> {
        let id = id.to_string();
        self.with_conn(move |conn| {
            let affected = conn
                .execute("DELETE FROM sessions WHERE id = ?1", params![id])
                .map_err(|e| e.to_string())?;
            Ok(affected > 0)
        })
        .await?
    }

    pub async fn remote_node_endpoints(&self) -> Vec<String> {
        self.with_conn(|conn| {
            let mut set = HashSet::new();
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
            set.into_iter().filter(|s| !s.is_empty()).collect::<Vec<_>>()
        })
        .await
        .unwrap_or_default()
    }

    /// Returns SSH hosts with non-archived sessions that may still be running or need startup recovery.
    /// Excludes hosts whose sessions are all stopped, exited, or archived so idle remote nodes stay asleep.
    pub async fn persisted_active_ssh_hosts(&self) -> Vec<String> {
        self.with_conn(|conn| {
            let mut set = HashSet::new();
            if let Ok(mut stmt) = conn.prepare(
                "SELECT node_target, terminal_facts FROM sessions WHERE node_kind = 'ssh' AND node_target != '' AND archived = 0",
            ) && let Ok(rows) = stmt.query_map([], |row| Ok((row.get::<_, String>(0)?, row.get::<_, Option<String>>(1)?)))
            {
                for (h, facts_raw) in rows.flatten() {
                    let trimmed = h.trim().to_string();
                    if trimmed.is_empty() {
                        continue;
                    }
                    let inactive = facts_raw
                        .as_deref()
                        .and_then(|raw| serde_json::from_str::<SessionFacts>(raw).ok())
                        .is_some_and(|f| {
                            matches!(f.process, ProcessState::Stopped | ProcessState::Exited)
                                && !f.generation.starts_with("stored-")
                        });
                    if !inactive {
                        set.insert(trimmed);
                    }
                }
            }
            set.into_iter().collect::<Vec<_>>()
        })
        .await
        .unwrap_or_default()
    }

    pub async fn stored_remote_routes(&self) -> Vec<(Uuid, String)> {
        self.with_conn(|conn| {
            let mut routes = Vec::new();
            if let Ok(mut stmt) = conn.prepare(
                "SELECT id, node_target FROM sessions WHERE node_kind = 'remote_daemon' AND node_target != ''",
            ) && let Ok(rows) = stmt.query_map([], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)))
            {
                for (id, ep) in rows.flatten() {
                    if let Ok(uuid) = Uuid::parse_str(&id) {
                        let norm = normalize_endpoint(&ep);
                        if !norm.is_empty() {
                            routes.push((uuid, norm));
                        }
                    }
                }
            }
            routes
        })
        .await
        .unwrap_or_default()
    }
}
