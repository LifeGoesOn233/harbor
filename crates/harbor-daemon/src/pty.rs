use std::collections::{HashMap, VecDeque};
use std::io::{Read, Write};
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use bytes::Bytes;
use chrono::Utc;
use harbor_core::path::expand_home_path;
use harbor_core::preset::builtin_presets;
use harbor_protocol::{
    AgentHookRequest, CommandSpec, CreateSessionRequest, GitRepoRef, NodeRef, PortForwardSpec,
    ProcessState, SessionCapabilities, SessionState, SessionSummary, SessionWorkload, TurnResult,
    TurnSource, TurnState, WsServerEvent,
};
use portable_pty::{ChildKiller, CommandBuilder, MasterPty, PtySize, native_pty_system};
use tokio::sync::broadcast;
use uuid::Uuid;

use crate::osc::{OscEvent, OscScanner, OscSignal};
use crate::turn::{TurnTracker, legacy};

const MAX_SCROLLBACK_BYTES: usize = 2 * 1024 * 1024;

/// Execution target resolved for spawning a local PTY session (directly or inside Harbor Node).
pub struct SpawnSessionTarget {
    pub forced_session_id: Option<Uuid>,
    pub node: NodeRef,
    pub root_path: String,
    pub forward_ssh_host: Option<String>,
    pub title_locked: bool,
    pub repos: Vec<GitRepoRef>,
    pub commands: Vec<CommandSpec>,
    pub forwards: Vec<PortForwardSpec>,
}

struct SessionMeta {
    project_id: String,
    title: String,
    title_locked: bool,
    workload: SessionWorkload,
    node: NodeRef,
    root_path: String,
    forward_ssh_host: Option<String>,
    preset_id: Option<String>,
    command: String,
    args: Vec<String>,
    cwd: String,
    repos: Vec<GitRepoRef>,
    commands: Vec<CommandSpec>,
    forwards: Vec<PortForwardSpec>,
    created_at: String,
    tracker: TurnTracker,
    primary_seen: bool,
    last_size: (u16, u16),
    in_alt_screen: bool,
}

pub struct PtySubscription {
    pub snapshot: Bytes,
    pub live_rx: broadcast::Receiver<Bytes>,
    pub start_offset: u64,
    pub end_offset: u64,
    pub reset: bool,
}

struct ScrollbackBuffer {
    buf: VecDeque<u8>,
    total_bytes: u64,
}

impl ScrollbackBuffer {
    fn new() -> Self {
        Self {
            buf: VecDeque::with_capacity(64 * 1024),
            total_bytes: 0,
        }
    }

    fn push(&mut self, data: &[u8]) {
        self.total_bytes = self.total_bytes.saturating_add(data.len() as u64);
        if data.len() >= MAX_SCROLLBACK_BYTES {
            self.buf.clear();
            self.buf.extend(&data[data.len() - MAX_SCROLLBACK_BYTES..]);
            return;
        }
        self.buf.extend(data);
        if self.buf.len() > MAX_SCROLLBACK_BYTES {
            let excess = self.buf.len() - MAX_SCROLLBACK_BYTES;
            self.buf.drain(..excess);
        }
    }

    fn slice_from(&self, from_offset: Option<u64>) -> (Bytes, u64, u64, bool) {
        let end_offset = self.total_bytes;
        let start_offset = end_offset.saturating_sub(self.buf.len() as u64);
        let (a, b) = self.buf.as_slices();
        match from_offset {
            Some(c) if c >= start_offset && c <= end_offset => {
                let skip = (c - start_offset) as usize;
                let mut vec = Vec::with_capacity(self.buf.len().saturating_sub(skip));
                if skip < a.len() {
                    vec.extend_from_slice(&a[skip..]);
                    vec.extend_from_slice(b);
                } else {
                    vec.extend_from_slice(&b[skip - a.len()..]);
                }
                (Bytes::from(vec), c, end_offset, false)
            }
            Some(_) => {
                let mut vec = Vec::with_capacity(self.buf.len());
                vec.extend_from_slice(a);
                vec.extend_from_slice(b);
                (Bytes::from(vec), start_offset, end_offset, true)
            }
            None => {
                let mut vec = Vec::with_capacity(self.buf.len());
                vec.extend_from_slice(a);
                vec.extend_from_slice(b);
                (Bytes::from(vec), start_offset, end_offset, false)
            }
        }
    }
}

