use std::collections::{HashMap, VecDeque};
use std::io::{Read, Write};
use std::path::{Component, Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use bytes::Bytes;
use chrono::Utc;
use harbor_core::preset::builtin_presets;
use harbor_protocol::{
    CreateSessionRequest, SessionKind, SessionState, SessionSummary, WsServerEvent,
};
use portable_pty::{ChildKiller, CommandBuilder, MasterPty, PtySize, native_pty_system};
use tokio::sync::broadcast;
use uuid::Uuid;

const MAX_SCROLLBACK_BYTES: usize = 2 * 1024 * 1024;
const IDLE_AFTER: Duration = Duration::from_secs(3);

struct SessionMeta {
    project_id: String,
    title: String,
    kind: SessionKind,
    preset_id: Option<String>,
    command: String,
    cwd: String,
    state: SessionState,
    exit_code: Option<i32>,
    created_at: String,
    last_output_at: Instant,
}

struct ManagedSession {
    id: Uuid,
    meta: Mutex<SessionMeta>,
    master: Mutex<Box<dyn MasterPty + Send>>,
    writer: Mutex<Box<dyn Write + Send>>,
    killer: Mutex<Box<dyn ChildKiller + Send + Sync>>,
    scrollback: Mutex<VecDeque<u8>>,
    output_tx: broadcast::Sender<Bytes>,
}

impl ManagedSession {
    fn summary(&self) -> SessionSummary {
        let m = self.meta.lock().expect("session meta lock");
        SessionSummary {
            id: self.id.to_string(),
            project_id: m.project_id.clone(),
            title: m.title.clone(),
            kind: m.kind,
            preset_id: m.preset_id.clone(),
            command: m.command.clone(),
            remote_target_id: None,
            cwd: m.cwd.clone(),
            state: m.state,
            exit_code: m.exit_code,
            created_at: m.created_at.clone(),
        }
    }
}

#[derive(Clone)]
pub struct PtyManager {
    sessions: Arc<Mutex<HashMap<Uuid, Arc<ManagedSession>>>>,
    events_tx: broadcast::Sender<WsServerEvent>,
    daemon_url: String,
}

impl PtyManager {
    pub fn new(events_tx: broadcast::Sender<WsServerEvent>, daemon_url: String) -> Self {
        let mgr = Self {
            sessions: Arc::new(Mutex::new(HashMap::new())),
            events_tx,
            daemon_url,
        };
        mgr.spawn_idle_watchdog();
        mgr
    }

    fn spawn_idle_watchdog(&self) {
        let sessions = self.sessions.clone();
        let events_tx = self.events_tx.clone();
        tokio::spawn(async move {
            let mut ticker = tokio::time::interval(Duration::from_secs(1));
            loop {
                ticker.tick().await;
                let snapshot: Vec<Arc<ManagedSession>> = {
                    let map = sessions.lock().expect("sessions map lock");
                    map.values().cloned().collect()
                };
                for s in snapshot {
                    let changed = {
                        let mut m = s.meta.lock().expect("session meta lock");
                        if m.state == SessionState::Working
                            && m.last_output_at.elapsed() >= IDLE_AFTER
                        {
                            m.state = SessionState::Idle;
                            Some((m.state, m.exit_code))
                        } else {
                            None
                        }
                    };
                    if let Some((state, exit_code)) = changed {
                        let _ = events_tx.send(WsServerEvent::SessionStateChanged {
                            session_id: s.id.to_string(),
                            state,
                            exit_code,
                        });
                    }
                }
            }
        });
    }

    pub fn list_sessions(&self, project_id: Option<&str>) -> Vec<SessionSummary> {
        let map = self.sessions.lock().expect("sessions map lock");
        let mut list: Vec<SessionSummary> = map
            .values()
            .map(|s| s.summary())
            .filter(|s| project_id.is_none_or(|pid| s.project_id == pid))
            .collect();
        list.sort_by(|a, b| a.created_at.cmp(&b.created_at));
        list
    }

    pub fn spawn_session(
        &self,
        project_root: &Path,
        req: CreateSessionRequest,
    ) -> Result<SessionSummary, String> {
        let presets = builtin_presets();
        let matched_preset = req
            .preset_id
            .as_deref()
            .and_then(|id| presets.iter().find(|p| p.id == id));

        let (command, args, default_title, kind) = if let Some(cmd) = req.command {
            let args = req.args.unwrap_or_default();
            let title = req.title.clone().unwrap_or_else(|| cmd.clone());
            (cmd, args, title, SessionKind::LocalAgentTui)
        } else if let Some(preset) = matched_preset {
            let args = req.args.unwrap_or_else(|| preset.args.clone());
            let kind = if preset.id == "shell" {
                SessionKind::LocalShell
            } else {
                SessionKind::LocalAgentTui
            };
            (
                preset.command.clone(),
                args,
                preset.name.clone(),
                kind,
            )
        } else {
            let shell = std::env::var("SHELL").unwrap_or_else(|_| "/bin/bash".into());
            (
                shell,
                vec!["-l".into()],
                "Shell".to_string(),
                SessionKind::LocalShell,
            )
        };

        let cwd = resolve_cwd(project_root, req.cwd_rel.as_deref())?;
        let cols = req.cols.unwrap_or(120).max(20);
        let rows = req.rows.unwrap_or(36).max(6);

        let pty_system = native_pty_system();
        let pair = pty_system
            .openpty(PtySize {
                rows,
                cols,
                pixel_width: 0,
                pixel_height: 0,
            })
            .map_err(|e| format!("failed to open PTY: {e}"))?;

        let id = Uuid::new_v4();
        let mut cmd_builder = CommandBuilder::new(&command);
        for arg in &args {
            cmd_builder.arg(arg);
        }
        cmd_builder.cwd(&cwd);
        cmd_builder.env("TERM", "xterm-256color");
        cmd_builder.env("COLORTERM", "truecolor");
        cmd_builder.env("HARBOR_SESSION_ID", id.to_string());
        cmd_builder.env("HARBOR_PROJECT_ID", &req.project_id);
        cmd_builder.env("HARBOR_DAEMON_URL", &self.daemon_url);

        let mut child = pair
            .slave
            .spawn_command(cmd_builder)
            .map_err(|e| format!("failed to spawn '{}': {e}", command))?;
        let killer = child.clone_killer();
        drop(pair.slave);

        let mut reader = pair
            .master
            .try_clone_reader()
            .map_err(|e| format!("failed to clone PTY reader: {e}"))?;
        let writer = pair
            .master
            .take_writer()
            .map_err(|e| format!("failed to take PTY writer: {e}"))?;

        let (output_tx, _) = broadcast::channel(256);
        let title = req.title.unwrap_or(default_title);
        let created_at = Utc::now().to_rfc3339();
        let cmd_display = if args.is_empty() {
            command.clone()
        } else {
            format!("{} {}", command, args.join(" "))
        };

        let session = Arc::new(ManagedSession {
            id,
            meta: Mutex::new(SessionMeta {
                project_id: req.project_id.clone(),
                title,
                kind,
                preset_id: req.preset_id,
                command: cmd_display,
                cwd: cwd.to_string_lossy().into_owned(),
                state: SessionState::Working,
                exit_code: None,
                created_at,
                last_output_at: Instant::now(),
            }),
            master: Mutex::new(pair.master),
            writer: Mutex::new(writer),
            killer: Mutex::new(killer),
            scrollback: Mutex::new(VecDeque::with_capacity(64 * 1024)),
            output_tx,
        });

        let summary = session.summary();
        {
            let mut map = self.sessions.lock().expect("sessions map lock");
            map.insert(id, session.clone());
        }
        let _ = self.events_tx.send(WsServerEvent::SessionsChanged {
            project_id: req.project_id,
        });

        // Dedicated OS thread for blocking PTY reads -> non-blocking Tokio broadcast
        let reader_session = session.clone();
        let events_tx = self.events_tx.clone();
        std::thread::Builder::new()
            .name(format!("pty-reader-{}", &id.to_string()[..8]))
            .spawn(move || {
                let mut buf = [0u8; 8192];
                loop {
                    match reader.read(&mut buf) {
                        Ok(0) => break,
                        Ok(n) => {
                            let chunk = Bytes::copy_from_slice(&buf[..n]);
                            {
                                let mut sb = reader_session
                                    .scrollback
                                    .lock()
                                    .expect("scrollback lock");
                                sb.extend(&buf[..n]);
                                if sb.len() > MAX_SCROLLBACK_BYTES {
                                    let excess = sb.len() - MAX_SCROLLBACK_BYTES;
                                    sb.drain(..excess);
                                }
                            }

                            let became_working = {
                                let mut m = reader_session.meta.lock().expect("meta lock");
                                m.last_output_at = Instant::now();
                                if m.state != SessionState::Working
                                    && m.state != SessionState::Exited
                                {
                                    m.state = SessionState::Working;
                                    true
                                } else {
                                    false
                                }
                            };
                            if became_working {
                                let _ = events_tx.send(WsServerEvent::SessionStateChanged {
                                    session_id: reader_session.id.to_string(),
                                    state: SessionState::Working,
                                    exit_code: None,
                                });
                            }

                            let _ = reader_session.output_tx.send(chunk);
                        }
                        Err(_) => break,
                    }
                }

                let exit_code = child.wait().ok().map(|s| s.exit_code() as i32);
                {
                    let mut m = reader_session.meta.lock().expect("meta lock");
                    m.state = SessionState::Exited;
                    m.exit_code = exit_code;
                }
                let _ = events_tx.send(WsServerEvent::SessionStateChanged {
                    session_id: reader_session.id.to_string(),
                    state: SessionState::Exited,
                    exit_code,
                });
            })
            .map_err(|e| format!("failed to spawn PTY reader thread: {e}"))?;

        Ok(summary)
    }

    /// Returns `(scrollback_snapshot, live_receiver)` for attaching a terminal client.
    pub fn subscribe(&self, id: Uuid) -> Option<(Bytes, broadcast::Receiver<Bytes>)> {
        let session = {
            let map = self.sessions.lock().expect("sessions map lock");
            map.get(&id).cloned()?
        };
        // Subscribe BEFORE snapshotting scrollback to avoid losing bytes between snapshot & live.
        let rx = session.output_tx.subscribe();
        let snapshot = {
            let sb = session.scrollback.lock().expect("scrollback lock");
            let mut vec = Vec::with_capacity(sb.len());
            let (a, b) = sb.as_slices();
            vec.extend_from_slice(a);
            vec.extend_from_slice(b);
            Bytes::from(vec)
        };
        Some((snapshot, rx))
    }

    pub fn write_input(&self, id: Uuid, data: &[u8]) -> Result<(), String> {
        let session = {
            let map = self.sessions.lock().expect("sessions map lock");
            map.get(&id)
                .cloned()
                .ok_or_else(|| format!("session '{id}' not found"))?
        };
        let mut writer = session.writer.lock().expect("writer lock");
        writer
            .write_all(data)
            .and_then(|_| writer.flush())
            .map_err(|e| format!("PTY write failed: {e}"))
    }

    /// Sends text wrapped in terminal Bracketed Paste markers (`ESC[200~ ... ESC[201~`).
    pub fn bracketed_paste(&self, id: Uuid, text: &str, submit: bool) -> Result<(), String> {
        let mut payload = Vec::with_capacity(text.len() + 16);
        payload.extend_from_slice(b"\x1b[200~");
        payload.extend_from_slice(text.as_bytes());
        payload.extend_from_slice(b"\x1b[201~");
        if submit {
            payload.push(b'\r');
        }
        self.write_input(id, &payload)
    }

    pub fn resize(&self, id: Uuid, cols: u16, rows: u16) -> Result<(), String> {
        let session = {
            let map = self.sessions.lock().expect("sessions map lock");
            map.get(&id)
                .cloned()
                .ok_or_else(|| format!("session '{id}' not found"))?
        };
        let master = session.master.lock().expect("master lock");
        master
            .resize(PtySize {
                rows: rows.max(2),
                cols: cols.max(10),
                pixel_width: 0,
                pixel_height: 0,
            })
            .map_err(|e| format!("PTY resize failed: {e}"))
    }

    pub fn kill_session(&self, id: Uuid) -> Result<bool, String> {
        let removed = {
            let mut map = self.sessions.lock().expect("sessions map lock");
            map.remove(&id)
        };
        let Some(session) = removed else {
            return Ok(false);
        };
        let project_id = session.meta.lock().expect("meta lock").project_id.clone();
        if let Ok(mut killer) = session.killer.lock() {
            let _ = killer.kill();
        }
        let _ = self.events_tx.send(WsServerEvent::SessionsChanged { project_id });
        Ok(true)
    }

    pub fn kill_project_sessions(&self, project_id: &str) {
        let ids: Vec<Uuid> = {
            let map = self.sessions.lock().expect("sessions map lock");
            map.iter()
                .filter(|(_, s)| s.meta.lock().expect("meta lock").project_id == project_id)
                .map(|(id, _)| *id)
                .collect()
        };
        for id in ids {
            let _ = self.kill_session(id);
        }
    }
}

fn resolve_cwd(project_root: &Path, cwd_rel: Option<&str>) -> Result<PathBuf, String> {
    let Some(rel) = cwd_rel.map(str::trim).filter(|s| !s.is_empty() && *s != ".") else {
        return Ok(project_root.to_path_buf());
    };
    let mut sub = PathBuf::new();
    for c in Path::new(rel).components() {
        match c {
            Component::CurDir => {}
            Component::Normal(part) => sub.push(part),
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                return Err(format!("cwd_rel '{rel}' escapes project root"));
            }
        }
    }
    let full = project_root.join(sub);
    if !full.is_dir() {
        return Err(format!("cwd '{}' is not a directory", full.display()));
    }
    Ok(full)
}
