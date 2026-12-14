use std::collections::{HashMap, HashSet, VecDeque};
use std::fmt;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::Duration;

use axum::Json;
use axum::http::StatusCode;
use bytes::Bytes;
use futures_util::{SinkExt, StreamExt};
use harbor_protocol::{
    AgentHookRequest, ApiError, FRAME_PTY_OUTPUT, NodeCreateSessionRequest, NodeDiscoverResponse,
    NodeRef, PROTOCOL_VERSION, PasteSessionRequest, ProcessState, PtySyncKind, SessionCapabilities,
    SessionSummary, WsClientEvent, WsServerEvent,
};
use reqwest::header;
use tokio::sync::{Mutex, Notify, broadcast, mpsc, oneshot};
use tokio::task::JoinHandle;
use uuid::Uuid;
use yawc::{Frame, OpCode, WebSocket};

use super::snapshots::NodeSnapshots;
use crate::pty::PtyLiveChunk;
use crate::transport::ws::{WsPtySyncMeta, harbor_ws_options};

const MAX_HUB_DELTA_RING_BYTES: usize = 512 * 1024;
const REMOTE_PTY_ACK_THRESHOLD_BYTES: u32 = 16 * 1024;
const NODE_RESYNC_RETRY_DELAY: Duration = Duration::from_millis(500);
const NODE_WS_PING_INTERVAL: Duration = Duration::from_secs(15);
const NODE_WS_PONG_TIMEOUT: Duration = Duration::from_secs(10);
const BACKOFF_INITIAL_MS: u64 = 500;
const BACKOFF_MAX_MS: u64 = 10_000;
const OUTBOUND_SEND_TIMEOUT: Duration = Duration::from_secs(5);

pub fn normalize_endpoint(raw: &str) -> String {
    let trimmed = raw.trim().trim_end_matches('/');
    if trimmed.is_empty() {
        return String::new();
    }
    if trimmed.starts_with("http://") || trimmed.starts_with("https://") {
        trimmed.to_string()
    } else {
        format!("http://{trimmed}")
    }
}

pub fn http_to_ws_url(endpoint: &str, path_suffix: &str) -> String {
    let normalized = normalize_endpoint(endpoint);
    let ws_base = if let Some(rest) = normalized.strip_prefix("https://") {
        format!("wss://{rest}")
    } else if let Some(rest) = normalized.strip_prefix("http://") {
        format!("ws://{rest}")
    } else {
        format!("ws://{normalized}")
    };
    format!("{ws_base}{path_suffix}")
}

/// Multiplexed event pushed through `PtyChannel` so remote `PtySync` boundaries stay strictly
/// ordered relative to `Chunk` bytes for every browser subscriber.
pub(crate) use crate::transport::ws::WsPtyEvent as RemotePtyEvent;

/// Shared session-keyed remote PTY stream state managed by `NodeManager` so SSH tunnel/client
/// replacement never strands open browser subscribers or duplicates scrollback history.
pub(crate) struct PtyChannel {
    pub raw_ring: VecDeque<u8>,
    pub output_tx: broadcast::Sender<RemotePtyEvent>,
    pub active_subscribers: usize,
    pub epoch: u64,
    pub subscribed_endpoint: Option<String>,
    pub synced_offset: Option<u64>,
    pub target_end_offset: u64,
    pub pending_snapshot_bytes: u64,
    pub last_meta: Option<WsPtySyncMeta>,
}

impl PtyChannel {
    pub fn new() -> Self {
        let (output_tx, _) = broadcast::channel(512);
        Self {
            raw_ring: VecDeque::with_capacity(64 * 1024),
            output_tx,
            active_subscribers: 0,
            epoch: 0,
            subscribed_endpoint: None,
            synced_offset: None,
            target_end_offset: 0,
            pending_snapshot_bytes: 0,
            last_meta: None,
        }
    }

    pub fn push_live_or_snapshot(&mut self, bytes: Bytes) -> Vec<PtyLiveChunk> {
        if self.pending_snapshot_bytes > 0 {
            let take = bytes.len().min(self.pending_snapshot_bytes as usize);
            self.pending_snapshot_bytes -= take as u64;
            let anchor = self.synced_offset.unwrap_or(self.target_end_offset);
            let mut out = vec![PtyLiveChunk {
                start_offset: anchor,
                end_offset: anchor,
                bytes: bytes.slice(..take),
            }];
            if take < bytes.len() {
                out.extend(self.push_live_raw(bytes.slice(take..)));
            }
            return out;
        }
        self.push_live_raw(bytes)
    }

    fn push_live_raw(&mut self, chunk: Bytes) -> Vec<PtyLiveChunk> {
        let slice = if chunk.len() > MAX_HUB_DELTA_RING_BYTES {
            &chunk[chunk.len() - MAX_HUB_DELTA_RING_BYTES..]
        } else {
            &chunk[..]
        };
        if self.raw_ring.len() + slice.len() > MAX_HUB_DELTA_RING_BYTES {
            let overflow = (self.raw_ring.len() + slice.len()) - MAX_HUB_DELTA_RING_BYTES;
            let drain = overflow.min(self.raw_ring.len());
            self.raw_ring.drain(..drain);
        }
        self.raw_ring.extend(slice.iter().copied());
        let start = self.synced_offset.unwrap_or(0);
        let end = start.saturating_add(chunk.len() as u64);
        self.synced_offset = Some(end);
        self.target_end_offset = self.target_end_offset.max(end);
        vec![PtyLiveChunk {
            start_offset: start,
            end_offset: end,
            bytes: chunk,
        }]
    }

    pub fn apply_sync(&mut self, meta: WsPtySyncMeta) {
        self.last_meta = Some(meta);
        if meta.kind == PtySyncKind::Snapshot {
            self.raw_ring.clear();
            self.pending_snapshot_bytes = meta.snapshot_bytes;
            self.synced_offset = Some(meta.end_offset);
            self.target_end_offset = meta.end_offset;
            return;
        }
        self.pending_snapshot_bytes = 0;
        if meta.reset || self.synced_offset != Some(meta.start_offset) {
            self.raw_ring.clear();
            self.synced_offset = Some(meta.start_offset);
        }
        self.target_end_offset = meta.end_offset;
    }