struct ManagedSession {
    id: Uuid,
    meta: Mutex<SessionMeta>,
    master: Mutex<Box<dyn MasterPty + Send>>,
    writer: Mutex<Box<dyn Write + Send>>,
    killer: Mutex<Box<dyn ChildKiller + Send + Sync>>,
    killed_explicitly: AtomicBool,
    scrollback: Mutex<ScrollbackBuffer>,
    output_tx: broadcast::Sender<Bytes>,
}

impl ManagedSession {
    fn summary(&self) -> SessionSummary {
        let m = self.meta.lock().expect("session meta lock");
        SessionSummary {
            id: self.id.to_string(),
            project_id: m.project_id.clone(),
            title: m.title.clone(),
            workload: m.workload,
            capabilities: SessionCapabilities::for_target(&m.node, m.forward_ssh_host.as_deref()),
            node: m.node.clone(),
            root_path: m.root_path.clone(),
            forward_ssh_host: m.forward_ssh_host.clone(),
            preset_id: m.preset_id.clone(),
            command: m.command.clone(),
            args: m.args.clone(),
            cwd: m.cwd.clone(),
            facts: m.tracker.facts.clone(),
            repos: m.repos.clone(),
            commands: m.commands.clone(),
            forwards: m.forwards.clone(),
            archived: false,
            created_at: m.created_at.clone(),
        }
    }
}

type ExitCallback = Arc<dyn Fn(Uuid, &harbor_protocol::SessionFacts) + Send + Sync>;

#[derive(Clone)]
pub struct PtyManager {
    sessions: Arc<Mutex<HashMap<Uuid, Arc<ManagedSession>>>>,
    events_tx: broadcast::Sender<WsServerEvent>,
    daemon_url: String,
    auth_token: Option<String>,
    pub on_exit: Option<ExitCallback>,
}

impl PtyManager {
    pub fn new(events_tx: broadcast::Sender<WsServerEvent>, daemon_url: String) -> Self {
        Self {
            sessions: Arc::new(Mutex::new(HashMap::new())),
            events_tx,
            daemon_url,
            auth_token: None,
            on_exit: None,
        }
    }

    pub fn with_auth_token(mut self, token: Option<String>) -> Self {
        self.auth_token = token;
        self
    }

    pub fn live_session_count(&self) -> usize {
        self.sessions
            .lock()
            .expect("sessions map lock")
            .values()
            .filter(|s| {
                s.meta.lock().expect("meta lock").tracker.facts.process == ProcessState::Running
            })
            .count()
    }

