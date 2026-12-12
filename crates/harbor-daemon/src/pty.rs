use std::collections::{HashMap, VecDeque};
use std::io::{Read, Write};
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use bytes::Bytes;
use chrono::Utc;
use harbor_core::adapter::{find_adapter, primary_turn_source_for_preset};
use harbor_core::path::expand_home_path;
use harbor_protocol::{
    AgentHookRequest, CommandSpec, CreateSessionRequest, GitRepoRef, NodeRef, PortForwardSpec,
    ProcessState, SessionCapabilities, SessionState, SessionSummary, SessionTailResponse,
    SessionWorkload, TurnResult, TurnSource, TurnState, WsServerEvent,
};
use portable_pty::{ChildKiller, CommandBuilder, MasterPty, PtySize, native_pty_system};
use tokio::sync::{broadcast, mpsc, oneshot};
use uuid::Uuid;

use crate::osc::{OscEvent, OscScanner, OscSignal, PlainTextExtractor};
use crate::turn::{TurnTracker, TurnTransition, legacy};

const MAX_SCROLLBACK_BYTES: usize = 2 * 1024 * 1024;
pub const MAX_TAIL_BYTES: usize = 256 * 1024;
const PTY_WRITER_QUEUE_CAP: usize = 256;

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
    pub parent_session_id: Option<String>,
    pub role: Option<String>,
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
    agent_session_id: Option<String>,
    parent_session_id: Option<String>,
    role: Option<String>,
    created_at: String,
    tracker: TurnTracker,
    primary_seen: bool,
    last_size: (u16, u16),
    in_alt_screen: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PtyWriteError {
    NotFound,
    QueueFull,
    Closed,
    Timeout,
    Io(String),
}

impl std::fmt::Display for PtyWriteError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::NotFound => write!(f, "session not found"),
            Self::QueueFull => write!(f, "PTY input queue is full"),
            Self::Closed => write!(f, "PTY writer is closed"),
            Self::Timeout => write!(f, "Timed out waiting for PTY write"),
            Self::Io(msg) => write!(f, "{msg}"),
        }
    }
}

impl std::error::Error for PtyWriteError {}

struct PtyWriteReq {
    data: Bytes,
    ack: Option<oneshot::Sender<Result<(), String>>>,
}

pub struct PtySubscription {
    pub snapshot: Bytes,
    pub live_rx: broadcast::Receiver<Bytes>,
    pub start_offset: u64,
    pub end_offset: u64,
    pub reset: bool,
    pub already_attached: bool,
}

struct ScrollbackBuffer {
    buf: VecDeque<u8>,
    total_bytes: u64,
    plain_buf: VecDeque<u8>,
    plain_total_bytes: u64,
    plain_extractor: PlainTextExtractor,
}

fn push_bounded_deque(buf: &mut VecDeque<u8>, total_bytes: &mut u64, data: &[u8]) {
    *total_bytes = total_bytes.saturating_add(data.len() as u64);
    if data.len() >= MAX_SCROLLBACK_BYTES {
        buf.clear();
        buf.extend(&data[data.len() - MAX_SCROLLBACK_BYTES..]);
        return;
    }
    buf.extend(data);
    if buf.len() > MAX_SCROLLBACK_BYTES {
        let excess = buf.len() - MAX_SCROLLBACK_BYTES;
        buf.drain(..excess);
    }
}

fn tail_from_deque(buf: &VecDeque<u8>, total_bytes: u64, max_bytes: usize) -> (Vec<u8>, u64, bool) {
    let cap = max_bytes.clamp(1, MAX_TAIL_BYTES);
    let avail = buf.len();
    let take = avail.min(cap);
    let skip = avail - take;
    let (a, b) = buf.as_slices();
    let mut out = Vec::with_capacity(take);
    if skip < a.len() {
        out.extend_from_slice(&a[skip..]);
        out.extend_from_slice(b);
    } else {
        out.extend_from_slice(&b[skip - a.len()..]);
    }
    let truncated = total_bytes > avail as u64 || avail > cap;
    if truncated {
        // Avoid splitting a multi-byte UTF-8 sequence at the leading edge of a truncated tail.
        let mut trim = 0;
        while trim < out.len().min(3) && (out[trim] & 0xC0) == 0x80 {
            trim += 1;
        }
        if trim > 0 {
            out.drain(..trim);
        }
    }
    (out, total_bytes, truncated)
}

