use std::collections::HashMap;
use std::io;
use std::path::{Component, Path, PathBuf};
use std::pin::Pin;
use std::process::Stdio;
use std::sync::Arc;
use std::task::{Context, Poll};
use std::time::Duration;

use harbor_core::fs::{MAX_PREVIEW_BYTES, WorkspaceFs, decode_preview_bytes};
use harbor_core::ssh_config::ssh_target_cli_args;
use harbor_core::{CoreError, CoreResult};
use harbor_protocol::{
    FsEntry, FsListResponse, FsReadResponse, PortForwardSpec, PortForwardStatus, WsServerEvent,
};
use russh_sftp::client::SftpSession;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, ReadBuf};
use tokio::process::{Child, ChildStdin, ChildStdout, Command};
use tokio::sync::{Mutex, broadcast};

const CONTROL_DIR: &str = "/tmp/harbor-ssh";

fn build_ssh_control_args(control_dir: &str, config_path: Option<&str>) -> Vec<String> {
    let mut args = vec![
        "-o".to_string(),
        "ControlMaster=auto".to_string(),
        "-o".to_string(),
        "ControlPersist=300".to_string(),
        "-o".to_string(),
        format!("ControlPath={control_dir}/cm-%C"),
    ];
    if let Some(cfg) = config_path.map(str::trim).filter(|s| !s.is_empty()) {
        args.push("-F".to_string());
        args.push(cfg.to_string());
    }
    args
}

fn ssh_config_path() -> Option<String> {
    std::env::var("HARBOR_SSH_CONFIG")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
}

fn build_ssh_forward_args(
    spec_arg: &str,
    ssh_host: &str,
    config_path: Option<&str>,
) -> Vec<String> {
    let mut args = vec![
        "-N".to_string(),
        "-o".to_string(),
        "BatchMode=yes".to_string(),
        "-o".to_string(),
        "ExitOnForwardFailure=yes".to_string(),
        "-o".to_string(),
        "ServerAliveInterval=30".to_string(),
        "-o".to_string(),
        "ControlMaster=no".to_string(),
        "-o".to_string(),
        "ControlPath=none".to_string(),
    ];
    if let Some(cfg) = config_path.map(str::trim).filter(|s| !s.is_empty()) {
        args.push("-F".to_string());
        args.push(cfg.to_string());
    }
    args.push("-L".to_string());
    args.push(spec_arg.to_string());
    args.extend(ssh_target_cli_args(ssh_host));
    args
}

fn format_ssh_stderr_hint(stderr_text: &str, context: &str) -> String {
    let lower = stderr_text.to_ascii_lowercase();
    if lower.contains("permission denied") || lower.contains("authentication failed") {
        format!("{context}: authentication failed (check SSH key/agent or run ssh-copy-id). Details: {stderr_text}")
    } else if lower.contains("could not resolve hostname") || lower.contains("name or service not known") {
        format!("{context}: host not found in DNS or ~/.ssh/config. Details: {stderr_text}")
    } else if lower.contains("connection refused") || lower.contains("timed out") || lower.contains("operation timed out") {
        format!("{context}: network unreachable or sshd port refused/timed out. Details: {stderr_text}")
    } else if lower.contains("host key verification failed") {
        format!("{context}: host key verification failed (check known_hosts). Details: {stderr_text}")
    } else {
        format!("{context}: {stderr_text}")
    }
}

/// Returns OpenSSH `ControlMaster` arguments (plus optional `-F $HARBOR_SSH_CONFIG`)
/// using a short socket directory so connections stay under Linux's 108-byte `SUN_LEN` limit.
pub fn ssh_control_args() -> Vec<String> {
    let control_dir = std::env::var("HARBOR_SSH_CONTROL_DIR")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| CONTROL_DIR.to_string());
    ensure_control_dir(Path::new(&control_dir));

    let config_path = ssh_config_path();
    build_ssh_control_args(&control_dir, config_path.as_deref())
}

fn ensure_control_dir(dir: &Path) {
    if !dir.exists() && std::fs::create_dir_all(dir).is_ok() {
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700));
        }
    }
}

/// Safely single-quotes an arbitrary string for POSIX remote shells.
pub fn shell_single_quote(s: &str) -> String {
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

struct ChildPipe {
    stdout: ChildStdout,
    stdin: ChildStdin,
}

impl AsyncRead for ChildPipe {
    fn poll_read(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        Pin::new(&mut self.stdout).poll_read(cx, buf)
    }
}

impl AsyncWrite for ChildPipe {
    fn poll_write(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &[u8],
    ) -> Poll<io::Result<usize>> {
        Pin::new(&mut self.stdin).poll_write(cx, buf)
    }

    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.stdin).poll_flush(cx)
    }

    fn poll_shutdown(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.stdin).poll_shutdown(cx)
    }
}

