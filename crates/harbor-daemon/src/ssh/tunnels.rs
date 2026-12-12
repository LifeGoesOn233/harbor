use std::collections::{BTreeSet, HashMap};
use std::process::Stdio;
use std::sync::Arc;
use std::time::{Duration, Instant};

use harbor_protocol::{PortForwardSpec, PortForwardStatus, WsServerEvent};
use tokio::io::AsyncReadExt;
use tokio::net::TcpStream;
use tokio::process::{Child, Command};
use tokio::sync::{Mutex, broadcast, oneshot};

use super::{build_ssh_forward_args, format_ssh_stderr_hint, ssh_config_path};

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct ForwardKey {
    ssh_host: String,
    root_path: String,
    name: String,
}

pub fn ssh_target_key(ssh_host: &str, root_path: &str) -> String {
    format!("{ssh_host}:{root_path}")
}

struct TunnelHandle {
    project_id: String,
    spec: PortForwardSpec,
    stop_tx: oneshot::Sender<()>,
    done_rx: oneshot::Receiver<()>,
}

impl TunnelHandle {
    async fn stop(self) {
        let _ = self.stop_tx.send(());
        let _ = tokio::time::timeout(Duration::from_secs(2), self.done_rx).await;
    }
}

#[derive(Default)]
struct TunnelRegistry {
    active: HashMap<ForwardKey, TunnelHandle>,
    recent_errors: HashMap<ForwardKey, String>,
}

/// Manages `ssh -N -L` user port-forward tunnels independently from session execution nodes.
#[derive(Clone)]
pub struct TunnelManager {
    registry: Arc<Mutex<TunnelRegistry>>,
    events_tx: broadcast::Sender<WsServerEvent>,
}

impl TunnelManager {
    pub fn new(events_tx: broadcast::Sender<WsServerEvent>) -> Self {
        Self {
            registry: Arc::new(Mutex::new(TunnelRegistry::default())),
            events_tx,
        }
    }

    pub async fn list_forwards_for_target(
        &self,
        project_id: &str,
        session_id: Option<&str>,
        ssh_host: &str,
        root_path: &str,
        specs: &[PortForwardSpec],
    ) -> Vec<PortForwardStatus> {
        let target_key = ssh_target_key(ssh_host, root_path);
        let reg = self.registry.lock().await;
        specs
            .iter()
            .map(|spec| {
                let key = ForwardKey {
                    ssh_host: ssh_host.to_string(),
                    root_path: root_path.to_string(),
                    name: spec.name.clone(),
                };
                let active = reg.active.contains_key(&key);
                let error = if active {
                    None
                } else {
                    reg.recent_errors.get(&key).cloned()
                };
                PortForwardStatus {
                    project_id: project_id.to_string(),
                    session_id: session_id.map(str::to_string),
                    target_key: target_key.clone(),
                    name: spec.name.clone(),
                    local_port: spec.local_port,
                    remote_port: spec.remote_port,
                    active,
                    error,
                }
            })
            .collect()
    }

    pub async fn start_forward_for_target(
        &self,
        project_id: &str,
        session_id: Option<&str>,
        ssh_host: &str,
        root_path: &str,
        forward: &PortForwardSpec,
    ) -> Result<PortForwardStatus, String> {
        let target_key = ssh_target_key(ssh_host, root_path);
        let key = ForwardKey {
            ssh_host: ssh_host.to_string(),
            root_path: root_path.to_string(),
            name: forward.name.clone(),
        };

        {
            let reg = self.registry.lock().await;
            if reg.active.contains_key(&key) {
                return Ok(PortForwardStatus {
                    project_id: project_id.to_string(),
                    session_id: session_id.map(str::to_string),
                    target_key,
                    name: forward.name.clone(),
                    local_port: forward.local_port,
                    remote_port: forward.remote_port,
                    active: true,
                    error: None,
                });
            }
        }

        if std::net::TcpListener::bind(("127.0.0.1", forward.local_port)).is_err() {
            return Err(format!(
                "Local port {} is already in use by another process",
                forward.local_port
            ));
        }

        let spec_arg = format!(
            "127.0.0.1:{}:127.0.0.1:{}",
            forward.local_port, forward.remote_port
        );
        let forward_args =
            build_ssh_forward_args(&spec_arg, ssh_host, ssh_config_path().as_deref())?;
        let mut cmd = Command::new("ssh");
        cmd.args(forward_args)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::piped())
            .kill_on_drop(true);