impl ScrollbackBuffer {
    fn new() -> Self {
        Self {
            buf: VecDeque::with_capacity(64 * 1024),
            total_bytes: 0,
            plain_buf: VecDeque::with_capacity(32 * 1024),
            plain_total_bytes: 0,
            plain_extractor: PlainTextExtractor::new(),
        }
    }

    fn push(&mut self, data: &[u8]) {
        push_bounded_deque(&mut self.buf, &mut self.total_bytes, data);
        let mut plain = Vec::with_capacity(data.len());
        self.plain_extractor.advance_into(data, &mut plain);
        if !plain.is_empty() {
            push_bounded_deque(&mut self.plain_buf, &mut self.plain_total_bytes, &plain);
            let mut trimmed = 0;
            while trimmed < 3 && self.plain_buf.front().is_some_and(|b| (b & 0xC0) == 0x80) {
                self.plain_buf.pop_front();
                trimmed += 1;
            }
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

    fn raw_tail(&self, max_bytes: usize) -> (Vec<u8>, u64, bool) {
        tail_from_deque(&self.buf, self.total_bytes, max_bytes)
    }

    fn plain_tail(&self, max_bytes: usize) -> (Vec<u8>, u64, bool) {
        tail_from_deque(&self.plain_buf, self.plain_total_bytes, max_bytes)
    }
}

struct ManagedSession {
    id: Uuid,
    child_pid: Option<u32>,
    meta: Mutex<SessionMeta>,
    master: Mutex<Box<dyn MasterPty + Send>>,
    writer_tx: Mutex<Option<mpsc::Sender<PtyWriteReq>>>,
    killer: Mutex<Box<dyn ChildKiller + Send + Sync>>,
    killed_explicitly: AtomicBool,
    had_subscriber: AtomicBool,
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
            agent_session_id: m.agent_session_id.clone(),
            parent_session_id: m.parent_session_id.clone(),
            role: m.role.clone(),
            created_at: m.created_at.clone(),
        }
    }
}

type ExitCallback = Arc<dyn Fn(Uuid, &harbor_protocol::SessionFacts) + Send + Sync>;

#[derive(Clone)]
pub struct PtyManager {
    sessions: Arc<Mutex<HashMap<Uuid, Arc<ManagedSession>>>>,
    events_tx: broadcast::Sender<WsServerEvent>,
    transitions_tx: broadcast::Sender<TurnTransition>,
    daemon_url: String,
    auth_token: Option<String>,
    writer_queue_cap: usize,
    pub on_exit: Option<ExitCallback>,
}

impl PtyManager {
    pub fn new(events_tx: broadcast::Sender<WsServerEvent>, daemon_url: String) -> Self {
        let (transitions_tx, _) = broadcast::channel(256);
        Self {
            sessions: Arc::new(Mutex::new(HashMap::new())),
            events_tx,
            transitions_tx,
            daemon_url,
            auth_token: None,
            writer_queue_cap: PTY_WRITER_QUEUE_CAP,
            on_exit: None,
        }
    }

    #[cfg(test)]
    pub fn with_writer_queue_cap(mut self, cap: usize) -> Self {
        self.writer_queue_cap = cap.max(1);
        self
    }

    pub fn subscribe_transitions(&self) -> broadcast::Receiver<TurnTransition> {
        self.transitions_tx.subscribe()
    }

    pub fn with_auth_token(mut self, token: Option<String>) -> Self {
        self.auth_token = token;
        self
    }

    pub fn child_pid(&self, id: Uuid) -> Option<u32> {
        self.sessions
            .lock()
            .expect("sessions map lock")
            .get(&id)
            .and_then(|s| s.child_pid)
    }

