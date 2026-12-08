mod lock;
mod node;
mod osc;
mod pty;
mod turn;
mod routes;
mod ssh;
mod state;

use std::net::SocketAddr;
use std::path::PathBuf;

use clap::{Parser, ValueEnum};
use harbor_core::config::resolve_data_dir;
use harbor_protocol::{DEFAULT_DAEMON_HOST, DEFAULT_DAEMON_PORT};
use tracing_subscriber::EnvFilter;

use crate::lock::ManifestGuard;
use crate::node::{NodeRuntime, build_node_router};
use crate::routes::build_router;
use crate::state::AppState;

#[derive(Debug, Clone, Copy, PartialEq, Eq, ValueEnum)]
enum DaemonMode {
    Hub,
    Node,
}

#[derive(Debug, Parser)]
#[command(name = "harbor-daemon", about = "Persistent local daemon (Hub or Remote Node) for Harbor ADE")]
struct Args {
    #[arg(long, env = "HARBOR_MODE", value_enum, default_value_t = DaemonMode::Hub)]
    mode: DaemonMode,

    #[arg(long, env = "HARBOR_HOST", default_value = DEFAULT_DAEMON_HOST)]
    host: String,

    #[arg(long, env = "HARBOR_PORT", default_value_t = DEFAULT_DAEMON_PORT)]
    port: u16,

    #[arg(long, env = "HARBOR_DATA_DIR")]
    data_dir: Option<PathBuf>,
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    tracing_subscriber::fmt()
        .with_env_filter(
            EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("info")),
        )
        .init();

    let args = Args::parse();
    let data_dir = args.data_dir.unwrap_or_else(resolve_data_dir);
    let hook_host = if args.host == "0.0.0.0" || args.host == "::" {
        "127.0.0.1"
    } else {
        args.host.as_str()
    };
    let daemon_url = format!("http://{hook_host}:{}", args.port);
    let addr: SocketAddr = format!("{}:{}", args.host, args.port).parse()?;
    let listener = tokio::net::TcpListener::bind(addr).await?;

    match args.mode {
        DaemonMode::Hub => {
            let state = AppState::open(data_dir.clone(), daemon_url)?;
            let _manifest_guard = ManifestGuard::write(&data_dir, &args.host, args.port)?;
            tracing::info!(
                "harbor-daemon v{} (mode=hub) listening on http://{} (data_dir={})",
                env!("CARGO_PKG_VERSION"),
                addr,
                data_dir.display()
            );

            let shutdown_state = state.clone();
            let router = build_router(state);
            axum::serve(listener, router)
                .with_graceful_shutdown(shutdown_signal())
                .await?;
            shutdown_state.shutdown().await;
        }
        DaemonMode::Node => {
            let node_state = NodeRuntime::open(data_dir.clone(), daemon_url);
            tracing::info!(
                "harbor-daemon v{} (mode=node) listening on http://{} (data_dir={})",
                env!("CARGO_PKG_VERSION"),
                addr,
                data_dir.display()
            );

            let shutdown_node = node_state.clone();
            let router = build_node_router(node_state);
            axum::serve(listener, router)
                .with_graceful_shutdown(shutdown_signal())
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
