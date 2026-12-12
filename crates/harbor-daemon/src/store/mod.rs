pub mod migrations;
pub mod projects;
pub mod sessions;

use std::path::Path;
use std::sync::mpsc::{self, Sender};

use rusqlite::Connection;
use tokio::sync::oneshot;

type DbJob = Box<dyn FnOnce(&mut Connection) + Send + 'static>;

/// Dedicated single-thread SQLite worker handle (keeps blocking DB I/O off Tokio async workers).
#[derive(Clone)]
pub struct Store {
    tx: Sender<DbJob>,
}

impl Store {
    pub fn open(db_path: &Path) -> Result<Self, Box<dyn std::error::Error>> {
        if let Some(parent) = db_path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        let path = db_path.to_path_buf();
        let (tx, rx) = mpsc::channel::<DbJob>();
        let (init_tx, init_rx) = mpsc::sync_channel::<Result<(), String>>(1);

        std::thread::Builder::new()
            .name("harbor-sqlite".into())
            .spawn(move || {
                let mut conn = match Connection::open(&path) {
                    Ok(c) => c,
                    Err(e) => {
                        let _ = init_tx.send(Err(e.to_string()));
                        return;
                    }
                };
                if let Err(e) = configure_and_migrate(&mut conn) {
                    let _ = init_tx.send(Err(e.to_string()));
                    return;
                }
                let _ = init_tx.send(Ok(()));

                while let Ok(job) = rx.recv() {
                    job(&mut conn);
                }
            })?;

        match init_rx.recv() {
            Ok(Ok(())) => Ok(Self { tx }),
            Ok(Err(msg)) => Err(std::io::Error::other(msg).into()),
            Err(e) => Err(Box::new(e)),
        }
    }

    pub async fn with_conn<F, R>(&self, f: F) -> Result<R, String>
    where
        F: FnOnce(&mut Connection) -> R + Send + 'static,
        R: Send + 'static,
    {
        let (resp_tx, resp_rx) = oneshot::channel();
        let job: DbJob = Box::new(move |conn| {
            let res = f(conn);
            let _ = resp_tx.send(res);
        });
        self.tx
            .send(job)
            .map_err(|_| "SQLite worker thread is closed".to_string())?;
        resp_rx
            .await
            .map_err(|_| "SQLite worker dropped response channel".to_string())
    }

    pub fn fire_and_forget<F>(&self, f: F)
    where
        F: FnOnce(&mut Connection) + Send + 'static,
    {
        let _ = self.tx.send(Box::new(f));
    }

    /// Waits until all previously queued DB jobs have completed.
    pub async fn flush(&self) {
        let _ = self.with_conn(|_| ()).await;
    }
}

