use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use harbor_core::ssh_config::ssh_target_cli_args;
use harbor_protocol::{HealthResponse, PROTOCOL_VERSION};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::process::{Child, Command};
use tokio::sync::{Mutex, oneshot, watch};
use uuid::Uuid;

use super::remote_node::{NodeManager, RemoteNodeClient};
use crate::ssh::{
    build_ssh_forward_args, format_ssh_stderr_hint, ssh_config_path, ssh_control_args,
};

struct BootstrappedNode {
    endpoint: String,
    client: Arc<RemoteNodeClient>,
    alive: Arc<AtomicBool>,
    tunnel_stop_tx: Option<oneshot::Sender<()>>,
}

#[derive(Debug)]
struct RemoteProbe {
    os: String,
    arch: String,
    bin_dir: String,
    bin_path: String,
    data_dir: String,
    bin_exists: bool,
    live_port: Option<u16>,
    live_ver: Option<String>,
    live_token: Option<String>,
}

type InflightResult = Option<Result<(String, Arc<RemoteNodeClient>), String>>;
type BoxedBootstrapFuture = std::pin::Pin<
    Box<
        dyn std::future::Future<Output = Result<(String, Arc<RemoteNodeClient>), String>>
            + Send
            + 'static,
    >,
>;

/// Manages single-flight OpenSSH probing, remote `harbor-daemon --mode node` bootstrap,
/// and authenticated `ssh -N -L` control tunnels (5C + Strategy ②).
#[derive(Clone)]
pub struct SshBootstrapManager {
    nodes: NodeManager,
    active: Arc<Mutex<HashMap<String, BootstrappedNode>>>,
    locks: Arc<Mutex<HashMap<String, Arc<Mutex<()>>>>>,
    inflight: Arc<Mutex<HashMap<String, watch::Receiver<InflightResult>>>>,
}

impl SshBootstrapManager {
    pub fn new(nodes: NodeManager) -> Self {
        Self {
            nodes,
            active: Arc::new(Mutex::new(HashMap::new())),
            locks: Arc::new(Mutex::new(HashMap::new())),
            inflight: Arc::new(Mutex::new(HashMap::new())),
        }
    }

    async fn host_lock(&self, ssh_host: &str) -> Arc<Mutex<()>> {
        let mut map = self.locks.lock().await;
        map.entry(ssh_host.to_string())
            .or_insert_with(|| Arc::new(Mutex::new(())))
            .clone()
    }

    pub async fn endpoint_for_host(
        &self,
        ssh_host: &str,
    ) -> Option<(String, Arc<RemoteNodeClient>)> {
        let active = self.active.lock().await;
        if let Some(entry) = active.get(ssh_host)
            && entry.alive.load(Ordering::Acquire)
        {
            return Some((entry.endpoint.clone(), entry.client.clone()));
        }
        None
    }

    /// Ensures a live remote `harbor-daemon --mode node` + local SSH control tunnel + authenticated client.
    /// Bounded waits (`ensure_node_timeout`) do not cancel an in-flight bootstrap for that host.
    pub async fn ensure_node(
        &self,
        ssh_host: &str,
    ) -> Result<(String, Arc<RemoteNodeClient>), String> {
        let mut rx = {
            let active = self.active.lock().await;
            if let Some(entry) = active.get(ssh_host)
                && entry.alive.load(Ordering::Acquire)
                && entry.client.is_connected()
            {
                return Ok((entry.endpoint.clone(), entry.client.clone()));
            }
            drop(active);

            let mut inflight = self.inflight.lock().await;
            if let Some(existing_rx) = inflight.get(ssh_host) {
                existing_rx.clone()
            } else {
                let (tx, rx) = watch::channel(None);
                inflight.insert(ssh_host.to_string(), rx.clone());
                let mgr = self.clone();
                let host = ssh_host.to_string();
                tokio::spawn(async move {
                    let res = mgr.clone().ensure_node_inner(host.clone()).await;
                    {
                        let mut map = mgr.inflight.lock().await;
                        map.remove(&host);
                    }
                    let _ = tx.send(Some(res));
                });
                rx
            }
        };

        loop {
            if let Some(res) = rx.borrow().clone() {
                return res;
            }
            if rx.changed().await.is_err() {
                return rx.borrow().clone().unwrap_or_else(|| {
                    Err(format!("SSH bootstrap task aborted for '{ssh_host}'"))
                });
            }
        }
    }

