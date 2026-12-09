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
    expected_pid: u32,
}

impl ManifestGuard {
    pub fn write(data_dir: &Path, host: &str, port: u16) -> std::io::Result<Self> {
        fs::create_dir_all(data_dir)?;
        let path = data_dir.join("daemon.json");
        let pid = std::process::id();
        let manifest = DaemonManifest {
            pid,
            host: host.to_string(),
            port,
            version: env!("CARGO_PKG_VERSION").to_string(),
            protocol_version: PROTOCOL_VERSION,
            started_at: Utc::now().to_rfc3339(),
        };
        let tmp_path = data_dir.join(format!("daemon.json.tmp.{pid}"));
        let content = serde_json::to_string_pretty(&manifest)
            .map_err(std::io::Error::other)?;
        fs::write(&tmp_path, content)?;
        fs::rename(&tmp_path, &path)?;
        Ok(Self {
            path,
            expected_pid: pid,
        })
    }
}

impl Drop for ManifestGuard {
    fn drop(&mut self) {
        if let Ok(raw) = fs::read_to_string(&self.path)
            && let Ok(parsed) = serde_json::from_str::<DaemonManifest>(&raw)
            && parsed.pid == self.expected_pid
        {
            let _ = fs::remove_file(&self.path);
        }
    }
}
