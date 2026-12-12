use std::any::Any;
use std::collections::HashMap;
use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;
use std::time::Duration;

use axum::extract::ws::{Message, WebSocket};
use bytes::{BufMut, Bytes, BytesMut};
use futures_util::{SinkExt, StreamExt};
use harbor_protocol::{
    FRAME_PTY_INPUT, FRAME_PTY_OUTPUT, FRAME_PTY_RESIZE, PROTOCOL_VERSION, WsClientEvent,
    WsServerEvent,
};
use tokio::sync::{broadcast, mpsc};
use uuid::Uuid;

const PTY_COALESCE_WINDOW: Duration = Duration::from_millis(4);
const PTY_MAX_FRAME_BYTES: usize = 64 * 1024;

pub type WsBoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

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

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WsPtyEvent {
    Sync {
        start_offset: u64,
        end_offset: u64,
        reset: bool,
        already_attached: bool,
    },
    Chunk(Bytes),
}

pub enum WsPtyStream {
    Bytes(broadcast::Receiver<Bytes>),
    Events(broadcast::Receiver<WsPtyEvent>),
}

pub struct WsPtySubscription {
    pub initial_sync: Option<(u64, u64, bool, bool)>,
    pub snapshot: Bytes,
    pub is_first_subscriber: bool,
    pub stream: WsPtyStream,
    pub guard: Option<Box<dyn Any + Send + Sync>>,
}

pub trait WsSessionBackend: Send + Sync + 'static {
    fn subscribe_events(&self) -> broadcast::Receiver<WsServerEvent>;

    fn subscribe_pty(
        &self,
        session_id: Uuid,
        from_offset: Option<u64>,
    ) -> WsBoxFuture<'_, Result<WsPtySubscription, WsPtyError>>;

    fn write_pty(
        &self,
        session_id: Uuid,
        raw_frame: Bytes,
        payload: Bytes,
        err_tx: mpsc::Sender<Message>,
    ) -> WsBoxFuture<'_, Result<(), WsPtyError>>;

    fn resize_pty(
        &self,
        session_id: Uuid,
        cols: u16,
        rows: u16,
        raw_frame: Bytes,
        err_tx: mpsc::Sender<Message>,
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
    out_tx: &mpsc::Sender<Message>,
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
        let _ = out_tx.try_send(Message::Text(txt.into()));
    }
}