    pub fn session_summary(&self, id: Uuid) -> Option<SessionSummary> {
        self.sessions
            .lock()
            .expect("sessions map lock")
            .get(&id)
            .map(|s| s.summary())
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
        target: SpawnSessionTarget,
        req: CreateSessionRequest,
    ) -> Result<SessionSummary, String> {
        let presets = builtin_presets();
        let matched_preset = req
            .preset_id
            .as_deref()
            .and_then(|id| presets.iter().find(|p| p.id == id));

        let (command, args, default_title, workload, effective_preset) =
            if let Some(cmd) = req.command {
                let args = req.args.unwrap_or_default();
                let title = req.title.clone().unwrap_or_else(|| cmd.clone());
                let wl = if req.preset_id.as_deref() == Some("shell") {
                    SessionWorkload::Shell
                } else {
                    SessionWorkload::AgentCli
                };
                (cmd, args, title, wl, req.preset_id)
            } else if let Some(preset) = matched_preset {
                let args = req.args.unwrap_or_else(|| preset.args.clone());
                let wl = if preset.id == "shell" {
                    SessionWorkload::Shell
                } else {
                    SessionWorkload::AgentCli
                };
                (
                    preset.command.clone(),
                    args,
                    preset.name.clone(),
                    wl,
                    Some(preset.id.clone()),
                )
            } else {
                let shell = std::env::var("SHELL").unwrap_or_else(|_| "/bin/bash".into());
                (
                    shell,
                    vec!["-l".into()],
                    "Shell".to_string(),
                    SessionWorkload::Shell,
                    Some("shell".to_string()),
                )
            };

        let stored_cmd = command.clone();
        let stored_args = args.clone();
        let resolved_root = expand_home_path(&target.root_path);
        let stored_root_path = resolved_root.to_string_lossy().into_owned();
        let spawn_cwd = resolve_cwd(&resolved_root, req.cwd_rel.as_deref())?;
        let display_cwd = spawn_cwd.to_string_lossy().into_owned();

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

        let id = target.forced_session_id.unwrap_or_else(Uuid::new_v4);
        let generation = Uuid::new_v4().to_string();
        let mut cmd_builder = CommandBuilder::new(&command);
        for arg in &args {
            cmd_builder.arg(arg);
        }
        cmd_builder.cwd(&spawn_cwd);
        cmd_builder.env("TERM", "xterm-256color");
        cmd_builder.env("COLORTERM", "truecolor");
        if effective_preset.as_deref() == Some("agy") {
            cmd_builder.env("AGY_CLI_OSC7501", "on");
        }
        cmd_builder.env("HARBOR_GENERATION", &generation);
        cmd_builder.env("HARBOR_SESSION_ID", id.to_string());
        cmd_builder.env("HARBOR_PROJECT_ID", &req.project_id);
        cmd_builder.env("HARBOR_DAEMON_URL", &self.daemon_url);
        cmd_builder.env(
            "HARBOR_HOOK_URL",
            format!("{}/api/hooks/agent", self.daemon_url.trim_end_matches('/')),
        );
        if let Some(token) = &self.auth_token {
            cmd_builder.env("HARBOR_AUTH_TOKEN", token);
        }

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

        let session = Arc::new(ManagedSession {
            id,
            meta: Mutex::new(SessionMeta {
                project_id: req.project_id.clone(),
                title,
                title_locked: target.title_locked,
                workload,
                node: target.node,
                root_path: stored_root_path,
                forward_ssh_host: target.forward_ssh_host,
                preset_id: effective_preset,
                command: stored_cmd,
                args: stored_args,
                cwd: display_cwd,
                repos: target.repos,
                commands: target.commands,
                forwards: target.forwards,
                created_at,
                tracker: TurnTracker::new(generation),
                primary_seen: false,
                last_size: (cols, rows),
                in_alt_screen: false,
            }),
            master: Mutex::new(pair.master),
            writer: Mutex::new(writer),
            killer: Mutex::new(killer),
            killed_explicitly: AtomicBool::new(false),
            scrollback: Mutex::new(ScrollbackBuffer::new()),
            output_tx,
        });

        let summary = session.summary();
        {
            let mut map = self.sessions.lock().expect("sessions map lock");
            map.insert(id, session.clone());
        }

        // Dedicated OS thread for blocking PTY reads -> non-blocking Tokio broadcast + L2 OSC scan
        let on_exit = self.on_exit.clone();
        let reader_session = session.clone();
        let events_tx = self.events_tx.clone();
        std::thread::Builder::new()
            .name(format!("pty-reader-{}", &id.to_string()[..8]))
            .spawn(move || {
                let mut buf = [0u8; 8192];
                let mut osc_scanner = OscScanner::new();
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
                                sb.push(&buf[..n]);
                                let _ = reader_session.output_tx.send(chunk);
                            }

                            let osc_events = osc_scanner.advance(&buf[..n]);
                            let alt_transition = detect_alt_screen_transition(&buf[..n]);

                            if !reader_session.killed_explicitly.load(Ordering::SeqCst) {
                                {
                                    let mut m = reader_session.meta.lock().expect("meta lock");
                                    if let Some(in_alt) = alt_transition {
                                        m.in_alt_screen = in_alt;
                                    }
                                    activity(&mut m, false);
                                }
                                for osc_evt in osc_events {
                                    dispatch_osc_event(&reader_session, &events_tx, osc_evt);
                                }
                            }
                        }
                        Err(_) => break,
                    }
                }

                let exit_code = child.wait().ok().map(|s| s.exit_code() as i32);
                if !reader_session.killed_explicitly.load(Ordering::SeqCst) {
                    let mut m = reader_session.meta.lock().expect("meta lock");
                    if m.tracker.facts.process == ProcessState::Running {
                        m.tracker.terminate(ProcessState::Exited, exit_code);
                        if let Some(save) = on_exit {
                            save(id, &m.tracker.facts);
                        }
                        publish(&mut m, reader_session.id, &events_tx);
                    }
                }
            })
            .map_err(|e| format!("failed to spawn PTY reader thread: {e}"))?;

        Ok(summary)
    }

    /// Applies an explicit L1 CLI hook state transition (`working`, `waiting_approval`, `done`, `idle`).
    pub fn apply_hook_state(&self, id: Uuid, req: &AgentHookRequest) -> Result<(), String> {
        let session = {
            let map = self.sessions.lock().expect("sessions map lock");
            map.get(&id)
                .cloned()
                .ok_or_else(|| format!("session '{id}' not found"))?
        };

        let mut m = session.meta.lock().expect("meta lock");
        if m.tracker.facts.process != ProcessState::Running
            || req
                .generation
                .as_ref()
                .is_some_and(|g| g != &m.tracker.facts.generation)
        {
            return Ok(());
        }
        let Some(turn) = turn_for(req.state) else {
            return Ok(());
        };
        if !m
            .tracker
            .accepts(turn, req.turn_id.as_deref(), req.request_id.as_deref())
        {
            return Ok(());
        }
        if let Some(title) = req
            .title
            .as_deref()
            .map(str::trim)
            .filter(|t| !t.is_empty())
            && !m.title_locked
            && m.title != title
        {
            m.title = title.to_owned();
            let _ = self.events_tx.send(WsServerEvent::SessionTitleChanged {
                session_id: id.to_string(),
                title: title.to_owned(),
            });
        }
        semantic(
            &mut m,
            id,
            &self.events_tx,
            turn,
            TurnSource::Hook,
            Some(req),
            req.message.as_deref(),
        );
        Ok(())
    }

    /// Returns a cursor-aware scrollback slice + live broadcast receiver for a session.
    pub fn subscribe_from(&self, id: Uuid, from_offset: Option<u64>) -> Option<PtySubscription> {
        let session = {
            let map = self.sessions.lock().expect("sessions map lock");
            map.get(&id).cloned()?
        };
        // Append+broadcast uses this same lock, so no chunk is both replayed and received live.
        let sb = session.scrollback.lock().expect("scrollback lock");
        let live_rx = session.output_tx.subscribe();
        let (snapshot, start_offset, end_offset, reset) = sb.slice_from(from_offset);
        Some(PtySubscription {
            snapshot,
            live_rx,
            start_offset,
            end_offset,
            reset,
        })
    }

    pub fn write_input(&self, id: Uuid, data: &[u8]) -> Result<(), String> {
        let session = {
            let map = self.sessions.lock().expect("sessions map lock");
            map.get(&id)
                .cloned()
                .ok_or_else(|| format!("session '{id}' not found"))?
        };
        {
            let mut writer = session.writer.lock().expect("writer lock");
            writer
                .write_all(data)
                .and_then(|_| writer.flush())
                .map_err(|e| format!("PTY write failed: {e}"))?;
        }
        if !data.is_empty() {
            activity(&mut session.meta.lock().expect("meta lock"), true);
        }
        Ok(())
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
        let cols = cols.max(10);
        let rows = rows.max(2);
        let (prev_size, in_alt) = {
            let mut m = session.meta.lock().expect("meta lock");
            let prev = m.last_size;
            m.last_size = (cols, rows);
            (prev, m.in_alt_screen)
        };
        let master = session.master.lock().expect("master lock");
        // Full-screen alt-screen TUIs (e.g., Codex/Claude) only repaint on SIGWINCH; when a new
        // client reattaches at identical dimensions, briefly step rows - 1 to force a repaint.
        if in_alt && prev_size == (cols, rows) && rows > 3 {
            let _ = master.resize(PtySize {
                rows: rows - 1,
                cols,
                pixel_width: 0,
                pixel_height: 0,
            });
        }
        master
            .resize(PtySize {
                rows,
                cols,
                pixel_width: 0,
                pixel_height: 0,
            })
            .map_err(|e| format!("PTY resize failed: {e}"))
    }

    pub fn rename_session(
        &self,
        id: Uuid,
        title: String,
        lock_title: bool,
    ) -> Option<SessionSummary> {
        let session = {
            let map = self.sessions.lock().expect("sessions map lock");
            map.get(&id).cloned()?
        };
        {
            let mut m = session.meta.lock().expect("meta lock");
            m.title = title.clone();
            if lock_title {
                m.title_locked = true;
            }
        }
        let _ = self.events_tx.send(WsServerEvent::SessionTitleChanged {
            session_id: id.to_string(),
            title,
        });
        Some(session.summary())
    }

    pub fn kill_session(&self, id: Uuid) -> Result<Option<SessionSummary>, String> {
        let mut map = self.sessions.lock().expect("sessions map lock");
        let Some(session) = map.get(&id).cloned() else {
            return Ok(None);
        };
        {
            let mut m = session.meta.lock().expect("meta lock");
            if m.tracker.facts.process == ProcessState::Running {
                session
                    .killer
                    .lock()
                    .expect("killer lock")
                    .kill()
                    .map_err(|e| format!("PTY stop failed: {e}"))?;
                session.killed_explicitly.store(true, Ordering::SeqCst);
                m.tracker.terminate(ProcessState::Stopped, None);
            }
        }
        map.remove(&id);
        Ok(Some(session.summary()))
    }

    pub fn kill_project_sessions(&self, project_id: &str) -> Vec<SessionSummary> {
        let ids: Vec<Uuid> = {
            let map = self.sessions.lock().expect("sessions map lock");
            map.iter()
                .filter(|(_, s)| s.meta.lock().expect("meta lock").project_id == project_id)
                .map(|(id, _)| *id)
                .collect()
        };
        ids.into_iter()
            .filter_map(|id| self.kill_session(id).ok().flatten())
            .collect()
    }

    /// Terminates all active PTY sessions on daemon shutdown.
    pub fn kill_all_sessions(&self) {
        let drained: Vec<Arc<ManagedSession>> = {
            let mut map = self.sessions.lock().expect("sessions map lock");
            map.drain().map(|(_, session)| session).collect()
        };
        for session in drained {
            session.killed_explicitly.store(true, Ordering::SeqCst);
            if let Ok(mut killer) = session.killer.lock() {
                let _ = killer.kill();
            }
        }
    }
}

