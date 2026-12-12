use rusqlite::{Connection, params};
use uuid::Uuid;

#[cfg(test)]
pub const CURRENT_SCHEMA_VERSION: i64 = 4;

pub fn table_has_column(
    conn: &Connection,
    table: &str,
    col: &str,
) -> Result<bool, rusqlite::Error> {
    let mut stmt = conn.prepare(&format!("PRAGMA table_info({table})"))?;
    let cols: Vec<String> = stmt
        .query_map([], |r| r.get::<_, String>(1))?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(cols.iter().any(|c| c == col))
}

pub fn run_migrations(conn: &mut Connection) -> Result<(), Box<dyn std::error::Error>> {
    let version: i64 = conn.query_row("PRAGMA user_version", [], |r| r.get(0))?;

    if version < 1 {
        let tx = conn.transaction()?;
        migrate_to_v1(&tx)?;
        tx.execute_batch("PRAGMA user_version = 1;")?;
        tx.commit()?;
    }

    if version < 2 {
        let tx = conn.transaction()?;
        migrate_to_v2(&tx)?;
        tx.execute_batch("PRAGMA user_version = 2;")?;
        tx.commit()?;
    }

    if version < 3 {
        migrate_to_v3(conn)?;
    }

    if version < 4 {
        let tx = conn.transaction()?;
        migrate_to_v4(&tx)?;
        tx.execute_batch("PRAGMA user_version = 4;")?;
        tx.commit()?;
    }

    Ok(())
}

fn migrate_to_v1(conn: &Connection) -> Result<(), Box<dyn std::error::Error>> {
    let has_projects_table: bool = conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='projects')",
        [],
        |r| r.get(0),
    )?;

    let projects_has_legacy_root_path = if has_projects_table {
        table_has_column(conn, "projects", "root_path")?
    } else {
        false
    };

    if projects_has_legacy_root_path {
        let has_workspaces_table: bool = conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='workspaces')",
            [],
            |r| r.get(0),
        )?;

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
                id             TEXT PRIMARY KEY,
                project_id     TEXT NOT NULL,
                title          TEXT NOT NULL,
                kind           TEXT NOT NULL,
                node_kind      TEXT NOT NULL,
                node_target    TEXT NOT NULL DEFAULT '',
                root_path      TEXT NOT NULL,
                cwd            TEXT NOT NULL,
                preset_id      TEXT,
                command        TEXT NOT NULL,
                args_json      TEXT NOT NULL DEFAULT '[]',
                commands_json  TEXT NOT NULL DEFAULT '[]',
                forwards_json  TEXT NOT NULL DEFAULT '[]',
                created_at     TEXT NOT NULL
            );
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

        // Seed legacy local `projects.root_path` rows that never had a workspaces entry.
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
            CREATE TABLE project_locations (
                id            TEXT PRIMARY KEY,
                project_id    TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
                label         TEXT NOT NULL,
                node_kind     TEXT NOT NULL,
                node_target   TEXT NOT NULL DEFAULT '',
                root_path     TEXT NOT NULL,
                commands_json TEXT NOT NULL DEFAULT '[]',
                forwards_json TEXT NOT NULL DEFAULT '[]',
                created_at    TEXT NOT NULL,
                UNIQUE(project_id, node_kind, node_target, root_path)
            );
            CREATE TABLE sessions (
                id            TEXT PRIMARY KEY,
                project_id    TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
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
    } else {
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
    }

    if !table_has_column(conn, "projects", "sort_order")? {
        conn.execute_batch(
            "ALTER TABLE projects ADD COLUMN sort_order INTEGER NOT NULL DEFAULT 0;",
        )?;
        let mut stmt =
            conn.prepare("SELECT id FROM projects ORDER BY pinned DESC, created_at DESC")?;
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
        conn.execute_batch(
            "ALTER TABLE sessions ADD COLUMN title_locked INTEGER NOT NULL DEFAULT 0;",
        )?;
    }
    if !table_has_column(conn, "sessions", "terminal_facts")? {
        conn.execute_batch("ALTER TABLE sessions ADD COLUMN terminal_facts TEXT;")?;
    }
    if !table_has_column(conn, "sessions", "archived")? {
        conn.execute_batch("ALTER TABLE sessions ADD COLUMN archived INTEGER NOT NULL DEFAULT 0;")?;
    }

    conn.execute_batch(
        "
        CREATE INDEX IF NOT EXISTS idx_sessions_project_id ON sessions(project_id);
        CREATE INDEX IF NOT EXISTS idx_project_locations_project_id ON project_locations(project_id);
        ",
    )?;

    Ok(())
}

fn migrate_to_v2(conn: &Connection) -> Result<(), Box<dyn std::error::Error>> {
    if !table_has_column(conn, "project_locations", "forward_ssh_host")? {
        conn.execute_batch("ALTER TABLE project_locations ADD COLUMN forward_ssh_host TEXT;")?;
    }
    if !table_has_column(conn, "sessions", "forward_ssh_host")? {
        conn.execute_batch("ALTER TABLE sessions ADD COLUMN forward_ssh_host TEXT;")?;
    }
    Ok(())
}