pub async fn serve_ws<B: WsSessionBackend>(socket: WebSocket, backend: Arc<B>) {
    let (mut ws_sink, mut ws_stream) = socket.split();
    let (out_tx, mut out_rx) = mpsc::channel::<Message>(512);
    // Subscribe before emitting Hello so no broadcast event slips into the gap between handshake and catch-up.
    let mut events_rx = backend.subscribe_events();

    let hello = WsServerEvent::Hello {
        version: env!("CARGO_PKG_VERSION").into(),
        protocol_version: PROTOCOL_VERSION,
    };
    if let Ok(text) = serde_json::to_string(&hello) {
        let _ = out_tx.send(Message::Text(text.into())).await;
    }

    let writer_task = tokio::spawn(async move {
        while let Some(msg) = out_rx.recv().await {
            if ws_sink.send(msg).await.is_err() {
                break;
            }
        }
    });

    let events_out_tx = out_tx.clone();
    let events_task = tokio::spawn(async move {
        loop {
            match events_rx.recv().await {
                Ok(evt) => {
                    if let Ok(text) = serde_json::to_string(&evt)
                        && events_out_tx
                            .send(Message::Text(text.into()))
                            .await
                            .is_err()
                    {
                        break;
                    }
                }
                Err(broadcast::error::RecvError::Lagged(skipped)) => {
                    tracing::warn!(
                        skipped,
                        "WebSocket client lagged behind broadcast events; requesting resync"
                    );
                    if let Ok(text) = serde_json::to_string(&WsServerEvent::ResyncRequired)
                        && events_out_tx
                            .send(Message::Text(text.into()))
                            .await
                            .is_err()
                    {
                        break;
                    }
                }
                Err(broadcast::error::RecvError::Closed) => break,
            }
        }
    });

    let mut pty_subs: HashMap<Uuid, tokio::task::JoinHandle<()>> = HashMap::new();
    let mut sub_serials: HashMap<Uuid, u64> = HashMap::new();
    let (sub_ready_tx, mut sub_ready_rx) =
        mpsc::channel::<(Uuid, u64, Result<WsPtySubscription, WsPtyError>)>(64);

    loop {
        tokio::select! {
            ready = sub_ready_rx.recv() => {
                let Some((uuid, serial, res)) = ready else {
                    break;
                };
                if sub_serials.get(&uuid).copied() != Some(serial) {
                    continue;
                }
                match res {
                    Ok(sub) => {
                        if let Some((start_offset, end_offset, reset, already_attached)) =
                            sub.initial_sync
                            && !send_sync_event(
                                &out_tx,
                                &uuid.to_string(),
                                sub.is_first_subscriber,
                                start_offset,
                                end_offset,
                                reset,
                                already_attached,
                            )
                            .await
                        {
                            break;
                        }
                        if let Some(prev) = pty_subs.remove(&uuid) {
                            prev.abort();
                        }
                        let sub_tx = out_tx.clone();
                        let sub_backend = Arc::clone(&backend);
                        let handle = tokio::spawn(forward_pty_subscription(
                            uuid,
                            sub,
                            sub_backend,
                            sub_tx,
                        ));
                        pty_subs.insert(uuid, handle);
                    }
                    Err(err) => {
                        tracing::debug!(session_id = %uuid, err = %err.message(), "WS PTY subscribe failed");
                    }
                }
            }
            incoming = ws_stream.next() => {
                let Some(Ok(msg)) = incoming else {
                    break;
                };
                match msg {
                    Message::Text(text) => {
                        if let Ok(evt) = serde_json::from_str::<WsClientEvent>(&text) {
                            match evt {
                                WsClientEvent::Ping { timestamp_ms } => {
                                    if let Ok(pong) = serde_json::to_string(&WsServerEvent::Pong { timestamp_ms }) {
                                        let _ = out_tx.send(Message::Text(pong.into())).await;
                                    }
                                }
                                WsClientEvent::SubscribeSession {
                                    session_id,
                                    from_offset,
                                } => {
                                    if let Ok(uuid) = Uuid::parse_str(&session_id) {
                                        if let Some(prev) = pty_subs.remove(&uuid) {
                                            prev.abort();
                                        }
                                        let serial = sub_serials
                                            .entry(uuid)
                                            .and_modify(|s| *s = s.wrapping_add(1))
                                            .or_insert(1);
                                        let serial = *serial;
                                        let ready_tx = sub_ready_tx.clone();
                                        let b = Arc::clone(&backend);
                                        // Subscribe outside the main WS loop so slow remote/SSH bootstrap
                                        // never freezes heartbeats or healthy sessions on the same socket.
                                        tokio::spawn(async move {
                                            let res = b.subscribe_pty(uuid, from_offset).await;
                                            let _ = ready_tx.send((uuid, serial, res)).await;
                                        });
                                    }
                                }
                                WsClientEvent::UnsubscribeSession { session_id } => {
                                    if let Ok(uuid) = Uuid::parse_str(&session_id) {
                                        sub_serials
                                            .entry(uuid)
                                            .and_modify(|s| *s = s.wrapping_add(1))
                                            .or_insert(1);
                                        if let Some(handle) = pty_subs.remove(&uuid) {
                                            handle.abort();
                                        }
                                    }
                                }
                            }
                        }
                    }
                    Message::Binary(data) => {
                        if data.len() >= 17 {
                            let frame_type = data[0];
                            if let Ok(uuid) = Uuid::from_slice(&data[1..17]) {
                                let payload = data.slice(17..);
                                match frame_type {
                                    FRAME_PTY_INPUT => {
                                        if let Err(err) = backend
                                            .write_pty(uuid, data, payload, out_tx.clone())
                                            .await
                                        {
                                            tracing::warn!(session_id = %uuid, msg = %err.message(), "PTY input rejected");
                                            emit_pty_input_error(&out_tx, uuid, err.code(), err.message());
                                        }
                                    }
                                    FRAME_PTY_RESIZE if payload.len() >= 4 => {
                                        let cols = u16::from_be_bytes([payload[0], payload[1]]);
                                        let rows = u16::from_be_bytes([payload[2], payload[3]]);
                                        if let Err(err) = backend
                                            .resize_pty(uuid, cols, rows, data, out_tx.clone())
                                            .await
                                        {
                                            tracing::debug!(session_id = %uuid, msg = %err.message(), "PTY resize failed");
                                        }
                                    }
                                    _ => {}
                                }
                            }
                        }
                    }
                    Message::Close(_) => break,
                    _ => {}
                }
            }
        }
    }

    for (_, handle) in pty_subs {
        handle.abort();
    }
    events_task.abort();
    writer_task.abort();
}