    /// Slices cached raw delta ring relative to `from_offset`.
    pub fn slice_from(&self, from_offset: u64) -> Option<(WsPtySyncMeta, Bytes)> {
        if self.pending_snapshot_bytes > 0 {
            return None;
        }
        let end_offset = self.synced_offset?;
        let base_offset = end_offset.saturating_sub(self.raw_ring.len() as u64);
        if from_offset < base_offset || from_offset > end_offset {
            return None;
        }
        let skip = (from_offset - base_offset) as usize;
        let mut out = Vec::with_capacity(self.raw_ring.len().saturating_sub(skip));
        for &b in self.raw_ring.iter().skip(skip) {
            out.push(b);
        }
        let base_meta = self.last_meta.unwrap_or(WsPtySyncMeta {
            kind: PtySyncKind::Delta,
            start_offset: from_offset,
            end_offset: end_offset.max(self.target_end_offset),
            reset: false,
            cols: 80,
            rows: 24,
            snapshot_bytes: 0,
            snapshot_rows: 0,
            total_rows: 0,
            truncated_history: false,
        });
        Some((
            WsPtySyncMeta {
                kind: PtySyncKind::Delta,
                start_offset: from_offset,
                end_offset: end_offset.max(self.target_end_offset),
                reset: false,
                snapshot_bytes: 0,
                snapshot_rows: 0,
                total_rows: 0,
                truncated_history: false,
                ..base_meta
            },
            Bytes::from(out),
        ))
    }
}

pub(crate) type SharedPtyHub = Arc<StdMutex<HashMap<Uuid, PtyChannel>>>;
pub(crate) type SharedSessionRoutes = Arc<StdMutex<HashMap<Uuid, String>>>;
pub(crate) type SharedSessionGenerations = Arc<StdMutex<HashMap<Uuid, String>>>;
pub(crate) type SharedLockedTitles = Arc<StdMutex<HashMap<String, String>>>;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RemoteNodeError {
    Http {
        status: StatusCode,
        code: String,
        message: String,
    },
    Transport(String),
}

impl RemoteNodeError {
    pub fn into_api_err(self, fallback_code: &str) -> (StatusCode, Json<ApiError>) {
        match self {
            Self::Http {
                status,
                code,
                message,
            } => {
                let exposed =
                    if status.is_client_error() || status == StatusCode::SERVICE_UNAVAILABLE {
                        status
                    } else {
                        StatusCode::BAD_GATEWAY
                    };
                let c = if code.is_empty() {
                    fallback_code.to_owned()
                } else {
                    code
                };
                (exposed, Json(ApiError { code: c, message }))
            }
            Self::Transport(message) => (
                StatusCode::BAD_GATEWAY,
                Json(ApiError {
                    code: fallback_code.to_owned(),
                    message,
                }),
            ),
        }
    }

    pub fn into_status_message(self) -> (u16, String) {
        match self {
            Self::Http {
                status, message, ..
            } => {
                let code = if status.is_client_error() || status == StatusCode::SERVICE_UNAVAILABLE
                {
                    status.as_u16()
                } else {
                    502
                };
                (code, message)
            }
            Self::Transport(message) => (502, message),
        }
    }
}

impl fmt::Display for RemoteNodeError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Http { message, .. } | Self::Transport(message) => write!(f, "{message}"),
        }
    }
}

impl std::error::Error for RemoteNodeError {}

pub(crate) struct OutboundItem {
    pub frame: Frame,
    pub ack: Option<oneshot::Sender<Result<(), String>>>,
}

fn update_generations_from_sessions(
    gens: &StdMutex<HashMap<Uuid, String>>,
    sessions: &[SessionSummary],
) {
    let mut map = gens.lock().expect("session generations lock");
    for s in sessions {
        if let Ok(uuid) = Uuid::parse_str(&s.id) {
            if s.facts.process == ProcessState::Running {
                map.insert(uuid, s.facts.generation.clone());
            } else {
                map.remove(&uuid);
            }
        }
    }
}

/// Shared helper to read and validate the initial `Hello` frame on a Hub→Node WS connection.
async fn read_node_hello<S>(stream: &mut S) -> Result<u32, String>
where
    S: futures_util::Stream<Item = Frame> + Unpin,
{
    tokio::time::timeout(Duration::from_secs(5), async {
        while let Some(frame) = stream.next().await {
            match frame.opcode() {
                OpCode::Text => {
                    let txt = std::str::from_utf8(frame.payload())
                        .map_err(|e| format!("Invalid UTF-8 in Node hello: {e}"))?;
                    let evt = serde_json::from_str::<WsServerEvent>(txt)
                        .map_err(|e| format!("Invalid Node hello payload: {e}"))?;
                    if let WsServerEvent::Hello {
                        protocol_version, ..
                    } = evt
                    {
                        return Ok(protocol_version);
                    }
                    return Err("Expected Hello frame from Node WebSocket".to_string());
                }
                OpCode::Ping | OpCode::Pong => continue,
                OpCode::Close => {
                    let reason = frame.close_reason().ok().flatten().unwrap_or("");
                    return Err(if reason.is_empty() {
                        "Node WebSocket closed before Hello".to_string()
                    } else {
                        reason.to_string()
                    });
                }
                _ => return Err("Unexpected binary frame before Node Hello".to_string()),
            }
        }
        Err("Node WebSocket closed before Hello".to_string())
    })
    .await
    .map_err(|_| "Timed out waiting for Node WebSocket Hello".to_string())?
}

