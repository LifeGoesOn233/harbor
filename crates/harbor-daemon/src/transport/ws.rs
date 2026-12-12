use std::collections::HashMap;
use std::sync::Arc;

use axum::extract::ws::{Message, WebSocket};
use bytes::{BufMut, Bytes, BytesMut};
use futures_util::{SinkExt, StreamExt};
use harbor_protocol::{
    FRAME_PTY_INPUT, FRAME_PTY_OUTPUT, FRAME_PTY_RESIZE, NodeRef, PROTOCOL_VERSION, WsClientEvent,
    WsServerEvent,
};
use tokio::sync::{broadcast, mpsc};
use uuid::Uuid;

use crate::hub::remote_node::RemoteNodeClient;
use crate::hub::remote_node::client::RemotePtyEvent;
use crate::hub::remote_node::manager::RemotePtySubscription;
use crate::node_core::NodeCore;
use crate::pty::PtyWriteError;
use crate::state::AppState;

const PTY_COALESCE_WINDOW: std::time::Duration = std::time::Duration::from_millis(4);
const PTY_MAX_FRAME_BYTES: usize = 64 * 1024;

pub fn encode_pty_output_frame(session_id: Uuid, chunk: &[u8]) -> Bytes {
    let mut buf = BytesMut::with_capacity(1 + 16 + chunk.len());
    buf.put_u8(FRAME_PTY_OUTPUT);
    buf.put_slice(session_id.as_bytes());
    buf.put_slice(chunk);
    buf.freeze()
}

fn emit_pty_input_error(out_tx: &mpsc::Sender<Message>, uuid: Uuid, code: &str, message: String) {
    let evt = WsServerEvent::PtyInputError {
        session_id: uuid.to_string(),
        code: code.to_string(),
        message,
    };
    if let Ok(txt) = serde_json::to_string(&evt) {
        let _ = out_tx.try_send(Message::Text(txt.into()));
    }
}

async fn resolve_ws_remote_client(hub: &AppState, uuid: Uuid) -> Option<Arc<RemoteNodeClient>> {
    if let Some(client) = hub.nodes.client_for_session(uuid) {
        return Some(client);
    }
    let stored = hub
        .get_stored_session(&uuid.to_string())
        .await
        .ok()
        .flatten()?;
    if matches!(stored.node, NodeRef::Local) {
        return None;
    }
    let client = hub.resolve_remote_client(&stored.node).await.ok()?;
    hub.nodes.register_session(uuid, &client.endpoint);
    Some(client)
}

