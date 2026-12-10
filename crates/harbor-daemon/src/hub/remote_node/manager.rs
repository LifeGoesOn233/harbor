use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex as StdMutex};

use bytes::Bytes;
use futures_util::future::join_all;
use harbor_protocol::{SessionSummary, WsClientEvent};
use tokio::sync::broadcast;
use uuid::Uuid;

use super::client::{
    PtyChannel, RemoteNodeClient, RemotePtyEvent, SharedPtyHub, SharedSessionRoutes,
    normalize_endpoint,
};

const DEFAULT_OUTBOUND_QUEUE_CAP: usize = 512;

/// Drop guard releasing the subscriber refcount on `NodeManager`'s shared `pty_hub`.
pub struct PtyUnsubGuard {
    session_id: Uuid,
    manager: NodeManager,
}

impl Drop for PtyUnsubGuard {
    fn drop(&mut self) {
        let unsub_ep = {
            let mut hub = self.manager.pty_hub.lock().expect("pty hub lock");
            if let Some(ch) = hub.get_mut(&self.session_id) {
                ch.active_subscribers = ch.active_subscribers.saturating_sub(1);
                if ch.active_subscribers == 0 {
                    let prev_ep = ch.subscribed_endpoint.take();
                    hub.remove(&self.session_id);
                    prev_ep
                } else {
                    None
                }
            } else {
                None
            }
        };
        if let Some(ep) = unsub_ep {
            let mgr = self.manager.clone();
            let sid = self.session_id;
            let client = mgr
                .client_for_session(sid)
                .or_else(|| mgr.clients.lock().expect("node clients lock").get(&ep).cloned());
            if let Some(c) = client
                && let Ok(handle) = tokio::runtime::Handle::try_current()
            {
                handle.spawn(async move {
                    let _ = c
                        .send_control_event(WsClientEvent::UnsubscribeSession {
                            session_id: sid.to_string(),
                        })
                        .await;
                });
            }
        }
    }
}

/// Multiplexed Hub-side subscription to one remote Node PTY stream.
pub struct RemotePtySubscription {
    pub initial_sync: Option<(u64, u64, bool, bool)>,
    pub snapshot: Bytes,
    pub is_first_subscriber: bool,
    pub live_rx: broadcast::Receiver<RemotePtyEvent>,
    pub guard: PtyUnsubGuard,
}

/// Manages deduplicated Hub→Node client connections, per-endpoint Bearer tokens,
/// `session_id -> endpoint` routing, and shared session-keyed remote PTY channels.
#[derive(Clone)]
pub struct NodeManager {
    clients: Arc<StdMutex<HashMap<String, Arc<RemoteNodeClient>>>>,
    session_routes: SharedSessionRoutes,
    pty_hub: SharedPtyHub,
    events_tx: broadcast::Sender<harbor_protocol::WsServerEvent>,
    endpoint_tokens: Arc<StdMutex<HashMap<String, String>>>,
    fallback_auth_token: Option<String>,
    outbound_capacity: usize,
}

impl NodeManager {
    #[cfg(test)]
    pub fn new(events_tx: broadcast::Sender<harbor_protocol::WsServerEvent>) -> Self {
        Self::new_with_auth_map(events_tx, HashMap::new(), None)
    }

