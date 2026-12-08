use std::collections::{HashMap, VecDeque};
use std::io::{Read, Write};
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use bytes::Bytes;
use chrono::Utc;
use harbor_core::preset::builtin_presets;
use harbor_core::ssh_config::{parse_ssh_target, ssh_target_cli_args};
use harbor_protocol::{
    AgentHookRequest, CommandSpec, CreateSessionRequest, GitRepoRef, NodeRef, PortForwardSpec,
    ProcessState, SessionKind, SessionState, SessionSummary, TurnResult, TurnSource, TurnState,
    WsServerEvent,
};
use portable_pty::{ChildKiller, CommandBuilder, MasterPty, PtySize, native_pty_system};
use tokio::sync::broadcast;
use uuid::Uuid;

use crate::osc::{OscEvent, OscScanner, OscSignal};
use crate::ssh::{shell_single_quote, ssh_control_args};
use crate::turn::{TurnTracker, legacy};

const MAX_SCROLLBACK_BYTES: usize = 2 * 1024 * 1024;
const IDLE_AFTER: Duration = Duration::from_secs(3);

/// Execution target resolved for spawning a local, SSH, or Harbor Node PTY session.
pub struct SpawnSessionTarget {
    pub forced_session_id: Option<Uuid>,
    pub node: NodeRef,
    pub root_path: String,
    pub is_node_runtime: bool,
    pub title_locked: bool,
    pub repos: Vec<GitRepoRef>,
    pub commands: Vec<CommandSpec>,
    pub forwards: Vec<PortForwardSpec>,
}

struct SessionMeta {
    project_id: String,
    title: String,
    title_locked: bool,
    kind: SessionKind,
    node: NodeRef,
    root_path: String,
    preset_id: Option<String>,
    command: String,
    args: Vec<String>,
    cwd: String,
    state: SessionState,
    exit_code: Option<i32>,
    repos: Vec<GitRepoRef>,
    commands: Vec<CommandSpec>,
    forwards: Vec<PortForwardSpec>,
    created_at: String,
    last_output_at: Instant,
    tracker: TurnTracker,
    published_seq: u64,
    primary_seen: bool,
    last_size: (u16, u16),
    in_alt_screen: bool,
}

struct ManagedSession {
    id: Uuid,
    meta: Mutex<SessionMeta>,
    master: Mutex<Box<dyn MasterPty + Send>>,
    writer: Mutex<Box<dyn Write + Send>>,
    killer: Mutex<Box<dyn ChildKiller + Send + Sync>>,
    killed_explicitly: AtomicBool,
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
            node: m.node.clone(),
            root_path: m.root_path.clone(),
            preset_id: m.preset_id.clone(),
            command: m.command.clone(),
            args: m.args.clone(),
            cwd: m.cwd.clone(),
            state: m.state,
            facts: Some(m.tracker.facts.clone()),
            exit_code: m.exit_code,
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
    pub on_exit: Option<ExitCallback>,
}