fn build_ws_request(auth_token: Option<&str>) -> Result<yawc::HttpRequestBuilder, String> {
    let mut builder = yawc::HttpRequest::builder();
    if let Some(tok) = auth_token {
        let val = format!("Bearer {tok}")
            .parse::<header::HeaderValue>()
            .map_err(|e| format!("Invalid auth header value: {e}"))?;
        builder = builder.header(header::AUTHORIZATION, val);
    }
    Ok(builder)
}

/// Deduplicated Hub-side client for one remote `harbor-daemon --mode node` instance.
pub struct RemoteNodeClient {
    pub endpoint: String,
    pub ssh_host: Option<String>,
    auth_token: Option<String>,
    http: reqwest::Client,
    proxy_http: reqwest::Client,
    out_tx: mpsc::Sender<OutboundItem>,
    connected: Arc<AtomicBool>,
    ready_for_input: Arc<AtomicBool>,
    state_notify: Arc<Notify>,
    last_error: Arc<StdMutex<Option<String>>>,
    control_task: Mutex<Option<JoinHandle<()>>>,
    pub(crate) snapshots: Arc<StdMutex<NodeSnapshots>>,
    session_generations: SharedSessionGenerations,
    locked_titles: SharedLockedTitles,
    snapshot_requests: Arc<Mutex<()>>,
}

impl RemoteNodeClient {
    #[allow(clippy::too_many_arguments)]
    async fn sync_sessions_and_notify(
        control_requests: &Mutex<()>,
        control_http: &reqwest::Client,
        control_endpoint: &str,
        ssh_host: Option<&str>,
        auth_token: Option<&str>,
        snapshots_task: &StdMutex<NodeSnapshots>,
        generations_task: &StdMutex<HashMap<Uuid, String>>,
        locked_titles: &SharedLockedTitles,
        events_tx: &broadcast::Sender<WsServerEvent>,
    ) -> Result<(), RemoteNodeError> {
        let _request = control_requests.lock().await;
        let old_projects: HashSet<_> = snapshots_task
            .lock()
            .expect("node snapshots")
            .sessions
            .values()
            .map(|s| s.project_id.clone())
            .collect();
        let fresh = Self::fetch_sessions(
            control_http,
            control_endpoint,
            ssh_host,
            auth_token,
            snapshots_task,
            generations_task,
            locked_titles,
        )
        .await?;
        let mut projects = old_projects;
        projects.extend(fresh.into_iter().map(|s| s.project_id));
        for project_id in projects {
            let _ = events_tx.send(WsServerEvent::SessionsChanged { project_id });
        }
        Ok(())
    }

