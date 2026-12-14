mod hub;
mod lock;
mod node;
mod node_core;
mod osc;
mod pty;
mod routes;
mod ssh;
mod state;
mod store;
mod transport;
mod turn;
mod vt;

use std::collections::HashMap;
use std::future::Future;
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use clap::{Parser, ValueEnum};
use harbor_protocol::DEFAULT_DAEMON_PORT;
use tokio::net::TcpListener;
use tokio::sync::watch;
use tokio::task::JoinSet;
use tracing_subscriber::EnvFilter;
use uuid::Uuid;

use crate::lock::ManifestGuard;
use crate::node::{NodeRuntime, NodeServerConfig, build_node_router};
use crate::routes::build_router;
use crate::state::{AppState, resolve_data_dir};
use crate::transport::client_ip::{IpAllowlist, enforce_client_ip_middleware};

const DEFAULT_DAEMON_HOST: &str = "127.0.0.1";

#[derive(Debug, Clone, Copy, ValueEnum)]
enum DaemonMode {
    Hub,
    Node,
}

#[derive(Debug, Parser)]
#[command(
    name = "harbor-daemon",
    version,
    about = "Persistent local daemon (Hub or Remote Node) for Harbor ADE"
)]
struct Args {
    #[arg(long, env = "HARBOR_MODE", value_enum, default_value_t = DaemonMode::Hub)]
    mode: DaemonMode,

    #[arg(
        long,
        env = "HARBOR_HOST",
        value_delimiter = ',',
        default_value = DEFAULT_DAEMON_HOST
    )]
    host: Vec<String>,

    #[arg(long, env = "HARBOR_PORT", default_value_t = DEFAULT_DAEMON_PORT)]
    port: u16,

    /// Comma-separated or repeatable client IPs/CIDRs permitted to connect (empty = no IP filter).
    #[arg(long = "allow-ip", env = "HARBOR_ALLOW_IPS", value_delimiter = ',')]
    allow_ips: Vec<String>,

    #[arg(long, env = "HARBOR_DATA_DIR")]
    data_dir: Option<PathBuf>,

    /// Explicit Bearer token required for remote `--mode node` APIs.
    #[arg(long, env = "HARBOR_NODE_AUTH_TOKEN")]
    auth_token: Option<String>,

    /// Path to a file where the Bearer token is read from (or written with 0600 if empty/missing).
    #[arg(long, env = "HARBOR_NODE_AUTH_TOKEN_FILE")]
    auth_token_file: Option<PathBuf>,

    /// Per-endpoint Bearer tokens for Hub->Node connections (JSON object or `endpoint=token,...`).
    #[arg(long, env = "HARBOR_NODE_AUTH_TOKENS")]
    auth_tokens: Option<String>,

    /// Disable Bearer auth on `--mode node` (intended only for trusted local/test setups).
    #[arg(
        long,
        env = "HARBOR_NODE_ALLOW_UNAUTHENTICATED",
        default_value_t = false
    )]
    allow_unauthenticated: bool,

    /// Auto-exit `--mode node` after N idle seconds with 0 live PTYs and 0 Hub WS connections (0 = disabled).
    #[arg(long, env = "HARBOR_NODE_IDLE_SHUTDOWN_SECS", default_value_t = 0)]
    idle_shutdown_secs: u64,

    /// Hard safety timeout in seconds for `--mode node` when no Hub is connected and 0 PTYs remain (0 = disabled).
    #[arg(long, env = "HARBOR_NODE_ORPHAN_TIMEOUT_SECS", default_value_t = 0)]
    orphan_timeout_secs: u64,
}

struct TokenFileGuard(Option<(PathBuf, String)>);

impl Drop for TokenFileGuard {
    fn drop(&mut self) {
        if let Some((path, expected_token)) = self.0.take()
            && let Ok(current) = std::fs::read_to_string(&path)
            && current.trim() == expected_token
        {
            let _ = std::fs::remove_file(path);
        }
    }
}

fn parse_endpoint_auth_tokens(
    raw: &str,
) -> Result<HashMap<String, String>, Box<dyn std::error::Error>> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(HashMap::new());
    }
    if trimmed.starts_with('{') {
        let map: HashMap<String, String> = serde_json::from_str(trimmed)?;
        return Ok(map
            .into_iter()
            .filter_map(|(ep, tok)| {
                let ep = ep.trim().to_string();
                let tok = tok.trim().to_string();
                if ep.is_empty() || tok.is_empty() {
                    None
                } else {
                    Some((ep, tok))
                }
            })
            .collect());
    }
    let mut out = HashMap::new();
    for entry in trimmed.split([',', ';']) {
        let entry = entry.trim();
        if entry.is_empty() {
            continue;
        }
        let Some((ep, tok)) = entry.split_once('=') else {
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidInput,
                format!("Invalid HARBOR_NODE_AUTH_TOKENS entry '{entry}', expected endpoint=token"),
            )
            .into());
        };
        let ep = ep.trim();
        let tok = tok.trim();
        if !ep.is_empty() && !tok.is_empty() {
            out.insert(ep.to_string(), tok.to_string());
        }
    }
    Ok(out)
}