impl PtyManager {
    pub fn new(events_tx: broadcast::Sender<WsServerEvent>, daemon_url: String) -> Self {
        let mgr = Self {
            sessions: Arc::new(Mutex::new(HashMap::new())),
            events_tx,
            daemon_url,
            on_exit: None,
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
                    let mut m = s.meta.lock().expect("meta lock");
                    if m.tracker.facts.process != ProcessState::Running {
                        continue;
                    }
                    if m.tracker.facts.source == TurnSource::None
                        && m.state == SessionState::Working
                        && m.last_output_at.elapsed() >= IDLE_AFTER
                    {
                        m.state = SessionState::Idle;
                        m.tracker.facts.seq += 1;
                    }
                    if m.published_seq != m.tracker.facts.seq {
                        publish(&mut m, s.id, &events_tx);
                    }
                }
            }
        });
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
        let ssh_host_opt = match &target.node {
            NodeRef::Ssh { ssh_host } => Some(ssh_host.clone()),
            _ => None,
        };
        let has_ssh_remote = ssh_host_opt.is_some();

        let (command, args, default_title, kind, spawn_cwd, display_cwd, stored_cmd, stored_args, effective_preset) =
            if let Some(ssh_host) = ssh_host_opt {
                let raw_cmd_opt = req
                    .command
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string);
                // Expand only the leading home marker on the SSH host. The rest is literal.
                let dir = match target.root_path.as_str() {
                    "~" | "~/" => r#""$HOME""#.to_string(),
                    path if path.starts_with("~/") => format!(r#""$HOME"/{}"#, shell_single_quote(&path[2..])),
                    path => shell_single_quote(path),
                };
                let remote_cmd = match &raw_cmd_opt {
                    Some(raw_cmd) => {
                        let extra = req.args.clone().unwrap_or_default();
                        let full = if extra.is_empty() {
                            raw_cmd.clone()
                        } else {
                            format!("{raw_cmd} {}", extra.join(" "))
                        };
                        format!("cd {dir} && {full}")
                    }
                    None => format!(
                        "cd {} && exec \"${{SHELL:-/bin/sh}}\" -l",
                        dir
                    ),
                };

                let mut ssh_args = vec!["-tt".to_string(), "-o".to_string(), "ServerAliveInterval=30".to_string()];
                ssh_args.extend(ssh_control_args());
                ssh_args.extend(ssh_target_cli_args(&ssh_host));
                ssh_args.push(remote_cmd);

                let short_host = parse_ssh_target(&ssh_host)
                    .map(|p| {
                        if let Some(u) = p.user {
                            format!("{u}@{}", p.host)
                        } else {
                            p.host
                        }
                    })
                    .unwrap_or_else(|_| ssh_host.clone());

                let (summary_cmd, summary_preset) = match raw_cmd_opt {
                    Some(raw) => (raw, None),
                    None => (format!("ssh {ssh_host}"), Some("shell".to_string())),
                };
                let fallback_cwd = std::env::current_dir().unwrap_or_else(|_| PathBuf::from("/"));

                (
                    "ssh".to_string(),
                    ssh_args,
                    format!("SSH · {short_host}"),
                    SessionKind::RemoteSshShell,
                    fallback_cwd,
                    format!("{ssh_host}:{}", target.root_path),
                    summary_cmd,
                    req.args.clone().unwrap_or_default(),
                    summary_preset,
                )
            } else {
                let presets = builtin_presets();
                let matched_preset = req
                    .preset_id
                    .as_deref()
                    .and_then(|id| presets.iter().find(|p| p.id == id));

                let (command, args, default_title, local_kind, preset_id) =
                    if let Some(cmd) = req.command {
                        let args = req.args.unwrap_or_default();
                        let title = req.title.clone().unwrap_or_else(|| cmd.clone());
                        (cmd, args, title, SessionKind::LocalAgentTui, req.preset_id)
                    } else if let Some(preset) = matched_preset {
                        let args = req.args.unwrap_or_else(|| preset.args.clone());
                        let k = if preset.id == "shell" {
                            SessionKind::LocalShell
                        } else {
                            SessionKind::LocalAgentTui
                        };
                        (
                            preset.command.clone(),
                            args,
                            preset.name.clone(),
                            k,
                            Some(preset.id.clone()),
                        )
                    } else {
                        let shell = std::env::var("SHELL").unwrap_or_else(|_| "/bin/bash".into());
                        (
                            shell,
                            vec!["-l".into()],
                            "Shell".to_string(),
                            SessionKind::LocalShell,
                            Some("shell".to_string()),
                        )
                    };

                let kind = if target.is_node_runtime {
                    SessionKind::RemoteNodePty
                } else {
                    local_kind
                };

                let root_dir = PathBuf::from(&target.root_path);
                let cwd = resolve_cwd(&root_dir, req.cwd_rel.as_deref())?;
                let display_cwd = cwd.to_string_lossy().into_owned();

                (
                    command.clone(),
                    args.clone(),
                    default_title,
                    kind,
                    cwd,
                    display_cwd,
                    command,
                    args,
                    preset_id,
                )
            };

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
        if !has_ssh_remote && effective_preset.as_deref() == Some("agy") {
            cmd_builder.env("AGY_CLI_OSC7501", "on");
        }
        if !has_ssh_remote {
            cmd_builder.env("HARBOR_GENERATION", &generation);
            cmd_builder.env("HARBOR_SESSION_ID", id.to_string());
            cmd_builder.env("HARBOR_PROJECT_ID", &req.project_id);
            cmd_builder.env("HARBOR_DAEMON_URL", &self.daemon_url);
            cmd_builder.env(
                "HARBOR_HOOK_URL",
                format!("{}/api/hooks/agent", self.daemon_url.trim_end_matches('/')),
            );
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
                kind,
                node: target.node,
                root_path: target.root_path,
                preset_id: effective_preset,
                command: stored_cmd,
                args: stored_args,
                cwd: display_cwd,
                state: SessionState::Working,
                exit_code: None,
                repos: target.repos,
                commands: target.commands,
                forwards: target.forwards,
                created_at,
                last_output_at: Instant::now(),
                tracker: TurnTracker::new(generation),
                published_seq: 0,
                primary_seen: false,
                last_size: (cols, rows),
                in_alt_screen: false,
            }),
            master: Mutex::new(pair.master),
            writer: Mutex::new(writer),
            killer: Mutex::new(killer),
            killed_explicitly: AtomicBool::new(false),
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
                                sb.extend(&buf[..n]);
                                if sb.len() > MAX_SCROLLBACK_BYTES {
                                    let excess = sb.len() - MAX_SCROLLBACK_BYTES;
                                    sb.drain(..excess);
                                }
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
                        m.state = SessionState::Exited;
                        m.exit_code = exit_code;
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

    /// Returns `(scrollback_snapshot, live_receiver)` for attaching a terminal client.
    pub fn subscribe(&self, id: Uuid) -> Option<(Bytes, broadcast::Receiver<Bytes>)> {
        let session = {
            let map = self.sessions.lock().expect("sessions map lock");
            map.get(&id).cloned()?
        };
        // Append+broadcast uses this same lock, so no chunk is both replayed and received live.
        let sb = session.scrollback.lock().expect("scrollback lock");
        let rx = session.output_tx.subscribe();
        let mut vec = Vec::with_capacity(sb.len());
        let (a, b) = sb.as_slices();
        vec.extend_from_slice(a);
        vec.extend_from_slice(b);
        Some((Bytes::from(vec), rx))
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
        let project_id = {
            let mut m = session.meta.lock().expect("meta lock");
            if m.tracker.facts.process == ProcessState::Running {
                session
                    .killer
                    .lock()
                    .expect("killer lock")
                    .kill()
                    .map_err(|e| format!("PTY stop failed: {e}"))?;
                session.killed_explicitly.store(true, Ordering::SeqCst);
                m.state = SessionState::Stopped;
                m.tracker.terminate(ProcessState::Stopped, None);
                publish(&mut m, id, &self.events_tx);
            }
            m.project_id.clone()
        };
        map.remove(&id);
        drop(map);
        let _ = self.events_tx.send(WsServerEvent::SessionsChanged { project_id });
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
    m.last_output_at = Instant::now();
    if m.tracker.facts.source == TurnSource::None {
        m.state = SessionState::Working;
    }
}