    pub async fn ensure_node_timeout(
        &self,
        ssh_host: &str,
        timeout: Duration,
    ) -> Result<(String, Arc<RemoteNodeClient>), String> {
        tokio::time::timeout(timeout, self.ensure_node(ssh_host))
            .await
            .map_err(|_| format!("Timed out waiting for SSH host '{ssh_host}' bootstrap"))?
    }

    fn ensure_node_inner(self, ssh_host: String) -> BoxedBootstrapFuture {
        Box::pin(async move {
            let ssh_host = ssh_host.as_str();
            // Fast path when tunnel and client are already healthy.
            {
                let active = self.active.lock().await;
                if let Some(entry) = active.get(ssh_host)
                    && entry.alive.load(Ordering::Acquire)
                    && entry.client.is_connected()
                {
                    return Ok((entry.endpoint.clone(), entry.client.clone()));
                }
            }

            let lock = self.host_lock(ssh_host).await;
            let _guard = lock.lock().await;

            // Re-check under single-flight lock after acquiring it.
            let prev_endpoint = {
                let mut active = self.active.lock().await;
                if let Some(entry) = active.get(ssh_host)
                    && entry.alive.load(Ordering::Acquire)
                    && entry.client.is_connected()
                {
                    return Ok((entry.endpoint.clone(), entry.client.clone()));
                }
                active.remove(ssh_host).map(|mut old| {
                    old.client.mark_disconnected();
                    old.alive.store(false, Ordering::Release);
                    if let Some(tx) = old.tunnel_stop_tx.take() {
                        let _ = tx.send(());
                    }
                    old.endpoint
                })
            };

            let probe = probe_remote_host(ssh_host).await?;
            let target_ver = env!("CARGO_PKG_VERSION");

            let (remote_port, auth_token) = if let (Some(port), Some(ver), Some(tok)) = (
                probe.live_port,
                probe.live_ver.as_deref(),
                probe.live_token.as_deref(),
            ) && ver == target_ver
                && !tok.trim().is_empty()
            {
                tracing::info!(
                    ssh_host,
                    port,
                    version = ver,
                    "Reusing live compatible harbor-node over SSH"
                );
                (port, tok.trim().to_string())
            } else {
                if !probe.bin_exists {
                    let local_bin = resolve_local_node_binary(&probe.os, &probe.arch, target_ver)?;
                    upload_node_binary(ssh_host, &local_bin, &probe.bin_dir, &probe.bin_path)
                        .await?;
                }
                let generated = format!("{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple());
                launch_remote_node(ssh_host, &probe.bin_path, &probe.data_dir, &generated).await?
            };

            let local_port = reserve_loopback_port()?;
            let mut tunnel = spawn_control_tunnel(ssh_host, local_port, remote_port)?;
            let endpoint = format!("http://127.0.0.1:{local_port}");

            if let Err(err) = wait_for_node_health(&mut tunnel, &endpoint).await {
                let _ = tunnel.kill().await;
                return Err(err);
            }

            let client = self.nodes.rebind_ssh_host_endpoint(
                ssh_host,
                prev_endpoint.as_deref(),
                &endpoint,
                Some(auth_token),
            );

            let ws_deadline = Instant::now() + Duration::from_secs(6);
            while !client.is_ready() {
                if let Some(err) = client.last_error()
                    && Instant::now() >= ws_deadline
                {
                    let _ = tunnel.kill().await;
                    self.nodes.remove_client(&endpoint).await;
                    return Err(format!("SSH node WebSocket handshake failed: {err}"));
                }
                if Instant::now() >= ws_deadline {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(25)).await;
            }

            let alive = Arc::new(AtomicBool::new(true));
            let (tunnel_stop_tx, tunnel_stop_rx) = oneshot::channel();
            self.active.lock().await.insert(
                ssh_host.to_string(),
                BootstrappedNode {
                    endpoint: endpoint.clone(),
                    client: client.clone(),
                    alive: alive.clone(),
                    tunnel_stop_tx: Some(tunnel_stop_tx),
                },
            );

            // Supervise control tunnel lifecycle; rebuild automatically if dropped unexpectedly.
            let mgr = self.clone();
            let watch_host = ssh_host.to_string();
            let watch_ep = endpoint.clone();
            tokio::spawn(async move {
                tokio::select! {
                    _ = tunnel.wait() => {
                        alive.store(false, Ordering::Release);
                        mgr.nodes.mark_endpoint_disconnected(&watch_ep);
                        let mut remove_ep = false;
                        {
                            let mut active = mgr.active.lock().await;
                            if let Some(cur) = active.get(&watch_host)
                                && cur.endpoint == watch_ep
                            {
                                active.remove(&watch_host);
                                remove_ep = true;
                            }
                        }
                        if remove_ep {
                            tracing::warn!(ssh_host = %watch_host, endpoint = %watch_ep, "SSH control tunnel exited unexpectedly; scheduling reconnect");
                            if let Err(err) = mgr.ensure_node(&watch_host).await {
                                tracing::warn!(ssh_host = %watch_host, "SSH control tunnel reconnect failed: {err}");
                                mgr.nodes.evict_dead_endpoint(&watch_ep).await;
                            }
                        }
                    }
                    _ = tunnel_stop_rx => {
                        alive.store(false, Ordering::Release);
                        mgr.nodes.mark_endpoint_disconnected(&watch_ep);
                        let _ = tunnel.kill().await;
                    }
                }
            });

            Ok((endpoint, client))
        })
    }

    pub async fn active_ssh_hosts(&self) -> Vec<String> {
        let mut active = self.active.lock().await;
        let mut dead = Vec::new();
        let mut hosts = Vec::new();
        for (host, entry) in active.iter() {
            if entry.alive.load(Ordering::Acquire) {
                hosts.push(host.clone());
            } else {
                dead.push(host.clone());
            }
        }
        for h in dead {
            active.remove(&h);
        }
        hosts.sort();
        hosts
    }

    /// Closes local SSH control tunnels on Hub shutdown without killing surviving remote PTYs.
    pub async fn shutdown_all(&self) {
        let drained: Vec<BootstrappedNode> = {
            let mut active = self.active.lock().await;
            active.drain().map(|(_, v)| v).collect()
        };
        for mut entry in drained {
            entry.alive.store(false, Ordering::Release);
            if let Some(tx) = entry.tunnel_stop_tx.take() {
                let _ = tx.send(());
            }
        }
    }
}

fn build_base_ssh_command(ssh_host: &str) -> Result<Command, String> {
    let target_args = ssh_target_cli_args(ssh_host)?;
    let mut cmd = Command::new("ssh");
    cmd.arg("-T")
        .args(["-o", "BatchMode=yes", "-o", "ConnectTimeout=8"])
        .args(ssh_control_args())
        .args(target_args)
        .kill_on_drop(true);
    Ok(cmd)
}

const HARBOR_SENTINEL_BEGIN: &str = "__HARBOR_BEGIN__";
const HARBOR_SENTINEL_END: &str = "__HARBOR_END__";

const IS_HARBOR_PID_SH: &str = r#"is_harbor_pid() {
  PID="$1"
  [ -n "$PID" ] || return 1
  kill -0 "$PID" 2>/dev/null || return 1
  if [ -r "/proc/$PID/cmdline" ]; then
    tr '\0' ' ' < "/proc/$PID/cmdline" 2>/dev/null | grep -Fq "harbor-daemon"
  else
    ps -p "$PID" -o args= 2>/dev/null | grep -Fq "harbor-daemon"
  fi
}"#;