type HubAuthConfig = (HashMap<String, String>, Option<String>);

fn resolve_hub_node_auth(args: &Args) -> Result<HubAuthConfig, Box<dyn std::error::Error>> {
    let mut per_endpoint = match args.auth_tokens.as_deref() {
        Some(raw) => parse_endpoint_auth_tokens(raw)?,
        None => HashMap::new(),
    };

    // Only auto-fallback to legacy global token when --auth-tokens is also parsed (both work safely).
    let fallback = if let Some(tok) = args
        .auth_token
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        Some(tok.to_owned())
    } else if let Some(path) = &args.auth_token_file {
        let content = std::fs::read_to_string(path)?;
        let trimmed = content.trim();
        if !trimmed.is_empty() {
            Some(trimmed.to_owned())
        } else {
            None
        }
    } else {
        None
    };

    // Keep per_endpoint mutable for clarity; returns (per_endpoint, fallback)
    per_endpoint.retain(|k, v| !k.is_empty() && !v.is_empty());
    Ok((per_endpoint, fallback))
}

fn resolve_node_auth(
    args: &Args,
    data_dir: &Path,
) -> Result<(Option<String>, TokenFileGuard), Box<dyn std::error::Error>> {
    if args.allow_unauthenticated {
        return Ok((None, TokenFileGuard(None)));
    }
    if let Some(tok) = args
        .auth_token
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return Ok((Some(tok.to_owned()), TokenFileGuard(None)));
    }

    let token_path = args
        .auth_token_file
        .clone()
        .unwrap_or_else(|| data_dir.join("auth.token"));

    let is_ephemeral = args.idle_shutdown_secs > 0;

    if token_path.exists() {
        let existing = std::fs::read_to_string(&token_path)?;
        let trimmed = existing.trim();
        if !trimmed.is_empty() {
            let guard = if is_ephemeral {
                Some((token_path, trimmed.to_owned()))
            } else {
                None
            };
            return Ok((Some(trimmed.to_owned()), TokenFileGuard(guard)));
        }
    }

    if let Some(parent) = token_path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let generated = format!("{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple());
    write_secret_file(&token_path, &generated)?;
    let guard = if is_ephemeral {
        Some((token_path, generated.clone()))
    } else {
        None
    };
    Ok((Some(generated), TokenFileGuard(guard)))
}

fn write_secret_file(path: &Path, content: &str) -> Result<(), Box<dyn std::error::Error>> {
    #[cfg(unix)]
    {
        use std::io::Write;
        use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
        let mut f = std::fs::OpenOptions::new()
            .create(true)
            .truncate(true)
            .write(true)
            .mode(0o600)
            .open(path)?;
        f.set_permissions(std::fs::Permissions::from_mode(0o600))?;
        let mode = f.metadata()?.permissions().mode() & 0o777;
        if mode != 0o600 {
            return Err(std::io::Error::new(
                std::io::ErrorKind::PermissionDenied,
                format!(
                    "Failed to enforce 0600 permissions on {} (got {:o})",
                    path.display(),
                    mode
                ),
            )
            .into());
        }
        f.write_all(content.as_bytes())?;
        Ok(())
    }
    #[cfg(not(unix))]
    {
        std::fs::write(path, content)?;
        Ok(())
    }
}

fn format_host_for_url(host: &str) -> String {
    let trimmed = host.trim();
    if trimmed.contains(':') && !trimmed.starts_with('[') {
        format!("[{trimmed}]")
    } else {
        trimmed.to_string()
    }
}

fn parse_bind_hosts(raw: &[String]) -> Vec<String> {
    let mut out = Vec::new();
    for entry in raw {
        for part in entry.split(',') {
            let trimmed = part.trim();
            if !trimmed.is_empty() && !out.iter().any(|existing| existing == trimmed) {
                out.push(trimmed.to_string());
            }
        }
    }
    if out.is_empty() {
        out.push(DEFAULT_DAEMON_HOST.to_string());
    }
    out
}