fn publish(m: &mut SessionMeta, id: Uuid, tx: &broadcast::Sender<WsServerEvent>) {
    m.published_seq = m.tracker.facts.seq;
    let _ = tx.send(WsServerEvent::SessionStateChanged {
        session_id: id.to_string(),
        state: m.state,
        exit_code: m.exit_code,
        facts: Some(m.tracker.facts.clone()),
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
    m.state = legacy(turn);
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
        emit_session_notification(tx, id, m.project_id.clone(), m.title.clone(), body, m.state);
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
                    m.state,
                );
            }
        }
        OscEvent::Title {
            title: new_title,
            explicit,
        } => {
            let changed = {
                let mut m = session.meta.lock().expect("meta lock");
                let allowed_source =
                    osc_title_allowed(m.kind, m.preset_id.as_deref(), explicit);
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

fn osc_title_allowed(kind: SessionKind, preset_id: Option<&str>, explicit: bool) -> bool {
    explicit
        || kind == SessionKind::LocalAgentTui
        || (matches!(
            kind,
            SessionKind::RemoteNodePty | SessionKind::RemoteSshShell
        ) && preset_id != Some("shell"))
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
    use harbor_protocol::SessionKind;

    use super::{detect_alt_screen_transition, osc_title_allowed};

    #[cfg(unix)]
    #[tokio::test]
    async fn redraw_watchdog_input_and_stale_hook_do_not_change_a_turn() {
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
                        is_node_runtime: false,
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
        let first = spawn("/bin/cat", &[]).facts.unwrap();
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
        manager.write_input(id, b"\x1b[A\x1b\r").unwrap();
        manager.bracketed_paste(id, "draft", false).unwrap();
        tokio::time::sleep(IDLE_AFTER + Duration::from_secs(1)).await;
        let snapshot = manager.list_sessions(None).remove(0);
        assert_eq!(snapshot.state, SessionState::WaitingApproval);
        let f = snapshot.facts.unwrap();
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
        let stopped = manager.kill_session(id).unwrap().unwrap().facts.unwrap();
        assert_eq!(stopped.process, ProcessState::Stopped);
        assert!(stopped.last_turn_outcome.is_some());
        let second = spawn("/bin/sh", &["-c", "read line; exit 7"])
            .facts
            .unwrap();
        assert_ne!(first.generation, second.generation);
        manager.apply_hook_state(id, &hook).unwrap();
        assert_eq!(
            manager.list_sessions(None)[0].facts.as_ref().unwrap().turn,
            TurnState::Unknown
        );
        manager.write_input(id, b"exit\r").unwrap();
        let exited = tokio::time::timeout(Duration::from_secs(3), async {
            loop {
                if let WsServerEvent::SessionStateChanged {
                    state: SessionState::Exited,
                    facts: Some(f),
                    ..
                } = rx.recv().await.unwrap()
                {
                    break f;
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
        assert_eq!(
            manager.list_sessions(None)[0].facts.as_ref().unwrap(),
            &exited
        );
    }

    #[test]
    fn detects_alt_screen_enter_and_leave() {
        assert_eq!(detect_alt_screen_transition(b"hello \x1b[?1049hworld"), Some(true));
        assert_eq!(detect_alt_screen_transition(b"\x1b[?1049hfoo\x1b[?1049l"), Some(false));
        assert_eq!(detect_alt_screen_transition(b"\x1b[?47l\x1b[?1049h"), Some(true));
        assert_eq!(detect_alt_screen_transition(b"plain terminal output"), None);
    }

    #[test]
    fn allows_implicit_osc_titles_for_remote_agent_sessions() {
        assert!(osc_title_allowed(
            SessionKind::RemoteNodePty,
            Some("claude-code"),
            false
        ));
        assert!(osc_title_allowed(
            SessionKind::RemoteSshShell,
            Some("codex"),
            false
        ));
        assert!(!osc_title_allowed(
            SessionKind::RemoteNodePty,
            Some("shell"),
            false
        ));
        assert!(osc_title_allowed(
            SessionKind::RemoteNodePty,
            Some("shell"),
            true
        ));
    }
}