fn activity(m: &mut SessionMeta, input: bool) {
    if m.tracker.facts.process != ProcessState::Running {
        return;
    }
    m.tracker.activity(input, Utc::now().timestamp_millis());
}

fn publish(m: &mut SessionMeta, id: Uuid, tx: &broadcast::Sender<WsServerEvent>) {
    let _ = tx.send(WsServerEvent::SessionStateChanged {
        session_id: id.to_string(),
        facts: m.tracker.facts.clone(),
    });
}

fn turn_for(state: SessionState) -> Option<TurnState> {
    Some(match state {
        SessionState::Working => TurnState::Working,
        SessionState::WaitingApproval => TurnState::Approval,
        SessionState::Done => TurnState::Ended,
        SessionState::Idle => TurnState::Idle,
        _ => return None,
    })
}

fn semantic(
    m: &mut SessionMeta,
    id: Uuid,
    tx: &broadcast::Sender<WsServerEvent>,
    turn: TurnState,
    source: TurnSource,
    hook: Option<&AgentHookRequest>,
    message: Option<&str>,
) {
    if m.tracker.facts.process != ProcessState::Running {
        return;
    }
    let primary = match m.preset_id.as_deref() {
        Some("claude-code") => TurnSource::Hook,
        Some("codex" | "agy") => TurnSource::Osc7501,
        _ => TurnSource::None,
    };
    if source == primary {
        m.primary_seen = true;
    } else if m.primary_seen
        && (matches!(turn, TurnState::Ended | TurnState::Working)
            || (matches!(turn, TurnState::Idle | TurnState::Unknown)
                && matches!(
                    m.tracker.facts.turn,
                    TurnState::Working
                        | TurnState::Approval
                        | TurnState::NeedsInput
                        | TurnState::Blocked
                )))
    {
        return;
    }
    let before = m.tracker.facts.seq;
    let notify = m.tracker.observe(
        turn,
        source,
        hook.and_then(|r| r.turn_id.as_deref()),
        hook.and_then(|r| r.request_id.as_deref()),
        hook.and_then(|r| r.result),
        Utc::now().timestamp_millis(),
    );
    if before == m.tracker.facts.seq {
        return;
    }
    publish(m, id, tx);
    if notify {
        let body = message
            .filter(|v| !v.trim().is_empty())
            .map(String::from)
            .unwrap_or_else(|| {
                match turn {
                    TurnState::Ended => {
                        match m.tracker.facts.last_turn_outcome.as_ref().map(|o| o.result) {
                            Some(TurnResult::Failed) => "Turn failed",
                            Some(TurnResult::Interrupted) => "Turn interrupted",
                            _ => "Turn finished",
                        }
                    }
                    TurnState::Approval => "Waiting for approval",
                    TurnState::NeedsInput => "Waiting for input",
                    _ => "Agent blocked",
                }
                .into()
            });
        emit_session_notification(
            tx,
            id,
            m.project_id.clone(),
            m.title.clone(),
            body,
            legacy(turn),
        );
    }
}

