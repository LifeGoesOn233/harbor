use std::any::Any;
use std::collections::HashMap;
use std::future::Future;
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, RwLock};
use std::time::Duration;

use bytes::{BufMut, Bytes, BytesMut};
use futures_util::{SinkExt, StreamExt};
use harbor_protocol::{
    FRAME_PTY_INPUT, FRAME_PTY_OUTPUT, FRAME_PTY_RESIZE, PROTOCOL_VERSION, PtySyncKind,
    WsClientEvent, WsServerEvent,
};
use tokio::sync::{Notify, broadcast, mpsc};
use tokio::task::JoinHandle;
use uuid::Uuid;
use yawc::{CompressionLevel, Frame, OpCode, Options, WebSocket};

use crate::pty::PtyLiveChunk;

pub type WsBoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

pub const INITIAL_SESSION_CREDITS: usize = 96 * 1024;
pub const RESUME_SESSION_CREDITS: usize = 16 * 1024;
pub const MAX_SESSION_CREDITS: usize = 256 * 1024;
pub const SNAPSHOT_CHUNK_SIZE: usize = 32 * 1024;
pub const SLOW_CLIENT_CATCHUP_BYTES: usize = 512 * 1024;
const RESIZE_WATCH_WINDOW: Duration = Duration::from_millis(2000);
const RESIZE_PREBUFFER_TIMEOUT: Duration = Duration::from_millis(25);
const RESIZE_ED_BELOW_PREBUFFER_TIMEOUT: Duration = Duration::from_millis(45);
const RESIZE_CURSOR_HIDDEN_PREBUFFER_TIMEOUT: Duration = Duration::from_millis(1500);
const RESIZE_BURST_THRESHOLD_BYTES: usize = 48 * 1024;
const RESIZE_ABSORB_QUIET_SYNC_END: Duration = Duration::from_millis(20);
const RESIZE_ABSORB_QUIET_DEFAULT: Duration = Duration::from_millis(35);
const RESIZE_ABSORB_MAX_DURATION: Duration = Duration::from_millis(800);