fn resolve_primary_host(hosts: &[String]) -> String {
    if hosts
        .iter()
        .any(|h| h == "0.0.0.0" || h == "::" || h == "127.0.0.1")
    {
        "127.0.0.1".to_string()
    } else if hosts.iter().any(|h| h == "::1" || h == "[::1]") {
        "::1".to_string()
    } else {
        hosts
            .first()
            .cloned()
            .unwrap_or_else(|| DEFAULT_DAEMON_HOST.to_string())
    }
}

async fn bind_listeners(
    hosts: &[String],
    requested_port: u16,
) -> Result<(Vec<TcpListener>, u16), Box<dyn std::error::Error>> {
    let mut addrs = Vec::new();
    for host in hosts {
        let addr: SocketAddr = format!("{}:{}", format_host_for_url(host), requested_port).parse()?;
        if !addrs.contains(&addr) {
            addrs.push(addr);
        }
    }
    let mut iter = addrs.into_iter();
    let first_addr = iter.next().ok_or_else(|| {
        std::io::Error::new(std::io::ErrorKind::InvalidInput, "no bind host provided")
    })?;
    let first = TcpListener::bind(first_addr).await?;
    let actual_port = first.local_addr()?.port();
    let mut listeners = vec![first];
    for mut addr in iter {
        addr.set_port(actual_port);
        if listeners
            .iter()
            .all(|l| l.local_addr().ok().as_ref() != Some(&addr))
        {
            listeners.push(TcpListener::bind(addr).await?);
        }
    }
    Ok((listeners, actual_port))
}

async fn serve_listeners<F>(
    listeners: Vec<TcpListener>,
    router: axum::Router,
    shutdown: F,
) -> Result<(), std::io::Error>
where
    F: Future<Output = ()>,
{
    let (shutdown_tx, shutdown_rx) = watch::channel(false);
    let mut tasks = JoinSet::new();
    for listener in listeners {
        let app = router.clone();
        let mut rx = shutdown_rx.clone();
        tasks.spawn(async move {
            axum::serve(
                listener,
                app.into_make_service_with_connect_info::<SocketAddr>(),
            )
            .with_graceful_shutdown(async move {
                while !*rx.borrow_and_update() {
                    if rx.changed().await.is_err() {
                        break;
                    }
                }
            })
            .await
        });
    }

    let mut first_err: Option<std::io::Error> = None;
    tokio::pin!(shutdown);
    tokio::select! {
        _ = &mut shutdown => {}
        joined = tasks.join_next() => {
            match joined {
                Some(Ok(Err(err))) => first_err = Some(err),
                Some(Err(join_err)) => {
                    first_err = Some(std::io::Error::other(join_err.to_string()));
                }
                _ => {}
            }
        }
    }
    let _ = shutdown_tx.send(true);
    while let Some(joined) = tasks.join_next().await {
        match joined {
            Ok(Err(err)) if first_err.is_none() => first_err = Some(err),
            Err(join_err) if first_err.is_none() => {
                first_err = Some(std::io::Error::other(join_err.to_string()));
            }
            _ => {}
        }
    }
    match first_err {
        Some(err) => Err(err),
        None => Ok(()),
    }
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    tracing_subscriber::fmt()
        .with_env_filter(
            EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("info")),
        )
        .init();

    let args = Args::parse();
    let data_dir = args.data_dir.clone().unwrap_or_else(resolve_data_dir);
    std::fs::create_dir_all(&data_dir)?;

    let hosts = parse_bind_hosts(&args.host);
    let primary_host = resolve_primary_host(&hosts);
    let allowlist = IpAllowlist::parse(&args.allow_ips)
        .map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidInput, e))?
        .map(Arc::new);
    let (listeners, actual_port) = bind_listeners(&hosts, args.port).await?;
    let bound_addrs = listeners
        .iter()
        .filter_map(|l| l.local_addr().ok())
        .map(|addr| format!("http://{addr}"))
        .collect::<Vec<_>>()
        .join(", ");
    let allow_desc = allowlist
        .as_ref()
        .map(|list| format!(" allow_ips=[{list}]"))
        .unwrap_or_default();
    let daemon_url = format!("http://{}:{actual_port}", format_host_for_url(&primary_host));

    match args.mode {
        DaemonMode::Hub => {
            let (hub_endpoint_tokens, hub_fallback_token) = resolve_hub_node_auth(&args)?;
            let state = AppState::open_with_node_auth(
                data_dir.clone(),
                daemon_url,
                hub_endpoint_tokens,
                hub_fallback_token,
            )?;
            let _manifest_guard = ManifestGuard::write(&data_dir, &primary_host, actual_port)?;
            tracing::info!(
                "harbor-daemon v{} (mode=hub) listening on [{}] (data_dir={}){}",
                env!("CARGO_PKG_VERSION"),
                bound_addrs,
                data_dir.display(),
                allow_desc
            );

            let shutdown_state = state.clone();
            let mut router = build_router(state);
            if let Some(list) = allowlist {
                router = router.layer(axum::middleware::from_fn_with_state(
                    list,
                    enforce_client_ip_middleware,
                ));
            }
            serve_listeners(listeners, router, shutdown_signal()).await?;
            shutdown_state.shutdown().await;
        }
        DaemonMode::Node => {
            let (auth_token, _token_guard) = resolve_node_auth(&args, &data_dir)?;
            let node_state = NodeRuntime::open_with_config(
                data_dir.clone(),
                daemon_url,
                NodeServerConfig {
                    auth_token,
                    idle_shutdown_secs: args.idle_shutdown_secs,
                    orphan_timeout_secs: args.orphan_timeout_secs,
                },
            );
            let _manifest_guard = ManifestGuard::write(&data_dir, &primary_host, actual_port)?;
            node_state.spawn_idle_monitor();
            tracing::info!(
                "harbor-daemon v{} (mode=node) listening on [{}] (data_dir={}){}",
                env!("CARGO_PKG_VERSION"),
                bound_addrs,
                data_dir.display(),
                allow_desc
            );

            let shutdown_node = node_state.clone();
            let mut internal_shutdown = node_state.subscribe_shutdown();
            let mut router = build_node_router(node_state);
            if let Some(list) = allowlist {
                router = router.layer(axum::middleware::from_fn_with_state(
                    list,
                    enforce_client_ip_middleware,
                ));
            }
            serve_listeners(listeners, router, async move {
                tokio::select! {
                    _ = shutdown_signal() => {},
                    _ = internal_shutdown.recv() => {},
                }
            })
            .await?;
            shutdown_node.shutdown();
        }
    }

    tracing::info!("harbor-daemon stopped cleanly");
    Ok(())
}