    #[allow(clippy::too_many_arguments)]
    pub(crate) fn new_with_shared(
        endpoint: String,
        auth_token: Option<String>,
        ssh_host: Option<String>,
        events_tx: broadcast::Sender<WsServerEvent>,
        pty_hub: SharedPtyHub,
        session_routes: SharedSessionRoutes,
        session_generations: SharedSessionGenerations,
        locked_titles: SharedLockedTitles,
        state_notify: Arc<Notify>,
        outbound_capacity: usize,
    ) -> Self {
        let http = reqwest::Client::builder()
            .connect_timeout(Duration::from_secs(3))
            .timeout(Duration::from_secs(15))
            .build()
            .expect("reqwest client builder");

        // Data-plane streaming proxy must NOT carry a total request timeout so large binaries/media stream cleanly.
        let proxy_http = reqwest::Client::builder()
            .connect_timeout(Duration::from_secs(3))
            .build()
            .expect("reqwest proxy client builder");

        let (out_tx, mut out_rx) = mpsc::channel::<OutboundItem>(outbound_capacity.max(1));
        let ws_url = http_to_ws_url(&endpoint, "/node/ws");
        let connected = Arc::new(AtomicBool::new(false));
        let ready_for_input = Arc::new(AtomicBool::new(false));
        let last_error = Arc::new(StdMutex::new(None::<String>));
        let snapshots = Arc::new(StdMutex::new(NodeSnapshots::default()));
        let snapshot_requests = Arc::new(Mutex::new(()));

        let control_requests = snapshot_requests.clone();
        let control_http = http.clone();
        let control_endpoint = endpoint.clone();
        let control_auth = auth_token.clone();
        let control_ssh = ssh_host.clone();
        let snapshots_task = snapshots.clone();
        let generations_task = Arc::clone(&session_generations);
        let locked_titles_task = Arc::clone(&locked_titles);
        let connected_task = Arc::clone(&connected);
        let ready_task = Arc::clone(&ready_for_input);
        let notify_task = Arc::clone(&state_notify);
        let last_error_task = Arc::clone(&last_error);

        let task = tokio::spawn(async move {
            let mut backoff_ms = BACKOFF_INITIAL_MS;
            loop {
                let parsed_ws_url = match reqwest::Url::parse(&ws_url) {
                    Ok(u) => u,
                    Err(e) => {
                        let mut slot = last_error_task.lock().expect("node error lock");
                        *slot = Some(format!("Invalid WS URL '{ws_url}': {e}"));
                        break;
                    }
                };
                let ws_req = match build_ws_request(control_auth.as_deref()) {
                    Ok(r) => r,
                    Err(msg) => {
                        let mut slot = last_error_task.lock().expect("node error lock");
                        *slot = Some(msg);
                        break;
                    }
                };
                let ws_stream = match WebSocket::connect(parsed_ws_url)
                    .with_options(harbor_ws_options())
                    .with_request(ws_req)
                    .await
                {
                    Ok(ws_stream) => ws_stream,
                    Err(err) => {
                        ready_task.store(false, Ordering::Release);
                        let was_connected = connected_task.swap(false, Ordering::Release);
                        let msg = err.to_string();
                        let changed = {
                            let mut slot = last_error_task.lock().expect("node error lock");
                            let diff = slot.as_deref() != Some(msg.as_str());
                            *slot = Some(msg);
                            diff
                        };
                        if was_connected || changed {
                            let _ = events_tx.send(WsServerEvent::NodesChanged);
                        }
                        notify_task.notify_waiters();
                        while let Ok(item) = out_rx.try_recv() {
                            if let Some(ack) = item.ack {
                                let _ = ack.send(Err("Node WebSocket disconnected".to_string()));
                            }
                        }
                        tokio::time::sleep(Duration::from_millis(backoff_ms)).await;
                        backoff_ms = (backoff_ms * 2).min(BACKOFF_MAX_MS);
                        continue;
                    }
                };

                let (mut sink, mut stream) = ws_stream.split();
                let hello_proto = match read_node_hello(&mut stream).await {
                    Ok(v) => v,
                    Err(msg) => {
                        ready_task.store(false, Ordering::Release);
                        let was_connected = connected_task.swap(false, Ordering::Release);
                        let changed = {
                            let mut slot = last_error_task.lock().expect("node error lock");
                            let diff = slot.as_deref() != Some(msg.as_str());
                            *slot = Some(msg);
                            diff
                        };
                        if was_connected || changed {
                            let _ = events_tx.send(WsServerEvent::NodesChanged);
                        }
                        notify_task.notify_waiters();
                        while let Ok(item) = out_rx.try_recv() {
                            if let Some(ack) = item.ack {
                                let _ = ack.send(Err("Node WebSocket disconnected".to_string()));
                            }
                        }
                        tokio::time::sleep(Duration::from_millis(backoff_ms)).await;
                        backoff_ms = (backoff_ms * 2).min(BACKOFF_MAX_MS);
                        continue;
                    }
                };
                if hello_proto != PROTOCOL_VERSION {
                    let msg = format!(
                        "Incompatible Node protocol v{hello_proto}; Hub requires v{PROTOCOL_VERSION}"
                    );
                    ready_task.store(false, Ordering::Release);
                    let was_connected = connected_task.swap(false, Ordering::Release);
                    let changed = {
                        let mut slot = last_error_task.lock().expect("node error lock");
                        let diff = slot.as_deref() != Some(msg.as_str());
                        *slot = Some(msg);
                        diff
                    };
                    if was_connected || changed {
                        let _ = events_tx.send(WsServerEvent::NodesChanged);
                    }
                    notify_task.notify_waiters();
                    while let Ok(item) = out_rx.try_recv() {
                        if let Some(ack) = item.ack {
                            let _ = ack.send(Err("Node WebSocket disconnected".to_string()));
                        }
                    }
                    tokio::time::sleep(Duration::from_millis(backoff_ms)).await;
                    backoff_ms = (backoff_ms * 2).min(BACKOFF_MAX_MS);
                    continue;
                }

                // Clear stale queued frames left over from any prior disconnected generation before opening input.
                while let Ok(item) = out_rx.try_recv() {
                    if let Some(ack) = item.ack {
                        let _ = ack.send(Err("Node WebSocket reconnected".to_string()));
                    }
                }

                // Resume active subscriptions routed to this endpoint using each session's cursor offset
                // so reconnects/tunnel rebuilds stream ONLY new bytes and never duplicate history.
                let active_resubs: Vec<(Uuid, Option<u64>)> = {
                    let routes = session_routes.lock().expect("session routes lock");
                    let mut hub = pty_hub.lock().expect("pty hub lock");
                    let mut ids = Vec::new();
                    for (uuid, ch) in hub.iter_mut() {
                        let owned_here = routes.get(uuid).is_some_and(|ep| ep == &control_endpoint);
                        if owned_here && ch.active_subscribers > 0 {
                            ids.push((*uuid, ch.synced_offset));
                        }
                    }
                    ids
                };

                let mut resub_failed = false;
                for (uuid, from_offset) in active_resubs {
                    if let Ok(txt) = serde_json::to_string(&WsClientEvent::SubscribeSession {
                        session_id: uuid.to_string(),
                        from_offset,
                        max_rows: None,
                    }) {
                        if sink.send(Frame::text(txt)).await.is_err() {
                            resub_failed = true;
                            break;
                        }
                        if let Some(ch) = pty_hub.lock().expect("pty hub lock").get_mut(&uuid) {
                            ch.subscribed_endpoint = Some(control_endpoint.clone());
                        }
                    }
                }
                if resub_failed {
                    ready_task.store(false, Ordering::Release);
                    connected_task.store(false, Ordering::Release);
                    {
                        let mut hub = pty_hub.lock().expect("pty hub lock");
                        for ch in hub.values_mut() {
                            if ch.subscribed_endpoint.as_deref() == Some(control_endpoint.as_str())
                            {
                                ch.subscribed_endpoint = None;
                            }
                        }
                    }
                    {
                        let mut slot = last_error_task.lock().expect("node error lock");
                        *slot = Some("Failed to re-subscribe PTY streams on reconnect".to_string());
                    }
                    let _ = events_tx.send(WsServerEvent::NodesChanged);
                    notify_task.notify_waiters();
                    tokio::time::sleep(Duration::from_millis(backoff_ms)).await;
                    backoff_ms = (backoff_ms * 2).min(BACKOFF_MAX_MS);
                    continue;
                }

                let mut resync_pending = false;
                let retry_sleep = tokio::time::sleep(NODE_RESYNC_RETRY_DELAY);
                tokio::pin!(retry_sleep);

                match Self::sync_sessions_and_notify(
                    &control_requests,
                    &control_http,
                    &control_endpoint,
                    control_ssh.as_deref(),
                    control_auth.as_deref(),
                    &snapshots_task,
                    &generations_task,
                    &locked_titles_task,
                    &events_tx,
                )
                .await
                {
                    Ok(()) => {
                        backoff_ms = BACKOFF_INITIAL_MS;
                        {
                            let mut slot = last_error_task.lock().expect("node error lock");
                            *slot = None;
                        }
                        connected_task.store(true, Ordering::Release);
                        ready_task.store(true, Ordering::Release);
                        let _ = events_tx.send(WsServerEvent::NodesChanged);
                        notify_task.notify_waiters();
                    }
                    Err(err) => {
                        tracing::warn!(
                            endpoint = %control_endpoint,
                            %err,
                            "initial node session snapshot failed; scheduling retry"
                        );
                        connected_task.store(true, Ordering::Release);
                        ready_task.store(false, Ordering::Release);
                        let _ = events_tx.send(WsServerEvent::NodesChanged);
                        retry_sleep
                            .as_mut()
                            .reset(tokio::time::Instant::now() + NODE_RESYNC_RETRY_DELAY);
                        resync_pending = true;
                    }
                }

                let mut ping_interval = tokio::time::interval(NODE_WS_PING_INTERVAL);
                ping_interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
                ping_interval.tick().await;
                let mut waiting_pong = false;
                let pong_sleep = tokio::time::sleep(NODE_WS_PONG_TIMEOUT);
                tokio::pin!(pong_sleep);

                let mut unacked_pty_bytes: HashMap<Uuid, u32> = HashMap::new();
                loop {
                    tokio::select! {
                        () = &mut retry_sleep, if resync_pending => {
                            match Self::sync_sessions_and_notify(
                                &control_requests,
                                &control_http,
                                &control_endpoint,
                                control_ssh.as_deref(),
                                control_auth.as_deref(),
                                &snapshots_task,
                                &generations_task,
                                &locked_titles_task,
                                &events_tx,
                            )
                            .await
                            {
                                Ok(()) => {
                                    resync_pending = false;
                                    backoff_ms = BACKOFF_INITIAL_MS;
                                    {
                                        let mut slot = last_error_task.lock().expect("node error lock");
                                        *slot = None;
                                    }
                                    ready_task.store(true, Ordering::Release);
                                    notify_task.notify_waiters();
                                }
                                Err(err) => {
                                    tracing::warn!(
                                        endpoint = %control_endpoint,
                                        %err,
                                        "deferred node resync retry failed"
                                    );
                                    retry_sleep
                                        .as_mut()
                                        .reset(tokio::time::Instant::now() + NODE_RESYNC_RETRY_DELAY);
                                }
                            }
                        }
                        _ = ping_interval.tick() => {
                            if sink.send(Frame::ping(Bytes::new())).await.is_err() {
                                break;
                            }
                            if !waiting_pong {
                                waiting_pong = true;
                                pong_sleep
                                    .as_mut()
                                    .reset(tokio::time::Instant::now() + NODE_WS_PONG_TIMEOUT);
                            }
                        }
                        () = &mut pong_sleep, if waiting_pong => {
                            let mut slot = last_error_task.lock().expect("node error lock");
                            *slot = Some("Node WebSocket heartbeat pong timed out".to_string());
                            break;
                        }
                        Some(item) = out_rx.recv() => {
                            match sink.send(item.frame).await {
                                Ok(()) => {
                                    if let Some(ack) = item.ack {
                                        let _ = ack.send(Ok(()));
                                    }
                                }
                                Err(err) => {
                                    let msg = format!("Failed to send WebSocket frame to node: {err}");
                                    if let Some(ack) = item.ack {
                                        let _ = ack.send(Err(msg));
                                    }
                                    let mut slot = last_error_task.lock().expect("node error lock");
                                    *slot = Some("Failed to send WebSocket frame to node".to_string());
                                    break;
                                }
                            }
                        }
                        incoming = stream.next() => {
                            match incoming {
                                Some(frame) if frame.opcode() == OpCode::Binary => {
                                    let bin = frame.into_payload();
                                    if bin.first() == Some(&FRAME_PTY_OUTPUT) && bin.len() >= 17
                                        && let Ok(uuid) = Uuid::from_slice(&bin[1..17])
                                    {
                                        let chunk = bin.slice(17..);
                                        let chunk_len = chunk.len() as u32;
                                        let mut flush_ack: u32 = 0;
                                        {
                                            let mut hub = pty_hub.lock().expect("pty hub lock");
                                            if let Some(ch) = hub.get_mut(&uuid)
                                                && ch.active_subscribers > 0
                                            {
                                                for live_chunk in ch.push_live_or_snapshot(chunk) {
                                                    let _ = ch.output_tx.send(RemotePtyEvent::Chunk(live_chunk));
                                                }
                                                let acc = unacked_pty_bytes.entry(uuid).or_insert(0);
                                                *acc = acc.saturating_add(chunk_len);
                                                if *acc >= REMOTE_PTY_ACK_THRESHOLD_BYTES {
                                                    flush_ack = *acc;
                                                    *acc = 0;
                                                }
                                            }
                                        }
                                        if flush_ack > 0
                                            && let Ok(txt) = serde_json::to_string(&WsClientEvent::PtyAck {
                                                session_id: uuid.to_string(),
                                                consumed_bytes: flush_ack,
                                            })
                                            && sink.send(Frame::text(txt)).await.is_err()
                                        {
                                            break;
                                        }
                                    }
                                }
                                Some(frame) if frame.opcode() == OpCode::Text => {
                                    let Ok(txt) = std::str::from_utf8(frame.payload()) else {
                                        continue;
                                    };
                                    if let Ok(evt) = serde_json::from_str::<WsServerEvent>(txt) {
                                        if let WsServerEvent::PtySync {
                                            ref session_id,
                                            kind,
                                            start_offset,
                                            end_offset,
                                            reset,
                                            cols,
                                            rows,
                                            snapshot_bytes,
                                            snapshot_rows,
                                            total_rows,
                                            truncated_history,
                                        } = evt
                                            && let Ok(uuid) = Uuid::parse_str(session_id)
                                        {
                                            let meta = WsPtySyncMeta {
                                                kind,
                                                start_offset,
                                                end_offset,
                                                reset,
                                                cols,
                                                rows,
                                                snapshot_bytes,
                                                snapshot_rows,
                                                total_rows,
                                                truncated_history,
                                            };
                                            let mut hub = pty_hub.lock().expect("pty hub lock");
                                            if let Some(ch) = hub.get_mut(&uuid)
                                                && ch.active_subscribers > 0
                                            {
                                                ch.apply_sync(meta);
                                                let _ = ch.output_tx.send(RemotePtyEvent::Sync(meta));
                                            }
                                            continue;
                                        }
                                        if matches!(evt, WsServerEvent::ResyncRequired) {
                                            match Self::sync_sessions_and_notify(
                                                &control_requests,
                                                &control_http,
                                                &control_endpoint,
                                                control_ssh.as_deref(),
                                                control_auth.as_deref(),
                                                &snapshots_task,
                                                &generations_task,
                                                &locked_titles_task,
                                                &events_tx,
                                            )
                                            .await
                                            {
                                                Ok(()) => {
                                                    resync_pending = false;
                                                    if !ready_task.swap(true, Ordering::Release) {
                                                        notify_task.notify_waiters();
                                                    }
                                                }
                                                Err(err) => {
                                                    tracing::warn!(
                                                        endpoint = %control_endpoint,
                                                        %err,
                                                        "resync_required snapshot failed; scheduling retry"
                                                    );
                                                    retry_sleep
                                                        .as_mut()
                                                        .reset(tokio::time::Instant::now() + NODE_RESYNC_RETRY_DELAY);
                                                    resync_pending = true;
                                                }
                                            }
                                            continue;
                                        }
                                        if let WsServerEvent::SessionStateChanged { session_id, facts } = &evt {
                                            if !snapshots_task.lock().expect("node snapshots").observe(session_id, facts) {
                                                continue;
                                            }
                                            if let Ok(uuid) = Uuid::parse_str(session_id) {
                                                let mut gens = generations_task.lock().expect("session generations lock");
                                                if facts.process == ProcessState::Running {
                                                    gens.insert(uuid, facts.generation.clone());
                                                } else {
                                                    gens.remove(&uuid);
                                                }
                                            }
                                        }
                                        match evt {
                                            WsServerEvent::SessionTitleChanged {
                                                ref session_id,
                                                ..
                                            } if locked_titles_task
                                                .lock()
                                                .expect("locked titles lock")
                                                .contains_key(session_id) => {}
                                            WsServerEvent::SessionStateChanged { .. }
                                            | WsServerEvent::SessionTitleChanged { .. }
                                            | WsServerEvent::SessionNotification { .. } => {
                                                let _ = events_tx.send(evt);
                                            }
                                            _ => {}
                                        }
                                    }
                                }
                                Some(frame) if frame.opcode() == OpCode::Pong => {
                                    waiting_pong = false;
                                }
                                Some(frame) if frame.opcode() == OpCode::Ping => {
                                    let _ = sink.send(Frame::pong(frame.into_payload())).await;
                                }
                                Some(frame) if frame.opcode() == OpCode::Close => {
                                    if let Ok(Some(reason)) = frame.close_reason()
                                        && !reason.is_empty()
                                    {
                                        let mut slot = last_error_task.lock().expect("node error lock");
                                        *slot = Some(reason.to_string());
                                    }
                                    break;
                                }
                                Some(_) => {}
                                None => break,
                            }
                        }
                    }
                }
                ready_task.store(false, Ordering::Release);
                connected_task.store(false, Ordering::Release);
                {
                    let mut hub = pty_hub.lock().expect("pty hub lock");
                    for ch in hub.values_mut() {
                        if ch.subscribed_endpoint.as_deref() == Some(control_endpoint.as_str()) {
                            ch.subscribed_endpoint = None;
                        }
                    }
                }
                let _ = events_tx.send(WsServerEvent::NodesChanged);
                notify_task.notify_waiters();
                while let Ok(item) = out_rx.try_recv() {
                    if let Some(ack) = item.ack {
                        let _ = ack.send(Err("Node WebSocket disconnected".to_string()));
                    }
                }
                tokio::time::sleep(Duration::from_millis(backoff_ms)).await;
                backoff_ms = (backoff_ms * 2).min(BACKOFF_MAX_MS);
            }
        });

        Self {
            endpoint,
            ssh_host,
            auth_token,
            http,
            proxy_http,
            out_tx,
            connected,
            ready_for_input,
            state_notify,
            last_error,
            snapshots,
            session_generations,
            locked_titles,
            snapshot_requests,
            control_task: Mutex::new(Some(task)),
        }
    }

