use std::fs;
use std::path::{Path, PathBuf};

use harbor_protocol::{SaveSshHostRequest, SshHostEntry};

/// Resolves the active SSH config file path (`$HARBOR_SSH_CONFIG` or `~/.ssh/config`).
pub fn resolve_ssh_config_path() -> Option<PathBuf> {
    if let Ok(explicit) = std::env::var("HARBOR_SSH_CONFIG") {
        let trimmed = explicit.trim();
        if !trimmed.is_empty() {
            return Some(PathBuf::from(trimmed));
        }
    }
    let home = dirs::home_dir()?;
    Some(home.join(".ssh").join("config"))
}

/// Reads `$HARBOR_SSH_CONFIG` (if set) or `~/.ssh/config` and returns concrete SSH host entries.
pub fn discover_ssh_hosts() -> Vec<SshHostEntry> {
    let Some(config_path) = resolve_ssh_config_path() else {
        return Vec::new();
    };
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
                        identity_file: None,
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
            "identityfile" => {
                let cleaned = value.trim_matches('"').trim_matches('\'').to_string();
                if !cleaned.is_empty() {
                    for &idx in &active_indices {
                        if entries[idx].identity_file.is_none() {
                            entries[idx].identity_file = Some(cleaned.clone());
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

/// Parsed SSH destination extracted from an alias, `user@host:port`, or full `ssh ...` command.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedSshTarget {
    pub host: String,
    pub user: Option<String>,
    pub port: Option<u16>,
    pub identity_file: Option<String>,
    pub suggested_alias: String,
}

fn host_part_is_ipv6(host: &str) -> bool {
    let addr_part = host.split_once('%').map_or(host, |(addr, _)| addr);
    addr_part.parse::<std::net::Ipv6Addr>().is_ok()
}

fn validate_safe_ssh_token(val: &str, label: &str) -> Result<(), String> {
    if val.is_empty()
        || val.starts_with('-')
        || val.chars().any(|c| {
            c.is_control()
                || c.is_whitespace()
                || matches!(
                    c,
                    ';' | '&' | '|' | '$' | '`' | '>' | '<' | '\\' | '\'' | '"'
                )
        })
    {
        return Err(format!("Invalid {label}: '{val}'"));
    }
    Ok(())
}

/// Parses an SSH host alias, `user@host[:port]`, or `ssh [-p port] [-i key] [-l user] [user@]host`
/// command string cleanly without shell evaluation.
pub fn parse_ssh_target(raw: &str) -> Result<ParsedSshTarget, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("SSH target cannot be empty".into());
    }
    if trimmed.chars().any(char::is_control) {
        return Err("SSH target contains invalid control characters".into());
    }

    let mut tokens: Vec<String> = trimmed
        .split_whitespace()
        .map(|s| s.trim_matches('"').trim_matches('\'').to_string())
        .filter(|s| !s.is_empty())
        .collect();
    if tokens.first().map(|s| s.as_str()) == Some("ssh") {
        tokens.remove(0);
    }

    let mut port: Option<u16> = None;
    let mut user: Option<String> = None;
    let mut identity_file: Option<String> = None;
    let mut destination: Option<String> = None;

    let mut i = 0;
    while i < tokens.len() {
        let tok = &tokens[i];
        match tok.as_str() {
            "-p" | "-i" | "-l" => {
                let Some(val) = tokens.get(i + 1) else {
                    return Err(format!("Missing value after SSH flag '{tok}'"));
                };
                match tok.as_str() {
                    "-p" => {
                        let parsed = val
                            .parse::<u16>()
                            .map_err(|_| format!("Invalid SSH port '{val}'"))?;
                        if parsed == 0 {
                            return Err("SSH port must be between 1 and 65535".into());
                        }
                        port = Some(parsed);
                    }
                    "-i" => {
                        validate_safe_ssh_token(val, "identity file path")?;
                        identity_file = Some(val.clone());
                    }
                    "-l" => {
                        validate_safe_ssh_token(val, "SSH username")?;
                        user = Some(val.clone());
                    }
                    _ => {}
                }
                i += 2;
            }
            "-t" | "-tt" | "-A" | "-4" | "-6" | "-v" => {
                i += 1;
            }
            _ if tok.starts_with("-p") && tok.len() > 2 => {
                let val = &tok[2..];
                let parsed = val
                    .parse::<u16>()
                    .map_err(|_| format!("Invalid SSH port '{val}'"))?;
                if parsed == 0 {
                    return Err("SSH port must be between 1 and 65535".into());
                }
                port = Some(parsed);
                i += 1;
            }
            _ if tok.starts_with("-i") && tok.len() > 2 => {
                let val = &tok[2..];
                validate_safe_ssh_token(val, "identity file path")?;
                identity_file = Some(val.to_string());
                i += 1;
            }
            _ if tok.starts_with("-l") && tok.len() > 2 => {
                let val = &tok[2..];
                validate_safe_ssh_token(val, "SSH username")?;
                user = Some(val.to_string());
                i += 1;
            }
            _ if tok.starts_with('-') => {
                return Err(format!(
                    "Unsupported SSH option '{tok}' (use -p, -i, -l or save complex options in ~/.ssh/config)"
                ));
            }
            _ => {
                if destination.is_some() {
                    return Err(format!("Unexpected extra SSH argument '{tok}'"));
                }
                destination = Some(tok.clone());
                i += 1;
            }
        }
    }

    let dest = destination.ok_or_else(|| "Missing SSH host destination".to_string())?;
    if dest.contains("://") {
        return Err(format!("Unsupported SSH URI syntax '{dest}'"));
    }
    let (parsed_user, host_part) = if let Some((u, h)) = dest.split_once('@') {
        validate_safe_ssh_token(u, "SSH username")?;
        if u.contains('/') || u.contains(':') {
            return Err(format!("Invalid SSH username: '{u}'"));
        }
        if h.contains('@') {
            return Err(format!("Invalid SSH host: '{h}'"));
        }
        (Some(u.to_string()), h.to_string())
    } else {
        (None, dest)
    };
    if let Some(ref u) = user
        && (u.contains('/') || u.contains(':'))
    {
        return Err(format!("Invalid SSH username: '{u}'"));
    }
    if user.is_none() {
        user = parsed_user;
    }

    // Parse optional `host:port` suffix (while preserving raw IPv6 addresses without port or `[ipv6]:port`)
    let host = if let Some(rest) = host_part.strip_prefix('[') {
        if let Some((addr, after)) = rest.split_once(']') {
            if !after.is_empty() {
                let port_str = after
                    .strip_prefix(':')
                    .ok_or_else(|| format!("Malformed bracketed host '{host_part}'"))?;
                let p = port_str
                    .parse::<u16>()
                    .map_err(|_| format!("Invalid SSH port '{port_str}'"))?;
                if p == 0 {
                    return Err("SSH port must be between 1 and 65535".into());
                }
                if port.is_none() {
                    port = Some(p);
                }
            }
            addr.to_string()
        } else {
            return Err(format!("Malformed bracketed host '{host_part}'"));
        }
    } else if host_part.matches(':').count() == 1 {
        let (h, port_str) = host_part.split_once(':').expect("single colon");
        let p = port_str
            .parse::<u16>()
            .map_err(|_| format!("Invalid SSH port '{port_str}'"))?;
        if p == 0 {
            return Err("SSH port must be between 1 and 65535".into());
        }
        if port.is_none() {
            port = Some(p);
        }
        h.to_string()
    } else if host_part.matches(':').count() > 1 {
        let (addr_part, zone_part) = match host_part.split_once('%') {
            Some((addr, zone)) => {
                validate_safe_ssh_token(zone, "IPv6 zone")?;
                (addr, Some(zone))
            }
            None => (host_part.as_str(), None),
        };
        if addr_part.parse::<std::net::Ipv6Addr>().is_err() {
            return Err(format!("Invalid SSH host: '{host_part}'"));
        }
        let _ = zone_part;
        host_part
    } else {
        host_part
    };

    validate_safe_ssh_token(&host, "SSH host")?;
    if host.contains('/') || (host.contains(':') && !host_part_is_ipv6(&host)) {
        return Err(format!("Invalid SSH host: '{host}'"));
    }

    let suggested_alias: String = host
        .split('.')
        .next()
        .unwrap_or(&host)
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                c
            } else {
                '-'
            }
        })
        .collect();

    Ok(ParsedSshTarget {
        host: host.clone(),
        user,
        port,
        identity_file,
        suggested_alias: if suggested_alias.is_empty() {
            host
        } else {
            suggested_alias
        },
    })
}

