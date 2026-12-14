use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::Duration;

use bytes::Bytes;
use futures_util::future::join_all;
use harbor_protocol::{FRAME_PTY_INPUT, SessionSummary, WsClientEvent, WsServerEvent};
use tokio::sync::{Notify, broadcast, mpsc};
use uuid::Uuid;
use yawc::Frame;

use super::client::{
    PtyChannel, RemoteNodeClient, RemotePtyEvent, SharedLockedTitles, SharedPtyHub,
    SharedSessionGenerations, SharedSessionRoutes, normalize_endpoint,
};
use crate::transport::ws::WsPtySyncMeta;

const DEFAULT_OUTBOUND_QUEUE_CAP: usize = 512;
const REMOTE_SESSION_INPUT_QUEUE_CAP: usize = 256;
const REMOTE_RECONNECT_INPUT_TIMEOUT: Duration = Duration::from_secs(10);

struct QueuedRemoteFrame {
    frame: Bytes,
    expected_generation: Option<String>,
    err_tx: Option<mpsc::Sender<Frame>>,
}

/// Drop guard releasing the subscriber refcount on `NodeManager`'s shared `pty_hub`.
pub struct PtyUnsubGuard {
    session_id: Uuid,
    epoch: u64,
    manager: NodeManager,
}

impl Drop for PtyUnsubGuard {
    fn drop(&mut self) {
        let unsub_ep = {
            let mut hub = self.manager.pty_hub.lock().expect("pty hub lock");
            if let Some(ch) = hub.get_mut(&self.session_id)
                && ch.epoch == self.epoch
            {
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
        if let Some(ep) = unsub_ep
            && let Ok(handle) = tokio::runtime::Handle::try_current()
        {
            let mgr = self.manager.clone();
            let sid = self.session_id;
            let op_lock = mgr.pty_op_lock(sid);
            handle.spawn(async move {
                let _op = op_lock.lock().await;
                let still_active = mgr
                    .pty_hub
                    .lock()
                    .expect("pty hub lock")
                    .get(&sid)
                    .is_some_and(|ch| ch.active_subscribers > 0);
                if still_active {
                    return;
                }
                let client = mgr.client_for_session(sid).or_else(|| {
                    mgr.clients
                        .lock()
                        .expect("node clients lock")
                        .get(&ep)
                        .cloned()
                });
                if let Some(c) = client {
                    let _ = c
                        .send_control_event(WsClientEvent::UnsubscribeSession {
                            session_id: sid.to_string(),
                        })
                        .await;
                }
            });
        }
    }
}

/// Multiplexed Hub-side subscription to one remote Node PTY stream.
pub struct RemotePtySubscription {
    pub initial_sync: Option<WsPtySyncMeta>,
    pub initial_bytes: Bytes,
    pub live_rx: broadcast::Receiver<RemotePtyEvent>,
    pub guard: PtyUnsubGuard,
}

/// Manages deduplicated Hub→Node client connections, per-endpoint Bearer tokens,
/// `session_id -> endpoint` routing, and shared session-keyed remote PTY channels.
#[derive(Clone)]
pub struct NodeManager {
    clients: Arc<StdMutex<HashMap<String, Arc<RemoteNodeClient>>>>,
    session_routes: SharedSessionRoutes,
    session_generations: SharedSessionGenerations,
    pty_hub: SharedPtyHub,
    next_pty_epoch: Arc<AtomicU64>,
    pty_op_locks: Arc<StdMutex<HashMap<Uuid, Arc<tokio::sync::Mutex<()>>>>>,
    locked_titles: SharedLockedTitles,
    remote_senders: Arc<StdMutex<HashMap<Uuid, mpsc::Sender<QueuedRemoteFrame>>>>,
    state_notify: Arc<Notify>,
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
            session_generations: Arc::new(StdMutex::new(HashMap::new())),
            pty_hub: Arc::new(StdMutex::new(HashMap::new())),
            next_pty_epoch: Arc::new(AtomicU64::new(1)),
            pty_op_locks: Arc::new(StdMutex::new(HashMap::new())),
            locked_titles: Arc::new(StdMutex::new(HashMap::new())),
            remote_senders: Arc::new(StdMutex::new(HashMap::new())),
            state_notify: Arc::new(Notify::new()),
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
                    Arc::clone(&self.session_generations),
                    Arc::clone(&self.locked_titles),
                    Arc::clone(&self.state_notify),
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
                Arc::clone(&self.session_generations),
                Arc::clone(&self.locked_titles),
                Arc::clone(&self.state_notify),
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
        if let Some(ep) = old_endpoint
            .map(normalize_endpoint)
            .filter(|s| !s.is_empty())
        {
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

        // 0. Mark stale clients disconnected at once so new input holds in per-session order.
        {
            let map = self.clients.lock().expect("node clients lock");
            for old_ep in &stale_endpoints {
                if let Some(c) = map.get(old_ep) {
                    c.mark_disconnected();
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
        self.state_notify.notify_waiters();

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
        self.session_generations
            .lock()
            .expect("session generations lock")
            .remove(&session_id);
        self.remote_senders
            .lock()
            .expect("remote senders lock")
            .remove(&session_id);
        let mut hub = self.pty_hub.lock().expect("pty hub lock");
        hub.remove(&session_id);
        self.state_notify.notify_waiters();
    }

    pub fn record_session_generation(&self, session_id: Uuid, generation: &str) {
        self.session_generations
            .lock()
            .expect("session generations lock")
            .insert(session_id, generation.to_string());
    }

    pub fn session_generation(&self, session_id: Uuid) -> Option<String> {
        if let Some(client) = self.client_for_session(session_id)
            && let Some(generation) = client.live_session_generation(session_id)
        {
            return Some(generation);
        }
        self.session_generations
            .lock()
            .expect("session generations lock")
            .get(&session_id)
            .cloned()
    }

    pub fn has_session_route(&self, session_id: Uuid) -> bool {
        self.session_routes
            .lock()
            .expect("session routes lock")
            .contains_key(&session_id)
    }

    pub fn mark_endpoint_disconnected(&self, endpoint: &str) {
        let norm = normalize_endpoint(endpoint);
        let client = self
            .clients
            .lock()
            .expect("node clients lock")
            .get(&norm)
            .cloned();
        if let Some(c) = client {
            c.mark_disconnected();
        } else {
            self.state_notify.notify_waiters();
        }
    }

    pub fn client_for_session(&self, session_id: Uuid) -> Option<Arc<RemoteNodeClient>> {
        let endpoint = {
            let routes = self.session_routes.lock().expect("session routes lock");
            routes.get(&session_id).cloned()
        }?;
        let map = self.clients.lock().expect("node clients lock");
        map.get(&endpoint).cloned()
    }

    fn pty_op_lock(&self, session_id: Uuid) -> Arc<tokio::sync::Mutex<()>> {
        self.pty_op_locks
            .lock()
            .expect("pty op locks")
            .entry(session_id)
            .or_insert_with(|| Arc::new(tokio::sync::Mutex::new(())))
            .clone()
    }

    pub fn set_locked_title(&self, session_id: &str, title: Option<String>) {
        {
            let mut map = self.locked_titles.lock().expect("locked titles lock");
            match &title {
                Some(t) => {
                    map.insert(session_id.to_owned(), t.clone());
                }
                None => {
                    map.remove(session_id);
                }
            }
        }
        if let Some(new_title) = title {
            let clients: Vec<Arc<RemoteNodeClient>> = self
                .clients
                .lock()
                .expect("node clients lock")
                .values()
                .cloned()
                .collect();
            for c in clients {
                let mut cache = c.snapshots.lock().expect("node snapshots");
                if let Some(s) = cache.sessions.get_mut(session_id) {
                    s.title = new_title.clone();
                }
            }
        }
    }

    pub fn cached_session(&self, session_id: &str) -> Option<SessionSummary> {
        let clients: Vec<Arc<RemoteNodeClient>> = self
            .clients
            .lock()
            .expect("node clients lock")
            .values()
            .cloned()
            .collect();
        for c in clients {
            if let Some(s) = c.cached_session(session_id) {
                return Some(s);
            }
        }
        None
    }

    pub fn all_cached_sessions(&self) -> Vec<SessionSummary> {
        let clients: Vec<Arc<RemoteNodeClient>> = self
            .clients
            .lock()
            .expect("node clients lock")
            .values()
            .cloned()
            .collect();
        let mut out = Vec::new();
        let mut seen = HashSet::new();
        for c in clients {
            for s in c.cached_sessions() {
                if seen.insert(s.id.clone()) {
                    out.push(s);
                }
            }
        }
        out
    }

    pub async fn evict_dead_endpoint(&self, endpoint: &str) {
        let norm = normalize_endpoint(endpoint);
        if norm.is_empty() {
            return;
        }
        {
            let mut routes = self.session_routes.lock().expect("session routes lock");
            routes.retain(|_, ep| ep != &norm);
        }
        {
            let mut hub = self.pty_hub.lock().expect("pty hub lock");
            for ch in hub.values_mut() {
                if ch.subscribed_endpoint.as_deref() == Some(norm.as_str()) {
                    ch.subscribed_endpoint = None;
                }
            }
        }
        let removed = self
            .clients
            .lock()
            .expect("node clients lock")
            .remove(&norm);
        if let Some(c) = removed {
            c.shutdown().await;
        }
        let _ = self
            .events_tx
            .send(harbor_protocol::WsServerEvent::NodesChanged);
        self.state_notify.notify_waiters();
    }

    /// Subscribes a browser tab to `session_id` on `NodeManager`'s shared channel.
    /// Serialized per session and epoch-guarded against concurrent drop cleanups.
    #[cfg(test)]
    pub async fn subscribe_remote_pty(
        &self,
        session_id: Uuid,
        client: &RemoteNodeClient,
    ) -> Result<RemotePtySubscription, String> {
        self.subscribe_remote_pty_from(session_id, None, None, client)
            .await
    }

    /// Subscribes a browser tab starting at optional `from_offset` cursor for incremental catch-up.
    pub async fn subscribe_remote_pty_from(
        &self,
        session_id: Uuid,
        from_offset: Option<u64>,
        max_rows: Option<u32>,
        client: &RemoteNodeClient,
    ) -> Result<RemotePtySubscription, String> {
        let op_lock = self.pty_op_lock(session_id);
        let _op_guard = op_lock.lock().await;
        self.register_session(session_id, &client.endpoint);
        enum SubPlan {
            SendSubscribe {
                from: Option<u64>,
                live_rx: broadcast::Receiver<RemotePtyEvent>,
                guard_epoch: u64,
            },
            ImmediateDelta {
                meta: WsPtySyncMeta,
                bytes: Bytes,
                live_rx: broadcast::Receiver<RemotePtyEvent>,
                guard_epoch: u64,
            },
            SharePending {
                live_rx: broadcast::Receiver<RemotePtyEvent>,
                guard_epoch: u64,
            },
            FetchFreshSnapshot {
                live_rx: broadcast::Receiver<RemotePtyEvent>,
                guard_epoch: u64,
            },
        }

        let plan = {
            let mut hub = self.pty_hub.lock().expect("pty hub lock");
            let ch = hub.entry(session_id).or_insert_with(PtyChannel::new);
            let is_first_subscriber = ch.active_subscribers == 0;
            if is_first_subscriber {
                ch.epoch = self.next_pty_epoch.fetch_add(1, Ordering::Relaxed);
            }
            let guard_epoch = ch.epoch;
            ch.active_subscribers += 1;
            let live_rx = ch.output_tx.subscribe();
            let endpoint_matches =
                ch.subscribed_endpoint.as_deref() == Some(client.endpoint.as_str());

            if !endpoint_matches || is_first_subscriber {
                SubPlan::SendSubscribe {
                    from: if is_first_subscriber {
                        from_offset
                    } else {
                        ch.synced_offset.or(from_offset)
                    },
                    live_rx,
                    guard_epoch,
                }
            } else if max_rows.is_none()
                && let Some(off) = from_offset
                && let Some((meta, bytes)) = ch.slice_from(off)
            {
                SubPlan::ImmediateDelta {
                    meta,
                    bytes,
                    live_rx,
                    guard_epoch,
                }
            } else if max_rows.is_none() && ch.synced_offset.is_none() {
                SubPlan::SharePending {
                    live_rx,
                    guard_epoch,
                }
            } else {
                SubPlan::FetchFreshSnapshot {
                    live_rx,
                    guard_epoch,
                }
            }
        };

        let (initial_sync, initial_bytes, live_rx, guard_epoch) = match plan {
            SubPlan::SharePending {
                live_rx,
                guard_epoch,
            } => (None, Bytes::new(), live_rx, guard_epoch),
            SubPlan::ImmediateDelta {
                meta,
                bytes,
                live_rx,
                guard_epoch,
            } => (Some(meta), bytes, live_rx, guard_epoch),
            SubPlan::FetchFreshSnapshot {
                live_rx,
                guard_epoch,
            } => match client.fetch_session_snapshot(session_id, max_rows).await {
                Ok((meta, bytes)) => (Some(meta), bytes, live_rx, guard_epoch),
                Err(err) => {
                    let mut hub = self.pty_hub.lock().expect("pty hub lock");
                    if let Some(ch) = hub.get_mut(&session_id)
                        && ch.epoch == guard_epoch
                    {
                        ch.active_subscribers = ch.active_subscribers.saturating_sub(1);
                        if ch.active_subscribers == 0 {
                            hub.remove(&session_id);
                        }
                    }
                    return Err(err);
                }
            },
            SubPlan::SendSubscribe {
                from,
                live_rx,
                guard_epoch,
            } => {
                if let Err(err) = client
                    .send_control_event(WsClientEvent::SubscribeSession {
                        session_id: session_id.to_string(),
                        from_offset: from,
                        max_rows,
                    })
                    .await
                {
                    let mut hub = self.pty_hub.lock().expect("pty hub lock");
                    if let Some(ch) = hub.get_mut(&session_id)
                        && ch.epoch == guard_epoch
                    {
                        ch.active_subscribers = ch.active_subscribers.saturating_sub(1);
                        if ch.active_subscribers == 0 {
                            hub.remove(&session_id);
                        }
                    }
                    return Err(err);
                }
                let mut hub = self.pty_hub.lock().expect("pty hub lock");
                if let Some(ch) = hub.get_mut(&session_id)
                    && ch.epoch == guard_epoch
                {
                    ch.subscribed_endpoint = Some(client.endpoint.clone());
                }
                (None, Bytes::new(), live_rx, guard_epoch)
            }
        };

        Ok(RemotePtySubscription {
            initial_sync,
            initial_bytes,
            live_rx,
            guard: PtyUnsubGuard {
                session_id,
                epoch: guard_epoch,
                manager: self.clone(),
            },
        })
    }

    #[cfg(test)]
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

    /// Enqueues a raw Harbor Binary WS frame (`0x02` input or `0x03` resize) for ordered per-session delivery.
    /// Returns `Ok(false)` when `session_id` has no remote route.
    pub fn enqueue_remote_binary(
        &self,
        session_id: Uuid,
        frame: Bytes,
        err_tx: Option<mpsc::Sender<Frame>>,
    ) -> Result<bool, String> {
        if !self.has_session_route(session_id) {
            return Ok(false);
        }
        let expected_generation = self.session_generation(session_id);
        let tx = {
            let mut map = self.remote_senders.lock().expect("remote senders lock");
            if let Some(existing) = map.get(&session_id)
                && !existing.is_closed()
            {
                existing.clone()
            } else {
                let (tx, rx) = mpsc::channel(REMOTE_SESSION_INPUT_QUEUE_CAP);
                map.insert(session_id, tx.clone());
                let mgr = self.clone();
                tokio::spawn(run_session_binary_sender(mgr, session_id, rx));
                tx
            }
        };
        tx.try_send(QueuedRemoteFrame {
            frame,
            expected_generation,
            err_tx,
        })
        .map_err(|err| match err {
            mpsc::error::TrySendError::Full(_) => {
                "Remote terminal input queue saturated".to_string()
            }
            mpsc::error::TrySendError::Closed(_) => "Remote terminal session closed".to_string(),
        })?;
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
            .map(|(endpoint, client)| {
                (endpoint.clone(), client.is_connected(), client.last_error())
            })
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
        self.session_generations
            .lock()
            .expect("session generations lock")
            .clear();
        self.remote_senders
            .lock()
            .expect("remote senders lock")
            .clear();
        self.pty_hub.lock().expect("pty hub lock").clear();
        self.state_notify.notify_waiters();
        for client in all_clients {
            client.shutdown().await;
        }
    }
}

fn emit_remote_input_error(
    err_tx: Option<&mpsc::Sender<Frame>>,
    session_id: Uuid,
    code: &str,
    message: String,
) {
    let Some(tx) = err_tx else {
        return;
    };
    let evt = WsServerEvent::PtyInputError {
        session_id: session_id.to_string(),
        code: code.to_string(),
        message,
    };
    if let Ok(txt) = serde_json::to_string(&evt) {
        let _ = tx.try_send(Frame::text(txt));
    }
}

fn drain_queued_inputs(rx: &mut mpsc::Receiver<QueuedRemoteFrame>) {
    while rx.try_recv().is_ok() {}
}

async fn wait_for_ready_client(
    mgr: &NodeManager,
    session_id: Uuid,
) -> Result<Arc<RemoteNodeClient>, (&'static str, String)> {
    let deadline = tokio::time::Instant::now() + REMOTE_RECONNECT_INPUT_TIMEOUT;
    loop {
        let notified = mgr.state_notify.notified();
        tokio::pin!(notified);
        notified.as_mut().enable();
        if !mgr.has_session_route(session_id) {
            return Err((
                "remote_disconnected",
                "Remote terminal session is no longer registered".to_string(),
            ));
        }
        if let Some(client) = mgr.client_for_session(session_id)
            && client.is_ready()
        {
            return Ok(client);
        }
        if tokio::time::timeout_at(deadline, notified).await.is_err() {
            return Err((
                "remote_timeout",
                "Timed out waiting for remote terminal link to recover".to_string(),
            ));
        }
    }
}

async fn run_session_binary_sender(
    mgr: NodeManager,
    session_id: Uuid,
    mut rx: mpsc::Receiver<QueuedRemoteFrame>,
) {
    while let Some(item) = rx.recv().await {
        let is_input = item.frame.first() == Some(&FRAME_PTY_INPUT);

        if let Some(client) = mgr.client_for_session(session_id)
            && client.is_ready()
        {
            let gen_ok = !is_input
                || (item.expected_generation.is_some()
                    && client.live_session_generation(session_id) == item.expected_generation);
            if !gen_ok {
                drain_queued_inputs(&mut rx);
                emit_remote_input_error(
                    item.err_tx.as_ref(),
                    session_id,
                    "generation_changed",
                    "Discarded pending terminal input: remote terminal process restarted or stopped"
                        .to_string(),
                );
                continue;
            }
            if client.send_binary_frame(item.frame.clone()).await.is_ok() {
                continue;
            }
            client.mark_disconnected();
        }

        if is_input && item.expected_generation.is_none() {
            drain_queued_inputs(&mut rx);
            emit_remote_input_error(
                item.err_tx.as_ref(),
                session_id,
                "remote_disconnected",
                "Discarded terminal input: remote process generation unavailable".to_string(),
            );
            continue;
        }

        match wait_for_ready_client(&mgr, session_id).await {
            Ok(next_client) => {
                if is_input {
                    let live_gen = next_client.live_session_generation(session_id);
                    if live_gen != item.expected_generation {
                        drain_queued_inputs(&mut rx);
                        emit_remote_input_error(
                            item.err_tx.as_ref(),
                            session_id,
                            "generation_changed",
                            "Discarded pending terminal input: remote terminal process restarted or stopped"
                                .to_string(),
                        );
                        continue;
                    }
                }
                if let Err(err) = next_client.send_binary_frame(item.frame).await
                    && is_input
                {
                    drain_queued_inputs(&mut rx);
                    emit_remote_input_error(item.err_tx.as_ref(), session_id, "remote_error", err);
                }
            }
            Err((code, msg)) => {
                if is_input {
                    drain_queued_inputs(&mut rx);
                    emit_remote_input_error(item.err_tx.as_ref(), session_id, code, msg);
                }
            }
        }
    }

    let mut map = mgr.remote_senders.lock().expect("remote senders lock");
    if let Some(current) = map.get(&session_id)
        && current.is_closed()
    {
        map.remove(&session_id);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::time::Duration;

    use axum::extract::State;
    use axum::http::StatusCode;
    use axum::response::IntoResponse;
    use axum::routing::{get, post};
    use axum::{Json, Router};
    use futures_util::{SinkExt, StreamExt};
    use harbor_protocol::{
        AgentHookRequest, ApiError, NodeRef, PROTOCOL_VERSION, PtySyncKind, SessionCapabilities,
        TurnState, WsClientEvent, WsServerEvent,
    };
    use yawc::{Frame, IncomingUpgrade, OpCode};

    use crate::node::{NodeRuntime, NodeServerConfig};
    use crate::transport::ws::{encode_pty_output_frame, harbor_ws_options};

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
                get(move |ws: IncomingUpgrade| {
                    let mut available = sockets.clone();
                    available.borrow_and_update();
                    let ws_node = ws_node.clone();
                    async move {
                        let (resp, fut) = ws.upgrade(harbor_ws_options()).unwrap();
                        tokio::spawn(async move {
                            let Ok(mut socket) = fut.await else {
                                return;
                            };
                            let mut events = ws_node.core.events_tx.subscribe();
                            let hello = serde_json::to_string(&WsServerEvent::Hello {
                                version: "test".into(),
                                protocol_version: PROTOCOL_VERSION,
                            })
                            .unwrap();
                            if socket.send(Frame::text(hello)).await.is_err() {
                                return;
                            }
                            loop {
                                tokio::select! {
                                    _ = available.changed() => break,
                                    Ok(event) = events.recv() => {
                                        let text = serde_json::to_string(&event).unwrap();
                                        if socket.send(Frame::text(text)).await.is_err() {
                                            break;
                                        }
                                    }
                                }
                            }
                        });
                        resp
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
        assert_eq!(normalize_endpoint("10.0.0.5:4748/"), "http://10.0.0.5:4748");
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
                get(move |ws: IncomingUpgrade| {
                    let sub_c = sub_c.clone();
                    let unsub_c = unsub_c.clone();
                    let done_tx = done_tx.clone();
                    async move {
                        let (resp, fut) = ws.upgrade(harbor_ws_options()).unwrap();
                        tokio::spawn(async move {
                            let Ok(mut socket) = fut.await else {
                                return;
                            };
                            let hello = serde_json::to_string(&WsServerEvent::Hello {
                                version: "test".into(),
                                protocol_version: PROTOCOL_VERSION,
                            })
                            .unwrap();
                            socket.send(Frame::text(hello)).await.unwrap();

                            while let Some(msg) = socket.next().await {
                                if msg.opcode() == OpCode::Text
                                    && let Ok(evt) =
                                        serde_json::from_str::<WsClientEvent>(msg.as_str())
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
                        });
                        resp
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
        ) -> (
            String,
            tokio::task::JoinHandle<()>,
            Arc<StdMutex<Vec<Option<u64>>>>,
        ) {
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let ep = format!("http://{}", listener.local_addr().unwrap());
            let seen_offsets = Arc::new(StdMutex::new(Vec::new()));
            let offsets_clone = seen_offsets.clone();

            let app = Router::new()
                .route(
                    "/node/sessions",
                    get(|| async { Json(Vec::<SessionSummary>::new()) }),
                )
                .route(
                    "/node/ws",
                    get(move |ws: IncomingUpgrade| {
                        let offsets_clone = offsets_clone.clone();
                        async move {
                            let (resp, fut) = ws.upgrade(harbor_ws_options()).unwrap();
                            tokio::spawn(async move {
                                let Ok(mut socket) = fut.await else {
                                    return;
                                };
                                let hello = serde_json::to_string(&WsServerEvent::Hello {
                                    version: "test".into(),
                                    protocol_version: PROTOCOL_VERSION,
                                })
                                .unwrap();
                                let _ = socket.send(Frame::text(hello)).await;

                                while let Some(msg) = socket.next().await {
                                    if msg.opcode() == OpCode::Text
                                        && let Ok(WsClientEvent::SubscribeSession {
                                            session_id,
                                            from_offset,
                                            ..
                                        }) = serde_json::from_str::<WsClientEvent>(msg.as_str())
                                    {
                                        offsets_clone.lock().unwrap().push(from_offset);
                                        let cursor = from_offset.unwrap_or(0);
                                        let sync = serde_json::to_string(&WsServerEvent::PtySync {
                                            session_id,
                                            kind: PtySyncKind::Delta,
                                            start_offset: cursor,
                                            end_offset: chunks.last().map(|c| c.2).unwrap_or(0),
                                            reset: false,
                                            cols: 80,
                                            rows: 24,
                                            snapshot_bytes: 0,
                                            snapshot_rows: 0,
                                            total_rows: 0,
                                            truncated_history: false,
                                        })
                                        .unwrap();
                                        let _ = socket.send(Frame::text(sync)).await;
                                        for (text, _start, end) in chunks {
                                            if *end > cursor {
                                                let frame =
                                                    encode_pty_output_frame(sid, text.as_bytes());
                                                let _ = socket.send(Frame::binary(frame)).await;
                                            }
                                        }
                                    }
                                }
                            });
                            resp
                        }
                    }),
                );
            let server = tokio::spawn(async move {
                axum::serve(listener, app).await.unwrap();
            });
            (ep, server, seen_offsets)
        }

        let (ep1, srv1, offsets1) = start_mock_node(sid, &[("BEFORE|", 0, 7)]).await;
        let (ep2, srv2, offsets2) =
            start_mock_node(sid, &[("BEFORE|", 0, 7), ("AFTER", 7, 12)]).await;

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
                    RemotePtyEvent::Chunk(b) => return b.bytes,
                    RemotePtyEvent::Sync(_) => continue,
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
            .route(
                "/node/sessions",
                get(|| async { Json(Vec::<SessionSummary>::new()) }),
            )
            .route(
                "/node/ws",
                get(|ws: IncomingUpgrade| async move {
                    let (resp, fut) = ws.upgrade(harbor_ws_options()).unwrap();
                    tokio::spawn(async move {
                        let Ok(mut socket) = fut.await else {
                            return;
                        };
                        let hello = serde_json::to_string(&WsServerEvent::Hello {
                            version: "test".into(),
                            protocol_version: PROTOCOL_VERSION,
                        })
                        .unwrap();
                        let _ = socket.send(Frame::text(hello)).await;
                        while socket.next().await.is_some() {}
                    });
                    resp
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
            assert!(
                mgr.forward_binary_if_remote(sid, Bytes::from(buf))
                    .await
                    .unwrap()
            );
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
                get(|ws: IncomingUpgrade| async move {
                    let (resp, fut) = ws.upgrade(harbor_ws_options()).unwrap();
                    tokio::spawn(async move {
                        let Ok(mut socket) = fut.await else {
                            return;
                        };
                        let bad_hello = serde_json::to_string(&WsServerEvent::Hello {
                            version: "0.2.0".into(),
                            protocol_version: PROTOCOL_VERSION - 1,
                        })
                        .unwrap();
                        let _ = socket.send(Frame::text(bad_hello)).await;
                        tokio::time::sleep(Duration::from_secs(2)).await;
                    });
                    resp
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
                get(move |ws: IncomingUpgrade| {
                    let mut ws_cmd_rx = ws_cmd_rx.clone();
                    async move {
                        let (resp, fut) = ws.upgrade(harbor_ws_options()).unwrap();
                        tokio::spawn(async move {
                            let Ok(mut socket) = fut.await else {
                                return;
                            };
                            let hello = serde_json::to_string(&WsServerEvent::Hello {
                                version: "0.2.1".into(),
                                protocol_version: PROTOCOL_VERSION,
                            })
                            .unwrap();
                            let _ = socket.send(Frame::text(hello)).await;
                            let _ = ws_cmd_rx.wait_for(|v| *v).await;
                            let resync =
                                serde_json::to_string(&WsServerEvent::ResyncRequired).unwrap();
                            let _ = socket.send(Frame::text(resync)).await;
                            tokio::time::sleep(Duration::from_secs(5)).await;
                        });
                        resp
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

    async fn start_input_capture_node(
        sid: Uuid,
        generation: &str,
    ) -> (String, tokio::task::JoinHandle<()>, Arc<StdMutex<Vec<u8>>>) {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let ep = format!("http://{}", listener.local_addr().unwrap());
        let received = Arc::new(StdMutex::new(Vec::<u8>::new()));
        let gen_str = generation.to_string();
        let summary: SessionSummary = serde_json::from_value(serde_json::json!({
            "id": sid.to_string(),
            "project_id": "proj-rebind-input",
            "title": "SSH Input",
            "workload": "shell",
            "capabilities": SessionCapabilities::for_node(&NodeRef::Local),
            "node": {"kind": "local"},
            "root_path": "/tmp",
            "command": "sh",
            "args": [],
            "cwd": "/tmp",
            "created_at": "2026-01-01T00:00:00Z",
            "facts": crate::turn::TurnTracker::new(gen_str).facts,
            "repos": [],
            "commands": [],
            "forwards": [],
            "archived": false
        }))
        .unwrap();

        let recv_ws = Arc::clone(&received);
        let app = Router::new()
            .route(
                "/node/sessions",
                get(move || {
                    let s = summary.clone();
                    async move { Json(vec![s]) }
                }),
            )
            .route(
                "/node/ws",
                get(move |ws: IncomingUpgrade| {
                    let recv_ws = Arc::clone(&recv_ws);
                    async move {
                        let (resp, fut) = ws.upgrade(harbor_ws_options()).unwrap();
                        tokio::spawn(async move {
                            let Ok(mut socket) = fut.await else {
                                return;
                            };
                            let hello = serde_json::to_string(&WsServerEvent::Hello {
                                version: "test".into(),
                                protocol_version: PROTOCOL_VERSION,
                            })
                            .unwrap();
                            let _ = socket.send(Frame::text(hello)).await;
                            while let Some(msg) = socket.next().await {
                                if msg.opcode() == OpCode::Binary
                                    && msg.payload().first() == Some(&FRAME_PTY_INPUT)
                                    && msg.payload().len() >= 17
                                {
                                    recv_ws
                                        .lock()
                                        .unwrap()
                                        .extend_from_slice(&msg.payload()[17..]);
                                }
                            }
                        });
                        resp
                    }
                }),
            );
        let server = tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });
        (ep, server, received)
    }

    #[tokio::test]
    async fn holds_and_delivers_all_input_bytes_across_ssh_rebind_for_same_generation() {
        let sid = Uuid::new_v4();
        let (ep1, srv1, recv1) = start_input_capture_node(sid, "gen-same").await;
        let (ep2, srv2, recv2) = start_input_capture_node(sid, "gen-same").await;

        let (tx, _) = broadcast::channel(16);
        let mgr = NodeManager::new(tx);
        let c1 = mgr.register_client(&ep1, None, Some("fake-gpu".into()));
        mgr.register_session(sid, &ep1);
        tokio::time::timeout(Duration::from_secs(3), async {
            while !c1.is_ready() {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();

        mgr.mark_endpoint_disconnected(&ep1);

        let payload = b"printf '%s' EXACT_ALL_BYTES\n";
        assert_eq!(payload.len(), 28);
        for &byte in payload {
            let mut buf = Vec::with_capacity(18);
            buf.push(FRAME_PTY_INPUT);
            buf.extend_from_slice(sid.as_bytes());
            buf.push(byte);
            assert!(
                mgr.enqueue_remote_binary(sid, Bytes::from(buf), None)
                    .unwrap()
            );
        }

        tokio::time::sleep(Duration::from_millis(30)).await;
        assert!(recv1.lock().unwrap().is_empty());

        let c2 = mgr.rebind_ssh_host_endpoint("fake-gpu", Some(&ep1), &ep2, None);
        tokio::time::timeout(Duration::from_secs(3), async {
            while !c2.is_ready() {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();

        tokio::time::timeout(Duration::from_secs(3), async {
            while recv2.lock().unwrap().len() < payload.len() {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();

        assert_eq!(recv2.lock().unwrap().as_slice(), payload);
        assert!(recv1.lock().unwrap().is_empty());

        mgr.shutdown_all().await;
        srv1.abort();
        srv2.abort();
    }

    #[tokio::test]
    async fn rejects_queued_input_when_generation_changes_across_rebind() {
        let sid = Uuid::new_v4();
        let (ep1, srv1, recv1) = start_input_capture_node(sid, "gen-old").await;
        let (ep2, srv2, recv2) = start_input_capture_node(sid, "gen-new").await;

        let (tx, _) = broadcast::channel(16);
        let mgr = NodeManager::new(tx);
        let c1 = mgr.register_client(&ep1, None, Some("fake-gpu".into()));
        mgr.register_session(sid, &ep1);
        tokio::time::timeout(Duration::from_secs(3), async {
            while !c1.is_ready() {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();

        mgr.mark_endpoint_disconnected(&ep1);

        let (err_tx, mut err_rx) = mpsc::channel(16);
        let payload = b"rm -rf /should_never_run\n";
        for &byte in payload {
            let mut buf = Vec::with_capacity(18);
            buf.push(FRAME_PTY_INPUT);
            buf.extend_from_slice(sid.as_bytes());
            buf.push(byte);
            assert!(
                mgr.enqueue_remote_binary(sid, Bytes::from(buf), Some(err_tx.clone()))
                    .unwrap()
            );
        }

        let c2 = mgr.rebind_ssh_host_endpoint("fake-gpu", Some(&ep1), &ep2, None);
        tokio::time::timeout(Duration::from_secs(3), async {
            while !c2.is_ready() {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();

        let msg = tokio::time::timeout(Duration::from_secs(3), err_rx.recv())
            .await
            .expect("timed out waiting for PtyInputError")
            .expect("channel closed");
        assert_eq!(msg.opcode(), OpCode::Text);
        let evt: WsServerEvent = serde_json::from_str(msg.as_str()).unwrap();
        match evt {
            WsServerEvent::PtyInputError {
                session_id, code, ..
            } => {
                assert_eq!(session_id, sid.to_string());
                assert_eq!(code, "generation_changed");
            }
            other => panic!("unexpected ws event: {other:?}"),
        }

        tokio::time::sleep(Duration::from_millis(40)).await;
        assert!(recv1.lock().unwrap().is_empty());
        assert!(recv2.lock().unwrap().is_empty());

        mgr.shutdown_all().await;
        srv1.abort();
        srv2.abort();
    }

    #[test]
    fn normalize_endpoint_returns_empty_for_blank_input() {
        assert_eq!(normalize_endpoint(""), "");
        assert_eq!(normalize_endpoint("   /  "), "");
    }

    #[tokio::test]
    async fn drop_followed_by_immediate_resubscribe_preserves_stream_and_ignores_late_frames() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let endpoint = format!("http://{}", listener.local_addr().unwrap());
        let events_seen = Arc::new(StdMutex::new(Vec::<String>::new()));
        let seen_clone = events_seen.clone();

        let app = Router::new()
            .route(
                "/node/sessions",
                get(|| async { Json(Vec::<SessionSummary>::new()) }),
            )
            .route(
                "/node/ws",
                get(move |ws: IncomingUpgrade| {
                    let seen_clone = seen_clone.clone();
                    async move {
                        let (resp, fut) = ws.upgrade(harbor_ws_options()).unwrap();
                        tokio::spawn(async move {
                            let Ok(mut socket) = fut.await else {
                                return;
                            };
                            let hello = serde_json::to_string(&WsServerEvent::Hello {
                                version: "test".into(),
                                protocol_version: PROTOCOL_VERSION,
                            })
                            .unwrap();
                            let _ = socket.send(Frame::text(hello)).await;
                            while let Some(msg) = socket.next().await {
                                if msg.opcode() == OpCode::Text
                                    && let Ok(evt) =
                                        serde_json::from_str::<WsClientEvent>(msg.as_str())
                                {
                                    match evt {
                                        WsClientEvent::SubscribeSession { session_id, .. } => {
                                            seen_clone.lock().unwrap().push("sub".into());
                                            if let Ok(uuid) = Uuid::parse_str(&session_id) {
                                                let sync = serde_json::to_string(
                                                    &WsServerEvent::PtySync {
                                                        session_id,
                                                        kind: PtySyncKind::Delta,
                                                        start_offset: 0,
                                                        end_offset: 5,
                                                        reset: false,
                                                        cols: 80,
                                                        rows: 24,
                                                        snapshot_bytes: 0,
                                                        snapshot_rows: 0,
                                                        total_rows: 0,
                                                        truncated_history: false,
                                                    },
                                                )
                                                .unwrap();
                                                let _ = socket.send(Frame::text(sync)).await;
                                                let frame = encode_pty_output_frame(uuid, b"HELLO");
                                                let _ = socket.send(Frame::binary(frame)).await;
                                            }
                                        }
                                        WsClientEvent::UnsubscribeSession { session_id } => {
                                            seen_clone.lock().unwrap().push("unsub".into());
                                            if let Ok(uuid) = Uuid::parse_str(&session_id) {
                                                // Emit late frames after unsub to ensure no zombie channel is created.
                                                let late = encode_pty_output_frame(uuid, b"ZOMBIE");
                                                let _ = socket.send(Frame::binary(late)).await;
                                            }
                                        }
                                        _ => {}
                                    }
                                }
                            }
                        });
                        resp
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
            while !client.is_ready() {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();

        let sid = Uuid::new_v4();
        let sub1 = mgr.subscribe_remote_pty(sid, &client).await.unwrap();
        drop(sub1);
        let mut sub2 = mgr.subscribe_remote_pty(sid, &client).await.unwrap();

        let got = tokio::time::timeout(Duration::from_secs(2), async {
            loop {
                match sub2.live_rx.recv().await.unwrap() {
                    RemotePtyEvent::Chunk(b) => break b.bytes,
                    RemotePtyEvent::Sync(_) => continue,
                }
            }
        })
        .await
        .unwrap();
        assert_eq!(got.as_ref(), b"HELLO");

        // Second subscriber arriving after initial output with from_offset slices only the delta.
        let sub3 = mgr
            .subscribe_remote_pty_from(sid, Some(2), None, &client)
            .await
            .unwrap();
        assert_eq!(
            sub3.initial_sync
                .map(|m| (m.start_offset, m.end_offset, m.reset)),
            Some((2, 5, false))
        );
        assert_eq!(sub3.initial_bytes.as_ref(), b"LLO");
        drop(sub3);
        drop(sub2);

        tokio::time::timeout(Duration::from_secs(2), async {
            while !events_seen.lock().unwrap().iter().any(|s| s == "unsub") {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();
        tokio::time::sleep(Duration::from_millis(40)).await;
        assert!(mgr.pty_hub.lock().unwrap().get(&sid).is_none());

        mgr.shutdown_all().await;
        server.abort();
    }

    #[tokio::test]
    async fn wait_for_ready_client_observes_immediate_readiness() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let endpoint = format!("http://{}", listener.local_addr().unwrap());
        let app = Router::new()
            .route(
                "/node/sessions",
                get(|| async { Json(Vec::<SessionSummary>::new()) }),
            )
            .route(
                "/node/ws",
                get(|ws: IncomingUpgrade| async move {
                    let (resp, fut) = ws.upgrade(harbor_ws_options()).unwrap();
                    tokio::spawn(async move {
                        let Ok(mut socket) = fut.await else {
                            return;
                        };
                        let hello = serde_json::to_string(&WsServerEvent::Hello {
                            version: "test".into(),
                            protocol_version: PROTOCOL_VERSION,
                        })
                        .unwrap();
                        let _ = socket.send(Frame::text(hello)).await;
                        while socket.next().await.is_some() {}
                    });
                    resp
                }),
            );
        let server = tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });

        let (tx, _) = broadcast::channel(8);
        let mgr = NodeManager::new(tx);
        let sid = Uuid::new_v4();
        let _client = mgr.client_for(&endpoint);
        mgr.register_session(sid, &endpoint);
        let ready = tokio::time::timeout(Duration::from_secs(3), wait_for_ready_client(&mgr, sid))
            .await
            .unwrap()
            .unwrap();
        assert!(ready.is_ready());

        mgr.shutdown_all().await;
        server.abort();
    }

    #[test]
    fn remote_node_error_preserves_client_and_503_status_codes() {
        use super::super::RemoteNodeError;
        use axum::http::StatusCode;

        let err400 = RemoteNodeError::Http {
            status: reqwest::StatusCode::BAD_REQUEST,
            code: "invalid_path".into(),
            message: "bad dir".into(),
        };
        let (st, body) = err400.into_api_err("fallback");
        assert_eq!(st, StatusCode::BAD_REQUEST);
        assert_eq!(body.0.code, "invalid_path");

        let err503 = RemoteNodeError::Http {
            status: reqwest::StatusCode::SERVICE_UNAVAILABLE,
            code: "pty_queue_full".into(),
            message: "full".into(),
        };
        assert_eq!(err503.clone().into_status_message(), (503, "full".into()));
        assert_eq!(
            err503.into_api_err("fallback").0,
            StatusCode::SERVICE_UNAVAILABLE
        );

        let err500 = RemoteNodeError::Http {
            status: reqwest::StatusCode::INTERNAL_SERVER_ERROR,
            code: "".into(),
            message: "boom".into(),
        };
        let (st500, b500) = err500.into_api_err("fallback");
        assert_eq!(st500, StatusCode::BAD_GATEWAY);
        assert_eq!(b500.0.code, "fallback");

        let tr = RemoteNodeError::Transport("conn refused".into());
        assert_eq!(tr.into_api_err("fallback").0, StatusCode::BAD_GATEWAY);
    }
}