    pub fn proxy_http(&self) -> &reqwest::Client {
        &self.proxy_http
    }

    pub fn auth_token(&self) -> Option<&str> {
        self.auth_token.as_deref()
    }

    pub fn is_connected(&self) -> bool {
        self.connected.load(Ordering::Acquire)
    }

    pub fn is_ready(&self) -> bool {
        self.ready_for_input.load(Ordering::Acquire)
    }

    pub fn mark_disconnected(&self) {
        self.ready_for_input.store(false, Ordering::Release);
        self.connected.store(false, Ordering::Release);
        self.state_notify.notify_waiters();
    }

    pub fn live_session_generation(&self, session_id: Uuid) -> Option<String> {
        let sid = session_id.to_string();
        let cache = self.snapshots.lock().expect("node snapshots");
        cache
            .sessions
            .get(&sid)
            .filter(|s| s.facts.process == ProcessState::Running)
            .map(|s| s.facts.generation.clone())
    }

    pub fn last_error(&self) -> Option<String> {
        self.last_error.lock().expect("node error lock").clone()
    }

    pub fn cached_session(&self, id: &str) -> Option<SessionSummary> {
        self.snapshots
            .lock()
            .expect("node snapshots")
            .sessions
            .get(id)
            .cloned()
    }

    pub fn cached_sessions(&self) -> Vec<SessionSummary> {
        self.snapshots
            .lock()
            .expect("node snapshots")
            .sessions
            .values()
            .cloned()
            .collect()
    }