fn extract_sentinel_block(stdout: &str) -> Result<String, String> {
    let mut lines = Vec::new();
    let mut inside = false;
    let mut found_end = false;
    for raw_line in stdout.lines() {
        let trimmed = raw_line.trim();
        if trimmed == HARBOR_SENTINEL_BEGIN {
            lines.clear();
            inside = true;
            found_end = false;
            continue;
        }
        if trimmed == HARBOR_SENTINEL_END && inside {
            inside = false;
            found_end = true;
            continue;
        }
        if inside {
            lines.push(raw_line);
        }
    }
    if found_end {
        Ok(lines.join("\n"))
    } else {
        Err("Missing Harbor sentinel delimiters in remote stdout".to_string())
    }
}

async fn probe_remote_host(ssh_host: &str) -> Result<RemoteProbe, String> {
    let ver = env!("CARGO_PKG_VERSION");
    let custom_data_dir = std::env::var("HARBOR_SSH_NODE_DATA_DIR")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());

    let data_dir_expr = match custom_data_dir {
        Some(dir) => format!("'{}'", dir.replace('\'', "'\\''")),
        None => format!(r#""$HOME/.local/share/harbor/node/v{ver}""#),
    };

    let script = format!(
        r#"set -e
{IS_HARBOR_PID_SH}
UNAME_S=$(uname -s)
UNAME_M=$(uname -m)
BIN_DIR="$HOME/.local/share/harbor/bin"
BIN_PATH="$BIN_DIR/harbor-daemon-{ver}"
DATA_DIR={data_dir_expr}
BIN_EXISTS=0
if [ -x "$BIN_PATH" ] && "$BIN_PATH" --version 2>/dev/null | grep -Fq "harbor-daemon {ver}"; then
  BIN_EXISTS=1
fi
LIVE_PID=""
LIVE_PORT=""
LIVE_VER=""
LIVE_TOKEN=""
if [ -s "$DATA_DIR/daemon.json" ] && [ -s "$DATA_DIR/auth.token" ]; then
  LIVE_PID=$(sed -n 's/.*"pid"[[:space:]]*:[[:space:]]*\([0-9]*\).*/\1/p' "$DATA_DIR/daemon.json" | head -n1)
  LIVE_PORT=$(sed -n 's/.*"port"[[:space:]]*:[[:space:]]*\([0-9]*\).*/\1/p' "$DATA_DIR/daemon.json" | head -n1)
  LIVE_VER=$(sed -n 's/.*"version"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$DATA_DIR/daemon.json" | head -n1)
  if [ -n "$LIVE_PID" ] && [ -n "$LIVE_PORT" ] && is_harbor_pid "$LIVE_PID"; then
    LIVE_TOKEN=$(cat "$DATA_DIR/auth.token" 2>/dev/null || true)
  else
    LIVE_PID=""
    LIVE_PORT=""
    LIVE_VER=""
  fi
fi
printf '{begin}\nUNAME_S=%s\nUNAME_M=%s\nBIN_DIR=%s\nBIN_PATH=%s\nDATA_DIR=%s\nBIN_EXISTS=%s\nLIVE_PORT=%s\nLIVE_VER=%s\nLIVE_TOKEN=%s\n{end}\n' \
  "$UNAME_S" "$UNAME_M" "$BIN_DIR" "$BIN_PATH" "$DATA_DIR" "$BIN_EXISTS" "$LIVE_PORT" "$LIVE_VER" "$LIVE_TOKEN"
"#,
        begin = HARBOR_SENTINEL_BEGIN,
        end = HARBOR_SENTINEL_END,
    );

    let mut cmd = build_base_ssh_command(ssh_host)?;
    cmd.arg("sh")
        .arg("-s")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("Failed to invoke ssh for '{ssh_host}': {e}"))?;
    let output = tokio::time::timeout(Duration::from_secs(12), async {
        if let Some(mut stdin) = child.stdin.take() {
            stdin
                .write_all(script.as_bytes())
                .await
                .map_err(|e| format!("Failed writing probe script for '{ssh_host}': {e}"))?;
        }
        child
            .wait_with_output()
            .await
            .map_err(|e| format!("Failed waiting on ssh probe for '{ssh_host}': {e}"))
    })
    .await
    .map_err(|_| format!("Timed out probing SSH host '{ssh_host}'"))??;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        return Err(format_ssh_stderr_hint(
            if stderr.is_empty() {
                "non-zero ssh probe exit"
            } else {
                &stderr
            },
            &format!("SSH connection failed for '{ssh_host}'"),
        ));
    }

    let stdout = String::from_utf8_lossy(&output.stdout);
    let block = extract_sentinel_block(&stdout)
        .map_err(|e| format!("Invalid SSH probe output from '{ssh_host}': {e}"))?;
    let mut kv = HashMap::new();
    for line in block.lines() {
        if let Some((k, v)) = line.split_once('=') {
            kv.insert(k.trim().to_string(), v.trim().to_string());
        }
    }

    let raw_os = kv.remove("UNAME_S").unwrap_or_default();
    let raw_arch = kv.remove("UNAME_M").unwrap_or_default();
    let os = normalize_os(&raw_os)?;
    let arch = normalize_arch(&raw_arch)?;

    Ok(RemoteProbe {
        os,
        arch,
        bin_dir: kv.remove("BIN_DIR").unwrap_or_default(),
        bin_path: kv.remove("BIN_PATH").unwrap_or_default(),
        data_dir: kv.remove("DATA_DIR").unwrap_or_default(),
        bin_exists: kv.get("BIN_EXISTS").is_some_and(|v| v == "1"),
        live_port: kv
            .get("LIVE_PORT")
            .and_then(|s| s.parse::<u16>().ok())
            .filter(|&p| p > 0),
        live_ver: kv.remove("LIVE_VER").filter(|s| !s.is_empty()),
        live_token: kv.remove("LIVE_TOKEN").filter(|s| !s.is_empty()),
    })
}