        let mut child = cmd
            .spawn()
            .map_err(|e| format!("Failed to spawn ssh tunnel: {e}"))?;

        wait_until_forward_ready(&mut child, forward.local_port).await?;

        let (stop_tx, mut stop_rx) = oneshot::channel::<()>();
        let (done_tx, done_rx) = oneshot::channel::<()>();
        let watcher_reg = self.registry.clone();
        let watcher_events = self.events_tx.clone();
        let watcher_key = key.clone();
        let watcher_project = project_id.to_string();

        tokio::spawn(async move {
            let mut stderr = child.stderr.take();
            tokio::select! {
                _ = &mut stop_rx => {
                    let _ = child.kill().await;
                    let _ = child.wait().await;
                }
                status = child.wait() => {
                    let msg = match status {
                        Ok(s) => {
                            let mut err_buf = Vec::new();
                            if let Some(ref mut se) = stderr {
                                let _ = tokio::time::timeout(
                                    Duration::from_millis(200),
                                    AsyncReadExt::take(se, 1024).read_to_end(&mut err_buf),
                                ).await;
                            }
                            let text = String::from_utf8_lossy(&err_buf).trim().to_string();
                            if text.is_empty() {
                                format!("Tunnel exited ({s})")
                            } else {
                                format_ssh_stderr_hint(&text, "Tunnel error")
                            }
                        }
                        Err(e) => format!("Tunnel error: {e}"),
                    };
                    let mut reg = watcher_reg.lock().await;
                    reg.active.remove(&watcher_key);
                    reg.recent_errors.insert(watcher_key, msg);
                    drop(reg);
                    let _ = watcher_events.send(WsServerEvent::PortForwardsChanged {
                        project_id: watcher_project,
                    });
                }
            }
            let _ = done_tx.send(());
        });

        {
            let mut reg = self.registry.lock().await;
            reg.recent_errors.remove(&key);
            reg.active.insert(
                key,
                TunnelHandle {
                    project_id: project_id.to_string(),
                    spec: forward.clone(),
                    stop_tx,
                    done_rx,
                },
            );
        }

        let _ = self.events_tx.send(WsServerEvent::PortForwardsChanged {
            project_id: project_id.to_string(),
        });

        Ok(PortForwardStatus {
            project_id: project_id.to_string(),
            session_id: session_id.map(str::to_string),
            target_key,
            name: forward.name.clone(),
            local_port: forward.local_port,
            remote_port: forward.remote_port,
            active: true,
            error: None,
        })
    }

    pub async fn stop_forward_for_target(
        &self,
        project_id: &str,
        session_id: Option<&str>,
        ssh_host: &str,
        root_path: &str,
        forward_name: &str,
    ) -> Result<PortForwardStatus, String> {
        let target_key = ssh_target_key(ssh_host, root_path);
        let key = ForwardKey {
            ssh_host: ssh_host.to_string(),
            root_path: root_path.to_string(),
            name: forward_name.to_string(),
        };
        let handle = {
            let mut reg = self.registry.lock().await;
            reg.recent_errors.remove(&key);
            reg.active.remove(&key)
        };
        let Some(handle) = handle else {
            return Err(format!("Port forward '{forward_name}' is not active"));
        };
        let spec = handle.spec.clone();
        handle.stop().await;

        let _ = self.events_tx.send(WsServerEvent::PortForwardsChanged {
            project_id: project_id.to_string(),
        });

        Ok(PortForwardStatus {
            project_id: project_id.to_string(),
            session_id: session_id.map(str::to_string),
            target_key,
            name: spec.name,
            local_port: spec.local_port,
            remote_port: spec.remote_port,
            active: false,
            error: None,
        })
    }

    pub async fn stop_project_forwards(&self, project_id: &str) {
        let handles: Vec<TunnelHandle> = {
            let mut reg = self.registry.lock().await;
            let keys: Vec<ForwardKey> = reg
                .active
                .iter()
                .filter(|(_, entry)| entry.project_id == project_id)
                .map(|(k, _)| k.clone())
                .collect();
            let mut removed = Vec::with_capacity(keys.len());
            for key in keys {
                reg.recent_errors.remove(&key);
                if let Some(entry) = reg.active.remove(&key) {
                    removed.push(entry);
                }
            }
            removed
        };
        for handle in handles {
            handle.stop().await;
        }
    }

    pub async fn list_all_active_forwards(&self) -> Vec<PortForwardStatus> {
        let reg = self.registry.lock().await;
        let mut statuses: Vec<PortForwardStatus> = reg
            .active
            .iter()
            .map(|(key, entry)| PortForwardStatus {
                project_id: entry.project_id.clone(),
                session_id: None,
                target_key: ssh_target_key(&key.ssh_host, &key.root_path),
                name: entry.spec.name.clone(),
                local_port: entry.spec.local_port,
                remote_port: entry.spec.remote_port,
                active: true,
                error: None,
            })
            .collect();
        statuses.sort_by(|a, b| a.local_port.cmp(&b.local_port).then(a.name.cmp(&b.name)));
        statuses
    }

    /// Returns unique SSH hosts holding active port-forward tunnels without string-splitting target keys.
    pub async fn active_ssh_hosts(&self) -> Vec<String> {
        let reg = self.registry.lock().await;
        let hosts: BTreeSet<String> = reg
            .active
            .keys()
            .filter(|k| !k.ssh_host.is_empty())
            .map(|k| k.ssh_host.clone())
            .collect();
        hosts.into_iter().collect()
    }

    pub async fn shutdown_all(&self) {
        let handles: Vec<TunnelHandle> = {
            let mut reg = self.registry.lock().await;
            reg.recent_errors.clear();
            reg.active.drain().map(|(_, entry)| entry).collect()
        };
        for handle in handles {
            handle.stop().await;
        }
    }
}