    pub async fn shutdown(&self) {
        self.mark_disconnected();
        if let Some(handle) = self.control_task.lock().await.take() {
            handle.abort();
        }
    }

    fn apply_auth(&self, builder: reqwest::RequestBuilder) -> reqwest::RequestBuilder {
        match &self.auth_token {
            Some(tok) => builder.bearer_auth(tok),
            None => builder,
        }
    }

    async fn decode_api_error(res: reqwest::Response) -> RemoteNodeError {
        let raw_status = res.status();
        let status = StatusCode::from_u16(raw_status.as_u16()).unwrap_or(StatusCode::BAD_GATEWAY);
        if let Ok(err) = res.json::<ApiError>().await
            && !err.message.is_empty()
        {
            return RemoteNodeError::Http {
                status,
                code: err.code,
                message: err.message,
            };
        }
        RemoteNodeError::Http {
            status,
            code: String::new(),
            message: format!("Remote node returned HTTP {raw_status}"),
        }
    }

    pub async fn discover(&self, root_path: &str) -> Result<NodeDiscoverResponse, RemoteNodeError> {
        let req = self
            .http
            .get(format!("{}/node/discover", self.endpoint))
            .query(&[("root_path", root_path)])
            .timeout(Duration::from_secs(3));
        let res = self.apply_auth(req).send().await.map_err(|e| {
            RemoteNodeError::Transport(format!("Node '{}' unreachable: {e}", self.endpoint))
        })?;
        if !res.status().is_success() {
            return Err(Self::decode_api_error(res).await);
        }
        res.json::<NodeDiscoverResponse>()
            .await
            .map_err(|e| RemoteNodeError::Transport(format!("Invalid discover payload: {e}")))
    }