fn emit_session_notification(
    events_tx: &broadcast::Sender<WsServerEvent>,
    session_id: Uuid,
    project_id: String,
    title: String,
    body: String,
    state: SessionState,
) {
    let _ = events_tx.send(WsServerEvent::SessionNotification {
        session_id: session_id.to_string(),
        project_id,
        title,
        body,
        state,
    });
}

fn dispatch_osc_event(
    session: &Arc<ManagedSession>,
    events_tx: &broadcast::Sender<WsServerEvent>,
    osc_evt: OscEvent,
) {
    match osc_evt {
        OscEvent::Signal(signal) => {
            let turn = match signal {
                OscSignal::Blocked => TurnState::Blocked,
                OscSignal::NeedsInput => TurnState::NeedsInput,
                OscSignal::Clear => TurnState::Unknown,
            };
            semantic(
                &mut session.meta.lock().expect("meta lock"),
                session.id,
                events_tx,
                turn,
                TurnSource::Osc7501,
                None,
                None,
            );
        }
        OscEvent::State { state, message } => {
            if let Some(turn) = turn_for(state) {
                semantic(
                    &mut session.meta.lock().expect("meta lock"),
                    session.id,
                    events_tx,
                    turn,
                    TurnSource::Osc7501,
                    None,
                    message.as_deref(),
                );
            }
        }
        OscEvent::Notify { title, body, .. } => {
            let m = session.meta.lock().expect("meta lock");
            if m.tracker.facts.process == ProcessState::Running {
                emit_session_notification(
                    events_tx,
                    session.id,
                    m.project_id.clone(),
                    title.unwrap_or_else(|| m.title.clone()),
                    body,
                    legacy(m.tracker.facts.turn),
                );
            }
        }
        OscEvent::Title {
            title: new_title,
            explicit,
        } => {
            let changed = {
                let mut m = session.meta.lock().expect("meta lock");
                let allowed_source = osc_title_allowed(m.workload, explicit);
                if !allowed_source
                    || m.tracker.facts.process != ProcessState::Running
                    || m.title_locked
                    || m.title == new_title
                {
                    false
                } else {
                    m.title = new_title.clone();
                    true
                }
            };
            if changed {
                let _ = events_tx.send(WsServerEvent::SessionTitleChanged {
                    session_id: session.id.to_string(),
                    title: new_title,
                });
            }
        }
    }
}

