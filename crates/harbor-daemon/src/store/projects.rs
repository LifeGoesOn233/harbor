use std::collections::HashMap;

use chrono::Utc;
use harbor_protocol::{
    CommandSpec, NodeRef, PortForwardSpec, Project, SessionLocation, UpdateProjectRequest,
};
use rusqlite::{Connection, OptionalExtension, params};
use uuid::Uuid;

use super::Store;
use super::sessions::{decode_node_ref, encode_node_ref};

pub struct PendingLocation {
    pub label: String,
    pub node: NodeRef,
    pub root_path: String,
    pub forward_ssh_host: Option<String>,
    pub commands: Vec<CommandSpec>,
    pub forwards: Vec<PortForwardSpec>,
}

fn normalize_forward_ssh(raw: Option<&str>) -> Option<String> {
    raw.map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

impl Store {
    pub async fn list_projects(&self) -> Result<Vec<Project>, String> {
        self.with_conn(|conn| {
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
            drop(stmt);

            let mut loc_map = load_all_project_locations(conn)?;
            let projects = rows
                .into_iter()
                .map(|(id, name, pinned, archived, created_at, icon_revision)| {
                    let locations = loc_map.remove(&id).unwrap_or_default();
                    Project {
                        id,
                        name,
                        pinned,
                        archived,
                        icon_revision,
                        locations,
                        created_at,
                    }
                })
                .collect();
            Ok(projects)
        })
        .await?
    }

    pub async fn get_project(&self, id: &str) -> Result<Option<Project>, String> {
        let id = id.to_string();
        self.with_conn(move |conn| load_project_conn(conn, &id))
            .await?
    }

    pub async fn project_icon(&self, id: &str) -> Result<Option<(String, Vec<u8>)>, String> {
        let id = id.to_string();
        self.with_conn(move |conn| {
            conn.query_row(
                "SELECT icon_revision, icon_png FROM projects WHERE id = ?1 AND icon_png IS NOT NULL",
                params![id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()
            .map_err(|e| e.to_string())
        })
        .await?
    }

    pub async fn set_project_icon(
        &self,
        id: &str,
        png: Option<Vec<u8>>,
    ) -> Result<Option<Project>, String> {
        let id = id.to_string();
        self.with_conn(move |conn| {
            let revision = png.as_ref().map(|_| Uuid::new_v4().to_string());
            let changed = conn
                .execute(
                    "UPDATE projects SET icon_png = ?1, icon_revision = ?2 WHERE id = ?3",
                    params![png, revision, id],
                )
                .map_err(|e| e.to_string())?;
            if changed == 0 {
                return Ok(None);
            }
            load_project_conn(conn, &id)
        })
        .await?
    }

    pub async fn insert_project_with_locations(
        &self,
        name: &str,
        locations: Vec<PendingLocation>,
    ) -> Result<Project, String> {
        let name = name.to_string();
        self.with_conn(move |conn| {
            let project_id = Uuid::new_v4().to_string();
            let created_at = Utc::now().to_rfc3339();
            let tx = conn.transaction().map_err(|e| e.to_string())?;
            let next_sort_order: i64 = tx
                .query_row(
                    "SELECT COALESCE(MIN(sort_order), 1) - 1 FROM projects",
                    [],
                    |row| row.get(0),
                )
                .unwrap_or(0);
            tx.execute(
                "INSERT INTO projects (id, name, pinned, sort_order, created_at) VALUES (?1, ?2, 0, ?3, ?4)",
                params![&project_id, &name, next_sort_order, &created_at],
            )
            .map_err(|e| e.to_string())?;

            for loc in &locations {
                insert_or_update_location_conn(&tx, &project_id, loc, &created_at)?;
            }

            let created = load_project_conn(&tx, &project_id)?
                .ok_or_else(|| "Failed to reload created project".to_string())?;
            tx.commit().map_err(|e| e.to_string())?;
            Ok(created)
        })
        .await?
    }

    pub async fn update_project_fields(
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
        let pinned_opt = req.pinned;
        let archived_opt = req.archived;
        let id = id.to_string();

        self.with_conn(move |conn| {
            let current = conn
                .query_row(
                    "SELECT name, pinned, archived FROM projects WHERE id = ?1",
                    params![&id],
                    |row| {
                        Ok((
                            row.get::<_, String>(0)?,
                            row.get::<_, i64>(1)? != 0,
                            row.get::<_, i64>(2)? != 0,
                        ))
                    },
                )
                .optional()
                .map_err(|e| (500u16, e.to_string()))?;

            let Some((curr_name, curr_pinned, curr_archived)) = current else {
                return Ok(None);
            };

            let next_name = next_name_opt.unwrap_or(curr_name);
            let next_pinned = pinned_opt.unwrap_or(curr_pinned);
            let next_archived = archived_opt.unwrap_or(curr_archived);
            conn.execute(
                "UPDATE projects SET name = ?1, pinned = ?2, archived = ?3 WHERE id = ?4",
                params![
                    &next_name,
                    i64::from(next_pinned),
                    i64::from(next_archived),
                    &id
                ],
            )
            .map_err(|e| (500u16, e.to_string()))?;

            load_project_conn(conn, &id).map_err(|e| (500u16, e))
        })
        .await
        .map_err(|e| (500u16, e))?
    }

    pub async fn reorder_projects(&self, project_ids: &[String]) -> Result<(), String> {
        let ids = project_ids.to_vec();
        self.with_conn(move |conn| {
            let tx = conn.transaction().map_err(|e| e.to_string())?;
            for (idx, pid) in ids.iter().enumerate() {
                tx.execute(
                    "UPDATE projects SET sort_order = ?1 WHERE id = ?2",
                    params![idx as i64, pid],
                )
                .map_err(|e| e.to_string())?;
            }
            tx.commit().map_err(|e| e.to_string())?;
            Ok(())
        })
        .await?
    }

    pub async fn delete_project_rows(&self, id: &str) -> Result<bool, String> {
        let id = id.to_string();
        self.with_conn(move |conn| {
            let tx = conn.transaction().map_err(|e| e.to_string())?;
            tx.execute("DELETE FROM sessions WHERE project_id = ?1", params![&id])
                .map_err(|e| e.to_string())?;
            tx.execute(
                "DELETE FROM project_locations WHERE project_id = ?1",
                params![&id],
            )
            .map_err(|e| e.to_string())?;
            let affected = tx
                .execute("DELETE FROM projects WHERE id = ?1", params![&id])
                .map_err(|e| e.to_string())?;
            tx.commit().map_err(|e| e.to_string())?;
            Ok(affected > 0)
        })
        .await?
    }

    pub async fn record_project_location(
        &self,
        project_id: &str,
        loc: PendingLocation,
    ) -> Result<bool, String> {
        let project_id = project_id.to_string();
        self.with_conn(move |conn| {
            let now = Utc::now().to_rfc3339();
            insert_or_update_location_conn(conn, &project_id, &loc, &now)
        })
        .await?
    }
}

fn load_project_conn(conn: &Connection, id: &str) -> Result<Option<Project>, String> {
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
            let locations = load_project_locations_for(conn, &id)?;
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

fn load_project_locations_for(
    conn: &Connection,
    project_id: &str,
) -> Result<Vec<SessionLocation>, String> {
    let mut stmt = conn
        .prepare(
            "SELECT id, label, node_kind, node_target, root_path, commands_json, forwards_json, forward_ssh_host
             FROM project_locations
             WHERE project_id = ?1
             ORDER BY created_at ASC",
        )
        .map_err(|e| e.to_string())?;

    let rows = stmt
        .query_map(params![project_id], map_location_row)
        .map_err(|e| e.to_string())?;

    rows.collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())
}

fn load_all_project_locations(
    conn: &Connection,
) -> Result<HashMap<String, Vec<SessionLocation>>, String> {
    let mut stmt = conn
        .prepare(
            "SELECT project_id, id, label, node_kind, node_target, root_path, commands_json, forwards_json, forward_ssh_host
             FROM project_locations
             ORDER BY created_at ASC",
        )
        .map_err(|e| e.to_string())?;

    let rows = stmt
        .query_map([], |row| {
            let pid: String = row.get(0)?;
            let nk: String = row.get(3)?;
            let nt: String = row.get(4)?;
            let cmd_json: String = row.get(6)?;
            let fwd_json: String = row.get(7)?;
            let fwd_ssh: Option<String> = row.get(8)?;
            Ok((
                pid,
                SessionLocation {
                    id: row.get(1)?,
                    label: row.get(2)?,
                    node: decode_node_ref(&nk, &nt),
                    root_path: row.get(5)?,
                    forward_ssh_host: normalize_forward_ssh(fwd_ssh.as_deref()),
                    commands: serde_json::from_str(&cmd_json).unwrap_or_default(),
                    forwards: serde_json::from_str(&fwd_json).unwrap_or_default(),
                },
            ))
        })
        .map_err(|e| e.to_string())?;

    let mut map: HashMap<String, Vec<SessionLocation>> = HashMap::new();
    for item in rows {
        let (pid, loc) = item.map_err(|e| e.to_string())?;
        map.entry(pid).or_default().push(loc);
    }
    Ok(map)
}

fn map_location_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<SessionLocation> {
    let nk: String = row.get(2)?;
    let nt: String = row.get(3)?;
    let cmd_json: String = row.get(5)?;
    let fwd_json: String = row.get(6)?;
    let fwd_ssh: Option<String> = row.get(7)?;
    Ok(SessionLocation {
        id: row.get(0)?,
        label: row.get(1)?,
        node: decode_node_ref(&nk, &nt),
        root_path: row.get(4)?,
        forward_ssh_host: normalize_forward_ssh(fwd_ssh.as_deref()),
        commands: serde_json::from_str(&cmd_json).unwrap_or_default(),
        forwards: serde_json::from_str(&fwd_json).unwrap_or_default(),
    })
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
    let fwd_ssh = normalize_forward_ssh(loc.forward_ssh_host.as_deref());

    let existing = conn
        .query_row(
            "SELECT commands_json, forwards_json, forward_ssh_host
             FROM project_locations
             WHERE project_id = ?1 AND node_kind = ?2 AND node_target = ?3 AND root_path = ?4",
            params![project_id, &node_kind, &node_target, &loc.root_path],
            |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, Option<String>>(2)?,
                ))
            },
        )
        .optional()
        .map_err(|e| e.to_string())?;

    if let Some((prev_cmd, prev_fwd, prev_fwd_ssh)) = existing {
        let next_cmd = if cmd_json != "[]" {
            &cmd_json
        } else {
            &prev_cmd
        };
        let next_fwd = if fwd_json != "[]" {
            &fwd_json
        } else {
            &prev_fwd
        };
        let next_fwd_ssh = fwd_ssh.or(prev_fwd_ssh.clone());
        if next_cmd == &prev_cmd && next_fwd == &prev_fwd && next_fwd_ssh == prev_fwd_ssh {
            return Ok(false);
        }
        conn.execute(
            "UPDATE project_locations
             SET commands_json = ?1, forwards_json = ?2, forward_ssh_host = ?3
             WHERE project_id = ?4 AND node_kind = ?5 AND node_target = ?6 AND root_path = ?7",
            params![
                next_cmd,
                next_fwd,
                &next_fwd_ssh,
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
            (id, project_id, label, node_kind, node_target, root_path, commands_json, forwards_json, forward_ssh_host, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)",
        params![
            &id,
            project_id,
            &loc.label,
            &node_kind,
            &node_target,
            &loc.root_path,
            &cmd_json,
            &fwd_json,
            &fwd_ssh,
            created_at
        ],
    )
    .map_err(|e| e.to_string())?;
    Ok(true)
}