    pub async fn list_sessions(&self) -> Result<Vec<SessionSummary>, RemoteNodeError> {
        let _request = self.snapshot_requests.lock().await;
        Self::fetch_sessions(
            &self.http,
            &self.endpoint,
            self.ssh_host.as_deref(),
            self.auth_token.as_deref(),
            &self.snapshots,
            &self.session_generations,
            &self.locked_titles,
        )
        .await
    }

    fn resolved_node_ref(endpoint: &str, ssh_host: Option<&str>) -> NodeRef {
        match ssh_host {
            Some(host) => NodeRef::Ssh {
                ssh_host: host.to_owned(),
            },
            None => NodeRef::RemoteDaemon {
                endpoint: endpoint.to_owned(),
            },
        }
    }

    async fn fetch_sessions(
        http: &reqwest::Client,
        endpoint: &str,
        ssh_host: Option<&str>,
        auth_token: Option<&str>,
        snapshots: &StdMutex<NodeSnapshots>,
        session_generations: &StdMutex<HashMap<Uuid, String>>,
        locked_titles: &SharedLockedTitles,
    ) -> Result<Vec<SessionSummary>, RemoteNodeError> {
        let mut req = http
            .get(format!("{endpoint}/node/sessions"))
            .timeout(Duration::from_secs(3));
        if let Some(tok) = auth_token {
            req = req.bearer_auth(tok);
        }
        let res = req
            .send()
            .await
            .map_err(|e| RemoteNodeError::Transport(format!("Node sessions failed: {e}")))?;
        if !res.status().is_success() {
            return Err(Self::decode_api_error(res).await);
        }
        let mut sessions = res
            .json::<Vec<SessionSummary>>()
            .await
            .map_err(|e| RemoteNodeError::Transport(format!("Invalid sessions response: {e}")))?;
        let resolved_node = Self::resolved_node_ref(endpoint, ssh_host);
        for s in &mut sessions {
            s.node = resolved_node.clone();
            s.capabilities =
                SessionCapabilities::for_target(&s.node, s.forward_ssh_host.as_deref());
        }
        let locked = locked_titles.lock().expect("locked titles lock").clone();
        {
            let mut cache = snapshots.lock().expect("node snapshots");
            for s in &mut sessions {
                if let Some(locked_title) = locked.get(&s.id) {
                    s.title = locked_title.clone();
                }
                cache.reconcile(s);
            }
            cache.sessions = sessions.iter().map(|s| (s.id.clone(), s.clone())).collect();
            let NodeSnapshots {
                sessions: known,
                pending,
            } = &mut *cache;
            pending.retain(|p| known.contains_key(&p.id));
        }
        update_generations_from_sessions(session_generations, &sessions);
        Ok(sessions)
    }

    pub async fn spawn_session(
        &self,
        req: NodeCreateSessionRequest,
    ) -> Result<SessionSummary, RemoteNodeError> {
        let _request = self.snapshot_requests.lock().await;
        let http_req = self
            .http
            .post(format!("{}/node/sessions", self.endpoint))
            .json(&req);
        let res =
            self.apply_auth(http_req).send().await.map_err(|e| {
                RemoteNodeError::Transport(format!("Node create session failed: {e}"))
            })?;
        if !res.status().is_success() {
            return Err(Self::decode_api_error(res).await);
        }
        let mut summary = res.json::<SessionSummary>().await.map_err(|e| {
            RemoteNodeError::Transport(format!("Invalid created session response: {e}"))
        })?;
        summary.node = Self::resolved_node_ref(&self.endpoint, self.ssh_host.as_deref());
        summary.capabilities =
            SessionCapabilities::for_target(&summary.node, summary.forward_ssh_host.as_deref());
        if let Some(locked_title) = self
            .locked_titles
            .lock()
            .expect("locked titles lock")
            .get(&summary.id)
            .cloned()
        {
            summary.title = locked_title;
        }
        {
            let mut cache = self.snapshots.lock().expect("node snapshots");
            cache.reconcile(&mut summary);
            cache.sessions.insert(summary.id.clone(), summary.clone());
        }
        update_generations_from_sessions(&self.session_generations, std::slice::from_ref(&summary));
        Ok(summary)
    }