async fn shutdown_signal() {
    let ctrl_c = async {
        let _ = tokio::signal::ctrl_c().await;
    };

    #[cfg(unix)]
    let terminate = async {
        if let Ok(mut sig) =
            tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
        {
            sig.recv().await;
        }
    };

    #[cfg(not(unix))]
    let terminate = std::future::pending::<()>();

    tokio::select! {
        _ = ctrl_c => {},
        _ = terminate => {},
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(unix)]
    #[test]
    fn write_secret_file_tightens_existing_0644_file_and_node_token_lifetime_is_separated() {
        use std::os::unix::fs::PermissionsExt;

        let dir = std::env::temp_dir().join(format!("hb-main-secret-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let token_path = dir.join("auth.token");
        std::fs::write(&token_path, "").unwrap();
        std::fs::set_permissions(&token_path, std::fs::Permissions::from_mode(0o644)).unwrap();

        let persistent_args = Args::parse_from([
            "harbor-daemon",
            "--mode",
            "node",
            "--data-dir",
            dir.to_str().unwrap(),
        ]);
        let (tok, guard) = resolve_node_auth(&persistent_args, &dir).unwrap();
        let tok = tok.unwrap();
        assert!(!tok.is_empty());
        let mode = std::fs::metadata(&token_path).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600, "existing file must be tightened to 0600");
        drop(guard);
        assert!(
            token_path.exists(),
            "persistent node must keep auth.token across restarts"
        );

        // Ephemeral node (--idle-shutdown-secs > 0) removes only its matching token on shutdown.
        let eph_args = Args::parse_from([
            "harbor-daemon",
            "--mode",
            "node",
            "--data-dir",
            dir.to_str().unwrap(),
            "--idle-shutdown-secs",
            "60",
        ]);
        let (_tok2, guard2) = resolve_node_auth(&eph_args, &dir).unwrap();
        std::fs::write(&token_path, "newer-instance-token").unwrap();
        drop(guard2);
        assert!(
            token_path.exists(),
            "stale guard must not delete newer instance token"
        );

        let guard3 = TokenFileGuard(Some((token_path.clone(), "newer-instance-token".into())));
        drop(guard3);
        assert!(
            !token_path.exists(),
            "matching ephemeral token is cleaned on drop"
        );

        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn parses_endpoint_auth_tokens_from_json_and_pairs() {
        let json_map = parse_endpoint_auth_tokens(
            r#"{"http://10.0.0.1:4748":"t1","http://10.0.0.2:4748":"t2"}"#,
        )
        .unwrap();
        assert_eq!(
            json_map.get("http://10.0.0.1:4748").map(String::as_str),
            Some("t1")
        );
        assert_eq!(
            json_map.get("http://10.0.0.2:4748").map(String::as_str),
            Some("t2")
        );
        let pair_map =
            parse_endpoint_auth_tokens("http://10.0.0.1:4748=t1, http://10.0.0.2:4748=t2").unwrap();
        assert_eq!(pair_map, json_map);
    }

    #[test]
    fn formats_ipv6_hosts_with_brackets_in_urls() {
        assert_eq!(format_host_for_url("127.0.0.1"), "127.0.0.1");
        assert_eq!(format_host_for_url("::1"), "[::1]");
        assert_eq!(format_host_for_url("[::1]"), "[::1]");
        let bind_addr: SocketAddr = format!("{}:4747", format_host_for_url("::1"))
            .parse()
            .unwrap();
        assert!(bind_addr.is_ipv6());
    }

    #[test]
    fn default_cli_args_keep_local_host_and_port_4747_and_parse_multi_values() {
        let defaults = Args::parse_from(["harbor-daemon"]);
        assert_eq!(parse_bind_hosts(&defaults.host), vec!["127.0.0.1"]);
        assert_eq!(defaults.port, 4747);
        assert!(defaults.allow_ips.is_empty());

        let multi = Args::parse_from([
            "harbor-daemon",
            "--host",
            "127.0.0.1,100.115.16.112",
            "--host",
            "127.0.0.1",
            "--allow-ip",
            "127.0.0.1/8,::1",
            "--allow-ip",
            "100.64.0.0/10",
        ]);
        assert_eq!(
            parse_bind_hosts(&multi.host),
            vec!["127.0.0.1", "100.115.16.112"]
        );
        assert_eq!(
            resolve_primary_host(&parse_bind_hosts(&multi.host)),
            "127.0.0.1"
        );
        assert_eq!(
            resolve_primary_host(&["100.115.16.112".to_string()]),
            "100.115.16.112"
        );
        assert_eq!(
            resolve_primary_host(&["0.0.0.0".to_string()]),
            "127.0.0.1"
        );
        let parsed = IpAllowlist::parse(&multi.allow_ips).unwrap().unwrap();
        assert!(parsed.contains("100.99.220.76".parse().unwrap()));
        assert!(!parsed.contains("192.168.1.10".parse().unwrap()));
    }

    #[tokio::test]
    async fn serve_listeners_enforces_ip_allowlist_over_real_tcp() {
        use axum::routing::get;

        let hosts = vec!["127.0.0.1".to_string()];

        // 1. Allowlist including 127.0.0.1/8 -> 200 OK
        let (listeners, port) = bind_listeners(&hosts, 0).await.unwrap();
        let allow_local = Arc::new(
            IpAllowlist::parse(&["127.0.0.1/8,100.64.0.0/10".to_string()])
                .unwrap()
                .unwrap(),
        );
        let router = axum::Router::new()
            .route("/api/health", get(|| async { "ok" }))
            .layer(axum::middleware::from_fn_with_state(
                allow_local,
                enforce_client_ip_middleware,
            ));
        let (tx, rx) = tokio::sync::oneshot::channel::<()>();
        let server = tokio::spawn(serve_listeners(listeners, router, async move {
            let _ = rx.await;
        }));
        let res = reqwest::get(format!("http://127.0.0.1:{port}/api/health"))
            .await
            .unwrap();
        assert_eq!(res.status(), reqwest::StatusCode::OK);
        let _ = tx.send(());
        server.await.unwrap().unwrap();

        // 2. Allowlist excluding 127.0.0.1 -> 403 Forbidden
        let (listeners2, port2) = bind_listeners(&hosts, 0).await.unwrap();
        let deny_local = Arc::new(
            IpAllowlist::parse(&["100.64.0.0/10".to_string()])
                .unwrap()
                .unwrap(),
        );
        let router2 = axum::Router::new()
            .route("/api/health", get(|| async { "ok" }))
            .layer(axum::middleware::from_fn_with_state(
                deny_local,
                enforce_client_ip_middleware,
            ));
        let (tx2, rx2) = tokio::sync::oneshot::channel::<()>();
        let server2 = tokio::spawn(serve_listeners(listeners2, router2, async move {
            let _ = rx2.await;
        }));
        let res2 = reqwest::get(format!("http://127.0.0.1:{port2}/api/health"))
            .await
            .unwrap();
        assert_eq!(res2.status(), reqwest::StatusCode::FORBIDDEN);
        let _ = tx2.send(());
        server2.await.unwrap().unwrap();
    }
}