/// Zero-invasion SFTP implementation of `WorkspaceFs` backed by OpenSSH `ssh -s sftp` + `russh-sftp`.
pub struct SshWorkspaceFs {
    sftp: SftpSession,
    remote_root: String,
    _child: Mutex<Child>,
}

impl SshWorkspaceFs {
    pub async fn connect(ssh_host: &str, remote_root: &str) -> CoreResult<Self> {
        let mut cmd = Command::new("ssh");
        cmd.args([
            "-o",
            "BatchMode=yes",
            "-o",
            "ConnectTimeout=10",
            "-o",
            "ServerAliveInterval=30",
        ]);
        cmd.args(ssh_control_args());
        cmd.arg("-T")
            .args(ssh_target_cli_args(ssh_host))
            .arg("-s")
            .arg("sftp")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);

        let mut child = cmd.spawn()?;
        let stdin = child
            .stdin
            .take()
            .ok_or_else(|| CoreError::InvalidPath("failed to capture ssh stdin".into()))?;
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| CoreError::InvalidPath("failed to capture ssh stdout".into()))?;
        let mut stderr = child.stderr.take();

        let pipe = ChildPipe { stdout, stdin };
        let sftp = match SftpSession::new(pipe).await {
            Ok(session) => session,
            Err(err) => {
                let mut err_msg = err.to_string();
                if let Some(mut se) = stderr.take() {
                    let mut buf = Vec::new();
                    let _ = tokio::time::timeout(
                        Duration::from_millis(250),
                        AsyncReadExt::take(&mut se, 2048).read_to_end(&mut buf),
                    )
                    .await;
                    let stderr_text = String::from_utf8_lossy(&buf).trim().to_string();
                    if !stderr_text.is_empty() {
                        err_msg = format_ssh_stderr_hint(&stderr_text, "SFTP error");
                    }
                }
                let _ = child.kill().await;
                return Err(CoreError::Io(io::Error::other(format!(
                    "SFTP handshake failed for '{ssh_host}': {err_msg}"
                ))));
            }
        };

        let resolved_root = resolve_remote_root(&sftp, remote_root).await?;

        Ok(Self {
            sftp,
            remote_root: resolved_root,
            _child: Mutex::new(child),
        })
    }

    fn resolve_remote_path(&self, rel_path: &str) -> CoreResult<(String, String)> {
        resolve_remote_subpath(&self.remote_root, rel_path)
    }
}

async fn resolve_remote_root(sftp: &SftpSession, raw_root: &str) -> CoreResult<String> {
    let trimmed = raw_root.trim();
    if trimmed.is_empty() || trimmed == "~" {
        return sftp
            .canonicalize(".")
            .await
            .map_err(|e| CoreError::Io(io::Error::other(format!("SFTP canonicalize: {e}"))));
    }
    if let Some(rest) = trimmed.strip_prefix("~/") {
        let home = sftp
            .canonicalize(".")
            .await
            .map_err(|e| CoreError::Io(io::Error::other(format!("SFTP canonicalize: {e}"))))?;
        let clean_rest = rest.trim_matches('/');
        if clean_rest.is_empty() {
            return Ok(home);
        }
        return Ok(format!("{}/{}", home.trim_end_matches('/'), clean_rest));
    }
    if trimmed == "/" {
        return Ok("/".to_string());
    }
    Ok(trimmed.trim_end_matches('/').to_string())
}

fn resolve_remote_subpath(remote_root: &str, rel_path: &str) -> CoreResult<(String, String)> {
    let trimmed = rel_path.trim().trim_start_matches('/');
    let mut normalized = PathBuf::new();

    for component in Path::new(trimmed).components() {
        match component {
            Component::CurDir => {}
            Component::Normal(part) => normalized.push(part),
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                return Err(CoreError::PathEscape(rel_path.to_string()));
            }
        }
    }

    let clean_rel = normalized
        .iter()
        .map(|p| p.to_string_lossy().into_owned())
        .collect::<Vec<_>>()
        .join("/");

    let target = if clean_rel.is_empty() {
        remote_root.to_string()
    } else if remote_root == "/" {
        format!("/{clean_rel}")
    } else {
        format!("{}/{}", remote_root.trim_end_matches('/'), clean_rel)
    };

    Ok((clean_rel, target))
}