fn table_has_fk_to_projects(conn: &Connection, table: &str) -> Result<bool, rusqlite::Error> {
    let mut stmt = conn.prepare(&format!("PRAGMA foreign_key_list({table})"))?;
    let targets: Vec<String> = stmt
        .query_map([], |r| r.get::<_, String>(2))?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(targets.iter().any(|t| t == "projects"))
}

fn migrate_to_v3(conn: &mut Connection) -> Result<(), Box<dyn std::error::Error>> {
    if table_has_fk_to_projects(conn, "project_locations")?
        && table_has_fk_to_projects(conn, "sessions")?
    {
        conn.execute_batch("PRAGMA user_version = 3;")?;
        return Ok(());
    }

    let fk_was_on: bool = conn
        .query_row("PRAGMA foreign_keys", [], |r| r.get::<_, i64>(0))
        .unwrap_or(1)
        != 0;
    conn.execute_batch("PRAGMA foreign_keys = OFF;")?;

    let res: Result<(), Box<dyn std::error::Error>> = (|| {
        let tx = conn.transaction()?;

        if !table_has_fk_to_projects(&tx, "project_locations")? {
            tx.execute_batch(
                "
                CREATE TABLE project_locations_v3 (
                    id               TEXT PRIMARY KEY,
                    project_id       TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
                    label            TEXT NOT NULL,
                    node_kind        TEXT NOT NULL,
                    node_target      TEXT NOT NULL DEFAULT '',
                    root_path        TEXT NOT NULL,
                    commands_json    TEXT NOT NULL DEFAULT '[]',
                    forwards_json    TEXT NOT NULL DEFAULT '[]',
                    forward_ssh_host TEXT,
                    created_at       TEXT NOT NULL,
                    UNIQUE(project_id, node_kind, node_target, root_path)
                );
                INSERT INTO project_locations_v3
                    (id, project_id, label, node_kind, node_target, root_path, commands_json, forwards_json, forward_ssh_host, created_at)
                SELECT id, project_id, label, node_kind, node_target, root_path, commands_json, forwards_json, forward_ssh_host, created_at
                FROM project_locations
                WHERE project_id IN (SELECT id FROM projects);
                DROP TABLE project_locations;
                ALTER TABLE project_locations_v3 RENAME TO project_locations;
                CREATE INDEX IF NOT EXISTS idx_project_locations_project_id ON project_locations(project_id);
                ",
            )?;
        }

        if !table_has_fk_to_projects(&tx, "sessions")? {
            tx.execute_batch(
                "
                CREATE TABLE sessions_v3 (
                    id               TEXT PRIMARY KEY,
                    project_id       TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
                    title            TEXT NOT NULL,
                    kind             TEXT NOT NULL,
                    node_kind        TEXT NOT NULL,
                    node_target      TEXT NOT NULL DEFAULT '',
                    root_path        TEXT NOT NULL,
                    cwd              TEXT NOT NULL,
                    preset_id        TEXT,
                    command          TEXT NOT NULL,
                    args_json        TEXT NOT NULL DEFAULT '[]',
                    commands_json    TEXT NOT NULL DEFAULT '[]',
                    forwards_json    TEXT NOT NULL DEFAULT '[]',
                    created_at       TEXT NOT NULL,
                    title_locked     INTEGER NOT NULL DEFAULT 0,
                    terminal_facts   TEXT,
                    archived         INTEGER NOT NULL DEFAULT 0,
                    forward_ssh_host TEXT
                );
                INSERT INTO sessions_v3
                    (id, project_id, title, kind, node_kind, node_target, root_path, cwd, preset_id, command, args_json, commands_json, forwards_json, created_at, title_locked, terminal_facts, archived, forward_ssh_host)
                SELECT id, project_id, title, kind, node_kind, node_target, root_path, cwd, preset_id, command, args_json, commands_json, forwards_json, created_at, title_locked, terminal_facts, archived, forward_ssh_host
                FROM sessions
                WHERE project_id IN (SELECT id FROM projects);
                DROP TABLE sessions;
                ALTER TABLE sessions_v3 RENAME TO sessions;
                CREATE INDEX IF NOT EXISTS idx_sessions_project_id ON sessions(project_id);
                ",
            )?;
        }

        {
            let mut stmt = tx.prepare("PRAGMA foreign_key_check")?;
            let has_violation = stmt.exists([])?;
            if has_violation {
                return Err(std::io::Error::other(
                    "PRAGMA foreign_key_check reported constraint violations after v3 migration",
                )
                .into());
            }
        }

        tx.execute_batch("PRAGMA user_version = 3;")?;
        tx.commit()?;
        Ok(())
    })();

    if fk_was_on {
        let _ = conn.execute_batch("PRAGMA foreign_keys = ON;");
    }
    res
}

fn migrate_to_v4(conn: &Connection) -> Result<(), Box<dyn std::error::Error>> {
    if !table_has_column(conn, "sessions", "agent_session_id")? {
        conn.execute_batch("ALTER TABLE sessions ADD COLUMN agent_session_id TEXT;")?;
    }
    if !table_has_column(conn, "sessions", "parent_session_id")? {
        conn.execute_batch("ALTER TABLE sessions ADD COLUMN parent_session_id TEXT;")?;
    }
    if !table_has_column(conn, "sessions", "role")? {
        conn.execute_batch("ALTER TABLE sessions ADD COLUMN role TEXT;")?;
    }
    Ok(())
}