fn configure_and_migrate(conn: &mut Connection) -> Result<(), Box<dyn std::error::Error>> {
    conn.execute_batch(
        "PRAGMA journal_mode = WAL;
         PRAGMA busy_timeout = 5000;
         PRAGMA foreign_keys = ON;",
    )?;
    migrations::run_migrations(conn)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use harbor_protocol::{
        NodeRef, ProcessState, RegisterProjectRequest, SessionCapabilities, SessionFacts,
        SessionSummary, SessionWorkload, TurnSource, TurnState,
    };
    use uuid::Uuid;

    #[tokio::test]
    async fn migrates_v2_projects_and_workspaces_idempotently_and_sets_user_version() {
        let dir = std::env::temp_dir().join(format!("hb-store-v2-{}", Uuid::new_v4()));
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

        let store = Store::open(&db_path).unwrap();
        let uv: i64 = store
            .with_conn(|c| {
                c.query_row("PRAGMA user_version", [], |r| r.get(0))
                    .unwrap()
            })
            .await
            .unwrap();
        assert_eq!(uv, migrations::CURRENT_SCHEMA_VERSION);

        let projects = store.list_projects().await.unwrap();
        assert_eq!(projects.len(), 1);
        assert_eq!(projects[0].name, "alpha");
        assert!(projects[0].pinned);
        assert_eq!(projects[0].locations.len(), 2);
        assert_eq!(
            projects[0].locations[1].node,
            NodeRef::RemoteDaemon {
                endpoint: "http://127.0.0.1:4748".into()
            }
        );

        drop(store);
        let store2 = Store::open(&db_path).unwrap();
        assert_eq!(store2.list_projects().await.unwrap().len(), 1);
        std::fs::remove_dir_all(&dir).ok();
    }

    #[tokio::test]
    async fn round_trips_forward_ssh_host_and_preserves_legacy_v3_rows() {
        let dir = std::env::temp_dir().join(format!("hb-store-fwd-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let db_path = dir.join("state.db");
        let store = Store::open(&db_path).unwrap();

        let p = store
            .insert_project_with_locations(
                "fwd-proj",
                vec![projects::PendingLocation {
                    label: "gpu".into(),
                    node: NodeRef::RemoteDaemon {
                        endpoint: "http://127.0.0.1:4748".into(),
                    },
                    root_path: "/srv/app".into(),
                    forward_ssh_host: Some("bastion-gpu".into()),
                    commands: Vec::new(),
                    forwards: Vec::new(),
                }],
            )
            .await
            .unwrap();
        assert_eq!(
            p.locations[0].forward_ssh_host.as_deref(),
            Some("bastion-gpu")
        );

        let sid = Uuid::new_v4().to_string();
        let summary = SessionSummary {
            facts: SessionFacts {
                generation: "g-1".into(),
                seq: 0,
                process: ProcessState::Running,
                turn: TurnState::Unknown,
                source: TurnSource::None,
                exit_code: None,
                turn_id: None,
                request_id: None,
                last_turn_outcome: None,
                activity: None,
            },
            capabilities: SessionCapabilities::for_target(
                &NodeRef::RemoteDaemon {
                    endpoint: "http://127.0.0.1:4748".into(),
                },
                Some("bastion-gpu"),
            ),
            id: sid.clone(),
            project_id: p.id.clone(),
            title: "Node + SSH Fwd".into(),
            workload: SessionWorkload::Shell,
            node: NodeRef::RemoteDaemon {
                endpoint: "http://127.0.0.1:4748".into(),
            },
            forward_ssh_host: Some("bastion-gpu".into()),
            root_path: "/srv/app".into(),
            preset_id: Some("shell".into()),
            command: "/bin/sh".into(),
            args: Vec::new(),
            cwd: "/srv/app".into(),
            repos: Vec::new(),
            commands: Vec::new(),
            forwards: Vec::new(),
            archived: false,
            agent_session_id: Some("agent-uuid-123".into()),
            parent_session_id: Some("parent-uuid-456".into()),
            role: Some("reviewer".into()),
            created_at: chrono::Utc::now().to_rfc3339(),
        };
        store.upsert_session(&summary).await.unwrap();

        let reloaded = store.get_stored_session(&sid).await.unwrap().unwrap();
        assert_eq!(reloaded.forward_ssh_host.as_deref(), Some("bastion-gpu"));
        assert_eq!(reloaded.agent_session_id.as_deref(), Some("agent-uuid-123"));
        assert_eq!(
            reloaded.parent_session_id.as_deref(),
            Some("parent-uuid-456")
        );
        assert_eq!(reloaded.role.as_deref(), Some("reviewer"));
        assert!(reloaded.capabilities.forwards);
        assert!(reloaded.capabilities.git);

        // Also ensure RegistrationRequest unused field test compiles nicely
        let _req = RegisterProjectRequest {
            name: None,
            root_path: None,
            node: None,
            forward_ssh_host: Some("bastion-gpu".into()),
        };

        std::fs::remove_dir_all(&dir).ok();
    }

    #[tokio::test]
    async fn upgraded_wave1_db_enforces_identical_foreign_keys_as_fresh_db() {
        let dir = std::env::temp_dir().join(format!("hb-store-fk-mig-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let fresh_path = dir.join("fresh.db");
        let upgraded_path = dir.join("upgraded.db");

        // Pre-populate Wave 1 schema (without FK on project_locations / sessions) at user_version = 1.
        {
            let raw = Connection::open(&upgraded_path).unwrap();
            raw.execute_batch(
                "
                CREATE TABLE projects (
                    id TEXT PRIMARY KEY,
                    name TEXT NOT NULL,
                    pinned INTEGER NOT NULL DEFAULT 0,
                    sort_order INTEGER NOT NULL DEFAULT 0,
                    created_at TEXT NOT NULL,
                    archived INTEGER NOT NULL DEFAULT 0,
                    icon_revision TEXT,
                    icon_png BLOB
                );
                CREATE TABLE project_locations (
                    id TEXT PRIMARY KEY,
                    project_id TEXT NOT NULL,
                    label TEXT NOT NULL,
                    node_kind TEXT NOT NULL,
                    node_target TEXT NOT NULL DEFAULT '',
                    root_path TEXT NOT NULL,
                    commands_json TEXT NOT NULL DEFAULT '[]',
                    forwards_json TEXT NOT NULL DEFAULT '[]',
                    created_at TEXT NOT NULL
                );
                CREATE TABLE sessions (
                    id TEXT PRIMARY KEY,
                    project_id TEXT NOT NULL,
                    title TEXT NOT NULL,
                    kind TEXT NOT NULL,
                    node_kind TEXT NOT NULL,
                    node_target TEXT NOT NULL DEFAULT '',
                    root_path TEXT NOT NULL,
                    cwd TEXT NOT NULL,
                    preset_id TEXT,
                    command TEXT NOT NULL,
                    args_json TEXT NOT NULL DEFAULT '[]',
                    commands_json TEXT NOT NULL DEFAULT '[]',
                    forwards_json TEXT NOT NULL DEFAULT '[]',
                    created_at TEXT NOT NULL,
                    title_locked INTEGER NOT NULL DEFAULT 0,
                    terminal_facts TEXT,
                    archived INTEGER NOT NULL DEFAULT 0
                );
                INSERT INTO projects (id, name, created_at) VALUES ('p-keep', 'Keep', '2026-01-01T00:00:00Z');
                INSERT INTO project_locations (id, project_id, label, node_kind, node_target, root_path, created_at)
                    VALUES ('loc-keep', 'p-keep', 'main', 'local', '', '/tmp/p', '2026-01-01T00:00:00Z');
                INSERT INTO sessions (id, project_id, title, kind, node_kind, node_target, root_path, cwd, command, created_at)
                    VALUES ('s-keep', 'p-keep', 'Shell', 'shell', 'local', '', '/tmp/p', '/tmp/p', '/bin/sh', '2026-01-01T00:00:00Z');
                INSERT INTO sessions (id, project_id, title, kind, node_kind, node_target, root_path, cwd, command, created_at)
                    VALUES ('s-orphan', 'p-gone', 'Orphan', 'shell', 'local', '', '/tmp/p', '/tmp/p', '/bin/sh', '2026-01-01T00:00:00Z');
                PRAGMA user_version = 1;
                ",
            )
            .unwrap();
        }

        let fresh = Store::open(&fresh_path).unwrap();
        let upgraded = Store::open(&upgraded_path).unwrap();

        for (label, store) in [("fresh", &fresh), ("upgraded", &upgraded)] {
            let (uv, loc_fk, sess_fk, fk_violations): (i64, Vec<String>, Vec<String>, i64) = store
                .with_conn(|c| {
                    let uv: i64 = c
                        .query_row("PRAGMA user_version", [], |r| r.get(0))
                        .unwrap();
                    let loc_fk: Vec<String> = c
                        .prepare("PRAGMA foreign_key_list(project_locations)")
                        .unwrap()
                        .query_map([], |r| r.get(2))
                        .unwrap()
                        .map(|r| r.unwrap())
                        .collect();
                    let sess_fk: Vec<String> = c
                        .prepare("PRAGMA foreign_key_list(sessions)")
                        .unwrap()
                        .query_map([], |r| r.get(2))
                        .unwrap()
                        .map(|r| r.unwrap())
                        .collect();
                    let mut fk_chk = c.prepare("PRAGMA foreign_key_check").unwrap();
                    let violations = if fk_chk.exists([]).unwrap() { 1 } else { 0 };
                    (uv, loc_fk, sess_fk, violations)
                })
                .await
                .unwrap();

            assert_eq!(
                uv,
                migrations::CURRENT_SCHEMA_VERSION,
                "{label} user_version"
            );
            assert!(
                loc_fk.contains(&"projects".to_string()),
                "{label} project_locations FK"
            );
            assert!(
                sess_fk.contains(&"projects".to_string()),
                "{label} sessions FK"
            );
            assert_eq!(fk_violations, 0, "{label} foreign_key_check clean");

            // Inserting a session with a nonexistent project_id must fail on both fresh and upgraded DBs.
            let insert_res = store
                .with_conn(|c| {
                    c.execute(
                        "INSERT INTO sessions (id, project_id, title, kind, node_kind, node_target, root_path, cwd, command, created_at)
                         VALUES ('bad-sess', 'nonexistent-proj', 'Bad', 'shell', 'local', '', '/tmp', '/tmp', '/bin/sh', '2026-01-01T00:00:00Z')",
                        [],
                    )
                })
                .await
                .unwrap();
            assert!(
                insert_res.is_err(),
                "{label} must reject nonexistent project_id"
            );
        }

        // Valid Wave 1 data survived; orphan row was pruned safely.
        assert!(
            upgraded
                .get_stored_session("s-keep")
                .await
                .unwrap()
                .is_some()
        );
        assert!(
            upgraded
                .get_stored_session("s-orphan")
                .await
                .unwrap()
                .is_none()
        );

        std::fs::remove_dir_all(&dir).ok();
    }

    #[tokio::test]
    async fn persisted_active_ssh_hosts_and_exited_kill_owner_filter_correctly() {
        let dir = std::env::temp_dir().join(format!("hb-store-ssh-active-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let store = Store::open(&dir.join("test.db")).unwrap();
        let p = store
            .insert_project_with_locations("ssh-filter", Vec::new())
            .await
            .unwrap();

        let make_ssh = |id: &str, host: &str, proc: ProcessState, archived: bool| SessionSummary {
            facts: SessionFacts {
                generation: format!("gen-{id}"),
                seq: 1,
                process: proc,
                turn: TurnState::Unknown,
                source: TurnSource::None,
                exit_code: if proc == ProcessState::Exited {
                    Some(0)
                } else {
                    None
                },
                turn_id: None,
                request_id: None,
                last_turn_outcome: None,
                activity: None,
            },
            capabilities: SessionCapabilities::for_target(
                &NodeRef::Ssh {
                    ssh_host: host.into(),
                },
                None,
            ),
            id: id.into(),
            project_id: p.id.clone(),
            title: id.into(),
            workload: SessionWorkload::Shell,
            node: NodeRef::Ssh {
                ssh_host: host.into(),
            },
            forward_ssh_host: None,
            root_path: "/srv/app".into(),
            preset_id: Some("shell".into()),
            command: "/bin/sh".into(),
            args: Vec::new(),
            cwd: "/srv/app".into(),
            repos: Vec::new(),
            commands: Vec::new(),
            forwards: Vec::new(),
            archived,
            agent_session_id: None,
            parent_session_id: None,
            role: None,
            created_at: chrono::Utc::now().to_rfc3339(),
        };

        store
            .upsert_session(&make_ssh(
                "s-run",
                "host-running",
                ProcessState::Running,
                false,
            ))
            .await
            .unwrap();
        store
            .upsert_session(&make_ssh(
                "s-arch",
                "host-archived",
                ProcessState::Running,
                true,
            ))
            .await
            .unwrap();
        store
            .upsert_session(&make_ssh(
                "s-exit",
                "host-exited",
                ProcessState::Exited,
                false,
            ))
            .await
            .unwrap();
        store
            .upsert_session(&make_ssh(
                "s-stop",
                "host-stopped",
                ProcessState::Stopped,
                false,
            ))
            .await
            .unwrap();

        let hosts = store.persisted_active_ssh_hosts().await;
        assert_eq!(hosts, vec!["host-running".to_string()]);
        assert!(store.remote_owner_for_kill("s-run").await.is_some());
        assert!(store.remote_owner_for_kill("s-exit").await.is_none());
        assert!(store.remote_owner_for_kill("s-stop").await.is_none());

        std::fs::remove_dir_all(&dir).ok();
    }
}
