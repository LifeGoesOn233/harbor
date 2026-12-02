use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Instant;

use chrono::Utc;
use harbor_core::config::load_project_config;
use harbor_core::discovery::discover_project_repos;
use harbor_protocol::{Project, WsServerEvent};
use rusqlite::{Connection, params};
use tokio::sync::broadcast;
use uuid::Uuid;

use crate::pty::PtyManager;
use crate::ssh::SshManager;

#[derive(Debug, Clone)]
pub struct StoredProjectRow {
    pub id: String,
    pub name: String,
    pub root_path: String,
    pub pinned: bool,
    pub created_at: String,
}

#[derive(Clone)]
pub struct AppState {
    pub data_dir: PathBuf,
    pub started_at: Instant,
    db: Arc<Mutex<Connection>>,
    pub events_tx: broadcast::Sender<WsServerEvent>,
    pub pty: PtyManager,
    pub ssh: SshManager,
}

impl AppState {
    pub fn open(data_dir: PathBuf, daemon_url: String) -> Result<Self, Box<dyn std::error::Error>> {
        std::fs::create_dir_all(&data_dir)?;
        let db_path = data_dir.join("state.db");
        let conn = Connection::open(db_path)?;

        conn.execute_batch(
            "
            PRAGMA journal_mode = WAL;
            CREATE TABLE IF NOT EXISTS projects (
                id          TEXT PRIMARY KEY,
                name        TEXT NOT NULL,
                root_path   TEXT NOT NULL UNIQUE,
                pinned      INTEGER NOT NULL DEFAULT 0,
                created_at  TEXT NOT NULL
            );
            ",
        )?;

        let (events_tx, _) = broadcast::channel(256);
        let pty = PtyManager::new(events_tx.clone(), daemon_url);
        let ssh = SshManager::new(events_tx.clone());
        Ok(Self {
            data_dir,
            started_at: Instant::now(),
            db: Arc::new(Mutex::new(conn)),
            events_tx,
            pty,
            ssh,
        })
    }

    pub fn list_projects(&self) -> Result<Vec<Project>, String> {
        let rows = {
            let conn = self.db.lock().map_err(|e| e.to_string())?;
            let mut stmt = conn
                .prepare(
                    "SELECT id, name, root_path, pinned, created_at
                     FROM projects
                     ORDER BY pinned DESC, created_at DESC",
                )
                .map_err(|e| e.to_string())?;

            let iter = stmt
                .query_map([], |row| {
                    Ok(StoredProjectRow {
                        id: row.get(0)?,
                        name: row.get(1)?,
                        root_path: row.get(2)?,
                        pinned: row.get::<_, i64>(3)? != 0,
                        created_at: row.get(4)?,
                    })
                })
                .map_err(|e| e.to_string())?;

            iter.collect::<Result<Vec<_>, _>>()
                .map_err(|e| e.to_string())?
        };

        Ok(rows.into_iter().map(hydrate_project).collect())
    }

    pub fn get_project(&self, id: &str) -> Result<Option<Project>, String> {
        let row = {
            let conn = self.db.lock().map_err(|e| e.to_string())?;
            let mut stmt = conn
                .prepare(
                    "SELECT id, name, root_path, pinned, created_at
                     FROM projects WHERE id = ?1",
                )
                .map_err(|e| e.to_string())?;
            let mut rows = stmt
                .query_map(params![id], |row| {
                    Ok(StoredProjectRow {
                        id: row.get(0)?,
                        name: row.get(1)?,
                        root_path: row.get(2)?,
                        pinned: row.get::<_, i64>(3)? != 0,
                        created_at: row.get(4)?,
                    })
                })
                .map_err(|e| e.to_string())?;

            match rows.next() {
                Some(Ok(r)) => Some(r),
                Some(Err(e)) => return Err(e.to_string()),
                None => None,
            }
        };

        Ok(row.map(hydrate_project))
    }

    pub fn register_project(
        &self,
        raw_root_path: &str,
        explicit_name: Option<String>,
    ) -> Result<Project, (u16, String)> {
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

        let canonical_str = canonical.to_string_lossy().into_owned();
        let config = load_project_config(&canonical).ok().flatten();
        let derived_name = explicit_name
            .filter(|n| !n.trim().is_empty())
            .or_else(|| config.and_then(|c| c.name))
            .or_else(|| {
                canonical
                    .file_name()
                    .and_then(|n| n.to_str())
                    .map(|s| s.to_string())
            })
            .unwrap_or_else(|| "project".to_string());

        let id = Uuid::new_v4().to_string();
        let created_at = Utc::now().to_rfc3339();

        let row = {
            let conn = self.db.lock().map_err(|e| (500, e.to_string()))?;
            let insert_res = conn.execute(
                "INSERT INTO projects (id, name, root_path, pinned, created_at)
                 VALUES (?1, ?2, ?3, 0, ?4)",
                params![&id, &derived_name, &canonical_str, &created_at],
            );

            match insert_res {
                Ok(_) => StoredProjectRow {
                    id,
                    name: derived_name,
                    root_path: canonical_str,
                    pinned: false,
                    created_at,
                },
                Err(rusqlite::Error::SqliteFailure(err, _))
                    if err.code == rusqlite::ErrorCode::ConstraintViolation =>
                {
                    return Err((
                        409,
                        format!("Project '{}' is already registered", canonical.display()),
                    ));
                }
                Err(e) => return Err((500, e.to_string())),
            }
        };

        let _ = self.events_tx.send(WsServerEvent::ProjectsChanged);
        Ok(hydrate_project(row))
    }

    pub async fn delete_project(&self, id: &str) -> Result<bool, String> {
        let affected = {
            let conn = self.db.lock().map_err(|e| e.to_string())?;
            conn.execute("DELETE FROM projects WHERE id = ?1", params![id])
                .map_err(|e| e.to_string())?
        };
        if affected > 0 {
            self.pty.kill_project_sessions(id);
            self.ssh.stop_project_forwards(id).await;
            let _ = self.events_tx.send(WsServerEvent::ProjectsChanged);
        }
        Ok(affected > 0)
    }

    pub async fn shutdown(&self) {
        self.pty.kill_all_sessions();
        self.ssh.shutdown_all().await;
    }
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

fn hydrate_project(row: StoredProjectRow) -> Project {
    let root = Path::new(&row.root_path);
    let (layout_kind, repos) = discover_project_repos(root)
        .unwrap_or_else(|_| (harbor_protocol::ProjectLayoutKind::PlainDir, Vec::new()));

    let config = load_project_config(root).ok().flatten();
    let has_config_file = config.is_some();
    let (remotes, commands) = match config {
        Some(cfg) => (
            cfg.remotes.into_iter().map(Into::into).collect(),
            cfg.commands.into_iter().map(Into::into).collect(),
        ),
        None => (Vec::new(), Vec::new()),
    };

    Project {
        id: row.id,
        name: row.name,
        root_path: row.root_path,
        pinned: row.pinned,
        layout_kind,
        repos,
        remotes,
        commands,
        has_config_file,
        created_at: row.created_at,
    }
}