impl WorkspaceFs for SshWorkspaceFs {
    async fn list_dir(&self, rel_path: &str) -> CoreResult<FsListResponse> {
        let (clean_rel, target) = self.resolve_remote_path(rel_path)?;
        let read_dir = self
            .sftp
            .read_dir(&target)
            .await
            .map_err(|e| CoreError::Io(io::Error::other(format!("SFTP list_dir '{target}': {e}"))))?;

        let mut entries = Vec::new();
        for entry in read_dir {
            let file_name = entry.file_name();
            if file_name == "." || file_name == ".." || file_name == ".git" {
                continue;
            }
            let entry_rel = if clean_rel.is_empty() {
                file_name.clone()
            } else {
                format!("{clean_rel}/{file_name}")
            };
            let full_path = if target == "/" {
                format!("/{file_name}")
            } else {
                format!("{}/{}", target.trim_end_matches('/'), file_name)
            };

            let raw_meta = entry.metadata();
            let is_symlink = raw_meta.is_symlink() || entry.file_type().is_symlink();
            let resolved_meta = if is_symlink {
                self.sftp.metadata(&full_path).await.unwrap_or(raw_meta)
            } else {
                raw_meta
            };
            let is_dir = resolved_meta.is_dir();
            let size = if is_dir { 0 } else { resolved_meta.len() };

            entries.push(FsEntry {
                name: file_name,
                rel_path: entry_rel,
                is_dir,
                size,
                is_symlink,
            });
        }

        entries.sort_by(|a, b| {
            b.is_dir
                .cmp(&a.is_dir)
                .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
        });

        Ok(FsListResponse {
            resolved_root: Some(self.remote_root.clone()),
            rel_path: clean_rel,
            entries,
        })
    }

    async fn read_file(&self, rel_path: &str) -> CoreResult<FsReadResponse> {
        let (clean_rel, target) = self.resolve_remote_path(rel_path)?;
        let meta = self
            .sftp
            .metadata(&target)
            .await
            .map_err(|e| CoreError::Io(io::Error::other(format!("SFTP stat '{target}': {e}"))))?;
        if meta.is_dir() {
            return Err(CoreError::InvalidPath(format!(
                "'{clean_rel}' is a directory"
            )));
        }

        let total_size = meta.len();
        let file = self
            .sftp
            .open(&target)
            .await
            .map_err(|e| CoreError::Io(io::Error::other(format!("SFTP open '{target}': {e}"))))?;

        let mut bytes = Vec::new();
        AsyncReadExt::take(file, (MAX_PREVIEW_BYTES + 1) as u64)
            .read_to_end(&mut bytes)
            .await?;

        Ok(decode_preview_bytes(clean_rel, total_size, &bytes))
    }
}

struct PortForwardEntry {
    project_id: String,
    child: Child,
    spec: PortForwardSpec,
}

type SftpCacheKey = (String, String);
type ForwardKey = (String, String);

pub fn ssh_target_key(ssh_host: &str, root_path: &str) -> String {
    format!("{ssh_host}:{root_path}")
}

/// Manages multiplexed SFTP workspace drivers and local SSH port forwards.
#[derive(Clone)]
pub struct SshManager {
    sftp_pool: Arc<Mutex<HashMap<SftpCacheKey, Arc<SshWorkspaceFs>>>>,
    forwards: Arc<Mutex<HashMap<ForwardKey, PortForwardEntry>>>,
    events_tx: broadcast::Sender<WsServerEvent>,
}

impl SshManager {
    pub fn new(events_tx: broadcast::Sender<WsServerEvent>) -> Self {
        Self {
            sftp_pool: Arc::new(Mutex::new(HashMap::new())),
            forwards: Arc::new(Mutex::new(HashMap::new())),
            events_tx,
        }
    }

    async fn get_or_connect(
        &self,
        ssh_host: &str,
        remote_path: &str,
    ) -> CoreResult<Arc<SshWorkspaceFs>> {
        let key = (ssh_host.to_string(), remote_path.to_string());
        if let Some(existing) = self.sftp_pool.lock().await.get(&key).cloned() {
            return Ok(existing);
        }
        let created = Arc::new(SshWorkspaceFs::connect(ssh_host, remote_path).await?);
        let mut pool = self.sftp_pool.lock().await;
        Ok(pool.entry(key).or_insert_with(|| created.clone()).clone())
    }

    async fn evict(&self, ssh_host: &str, remote_path: &str) {
        let key = (ssh_host.to_string(), remote_path.to_string());
        self.sftp_pool.lock().await.remove(&key);
    }