/// Converts a stored `ssh_host` string (either a plain config alias OR safe `ssh ...` target)
/// into strictly validated OpenSSH CLI argument tokens separated by `--` before destination.
pub fn ssh_target_cli_args(raw: &str) -> Result<Vec<String>, String> {
    let parsed = parse_ssh_target(raw)?;
    let mut args = Vec::new();
    if let Some(port) = parsed.port {
        args.push("-p".to_string());
        args.push(port.to_string());
    }
    if let Some(key) = parsed.identity_file {
        args.push("-i".to_string());
        args.push(key);
    }
    let dest = match parsed.user {
        Some(u) => format!("{u}@{}", parsed.host),
        None => parsed.host,
    };
    args.push("--".to_string());
    args.push(dest);
    Ok(args)
}

/// Appends or updates a concrete `Host <alias>` block inside `config_path` (creating `~/.ssh` with `0700`
/// and config with `0600` on Unix).
pub fn save_ssh_host_to(
    config_path: &Path,
    req: &SaveSshHostRequest,
) -> Result<SshHostEntry, String> {
    let alias = req.alias.trim();
    if alias.is_empty()
        || alias.contains('*')
        || alias.contains('?')
        || alias.starts_with('!')
        || alias.starts_with('-')
        || alias.chars().any(|c| c.is_whitespace() || c.is_control())
    {
        return Err(format!("Invalid SSH host alias '{alias}'"));
    }
    let host_name = req.host_name.trim();
    validate_safe_ssh_token(host_name, "HostName")?;

    let user = req
        .user
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    if let Some(u) = &user {
        validate_safe_ssh_token(u, "User")?;
    }
    let identity_file = req
        .identity_file
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    if let Some(key) = &identity_file
        && key.chars().any(char::is_control)
    {
        return Err("Invalid IdentityFile path".into());
    }

    if let Some(parent) = config_path.parent() {
        fs::create_dir_all(parent)
            .map_err(|e| format!("Failed creating {}: {e}", parent.display()))?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = fs::set_permissions(parent, fs::Permissions::from_mode(0o700));
        }
    }

    let existing = fs::read_to_string(config_path).unwrap_or_default();
    if discover_ssh_hosts_from(config_path)
        .iter()
        .any(|h| h.host == alias)
    {
        return Err(format!(
            "SSH alias '{alias}' already exists in {}",
            config_path.display()
        ));
    }

    let mut block = String::new();
    if !existing.is_empty() && !existing.ends_with('\n') {
        block.push('\n');
    }
    if !existing.trim().is_empty() {
        block.push('\n');
    }
    block.push_str(&format!("Host {alias}\n  HostName {host_name}\n"));
    if let Some(u) = &user {
        block.push_str(&format!("  User {u}\n"));
    }
    if let Some(p) = req.port {
        if p == 0 {
            return Err("SSH port must be between 1 and 65535".into());
        }
        block.push_str(&format!("  Port {p}\n"));
    }
    if let Some(key) = &identity_file {
        block.push_str(&format!("  IdentityFile {key}\n"));
    }

    let next_content = format!("{existing}{block}");
    fs::write(config_path, next_content)
        .map_err(|e| format!("Failed writing {}: {e}", config_path.display()))?;

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(config_path, fs::Permissions::from_mode(0o600));
    }

    Ok(SshHostEntry {
        host: alias.to_string(),
        host_name: Some(host_name.to_string()),
        user,
        port: req.port,
        identity_file,
    })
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
                    identity_file: None,
                },
                SshHostEntry {
                    host: "staging-box".into(),
                    host_name: Some("staging.internal".into()),
                    user: None,
                    port: None,
                    identity_file: None,
                },
            ]
        );
    }

    #[test]
    fn parses_ssh_commands_and_saves_hosts() {
        let parsed = parse_ssh_target("ssh -p 2222 ubuntu@10.0.0.5 -i ~/.ssh/id_ed25519").unwrap();
        assert_eq!(parsed.host, "10.0.0.5");
        assert_eq!(parsed.user.as_deref(), Some("ubuntu"));
        assert_eq!(parsed.port, Some(2222));
        assert_eq!(parsed.identity_file.as_deref(), Some("~/.ssh/id_ed25519"));

        let args = ssh_target_cli_args("harbor@127.0.0.1:2222").unwrap();
        assert_eq!(args, vec!["-p", "2222", "--", "harbor@127.0.0.1"]);
        assert_eq!(
            ssh_target_cli_args("gpu-dev").unwrap(),
            vec!["--", "gpu-dev"]
        );
        assert_eq!(
            ssh_target_cli_args("[::1]:2222").unwrap(),
            vec!["-p", "2222", "--", "::1"]
        );
        assert_eq!(ssh_target_cli_args("::1").unwrap(), vec!["--", "::1"]);
        assert!(parse_ssh_target("ssh host; rm -rf /").is_err());

        for bad in [
            "",
            "-oProxyCommand=id",
            "-F/tmp/evil",
            "ssh -oProxyCommand=id host",
            "host extra_cmd",
            "ssh://user@host:2222",
            "[::1]:0",
            "[::1]garbage",
            "a@b@c",
        ] {
            assert!(
                parse_ssh_target(bad).is_err(),
                "expected parse_ssh_target to reject '{bad}'"
            );
            assert!(
                ssh_target_cli_args(bad).is_err(),
                "expected ssh_target_cli_args to reject '{bad}'"
            );
        }

        let dir = tempdir().unwrap();
        let cfg = dir.path().join("ssh_config");
        let saved = save_ssh_host_to(
            &cfg,
            &SaveSshHostRequest {
                alias: "dev-box".into(),
                host_name: "10.0.0.5".into(),
                user: Some("ubuntu".into()),
                port: Some(2222),
                identity_file: Some("~/.ssh/id_ed25519".into()),
            },
        )
        .unwrap();
        assert_eq!(saved.host, "dev-box");
        let discovered = discover_ssh_hosts_from(&cfg);
        assert_eq!(discovered.len(), 1);
        assert_eq!(discovered[0], saved);
    }
}