fn normalize_os(raw: &str) -> Result<String, String> {
    match raw {
        "Linux" | "linux" => Ok("linux".into()),
        "Darwin" | "macos" => Ok("macos".into()),
        other => Err(format!(
            "Unsupported remote OS '{other}' on SSH host (Harbor Node supports Linux and macOS)"
        )),
    }
}

fn normalize_arch(raw: &str) -> Result<String, String> {
    match raw {
        "x86_64" | "amd64" => Ok("x86_64".into()),
        "aarch64" | "arm64" => Ok("aarch64".into()),
        other => Err(format!(
            "Unsupported remote CPU architecture '{other}' on SSH host (Harbor Node supports x86_64 and aarch64/arm64)"
        )),
    }
}

fn resolve_local_node_binary(os: &str, arch: &str, version: &str) -> Result<PathBuf, String> {
    if let Ok(explicit) = std::env::var("HARBOR_NODE_BINARY") {
        let p = PathBuf::from(explicit.trim());
        if p.is_file() {
            return Ok(p);
        }
        return Err(format!(
            "HARBOR_NODE_BINARY='{}' does not exist",
            p.display()
        ));
    }

    let candidate_names = [
        format!("harbor-daemon-{os}-{arch}-musl"),
        format!("harbor-daemon-{os}-{arch}"),
        "harbor-daemon".to_string(),
    ];

    if let Ok(dir) = std::env::var("HARBOR_NODE_BIN_DIR") {
        let base = PathBuf::from(dir.trim()).join(format!("v{version}"));
        for name in &candidate_names {
            let p = base.join(name);
            if p.is_file() {
                return Ok(p);
            }
        }
    }

    if let Some(home) = std::env::var_os("HOME") {
        let base = PathBuf::from(home)
            .join(".local/share/harbor/node-bins")
            .join(format!("v{version}"));
        for name in &candidate_names {
            let p = base.join(name);
            if p.is_file() {
                return Ok(p);
            }
        }
    }

    // Same-OS + same-arch local build fallback (development & integration tests).
    let host_os = std::env::consts::OS;
    let host_arch = std::env::consts::ARCH;
    if os == host_os
        && arch == host_arch
        && let Ok(exe) = std::env::current_exe()
    {
        let fname = exe.file_name().and_then(|s| s.to_str()).unwrap_or("");
        if fname == "harbor-daemon" {
            return Ok(exe);
        }
        if let Some(dir) = exe.parent() {
            let direct = dir.join("harbor-daemon");
            if direct.is_file() {
                return Ok(direct);
            }
            if let Some(target_profile) = dir.parent() {
                let sibling = target_profile.join("harbor-daemon");
                if sibling.is_file() {
                    return Ok(sibling);
                }
            }
        }
    }

    Err(format!(
        "No harbor-node binary found for {os}/{arch} v{version}; set HARBOR_NODE_BINARY or place static binary under ~/.local/share/harbor/node-bins/v{version}/"
    ))
}