pub async fn serve_ws(socket: WebSocket, core: NodeCore, hub: Option<AppState>) {
    let (mut ws_sink, mut ws_stream) = socket.split();
    let (out_tx, mut out_rx) = mpsc::channel::<Message>(512);
    // Subscribe before emitting Hello so no broadcast event slips into the gap between handshake and catch-up.
    let mut events_rx = core.events_tx.subscribe();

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

    while let Some(Ok(msg)) = ws_stream.next().await {
        match msg {
            Message::Text(text) => {
                if let Ok(evt) = serde_json::from_str::<WsClientEvent>(&text) {
                    match evt {
                        WsClientEvent::Ping { timestamp_ms } => {
                            if let Ok(pong) =
                                serde_json::to_string(&WsServerEvent::Pong { timestamp_ms })
                            {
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
                                if let Some(sub) = core.subscribe_pty_from(uuid, from_offset) {
                                    // Always emit cursor/snapshot bounds before streaming bytes so both
                                    // Hub->Node peers and browser panes isolate historical replay accurately.
                                    if let Ok(sync_txt) =
                                        serde_json::to_string(&WsServerEvent::PtySync {
                                            session_id: session_id.clone(),
                                            start_offset: sub.start_offset,
                                            end_offset: sub.end_offset,
                                            reset: sub.reset,
                                            already_attached: sub.already_attached,
                                        })
                                        && out_tx
                                            .send(Message::Text(sync_txt.into()))
                                            .await
                                            .is_err()
                                    {
                                        break;
                                    }
                                    let sub_tx = out_tx.clone();
                                    let handle = tokio::spawn(forward_pty_chunks(
                                        uuid,
                                        sub.snapshot,
                                        sub.live_rx,
                                        sub_tx,
                                    ));
                                    pty_subs.insert(uuid, handle);
                                } else if let Some(hub_state) = hub.as_ref()
                                    && let Some(client) =
                                        resolve_ws_remote_client(hub_state, uuid).await
                                    && let Ok(sub) =
                                        hub_state.nodes.subscribe_remote_pty(uuid, &client).await
                                {
                                    if let Some((start_offset, end_offset, reset, already_attached)) =
                                        sub.initial_sync
                                        && let Ok(sync_txt) =
                                            serde_json::to_string(&WsServerEvent::PtySync {
                                                session_id: session_id.clone(),
                                                start_offset,
                                                end_offset,
                                                reset,
                                                already_attached,
                                            })
                                        && out_tx
                                            .send(Message::Text(sync_txt.into()))
                                            .await
                                            .is_err()
                                    {
                                        break;
                                    }
                                    let sub_tx = out_tx.clone();
                                    let handle = tokio::spawn(forward_remote_pty_events(
                                        uuid, session_id, sub, sub_tx,
                                    ));
                                    pty_subs.insert(uuid, handle);
                                }
                            }
                        }
                        WsClientEvent::UnsubscribeSession { session_id } => {
                            if let Ok(uuid) = Uuid::parse_str(&session_id)
                                && let Some(handle) = pty_subs.remove(&uuid)
                            {
                                handle.abort();
                            }
                        }
                    }
                }
            }
            Message::Binary(data) => {
                if data.len() >= 17 {
                    let frame_type = data[0];
                    if let Ok(uuid) = Uuid::from_slice(&data[1..17]) {
                        let payload = &data[17..];
                        let handled_locally = match frame_type {
                            FRAME_PTY_INPUT => match core.try_write_pty_input(uuid, payload) {
                                Ok(()) => true,
                                Err(PtyWriteError::NotFound) => false,
                                Err(err @ (PtyWriteError::QueueFull | PtyWriteError::Timeout)) => {
                                    tracing::warn!(session_id = %uuid, %err, "Local PTY input queue saturated");
                                    emit_pty_input_error(
                                        &out_tx,
                                        uuid,
                                        "queue_full",
                                        err.to_string(),
                                    );
                                    true
                                }
                                Err(err @ (PtyWriteError::Closed | PtyWriteError::Io(_))) => {
                                    tracing::warn!(session_id = %uuid, %err, "Local PTY input rejected");
                                    emit_pty_input_error(
                                        &out_tx,
                                        uuid,
                                        "pty_write_error",
                                        err.to_string(),
                                    );
                                    true
                                }
                            },
                            FRAME_PTY_RESIZE if payload.len() >= 4 => {
                                let cols = u16::from_be_bytes([payload[0], payload[1]]);
                                let rows = u16::from_be_bytes([payload[2], payload[3]]);
                                match core.resize_pty(uuid, cols, rows) {
                                    Ok(()) => true,
                                    Err(PtyWriteError::NotFound) => false,
                                    Err(err) => {
                                        tracing::warn!(session_id = %uuid, %err, "Local PTY resize failed");
                                        true
                                    }
                                }
                            }
                            _ => false,
                        };
                        if !handled_locally
                            && matches!(frame_type, FRAME_PTY_INPUT | FRAME_PTY_RESIZE)
                            && let Some(hub_state) = hub.as_ref()
                        {
                            let ready_now = hub_state
                                .nodes
                                .client_for_session(uuid)
                                .is_some_and(|c| c.is_ready());
                            if !ready_now
                                && let Ok(Some(stored)) =
                                    hub_state.get_stored_session(&uuid.to_string()).await
                                && let NodeRef::Ssh { ssh_host } = stored.node
                            {
                                let ssh_mgr = hub_state.ssh_bootstrap.clone();
                                tokio::spawn(async move {
                                    let _ = ssh_mgr.ensure_node(&ssh_host).await;
                                });
                            }
                            if let Err(err) = hub_state.nodes.enqueue_remote_binary(
                                uuid,
                                data,
                                Some(out_tx.clone()),
                            ) {
                                tracing::warn!(
                                    session_id = %uuid,
                                    %err,
                                    "Remote PTY binary frame delivery failed"
                                );
                                if frame_type == FRAME_PTY_INPUT {
                                    emit_pty_input_error(&out_tx, uuid, "remote_error", err);
                                }
                            }
                        }
                    }
                }
            }
            Message::Close(_) => break,
            _ => {}
        }
    }

    for (_, handle) in pty_subs {
        handle.abort();
    }
    events_task.abort();
    writer_task.abort();
}