    pub fn read_scrollback_tail(
        &self,
        id: Uuid,
        max_bytes: usize,
        strip_ansi: bool,
    ) -> Option<SessionTailResponse> {
        let session = {
            let map = self.sessions.lock().expect("sessions map lock");
            map.get(&id).cloned()?
        };
        let (bytes, total_bytes, truncated) = {
            let sb = session.scrollback.lock().expect("scrollback lock");
            if strip_ansi {
                sb.plain_tail(max_bytes)
            } else {
                sb.raw_tail(max_bytes)
            }
        };
        let content = String::from_utf8_lossy(&bytes).into_owned();
        Some(SessionTailResponse {
            session_id: id.to_string(),
            content,
            total_bytes,
            truncated,
            stripped_ansi: strip_ansi,
        })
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
        let matched_adapter = req.preset_id.as_deref().and_then(find_adapter);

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
            } else if let Some(adapter) = matched_adapter {
                let args = req.args.unwrap_or_else(|| adapter.args.clone());
                (
                    adapter.command.clone(),
                    args,
                    adapter.name.to_string(),
                    adapter.workload,
                    Some(adapter.id.to_string()),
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
        if let Some(adapter) = effective_preset.as_deref().and_then(find_adapter) {
            for (k, v) in adapter.extra_env {
                cmd_builder.env(k, v);
            }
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
        let child_pid = child.process_id();
        let killer = child.clone_killer();
        drop(pair.slave);

        let mut reader = pair
            .master
            .try_clone_reader()
            .map_err(|e| format!("failed to clone PTY reader: {e}"))?;
        let mut writer = pair
            .master
            .take_writer()
            .map_err(|e| format!("failed to take PTY writer: {e}"))?;

        let (writer_tx, mut writer_rx) = mpsc::channel::<PtyWriteReq>(self.writer_queue_cap);
        std::thread::Builder::new()
            .name(format!("pty-writer-{}", &id.to_string()[..8]))
            .spawn(move || {
                while let Some(req) = writer_rx.blocking_recv() {
                    let res = writer
                        .write_all(&req.data)
                        .and_then(|_| writer.flush())
                        .map_err(|e| format!("PTY write failed: {e}"));
                    let failed = res.is_err();
                    if let Some(ack) = req.ack {
                        let _ = ack.send(res);
                    }
                    if failed {
                        break;
                    }
                }
            })
            .map_err(|e| format!("failed to spawn PTY writer thread: {e}"))?;

        let (output_tx, _) = broadcast::channel(256);
        let title = req.title.unwrap_or(default_title);
        let created_at = Utc::now().to_rfc3339();
        let parent_session_id = req
            .parent_session_id
            .or(target.parent_session_id)
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        let role = req
            .role
            .or(target.role)
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());

        let session = Arc::new(ManagedSession {
            id,
            child_pid,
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
                agent_session_id: None,
                parent_session_id,
                role,
                created_at,
                tracker: TurnTracker::new(generation),
                primary_seen: false,
                last_size: (cols, rows),
                in_alt_screen: false,
            }),
            master: Mutex::new(pair.master),
            writer_tx: Mutex::new(Some(writer_tx)),
            killer: Mutex::new(killer),
            killed_explicitly: AtomicBool::new(false),
            had_subscriber: AtomicBool::new(false),
            scrollback: Mutex::new(ScrollbackBuffer::new()),
            output_tx,
        });

        let summary = session.summary();
        {
            let mut map = self.sessions.lock().expect("sessions map lock");
            map.insert(id, session.clone());
        }