async fn upload_node_binary(
    ssh_host: &str,
    local_bin: &Path,
    remote_bin_dir: &str,
    remote_bin_path: &str,
) -> Result<(), String> {
    let script = format!(
        r#"umask 077 && mkdir -p {} && cat > {}.tmp.$$ && chmod +x {}.tmp.$$ && mv -f {}.tmp.$$ {}"#,
        shell_quote(remote_bin_dir),
        shell_quote(remote_bin_path),
        shell_quote(remote_bin_path),
        shell_quote(remote_bin_path),
        shell_quote(remote_bin_path),
    );
    let mut cmd = build_base_ssh_command(ssh_host)?;
    cmd.arg("sh")
        .arg("-c")
        .arg(&script)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("Failed to start binary upload to '{ssh_host}': {e}"))?;

    let output = tokio::time::timeout(Duration::from_secs(60), async {
        let mut file = tokio::fs::File::open(local_bin)
            .await
            .map_err(|e| format!("Failed to open '{}': {e}", local_bin.display()))?;
        {
            let mut stdin = child
                .stdin
                .take()
                .ok_or_else(|| "Missing ssh upload stdin pipe".to_string())?;
            tokio::io::copy(&mut file, &mut stdin)
                .await
                .map_err(|e| format!("Failed streaming harbor-node binary to '{ssh_host}': {e}"))?;
        }
        child
            .wait_with_output()
            .await
            .map_err(|e| format!("Upload wait failed for '{ssh_host}': {e}"))
    })
    .await
    .map_err(|_| format!("Timed out uploading harbor-node binary to '{ssh_host}'"))??;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        return Err(format_ssh_stderr_hint(
            &stderr,
            &format!("Failed to deploy harbor-node binary to '{ssh_host}'"),
        ));
    }
    Ok(())
}