async fn forward_pty_chunks(
    uuid: Uuid,
    snapshot: Bytes,
    mut live_rx: broadcast::Receiver<Bytes>,
    sub_tx: mpsc::Sender<Message>,
) {
    for slice in snapshot.chunks(PTY_MAX_FRAME_BYTES) {
        let frame = encode_pty_output_frame(uuid, slice);
        if sub_tx.send(Message::Binary(frame)).await.is_err() {
            return;
        }
    }
    let mut pending = BytesMut::with_capacity(8192);
    loop {
        let first = match live_rx.recv().await {
            Ok(chunk) => chunk,
            Err(broadcast::error::RecvError::Lagged(_)) => continue,
            Err(_) => break,
        };
        pending.clear();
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
                            Err(broadcast::error::RecvError::Lagged(_)) => continue,
                            Err(_) => break,
                        }
                    }
                }
            }
        }

        for slice in pending.chunks(PTY_MAX_FRAME_BYTES) {
            let frame = encode_pty_output_frame(uuid, slice);
            if sub_tx.send(Message::Binary(frame)).await.is_err() {
                return;
            }
        }
    }
}

async fn send_remote_sync(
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

async fn forward_remote_pty_events(
    uuid: Uuid,
    session_id: String,
    mut sub: RemotePtySubscription,
    sub_tx: mpsc::Sender<Message>,
) {
    let _hold = sub.guard;
    for slice in sub.snapshot.chunks(PTY_MAX_FRAME_BYTES) {
        let frame = encode_pty_output_frame(uuid, slice);
        if sub_tx.send(Message::Binary(frame)).await.is_err() {
            return;
        }
    }

    let mut pending = BytesMut::with_capacity(8192);
    loop {
        let first = match sub.live_rx.recv().await {
            Ok(RemotePtyEvent::Sync {
                start_offset,
                end_offset,
                reset,
                already_attached,
            }) => {
                if !send_remote_sync(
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
            Ok(RemotePtyEvent::Chunk(chunk)) => chunk,
            Err(broadcast::error::RecvError::Lagged(_)) => continue,
            Err(_) => break,
        };

        pending.clear();
        pending.extend_from_slice(&first);
        let mut deferred_sync: Option<(u64, u64, bool, bool)> = None;

        if pending.len() < PTY_MAX_FRAME_BYTES {
            let timer = tokio::time::sleep(PTY_COALESCE_WINDOW);
            tokio::pin!(timer);
            loop {
                tokio::select! {
                    _ = &mut timer => break,
                    res = sub.live_rx.recv() => {
                        match res {
                            Ok(RemotePtyEvent::Chunk(chunk)) => {
                                pending.extend_from_slice(&chunk);
                                if pending.len() >= PTY_MAX_FRAME_BYTES {
                                    break;
                                }
                            }
                            Ok(RemotePtyEvent::Sync { start_offset, end_offset, reset, already_attached }) => {
                                deferred_sync = Some((start_offset, end_offset, reset, already_attached));
                                break;
                            }
                            Err(broadcast::error::RecvError::Lagged(_)) => continue,
                            Err(_) => break,
                        }
                    }
                }
            }
        }

        for slice in pending.chunks(PTY_MAX_FRAME_BYTES) {
            let frame = encode_pty_output_frame(uuid, slice);
            if sub_tx.send(Message::Binary(frame)).await.is_err() {
                return;
            }
        }
        if let Some((start_offset, end_offset, reset, already_attached)) = deferred_sync
            && !send_remote_sync(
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
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::extract::ws::WebSocketUpgrade;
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
                    async move { ws.on_upgrade(move |socket| serve_ws(socket, c, None)) }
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
                    async move { ws.on_upgrade(move |socket| serve_ws(socket, c, None)) }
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
}
