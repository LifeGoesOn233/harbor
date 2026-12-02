use std::fs;
use std::path::{Path, PathBuf};

use harbor_protocol::SshHostEntry;

/// Reads `$HARBOR_SSH_CONFIG` (if set) or `~/.ssh/config` and returns concrete SSH host entries.
pub fn discover_ssh_hosts() -> Vec<SshHostEntry> {
    if let Ok(explicit) = std::env::var("HARBOR_SSH_CONFIG") {
        let trimmed = explicit.trim();
        if !trimmed.is_empty() {
            return discover_ssh_hosts_from(Path::new(trimmed));
        }
    }

    let Some(home) = dirs::home_dir() else {
        return Vec::new();
    };
    let config_path: PathBuf = home.join(".ssh").join("config");
    discover_ssh_hosts_from(&config_path)
}

/// Reads an explicit OpenSSH config file and returns concrete (non-wildcard) SSH host entries.
pub fn discover_ssh_hosts_from(path: &Path) -> Vec<SshHostEntry> {
    let Ok(raw) = fs::read_to_string(path) else {
        return Vec::new();
    };
    parse_ssh_config(&raw)
}

/// Parses OpenSSH config text into concrete `SshHostEntry` records, skipping wildcards.
pub fn parse_ssh_config(content: &str) -> Vec<SshHostEntry> {
    let mut entries: Vec<SshHostEntry> = Vec::new();
    let mut active_indices: Vec<usize> = Vec::new();

    for raw_line in content.lines() {
        let stripped = strip_inline_comment(raw_line).trim();
        if stripped.is_empty() {
            continue;
        }

        let Some((key, value)) = split_kv(stripped) else {
            continue;
        };

        match key.to_ascii_lowercase().as_str() {
            "host" => {
                active_indices.clear();
                for alias in value.split_whitespace() {
                    if alias.contains('*') || alias.contains('?') || alias.starts_with('!') {
                        continue;
                    }
                    let idx = entries.len();
                    entries.push(SshHostEntry {
                        host: alias.to_string(),
                        host_name: None,
                        user: None,
                        port: None,
                    });
                    active_indices.push(idx);
                }
            }
            "match" => {
                // Stop attributing subsequent directives to previous `Host` block.
                active_indices.clear();
            }
            "hostname" => {
                for &idx in &active_indices {
                    if entries[idx].host_name.is_none() {
                        entries[idx].host_name = Some(value.to_string());
                    }
                }
            }
            "user" => {
                for &idx in &active_indices {
                    if entries[idx].user.is_none() {
                        entries[idx].user = Some(value.to_string());
                    }
                }
            }
            "port" => {
                if let Ok(port) = value.parse::<u16>() {
                    for &idx in &active_indices {
                        if entries[idx].port.is_none() {
                            entries[idx].port = Some(port);
                        }
                    }
                }
            }
            _ => {}
        }
    }

    entries
}

fn strip_inline_comment(line: &str) -> &str {
    match line.find('#') {
        Some(idx) => &line[..idx],
        None => line,
    }
}

fn split_kv(line: &str) -> Option<(&str, &str)> {
    let eq_idx = line.find('=');
    let ws_idx = line.find(char::is_whitespace);

    let (idx, sep_len) = match (eq_idx, ws_idx) {
        (Some(e), Some(w)) if e < w => (e, 1),
        (_, Some(w)) => (w, 1),
        (Some(e), None) => (e, 1),
        (None, None) => return None,
    };

    let key = line[..idx].trim();
    let val = line[idx + sep_len..].trim();
    if key.is_empty() || val.is_empty() {
        return None;
    }
    Some((key, val))
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn discovers_hosts_from_explicit_config_path() {
        let dir = tempdir().unwrap();
        let cfg_path = dir.path().join("ssh_config");
        fs::write(
            &cfg_path,
            "Host fake-gpu\n  HostName 127.0.0.1\n  User harbor\n  Port 2222\n",
        )
        .unwrap();

        let hosts = discover_ssh_hosts_from(&cfg_path);
        assert_eq!(hosts.len(), 1);
        assert_eq!(hosts[0].host, "fake-gpu");
        assert_eq!(hosts[0].port, Some(2222));
    }

    #[test]
    fn parses_concrete_hosts_and_skips_wildcards() {
        let cfg = r#"
# Global defaults
Host *
    ServerAliveInterval 30

Host gpu-dev # primary training box
    HostName 10.20.30.40
    User ubuntu
    Port 2222

Host staging-box
    hostname staging.internal
"#;
        let hosts = parse_ssh_config(cfg);
        assert_eq!(
            hosts,
            vec![
                SshHostEntry {
                    host: "gpu-dev".into(),
                    host_name: Some("10.20.30.40".into()),
                    user: Some("ubuntu".into()),
                    port: Some(2222),
                },
                SshHostEntry {
                    host: "staging-box".into(),
                    host_name: Some("staging.internal".into()),
                    user: None,
                    port: None,
                },
            ]
        );
    }
}
