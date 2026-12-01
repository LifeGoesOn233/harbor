use std::fs;
use std::path::{Path, PathBuf};

use chrono::Utc;
use harbor_protocol::PROTOCOL_VERSION;
use serde::{Deserialize, Serialize};

/// Runtime discovery manifest written to `<data_dir>/daemon.json`.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DaemonManifest {
    pub pid: u32,
    pub host: String,
    pub port: u16,
    pub version: String,
    pub protocol_version: u32,
    pub started_at: String,
}

pub struct ManifestGuard {
    path: PathBuf,
}

impl ManifestGuard {
    pub fn write(data_dir: &Path, host: &str, port: u16) -> std::io::Result<Self> {
        fs::create_dir_all(data_dir)?;
        let path = data_dir.join("daemon.json");
        let manifest = DaemonManifest {
            pid: std::process::id(),
            host: host.to_string(),
            port,
            version: env!("CARGO_PKG_VERSION").to_string(),
            protocol_version: PROTOCOL_VERSION,
            started_at: Utc::now().to_rfc3339(),
        };
        let content = serde_json::to_string_pretty(&manifest)
            .map_err(|e| std::io::Error::new(std::io::ErrorKind::Other, e))?;
        fs::write(&path, content)?;
        Ok(Self { path })
    }
}

impl Drop for ManifestGuard {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.path);
    }
}