/// Shared `yawc` WebSocket options (RFC 7692 `permessage-deflate` + bounded write backpressure)
/// used across Browser ↔ Hub and Hub ↔ Remote Node links.
pub fn harbor_ws_options() -> Options {
    Options::default()
        .with_compression_level(CompressionLevel::fast())
        .with_compression_threshold(128)
        .with_max_payload_read(16 * 1024 * 1024)
        .with_max_read_buffer(32 * 1024 * 1024)
        .with_write_buffer_capacity(16 * 1024)
        .with_backpressure_boundary(512 * 1024)
        .with_no_delay()
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WsPtyError {
    NotFound,
    QueueFull,
    Closed,
    Timeout,
    Unavailable(String),
    Internal(String),
}

impl WsPtyError {
    pub fn code(&self) -> &'static str {
        match self {
            Self::NotFound => "session_not_found",
            Self::QueueFull => "queue_full",
            Self::Closed | Self::Internal(_) => "pty_write_error",
            Self::Timeout | Self::Unavailable(_) => "remote_error",
        }
    }

    pub fn message(&self) -> String {
        match self {
            Self::NotFound => "session not found".to_string(),
            Self::QueueFull => "PTY input queue is full".to_string(),
            Self::Closed => "PTY writer is closed".to_string(),
            Self::Timeout => "Timed out waiting for PTY write".to_string(),
            Self::Unavailable(msg) | Self::Internal(msg) => msg.clone(),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct WsPtySyncMeta {
    pub kind: PtySyncKind,
    pub start_offset: u64,
    pub end_offset: u64,
    pub reset: bool,
    pub cols: u16,
    pub rows: u16,
    pub snapshot_bytes: u64,
    pub snapshot_rows: u32,
    pub total_rows: u32,
    pub truncated_history: bool,
}

#[derive(Debug, Clone)]
pub enum WsPtyEvent {
    Chunk(PtyLiveChunk),
    Sync(WsPtySyncMeta),
}

pub enum WsPtyStream {
    Local(broadcast::Receiver<PtyLiveChunk>),
    Multiplexed(broadcast::Receiver<WsPtyEvent>),
}

pub struct WsPtySubscription {
    pub initial_sync: Option<WsPtySyncMeta>,
    pub initial_bytes: Bytes,
    pub stream: WsPtyStream,
    pub guard: Option<Box<dyn Any + Send + Sync>>,
}

pub trait WsSessionBackend: Send + Sync + 'static {
    fn subscribe_events(&self) -> broadcast::Receiver<WsServerEvent>;

    fn subscribe_pty(
        &self,
        session_id: Uuid,
        from_offset: Option<u64>,
        max_rows: Option<u32>,
    ) -> WsBoxFuture<'_, Result<WsPtySubscription, WsPtyError>>;

    fn snapshot_pty(
        &self,
        session_id: Uuid,
    ) -> WsBoxFuture<'_, Result<(WsPtySyncMeta, Bytes), WsPtyError>>;

    fn write_pty(
        &self,
        session_id: Uuid,
        raw_frame: Bytes,
        payload: Bytes,
        err_tx: mpsc::Sender<Frame>,
    ) -> WsBoxFuture<'_, Result<(), WsPtyError>>;

    fn resize_pty(
        &self,
        session_id: Uuid,
        cols: u16,
        rows: u16,
        raw_frame: Bytes,
        err_tx: mpsc::Sender<Frame>,
    ) -> WsBoxFuture<'_, Result<(), WsPtyError>>;
}

pub fn encode_pty_output_frame(session_id: Uuid, chunk: &[u8]) -> Bytes {
    let mut buf = BytesMut::with_capacity(1 + 16 + chunk.len());
    buf.put_u8(FRAME_PTY_OUTPUT);
    buf.put_slice(session_id.as_bytes());
    buf.put_slice(chunk);
    buf.freeze()
}

pub fn emit_pty_input_error(
    ctrl_tx: &mpsc::Sender<Frame>,
    uuid: Uuid,
    code: &str,
    message: String,
) {
    let evt = WsServerEvent::PtyInputError {
        session_id: uuid.to_string(),
        code: code.to_string(),
        message,
    };
    if let Ok(txt) = serde_json::to_string(&evt) {
        let _ = ctrl_tx.try_send(Frame::text(txt));
    }
}

struct SessionCreditState {
    credits: AtomicUsize,
    notify: Notify,
    closed: AtomicBool,
}

impl SessionCreditState {
    fn new() -> Self {
        Self {
            credits: AtomicUsize::new(INITIAL_SESSION_CREDITS),
            notify: Notify::new(),
            closed: AtomicBool::new(false),
        }
    }

    fn available(&self) -> usize {
        self.credits.load(Ordering::Acquire)
    }

    fn consume(&self, len: usize) {
        let _ = self
            .credits
            .fetch_update(Ordering::AcqRel, Ordering::Acquire, |cur| {
                Some(cur.saturating_sub(len))
            });
    }

    fn ack(&self, consumed_bytes: u32) {
        let add = consumed_bytes as usize;
        if add == 0 {
            return;
        }
        let _ = self
            .credits
            .fetch_update(Ordering::AcqRel, Ordering::Acquire, |cur| {
                Some(cur.saturating_add(add).min(MAX_SESSION_CREDITS))
            });
        self.notify.notify_waiters();
    }

    fn close(&self) {
        self.closed.store(true, Ordering::Release);
        self.notify.notify_waiters();
    }

    fn reset(&self) {
        self.credits
            .store(INITIAL_SESSION_CREDITS, Ordering::Release);
        self.notify.notify_waiters();
    }

    fn is_closed(&self) -> bool {
        self.closed.load(Ordering::Acquire)
    }
}

struct SessionResizeState {
    seq: AtomicU64,
    notify: Notify,
}

impl SessionResizeState {
    fn new() -> Self {
        Self {
            seq: AtomicU64::new(0),
            notify: Notify::new(),
        }
    }

    fn mark_resize(&self) {
        self.seq.fetch_add(1, Ordering::Release);
        self.notify.notify_waiters();
    }

    fn seq(&self) -> u64 {
        self.seq.load(Ordering::Acquire)
    }
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
struct ResizeEscapeScan {
    saw_ed_scrollback: bool,
    saw_ed_screen: bool,
    saw_ed_below: bool,
    saw_sync_start: bool,
    saw_sync_end: bool,
    saw_cursor_hide: bool,
    saw_cursor_show: bool,
}

#[derive(Debug, Default)]
struct ResizeEscapeTracker {
    tail: [u8; 7],
    tail_len: usize,
    in_sync_output: bool,
    cursor_hidden: bool,
}

impl ResizeEscapeTracker {
    fn reset_tail(&mut self) {
        self.tail_len = 0;
    }

    fn suffix_matches(&self, chunk: &[u8], pos: usize, pat: &[u8]) -> bool {
        let from_chunk = pos + 1;
        if from_chunk >= pat.len() {
            return &chunk[from_chunk - pat.len()..=pos] == pat;
        }
        let need_from_tail = pat.len() - from_chunk;
        if self.tail_len < need_from_tail {
            return false;
        }
        let tail_start = self.tail_len - need_from_tail;
        self.tail[tail_start..self.tail_len] == pat[..need_from_tail]
            && chunk[..=pos] == pat[need_from_tail..]
    }

    fn scan_chunk(&mut self, chunk: &[u8]) -> ResizeEscapeScan {
        let mut scan = ResizeEscapeScan::default();
        for (pos, &byte) in chunk.iter().enumerate() {
            match byte {
                b'J' => {
                    if self.suffix_matches(chunk, pos, b"\x1b[3J") {
                        scan.saw_ed_scrollback = true;
                    } else if self.suffix_matches(chunk, pos, b"\x1b[2J") {
                        scan.saw_ed_screen = true;
                    } else if self.suffix_matches(chunk, pos, b"\x1b[0J")
                        || self.suffix_matches(chunk, pos, b"\x1b[J")
                    {
                        scan.saw_ed_below = true;
                    }
                }
                b'h' => {
                    if self.suffix_matches(chunk, pos, b"\x1b[?2026h") {
                        scan.saw_sync_start = true;
                        self.in_sync_output = true;
                    } else if self.suffix_matches(chunk, pos, b"\x1b[?25h") {
                        scan.saw_cursor_show = true;
                        self.cursor_hidden = false;
                    }
                }
                b'l' => {
                    if self.suffix_matches(chunk, pos, b"\x1b[?2026l") {
                        scan.saw_sync_end = true;
                        self.in_sync_output = false;
                    } else if self.suffix_matches(chunk, pos, b"\x1b[?25l") {
                        scan.saw_cursor_hide = true;
                        self.cursor_hidden = true;
                    }
                }
                _ => {}
            }
        }

        if chunk.len() >= 7 {
            self.tail.copy_from_slice(&chunk[chunk.len() - 7..]);
            self.tail_len = 7;
        } else if !chunk.is_empty() {
            let keep = self.tail_len.min(7 - chunk.len());
            if keep > 0 {
                let start = self.tail_len - keep;
                self.tail.copy_within(start..self.tail_len, 0);
            }
            self.tail[keep..keep + chunk.len()].copy_from_slice(chunk);
            self.tail_len = keep + chunk.len();
        }
        scan
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum PrebufferHold {
    /// Short sync-output (`?2026h`..`?2026l`) or `ED 2` repaint; flush immediately on `?2026l`
    /// or after `RESIZE_PREBUFFER_TIMEOUT` (`25ms`).
    SyncOrShort,
    /// `ED 0` (`\x1b[J`) arrived without `?25l`; hold briefly (`45ms`) in case a `?25l` wipe frame
    /// or full redraw immediately follows (observed as Stage 0 on `agy`).
    EdBelowShort,
    /// `ED 0`/`ED 2` arrived while `?25l` hid the cursor; hold up to `1500ms` until `?25h` restores
    /// the cursor or a `3J`/large burst escalates into snapshot absorption.
    UntilCursorShow,
}

enum ResizeAbsorbMode {
    Idle,
    Watching {
        until: tokio::time::Instant,
        cumulative_bytes: usize,
    },
    Prebuffering {
        watch_until: tokio::time::Instant,
        flush_at: tokio::time::Instant,
        hold: PrebufferHold,
        cumulative_bytes: usize,
        chunks: Vec<PtyLiveChunk>,
    },
    Absorbing {
        quiet_at: tokio::time::Instant,
        max_at: tokio::time::Instant,
    },
}

struct SubscribedSessionHandle {
    task: JoinHandle<()>,
    credit: Arc<SessionCreditState>,
    resize: Arc<SessionResizeState>,
}

#[derive(Clone)]
struct OutboundLanes {
    ctrl_tx: mpsc::Sender<Frame>,
    focused_pty_tx: mpsc::Sender<Frame>,
    bg_pty_tx: mpsc::Sender<Frame>,
    focused_session: Arc<RwLock<Option<Uuid>>>,
}

impl OutboundLanes {
    async fn send_pty_frame(&self, uuid: Uuid, frame: Frame) -> Result<(), ()> {
        let is_focused = self
            .focused_session
            .read()
            .expect("focused session rwlock")
            .is_some_and(|f| f == uuid);
        if is_focused {
            self.focused_pty_tx.send(frame).await.map_err(|_| ())
        } else {
            self.bg_pty_tx.send(frame).await.map_err(|_| ())
        }
    }

    async fn send_ctrl_event(&self, evt: &WsServerEvent) -> Result<(), ()> {
        let Ok(txt) = serde_json::to_string(evt) else {
            return Ok(());
        };
        self.ctrl_tx.send(Frame::text(txt)).await.map_err(|_| ())
    }
}

pub async fn serve_ws<S, B>(socket: WebSocket<S>, backend: Arc<B>)
where
    S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin + Send + 'static,
    B: WsSessionBackend,
{
    let (mut ws_sink, mut ws_stream) = socket.split();
    let (ctrl_tx, mut ctrl_rx) = mpsc::channel::<Frame>(128);
    let (focused_pty_tx, mut focused_pty_rx) = mpsc::channel::<Frame>(64);
    let (bg_pty_tx, mut bg_pty_rx) = mpsc::channel::<Frame>(64);
    let focused_session = Arc::new(RwLock::new(None));

    // Subscribe before emitting Hello so no broadcast event slips into the gap between handshake and catch-up.
    let mut events_rx = backend.subscribe_events();

    let hello = WsServerEvent::Hello {
        version: env!("CARGO_PKG_VERSION").into(),
        protocol_version: PROTOCOL_VERSION,
    };
    if let Ok(text) = serde_json::to_string(&hello)
        && ws_sink.send(Frame::text(text)).await.is_err()
    {
        return;
    }

    let writer = tokio::spawn(async move {
        loop {
            let frame = tokio::select! {
                biased;
                res = ctrl_rx.recv() => match res {
                    Some(f) => f,
                    None => break,
                },
                res = focused_pty_rx.recv() => match res {
                    Some(f) => f,
                    None => continue,
                },
                res = bg_pty_rx.recv() => match res {
                    Some(f) => f,
                    None => continue,
                },
            };
            if ws_sink.send(frame).await.is_err() {
                break;
            }
        }
    });

    let event_tx = ctrl_tx.clone();
    let event_forwarder = tokio::spawn(async move {
        loop {
            match events_rx.recv().await {
                Ok(evt) => {
                    if let Ok(text) = serde_json::to_string(&evt)
                        && event_tx.send(Frame::text(text)).await.is_err()
                    {
                        break;
                    }
                }
                Err(broadcast::error::RecvError::Lagged(skipped)) => {
                    tracing::warn!(
                        skipped,
                        "WS event broadcast lagged; instructing client to resync"
                    );
                    if let Ok(text) = serde_json::to_string(&WsServerEvent::ResyncRequired)
                        && event_tx.send(Frame::text(text)).await.is_err()
                    {
                        break;
                    }
                }
                Err(broadcast::error::RecvError::Closed) => break,
            }
        }
    });

    let lanes = OutboundLanes {
        ctrl_tx: ctrl_tx.clone(),
        focused_pty_tx,
        bg_pty_tx,
        focused_session: Arc::clone(&focused_session),
    };

    let mut subscriptions: HashMap<Uuid, SubscribedSessionHandle> = HashMap::new();

    while let Some(frame) = ws_stream.next().await {
        match frame.opcode() {
            OpCode::Text => {
                let Ok(text) = std::str::from_utf8(frame.payload()) else {
                    continue;
                };
                if let Ok(cmd) = serde_json::from_str::<WsClientEvent>(text) {
                    match cmd {
                        WsClientEvent::Ping { timestamp_ms } => {
                            if let Ok(pong) =
                                serde_json::to_string(&WsServerEvent::Pong { timestamp_ms })
                                && ctrl_tx.send(Frame::text(pong)).await.is_err()
                            {
                                break;
                            }
                        }
                        WsClientEvent::FocusSession { session_id } => {
                            let parsed = session_id
                                .as_deref()
                                .and_then(|s| Uuid::parse_str(s.trim()).ok());
                            *focused_session.write().expect("focused session rwlock") = parsed;
                        }
                        WsClientEvent::PtyAck {
                            session_id,
                            consumed_bytes,
                        } => {
                            if let Ok(uuid) = Uuid::parse_str(&session_id)
                                && let Some(handle) = subscriptions.get(&uuid)
                            {
                                handle.credit.ack(consumed_bytes);
                            }
                        }
                        WsClientEvent::SubscribeSession {
                            session_id,
                            from_offset,
                            max_rows,
                        } => {
                            let Ok(uuid) = Uuid::parse_str(&session_id) else {
                                continue;
                            };
                            if let Some(prev) = subscriptions.remove(&uuid) {
                                prev.credit.close();
                                prev.task.abort();
                            }

                            let credit = Arc::new(SessionCreditState::new());
                            let resize = Arc::new(SessionResizeState::new());
                            let sub_credit = Arc::clone(&credit);
                            let sub_resize = Arc::clone(&resize);
                            let sub_lanes = lanes.clone();
                            let sub_backend = Arc::clone(&backend);
                            let handle = tokio::spawn(async move {
                                let res = tokio::time::timeout(
                                    Duration::from_secs(5),
                                    sub_backend.subscribe_pty(uuid, from_offset, max_rows),
                                )
                                .await;
                                let sub = match res {
                                    Ok(Ok(sub)) => sub,
                                    Ok(Err(WsPtyError::NotFound)) => return,
                                    Ok(Err(err)) => {
                                        emit_pty_input_error(
                                            &sub_lanes.ctrl_tx,
                                            uuid,
                                            err.code(),
                                            err.message(),
                                        );
                                        return;
                                    }
                                    Err(_) => {
                                        emit_pty_input_error(
                                            &sub_lanes.ctrl_tx,
                                            uuid,
                                            "subscribe_timeout",
                                            "Timed out subscribing to PTY session".to_string(),
                                        );
                                        return;
                                    }
                                };
                                run_session_stream(
                                    sub_backend,
                                    uuid,
                                    sub,
                                    sub_lanes,
                                    sub_credit,
                                    sub_resize,
                                )
                                .await;
                            });
                            subscriptions.insert(
                                uuid,
                                SubscribedSessionHandle {
                                    task: handle,
                                    credit,
                                    resize,
                                },
                            );
                        }
                        WsClientEvent::UnsubscribeSession { session_id } => {
                            if let Ok(uuid) = Uuid::parse_str(&session_id)
                                && let Some(prev) = subscriptions.remove(&uuid)
                            {
                                prev.credit.close();
                                prev.task.abort();
                            }
                        }
                    }
                }
            }
            OpCode::Binary => {
                let bin = frame.into_payload();
                if bin.len() < 17 {
                    continue;
                }
                let frame_type = bin[0];
                let Ok(uuid) = Uuid::from_slice(&bin[1..17]) else {
                    continue;
                };
                let payload = bin.slice(17..);
                match frame_type {
                    FRAME_PTY_INPUT => {
                        if let Err(err) =
                            backend.write_pty(uuid, bin, payload, ctrl_tx.clone()).await
                        {
                            tracing::warn!(session_id = %uuid, msg = %err.message(), "PTY input rejected");
                            emit_pty_input_error(&ctrl_tx, uuid, err.code(), err.message());
                        }
                    }
                    FRAME_PTY_RESIZE if payload.len() >= 4 => {
                        let cols = u16::from_be_bytes([payload[0], payload[1]]);
                        let rows = u16::from_be_bytes([payload[2], payload[3]]);
                        if let Some(handle) = subscriptions.get(&uuid) {
                            handle.resize.mark_resize();
                        }
                        if let Err(err) = backend
                            .resize_pty(uuid, cols, rows, bin, ctrl_tx.clone())
                            .await
                        {
                            tracing::debug!(session_id = %uuid, msg = %err.message(), "PTY resize failed");
                        }
                    }
                    _ => {}
                }
            }
            OpCode::Ping => {
                let _ = ctrl_tx.try_send(Frame::pong(frame.into_payload()));
            }
            OpCode::Pong => {}
            OpCode::Close => break,
            OpCode::Continuation => {}
        }
    }

    for (_, sub) in subscriptions.drain() {
        sub.credit.close();
        sub.task.abort();
    }
    event_forwarder.abort();
    drop(ctrl_tx);
    drop(lanes);
    writer.abort();
}

async fn emit_pty_sync_event(
    lanes: &OutboundLanes,
    uuid: Uuid,
    meta: WsPtySyncMeta,
) -> Result<(), ()> {
    lanes
        .send_ctrl_event(&WsServerEvent::PtySync {
            session_id: uuid.to_string(),
            kind: meta.kind,
            start_offset: meta.start_offset,
            end_offset: meta.end_offset,
            reset: meta.reset,
            cols: meta.cols,
            rows: meta.rows,
            snapshot_bytes: meta.snapshot_bytes,
            snapshot_rows: meta.snapshot_rows,
            total_rows: meta.total_rows,
            truncated_history: meta.truncated_history,
        })
        .await
}

struct CreditPauseBuffer {
    paused_bytes: usize,
    needs_snapshot_catchup: bool,
    chunks: Vec<PtyLiveChunk>,
}

async fn wait_for_resume_credits(
    stream: &mut WsPtyStream,
    credit: &SessionCreditState,
    min_credits: usize,
    pause: &mut CreditPauseBuffer,
) -> bool {
    loop {
        if credit.is_closed() {
            return false;
        }
        if credit.available() >= min_credits {
            return true;
        }
        let notified = credit.notify.notified();
        tokio::pin!(notified);
        notified.as_mut().enable();
        if credit.available() >= min_credits {
            return true;
        }
        tokio::select! {
            () = &mut notified => {
                continue;
            }
            ev = recv_stream_event(stream) => {
                match ev {
                    Ok(WsPtyEvent::Chunk(chunk)) => {
                        if !pause.needs_snapshot_catchup {
                            pause.paused_bytes = pause.paused_bytes.saturating_add(chunk.bytes.len());
                            if pause.paused_bytes > SLOW_CLIENT_CATCHUP_BYTES {
                                pause.needs_snapshot_catchup = true;
                                pause.chunks.clear();
                            } else {
                                pause.chunks.push(chunk);
                            }
                        }
                    }
                    Ok(WsPtyEvent::Sync(meta)) => {
                        if meta.kind == PtySyncKind::Snapshot {
                            pause.needs_snapshot_catchup = true;
                            pause.chunks.clear();
                        }
                    }
                    Err(broadcast::error::RecvError::Lagged(_)) => {
                        pause.needs_snapshot_catchup = true;
                        pause.chunks.clear();
                    }
                    Err(broadcast::error::RecvError::Closed) => return false,
                }
            }
        }
    }
}

async fn send_snapshot_bytes(
    uuid: Uuid,
    bytes: &Bytes,
    chunk_size: usize,
    lanes: &OutboundLanes,
) -> Result<(), ()> {
    if bytes.is_empty() {
        return Ok(());
    }
    let mut pos = 0usize;
    while pos < bytes.len() {
        let end = (pos + chunk_size).min(bytes.len());
        let frame = Frame::binary(encode_pty_output_frame(uuid, &bytes[pos..end]));
        lanes.send_pty_frame(uuid, frame).await?;
        pos = end;
    }
    Ok(())
}

async fn send_bytes_credit_paced(
    uuid: Uuid,
    bytes: &Bytes,
    chunk_size: usize,
    stream: &mut WsPtyStream,
    lanes: &OutboundLanes,
    credit: &SessionCreditState,
    pause: &mut CreditPauseBuffer,
) -> Result<(), ()> {
    if bytes.is_empty() {
        return Ok(());
    }
    let mut pos = 0usize;
    while pos < bytes.len() {
        if credit.available() == 0
            && !wait_for_resume_credits(stream, credit, RESUME_SESSION_CREDITS, pause).await
        {
            return Err(());
        }
        let end = (pos + chunk_size).min(bytes.len());
        let slice = &bytes[pos..end];
        credit.consume(slice.len());
        let frame = Frame::binary(encode_pty_output_frame(uuid, slice));
        lanes.send_pty_frame(uuid, frame).await?;
        pos = end;
    }
    Ok(())
}

async fn send_live_chunk(
    uuid: Uuid,
    chunk: PtyLiveChunk,
    synced_offset: &mut u64,
    deferred_snapshot_bytes: &mut u64,
    stream: &mut WsPtyStream,
    lanes: &OutboundLanes,
    credit: &SessionCreditState,
) -> Result<bool, ()> {
    let payload = if *deferred_snapshot_bytes > 0 {
        let len = chunk.bytes.len() as u64;
        if len <= *deferred_snapshot_bytes {
            *deferred_snapshot_bytes -= len;
            send_snapshot_bytes(uuid, &chunk.bytes, SNAPSHOT_CHUNK_SIZE, lanes).await?;
            *synced_offset = (*synced_offset).max(chunk.end_offset);
            return Ok(false);
        }
        let snap_part = *deferred_snapshot_bytes as usize;
        *deferred_snapshot_bytes = 0;
        send_snapshot_bytes(
            uuid,
            &chunk.bytes.slice(..snap_part),
            SNAPSHOT_CHUNK_SIZE,
            lanes,
        )
        .await?;
        chunk.bytes.slice(snap_part..)
    } else if chunk.end_offset <= *synced_offset {
        return Ok(false);
    } else if chunk.start_offset < *synced_offset {
        let skip = (*synced_offset - chunk.start_offset) as usize;
        chunk.bytes.slice(skip..)
    } else {
        chunk.bytes
    };

    if payload.is_empty() {
        *synced_offset = (*synced_offset).max(chunk.end_offset);
        return Ok(false);
    }

    if credit.available() == 0 {
        let paused_bytes = payload.len();
        let needs_snapshot_catchup = paused_bytes > SLOW_CLIENT_CATCHUP_BYTES;
        let chunks = if needs_snapshot_catchup {
            Vec::new()
        } else {
            vec![PtyLiveChunk {
                start_offset: chunk.start_offset,
                end_offset: chunk.end_offset,
                bytes: payload,
            }]
        };
        let mut pause = CreditPauseBuffer {
            paused_bytes,
            needs_snapshot_catchup,
            chunks,
        };
        if !wait_for_resume_credits(stream, credit, RESUME_SESSION_CREDITS, &mut pause).await {
            return Err(());
        }
        if pause.needs_snapshot_catchup {
            return Ok(true);
        }
        for p in pause.chunks {
            if p.end_offset <= *synced_offset && *deferred_snapshot_bytes == 0 {
                continue;
            }
            let slice = if *deferred_snapshot_bytes > 0 {
                *deferred_snapshot_bytes =
                    deferred_snapshot_bytes.saturating_sub(p.bytes.len() as u64);
                p.bytes
            } else if p.start_offset < *synced_offset {
                let skip = (*synced_offset - p.start_offset) as usize;
                p.bytes.slice(skip..)
            } else {
                p.bytes
            };
            if slice.is_empty() {
                *synced_offset = (*synced_offset).max(p.end_offset);
                continue;
            }
            if slice.len() > SNAPSHOT_CHUNK_SIZE {
                let mut tmp_pause = CreditPauseBuffer {
                    paused_bytes: 0,
                    needs_snapshot_catchup: false,
                    chunks: Vec::new(),
                };
                send_bytes_credit_paced(
                    uuid,
                    &slice,
                    SNAPSHOT_CHUNK_SIZE,
                    stream,
                    lanes,
                    credit,
                    &mut tmp_pause,
                )
                .await?;
            } else {
                credit.consume(slice.len());
                lanes
                    .send_pty_frame(uuid, Frame::binary(encode_pty_output_frame(uuid, &slice)))
                    .await?;
            }
            *synced_offset = (*synced_offset).max(p.end_offset);
        }
        return Ok(false);
    }

    credit.consume(payload.len());
    lanes
        .send_pty_frame(uuid, Frame::binary(encode_pty_output_frame(uuid, &payload)))
        .await?;
    *synced_offset = (*synced_offset).max(chunk.end_offset);
    Ok(false)
}

async fn perform_snapshot_catchup<B: WsSessionBackend>(
    backend: &B,
    uuid: Uuid,
    stream: &mut WsPtyStream,
    lanes: &OutboundLanes,
    credit: &SessionCreditState,
    synced_offset: &mut u64,
    deferred_snapshot_bytes: &mut u64,
) -> Result<(), ()> {
    // Re-subscribe live stream or fetch fresh VT snapshot without blocking the PTY fd.
    if let Ok((meta, snap_bytes)) = backend.snapshot_pty(uuid).await {
        if emit_pty_sync_event(lanes, uuid, meta).await.is_err() {
            return Err(());
        }
        send_snapshot_bytes(uuid, &snap_bytes, SNAPSHOT_CHUNK_SIZE, lanes).await?;
        credit.reset();
        *synced_offset = meta.end_offset;
        *deferred_snapshot_bytes = 0;
        return Ok(());
    }

    let Ok(resync) = backend.subscribe_pty(uuid, None, None).await else {
        return Err(());
    };
    *stream = resync.stream;
    if let Some(meta) = resync.initial_sync {
        if emit_pty_sync_event(lanes, uuid, meta).await.is_err() {
            return Err(());
        }
        if meta.kind == PtySyncKind::Snapshot {
            send_snapshot_bytes(uuid, &resync.initial_bytes, SNAPSHOT_CHUNK_SIZE, lanes).await?;
            credit.reset();
        } else {
            let mut pause = CreditPauseBuffer {
                paused_bytes: 0,
                needs_snapshot_catchup: false,
                chunks: Vec::new(),
            };
            send_bytes_credit_paced(
                uuid,
                &resync.initial_bytes,
                SNAPSHOT_CHUNK_SIZE,
                stream,
                lanes,
                credit,
                &mut pause,
            )
            .await?;
        }
        *synced_offset = meta.end_offset;
        *deferred_snapshot_bytes = if resync.initial_bytes.is_empty() && meta.snapshot_bytes > 0 {
            meta.snapshot_bytes
        } else {
            0
        };
    }
    Ok(())
}

async fn flush_prebuffered_chunks(
    chunks: Vec<PtyLiveChunk>,
    uuid: Uuid,
    synced_offset: &mut u64,
    deferred_snapshot_bytes: &mut u64,
    stream: &mut WsPtyStream,
    lanes: &OutboundLanes,
    credit: &SessionCreditState,
) -> Result<bool, ()> {
    for chunk in chunks {
        if send_live_chunk(
            uuid,
            chunk,
            synced_offset,
            deferred_snapshot_bytes,
            stream,
            lanes,
            credit,
        )
        .await?
        {
            return Ok(true);
        }
    }
    Ok(false)
}

fn sync_resize_state(
    is_local: bool,
    resize: &SessionResizeState,
    last_seen_resize_seq: &mut u64,
    absorb_mode: &mut ResizeAbsorbMode,
    tracker: &mut ResizeEscapeTracker,
) {
    if !is_local {
        return;
    }
    let current = resize.seq();
    if current == *last_seen_resize_seq {
        return;
    }
    *last_seen_resize_seq = current;
    let now = tokio::time::Instant::now();
    match absorb_mode {
        ResizeAbsorbMode::Idle => {
            *tracker = ResizeEscapeTracker::default();
            *absorb_mode = ResizeAbsorbMode::Watching {
                until: now + RESIZE_WATCH_WINDOW,
                cumulative_bytes: 0,
            };
        }
        ResizeAbsorbMode::Watching {
            until,
            cumulative_bytes,
        } => {
            tracker.reset_tail();
            *until = now + RESIZE_WATCH_WINDOW;
            *cumulative_bytes = 0;
        }
        ResizeAbsorbMode::Prebuffering { watch_until, .. } => {
            tracker.reset_tail();
            *watch_until = now + RESIZE_WATCH_WINDOW;
        }
        ResizeAbsorbMode::Absorbing { quiet_at, max_at } => {
            tracker.reset_tail();
            *quiet_at = now + RESIZE_ABSORB_QUIET_DEFAULT;
            *max_at = now + RESIZE_ABSORB_MAX_DURATION;
        }
    }
}

async fn run_session_stream<B: WsSessionBackend>(
    backend: Arc<B>,
    uuid: Uuid,
    mut sub: WsPtySubscription,
    lanes: OutboundLanes,
    credit: Arc<SessionCreditState>,
    resize: Arc<SessionResizeState>,
) {
    let _guard = sub.guard.take();
    let is_local = matches!(sub.stream, WsPtyStream::Local(_));
    let mut synced_offset: u64 = 0;
    let mut deferred_snapshot_bytes: u64 = 0;

    if let Some(meta) = sub.initial_sync {
        if emit_pty_sync_event(&lanes, uuid, meta).await.is_err() {
            return;
        }
        let mut pause = CreditPauseBuffer {
            paused_bytes: 0,
            needs_snapshot_catchup: false,
            chunks: Vec::new(),
        };
        let init_res = if meta.kind == PtySyncKind::Snapshot {
            send_snapshot_bytes(uuid, &sub.initial_bytes, SNAPSHOT_CHUNK_SIZE, &lanes).await
        } else {
            send_bytes_credit_paced(
                uuid,
                &sub.initial_bytes,
                SNAPSHOT_CHUNK_SIZE,
                &mut sub.stream,
                &lanes,
                &credit,
                &mut pause,
            )
            .await
        };
        if init_res.is_err() {
            return;
        }
        synced_offset = meta.end_offset;
        deferred_snapshot_bytes = if sub.initial_bytes.is_empty() && meta.snapshot_bytes > 0 {
            meta.snapshot_bytes
        } else {
            0
        };
        if pause.needs_snapshot_catchup
            && perform_snapshot_catchup(
                backend.as_ref(),
                uuid,
                &mut sub.stream,
                &lanes,
                &credit,
                &mut synced_offset,
                &mut deferred_snapshot_bytes,
            )
            .await
            .is_err()
        {
            return;
        }
    }

    let mut deferred_sync: Option<WsPtySyncMeta> = None;
    let mut last_seen_resize_seq: u64 = 0;
    let mut absorb_mode = ResizeAbsorbMode::Idle;
    let mut resize_tracker = ResizeEscapeTracker::default();

    enum StreamSelect {
        Resized,
        Deadline,
        Event(Result<WsPtyEvent, broadcast::error::RecvError>),
    }

    loop {
        if credit.is_closed() {
            break;
        }
        sync_resize_state(
            is_local,
            &resize,
            &mut last_seen_resize_seq,
            &mut absorb_mode,
            &mut resize_tracker,
        );
        let next_deadline = match &absorb_mode {
            ResizeAbsorbMode::Idle | ResizeAbsorbMode::Watching { .. } => None,
            ResizeAbsorbMode::Prebuffering { flush_at, .. } => Some(*flush_at),
            ResizeAbsorbMode::Absorbing { quiet_at, max_at } => Some((*quiet_at).min(*max_at)),
        };

        let resize_notified = resize.notify.notified();
        tokio::pin!(resize_notified);
        resize_notified.as_mut().enable();
        if is_local && resize.seq() != last_seen_resize_seq {
            continue;
        }

        let selected = tokio::select! {
            () = &mut resize_notified, if is_local => StreamSelect::Resized,
            () = async {
                if let Some(dl) = next_deadline {
                    tokio::time::sleep_until(dl).await;
                } else {
                    std::future::pending::<()>().await;
                }
            }, if next_deadline.is_some() => StreamSelect::Deadline,
            ev = recv_stream_event(&mut sub.stream) => StreamSelect::Event(ev),
        };

        match selected {
            StreamSelect::Resized => continue,
            StreamSelect::Deadline => {
                match std::mem::replace(&mut absorb_mode, ResizeAbsorbMode::Idle) {
                    ResizeAbsorbMode::Prebuffering {
                        watch_until,
                        cumulative_bytes,
                        chunks,
                        ..
                    } => {
                        match flush_prebuffered_chunks(
                            chunks,
                            uuid,
                            &mut synced_offset,
                            &mut deferred_snapshot_bytes,
                            &mut sub.stream,
                            &lanes,
                            &credit,
                        )
                        .await
                        {
                            Ok(true) => {
                                if perform_snapshot_catchup(
                                    backend.as_ref(),
                                    uuid,
                                    &mut sub.stream,
                                    &lanes,
                                    &credit,
                                    &mut synced_offset,
                                    &mut deferred_snapshot_bytes,
                                )
                                .await
                                .is_err()
                                {
                                    break;
                                }
                            }
                            Ok(false) => {
                                if tokio::time::Instant::now() < watch_until {
                                    absorb_mode = ResizeAbsorbMode::Watching {
                                        until: watch_until,
                                        cumulative_bytes,
                                    };
                                }
                            }
                            Err(()) => break,
                        }
                    }
                    ResizeAbsorbMode::Absorbing { .. } => {
                        if perform_snapshot_catchup(
                            backend.as_ref(),
                            uuid,
                            &mut sub.stream,
                            &lanes,
                            &credit,
                            &mut synced_offset,
                            &mut deferred_snapshot_bytes,
                        )
                        .await
                        .is_err()
                        {
                            break;
                        }
                    }
                    ResizeAbsorbMode::Idle | ResizeAbsorbMode::Watching { .. } => {}
                }
                continue;
            }
            StreamSelect::Event(next) => match next {
                Ok(WsPtyEvent::Sync(meta)) => {
                    if deferred_sync.is_some()
                        || sub.initial_sync.is_none()
                        || meta.kind == PtySyncKind::Snapshot
                    {
                        if meta.kind == PtySyncKind::Snapshot || sub.initial_sync.is_none() {
                            if emit_pty_sync_event(&lanes, uuid, meta).await.is_err() {
                                break;
                            }
                            if meta.kind == PtySyncKind::Snapshot {
                                credit.reset();
                            }
                            synced_offset = if meta.kind == PtySyncKind::Snapshot {
                                meta.end_offset
                            } else {
                                meta.start_offset
                            };
                            deferred_snapshot_bytes = meta.snapshot_bytes;
                            sub.initial_sync = Some(meta);
                            deferred_sync = None;
                        } else {
                            deferred_sync = Some(meta);
                        }
                    } else if meta.end_offset > synced_offset {
                        synced_offset = meta.start_offset;
                    }
                }
                Ok(WsPtyEvent::Chunk(chunk)) => {
                    if let Some(meta) = deferred_sync.take() {
                        if emit_pty_sync_event(&lanes, uuid, meta).await.is_err() {
                            break;
                        }
                        if meta.kind == PtySyncKind::Snapshot {
                            credit.reset();
                        }
                        synced_offset = meta.start_offset;
                        deferred_snapshot_bytes = meta.snapshot_bytes;
                        sub.initial_sync = Some(meta);
                    }

                    sync_resize_state(
                        is_local,
                        &resize,
                        &mut last_seen_resize_seq,
                        &mut absorb_mode,
                        &mut resize_tracker,
                    );

                    let now = tokio::time::Instant::now();
                    if !matches!(absorb_mode, ResizeAbsorbMode::Idle) {
                        if deferred_snapshot_bytes == 0 && chunk.end_offset <= synced_offset {
                            continue;
                        }
                        let scan_bytes: &[u8] =
                            if deferred_snapshot_bytes == 0 && chunk.start_offset < synced_offset {
                                let skip = (synced_offset - chunk.start_offset) as usize;
                                &chunk.bytes[skip..]
                            } else {
                                &chunk.bytes
                            };

                        match &mut absorb_mode {
                            ResizeAbsorbMode::Idle => {}
                            ResizeAbsorbMode::Watching {
                                until,
                                cumulative_bytes,
                            } => {
                                if now >= *until {
                                    absorb_mode = ResizeAbsorbMode::Idle;
                                } else {
                                    let scan = resize_tracker.scan_chunk(scan_bytes);
                                    let new_cum = cumulative_bytes.saturating_add(scan_bytes.len());
                                    if scan.saw_ed_scrollback
                                        || new_cum > RESIZE_BURST_THRESHOLD_BYTES
                                    {
                                        let quiet = if scan.saw_sync_end
                                            && !resize_tracker.in_sync_output
                                        {
                                            RESIZE_ABSORB_QUIET_SYNC_END
                                        } else {
                                            RESIZE_ABSORB_QUIET_DEFAULT
                                        };
                                        absorb_mode = ResizeAbsorbMode::Absorbing {
                                            quiet_at: now + quiet,
                                            max_at: now + RESIZE_ABSORB_MAX_DURATION,
                                        };
                                        continue;
                                    }
                                    if (scan.saw_ed_below || scan.saw_ed_screen)
                                        && resize_tracker.cursor_hidden
                                    {
                                        absorb_mode = ResizeAbsorbMode::Prebuffering {
                                            watch_until: *until,
                                            flush_at: now + RESIZE_CURSOR_HIDDEN_PREBUFFER_TIMEOUT,
                                            hold: PrebufferHold::UntilCursorShow,
                                            cumulative_bytes: new_cum,
                                            chunks: vec![chunk],
                                        };
                                        continue;
                                    }
                                    if scan.saw_ed_below {
                                        absorb_mode = ResizeAbsorbMode::Prebuffering {
                                            watch_until: *until,
                                            flush_at: now + RESIZE_ED_BELOW_PREBUFFER_TIMEOUT,
                                            hold: PrebufferHold::EdBelowShort,
                                            cumulative_bytes: new_cum,
                                            chunks: vec![chunk],
                                        };
                                        continue;
                                    }
                                    if scan.saw_ed_screen || resize_tracker.in_sync_output {
                                        absorb_mode = ResizeAbsorbMode::Prebuffering {
                                            watch_until: *until,
                                            flush_at: now + RESIZE_PREBUFFER_TIMEOUT,
                                            hold: PrebufferHold::SyncOrShort,
                                            cumulative_bytes: new_cum,
                                            chunks: vec![chunk],
                                        };
                                        continue;
                                    }
                                    *cumulative_bytes = new_cum;
                                }
                            }
                            ResizeAbsorbMode::Prebuffering {
                                watch_until,
                                flush_at,
                                hold,
                                cumulative_bytes,
                                chunks,
                            } => {
                                let scan = resize_tracker.scan_chunk(scan_bytes);
                                let new_cum = cumulative_bytes.saturating_add(scan_bytes.len());
                                if scan.saw_ed_scrollback || new_cum > RESIZE_BURST_THRESHOLD_BYTES
                                {
                                    let quiet =
                                        if scan.saw_sync_end && !resize_tracker.in_sync_output {
                                            RESIZE_ABSORB_QUIET_SYNC_END
                                        } else {
                                            RESIZE_ABSORB_QUIET_DEFAULT
                                        };
                                    absorb_mode = ResizeAbsorbMode::Absorbing {
                                        quiet_at: now + quiet,
                                        max_at: now + RESIZE_ABSORB_MAX_DURATION,
                                    };
                                    continue;
                                }
                                if (scan.saw_ed_below || scan.saw_ed_screen)
                                    && resize_tracker.cursor_hidden
                                {
                                    *hold = PrebufferHold::UntilCursorShow;
                                    *flush_at = (*flush_at)
                                        .max(now + RESIZE_CURSOR_HIDDEN_PREBUFFER_TIMEOUT);
                                    *cumulative_bytes = new_cum;
                                    chunks.push(chunk);
                                    continue;
                                }
                                if scan.saw_ed_below && *hold == PrebufferHold::SyncOrShort {
                                    *hold = PrebufferHold::EdBelowShort;
                                    *flush_at =
                                        (*flush_at).max(now + RESIZE_ED_BELOW_PREBUFFER_TIMEOUT);
                                    *cumulative_bytes = new_cum;
                                    chunks.push(chunk);
                                    continue;
                                }
                                let ready_to_flush = match *hold {
                                    PrebufferHold::UntilCursorShow => {
                                        scan.saw_cursor_show
                                            && !resize_tracker.cursor_hidden
                                            && !resize_tracker.in_sync_output
                                    }
                                    PrebufferHold::EdBelowShort => false,
                                    PrebufferHold::SyncOrShort => {
                                        scan.saw_sync_end && !resize_tracker.in_sync_output
                                    }
                                };
                                if ready_to_flush {
                                    let watch_until = *watch_until;
                                    let mut ready = std::mem::take(chunks);
                                    ready.push(chunk);
                                    absorb_mode = if now < watch_until {
                                        ResizeAbsorbMode::Watching {
                                            until: watch_until,
                                            cumulative_bytes: new_cum,
                                        }
                                    } else {
                                        ResizeAbsorbMode::Idle
                                    };
                                    match flush_prebuffered_chunks(
                                        ready,
                                        uuid,
                                        &mut synced_offset,
                                        &mut deferred_snapshot_bytes,
                                        &mut sub.stream,
                                        &lanes,
                                        &credit,
                                    )
                                    .await
                                    {
                                        Ok(true) => {
                                            absorb_mode = ResizeAbsorbMode::Idle;
                                            if perform_snapshot_catchup(
                                                backend.as_ref(),
                                                uuid,
                                                &mut sub.stream,
                                                &lanes,
                                                &credit,
                                                &mut synced_offset,
                                                &mut deferred_snapshot_bytes,
                                            )
                                            .await
                                            .is_err()
                                            {
                                                break;
                                            }
                                        }
                                        Ok(false) => {}
                                        Err(()) => break,
                                    }
                                    continue;
                                }
                                *cumulative_bytes = new_cum;
                                chunks.push(chunk);
                                continue;
                            }
                            ResizeAbsorbMode::Absorbing { quiet_at, max_at } => {
                                let scan = resize_tracker.scan_chunk(scan_bytes);
                                if now >= *max_at {
                                    absorb_mode = ResizeAbsorbMode::Idle;
                                    if perform_snapshot_catchup(
                                        backend.as_ref(),
                                        uuid,
                                        &mut sub.stream,
                                        &lanes,
                                        &credit,
                                        &mut synced_offset,
                                        &mut deferred_snapshot_bytes,
                                    )
                                    .await
                                    .is_err()
                                    {
                                        break;
                                    }
                                } else {
                                    let quiet =
                                        if scan.saw_sync_end && !resize_tracker.in_sync_output {
                                            RESIZE_ABSORB_QUIET_SYNC_END
                                        } else {
                                            RESIZE_ABSORB_QUIET_DEFAULT
                                        };
                                    *quiet_at = (now + quiet).min(*max_at);
                                }
                                continue;
                            }
                        }
                    }

                    match send_live_chunk(
                        uuid,
                        chunk,
                        &mut synced_offset,
                        &mut deferred_snapshot_bytes,
                        &mut sub.stream,
                        &lanes,
                        &credit,
                    )
                    .await
                    {
                        Ok(true) => {
                            absorb_mode = ResizeAbsorbMode::Idle;
                            if perform_snapshot_catchup(
                                backend.as_ref(),
                                uuid,
                                &mut sub.stream,
                                &lanes,
                                &credit,
                                &mut synced_offset,
                                &mut deferred_snapshot_bytes,
                            )
                            .await
                            .is_err()
                            {
                                break;
                            }
                        }
                        Ok(false) => {}
                        Err(()) => break,
                    }
                }
                Err(broadcast::error::RecvError::Lagged(_)) => {
                    absorb_mode = ResizeAbsorbMode::Idle;
                    if perform_snapshot_catchup(
                        backend.as_ref(),
                        uuid,
                        &mut sub.stream,
                        &lanes,
                        &credit,
                        &mut synced_offset,
                        &mut deferred_snapshot_bytes,
                    )
                    .await
                    .is_err()
                    {
                        break;
                    }
                }
                Err(broadcast::error::RecvError::Closed) => break,
            },
        }
    }

    if let Some(meta) = deferred_sync {
        let _ = emit_pty_sync_event(&lanes, uuid, meta).await;
    }
}

async fn recv_stream_event(
    stream: &mut WsPtyStream,
) -> Result<WsPtyEvent, broadcast::error::RecvError> {
    match stream {
        WsPtyStream::Local(rx) => rx.recv().await.map(WsPtyEvent::Chunk),
        WsPtyStream::Multiplexed(rx) => rx.recv().await,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::node_core::NodeCore;
    use futures_util::{SinkExt, StreamExt};
    use yawc::IncomingUpgrade;

    async fn connect_test_ws(addr: std::net::SocketAddr) -> yawc::TcpWebSocket {
        WebSocket::connect(format!("ws://{addr}/ws").parse().unwrap())
            .with_options(harbor_ws_options())
            .await
            .unwrap()
    }

    #[tokio::test]
    async fn lagged_broadcast_emits_resync_required_and_keeps_streaming() {
        let (events_tx, _) = broadcast::channel::<WsServerEvent>(2);
        let core = NodeCore::new(std::env::temp_dir(), String::new(), events_tx.clone(), None);
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();

        let server_core = core.clone();
        let server_task = tokio::spawn(async move {
            let app = axum::Router::new().route(
                "/ws",
                axum::routing::get(move |ws: IncomingUpgrade| {
                    let c = server_core.clone();
                    async move {
                        let (resp, fut) = ws.upgrade(harbor_ws_options()).unwrap();
                        tokio::spawn(async move {
                            if let Ok(socket) = fut.await {
                                serve_ws(socket, Arc::new(c)).await;
                            }
                        });
                        resp
                    }
                }),
            );
            axum::serve(listener, app).await.unwrap();
        });

        let mut ws_stream = connect_test_ws(addr).await;

        let hello_frame = tokio::time::timeout(Duration::from_secs(2), ws_stream.next())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(hello_frame.opcode(), OpCode::Text);
        let hello: WsServerEvent =
            serde_json::from_str(hello_frame.as_str()).expect("valid hello JSON");
        assert!(matches!(
            hello,
            WsServerEvent::Hello {
                protocol_version: PROTOCOL_VERSION,
                ..
            }
        ));

        for idx in 0..8 {
            let _ = events_tx.send(WsServerEvent::SessionsChanged {
                project_id: format!("p-{idx}"),
            });
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
        let _ = events_tx.send(WsServerEvent::NodesChanged);

        let mut saw_resync = false;
        let mut saw_after_lag = false;
        let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
        while tokio::time::Instant::now() < deadline && !(saw_resync && saw_after_lag) {
            let Ok(Some(frame)) =
                tokio::time::timeout(Duration::from_millis(200), ws_stream.next()).await
            else {
                break;
            };
            if frame.opcode() == OpCode::Text
                && let Ok(evt) = serde_json::from_str::<WsServerEvent>(frame.as_str())
            {
                match evt {
                    WsServerEvent::ResyncRequired => saw_resync = true,
                    WsServerEvent::NodesChanged => saw_after_lag = true,
                    _ => {}
                }
            }
        }
        assert!(saw_resync, "expected ResyncRequired when broadcast lagged");
        assert!(
            saw_after_lag,
            "expected WS stream to keep forwarding events after lag"
        );

        server_task.abort();
    }

    #[tokio::test]
    async fn blocked_pty_input_returns_error_without_stalling_healthy_session_on_same_ws() {
        use crate::pty::SpawnSessionTarget;
        use harbor_protocol::WsClientEvent;

        let (events_tx, _) = broadcast::channel::<WsServerEvent>(32);
        let mut core = NodeCore::new(std::env::temp_dir(), String::new(), events_tx.clone(), None);
        core.pty = core.pty.with_writer_queue_cap(1);

        let blocked_id = Uuid::new_v4();
        let healthy_id = Uuid::new_v4();
        let spawn = |id: Uuid, command: &str, args: &[&str]| {
            core.pty
                .spawn_session(
                    SpawnSessionTarget {
                        forced_session_id: Some(id),
                        node: harbor_protocol::NodeRef::Local,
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
                        "project_id": "p-ws",
                        "command": command,
                        "args": args,
                    }))
                    .unwrap(),
                )
                .unwrap()
        };

        spawn(blocked_id, "/bin/sh", &["-c", "stty -echo; sleep 30"]);
        spawn(healthy_id, "/bin/cat", &[]);

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server_core = core.clone();
        let server_task = tokio::spawn(async move {
            let app = axum::Router::new().route(
                "/ws",
                axum::routing::get(move |ws: IncomingUpgrade| {
                    let c = server_core.clone();
                    async move {
                        let (resp, fut) = ws.upgrade(harbor_ws_options()).unwrap();
                        tokio::spawn(async move {
                            if let Ok(socket) = fut.await {
                                serve_ws(socket, Arc::new(c)).await;
                            }
                        });
                        resp
                    }
                }),
            );
            axum::serve(listener, app).await.unwrap();
        });

        let ws_stream = connect_test_ws(addr).await;
        let (mut ws_sink, mut ws_read) = ws_stream.split();
        let _ = ws_read.next().await;

        let sub = serde_json::to_string(&WsClientEvent::SubscribeSession {
            session_id: healthy_id.to_string(),
            from_offset: None,
            max_rows: None,
        })
        .unwrap();
        ws_sink.send(Frame::text(sub)).await.unwrap();

        let big_payload = vec![b'x'; 32 * 1024];
        let mut blocked_frame = Vec::with_capacity(17 + big_payload.len());
        blocked_frame.push(FRAME_PTY_INPUT);
        blocked_frame.extend_from_slice(blocked_id.as_bytes());
        blocked_frame.extend_from_slice(&big_payload);
        let blocked_bytes = Bytes::from(blocked_frame);

        for _ in 0..8 {
            ws_sink
                .send(Frame::binary(blocked_bytes.clone()))
                .await
                .unwrap();
        }

        let err_code = tokio::time::timeout(Duration::from_secs(2), async {
            while let Some(msg) = ws_read.next().await {
                if msg.opcode() == OpCode::Text
                    && let Ok(WsServerEvent::PtyInputError {
                        session_id, code, ..
                    }) = serde_json::from_str::<WsServerEvent>(msg.as_str())
                    && session_id == blocked_id.to_string()
                {
                    return code;
                }
            }
            panic!("WS closed before PtyInputError arrived");
        })
        .await
        .expect("timed out waiting for PtyInputError on saturated queue");
        assert_eq!(err_code, "queue_full");

        let mut healthy_frame = Vec::with_capacity(1 + 16 + 13);
        healthy_frame.push(FRAME_PTY_INPUT);
        healthy_frame.extend_from_slice(healthy_id.as_bytes());
        healthy_frame.extend_from_slice(b"HEALTHY_PING\n");
        ws_sink.send(Frame::binary(healthy_frame)).await.unwrap();

        let echo_ok = tokio::time::timeout(Duration::from_millis(1500), async {
            let mut acc = Vec::new();
            while let Some(msg) = ws_read.next().await {
                if msg.opcode() == OpCode::Binary {
                    let bin = msg.payload();
                    if bin.first() == Some(&FRAME_PTY_OUTPUT)
                        && bin.len() > 17
                        && bin[1..17] == *healthy_id.as_bytes()
                    {
                        acc.extend_from_slice(&bin[17..]);
                        if String::from_utf8_lossy(&acc).contains("HEALTHY_PING") {
                            return true;
                        }
                    }
                }
            }
            false
        })
        .await
        .expect("healthy session stalled behind blocked session");
        assert!(echo_ok);

        core.pty.kill_all_sessions();
        server_task.abort();
    }

    #[tokio::test]
    async fn decodes_binary_resize_frames_in_network_big_endian_order() {
        struct ResizeCaptureBackend {
            events_tx: broadcast::Sender<WsServerEvent>,
            captured: Arc<std::sync::Mutex<Vec<(Uuid, u16, u16)>>>,
            notify: Arc<Notify>,
        }
        impl WsSessionBackend for ResizeCaptureBackend {
            fn subscribe_events(&self) -> broadcast::Receiver<WsServerEvent> {
                self.events_tx.subscribe()
            }
            fn subscribe_pty(
                &self,
                _session_id: Uuid,
                _from_offset: Option<u64>,
                _max_rows: Option<u32>,
            ) -> WsBoxFuture<'_, Result<WsPtySubscription, WsPtyError>> {
                Box::pin(async { Err(WsPtyError::NotFound) })
            }
            fn snapshot_pty(
                &self,
                _session_id: Uuid,
            ) -> WsBoxFuture<'_, Result<(WsPtySyncMeta, Bytes), WsPtyError>> {
                Box::pin(async { Err(WsPtyError::NotFound) })
            }
            fn write_pty(
                &self,
                _session_id: Uuid,
                _raw_frame: Bytes,
                _payload: Bytes,
                _err_tx: mpsc::Sender<Frame>,
            ) -> WsBoxFuture<'_, Result<(), WsPtyError>> {
                Box::pin(async { Ok(()) })
            }
            fn resize_pty(
                &self,
                session_id: Uuid,
                cols: u16,
                rows: u16,
                _raw_frame: Bytes,
                _err_tx: mpsc::Sender<Frame>,
            ) -> WsBoxFuture<'_, Result<(), WsPtyError>> {
                self.captured.lock().unwrap().push((session_id, cols, rows));
                self.notify.notify_one();
                Box::pin(async { Ok(()) })
            }
        }

        let (events_tx, _) = broadcast::channel(8);
        let captured = Arc::new(std::sync::Mutex::new(Vec::new()));
        let notify = Arc::new(Notify::new());
        let backend = Arc::new(ResizeCaptureBackend {
            events_tx,
            captured: captured.clone(),
            notify: notify.clone(),
        });
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let srv = backend.clone();
        let server_task = tokio::spawn(async move {
            let app = axum::Router::new().route(
                "/ws",
                axum::routing::get(move |ws: IncomingUpgrade| {
                    let b = srv.clone();
                    async move {
                        let (resp, fut) = ws.upgrade(harbor_ws_options()).unwrap();
                        tokio::spawn(async move {
                            if let Ok(socket) = fut.await {
                                serve_ws(socket, b).await;
                            }
                        });
                        resp
                    }
                }),
            );
            axum::serve(listener, app).await.unwrap();
        });

        let mut ws_stream = connect_test_ws(addr).await;
        let _ = ws_stream.next().await;

        let sid = Uuid::new_v4();
        let mut frame = Vec::with_capacity(21);
        frame.push(FRAME_PTY_RESIZE);
        frame.extend_from_slice(sid.as_bytes());
        frame.extend_from_slice(&120u16.to_be_bytes());
        frame.extend_from_slice(&36u16.to_be_bytes());
        ws_stream.send(Frame::binary(frame)).await.unwrap();

        tokio::time::timeout(Duration::from_secs(2), notify.notified())
            .await
            .unwrap();
        assert_eq!(*captured.lock().unwrap(), vec![(sid, 120, 36)]);
        server_task.abort();
    }

    struct MockWsBackend {
        events_tx: broadcast::Sender<WsServerEvent>,
        delay: Duration,
        live_tx: broadcast::Sender<PtyLiveChunk>,
        full_buffer: std::sync::Mutex<Vec<u8>>,
        snapshot_override: std::sync::Mutex<Option<(WsPtySyncMeta, Bytes)>>,
    }

    impl MockWsBackend {
        fn new(
            events_tx: broadcast::Sender<WsServerEvent>,
            delay: Duration,
            live_tx: broadcast::Sender<PtyLiveChunk>,
            init: Vec<u8>,
        ) -> Self {
            Self {
                events_tx,
                delay,
                live_tx,
                full_buffer: std::sync::Mutex::new(init),
                snapshot_override: std::sync::Mutex::new(None),
            }
        }
    }

    impl WsSessionBackend for MockWsBackend {
        fn subscribe_events(&self) -> broadcast::Receiver<WsServerEvent> {
            self.events_tx.subscribe()
        }

        fn subscribe_pty(
            &self,
            _session_id: Uuid,
            from_offset: Option<u64>,
            _max_rows: Option<u32>,
        ) -> WsBoxFuture<'_, Result<WsPtySubscription, WsPtyError>> {
            Box::pin(async move {
                if !self.delay.is_zero() {
                    tokio::time::sleep(self.delay).await;
                }
                let rx = self.live_tx.subscribe();
                let buf = self.full_buffer.lock().unwrap();
                let end = buf.len() as u64;
                let start = from_offset.unwrap_or(0).min(end);
                let slice = Bytes::copy_from_slice(&buf[start as usize..]);
                let is_snapshot = from_offset.is_none();
                Ok(WsPtySubscription {
                    initial_sync: Some(WsPtySyncMeta {
                        kind: if is_snapshot {
                            PtySyncKind::Snapshot
                        } else {
                            PtySyncKind::Delta
                        },
                        start_offset: if is_snapshot { end } else { start },
                        end_offset: end,
                        reset: is_snapshot,
                        cols: 80,
                        rows: 24,
                        snapshot_bytes: if is_snapshot { slice.len() as u64 } else { 0 },
                        snapshot_rows: 24,
                        total_rows: 24,
                        truncated_history: false,
                    }),
                    initial_bytes: slice,
                    stream: WsPtyStream::Local(rx),
                    guard: None,
                })
            })
        }

        fn snapshot_pty(
            &self,
            _session_id: Uuid,
        ) -> WsBoxFuture<'_, Result<(WsPtySyncMeta, Bytes), WsPtyError>> {
            Box::pin(async move {
                if let Some((meta, bytes)) = self.snapshot_override.lock().unwrap().clone() {
                    return Ok((meta, bytes));
                }
                let buf = self.full_buffer.lock().unwrap();
                let snap = Bytes::copy_from_slice(&buf);
                let end = snap.len() as u64;
                Ok((
                    WsPtySyncMeta {
                        kind: PtySyncKind::Snapshot,
                        start_offset: end,
                        end_offset: end,
                        reset: true,
                        cols: 80,
                        rows: 24,
                        snapshot_bytes: snap.len() as u64,
                        snapshot_rows: 24,
                        total_rows: 24,
                        truncated_history: false,
                    },
                    snap,
                ))
            })
        }

        fn write_pty(
            &self,
            _session_id: Uuid,
            _raw_frame: Bytes,
            _payload: Bytes,
            _err_tx: mpsc::Sender<Frame>,
        ) -> WsBoxFuture<'_, Result<(), WsPtyError>> {
            Box::pin(async { Ok(()) })
        }

        fn resize_pty(
            &self,
            _session_id: Uuid,
            _cols: u16,
            _rows: u16,
            _raw_frame: Bytes,
            _err_tx: mpsc::Sender<Frame>,
        ) -> WsBoxFuture<'_, Result<(), WsPtyError>> {
            Box::pin(async { Ok(()) })
        }
    }

    #[tokio::test]
    async fn slow_subscribe_pty_does_not_block_ping_pong_on_ws() {
        let (events_tx, _) = broadcast::channel(8);
        let (live_tx, _) = broadcast::channel(16);
        let backend = Arc::new(MockWsBackend::new(
            events_tx,
            Duration::from_millis(300),
            live_tx,
            Vec::new(),
        ));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let srv_backend = Arc::clone(&backend);
        let server_task = tokio::spawn(async move {
            let app = axum::Router::new().route(
                "/ws",
                axum::routing::get(move |ws: IncomingUpgrade| {
                    let b = Arc::clone(&srv_backend);
                    async move {
                        let (resp, fut) = ws.upgrade(harbor_ws_options()).unwrap();
                        tokio::spawn(async move {
                            if let Ok(socket) = fut.await {
                                serve_ws(socket, b).await;
                            }
                        });
                        resp
                    }
                }),
            );
            axum::serve(listener, app).await.unwrap();
        });

        let mut ws_stream = connect_test_ws(addr).await;
        let _ = ws_stream.next().await;

        let sub = serde_json::to_string(&WsClientEvent::SubscribeSession {
            session_id: Uuid::new_v4().to_string(),
            from_offset: None,
            max_rows: None,
        })
        .unwrap();
        ws_stream.send(Frame::text(sub)).await.unwrap();

        let ping = serde_json::to_string(&WsClientEvent::Ping { timestamp_ms: 4242 }).unwrap();
        ws_stream.send(Frame::text(ping)).await.unwrap();

        let pong = tokio::time::timeout(Duration::from_millis(120), async {
            while let Some(msg) = ws_stream.next().await {
                if msg.opcode() == OpCode::Text
                    && let Ok(WsServerEvent::Pong { timestamp_ms }) =
                        serde_json::from_str::<WsServerEvent>(msg.as_str())
                {
                    return timestamp_ms;
                }
            }
            panic!("WS closed before Pong");
        })
        .await
        .expect("slow subscribe_pty stalled Ping/Pong");
        assert_eq!(pong, 4242);

        server_task.abort();
    }

    #[tokio::test]
    async fn lagged_pty_stream_resyncs_with_snapshot_catchup() {
        let (events_tx, _) = broadcast::channel(8);
        let (live_tx, _) = broadcast::channel(2);
        let backend = Arc::new(MockWsBackend::new(
            events_tx,
            Duration::ZERO,
            live_tx.clone(),
            b"INIT".to_vec(),
        ));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let srv_backend = Arc::clone(&backend);
        let server_task = tokio::spawn(async move {
            let app = axum::Router::new().route(
                "/ws",
                axum::routing::get(move |ws: IncomingUpgrade| {
                    let b = Arc::clone(&srv_backend);
                    async move {
                        let (resp, fut) = ws.upgrade(harbor_ws_options()).unwrap();
                        tokio::spawn(async move {
                            if let Ok(socket) = fut.await {
                                serve_ws(socket, b).await;
                            }
                        });
                        resp
                    }
                }),
            );
            axum::serve(listener, app).await.unwrap();
        });

        let sid = Uuid::new_v4();
        let mut ws_stream = connect_test_ws(addr).await;
        let _ = ws_stream.next().await;

        let sub = serde_json::to_string(&WsClientEvent::SubscribeSession {
            session_id: sid.to_string(),
            from_offset: None,
            max_rows: None,
        })
        .unwrap();
        ws_stream.send(Frame::text(sub)).await.unwrap();

        let mut received = Vec::new();
        tokio::time::timeout(Duration::from_secs(2), async {
            while let Some(msg) = ws_stream.next().await {
                if msg.opcode() == OpCode::Binary && msg.payload().len() > 17 {
                    received.extend_from_slice(&msg.payload()[17..]);
                    if received.ends_with(b"INIT") {
                        break;
                    }
                }
            }
        })
        .await
        .unwrap();

        // Overflow live_tx (cap=2) while updating full_buffer so Lagged triggers clean VT snapshot catchup.
        let mut off = 4u64;
        for chunk in [b"A1".as_slice(), b"B2", b"C3", b"D4"] {
            backend.full_buffer.lock().unwrap().extend_from_slice(chunk);
            let next_off = off + chunk.len() as u64;
            let _ = live_tx.send(PtyLiveChunk {
                start_offset: off,
                end_offset: next_off,
                bytes: Bytes::from_static(chunk),
            });
            off = next_off;
        }

        tokio::time::timeout(Duration::from_secs(2), async {
            while let Some(msg) = ws_stream.next().await {
                if msg.opcode() == OpCode::Binary && msg.payload().len() > 17 {
                    let tail = &msg.payload()[17..];
                    if tail == b"INITA1B2C3D4" {
                        return;
                    }
                    received.extend_from_slice(tail);
                    if received == b"INITA1B2C3D4" {
                        return;
                    }
                }
            }
            panic!("WS closed before snapshot catchup");
        })
        .await
        .expect("timed out recovering missed bytes across lagged PTY broadcast");

        server_task.abort();
    }

    #[tokio::test]
    async fn credit_flow_control_pauses_at_zero_and_recovers_via_snapshot_over_512k() {
        let (events_tx, _) = broadcast::channel(8);
        let (live_tx, _) = broadcast::channel(64);
        let backend = Arc::new(MockWsBackend::new(
            events_tx,
            Duration::ZERO,
            live_tx.clone(),
            b"START".to_vec(),
        ));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let srv_backend = Arc::clone(&backend);
        let server_task = tokio::spawn(async move {
            let app = axum::Router::new().route(
                "/ws",
                axum::routing::get(move |ws: IncomingUpgrade| {
                    let b = Arc::clone(&srv_backend);
                    async move {
                        let (resp, fut) = ws.upgrade(harbor_ws_options()).unwrap();
                        tokio::spawn(async move {
                            if let Ok(socket) = fut.await {
                                serve_ws(socket, b).await;
                            }
                        });
                        resp
                    }
                }),
            );
            axum::serve(listener, app).await.unwrap();
        });

        let sid = Uuid::new_v4();
        let mut ws_stream = connect_test_ws(addr).await;
        let _ = ws_stream.next().await;

        ws_stream
            .send(Frame::text(
                serde_json::to_string(&WsClientEvent::SubscribeSession {
                    session_id: sid.to_string(),
                    from_offset: None,
                    max_rows: None,
                })
                .unwrap(),
            ))
            .await
            .unwrap();

        // Drain initial "START".
        tokio::time::timeout(Duration::from_secs(2), async {
            while let Some(msg) = ws_stream.next().await {
                if msg.opcode() == OpCode::Binary && msg.payload().ends_with(b"START") {
                    break;
                }
            }
        })
        .await
        .unwrap();

        // Exhaust 96 KiB initial credit window with two 60 KiB chunks, without sending PtyAck yet.
        let mut offset = 5u64;
        for _ in 0..2 {
            let c = Bytes::from(vec![b'Z'; 60 * 1024]);
            let end = offset + c.len() as u64;
            let _ = live_tx.send(PtyLiveChunk {
                start_offset: offset,
                end_offset: end,
                bytes: c,
            });
            offset = end;
        }
        // Receive the two pre-credit chunks so credit drops to 0.
        let mut got_bytes = 0usize;
        tokio::time::timeout(Duration::from_secs(2), async {
            while got_bytes < 120 * 1024 {
                if let Some(msg) = ws_stream.next().await
                    && msg.opcode() == OpCode::Binary
                    && msg.payload().len() > 17
                {
                    got_bytes += msg.payload().len() - 17;
                }
            }
        })
        .await
        .unwrap();

        // Now push > 512 KiB while paused -> server drops stale raw bytes without blocking,
        // and prepares a clean snapshot catchup once PtyAck restores credits!
        *backend.snapshot_override.lock().unwrap() = Some((
            WsPtySyncMeta {
                kind: PtySyncKind::Snapshot,
                start_offset: offset + 600 * 1024,
                end_offset: offset + 600 * 1024,
                reset: true,
                cols: 80,
                rows: 24,
                snapshot_bytes: 13,
                snapshot_rows: 1,
                total_rows: 1,
                truncated_history: false,
            },
            Bytes::from_static(b"CLEAN_CATCHUP"),
        ));

        for _ in 0..10 {
            let c = Bytes::from(vec![b'Q'; 60 * 1024]);
            let end = offset + c.len() as u64;
            let _ = live_tx.send(PtyLiveChunk {
                start_offset: offset,
                end_offset: end,
                bytes: c,
            });
            offset = end;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
        // Must NOT stall Ping/Pong while credit-paused!
        ws_stream
            .send(Frame::text(
                serde_json::to_string(&WsClientEvent::Ping { timestamp_ms: 777 }).unwrap(),
            ))
            .await
            .unwrap();
        let saw_pong = tokio::time::timeout(Duration::from_millis(200), async {
            while let Some(msg) = ws_stream.next().await {
                if msg.opcode() == OpCode::Text
                    && let Ok(WsServerEvent::Pong { timestamp_ms: 777 }) =
                        serde_json::from_str::<WsServerEvent>(msg.as_str())
                {
                    return true;
                }
            }
            false
        })
        .await
        .unwrap();
        assert!(saw_pong);

        // Send PtyAck to restore >= 16 KiB credits -> expect Snapshot PtySync + "CLEAN_CATCHUP".
        ws_stream
            .send(Frame::text(
                serde_json::to_string(&WsClientEvent::PtyAck {
                    session_id: sid.to_string(),
                    consumed_bytes: 96 * 1024,
                })
                .unwrap(),
            ))
            .await
            .unwrap();

        let (got_snap_sync, got_snap_body) = tokio::time::timeout(Duration::from_secs(2), async {
            let mut sync_seen = false;
            let mut body_seen = false;
            while !(sync_seen && body_seen) {
                let Some(msg) = ws_stream.next().await else {
                    break;
                };
                if msg.opcode() == OpCode::Text
                    && let Ok(WsServerEvent::PtySync {
                        kind: PtySyncKind::Snapshot,
                        snapshot_bytes: 13,
                        ..
                    }) = serde_json::from_str::<WsServerEvent>(msg.as_str())
                {
                    sync_seen = true;
                } else if msg.opcode() == OpCode::Binary
                    && msg.payload().len() > 17
                    && &msg.payload()[17..] == b"CLEAN_CATCHUP"
                {
                    body_seen = true;
                }
            }
            (sync_seen, body_seen)
        })
        .await
        .unwrap();
        assert!(got_snap_sync && got_snap_body);

        server_task.abort();
    }

    #[tokio::test]
    async fn large_snapshot_streams_without_intermediate_pty_ack_stalls() {
        let (events_tx, _) = broadcast::channel(8);
        let (live_tx, _) = broadcast::channel(16);
        let large_snap = vec![b'S'; 256 * 1024];
        let backend = Arc::new(MockWsBackend::new(
            events_tx,
            Duration::ZERO,
            live_tx.clone(),
            large_snap.clone(),
        ));

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let srv_backend = Arc::clone(&backend);
        let server_task = tokio::spawn(async move {
            let app = axum::Router::new().route(
                "/ws",
                axum::routing::get(move |ws: IncomingUpgrade| {
                    let b = Arc::clone(&srv_backend);
                    async move {
                        let (resp, fut) = ws.upgrade(harbor_ws_options()).unwrap();
                        tokio::spawn(async move {
                            if let Ok(socket) = fut.await {
                                serve_ws(socket, b).await;
                            }
                        });
                        resp
                    }
                }),
            );
            axum::serve(listener, app).await.unwrap();
        });

        let sid = Uuid::new_v4();
        let mut ws_stream = connect_test_ws(addr).await;
        let _ = ws_stream.next().await;

        ws_stream
            .send(Frame::text(
                serde_json::to_string(&WsClientEvent::SubscribeSession {
                    session_id: sid.to_string(),
                    from_offset: None,
                    max_rows: None,
                })
                .unwrap(),
            ))
            .await
            .unwrap();

        let mut got_snap = Vec::with_capacity(large_snap.len());
        tokio::time::timeout(Duration::from_secs(2), async {
            while got_snap.len() < large_snap.len() {
                let Some(msg) = ws_stream.next().await else {
                    break;
                };
                if msg.opcode() == OpCode::Binary && msg.payload().len() > 17 {
                    got_snap.extend_from_slice(&msg.payload()[17..]);
                }
            }
        })
        .await
        .expect("large snapshot should stream completely without PtyAck");
        assert_eq!(got_snap, large_snap);

        server_task.abort();
    }

    #[test]
    fn resize_escape_tracker_detects_split_sequences_and_sync_state() {
        let mut tracker = ResizeEscapeTracker::default();

        let s1 = tracker.scan_chunk(b"hello\x1b[?202");
        assert_eq!(s1, ResizeEscapeScan::default());
        assert!(!tracker.in_sync_output);
        assert!(!tracker.cursor_hidden);

        let s2 = tracker.scan_chunk(b"6h\x1b[?2");
        assert!(s2.saw_sync_start);
        assert!(!s2.saw_sync_end);
        assert!(!s2.saw_ed_screen);
        assert!(!s2.saw_cursor_hide);
        assert!(tracker.in_sync_output);

        let s3 = tracker.scan_chunk(b"5l\x1b[");
        assert!(s3.saw_cursor_hide);
        assert!(tracker.cursor_hidden);

        let s4 = tracker.scan_chunk(b"Jmid\x1b[0");
        assert!(s4.saw_ed_below);

        let s5 = tracker.scan_chunk(b"J\x1b[2");
        assert!(s5.saw_ed_below);
        assert!(!s5.saw_ed_screen);

        let s6 = tracker.scan_chunk(b"Jcontent\x1b[3");
        assert!(s6.saw_ed_screen);
        assert!(!s6.saw_ed_scrollback);
        assert!(tracker.in_sync_output);

        let s7 = tracker.scan_chunk(b"Jdone\x1b[?2");
        assert!(s7.saw_ed_scrollback);

        let s8 = tracker.scan_chunk(b"5h\x1b[?2026l");
        assert!(s8.saw_cursor_show);
        assert!(s8.saw_sync_end);
        assert!(!tracker.cursor_hidden);
        assert!(!tracker.in_sync_output);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn resize_absorbs_3j_redraw_storm_into_compact_snapshot() {
        use crate::pty::SpawnSessionTarget;
        use harbor_protocol::WsClientEvent;

        let (events_tx, _) = broadcast::channel::<WsServerEvent>(32);
        let core = NodeCore::new(std::env::temp_dir(), String::new(), events_tx, None);
        let sid = Uuid::new_v4();
        let script = r#"
import os, select, signal, sys, time
rfd, wfd = os.pipe()
os.set_blocking(rfd, False)
os.set_blocking(wfd, False)
signal.set_wakeup_fd(wfd)
signal.signal(signal.SIGWINCH, lambda *_: None)
sys.stdout.write("INIT_READY\r\n")
sys.stdout.flush()
while True:
    rs, _, _ = select.select([sys.stdin.fileno(), rfd], [], [])
    if rfd in rs:
        os.read(rfd, 64)
        # Replicate agy 3-stage resize observed on live large sessions:
        # Stage 0: transient ED0 frame before cursor is hidden
        # Stage 1 (+18ms): ?25l + ED0 wipe frame
        # Stage 2 (+520ms > old 450ms timeout): 3J + full redraw + ?25h.
        sys.stdout.write("\x1b[?2026h\r\x1b[JSTAGE0_TEMP_FRAME\x1b[?2026l")
        sys.stdout.flush()
        time.sleep(0.018)
        sys.stdout.write("\x1b[?2026h\x1b[?25l\x1b[0 q\r\x1b[8A\x1b[JWIPE_STATUS_ONLY\x1b[?2026l")
        sys.stdout.flush()
        time.sleep(0.52)
        out = ["\x1b[2J\x1b[3J\x1b[H\x1b[?2026h"]
        for i in range(1, 1501):
            out.append(f"STORM_ROW_{i:04d}\r\n")
        out.append("AFTER_RESIZE_OK\r\n\x1b[?25h\x1b[?2026l")
        sys.stdout.write("".join(out))
        sys.stdout.flush()
    if sys.stdin.fileno() in rs:
        line = sys.stdin.readline()
        if not line:
            break
        if "LIVE_CHECK" in line:
            sys.stdout.write("LIVE_AFTER_OK\r\n")
            sys.stdout.flush()
"#;
        core.pty
            .spawn_session(
                SpawnSessionTarget {
                    forced_session_id: Some(sid),
                    node: harbor_protocol::NodeRef::Local,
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
                    "project_id": "p-resize-absorb",
                    "command": "python3",
                    "args": ["-u", "-c", script],
                }))
                .unwrap(),
            )
            .unwrap();

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server_core = core.clone();
        let server_task = tokio::spawn(async move {
            let app = axum::Router::new().route(
                "/ws",
                axum::routing::get(move |ws: IncomingUpgrade| {
                    let c = server_core.clone();
                    async move {
                        let (resp, fut) = ws.upgrade(harbor_ws_options()).unwrap();
                        tokio::spawn(async move {
                            if let Ok(socket) = fut.await {
                                serve_ws(socket, Arc::new(c)).await;
                            }
                        });
                        resp
                    }
                }),
            );
            axum::serve(listener, app).await.unwrap();
        });

        let (mut ws_sink, mut ws_read) = connect_test_ws(addr).await.split();
        let _ = ws_read.next().await;

        ws_sink
            .send(Frame::text(
                serde_json::to_string(&WsClientEvent::SubscribeSession {
                    session_id: sid.to_string(),
                    from_offset: None,
                    max_rows: None,
                })
                .unwrap(),
            ))
            .await
            .unwrap();

        tokio::time::timeout(Duration::from_secs(3), async {
            let mut acc = Vec::new();
            while let Some(msg) = ws_read.next().await {
                if msg.opcode() == OpCode::Binary && msg.payload().len() > 17 {
                    acc.extend_from_slice(&msg.payload()[17..]);
                    if String::from_utf8_lossy(&acc).contains("INIT_READY") {
                        break;
                    }
                }
            }
        })
        .await
        .expect("timed out waiting for INIT_READY");

        let mut resize_frame = Vec::with_capacity(21);
        resize_frame.push(FRAME_PTY_RESIZE);
        resize_frame.extend_from_slice(sid.as_bytes());
        resize_frame.extend_from_slice(&100u16.to_be_bytes());
        resize_frame.extend_from_slice(&30u16.to_be_bytes());
        ws_sink.send(Frame::binary(resize_frame)).await.unwrap();

        let (snap_rows, trunc_hist, snap_payload) =
            tokio::time::timeout(Duration::from_secs(4), async {
                let mut sync_snap: Option<(u64, u32, bool)> = None;
                let mut snap_buf = Vec::new();
                while let Some(msg) = ws_read.next().await {
                    if msg.opcode() == OpCode::Text
                        && let Ok(WsServerEvent::PtySync {
                            session_id,
                            kind: PtySyncKind::Snapshot,
                            reset: true,
                            snapshot_bytes,
                            snapshot_rows,
                            truncated_history,
                            ..
                        }) = serde_json::from_str::<WsServerEvent>(msg.as_str())
                        && session_id == sid.to_string()
                    {
                        sync_snap = Some((snapshot_bytes, snapshot_rows, truncated_history));
                        snap_buf.clear();
                    } else if msg.opcode() == OpCode::Binary && msg.payload().len() > 17 {
                        let chunk = &msg.payload()[17..];
                        let chunk_text = String::from_utf8_lossy(chunk);
                        assert!(
                            !chunk.windows(4).any(|w| w == b"\x1b[3J"),
                            "raw ED 3J leaked to client during resize storm"
                        );
                        assert!(
                            !chunk_text.contains("STAGE0_TEMP_FRAME"),
                            "Stage 0 ED0 frame leaked to client during 3-stage resize"
                        );
                        assert!(
                            !chunk_text.contains("WIPE_STATUS_ONLY"),
                            "pre-resize wipe frame leaked to client during 3-stage resize"
                        );
                        if let Some((need, srows, trunc)) = sync_snap {
                            snap_buf.extend_from_slice(chunk);
                            if snap_buf.len() as u64 >= need {
                                return (srows, trunc, snap_buf);
                            }
                        }
                    }
                }
                panic!("WS closed before absorbed Snapshot finished");
            })
            .await
            .expect("timed out waiting for resize-absorbed Snapshot");

        assert_eq!(snap_rows, 1000);
        assert!(trunc_hist);
        let snap_text = String::from_utf8_lossy(&snap_payload);
        assert!(snap_text.contains("AFTER_RESIZE_OK"));
        assert!(snap_text.contains("\x1b[?25h"));
        assert!(!snap_text.contains("STAGE0_TEMP_FRAME"));
        assert!(!snap_text.contains("WIPE_STATUS_ONLY"));
        assert!(!snap_text.contains("STORM_ROW_0010"));

        let mut input_frame = Vec::with_capacity(1 + 16 + 11);
        input_frame.push(FRAME_PTY_INPUT);
        input_frame.extend_from_slice(sid.as_bytes());
        input_frame.extend_from_slice(b"LIVE_CHECK\n");
        ws_sink.send(Frame::binary(input_frame)).await.unwrap();

        let live_ok = tokio::time::timeout(Duration::from_secs(2), async {
            let mut acc = Vec::new();
            while let Some(msg) = ws_read.next().await {
                if msg.opcode() == OpCode::Binary && msg.payload().len() > 17 {
                    acc.extend_from_slice(&msg.payload()[17..]);
                    if String::from_utf8_lossy(&acc).contains("LIVE_AFTER_OK") {
                        return true;
                    }
                }
            }
            false
        })
        .await
        .expect("timed out waiting for LIVE_AFTER_OK after resize snapshot");
        assert!(live_ok);

        core.pty.kill_all_sessions();
        server_task.abort();
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn resize_passes_small_sync_alt_screen_repaint_without_snapshot() {
        use crate::pty::SpawnSessionTarget;
        use harbor_protocol::WsClientEvent;

        let (events_tx, _) = broadcast::channel::<WsServerEvent>(32);
        let core = NodeCore::new(std::env::temp_dir(), String::new(), events_tx, None);
        let sid = Uuid::new_v4();
        let script = r#"
import os, select, signal, sys
rfd, wfd = os.pipe()
os.set_blocking(rfd, False)
os.set_blocking(wfd, False)
signal.set_wakeup_fd(wfd)
signal.signal(signal.SIGWINCH, lambda *_: None)
sys.stdout.write("\x1b[?1049hALT_INIT\r\n")
sys.stdout.flush()
while True:
    rs, _, _ = select.select([sys.stdin.fileno(), rfd], [], [])
    if rfd in rs:
        os.read(rfd, 64)
        sys.stdout.write("\x1b[?2026h\x1b[2J\x1b[HALT_REPAINT_OK\r\n\x1b[?2026l")
        sys.stdout.flush()
    if sys.stdin.fileno() in rs:
        if not sys.stdin.read(64):
            break
"#;
        core.pty
            .spawn_session(
                SpawnSessionTarget {
                    forced_session_id: Some(sid),
                    node: harbor_protocol::NodeRef::Local,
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
                    "project_id": "p-alt-resize",
                    "command": "python3",
                    "args": ["-u", "-c", script],
                }))
                .unwrap(),
            )
            .unwrap();

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server_core = core.clone();
        let server_task = tokio::spawn(async move {
            let app = axum::Router::new().route(
                "/ws",
                axum::routing::get(move |ws: IncomingUpgrade| {
                    let c = server_core.clone();
                    async move {
                        let (resp, fut) = ws.upgrade(harbor_ws_options()).unwrap();
                        tokio::spawn(async move {
                            if let Ok(socket) = fut.await {
                                serve_ws(socket, Arc::new(c)).await;
                            }
                        });
                        resp
                    }
                }),
            );
            axum::serve(listener, app).await.unwrap();
        });

        let (mut ws_sink, mut ws_read) = connect_test_ws(addr).await.split();
        let _ = ws_read.next().await;

        ws_sink
            .send(Frame::text(
                serde_json::to_string(&WsClientEvent::SubscribeSession {
                    session_id: sid.to_string(),
                    from_offset: None,
                    max_rows: None,
                })
                .unwrap(),
            ))
            .await
            .unwrap();

        tokio::time::timeout(Duration::from_secs(3), async {
            let mut acc = Vec::new();
            while let Some(msg) = ws_read.next().await {
                if msg.opcode() == OpCode::Binary && msg.payload().len() > 17 {
                    acc.extend_from_slice(&msg.payload()[17..]);
                    if String::from_utf8_lossy(&acc).contains("ALT_INIT") {
                        break;
                    }
                }
            }
        })
        .await
        .expect("timed out waiting for ALT_INIT");

        let mut resize_frame = Vec::with_capacity(21);
        resize_frame.push(FRAME_PTY_RESIZE);
        resize_frame.extend_from_slice(sid.as_bytes());
        resize_frame.extend_from_slice(&96u16.to_be_bytes());
        resize_frame.extend_from_slice(&28u16.to_be_bytes());
        ws_sink.send(Frame::binary(resize_frame)).await.unwrap();

        let repainted = tokio::time::timeout(Duration::from_secs(2), async {
            let mut acc = Vec::new();
            while let Some(msg) = ws_read.next().await {
                if msg.opcode() == OpCode::Text
                    && let Ok(WsServerEvent::PtySync {
                        session_id,
                        kind: PtySyncKind::Snapshot,
                        ..
                    }) = serde_json::from_str::<WsServerEvent>(msg.as_str())
                    && session_id == sid.to_string()
                {
                    panic!("small alt-screen resize repaint must pass through without Snapshot");
                }
                if msg.opcode() == OpCode::Binary && msg.payload().len() > 17 {
                    acc.extend_from_slice(&msg.payload()[17..]);
                    if String::from_utf8_lossy(&acc).contains("ALT_REPAINT_OK") {
                        return true;
                    }
                }
            }
            false
        })
        .await
        .expect("timed out waiting for ALT_REPAINT_OK");
        assert!(repainted);

        core.pty.kill_all_sessions();
        server_task.abort();
    }
}