async fn send_sync_event(
    sub_tx: &mpsc::Sender<Message>,
    session_id: &str,
    is_first_subscriber: bool,
    start_offset: u64,
    end_offset: u64,
    reset: bool,
    already_attached: bool,
) -> bool {
    let evt = WsServerEvent::PtySync {
        session_id: session_id.to_owned(),
        start_offset,
        end_offset,
        reset,
        already_attached: already_attached || !is_first_subscriber,
    };
    if let Ok(txt) = serde_json::to_string(&evt) {
        return sub_tx.send(Message::Text(txt.into())).await.is_ok();
    }
    true
}

async fn send_binary_chunks(uuid: Uuid, bytes: &[u8], sub_tx: &mpsc::Sender<Message>) -> bool {
    for slice in bytes.chunks(PTY_MAX_FRAME_BYTES) {
        let frame = encode_pty_output_frame(uuid, slice);
        if sub_tx.send(Message::Binary(frame)).await.is_err() {
            return false;
        }
    }
    true
}

async fn forward_pty_subscription<B: WsSessionBackend>(
    uuid: Uuid,
    mut sub: WsPtySubscription,
    backend: Arc<B>,
    sub_tx: mpsc::Sender<Message>,
) {
    let mut _guard = sub.guard.take();
    let session_id = uuid.to_string();
    let mut synced_offset: Option<u64> = sub.initial_sync.map(|(_, end, _, _)| end);

    if !sub.snapshot.is_empty() && !send_binary_chunks(uuid, &sub.snapshot, &sub_tx).await {
        return;
    }

    let mut pending = BytesMut::with_capacity(8192);
    loop {
        pending.clear();
        let mut deferred_sync: Option<(u64, u64, bool, bool)> = None;
        let mut hit_lag = false;

        match &mut sub.stream {
            WsPtyStream::Bytes(live_rx) => {
                let first = match live_rx.recv().await {
                    Ok(chunk) => chunk,
                    Err(broadcast::error::RecvError::Lagged(_)) => {
                        hit_lag = true;
                        Bytes::new()
                    }
                    Err(_) => break,
                };
                if !hit_lag {
                    pending.extend_from_slice(&first);
                    if pending.len() < PTY_MAX_FRAME_BYTES {
                        let timer = tokio::time::sleep(PTY_COALESCE_WINDOW);
                        tokio::pin!(timer);
                        loop {
                            tokio::select! {
                                _ = &mut timer => break,
                                res = live_rx.recv() => {
                                    match res {
                                        Ok(chunk) => {
                                            pending.extend_from_slice(&chunk);
                                            if pending.len() >= PTY_MAX_FRAME_BYTES {
                                                break;
                                            }
                                        }
                                        Err(broadcast::error::RecvError::Lagged(_)) => {
                                            hit_lag = true;
                                            break;
                                        }
                                        Err(_) => break,
                                    }
                                }
                            }
                        }
                    }
                }
            }
            WsPtyStream::Events(live_rx) => {
                let first = match live_rx.recv().await {
                    Ok(WsPtyEvent::Sync {
                        start_offset,
                        end_offset,
                        reset,
                        already_attached,
                    }) => {
                        synced_offset = Some(start_offset);
                        if !send_sync_event(
                            &sub_tx,
                            &session_id,
                            sub.is_first_subscriber,
                            start_offset,
                            end_offset,
                            reset,
                            already_attached,
                        )
                        .await
                        {
                            return;
                        }
                        continue;
                    }
                    Ok(WsPtyEvent::Chunk(chunk)) => chunk,
                    Err(broadcast::error::RecvError::Lagged(_)) => {
                        hit_lag = true;
                        Bytes::new()
                    }
                    Err(_) => break,
                };
                if !hit_lag {
                    pending.extend_from_slice(&first);
                    if pending.len() < PTY_MAX_FRAME_BYTES {
                        let timer = tokio::time::sleep(PTY_COALESCE_WINDOW);
                        tokio::pin!(timer);
                        loop {
                            tokio::select! {
                                _ = &mut timer => break,
                                res = live_rx.recv() => {
                                    match res {
                                        Ok(WsPtyEvent::Chunk(chunk)) => {
                                            pending.extend_from_slice(&chunk);
                                            if pending.len() >= PTY_MAX_FRAME_BYTES {
                                                break;
                                            }
                                        }
                                        Ok(WsPtyEvent::Sync { start_offset, end_offset, reset, already_attached }) => {
                                            deferred_sync = Some((start_offset, end_offset, reset, already_attached));
                                            break;
                                        }
                                        Err(broadcast::error::RecvError::Lagged(_)) => {
                                            hit_lag = true;
                                            break;
                                        }
                                        Err(_) => break,
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }

        if !pending.is_empty() {
            if !send_binary_chunks(uuid, &pending, &sub_tx).await {
                return;
            }
            if let Some(off) = synced_offset.as_mut() {
                *off = off.saturating_add(pending.len() as u64);
            }
        }

        if let Some((start_offset, end_offset, reset, already_attached)) = deferred_sync {
            synced_offset = Some(start_offset);
            if !send_sync_event(
                &sub_tx,
                &session_id,
                sub.is_first_subscriber,
                start_offset,
                end_offset,
                reset,
                already_attached,
            )
            .await
            {
                return;
            }
        }

        if hit_lag {
            let Ok(mut resync) = backend.subscribe_pty(uuid, synced_offset).await else {
                break;
            };
            if let Some((start_offset, end_offset, reset, already_attached)) = resync.initial_sync {
                if !send_sync_event(
                    &sub_tx,
                    &session_id,
                    resync.is_first_subscriber,
                    start_offset,
                    end_offset,
                    reset,
                    already_attached,
                )
                .await
                {
                    return;
                }
                synced_offset = Some(end_offset);
            } else {
                synced_offset = None;
            }
            if !resync.snapshot.is_empty()
                && !send_binary_chunks(uuid, &resync.snapshot, &sub_tx).await
            {
                return;
            }
            _guard = resync.guard.take();
            sub = resync;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::node_core::NodeCore;
    use axum::extract::ws::WebSocketUpgrade;
    use harbor_protocol::NodeRef;
    use tokio_tungstenite::connect_async;
    use tokio_tungstenite::tungstenite::Message as TungsteniteMsg;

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
                axum::routing::get(move |ws: WebSocketUpgrade| {
                    let c = server_core.clone();
                    async move { ws.on_upgrade(move |socket| serve_ws(socket, Arc::new(c))) }
                }),
            );
            axum::serve(listener, app).await.unwrap();
        });

        let (mut ws_stream, _) = connect_async(format!("ws://{addr}/ws")).await.unwrap();
        let hello_msg = tokio::time::timeout(std::time::Duration::from_secs(2), ws_stream.next())
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        let TungsteniteMsg::Text(hello_txt) = hello_msg else {
            panic!("expected hello text frame");
        };
        assert!(matches!(
            serde_json::from_str::<WsServerEvent>(&hello_txt).unwrap(),
            WsServerEvent::Hello {
                protocol_version: PROTOCOL_VERSION,
                ..
            }
        ));

        for i in 0..8 {
            let _ = events_tx.send(WsServerEvent::SessionsChanged {
                project_id: format!("p-{i}"),
            });
        }

        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        let _ = events_tx.send(WsServerEvent::ProjectsChanged);

        let mut saw_resync = false;
        let mut saw_after = false;
        let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(3);
        while tokio::time::Instant::now() < deadline && (!saw_resync || !saw_after) {
            let next_msg =
                tokio::time::timeout(std::time::Duration::from_secs(2), ws_stream.next())
                    .await
                    .unwrap()
                    .unwrap()
                    .unwrap();
            if let TungsteniteMsg::Text(txt) = next_msg {
                match serde_json::from_str::<WsServerEvent>(&txt).unwrap() {
                    WsServerEvent::ResyncRequired => saw_resync = true,
                    WsServerEvent::ProjectsChanged => saw_after = true,
                    _ => {}
                }
            }
        }
        assert!(saw_resync, "expected ResyncRequired after broadcast lag");
        assert!(
            saw_after,
            "expected WS events to continue after ResyncRequired"
        );

        server_task.abort();
    }

    #[cfg(unix)]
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
                        "project_id": "p-ws-block",
                        "command": command,
                        "args": args
                    }))
                    .unwrap(),
                )
                .unwrap();
        };
        // Non-reading process leaves PTY stdin unread so kernel PTY buffer + 1-slot queue saturate.
        spawn(blocked_id, "/bin/sh", &["-c", "stty -echo; sleep 30"]);
        spawn(healthy_id, "/bin/cat", &[]);

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server_core = core.clone();
        let server_task = tokio::spawn(async move {
            let app = axum::Router::new().route(
                "/ws",
                axum::routing::get(move |ws: WebSocketUpgrade| {
                    let c = server_core.clone();
                    async move { ws.on_upgrade(move |socket| serve_ws(socket, Arc::new(c))) }
                }),
            );
            axum::serve(listener, app).await.unwrap();
        });

        let (mut ws_stream, _) = connect_async(format!("ws://{addr}/ws")).await.unwrap();
        let _ = ws_stream.next().await;

        let sub_healthy = serde_json::to_string(&WsClientEvent::SubscribeSession {
            session_id: healthy_id.to_string(),
            from_offset: None,
        })
        .unwrap();
        ws_stream
            .send(TungsteniteMsg::Text(sub_healthy.into()))
            .await
            .unwrap();

        let big_payload = vec![b'x'; 32 * 1024];
        let mut blocked_frame = Vec::with_capacity(17 + big_payload.len());
        blocked_frame.push(FRAME_PTY_INPUT);
        blocked_frame.extend_from_slice(blocked_id.as_bytes());
        blocked_frame.extend_from_slice(&big_payload);

        for _ in 0..8 {
            ws_stream
                .send(TungsteniteMsg::Binary(blocked_frame.clone().into()))
                .await
                .unwrap();
        }

        let err_evt = tokio::time::timeout(std::time::Duration::from_secs(2), async {
            while let Some(Ok(msg)) = ws_stream.next().await {
                if let TungsteniteMsg::Text(txt) = msg
                    && let Ok(WsServerEvent::PtyInputError {
                        session_id, code, ..
                    }) = serde_json::from_str::<WsServerEvent>(&txt)
                    && session_id == blocked_id.to_string()
                {
                    return code;
                }
            }
            panic!("WS closed before PtyInputError arrived");
        })
        .await
        .expect("timed out waiting for PtyInputError on saturated queue");
        assert_eq!(err_evt, "queue_full");

        // Immediately send input to healthy session on the SAME WS and verify prompt echo (< 1.5s).
        let mut healthy_frame = Vec::with_capacity(17 + 13);
        healthy_frame.push(FRAME_PTY_INPUT);
        healthy_frame.extend_from_slice(healthy_id.as_bytes());
        healthy_frame.extend_from_slice(b"HEALTHY_PING\n");
        ws_stream
            .send(TungsteniteMsg::Binary(healthy_frame.into()))
            .await
            .unwrap();

        let echoed = tokio::time::timeout(std::time::Duration::from_millis(1500), async {
            let mut acc = Vec::new();
            while let Some(Ok(msg)) = ws_stream.next().await {
                if let TungsteniteMsg::Binary(bin) = msg
                    && bin.first() == Some(&FRAME_PTY_OUTPUT)
                    && bin.len() >= 17
                    && bin[1..17] == *healthy_id.as_bytes()
                {
                    acc.extend_from_slice(&bin[17..]);
                    if String::from_utf8_lossy(&acc).contains("HEALTHY_PING") {
                        return true;
                    }
                }
            }
            false
        })
        .await
        .expect("healthy session stalled behind blocked session");
        assert!(echoed);

        let _ = core.pty.kill_session(blocked_id);
        let _ = core.pty.kill_session(healthy_id);
        server_task.abort();
    }

    struct MockWsBackend {
        events_tx: broadcast::Sender<WsServerEvent>,
        delay: Duration,
        live_tx: broadcast::Sender<Bytes>,
        full_buffer: std::sync::Mutex<Vec<u8>>,
    }

    impl WsSessionBackend for MockWsBackend {
        fn subscribe_events(&self) -> broadcast::Receiver<WsServerEvent> {
            self.events_tx.subscribe()
        }

        fn subscribe_pty(
            &self,
            _session_id: Uuid,
            from_offset: Option<u64>,
        ) -> WsBoxFuture<'_, Result<WsPtySubscription, WsPtyError>> {
            Box::pin(async move {
                if !self.delay.is_zero() {
                    tokio::time::sleep(self.delay).await;
                }
                let buf = self.full_buffer.lock().unwrap();
                let total = buf.len() as u64;
                let (slice, start, reset) = match from_offset {
                    Some(off) if off <= total => {
                        (Bytes::copy_from_slice(&buf[off as usize..]), off, false)
                    }
                    Some(_) => (Bytes::copy_from_slice(&buf), 0, true),
                    None => (Bytes::copy_from_slice(&buf), 0, false),
                };
                Ok(WsPtySubscription {
                    initial_sync: Some((start, total, reset, false)),
                    snapshot: slice,
                    is_first_subscriber: true,
                    stream: WsPtyStream::Bytes(self.live_tx.subscribe()),
                    guard: None,
                })
            })
        }

        fn write_pty(
            &self,
            _session_id: Uuid,
            _raw_frame: Bytes,
            _payload: Bytes,
            _err_tx: mpsc::Sender<Message>,
        ) -> WsBoxFuture<'_, Result<(), WsPtyError>> {
            Box::pin(async { Ok(()) })
        }

        fn resize_pty(
            &self,
            _session_id: Uuid,
            _cols: u16,
            _rows: u16,
            _raw_frame: Bytes,
            _err_tx: mpsc::Sender<Message>,
        ) -> WsBoxFuture<'_, Result<(), WsPtyError>> {
            Box::pin(async { Ok(()) })
        }
    }

    #[tokio::test]
    async fn slow_subscribe_pty_does_not_block_ping_pong_on_ws() {
        let (events_tx, _) = broadcast::channel(8);
        let (live_tx, _) = broadcast::channel(16);
        let backend = Arc::new(MockWsBackend {
            events_tx,
            delay: Duration::from_millis(300),
            live_tx,
            full_buffer: std::sync::Mutex::new(Vec::new()),
        });
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let srv_backend = Arc::clone(&backend);
        let server_task = tokio::spawn(async move {
            let app = axum::Router::new().route(
                "/ws",
                axum::routing::get(move |ws: WebSocketUpgrade| {
                    let b = Arc::clone(&srv_backend);
                    async move { ws.on_upgrade(move |socket| serve_ws(socket, b)) }
                }),
            );
            axum::serve(listener, app).await.unwrap();
        });

        let (mut ws_stream, _) = connect_async(format!("ws://{addr}/ws")).await.unwrap();
        let _ = ws_stream.next().await;

        let sub = serde_json::to_string(&WsClientEvent::SubscribeSession {
            session_id: Uuid::new_v4().to_string(),
            from_offset: None,
        })
        .unwrap();
        ws_stream
            .send(TungsteniteMsg::Text(sub.into()))
            .await
            .unwrap();

        let ping = serde_json::to_string(&WsClientEvent::Ping { timestamp_ms: 4242 }).unwrap();
        ws_stream
            .send(TungsteniteMsg::Text(ping.into()))
            .await
            .unwrap();

        let pong = tokio::time::timeout(Duration::from_millis(120), async {
            while let Some(Ok(msg)) = ws_stream.next().await {
                if let TungsteniteMsg::Text(txt) = msg
                    && let Ok(WsServerEvent::Pong { timestamp_ms }) =
                        serde_json::from_str::<WsServerEvent>(&txt)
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
    async fn lagged_pty_stream_resyncs_with_cursor_without_losing_bytes() {
        let (events_tx, _) = broadcast::channel(8);
        let (live_tx, _) = broadcast::channel(2);
        let backend = Arc::new(MockWsBackend {
            events_tx,
            delay: Duration::ZERO,
            live_tx: live_tx.clone(),
            full_buffer: std::sync::Mutex::new(b"INIT".to_vec()),
        });
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let srv_backend = Arc::clone(&backend);
        let server_task = tokio::spawn(async move {
            let app = axum::Router::new().route(
                "/ws",
                axum::routing::get(move |ws: WebSocketUpgrade| {
                    let b = Arc::clone(&srv_backend);
                    async move { ws.on_upgrade(move |socket| serve_ws(socket, b)) }
                }),
            );
            axum::serve(listener, app).await.unwrap();
        });

        let sid = Uuid::new_v4();
        let (mut ws_stream, _) = connect_async(format!("ws://{addr}/ws")).await.unwrap();
        let _ = ws_stream.next().await;

        let sub = serde_json::to_string(&WsClientEvent::SubscribeSession {
            session_id: sid.to_string(),
            from_offset: None,
        })
        .unwrap();
        ws_stream
            .send(TungsteniteMsg::Text(sub.into()))
            .await
            .unwrap();

        // Wait until initial snapshot arrives so subscription live_rx is active.
        let mut received = Vec::new();
        tokio::time::timeout(Duration::from_secs(2), async {
            while let Some(Ok(msg)) = ws_stream.next().await {
                if let TungsteniteMsg::Binary(bin) = msg
                    && bin.len() > 17
                {
                    received.extend_from_slice(&bin[17..]);
                    if received.ends_with(b"INIT") {
                        break;
                    }
                }
            }
        })
        .await
        .unwrap();

        // Overflow live_tx (cap=2) while updating full_buffer so Lagged recovers exact delta.
        for chunk in [b"A1".as_slice(), b"B2", b"C3", b"D4"] {
            backend.full_buffer.lock().unwrap().extend_from_slice(chunk);
            let _ = live_tx.send(Bytes::from_static(chunk));
        }

        tokio::time::timeout(Duration::from_secs(2), async {
            while let Some(Ok(msg)) = ws_stream.next().await {
                if let TungsteniteMsg::Binary(bin) = msg
                    && bin.len() > 17
                {
                    received.extend_from_slice(&bin[17..]);
                    if received == b"INITA1B2C3D4" {
                        break;
                    }
                }
            }
        })
        .await
        .expect("timed out recovering missed bytes across lagged PTY broadcast");
        assert_eq!(received, b"INITA1B2C3D4");

        server_task.abort();
    }
}