async fn launch_remote_node(
    ssh_host: &str,
    bin_path: &str,
    data_dir: &str,
    token: &str,
) -> Result<(u16, String), String> {
    let idle_secs: u64 = std::env::var("HARBOR_SSH_NODE_IDLE_SECS")
        .ok()
        .and_then(|s| s.trim().parse().ok())
        .unwrap_or(60);
    let orphan_secs: u64 = std::env::var("HARBOR_SSH_NODE_ORPHAN_SECS")
        .ok()
        .and_then(|s| s.trim().parse().ok())
        .unwrap_or(86400);
    let target_ver = env!("CARGO_PKG_VERSION");

    // Delivered over SSH stdin (`sh -s`), never process argv, and guarded by atomic $DATA_DIR.lock.
    let script = format!(
        r#"set -e
umask 077
{IS_HARBOR_PID_SH}
HARBOR_TOK={tok}
DD={dd}
DATA_PARENT=$(dirname "$DD")
mkdir -p "$DATA_PARENT" "$DD"
LOCK_DIR="$DD.lock"
i=0
while ! mkdir "$LOCK_DIR" 2>/dev/null; do
  if [ -s "$LOCK_DIR/pid" ]; then
    LPID=$(cat "$LOCK_DIR/pid" 2>/dev/null || true)
    if [ -n "$LPID" ] && ! kill -0 "$LPID" 2>/dev/null; then
      rm -rf "$LOCK_DIR"
      continue
    fi
  fi
  i=$((i + 1))
  if [ "$i" -ge 120 ]; then
    echo "Timed out waiting for remote harbor lock at $LOCK_DIR" >&2
    exit 1
  fi
  sleep 0.1
done
echo $$ > "$LOCK_DIR/pid"
trap 'rm -rf "$LOCK_DIR"' EXIT INT TERM

if [ -s "$DD/daemon.json" ] && [ -s "$DD/auth.token" ]; then
  LIVE_PID=$(sed -n 's/.*"pid"[[:space:]]*:[[:space:]]*\([0-9]*\).*/\1/p' "$DD/daemon.json" | head -n1)
  LIVE_PORT=$(sed -n 's/.*"port"[[:space:]]*:[[:space:]]*\([0-9]*\).*/\1/p' "$DD/daemon.json" | head -n1)
  LIVE_VER=$(sed -n 's/.*"version"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$DD/daemon.json" | head -n1)
  if [ -n "$LIVE_PID" ] && [ -n "$LIVE_PORT" ] && [ "$LIVE_VER" = "{ver}" ] && is_harbor_pid "$LIVE_PID"; then
    LIVE_TOK=$(cat "$DD/auth.token" 2>/dev/null || true)
    if [ -n "$LIVE_TOK" ]; then
      printf '{begin}\nTOKEN=%s\n' "$LIVE_TOK"
      cat "$DD/daemon.json"
      printf '\n{end}\n'
      exit 0
    fi
  fi
fi

rm -f "$DD/daemon.json"
printf '%s' "$HARBOR_TOK" > "$DD/auth.token"
chmod 600 "$DD/auth.token"
nohup {bp} --mode node --host 127.0.0.1 --port 0 --data-dir "$DD" --auth-token-file "$DD/auth.token" --idle-shutdown-secs {idle} --orphan-timeout-secs {orphan} >"$DD/node.log" 2>&1 < /dev/null &
j=0
while [ "$j" -lt 80 ]; do
  if [ -s "$DD/daemon.json" ]; then
    printf '{begin}\nTOKEN=%s\n' "$HARBOR_TOK"
    cat "$DD/daemon.json"
    printf '\n{end}\n'
    exit 0
  fi
  j=$((j + 1))
  sleep 0.1
done
echo "Remote harbor-node did not emit daemon.json in time:" >&2
cat "$DD/node.log" >&2 || true
exit 1"#,
        tok = shell_quote(token),
        dd = shell_quote(data_dir),
        bp = shell_quote(bin_path),
        idle = idle_secs,
        orphan = orphan_secs,
        ver = target_ver,
        begin = HARBOR_SENTINEL_BEGIN,
        end = HARBOR_SENTINEL_END,
    );

    let mut cmd = build_base_ssh_command(ssh_host)?;
    cmd.arg("sh")
        .arg("-s")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("Failed to launch harbor-node on '{ssh_host}': {e}"))?;

    let output = tokio::time::timeout(Duration::from_secs(20), async {
        if let Some(mut stdin) = child.stdin.take() {
            stdin.write_all(script.as_bytes()).await.map_err(|e| {
                format!("Failed writing launch script to ssh stdin for '{ssh_host}': {e}")
            })?;
        }
        child
            .wait_with_output()
            .await
            .map_err(|e| format!("Failed to launch harbor-node on '{ssh_host}': {e}"))
    })
    .await
    .map_err(|_| format!("Timed out launching harbor-node on '{ssh_host}'"))??;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        return Err(format_ssh_stderr_hint(
            &stderr,
            &format!("Failed to start remote harbor-node on '{ssh_host}'"),
        ));
    }

    let stdout = String::from_utf8_lossy(&output.stdout);
    let block = extract_sentinel_block(&stdout)
        .map_err(|e| format!("Invalid launch output from '{ssh_host}': {e}"))?;
    let mut resolved_token: Option<String> = None;
    let mut json_buf = String::new();
    for line in block.lines() {
        if resolved_token.is_none()
            && let Some(tok) = line.strip_prefix("TOKEN=")
        {
            resolved_token = Some(tok.trim().to_string());
        } else {
            json_buf.push_str(line);
            json_buf.push('\n');
        }
    }

    let manifest =
        serde_json::from_str::<crate::lock::DaemonManifest>(json_buf.trim()).map_err(|e| {
            format!("Invalid remote daemon.json from '{ssh_host}': {e} (output: {stdout})")
        })?;
    let tok = resolved_token
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| token.to_string());
    Ok((manifest.port, tok))
}