    pub fn new_with_auth_map(
        events_tx: broadcast::Sender<harbor_protocol::WsServerEvent>,
        raw_endpoint_tokens: HashMap<String, String>,
        fallback_auth_token: Option<String>,
    ) -> Self {
        let mut normalized = HashMap::with_capacity(raw_endpoint_tokens.len());
        for (ep, tok) in raw_endpoint_tokens {
            let ne = normalize_endpoint(&ep);
            let nt = tok.trim().to_string();
            if !ne.is_empty() && !nt.is_empty() {
                normalized.insert(ne, nt);
            }
        }
        Self {
            clients: Arc::new(StdMutex::new(HashMap::new())),
            session_routes: Arc::new(StdMutex::new(HashMap::new())),
            pty_hub: Arc::new(StdMutex::new(HashMap::new())),
            events_tx,
            endpoint_tokens: Arc::new(StdMutex::new(normalized)),
            fallback_auth_token: fallback_auth_token
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty()),
            outbound_capacity: DEFAULT_OUTBOUND_QUEUE_CAP,
        }
    }

    #[cfg(test)]
    pub(crate) fn with_outbound_capacity(mut self, cap: usize) -> Self {
        self.outbound_capacity = cap.max(1);
        self
    }

    fn resolve_direct_token(&self, norm_endpoint: &str) -> Option<String> {
        let map = self.endpoint_tokens.lock().expect("endpoint tokens lock");
        if let Some(tok) = map.get(norm_endpoint) {
            return Some(tok.clone());
        }
        // Only apply a single fallback token when no explicit per-endpoint mapping was configured,
        // so unrelated endpoints never receive another node's secret.
        if map.is_empty() {
            self.fallback_auth_token.clone()
        } else {
            None
        }
    }

    pub fn client_for(&self, endpoint: &str) -> Arc<RemoteNodeClient> {
        let norm = normalize_endpoint(endpoint);
        let mut map = self.clients.lock().expect("node clients lock");
        map.entry(norm.clone())
            .or_insert_with(|| {
                let tok = self.resolve_direct_token(&norm);
                Arc::new(RemoteNodeClient::new_with_shared(
                    norm,
                    tok,
                    None,
                    self.events_tx.clone(),
                    Arc::clone(&self.pty_hub),
                    Arc::clone(&self.session_routes),
                    self.outbound_capacity,
                ))
            })
            .clone()
    }

    /// Registers or replaces a normalized endpoint client with explicit Bearer auth & SSH attribution.
    pub fn register_client(
        &self,
        endpoint: &str,
        auth_token: Option<String>,
        ssh_host: Option<String>,
    ) -> Arc<RemoteNodeClient> {
        let norm = normalize_endpoint(endpoint);
        let prev = {
            let mut map = self.clients.lock().expect("node clients lock");
            if let Some(existing) = map.get(&norm)
                && existing.auth_token() == auth_token.as_deref()
                && existing.ssh_host == ssh_host
            {
                return existing.clone();
            }
            let client = Arc::new(RemoteNodeClient::new_with_shared(
                norm.clone(),
                auth_token,
                ssh_host,
                self.events_tx.clone(),
                Arc::clone(&self.pty_hub),
                Arc::clone(&self.session_routes),
                self.outbound_capacity,
            ));
            let old = map.insert(norm, client.clone());
            (old, client)
        };
        if let Some(old_client) = prev.0 {
            tokio::spawn(async move {
                old_client.shutdown().await;
            });
        }
        prev.1
    }

    /// Rebinds all routes/channels when an SSH control tunnel is replaced with a new local endpoint
    /// so open browser terminal tabs stay attached without duplicating scrollback or losing live chunks.
    pub fn rebind_ssh_host_endpoint(
        &self,
        ssh_host: &str,
        old_endpoint: Option<&str>,
        new_endpoint: &str,
        auth_token: Option<String>,
    ) -> Arc<RemoteNodeClient> {
        let new_norm = normalize_endpoint(new_endpoint);
        let mut stale_endpoints: Vec<String> = Vec::new();
        if let Some(ep) = old_endpoint.map(normalize_endpoint).filter(|s| !s.is_empty()) {
            stale_endpoints.push(ep);
        }
        {
            let map = self.clients.lock().expect("node clients lock");
            for (ep, client) in map.iter() {
                if client.ssh_host.as_deref() == Some(ssh_host)
                    && ep != &new_norm
                    && !stale_endpoints.contains(ep)
                {
                    stale_endpoints.push(ep.clone());
                }
            }
        }

        // 1. Update routes first so the new client sees every session assigned to it on connect.
        let mut affected_sessions = Vec::new();
        {
            let mut routes = self.session_routes.lock().expect("session routes lock");
            if !stale_endpoints.is_empty() {
                for (sid, ep) in routes.iter_mut() {
                    if stale_endpoints.iter().any(|old| old == ep) {
                        *ep = new_norm.clone();
                        affected_sessions.push(*sid);
                    }
                }
            }
        }

        // 2. Mark affected active PTY channels as needing subscription on the new endpoint,
        // retaining `synced_offset` and `output_tx` so open browser tabs keep receiving seamlessly.
        {
            let mut hub = self.pty_hub.lock().expect("pty hub lock");
            for sid in &affected_sessions {
                if let Some(ch) = hub.get_mut(sid) {
                    ch.subscribed_endpoint = None;
                }
            }
            if !stale_endpoints.is_empty() {
                for ch in hub.values_mut() {
                    if let Some(sub_ep) = ch.subscribed_endpoint.as_deref()
                        && stale_endpoints.iter().any(|old| old == sub_ep)
                    {
                        ch.subscribed_endpoint = None;
                    }
                }
            }
        }

        // 3. Register new client (spawns WS loop which sends SubscribeSession with from_offset on connect).
        let client = self.register_client(&new_norm, auth_token, Some(ssh_host.to_string()));

        // 4. Tear down all old endpoint clients for this SSH host that differ from `new_norm`.
        let mut removed = Vec::new();
        {
            let mut map = self.clients.lock().expect("node clients lock");
            for old_ep in &stale_endpoints {
                if old_ep != &new_norm
                    && let Some(c) = map.remove(old_ep)
                {
                    removed.push(c);
                }
            }
        }
        for c in removed {
            tokio::spawn(async move {
                c.shutdown().await;
            });
        }
        client
    }

    /// Pre-warms in-memory `session_routes` and direct node clients from persisted SQLite records on startup.
    pub fn warm_routes(&self, routes: Vec<(Uuid, String)>, endpoints: Vec<String>) {
        {
            let mut map = self.session_routes.lock().expect("session routes lock");
            for (id, ep) in routes {
                map.insert(id, normalize_endpoint(&ep));
            }
        }
        for ep in endpoints {
            let _ = self.client_for(&ep);
        }
    }

    pub fn register_session(&self, session_id: Uuid, endpoint: &str) {
        let norm = normalize_endpoint(endpoint);
        self.session_routes
            .lock()
            .expect("session routes lock")
            .insert(session_id, norm);
    }

    pub fn unregister_session(&self, session_id: Uuid) {
        self.session_routes
            .lock()
            .expect("session routes lock")
            .remove(&session_id);
        let mut hub = self.pty_hub.lock().expect("pty hub lock");
        hub.remove(&session_id);
    }

    pub fn client_for_session(&self, session_id: Uuid) -> Option<Arc<RemoteNodeClient>> {
        let endpoint = {
            let routes = self.session_routes.lock().expect("session routes lock");
            routes.get(&session_id).cloned()
        }?;
        let map = self.clients.lock().expect("node clients lock");
        map.get(&endpoint).cloned()
    }

    /// Subscribes a browser tab to `session_id` on `NodeManager`'s shared channel.
    /// `subscribed_endpoint` is updated ONLY after `SubscribeSession` is committed to `out_tx`.
    pub async fn subscribe_remote_pty(
        &self,
        session_id: Uuid,
        client: &RemoteNodeClient,
    ) -> Result<RemotePtySubscription, String> {
        self.register_session(session_id, &client.endpoint);
        let (initial_sync, snapshot, is_first_subscriber, live_rx, need_sub_from) = {
            let mut hub = self.pty_hub.lock().expect("pty hub lock");
            let ch = hub.entry(session_id).or_insert_with(PtyChannel::new);
            let is_first_subscriber = ch.active_subscribers == 0;
            ch.active_subscribers += 1;
            let live_rx = ch.output_tx.subscribe();
            let need = if ch.subscribed_endpoint.as_deref() != Some(client.endpoint.as_str()) {
                Some(ch.synced_offset)
            } else {
                None
            };
            if let Some(synced_off) = ch.synced_offset {
                let snapshot = ch.snapshot_bytes();
                let start_offset = synced_off.saturating_sub(snapshot.len() as u64);
                let end_offset = synced_off.max(ch.target_end_offset);
                (
                    Some((start_offset, end_offset, false, true)),
                    snapshot,
                    is_first_subscriber,
                    live_rx,
                    need,
                )
            } else {
                (None, Bytes::new(), is_first_subscriber, live_rx, need)
            }
        };

        if let Some(from_offset) = need_sub_from {
            if let Err(err) = client
                .send_control_event(WsClientEvent::SubscribeSession {
                    session_id: session_id.to_string(),
                    from_offset,
                })
                .await
            {
                let mut hub = self.pty_hub.lock().expect("pty hub lock");
                if let Some(ch) = hub.get_mut(&session_id) {
                    ch.active_subscribers = ch.active_subscribers.saturating_sub(1);
                    if ch.active_subscribers == 0 {
                        hub.remove(&session_id);
                    }
                }
                return Err(err);
            }
            let mut hub = self.pty_hub.lock().expect("pty hub lock");
            if let Some(ch) = hub.get_mut(&session_id) {
                ch.subscribed_endpoint = Some(client.endpoint.clone());
            }
        }

        Ok(RemotePtySubscription {
            initial_sync,
            snapshot,
            is_first_subscriber,
            live_rx,
            guard: PtyUnsubGuard {
                session_id,
                manager: self.clone(),
            },
        })
    }

    pub async fn forward_binary_if_remote(
        &self,
        session_id: Uuid,
        frame: Bytes,
    ) -> Result<bool, String> {
        let Some(client) = self.client_for_session(session_id) else {
            return Ok(false);
        };
        client.send_binary_frame(frame).await?;
        Ok(true)
    }

    /// Synchronizes sessions across all provided endpoints in parallel (`join_all`).
    pub async fn sync_sessions(&self, endpoints: &[String]) -> Vec<SessionSummary> {
        let unique: HashSet<String> = endpoints.iter().map(|e| normalize_endpoint(e)).collect();
        let clients: Vec<(String, Arc<RemoteNodeClient>)> = unique
            .into_iter()
            .map(|ep| {
                let c = self.client_for(&ep);
                (ep, c)
            })
            .collect();

        let results = join_all(clients.iter().map(|(ep, client)| async move {
            let res = client.list_sessions().await;
            (ep.as_str(), client, res)
        }))
        .await;

        let mut all = Vec::new();
        for (ep, client, res) in results {
            match res {
                Ok(sessions) => {
                    for s in &sessions {
                        if let Ok(uuid) = Uuid::parse_str(&s.id) {
                            self.register_session(uuid, ep);
                        }
                    }
                    all.extend(sessions);
                }
                Err(_) => {
                    all.extend(client.cached_sessions());
                }
            }
        }
        all
    }

    pub fn known_endpoints(&self) -> Vec<String> {
        self.clients
            .lock()
            .expect("node clients lock")
            .keys()
            .cloned()
            .collect()
    }

    pub fn node_statuses(&self) -> Vec<(String, bool, Option<String>)> {
        let mut statuses: Vec<_> = self
            .clients
            .lock()
            .expect("node clients lock")
            .iter()
            .map(|(endpoint, client)| (endpoint.clone(), client.is_connected(), client.last_error()))
            .collect();
        statuses.sort_by(|a, b| a.0.cmp(&b.0));
        statuses
    }

    pub async fn remove_client(&self, endpoint: &str) {
        let norm = normalize_endpoint(endpoint);
        let removed = self
            .clients
            .lock()
            .expect("node clients lock")
            .remove(&norm);
        if let Some(c) = removed {
            c.shutdown().await;
        }
    }

    pub async fn shutdown_all(&self) {
        let all_clients: Vec<Arc<RemoteNodeClient>> = {
            let mut map = self.clients.lock().expect("node clients lock");
            map.drain().map(|(_, c)| c).collect()
        };
        self.session_routes
            .lock()
            .expect("session routes lock")
            .clear();
        self.pty_hub.lock().expect("pty hub lock").clear();
        for client in all_clients {
            client.shutdown().await;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::time::Duration;

    use axum::extract::State;
    use axum::extract::ws::WebSocketUpgrade;
    use axum::http::StatusCode;
    use axum::response::IntoResponse;
    use axum::routing::{get, post};
    use axum::{Json, Router};
    use futures_util::StreamExt;
    use harbor_protocol::{
        AgentHookRequest, ApiError, NodeRef, PROTOCOL_VERSION, SessionCapabilities,
        TurnState, WsClientEvent, WsServerEvent,
    };

    use crate::node::{NodeRuntime, NodeServerConfig};
    use crate::transport::ws::encode_pty_output_frame;

    #[cfg(unix)]
    #[tokio::test]
    async fn reconnect_uses_owner_snapshot_without_replaying_notifications() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let endpoint = format!("http://{}", listener.local_addr().unwrap());
        let dir = tempfile::tempdir().unwrap();
        let node = NodeRuntime::open_with_config(
            dir.path().to_path_buf(),
            endpoint.clone(),
            NodeServerConfig {
                auth_token: None,
                ..Default::default()
            },
        );
        let (online, availability) = tokio::sync::watch::channel(true);
        let ws_node = node.clone();
        let sockets = availability.clone();

        async fn test_list_sessions(State(n): State<NodeRuntime>) -> Json<Vec<SessionSummary>> {
            Json(n.core.list_sessions(None))
        }
        async fn test_create_session(
            State(n): State<NodeRuntime>,
            Json(req): Json<harbor_protocol::NodeCreateSessionRequest>,
        ) -> Result<(StatusCode, Json<SessionSummary>), crate::node_core::NodeCoreErr> {
            n.core
                .create_remote_session(req)
                .map(|s| (StatusCode::CREATED, Json(s)))
        }
        async fn test_agent_hook(
            State(n): State<NodeRuntime>,
            Json(req): Json<AgentHookRequest>,
        ) -> Result<StatusCode, crate::node_core::NodeCoreErr> {
            n.core.apply_hook(&req).map(|_| StatusCode::NO_CONTENT)
        }

        let inner = Router::new()
            .route(
                "/node/sessions",
                get(test_list_sessions).post(test_create_session),
            )
            .route("/node/hooks/agent", post(test_agent_hook))
            .with_state(node.clone())
            .route(
                "/node/ws",
                get(move |ws: WebSocketUpgrade| {
                    let mut available = sockets.clone();
                    available.borrow_and_update();
                    let ws_node = ws_node.clone();
                    async move {
                        ws.on_upgrade(move |mut socket| async move {
                            let mut events = ws_node.core.events_tx.subscribe();
                            let hello = serde_json::to_string(&WsServerEvent::Hello {
                                version: "test".into(),
                                protocol_version: PROTOCOL_VERSION,
                            })
                            .unwrap();
                            if socket
                                .send(axum::extract::ws::Message::Text(hello.into()))
                                .await
                                .is_err()
                            {
                                return;
                            }
                            loop {
                                tokio::select! {
                                    _ = available.changed() => break,
                                    Ok(event) = events.recv() => {
                                        let text = serde_json::to_string(&event).unwrap();
                                        if socket.send(axum::extract::ws::Message::Text(text.into())).await.is_err() {
                                            break;
                                        }
                                    }
                                }
                            }
                        })
                    }
                }),
            );
        let app = Router::new()
            .fallback_service(inner)
            .layer(axum::middleware::from_fn(
                move |req: axum::extract::Request, next: axum::middleware::Next| {
                    let reachable = *availability.borrow();
                    async move {
                        if !reachable {
                            return StatusCode::SERVICE_UNAVAILABLE.into_response();
                        }
                        next.run(req).await
                    }
                },
            ));
        let server = tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });

        let (tx, mut events) = broadcast::channel(128);
        let nodes = NodeManager::new(tx);
        let client = nodes.client_for(&endpoint);
        let wait_connected = |wanted| {
            let client = client.clone();
            async move {
                tokio::time::timeout(Duration::from_secs(8), async {
                    while client.is_connected() != wanted {
                        tokio::time::sleep(Duration::from_millis(10)).await;
                    }
                })
                .await
                .unwrap();
            }
        };
        wait_connected(true).await;

        let session = client
            .spawn_session(
                serde_json::from_value(
                    serde_json::json!({"project_id":"p","root_path":"/tmp","command":"/bin/cat"}),
                )
                .unwrap(),
            )
            .await
            .unwrap();
        let mut hook: AgentHookRequest = serde_json::from_value(serde_json::json!({
            "session_id": session.id,
            "state": "working",
            "generation": session.facts.generation
        }))
        .unwrap();
        client.apply_hook(&hook).await.unwrap();
        tokio::time::timeout(Duration::from_secs(3), async {
            loop {
                if matches!(
                    events.recv().await.unwrap(),
                    WsServerEvent::SessionStateChanged { facts, .. }
                        if facts.turn == TurnState::Working
                ) {
                    break;
                }
            }
        })
        .await
        .unwrap();

        let endpoints = [endpoint];
        let before = nodes.sync_sessions(&endpoints).await.remove(0).facts;
        online.send(false).unwrap();
        wait_connected(false).await;
        hook.state = TurnState::Ended;
        node.core.apply_hook(&hook).unwrap();
        let stale = nodes.sync_sessions(&endpoints).await.remove(0).facts;
        assert_eq!(stale, before);
        online.send(true).unwrap();
        wait_connected(true).await;
        let fresh = tokio::time::timeout(Duration::from_secs(3), async {
            loop {
                match events.recv().await.unwrap() {
                    WsServerEvent::SessionsChanged { .. } => {
                        let cache = client.snapshots.lock().unwrap();
                        if let Some(s) = cache.sessions.get(&session.id)
                            && s.facts.turn == TurnState::Ended
                        {
                            break s.facts.clone();
                        }
                    }
                    WsServerEvent::SessionNotification { .. } => panic!("replayed notification"),
                    _ => {}
                }
            }
        })
        .await
        .unwrap();
        assert_eq!(fresh.generation, before.generation);
        assert!(fresh.seq > before.seq && fresh.last_turn_outcome.is_some());
        assert_eq!(fresh.turn, TurnState::Ended);
        while let Ok(evt) = events.try_recv() {
            assert!(!matches!(evt, WsServerEvent::SessionNotification { .. }));
        }
        nodes.shutdown_all().await;
        node.shutdown();
        server.abort();
    }

    #[test]
    fn normalizes_endpoints_and_ws_urls() {
        assert_eq!(
            normalize_endpoint("10.0.0.5:4748/"),
            "http://10.0.0.5:4748"
        );
        assert_eq!(
            super::super::http_to_ws_url("https://gpu.internal:4748/", "/node/ws"),
            "wss://gpu.internal:4748/node/ws"
        );
        assert_eq!(
            super::super::http_to_ws_url("http://127.0.0.1:4748", "/node/ws"),
            "ws://127.0.0.1:4748/node/ws"
        );
    }

    #[tokio::test]
    async fn endpoint_tokens_are_scoped_per_endpoint_without_cross_leaking() {
        let (tx, _) = broadcast::channel(8);
        let mut tokens = HashMap::new();
        tokens.insert("http://10.0.0.1:4748/".into(), "tok-a".into());
        tokens.insert("10.0.0.2:4748".into(), "tok-b".into());
        let mgr = NodeManager::new_with_auth_map(tx, tokens, Some("fallback-ignored".into()));

        assert_eq!(mgr.client_for("10.0.0.1:4748").auth_token(), Some("tok-a"));
        assert_eq!(
            mgr.client_for("http://10.0.0.2:4748/").auth_token(),
            Some("tok-b")
        );
        // Unknown node C must NOT receive Node A/B's secret or fallback when map is configured.
        assert_eq!(mgr.client_for("http://10.0.0.3:4748").auth_token(), None);
        mgr.shutdown_all().await;
    }

    #[tokio::test]
    async fn multiplexes_multiple_pty_subscribers_and_unsubscribes_when_last_drops() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let endpoint = format!("http://{}", listener.local_addr().unwrap());
        let sub_count = Arc::new(AtomicUsize::new(0));
        let unsub_count = Arc::new(AtomicUsize::new(0));
        let sub_c = sub_count.clone();
        let unsub_c = unsub_count.clone();
        let (done_tx, done_rx) = tokio::sync::oneshot::channel::<()>();
        let done_tx = Arc::new(std::sync::Mutex::new(Some(done_tx)));

        let app = Router::new()
            .route(
                "/node/sessions",
                get(|| async { Json(Vec::<SessionSummary>::new()) }),
            )
            .route(
                "/node/ws",
                get(move |ws: WebSocketUpgrade| {
                    let sub_c = sub_c.clone();
                    let unsub_c = unsub_c.clone();
                    let done_tx = done_tx.clone();
                    async move {
                        ws.on_upgrade(move |mut socket| async move {
                            let hello = serde_json::to_string(&WsServerEvent::Hello {
                                version: "test".into(),
                                protocol_version: PROTOCOL_VERSION,
                            })
                            .unwrap();
                            socket
                                .send(axum::extract::ws::Message::Text(hello.into()))
                                .await
                                .unwrap();

                            while let Some(Ok(msg)) = socket.next().await {
                                if let axum::extract::ws::Message::Text(txt) = msg
                                    && let Ok(evt) = serde_json::from_str::<WsClientEvent>(&txt)
                                {
                                    match evt {
                                        WsClientEvent::SubscribeSession { .. } => {
                                            sub_c.fetch_add(1, Ordering::Relaxed);
                                        }
                                        WsClientEvent::UnsubscribeSession { .. } => {
                                            unsub_c.fetch_add(1, Ordering::Relaxed);
                                            if let Some(tx) = done_tx.lock().unwrap().take() {
                                                let _ = tx.send(());
                                            }
                                            break;
                                        }
                                        _ => {}
                                    }
                                }
                            }
                        })
                    }
                }),
            );
        let server = tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });

        let (tx, _) = broadcast::channel(8);
        let mgr = NodeManager::new(tx);
        let client = mgr.client_for(&endpoint);
        tokio::time::timeout(Duration::from_secs(3), async {
            while !client.is_connected() {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();

        let sid = Uuid::new_v4();
        let sub1 = mgr.subscribe_remote_pty(sid, &client).await.unwrap();
        let sub2 = mgr.subscribe_remote_pty(sid, &client).await.unwrap();
        tokio::time::timeout(Duration::from_secs(2), async {
            while sub_count.load(Ordering::Relaxed) < 1 {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();
        assert_eq!(sub_count.load(Ordering::Relaxed), 1);

        drop(sub1);
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert_eq!(unsub_count.load(Ordering::Relaxed), 0);

        drop(sub2);
        tokio::time::timeout(Duration::from_secs(3), done_rx)
            .await
            .expect("upstream did not receive UnsubscribeSession after last drop")
            .unwrap();
        assert_eq!(unsub_count.load(Ordering::Relaxed), 1);
        mgr.shutdown_all().await;
        server.abort();
    }

    #[tokio::test]
    async fn rebind_preserves_open_subscriber_and_uses_cursor_without_duplicating_history() {
        let sid = Uuid::new_v4();

        async fn start_mock_node(
            sid: Uuid,
            chunks: &'static [(&'static str, u64, u64)],
        ) -> (String, tokio::task::JoinHandle<()>, Arc<StdMutex<Vec<Option<u64>>>>) {
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let ep = format!("http://{}", listener.local_addr().unwrap());
            let seen_offsets = Arc::new(StdMutex::new(Vec::new()));
            let offsets_clone = seen_offsets.clone();

            let app = Router::new()
                .route("/node/sessions", get(|| async { Json(Vec::<SessionSummary>::new()) }))
                .route(
                    "/node/ws",
                    get(move |ws: WebSocketUpgrade| {
                        let offsets_clone = offsets_clone.clone();
                        async move {
                            ws.on_upgrade(move |mut socket| async move {
                                let hello = serde_json::to_string(&WsServerEvent::Hello {
                                    version: "test".into(),
                                    protocol_version: PROTOCOL_VERSION,
                                })
                                .unwrap();
                                let _ = socket.send(axum::extract::ws::Message::Text(hello.into())).await;

                                while let Some(Ok(msg)) = socket.next().await {
                                    if let axum::extract::ws::Message::Text(txt) = msg
                                        && let Ok(WsClientEvent::SubscribeSession { session_id, from_offset }) =
                                            serde_json::from_str::<WsClientEvent>(&txt)
                                    {
                                        offsets_clone.lock().unwrap().push(from_offset);
                                        let cursor = from_offset.unwrap_or(0);
                                        let sync = serde_json::to_string(&WsServerEvent::PtySync {
                                            session_id,
                                            start_offset: cursor,
                                            end_offset: chunks.last().map(|c| c.2).unwrap_or(0),
                                            reset: false,
                                            already_attached: false,
                                        })
                                        .unwrap();
                                        let _ = socket.send(axum::extract::ws::Message::Text(sync.into())).await;
                                        for (text, _start, end) in chunks {
                                            if *end > cursor {
                                                let frame = encode_pty_output_frame(sid, text.as_bytes());
                                                let _ = socket
                                                    .send(axum::extract::ws::Message::Binary(frame))
                                                    .await;
                                            }
                                        }
                                    }
                                }
                            })
                        }
                    }),
                );
            let server = tokio::spawn(async move {
                axum::serve(listener, app).await.unwrap();
            });
            (ep, server, seen_offsets)
        }

        let (ep1, srv1, offsets1) = start_mock_node(sid, &[("BEFORE|", 0, 7)]).await;
        let (ep2, srv2, offsets2) = start_mock_node(sid, &[("BEFORE|", 0, 7), ("AFTER", 7, 12)]).await;

        let (tx, _) = broadcast::channel(8);
        let mgr = NodeManager::new(tx);
        let c1 = mgr.client_for(&ep1);
        tokio::time::timeout(Duration::from_secs(3), async {
            while !c1.is_connected() {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();

        async fn recv_chunk(rx: &mut broadcast::Receiver<RemotePtyEvent>) -> Bytes {
            loop {
                match rx.recv().await.unwrap() {
                    RemotePtyEvent::Chunk(b) => return b,
                    RemotePtyEvent::Sync { .. } => continue,
                }
            }
        }

        let mut sub = mgr.subscribe_remote_pty(sid, &c1).await.unwrap();
        let first = tokio::time::timeout(Duration::from_secs(2), recv_chunk(&mut sub.live_rx))
            .await
            .unwrap();
        assert_eq!(first.as_ref(), b"BEFORE|");

        // Rebind to simulated new SSH tunnel endpoint without closing `sub`!
        let c2 = mgr.rebind_ssh_host_endpoint("fake-gpu", Some(&ep1), &ep2, None);
        tokio::time::timeout(Duration::from_secs(3), async {
            while !c2.is_connected() {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();

        let second = tokio::time::timeout(Duration::from_secs(2), recv_chunk(&mut sub.live_rx))
            .await
            .unwrap();
        assert_eq!(second.as_ref(), b"AFTER");
        assert_eq!(*offsets1.lock().unwrap(), vec![None]);
        assert_eq!(*offsets2.lock().unwrap(), vec![Some(7)]);

        drop(sub);
        mgr.shutdown_all().await;
        srv1.abort();
        srv2.abort();
    }

    #[tokio::test]
    async fn small_queue_applies_backpressure_instead_of_dropping_input() {
        let (tx, _) = broadcast::channel(8);
        let mgr = NodeManager::new(tx).with_outbound_capacity(1);
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let endpoint = format!("http://{}", listener.local_addr().unwrap());

        let app = Router::new()
            .route("/node/sessions", get(|| async { Json(Vec::<SessionSummary>::new()) }))
            .route(
                "/node/ws",
                get(|ws: WebSocketUpgrade| async move {
                    ws.on_upgrade(|mut socket| async move {
                        let hello = serde_json::to_string(&WsServerEvent::Hello {
                            version: "test".into(),
                            protocol_version: PROTOCOL_VERSION,
                        })
                        .unwrap();
                        let _ = socket.send(axum::extract::ws::Message::Text(hello.into())).await;
                        while let Some(Ok(_)) = socket.next().await {}
                    })
                }),
            );
        let server = tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });

        let client = mgr.client_for(&endpoint);
        tokio::time::timeout(Duration::from_secs(3), async {
            while !client.is_connected() {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();

        let sid = Uuid::new_v4();
        mgr.register_session(sid, &endpoint);
        for i in 0..8 {
            let mut buf = Vec::with_capacity(17 + 1);
            buf.push(harbor_protocol::FRAME_PTY_INPUT);
            buf.extend_from_slice(sid.as_bytes());
            buf.push(b'a' + i);
            assert!(mgr.forward_binary_if_remote(sid, Bytes::from(buf)).await.unwrap());
        }

        mgr.shutdown_all().await;
        server.abort();
    }

    #[tokio::test]
    async fn deduplicates_node_clients_by_normalized_endpoint() {
        let (tx, _) = broadcast::channel(8);
        let mgr = NodeManager::new(tx);
        let c1 = mgr.client_for("http://127.0.0.1:49999/");
        let c2 = mgr.client_for("127.0.0.1:49999");
        assert!(Arc::ptr_eq(&c1, &c2));
        mgr.shutdown_all().await;
    }

    #[tokio::test]
    async fn rejects_incompatible_node_hello_without_marking_connected_or_fetching_sessions() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let endpoint = format!("http://{}", listener.local_addr().unwrap());
        let session_fetches = Arc::new(AtomicUsize::new(0));
        let fetch_count = session_fetches.clone();

        let app = Router::new()
            .route(
                "/node/sessions",
                get(move || {
                    let fetch_count = fetch_count.clone();
                    async move {
                        fetch_count.fetch_add(1, Ordering::Relaxed);
                        Json(Vec::<SessionSummary>::new())
                    }
                }),
            )
            .route(
                "/node/ws",
                get(|ws: WebSocketUpgrade| async move {
                    ws.on_upgrade(|mut socket| async move {
                        let bad_hello = serde_json::to_string(&WsServerEvent::Hello {
                            version: "0.2.0".into(),
                            protocol_version: PROTOCOL_VERSION - 1,
                        })
                        .unwrap();
                        let _ = socket
                            .send(axum::extract::ws::Message::Text(bad_hello.into()))
                            .await;
                        tokio::time::sleep(Duration::from_secs(2)).await;
                    })
                }),
            );
        let server = tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });

        let (tx, mut events) = broadcast::channel(16);
        let mgr = NodeManager::new(tx);
        let client = mgr.client_for(&endpoint);

        let err = tokio::time::timeout(Duration::from_secs(3), async {
            loop {
                if let Some(msg) = client.last_error() {
                    break msg;
                }
                let _ = events.recv().await;
            }
        })
        .await
        .unwrap();

        assert!(err.contains("Incompatible Node protocol"));
        assert!(!client.is_connected());
        assert_eq!(session_fetches.load(Ordering::Relaxed), 0);

        mgr.shutdown_all().await;
        server.abort();
    }

    #[tokio::test]
    async fn retries_session_resync_after_resync_required_fetch_failure() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let endpoint = format!("http://{}", listener.local_addr().unwrap());
        let fetch_attempts = Arc::new(AtomicUsize::new(0));
        let attempts_handler = fetch_attempts.clone();
        let (ws_cmd_tx, ws_cmd_rx) = tokio::sync::watch::channel(false);

        let expected_session: SessionSummary = serde_json::from_value(serde_json::json!({
            "id": Uuid::new_v4().to_string(),
            "project_id": "proj-resync-retry",
            "title": "Recovered Session",
            "workload": "shell",
            "capabilities": SessionCapabilities::for_node(&NodeRef::Local),
            "node": {"kind": "local"},
            "root_path": "/tmp",
            "command": "sh",
            "args": [],
            "cwd": "/tmp",
            "created_at": "2026-01-01T00:00:00Z",
            "facts": crate::turn::TurnTracker::new("gen-r".into()).facts,
            "repos": [],
            "commands": [],
            "forwards": [],
            "archived": false
        }))
        .unwrap();
        let returned_session = expected_session.clone();

        let app = Router::new()
            .route(
                "/node/sessions",
                get(move || {
                    let attempts_handler = attempts_handler.clone();
                    let returned_session = returned_session.clone();
                    async move {
                        let attempt = attempts_handler.fetch_add(1, Ordering::Relaxed) + 1;
                        if attempt == 1 {
                            (StatusCode::OK, Json(Vec::<SessionSummary>::new())).into_response()
                        } else if attempt == 2 {
                            (
                                StatusCode::INTERNAL_SERVER_ERROR,
                                Json(ApiError {
                                    code: "transient".into(),
                                    message: "temporary failure".into(),
                                }),
                            )
                                .into_response()
                        } else {
                            (StatusCode::OK, Json(vec![returned_session])).into_response()
                        }
                    }
                }),
            )
            .route(
                "/node/ws",
                get(move |ws: WebSocketUpgrade| {
                    let mut ws_cmd_rx = ws_cmd_rx.clone();
                    async move {
                        ws.on_upgrade(move |mut socket| async move {
                            let hello = serde_json::to_string(&WsServerEvent::Hello {
                                version: "0.2.1".into(),
                                protocol_version: PROTOCOL_VERSION,
                            })
                            .unwrap();
                            let _ = socket
                                .send(axum::extract::ws::Message::Text(hello.into()))
                                .await;
                            let _ = ws_cmd_rx.wait_for(|v| *v).await;
                            let resync = serde_json::to_string(&WsServerEvent::ResyncRequired).unwrap();
                            let _ = socket
                                .send(axum::extract::ws::Message::Text(resync.into()))
                                .await;
                            tokio::time::sleep(Duration::from_secs(5)).await;
                        })
                    }
                }),
            );
        let server = tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });

        let (tx, mut events) = broadcast::channel(32);
        let mgr = NodeManager::new(tx);
        let client = mgr.client_for(&endpoint);

        tokio::time::timeout(Duration::from_secs(3), async {
            while !client.is_connected() || fetch_attempts.load(Ordering::Relaxed) < 1 {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();
        while events.try_recv().is_ok() {}

        ws_cmd_tx.send(true).unwrap();

        tokio::time::timeout(Duration::from_secs(4), async {
            loop {
                if let Ok(WsServerEvent::SessionsChanged { project_id }) = events.recv().await
                    && project_id == "proj-resync-retry"
                {
                    break;
                }
            }
        })
        .await
        .unwrap();

        assert!(fetch_attempts.load(Ordering::Relaxed) >= 3);
        assert!(
            client
                .snapshots
                .lock()
                .unwrap()
                .sessions
                .contains_key(&expected_session.id)
        );

        mgr.shutdown_all().await;
        server.abort();
    }
}