    pub async fn kill_session(
        &self,
        id: Uuid,
    ) -> Result<(bool, Option<SessionSummary>), RemoteNodeError> {
        let _request = self.snapshot_requests.lock().await;
        let http_req = self
            .http
            .delete(format!("{}/node/sessions/{id}", self.endpoint));
        let res =
            self.apply_auth(http_req).send().await.map_err(|e| {
                RemoteNodeError::Transport(format!("Node delete session failed: {e}"))
            })?;
        if res.status() == reqwest::StatusCode::NOT_FOUND {
            return Ok((false, None));
        }
        if !res.status().is_success() {
            return Err(Self::decode_api_error(res).await);
        }
        self.snapshots
            .lock()
            .expect("node snapshots")
            .sessions
            .remove(&id.to_string());
        let summary = res
            .json()
            .await
            .map_err(|e| RemoteNodeError::Transport(format!("Invalid stopped session: {e}")))?;
        Ok((true, Some(summary)))
    }

    pub async fn paste_session(
        &self,
        id: Uuid,
        req: &PasteSessionRequest,
    ) -> Result<(), RemoteNodeError> {
        let http_req = self
            .http
            .post(format!("{}/node/sessions/{id}/paste", self.endpoint))
            .json(req);
        let res = self
            .apply_auth(http_req)
            .send()
            .await
            .map_err(|e| RemoteNodeError::Transport(format!("Node paste failed: {e}")))?;
        if !res.status().is_success() {
            return Err(Self::decode_api_error(res).await);
        }
        Ok(())
    }

    pub async fn apply_hook(&self, req: &AgentHookRequest) -> Result<bool, RemoteNodeError> {
        let http_req = self
            .http
            .post(format!("{}/node/hooks/agent", self.endpoint))
            .json(req);
        let res = self
            .apply_auth(http_req)
            .send()
            .await
            .map_err(|e| RemoteNodeError::Transport(format!("Node hook failed: {e}")))?;
        if res.status() == reqwest::StatusCode::NOT_FOUND {
            return Ok(false);
        }
        if !res.status().is_success() {
            return Err(Self::decode_api_error(res).await);
        }
        Ok(true)
    }

    pub async fn fetch_session_snapshot(
        &self,
        id: Uuid,
        max_rows: Option<u32>,
    ) -> Result<(WsPtySyncMeta, Bytes), String> {
        let mut http_req = self
            .http
            .get(format!("{}/node/sessions/{id}/snapshot", self.endpoint))
            .timeout(Duration::from_secs(5));
        if let Some(rows) = max_rows {
            http_req = http_req.query(&[("max_rows", rows.to_string())]);
        }
        let res = self
            .apply_auth(http_req)
            .send()
            .await
            .map_err(|e| format!("Node snapshot failed: {e}"))?;
        if !res.status().is_success() {
            return Err(format!("Node snapshot HTTP {}", res.status()));
        }
        let header_u64 = |name: &str| -> u64 {
            res.headers()
                .get(name)
                .and_then(|v| v.to_str().ok())
                .and_then(|s| s.parse::<u64>().ok())
                .unwrap_or(0)
        };
        let cols = header_u64("x-harbor-cols").max(1) as u16;
        let rows = header_u64("x-harbor-rows").max(1) as u16;
        let snapshot_rows = header_u64("x-harbor-snapshot-rows") as u32;
        let total_rows = header_u64("x-harbor-total-rows") as u32;
        let truncated_history = res
            .headers()
            .get("x-harbor-truncated-history")
            .and_then(|v| v.to_str().ok())
            .is_some_and(|s| s == "true");
        let applied_offset = header_u64("x-harbor-applied-offset");
        let bytes = res
            .bytes()
            .await
            .map_err(|e| format!("Failed reading node snapshot body: {e}"))?;
        let meta = WsPtySyncMeta {
            kind: PtySyncKind::Snapshot,
            start_offset: applied_offset,
            end_offset: applied_offset,
            reset: true,
            cols,
            rows,
            snapshot_bytes: bytes.len() as u64,
            snapshot_rows,
            total_rows,
            truncated_history,
        };
        Ok((meta, bytes))
    }

    /// Sends a control event (`SubscribeSession` / `UnsubscribeSession`) using async backpressure.
    pub async fn send_control_event(&self, evt: WsClientEvent) -> Result<(), String> {
        let txt = serde_json::to_string(&evt)
            .map_err(|e| format!("Serialize control event failed: {e}"))?;
        tokio::time::timeout(
            OUTBOUND_SEND_TIMEOUT,
            self.out_tx.send(OutboundItem {
                frame: Frame::text(txt),
                ack: None,
            }),
        )
        .await
        .map_err(|_| format!("Timed out waiting for node '{}' send queue", self.endpoint))?
        .map_err(|_| format!("Node '{}' outbound channel closed", self.endpoint))
    }

    /// Sends a raw Harbor Binary WS frame (`0x02` input or `0x03` resize) and awaits sink commit.
    pub async fn send_binary_frame(&self, frame: Bytes) -> Result<(), String> {
        if !self.is_ready() {
            return Err(format!(
                "Node '{}' is not ready for PTY input",
                self.endpoint
            ));
        }
        let (ack_tx, ack_rx) = oneshot::channel();
        tokio::time::timeout(
            OUTBOUND_SEND_TIMEOUT,
            self.out_tx.send(OutboundItem {
                frame: Frame::binary(frame),
                ack: Some(ack_tx),
            }),
        )
        .await
        .map_err(|_| format!("Timed out delivering PTY input to node '{}'", self.endpoint))?
        .map_err(|_| format!("Node '{}' outbound channel closed", self.endpoint))?;
        tokio::time::timeout(OUTBOUND_SEND_TIMEOUT, ack_rx)
            .await
            .map_err(|_| format!("Timed out confirming PTY frame on node '{}'", self.endpoint))?
            .map_err(|_| {
                format!(
                    "Node '{}' disconnected before confirming frame",
                    self.endpoint
                )
            })?
    }
}