fn reserve_loopback_port() -> Result<u16, String> {
    let listener = std::net::TcpListener::bind(("127.0.0.1", 0))
        .map_err(|e| format!("Failed to bind local port for SSH control tunnel: {e}"))?;
    listener
        .local_addr()
        .map(|a| a.port())
        .map_err(|e| format!("Failed to read ephemeral local port: {e}"))
}

fn spawn_control_tunnel(
    ssh_host: &str,
    local_port: u16,
    remote_port: u16,
) -> Result<Child, String> {
    let spec = format!("127.0.0.1:{local_port}:127.0.0.1:{remote_port}");
    let forward_args = build_ssh_forward_args(&spec, ssh_host, ssh_config_path().as_deref())?;
    let mut cmd = Command::new("ssh");
    cmd.arg("-T")
        .args(forward_args)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    cmd.spawn()
        .map_err(|e| format!("Failed to spawn SSH control tunnel for '{ssh_host}': {e}"))
}

async fn wait_for_node_health(tunnel: &mut Child, endpoint: &str) -> Result<(), String> {
    let http = reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(2))
        .timeout(Duration::from_secs(2))
        .build()
        .map_err(|e| e.to_string())?;
    let health_url = format!("{endpoint}/node/health");
    let deadline = Instant::now() + Duration::from_secs(6);
    loop {
        if let Ok(Some(status)) = tunnel.try_wait() {
            let mut err_buf = Vec::new();
            if let Some(mut se) = tunnel.stderr.take() {
                let _ = tokio::time::timeout(
                    Duration::from_millis(200),
                    AsyncReadExt::take(&mut se, 1024).read_to_end(&mut err_buf),
                )
                .await;
            }
            let text = String::from_utf8_lossy(&err_buf).trim().to_string();
            let fallback = format!("control tunnel exited ({status})");
            return Err(format_ssh_stderr_hint(
                if text.is_empty() { &fallback } else { &text },
                "SSH control tunnel failed",
            ));
        }

        if let Ok(res) = http.get(&health_url).send().await
            && res.status().is_success()
            && let Ok(health) = res.json::<HealthResponse>().await
        {
            if health.mode != "node" {
                return Err(format!(
                    "Tunneled endpoint returned mode='{}', expected 'node'",
                    health.mode
                ));
            }
            if health.protocol_version != PROTOCOL_VERSION {
                return Err(format!(
                    "Remote harbor-node protocol v{} mismatches Hub v{}",
                    health.protocol_version, PROTOCOL_VERSION
                ));
            }
            return Ok(());
        }

        if Instant::now() >= deadline {
            return Err(format!(
                "Timed out waiting for tunneled harbor-node health at {health_url}"
            ));
        }
        tokio::time::sleep(Duration::from_millis(40)).await;
    }
}

fn shell_quote(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 2);
    out.push('\'');
    for ch in s.chars() {
        if ch == '\'' {
            out.push_str("'\\''");
        } else {
            out.push(ch);
        }
    }
    out.push('\'');
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalizes_supported_platforms_and_rejects_unknown() {
        assert_eq!(normalize_os("Linux").unwrap(), "linux");
        assert_eq!(normalize_os("Darwin").unwrap(), "macos");
        assert!(normalize_os("FreeBSD").is_err());

        assert_eq!(normalize_arch("x86_64").unwrap(), "x86_64");
        assert_eq!(normalize_arch("arm64").unwrap(), "aarch64");
        assert!(normalize_arch("riscv64").is_err());
    }

    #[test]
    fn extract_sentinel_block_strips_login_shell_noise() {
        let noisy = "Welcome from .bashrc\nUNAME_S=fake\n__HARBOR_BEGIN__\nUNAME_S=Linux\nUNAME_M=x86_64\n__HARBOR_END__\nlogout\n";
        let extracted = extract_sentinel_block(noisy).unwrap();
        assert_eq!(extracted, "UNAME_S=Linux\nUNAME_M=x86_64");
        assert!(extract_sentinel_block("no delimiters here").is_err());
    }
}