        // Dedicated OS thread for blocking PTY reads -> non-blocking Tokio broadcast + VTE OSC/CSI scan
        let on_exit = self.on_exit.clone();
        let reader_session = session.clone();
        let events_tx = self.events_tx.clone();
        let transitions_tx = self.transitions_tx.clone();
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
                                let mut sb =
                                    reader_session.scrollback.lock().expect("scrollback lock");
                                sb.push(&buf[..n]);
                                let _ = reader_session.output_tx.send(chunk);
                            }

                            let osc_events = osc_scanner.advance(&buf[..n]);
                            if !reader_session.killed_explicitly.load(Ordering::SeqCst) {
                                let mut remaining = Vec::new();
                                {
                                    let mut m = reader_session.meta.lock().expect("meta lock");
                                    for evt in osc_events {
                                        if let OscEvent::AltScreen(in_alt) = evt {
                                            m.in_alt_screen = in_alt;
                                        } else {
                                            remaining.push(evt);
                                        }
                                    }
                                    activity(&mut m, false);
                                }
                                for osc_evt in remaining {
                                    dispatch_osc_event(
                                        &reader_session,
                                        &events_tx,
                                        &transitions_tx,
                                        osc_evt,
                                    );
                                }
                            }
                        }
                        Err(_) => break,
                    }
                }

                let exit_code = child.wait().ok().map(|s| s.exit_code() as i32);
                *reader_session.writer_tx.lock().expect("writer tx lock") = None;
                if !reader_session.killed_explicitly.load(Ordering::SeqCst) {
                    let mut m = reader_session.meta.lock().expect("meta lock");
                    let project_id = m.project_id.clone();
                    if let Some(transition) = m.tracker.terminate_with_transition(
                        id,
                        &project_id,
                        ProcessState::Exited,
                        exit_code,
                        Utc::now().timestamp_millis(),
                    ) {
                        if let Some(save) = on_exit {
                            save(id, &m.tracker.facts);
                        }
                        publish(&mut m, reader_session.id, &events_tx);
                        let _ = transitions_tx.send(transition);
                    }
                }
            })
            .map_err(|e| format!("failed to spawn PTY reader thread: {e}"))?;

        Ok(summary)
    }

    /// Applies an explicit L1 CLI hook state transition (`working`, `approval`, `needs_input`, `blocked`, `idle`, `ended`).
    pub fn apply_hook_state(&self, id: Uuid, req: &AgentHookRequest) -> Result<(), String> {
        let generation = req.generation.trim();
        if generation.is_empty() {
            return Err("generation is required".to_string());
        }
        let session = {
            let map = self.sessions.lock().expect("sessions map lock");
            map.get(&id)
                .cloned()
                .ok_or_else(|| format!("session '{id}' not found"))?
        };

        let mut m = session.meta.lock().expect("meta lock");
        if m.tracker.facts.process != ProcessState::Running
            || generation != m.tracker.facts.generation
        {
            return Ok(());
        }
        if req.state == TurnState::Unknown {
            return Ok(());
        }
        if let Some(agent_sid) = req
            .agent_session_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            m.agent_session_id = Some(agent_sid.to_owned());
        }
        if !m
            .tracker
            .accepts(req.state, req.turn_id.as_deref(), req.request_id.as_deref())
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
            &self.transitions_tx,
            req.state,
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
        let is_running = session
            .meta
            .lock()
            .expect("meta lock")
            .tracker
            .facts
            .process
            == ProcessState::Running;
        // Append+broadcast uses this same lock, so no chunk is both replayed and received live.
        let sb = session.scrollback.lock().expect("scrollback lock");
        let live_rx = session.output_tx.subscribe();
        let (snapshot, start_offset, end_offset, reset) = sb.slice_from(from_offset);
        let had_prev = session.had_subscriber.swap(true, Ordering::SeqCst);
        let already_attached = had_prev || !is_running || from_offset.is_some();
        Some(PtySubscription {
            snapshot,
            live_rx,
            start_offset,
            end_offset,
            reset,
            already_attached,
        })
    }

    pub fn try_write_input(&self, id: Uuid, data: &[u8]) -> Result<(), PtyWriteError> {
        let session = {
            let map = self.sessions.lock().expect("sessions map lock");
            map.get(&id).cloned().ok_or(PtyWriteError::NotFound)?
        };
        let tx = {
            let guard = session.writer_tx.lock().expect("writer tx lock");
            guard.clone().ok_or(PtyWriteError::Closed)?
        };
        match tx.try_send(PtyWriteReq {
            data: Bytes::copy_from_slice(data),
            ack: None,
        }) {
            Ok(()) => {
                if !data.is_empty() {
                    activity(&mut session.meta.lock().expect("meta lock"), true);
                }
                Ok(())
            }
            Err(mpsc::error::TrySendError::Full(_)) => Err(PtyWriteError::QueueFull),
            Err(mpsc::error::TrySendError::Closed(_)) => Err(PtyWriteError::Closed),
        }
    }

    pub async fn write_input_confirmed(&self, id: Uuid, data: &[u8]) -> Result<(), PtyWriteError> {
        let session = {
            let map = self.sessions.lock().expect("sessions map lock");
            map.get(&id).cloned().ok_or(PtyWriteError::NotFound)?
        };
        let tx = {
            let guard = session.writer_tx.lock().expect("writer tx lock");
            guard.clone().ok_or(PtyWriteError::Closed)?
        };
        let (ack_tx, ack_rx) = oneshot::channel();
        tokio::time::timeout(
            Duration::from_secs(5),
            tx.send(PtyWriteReq {
                data: Bytes::copy_from_slice(data),
                ack: Some(ack_tx),
            }),
        )
        .await
        .map_err(|_| PtyWriteError::Timeout)?
        .map_err(|_| PtyWriteError::Closed)?;

        let write_res = tokio::time::timeout(Duration::from_secs(5), ack_rx)
            .await
            .map_err(|_| PtyWriteError::Timeout)?
            .map_err(|_| PtyWriteError::Closed)?;
        write_res.map_err(PtyWriteError::Io)?;
        if !data.is_empty() {
            activity(&mut session.meta.lock().expect("meta lock"), true);
        }
        Ok(())
    }

    #[cfg(test)]
    pub async fn write_input(&self, id: Uuid, data: &[u8]) -> Result<(), PtyWriteError> {
        self.write_input_confirmed(id, data).await
    }

    /// Sends text wrapped in terminal Bracketed Paste markers (`ESC[200~ ... ESC[201~`).
    pub async fn bracketed_paste(
        &self,
        id: Uuid,
        text: &str,
        submit: bool,
    ) -> Result<(), PtyWriteError> {
        let mut payload = Vec::with_capacity(text.len() + 16);
        payload.extend_from_slice(b"\x1b[200~");
        payload.extend_from_slice(text.as_bytes());
        payload.extend_from_slice(b"\x1b[201~");
        if submit {
            payload.push(b'\r');
        }
        self.write_input_confirmed(id, &payload).await
    }

    pub fn resize(&self, id: Uuid, cols: u16, rows: u16) -> Result<(), PtyWriteError> {
        let session = {
            let map = self.sessions.lock().expect("sessions map lock");
            map.get(&id).cloned().ok_or(PtyWriteError::NotFound)?
        };
        let cols = cols.max(10);
        let rows = rows.max(2);
        let changed = {
            let mut m = session.meta.lock().expect("meta lock");
            if m.last_size == (cols, rows) {
                false
            } else {
                m.last_size = (cols, rows);
                true
            }
        };
        if !changed {
            return Ok(());
        }
        let master = session.master.lock().expect("master lock");
        master
            .resize(PtySize {
                rows,
                cols,
                pixel_width: 0,
                pixel_height: 0,
            })
            .map_err(|e| PtyWriteError::Io(format!("PTY resize failed: {e}")))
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
            *session.writer_tx.lock().expect("writer tx lock") = None;
            if m.tracker.facts.process == ProcessState::Running {
                session
                    .killer
                    .lock()
                    .expect("killer lock")
                    .kill()
                    .map_err(|e| format!("PTY stop failed: {e}"))?;
                session.killed_explicitly.store(true, Ordering::SeqCst);
                let project_id = m.project_id.clone();
                if let Some(transition) = m.tracker.terminate_with_transition(
                    id,
                    &project_id,
                    ProcessState::Stopped,
                    None,
                    Utc::now().timestamp_millis(),
                ) {
                    let _ = self.transitions_tx.send(transition);
                }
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
            *session.writer_tx.lock().expect("writer tx lock") = None;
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

#[allow(clippy::too_many_arguments)]
fn semantic(
    m: &mut SessionMeta,
    id: Uuid,
    tx: &broadcast::Sender<WsServerEvent>,
    transitions_tx: &broadcast::Sender<TurnTransition>,
    turn: TurnState,
    source: TurnSource,
    hook: Option<&AgentHookRequest>,
    message: Option<&str>,
) {
    if m.tracker.facts.process != ProcessState::Running {
        return;
    }
    let primary = primary_turn_source_for_preset(m.preset_id.as_deref());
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
    let now_ms = Utc::now().timestamp_millis();
    let project_id = m.project_id.clone();
    let obs = m.tracker.observe_with_transition(
        id,
        &project_id,
        turn,
        source,
        hook.and_then(|r| r.turn_id.as_deref()),
        hook.and_then(|r| r.request_id.as_deref()),
        hook.and_then(|r| r.result),
        now_ms,
    );
    let Some(transition) = obs.transition else {
        return;
    };
    publish(m, id, tx);
    let _ = transitions_tx.send(transition);
    if obs.notify {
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
    transitions_tx: &broadcast::Sender<TurnTransition>,
    osc_evt: OscEvent,
) {
    match osc_evt {
        OscEvent::AltScreen(_) => {}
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
                transitions_tx,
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
                    transitions_tx,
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
    let Some(rel) = cwd_rel
        .map(str::trim)
        .filter(|s| !s.is_empty() && *s != ".")
    else {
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

#[cfg(test)]
mod tests {
    use harbor_protocol::SessionWorkload;

    use super::osc_title_allowed;

    #[cfg(unix)]
    #[tokio::test]
    async fn io_activity_and_stale_hook_do_not_corrupt_a_turn_or_flood_ws() {
        use super::*;
        let (tx, mut rx) = broadcast::channel(64);
        let manager = PtyManager::new(tx, String::new());
        let mut trans_rx = manager.subscribe_transitions();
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
                        parent_session_id: None,
                        role: None,
                    },
                    serde_json::from_value(
                        serde_json::json!({"project_id":"p", "command":command,"args":args, "preset_id": (command == "/bin/cat").then_some("claude-code")}),
                    )
                    .unwrap(),
                )
                .unwrap()
        };
        let first = spawn("/bin/cat", &[]).facts;
        assert!(manager.child_pid(id).is_some());

        // Reject empty generation on strict AgentHookRequest.
        let bad_hook: AgentHookRequest = serde_json::from_value(serde_json::json!({
            "session_id": id.to_string(),
            "generation": "   ",
            "state": "working"
        }))
        .unwrap();
        assert!(manager.apply_hook_state(id, &bad_hook).is_err());

        let mut hook: AgentHookRequest = serde_json::from_value(serde_json::json!({
            "session_id": id.to_string(),
            "state": "working",
            "generation": first.generation
        }))
        .unwrap();
        manager.apply_hook_state(id, &hook).unwrap();
        let t1 = trans_rx.recv().await.unwrap();
        assert_eq!(t1.next_turn, TurnState::Working);

        hook.state = TurnState::Approval;
        manager.apply_hook_state(id, &hook).unwrap();
        let live = manager.sessions.lock().unwrap().get(&id).unwrap().clone();
        dispatch_osc_event(
            &live,
            &manager.events_tx,
            &manager.transitions_tx,
            OscEvent::Signal(OscSignal::Clear),
        );
        dispatch_osc_event(
            &live,
            &manager.events_tx,
            &manager.transitions_tx,
            OscEvent::State {
                state: SessionState::Idle,
                message: None,
            },
        );
        // Drain semantic events produced by hooks above.
        while rx.try_recv().is_ok() {}
        while trans_rx.try_recv().is_ok() {}

        let seq_before_io = manager.list_sessions(None).remove(0).facts.seq;
        manager.write_input(id, b"\x1b[A\x1b\r").await.unwrap();
        manager.bracketed_paste(id, "draft", false).await.unwrap();
        // Direct NeedsInput / Blocked hook states work cleanly.
        hook.state = TurnState::NeedsInput;
        manager.apply_hook_state(id, &hook).unwrap();
        let tn = trans_rx.recv().await.unwrap();
        assert_eq!(tn.next_turn, TurnState::NeedsInput);
        hook.state = TurnState::Blocked;
        manager.apply_hook_state(id, &hook).unwrap();
        assert_eq!(trans_rx.recv().await.unwrap().next_turn, TurnState::Blocked);

        // Drain hook events before checking I/O activity isolation.
        while rx.try_recv().is_ok() {}
        let seq_before_activity_check = manager.list_sessions(None).remove(0).facts.seq;
        assert!(seq_before_activity_check > seq_before_io);
        manager.write_input(id, b"\x1b[B").await.unwrap();
        tokio::time::sleep(Duration::from_millis(80)).await;
        // Raw PTY I/O must NOT increment facts.seq or broadcast SessionStateChanged!
        assert!(matches!(
            rx.try_recv(),
            Err(broadcast::error::TryRecvError::Empty)
        ));
        let snapshot = manager.list_sessions(None).remove(0);
        let f = snapshot.facts;
        assert_eq!(f.seq, seq_before_activity_check);
        let activity = f.activity.unwrap();
        assert!(activity.last_input_ms.is_some() && activity.last_output_ms.is_some());

        // Tail returns ANSI or stripped text cleanly.
        let raw_tail = manager.read_scrollback_tail(id, 4096, false).unwrap();
        assert!(!raw_tail.stripped_ansi);
        let clean_tail = manager.read_scrollback_tail(id, 4096, true).unwrap();
        assert!(clean_tail.stripped_ansi);

        // Same-dimension resize is a clean no-op without throwing.
        manager.resize(id, 120, 36).unwrap();

        hook.state = TurnState::Ended;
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
        assert_eq!(
            manager.list_sessions(None)[0].facts.turn,
            TurnState::Unknown
        );
        manager.write_input(id, b"exit\r").await.unwrap();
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
        hook.generation = second.generation;
        manager.apply_hook_state(id, &hook).unwrap();
        assert_eq!(manager.list_sessions(None)[0].facts, exited);
    }

    #[test]
    fn allows_implicit_osc_titles_for_agent_workloads() {
        assert!(osc_title_allowed(SessionWorkload::AgentCli, false));
        assert!(!osc_title_allowed(SessionWorkload::Shell, false));
        assert!(osc_title_allowed(SessionWorkload::Shell, true));
    }

    #[test]
    fn plain_tail_is_immune_to_cuts_inside_osc_csi_and_utf8() {
        use super::{MAX_SCROLLBACK_BYTES, ScrollbackBuffer};

        let mut sb = ScrollbackBuffer::new();
        sb.push(b"\x1b]0;VERY-LONG-FAKE-TITLE\x07visible");
        let (tail_15, _, _) = sb.plain_tail(15);
        assert_eq!(String::from_utf8(tail_15).unwrap(), "visible");

        sb.push(b"\x1b[38;2;255;128;64mhello\x1b[0m");
        let (tail_5, _, _) = sb.plain_tail(5);
        assert_eq!(String::from_utf8(tail_5).unwrap(), "hello");
        let (tail_12, _, _) = sb.plain_tail(12);
        assert_eq!(String::from_utf8(tail_12).unwrap(), "visiblehello");

        sb.push("中文测试🚀ok".as_bytes());
        let (tail_utf8, _, _) = sb.plain_tail(3);
        let s = String::from_utf8(tail_utf8).unwrap();
        assert_eq!(s, "ok");

        // Rollover past MAX_SCROLLBACK_BYTES with an OSC right before visible tail.
        let filler = vec![b'A'; MAX_SCROLLBACK_BYTES];
        sb.push(&filler);
        sb.push(b"\x1b]0;HIDDEN_OSC_TITLE\x07ROLLOVER_OK");
        let (tail_roll, _, truncated) = sb.plain_tail(32);
        assert!(truncated);
        let roll_str = String::from_utf8(tail_roll).unwrap();
        assert!(roll_str.ends_with("ROLLOVER_OK"));
        assert!(!roll_str.contains("HIDDEN_OSC_TITLE"));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn turn_transitions_cover_natural_exit_explicit_stop_and_clear_prior_outcome() {
        use super::*;

        let (tx, _) = broadcast::channel(64);
        let manager = PtyManager::new(tx, String::new());
        let mut trans_rx = manager.subscribe_transitions();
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
                        parent_session_id: None,
                        role: None,
                    },
                    serde_json::from_value(serde_json::json!({
                        "project_id": "p-trans",
                        "command": command,
                        "args": args,
                        "preset_id": "claude-code"
                    }))
                    .unwrap(),
                )
                .unwrap()
        };

        let first = spawn("/bin/cat", &[]).facts;
        let working = |g: &str, tid: &str| AgentHookRequest {
            generation: g.into(),
            turn_id: Some(tid.into()),
            request_id: None,
            result: None,
            agent_session_id: None,
            session_id: id.to_string(),
            state: TurnState::Working,
            message: None,
            title: None,
        };
        let ended_failed = |g: &str, tid: &str| AgentHookRequest {
            generation: g.into(),
            turn_id: Some(tid.into()),
            request_id: None,
            result: Some(TurnResult::Failed),
            agent_session_id: None,
            session_id: id.to_string(),
            state: TurnState::Ended,
            message: None,
            title: None,
        };

        manager
            .apply_hook_state(id, &working(&first.generation, "t1"))
            .unwrap();
        let t_w1 = trans_rx.recv().await.unwrap();
        assert_eq!(t_w1.next_turn, TurnState::Working);
        assert_eq!(t_w1.outcome, None);

        manager
            .apply_hook_state(id, &ended_failed(&first.generation, "t1"))
            .unwrap();
        let t_e1 = trans_rx.recv().await.unwrap();
        assert_eq!(t_e1.next_turn, TurnState::Ended);
        assert_eq!(t_e1.outcome.as_ref().unwrap().result, TurnResult::Failed);

        manager
            .apply_hook_state(id, &working(&first.generation, "t2"))
            .unwrap();
        let t_w2 = trans_rx.recv().await.unwrap();
        assert_eq!(t_w2.next_turn, TurnState::Working);
        assert_eq!(t_w2.outcome, None);

        manager.kill_session(id).unwrap().unwrap();
        let t_stop = trans_rx.recv().await.unwrap();
        assert_eq!(t_stop.prev_process, ProcessState::Running);
        assert_eq!(t_stop.next_process, ProcessState::Stopped);
        assert_eq!(t_stop.next_turn, TurnState::Unknown);
        assert_eq!(t_stop.exit_code, None);

        let second = spawn("/bin/sh", &["-c", "sleep 0.05; exit 7"]).facts;
        manager
            .apply_hook_state(id, &working(&second.generation, "t3"))
            .unwrap();
        let _ = trans_rx.recv().await.unwrap();
        let t_exit = tokio::time::timeout(Duration::from_secs(3), async {
            loop {
                let t = trans_rx.recv().await.unwrap();
                if t.next_process == ProcessState::Exited {
                    break t;
                }
            }
        })
        .await
        .unwrap();
        assert_eq!(t_exit.prev_process, ProcessState::Running);
        assert_eq!(t_exit.exit_code, Some(7));
        assert_eq!(t_exit.prev_turn, TurnState::Working);
        assert_eq!(t_exit.next_turn, TurnState::Unknown);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn confirmed_paste_fails_on_closed_pty() {
        use super::*;

        let (tx, mut rx) = broadcast::channel(32);
        let manager = PtyManager::new(tx, String::new());
        let id = Uuid::new_v4();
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
                    parent_session_id: None,
                    role: None,
                },
                serde_json::from_value(serde_json::json!({
                    "project_id": "p-paste",
                    "command": "/bin/sh",
                    "args": ["-c", "exit 0"]
                }))
                .unwrap(),
            )
            .unwrap();

        tokio::time::timeout(Duration::from_secs(3), async {
            loop {
                if let Ok(WsServerEvent::SessionStateChanged { facts, .. }) = rx.recv().await
                    && facts.process == ProcessState::Exited
                {
                    break;
                }
            }
        })
        .await
        .unwrap();

        let err = manager
            .bracketed_paste(id, "hello", true)
            .await
            .unwrap_err();
        assert!(
            matches!(err, PtyWriteError::Closed | PtyWriteError::Io(_)),
            "unexpected error: {err:?}"
        );
    }
}