    pub async fn list_dir(
        &self,
        ssh_host: &str,
        remote_path: &str,
        rel_path: &str,
    ) -> CoreResult<FsListResponse> {
        let driver = self.get_or_connect(ssh_host, remote_path).await?;
        match driver.list_dir(rel_path).await {
            Ok(res) => Ok(res),
            Err(first_err) => {
                // Reconnect once if the cached SFTP channel or SSH master was severed
                if matches!(first_err, CoreError::PathEscape(_)) {
                    return Err(first_err);
                }
                self.evict(ssh_host, remote_path).await;
                let fresh = self.get_or_connect(ssh_host, remote_path).await?;
                fresh.list_dir(rel_path).await
            }
        }
    }

    pub async fn read_file(
        &self,
        ssh_host: &str,
        remote_path: &str,
        rel_path: &str,
    ) -> CoreResult<FsReadResponse> {
        let driver = self.get_or_connect(ssh_host, remote_path).await?;
        match driver.read_file(rel_path).await {
            Ok(res) => Ok(res),
            Err(first_err) => {
                if matches!(
                    first_err,
                    CoreError::PathEscape(_) | CoreError::InvalidPath(_)
                ) {
                    return Err(first_err);
                }
                self.evict(ssh_host, remote_path).await;
                let fresh = self.get_or_connect(ssh_host, remote_path).await?;
                fresh.read_file(rel_path).await
            }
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
        let mut map = self.forwards.lock().await;
        let mut statuses = Vec::with_capacity(specs.len());

        for spec in specs {
            let key = (target_key.clone(), spec.name.clone());
            let mut active = false;
            let mut error = None;

            if let Some(entry) = map.get_mut(&key) {
                match entry.child.try_wait() {
                    Ok(None) => active = true,
                    Ok(Some(status)) => {
                        error = Some(format!("Tunnel exited ({status})"));
                        map.remove(&key);
                    }
                    Err(e) => {
                        error = Some(e.to_string());
                        map.remove(&key);
                    }
                }
            }

            statuses.push(PortForwardStatus {
                project_id: project_id.to_string(),
                session_id: session_id.map(str::to_string),
                target_key: target_key.clone(),
                name: spec.name.clone(),
                local_port: spec.local_port,
                remote_port: spec.remote_port,
                active,
                error,
            });
        }

        statuses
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
        let key = (target_key.clone(), forward.name.clone());

        {
            let mut map = self.forwards.lock().await;
            if let Some(existing) = map.get_mut(&key) {
                if existing.child.try_wait().ok().flatten().is_none() {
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
                map.remove(&key);
            }
        }

        let spec_arg = format!("127.0.0.1:{}:127.0.0.1:{}", forward.local_port, forward.remote_port);
        let mut cmd = Command::new("ssh");
        // Disable ControlMaster multiplexing so `entry.child` owns the `-N -L` tunnel lifecycle directly.
        cmd.args(build_ssh_forward_args(
            &spec_arg,
            ssh_host,
            ssh_config_path().as_deref(),
        ))
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .kill_on_drop(true);

        let mut child = cmd
            .spawn()
            .map_err(|e| format!("Failed to spawn ssh tunnel: {e}"))?;

        tokio::time::sleep(Duration::from_millis(250)).await;
        if let Ok(Some(exit_status)) = child.try_wait() {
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
            return Err(err_msg);
        }

        {
            let mut map = self.forwards.lock().await;
            map.insert(
                key,
                PortForwardEntry {
                    project_id: project_id.to_string(),
                    child,
                    spec: forward.clone(),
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
        let key = (target_key.clone(), forward_name.to_string());
        let removed = self.forwards.lock().await.remove(&key);
        let Some(mut entry) = removed else {
            return Err(format!("Port forward '{forward_name}' is not active"));
        };

        let _ = entry.child.kill().await;
        let _ = self.events_tx.send(WsServerEvent::PortForwardsChanged {
            project_id: project_id.to_string(),
        });

        Ok(PortForwardStatus {
            project_id: project_id.to_string(),
            session_id: session_id.map(str::to_string),
            target_key,
            name: entry.spec.name,
            local_port: entry.spec.local_port,
            remote_port: entry.spec.remote_port,
            active: false,
            error: None,
        })
    }

    pub async fn stop_project_forwards(&self, project_id: &str) {
        let mut entries = Vec::new();
        {
            let mut map = self.forwards.lock().await;
            let keys: Vec<ForwardKey> = map
                .iter()
                .filter(|(_, entry)| entry.project_id == project_id)
                .map(|(k, _)| k.clone())
                .collect();
            for key in keys {
                if let Some(entry) = map.remove(&key) {
                    entries.push(entry);
                }
            }
        }
        for mut entry in entries {
            let _ = entry.child.kill().await;
        }
    }

    /// Lists every active SSH local port-forward tunnel across all projects, pruning exited ones.
    pub async fn list_all_active_forwards(&self) -> Vec<PortForwardStatus> {
        let mut map = self.forwards.lock().await;
        let mut dead_keys = Vec::new();
        let mut statuses = Vec::new();

        for (key, entry) in map.iter_mut() {
            match entry.child.try_wait() {
                Ok(None) => {
                    statuses.push(PortForwardStatus {
                        project_id: entry.project_id.clone(),
                        session_id: None,
                        target_key: key.0.clone(),
                        name: entry.spec.name.clone(),
                        local_port: entry.spec.local_port,
                        remote_port: entry.spec.remote_port,
                        active: true,
                        error: None,
                    });
                }
                Ok(Some(_)) | Err(_) => {
                    dead_keys.push(key.clone());
                }
            }
        }
        for key in dead_keys {
            map.remove(&key);
        }
        statuses.sort_by(|a, b| a.local_port.cmp(&b.local_port).then(a.name.cmp(&b.name)));
        statuses
    }

    /// Returns unique SSH hosts currently holding a pooled SFTP connection or active forward tunnel.
    pub async fn active_ssh_hosts(&self) -> Vec<String> {
        let mut hosts = std::collections::BTreeSet::new();
        {
            let pool = self.sftp_pool.lock().await;
            for (ssh_host, _) in pool.keys() {
                if !ssh_host.is_empty() {
                    hosts.insert(ssh_host.clone());
                }
            }
        }
        {
            let map = self.forwards.lock().await;
            for (target_key, _) in map.keys() {
                if let Some((ssh_host, _)) = target_key.split_once(':')
                    && !ssh_host.is_empty()
                {
                    hosts.insert(ssh_host.to_string());
                }
            }
        }
        hosts.into_iter().collect()
    }

    /// Terminates all active SSH port-forward tunnels and clears cached SFTP drivers on daemon shutdown.
    pub async fn shutdown_all(&self) {
        let entries: Vec<PortForwardEntry> = {
            let mut map = self.forwards.lock().await;
            map.drain().map(|(_, entry)| entry).collect()
        };
        for mut entry in entries {
            let _ = entry.child.kill().await;
        }
        self.sftp_pool.lock().await.clear();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn builds_control_args_with_optional_ssh_config() {
        let base = build_ssh_control_args("/tmp/hb-cm", None);
        assert!(base.contains(&"ControlPath=/tmp/hb-cm/cm-%C".to_string()));
        assert!(!base.contains(&"-F".to_string()));

        let isolated = build_ssh_control_args("/tmp/hb-cm", Some("/tmp/test-ssh-config"));
        let f_pos = isolated.iter().position(|a| a == "-F").unwrap();
        assert_eq!(isolated[f_pos + 1], "/tmp/test-ssh-config");
    }

    #[test]
    fn builds_forward_args_disabling_control_master() {
        let args = build_ssh_forward_args(
            "127.0.0.1:18080:127.0.0.1:8080",
            "fake-gpu",
            Some("/tmp/test-ssh-config"),
        );
        assert!(args.contains(&"ControlMaster=no".to_string()));
        assert!(args.contains(&"ControlPath=none".to_string()));
        let f_pos = args.iter().position(|a| a == "-F").unwrap();
        assert_eq!(args[f_pos + 1], "/tmp/test-ssh-config");
        let l_pos = args.iter().position(|a| a == "-L").unwrap();
        assert_eq!(args[l_pos + 1], "127.0.0.1:18080:127.0.0.1:8080");
        assert_eq!(args.last().unwrap(), "fake-gpu");
    }

    #[test]
    fn single_quotes_remote_paths_safely() {
        assert_eq!(shell_single_quote("/data/proj a"), "'/data/proj a'");
        assert_eq!(
            shell_single_quote("/data/it's-ok"),
            "'/data/it'\\''s-ok'"
        );
    }

    #[test]
    fn rejects_remote_path_traversal() {
        assert!(resolve_remote_subpath("/data/proj", "../etc/passwd").is_err());
        let (rel, full) = resolve_remote_subpath("/data/proj/", "/src/main.rs").unwrap();
        assert_eq!(rel, "src/main.rs");
        assert_eq!(full, "/data/proj/src/main.rs");
    }
}
