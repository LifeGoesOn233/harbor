use std::fs;
use std::path::{Path, PathBuf};

use harbor_protocol::{CommandSpec, PortForwardSpec, RemoteTarget};
use serde::Deserialize;

use crate::CoreResult;

pub const PROJECT_CONFIG_FILE: &str = ".harbor.toml";

/// Optional declarative configuration stored in `<project_root>/.harbor.toml`.
#[derive(Debug, Default, Clone, Deserialize)]
pub struct ProjectConfigFile {
    pub name: Option<String>,
    #[serde(default)]
    pub remotes: Vec<RemoteTargetConfig>,
    #[serde(default)]
    pub commands: Vec<CommandSpecConfig>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct RemoteTargetConfig {
    pub id: String,
    pub name: String,
    pub ssh_host: String,
    pub remote_path: String,
    #[serde(default)]
    pub forwards: Vec<PortForwardConfig>,
    #[serde(default)]
    pub commands: Vec<CommandSpecConfig>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct PortForwardConfig {
    pub name: String,
    pub remote_port: u16,
    pub local_port: u16,
}

#[derive(Debug, Clone, Deserialize)]
pub struct CommandSpecConfig {
    pub name: String,
    pub cmd: String,
}

impl From<PortForwardConfig> for PortForwardSpec {
    fn from(f: PortForwardConfig) -> Self {
        Self {
            name: f.name,
            remote_port: f.remote_port,
            local_port: f.local_port,
        }
    }
}

impl From<RemoteTargetConfig> for RemoteTarget {
    fn from(value: RemoteTargetConfig) -> Self {
        Self {
            id: value.id,
            name: value.name,
            ssh_host: value.ssh_host,
            remote_path: value.remote_path,
            forwards: value
                .forwards
                .into_iter()
                .map(|f| PortForwardSpec {
                    name: f.name,
                    remote_port: f.remote_port,
                    local_port: f.local_port,
                })
                .collect(),
            commands: value
                .commands
                .into_iter()
                .map(|c| CommandSpec {
                    name: c.name,
                    cmd: c.cmd,
                })
                .collect(),
        }
    }
}

impl From<CommandSpecConfig> for CommandSpec {
    fn from(value: CommandSpecConfig) -> Self {
        Self {
            name: value.name,
            cmd: value.cmd,
        }
    }
}

/// Loads `<project_root>/.harbor.toml` if present; returns `Ok(None)` when absent.
pub fn load_project_config(project_root: &Path) -> CoreResult<Option<ProjectConfigFile>> {
    let config_path = project_root.join(PROJECT_CONFIG_FILE);
    if !config_path.is_file() {
        return Ok(None);
    }
    let raw = fs::read_to_string(&config_path)?;
    let parsed: ProjectConfigFile = toml::from_str(&raw)?;
    Ok(Some(parsed))
}

/// Resolves Harbor's persistent local data directory (`$HARBOR_DATA_DIR` or platform default).
pub fn resolve_data_dir() -> PathBuf {
    if let Ok(explicit) = std::env::var("HARBOR_DATA_DIR")
        && !explicit.trim().is_empty()
    {
        return PathBuf::from(explicit);
    }
    dirs::data_local_dir()
        .unwrap_or_else(|| PathBuf::from("."))
        .join("harbor")
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn missing_config_returns_none() {
        let dir = tempdir().unwrap();
        assert!(load_project_config(dir.path()).unwrap().is_none());
    }

    #[test]
    fn parses_harbor_toml_remotes_and_commands() {
        let dir = tempdir().unwrap();
        fs::write(
            dir.path().join(PROJECT_CONFIG_FILE),
            r#"
name = "proj-a"

[[remotes]]
id = "gpu-dev"
name = "GPU Box"
ssh_host = "gpu-dev"
remote_path = "/data/proj-a"

  [[remotes.forwards]]
  name = "API"
  remote_port = 8080
  local_port = 18080

  [[remotes.commands]]
  name = "Deploy"
  cmd = "make deploy"

[[commands]]
name = "Test"
cmd = "cargo test"
"#,
        )
        .unwrap();

        let cfg = load_project_config(dir.path()).unwrap().unwrap();
        assert_eq!(cfg.name.as_deref(), Some("proj-a"));
        assert_eq!(cfg.remotes.len(), 1);
        assert_eq!(cfg.remotes[0].forwards[0].remote_port, 8080);
        assert_eq!(cfg.remotes[0].commands[0].name, "Deploy");
        assert_eq!(cfg.commands.len(), 1);
    }
}