fn osc_title_allowed(workload: SessionWorkload, explicit: bool) -> bool {
    explicit || workload == SessionWorkload::AgentCli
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

fn find_last_subslice(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    haystack
        .windows(needle.len())
        .rposition(|window| window == needle)
}

fn detect_alt_screen_transition(bytes: &[u8]) -> Option<bool> {
    let enter_seqs: [&[u8]; 3] = [b"\x1b[?1049h", b"\x1b[?47h", b"\x1b[?1047h"];
    let leave_seqs: [&[u8]; 3] = [b"\x1b[?1049l", b"\x1b[?47l", b"\x1b[?1047l"];

    let last_enter = enter_seqs
        .iter()
        .filter_map(|seq| find_last_subslice(bytes, seq))
        .max();
    let last_leave = leave_seqs
        .iter()
        .filter_map(|seq| find_last_subslice(bytes, seq))
        .max();

    match (last_enter, last_leave) {
        (Some(e), Some(l)) => Some(e > l),
        (Some(_), None) => Some(true),
        (None, Some(_)) => Some(false),
        (None, None) => None,
    }
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use harbor_protocol::SessionWorkload;

    use super::{detect_alt_screen_transition, osc_title_allowed};

    #[cfg(unix)]
    #[tokio::test]
    async fn io_activity_and_stale_hook_do_not_corrupt_a_turn_or_flood_ws() {
        use super::*;
        let (tx, mut rx) = broadcast::channel(64);
        let manager = PtyManager::new(tx, String::new());
        let id = Uuid::new_v4();
        let spawn = |command: &str, args: &[&str]| {
            manager
                .spawn_session(
                    SpawnSessionTarget {
                        forced_session_id: Some(id),
                        node: NodeRef::Local,
                        root_path: "/tmp".into(),
                        forward_ssh_host: None,
                        title_locked: false,
                        repos: vec![],
                        commands: vec![],
                        forwards: vec![],
                    },
                    serde_json::from_value(
                        serde_json::json!({"project_id":"p", "command":command,"args":args, "preset_id": (command == "/bin/cat").then_some("claude-code")}),
                    )
                    .unwrap(),
                )
                .unwrap()
        };
        let first = spawn("/bin/cat", &[]).facts;
        let mut hook: AgentHookRequest = serde_json::from_value(serde_json::json!({"session_id":id.to_string(),"state":"working","generation":first.generation})).unwrap();
        manager.apply_hook_state(id, &hook).unwrap();
        hook.state = SessionState::WaitingApproval;
        manager.apply_hook_state(id, &hook).unwrap();
        let live = manager.sessions.lock().unwrap().get(&id).unwrap().clone();
        dispatch_osc_event(
            &live,
            &manager.events_tx,
            OscEvent::Signal(OscSignal::Clear),
        );
        dispatch_osc_event(
            &live,
            &manager.events_tx,
            OscEvent::State {
                state: SessionState::Idle,
                message: None,
            },
        );
        // Drain semantic events produced by hooks above.
        while rx.try_recv().is_ok() {}
        let seq_before_io = manager.list_sessions(None).remove(0).facts.seq;
        manager.write_input(id, b"\x1b[A\x1b\r").unwrap();
        manager.bracketed_paste(id, "draft", false).unwrap();
        tokio::time::sleep(Duration::from_millis(80)).await;
        // Raw PTY I/O must NOT increment facts.seq or broadcast SessionStateChanged!
        assert!(matches!(rx.try_recv(), Err(broadcast::error::TryRecvError::Empty)));
        let snapshot = manager.list_sessions(None).remove(0);
        let f = snapshot.facts;
        assert_eq!(f.seq, seq_before_io);
        assert_eq!(f.turn, TurnState::Approval);
        let activity = f.activity.unwrap();
        assert!(activity.last_input_ms.is_some() && activity.last_output_ms.is_some());
        hook.state = SessionState::Done;
        manager.apply_hook_state(id, &hook).unwrap();
        manager.apply_hook_state(id, &hook).unwrap();
        let mut ends = 0;
        while let Ok(event) = rx.try_recv() {
            if matches!(
                event,
                WsServerEvent::SessionNotification {
                    state: SessionState::Done,
                    ..
                }
            ) {
                ends += 1;
            }
        }
        assert_eq!(ends, 1);
        let stopped = manager.kill_session(id).unwrap().unwrap().facts;
        assert_eq!(stopped.process, ProcessState::Stopped);
        assert!(stopped.last_turn_outcome.is_some());
        let second = spawn("/bin/sh", &["-c", "read line; exit 7"]).facts;
        assert_ne!(first.generation, second.generation);
        manager.apply_hook_state(id, &hook).unwrap();
        assert_eq!(manager.list_sessions(None)[0].facts.turn, TurnState::Unknown);
        manager.write_input(id, b"exit\r").unwrap();
        let exited = tokio::time::timeout(Duration::from_secs(3), async {
            loop {
                if let WsServerEvent::SessionStateChanged { facts, .. } = rx.recv().await.unwrap()
                    && facts.process == ProcessState::Exited
                {
                    break facts;
                }
            }
        })
        .await
        .unwrap();
        assert_eq!(exited.process, ProcessState::Exited);
        assert_eq!(exited.exit_code, Some(7));
        assert_eq!(exited.turn, TurnState::Unknown);
        assert!(exited.last_turn_outcome.is_none());
        hook.generation = Some(second.generation);
        manager.apply_hook_state(id, &hook).unwrap();
        assert_eq!(manager.list_sessions(None)[0].facts, exited);
    }

    #[test]
    fn detects_alt_screen_enter_and_leave() {
        assert_eq!(detect_alt_screen_transition(b"hello \x1b[?1049hworld"), Some(true));
        assert_eq!(detect_alt_screen_transition(b"\x1b[?1049hfoo\x1b[?1049l"), Some(false));
        assert_eq!(detect_alt_screen_transition(b"\x1b[?47l\x1b[?1049h"), Some(true));
        assert_eq!(detect_alt_screen_transition(b"plain terminal output"), None);
    }

    #[test]
    fn allows_implicit_osc_titles_for_agent_workloads() {
        assert!(osc_title_allowed(SessionWorkload::AgentCli, false));
        assert!(!osc_title_allowed(SessionWorkload::Shell, false));
        assert!(osc_title_allowed(SessionWorkload::Shell, true));
    }
}