async fn read_forward_exit_error(
    exit_status: std::process::ExitStatus,
    child: &mut Child,
) -> String {
    let mut err_msg = format!("SSH port forward exited ({exit_status})");
    if let Some(mut se) = child.stderr.take() {
        let mut buf = Vec::new();
        let _ = tokio::time::timeout(
            Duration::from_millis(200),
            AsyncReadExt::take(&mut se, 1024).read_to_end(&mut buf),
        )
        .await;
        let text = String::from_utf8_lossy(&buf).trim().to_string();
        if !text.is_empty() {
            err_msg = format_ssh_stderr_hint(&text, "Tunnel error");
        }
    }
    err_msg
}

async fn wait_until_forward_ready(child: &mut Child, local_port: u16) -> Result<(), String> {
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        if let Ok(Some(exit_status)) = child.try_wait() {
            return Err(read_forward_exit_error(exit_status, child).await);
        }
        if TcpStream::connect(("127.0.0.1", local_port)).await.is_ok() {
            // Confirm ssh is still alive so another pre-existing listener cannot trigger a false positive.
            if let Ok(Some(exit_status)) = child.try_wait() {
                return Err(read_forward_exit_error(exit_status, child).await);
            }
            return Ok(());
        }
        if Instant::now() >= deadline {
            let _ = child.kill().await;
            return Err(format!(
                "Timed out waiting for SSH port forward to listen on 127.0.0.1:{local_port}"
            ));
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn active_ssh_hosts_preserves_colons_and_ipv6() {
        let (tx, _rx) = broadcast::channel(8);
        let mgr = TunnelManager::new(tx);
        let (stop_tx, _stop_rx) = oneshot::channel();
        let (_done_tx, done_rx) = oneshot::channel();
        mgr.registry.lock().await.active.insert(
            ForwardKey {
                ssh_host: "[::1]:2222".into(),
                root_path: "/repo".into(),
                name: "web".into(),
            },
            TunnelHandle {
                project_id: "p1".into(),
                spec: PortForwardSpec {
                    name: "web".into(),
                    local_port: 8080,
                    remote_port: 8080,
                },
                stop_tx,
                done_rx,
            },
        );
        assert_eq!(mgr.active_ssh_hosts().await, vec!["[::1]:2222".to_string()]);
    }

    #[tokio::test]
    async fn start_forward_rejects_already_occupied_local_port() {
        let occupied = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let port = occupied.local_addr().unwrap().port();
        let (tx, _rx) = broadcast::channel(8);
        let mgr = TunnelManager::new(tx);
        let err = mgr
            .start_forward_for_target(
                "p1",
                None,
                "gpu-box",
                "/repo",
                &PortForwardSpec {
                    name: "web".into(),
                    local_port: port,
                    remote_port: 8080,
                },
            )
            .await
            .unwrap_err();
        assert!(err.contains("already in use"), "got: {err}");
    }
}
