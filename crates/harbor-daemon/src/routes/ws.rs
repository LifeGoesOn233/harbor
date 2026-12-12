use std::sync::Arc;

use axum::extract::State;
use axum::extract::ws::{Message, WebSocketUpgrade};
use axum::response::IntoResponse;
use bytes::Bytes;
use harbor_protocol::{NodeRef, WsServerEvent};
use tokio::sync::{broadcast, mpsc};
use uuid::Uuid;

use crate::hub::remote_node::RemoteNodeClient;
use crate::state::AppState;
use crate::transport::ws::{
    WsBoxFuture, WsPtyError, WsPtyStream, WsPtySubscription, WsSessionBackend, serve_ws,
};

#[derive(Clone)]
struct HubWsBackend(AppState);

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

impl WsSessionBackend for HubWsBackend {
    fn subscribe_events(&self) -> broadcast::Receiver<WsServerEvent> {
        self.0.events_tx.subscribe()
    }

    fn subscribe_pty(
        &self,
        session_id: Uuid,
        from_offset: Option<u64>,
    ) -> WsBoxFuture<'_, Result<WsPtySubscription, WsPtyError>> {
        Box::pin(async move {
            match self
                .0
                .local_core
                .subscribe_pty(session_id, from_offset)
                .await
            {
                Ok(sub) => return Ok(sub),
                Err(WsPtyError::NotFound) => {}
                Err(err) => return Err(err),
            }
            let client = resolve_ws_remote_client(&self.0, session_id)
                .await
                .ok_or(WsPtyError::NotFound)?;
            let sub = self
                .0
                .nodes
                .subscribe_remote_pty_from(session_id, from_offset, &client)
                .await
                .map_err(WsPtyError::Unavailable)?;
            Ok(WsPtySubscription {
                initial_sync: sub.initial_sync,
                snapshot: sub.snapshot,
                is_first_subscriber: sub.is_first_subscriber,
                stream: WsPtyStream::Events(sub.live_rx),
                guard: Some(Box::new(sub.guard)),
            })
        })
    }

    fn write_pty(
        &self,
        session_id: Uuid,
        raw_frame: Bytes,
        payload: Bytes,
        err_tx: mpsc::Sender<Message>,
    ) -> WsBoxFuture<'_, Result<(), WsPtyError>> {
        Box::pin(async move {
            match self
                .0
                .local_core
                .write_pty(session_id, raw_frame.clone(), payload, err_tx.clone())
                .await
            {
                Ok(()) => return Ok(()),
                Err(WsPtyError::NotFound) => {}
                Err(err) => return Err(err),
            }
            let ready_now = self
                .0
                .nodes
                .client_for_session(session_id)
                .is_some_and(|c| c.is_ready());
            if !ready_now {
                let hub_bg = self.0.clone();
                tokio::spawn(async move {
                    if let Ok(Some(stored)) =
                        hub_bg.get_stored_session(&session_id.to_string()).await
                        && let NodeRef::Ssh { ssh_host } = stored.node
                    {
                        let _ = hub_bg.ssh_bootstrap.ensure_node(&ssh_host).await;
                    }
                });
            }
            self.0
                .nodes
                .enqueue_remote_binary(session_id, raw_frame, Some(err_tx))
                .map(|_| ())
                .map_err(WsPtyError::Unavailable)
        })
    }

    fn resize_pty(
        &self,
        session_id: Uuid,
        cols: u16,
        rows: u16,
        raw_frame: Bytes,
        err_tx: mpsc::Sender<Message>,
    ) -> WsBoxFuture<'_, Result<(), WsPtyError>> {
        Box::pin(async move {
            match self
                .0
                .local_core
                .resize_pty(session_id, cols, rows)
                .map_err(WsPtyError::from)
            {
                Ok(()) => return Ok(()),
                Err(WsPtyError::NotFound) => {}
                Err(err) => return Err(err),
            }
            self.0
                .nodes
                .enqueue_remote_binary(session_id, raw_frame, Some(err_tx))
                .map(|_| ())
                .map_err(WsPtyError::Unavailable)
        })
    }
}

pub(super) async fn ws_handler(
    ws: WebSocketUpgrade,
    State(state): State<AppState>,
) -> impl IntoResponse {
    let backend = Arc::new(HubWsBackend(state));
    ws.on_upgrade(move |socket| serve_ws(socket, backend))
}
