pub mod tunnels;

use std::path::Path;

use harbor_core::ssh_config::ssh_target_cli_args;

pub use tunnels::TunnelManager;

const CONTROL_DIR: &str = "/tmp/harbor-ssh";

pub fn ssh_config_path() -> Option<String> {
    std::env::var("HARBOR_SSH_CONFIG")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
}

pub fn build_ssh_control_args(control_dir: &str, config_path: Option<&str>) -> Vec<String> {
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

/// Builds standalone `ssh -N -L` arguments (ControlMaster disabled so each process owns its tunnel).
pub fn build_ssh_forward_args(
    spec_arg: &str,
    ssh_host: &str,
    config_path: Option<&str>,
) -> Result<Vec<String>, String> {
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
    args.extend(ssh_target_cli_args(ssh_host)?);
    Ok(args)
}

pub fn format_ssh_stderr_hint(stderr_text: &str, context: &str) -> String {
    let lower = stderr_text.to_ascii_lowercase();
    if lower.contains("permission denied") || lower.contains("authentication failed") {
        format!(
            "{context}: authentication failed (check SSH key/agent or run ssh-copy-id). Details: {stderr_text}"
        )
    } else if lower.contains("could not resolve hostname")
        || lower.contains("name or service not known")
    {
        format!("{context}: host not found in DNS or ~/.ssh/config. Details: {stderr_text}")
    } else if lower.contains("connection refused")
        || lower.contains("timed out")
        || lower.contains("operation timed out")
    {
        format!(
            "{context}: network unreachable or sshd port refused/timed out. Details: {stderr_text}"
        )
    } else if lower.contains("host key verification failed") {
        format!(
            "{context}: host key verification failed (check known_hosts). Details: {stderr_text}"
        )
    } else {
        format!("{context}: {stderr_text}")
    }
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
        )
        .unwrap();
        assert!(args.contains(&"ControlMaster=no".to_string()));
        assert!(args.contains(&"ControlPath=none".to_string()));
        let f_pos = args.iter().position(|a| a == "-F").unwrap();
        assert_eq!(args[f_pos + 1], "/tmp/test-ssh-config");
        let l_pos = args.iter().position(|a| a == "-L").unwrap();
        assert_eq!(args[l_pos + 1], "127.0.0.1:18080:127.0.0.1:8080");
        assert_eq!(args[args.len() - 2], "--");
        assert_eq!(args.last().unwrap(), "fake-gpu");

        assert!(
            build_ssh_forward_args("127.0.0.1:1:127.0.0.1:2", "-oProxyCommand=id", None).is_err()
        );
    }
}
