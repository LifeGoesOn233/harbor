use std::collections::HashMap;

use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::State;
use axum::response::IntoResponse;
use bytes::{BufMut, Bytes, BytesMut};
use futures_util::{SinkExt, StreamExt};
use harbor_protocol::{
    FRAME_PTY_INPUT, FRAME_PTY_OUTPUT, FRAME_PTY_RESIZE, PROTOCOL_VERSION, WsClientEvent,
    WsServerEvent,
};
use tokio::sync::{broadcast, mpsc};
use uuid::Uuid;

use crate::node::NodeManager;
use crate::pty::PtyManager;
use crate::state::AppState;

const PTY_COALESCE_WINDOW: std::time::Duration = std::time::Duration::from_millis(4);
const PTY_MAX_FRAME_BYTES: usize = 64 * 1024;

fn encode_pty_output_frame(session_id: Uuid, chunk: &[u8]) -> Bytes {
    let mut buf = BytesMut::with_capacity(1 + 16 + chunk.len());
    buf.put_u8(FRAME_PTY_OUTPUT);
    buf.put_slice(session_id.as_bytes());
    buf.put_slice(chunk);
    buf.freeze()
}

pub(super) async fn ws_handler(
    ws: WebSocketUpgrade,
    State(state): State<AppState>,
) -> impl IntoResponse {
    ws.on_upgrade(move |socket| serve_ws(socket, state.pty, state.events_tx, Some(state.nodes)))
}

pub async fn serve_ws(
    socket: WebSocket,
    pty: PtyManager,
    events_tx: broadcast::Sender<WsServerEvent>,
    nodes: Option<NodeManager>,
) {
    let (mut ws_sink, mut ws_stream) = socket.split();
    let (out_tx, mut out_rx) = mpsc::channel::<Message>(512);
    // Subscribe before emitting Hello so no broadcast event slips into the gap between handshake and catch-up.
    let mut events_rx = events_tx.subscribe();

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
                        && events_out_tx.send(Message::Text(text.into())).await.is_err()
                    {
                        break;
                    }
                }
                Err(broadcast::error::RecvError::Lagged(skipped)) => {
                    tracing::warn!(skipped, "WebSocket client lagged behind broadcast events; requesting resync");
                    if let Ok(text) = serde_json::to_string(&WsServerEvent::ResyncRequired)
                        && events_out_tx.send(Message::Text(text.into())).await.is_err()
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
                        WsClientEvent::SubscribeSession { session_id } => {
                            if let Ok(uuid) = Uuid::parse_str(&session_id) {
                                if let Some(prev) = pty_subs.remove(&uuid) {
                                    prev.abort();
                                }
                                if let Some((snapshot, mut live_rx)) = pty.subscribe(uuid) {
                                    let sub_tx = out_tx.clone();
                                    let handle = tokio::spawn(async move {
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
                                                Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {
                                                    continue;
                                                }
                                                Err(_) => break,
                                            };
                                            pending.clear();
                                            pending.extend_from_slice(&first);

                                            if pending.len() < PTY_MAX_FRAME_BYTES {
                                                let timer =
                                                    tokio::time::sleep(PTY_COALESCE_WINDOW);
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
                                                                Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {
                                                                    continue;
                                                                }
                                                                Err(_) => break,
                                                            }
                                                        }
                                                    }
                                                }
                                            }

                                            for slice in pending.chunks(PTY_MAX_FRAME_BYTES) {
                                                let frame = encode_pty_output_frame(uuid, slice);
                                                if sub_tx
                                                    .send(Message::Binary(frame))
                                                    .await
                                                    .is_err()
                                                {
                                                    return;
                                                }
                                            }
                                        }
                                    });
                                    pty_subs.insert(uuid, handle);
                                } else if let Some(node_mgr) = nodes.as_ref()
                                    && let Some(client) = node_mgr.client_for_session(uuid)
                                    && let Ok(mut remote_rx) = client.subscribe_pty_stream(uuid).await
                                {
                                    let sub_tx = out_tx.clone();
                                    let handle = tokio::spawn(async move {
                                        while let Some(frame) = remote_rx.recv().await {
                                            if sub_tx.send(Message::Binary(frame)).await.is_err() {
                                                break;
                                            }
                                        }
                                    });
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
                            FRAME_PTY_INPUT => pty.write_input(uuid, payload).is_ok(),
                            FRAME_PTY_RESIZE if payload.len() >= 4 => {
                                let cols = u16::from_be_bytes([payload[0], payload[1]]);
                                let rows = u16::from_be_bytes([payload[2], payload[3]]);
                                pty.resize(uuid, cols, rows).is_ok()
                            }
                            _ => false,
                        };
                        if !handled_locally
                            && matches!(frame_type, FRAME_PTY_INPUT | FRAME_PTY_RESIZE)
                            && let Some(node_mgr) = nodes.as_ref()
                        {
                            node_mgr.forward_binary_if_remote(uuid, data);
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

#[cfg(test)]
mod tests {
    use super::*;
    use tokio_tungstenite::connect_async;
    use tokio_tungstenite::tungstenite::Message as TungsteniteMsg;

    #[tokio::test]
    async fn lagged_broadcast_emits_resync_required_and_keeps_streaming() {
        let (events_tx, _) = broadcast::channel::<WsServerEvent>(2);
        let pty = PtyManager::new(events_tx.clone(), String::new());
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();

        let tx_server = events_tx.clone();
        let pty_server = pty.clone();
        let server_task = tokio::spawn(async move {
            let app = axum::Router::new().route(
                "/ws",
                axum::routing::get(move |ws: WebSocketUpgrade| {
                    let pty = pty_server.clone();
                    let tx = tx_server.clone();
                    async move { ws.on_upgrade(move |socket| serve_ws(socket, pty, tx, None)) }
                }),
            );
            axum::serve(listener, app).await.unwrap();
        });

        let (mut ws_stream, _) = connect_async(format!("ws://{addr}/ws")).await.unwrap();
        // Wait for Hello so we know `events_tx.subscribe()` has happened on the server.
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

        // Overflow the capacity-2 broadcast channel before the WS events task drains.
        for i in 0..8 {
            let _ = events_tx.send(WsServerEvent::SessionsChanged {
                project_id: format!("p-{i}"),
            });
        }

        // Send a final sentinel event after the burst; client must receive ResyncRequired AND continue receiving events.
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        let _ = events_tx.send(WsServerEvent::ProjectsChanged);

        let mut saw_resync = false;
        let mut saw_after = false;
        let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(3);
        while tokio::time::Instant::now() < deadline && (!saw_resync || !saw_after) {
            let next_msg = tokio::time::timeout(std::time::Duration::from_secs(2), ws_stream.next())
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
        assert!(saw_after, "expected WS events to continue after ResyncRequired");

        server_task.abort();
    }
}
