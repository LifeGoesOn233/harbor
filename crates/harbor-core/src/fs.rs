use std::future::Future;
use std::path::{Component, Path, PathBuf};

use harbor_protocol::{FsEntry, FsListResponse, FsReadResponse};
use tokio::io::AsyncReadExt;

use crate::{CoreError, CoreResult};

/// Maximum bytes returned in a single preview read (512 KiB).
pub const MAX_PREVIEW_BYTES: usize = 512 * 1024;

/// Decodes raw preview bytes (up to `MAX_PREVIEW_BYTES`) with binary detection and
/// UTF-8 char-boundary-safe truncation when the source file exceeds the preview limit.
pub fn decode_preview_bytes(rel_path: String, total_size: u64, bytes: &[u8]) -> FsReadResponse {
    let truncated = bytes.len() > MAX_PREVIEW_BYTES;
    let raw_slice = &bytes[..bytes.len().min(MAX_PREVIEW_BYTES)];

    // Simple binary heuristic: NUL byte in first 8 KiB
    let probe_len = raw_slice.len().min(8192);
    let is_binary = raw_slice[..probe_len].contains(&0);

    let content = if is_binary {
        String::new()
    } else {
        let mut safe_end = raw_slice.len();
        if truncated {
            // Trim trailing incomplete UTF-8 sequence (at most 3 bytes)
            for back in 1..=3.min(safe_end) {
                let tail = &raw_slice[safe_end - back..safe_end];
                if let Err(err) = std::str::from_utf8(tail) {
                    if err.valid_up_to() == 0 && err.error_len().is_none() {
                        safe_end -= back;
                        break;
                    }
                } else {
                    break;
                }
            }
        }
        String::from_utf8_lossy(&raw_slice[..safe_end]).into_owned()
    };

    FsReadResponse {
        rel_path,
        content,
        size: total_size,
        truncated,
        is_binary,
    }
}

/// Unified filesystem interface implemented by both Local FS and SFTP Remote FS.
pub trait WorkspaceFs: Send + Sync {
    fn list_dir(&self, rel_path: &str) -> impl Future<Output = CoreResult<FsListResponse>> + Send;
    fn read_file(&self, rel_path: &str) -> impl Future<Output = CoreResult<FsReadResponse>> + Send;
}

/// Local filesystem driver anchored strictly to `root_path`.
#[derive(Debug, Clone)]
pub struct LocalWorkspaceFs {
    root_path: PathBuf,
}

impl LocalWorkspaceFs {
    pub fn new(root_path: PathBuf) -> Self {
        Self { root_path }
    }

    fn resolve_safe_path(&self, rel_path: &str) -> CoreResult<(String, PathBuf)> {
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

        let target = if normalized.as_os_str().is_empty() {
            self.root_path.clone()
        } else {
            self.root_path.join(&normalized)
        };

        let rel_str = normalized.to_string_lossy().into_owned();
        Ok((rel_str, target))
    }
}

impl WorkspaceFs for LocalWorkspaceFs {
    async fn list_dir(&self, rel_path: &str) -> CoreResult<FsListResponse> {
        let (clean_rel, target) = self.resolve_safe_path(rel_path)?;
        let mut read_dir = tokio::fs::read_dir(&target).await?;
        let mut entries = Vec::new();

        while let Some(entry) = read_dir.next_entry().await? {
            let file_name = entry.file_name().to_string_lossy().into_owned();
            // Skip `.git` internal directory clutter in normal file tree (keep `.harbor.toml` etc.)
            if file_name == ".git" {
                continue;
            }
            let sym_meta = tokio::fs::symlink_metadata(entry.path()).await?;
            let is_symlink = sym_meta.file_type().is_symlink();
            let meta = tokio::fs::metadata(entry.path()).await.unwrap_or(sym_meta);

            let entry_rel = if clean_rel.is_empty() {
                file_name.clone()
            } else {
                format!("{clean_rel}/{file_name}")
            };

            entries.push(FsEntry {
                name: file_name,
                rel_path: entry_rel,
                is_dir: meta.is_dir(),
                size: if meta.is_dir() { 0 } else { meta.len() },
                is_symlink,
            });
        }

        // Directories first, then alphabetical case-insensitive
        entries.sort_by(|a, b| {
            b.is_dir
                .cmp(&a.is_dir)
                .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
        });

        Ok(FsListResponse {
            rel_path: clean_rel,
            entries,
        })
    }

    async fn read_file(&self, rel_path: &str) -> CoreResult<FsReadResponse> {
        let (clean_rel, target) = self.resolve_safe_path(rel_path)?;
        let meta = tokio::fs::metadata(&target).await?;
        if meta.is_dir() {
            return Err(CoreError::InvalidPath(format!(
                "'{clean_rel}' is a directory"
            )));
        }

        let total_size = meta.len();
        let file = tokio::fs::File::open(&target).await?;
        let mut bytes = Vec::new();
        file.take((MAX_PREVIEW_BYTES + 1) as u64)
            .read_to_end(&mut bytes)
            .await?;

        Ok(decode_preview_bytes(clean_rel, total_size, &bytes))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[tokio::test]
    async fn lists_and_reads_files_safely() {
        let dir = tempdir().unwrap();
        tokio::fs::create_dir(dir.path().join("src")).await.unwrap();
        tokio::fs::write(dir.path().join("src/main.rs"), "fn main() {}\n")
            .await
            .unwrap();
        tokio::fs::write(dir.path().join("README.md"), "# Harbor\n")
            .await
            .unwrap();

        let fs_driver = LocalWorkspaceFs::new(dir.path().to_path_buf());
        let root_list = fs_driver.list_dir("").await.unwrap();
        assert_eq!(root_list.entries.len(), 2);
        assert!(root_list.entries[0].is_dir);
        assert_eq!(root_list.entries[0].name, "src");

        let file = fs_driver.read_file("src/main.rs").await.unwrap();
        assert_eq!(file.content, "fn main() {}\n");
        assert!(!file.is_binary);
        assert!(!file.truncated);

        // Path traversal must be rejected
        assert!(fs_driver.read_file("../etc/passwd").await.is_err());
    }

    #[tokio::test]
    async fn truncates_large_files_at_preview_limit() {
        let dir = tempdir().unwrap();
        let payload = "a".repeat(MAX_PREVIEW_BYTES + 128);
        tokio::fs::write(dir.path().join("big.txt"), &payload)
            .await
            .unwrap();

        let fs_driver = LocalWorkspaceFs::new(dir.path().to_path_buf());
        let file = fs_driver.read_file("big.txt").await.unwrap();
        assert!(file.truncated);
        assert!(!file.is_binary);
        assert_eq!(file.size as usize, payload.len());
        assert_eq!(file.content.len(), MAX_PREVIEW_BYTES);
    }

    #[tokio::test]
    async fn trims_incomplete_utf8_on_preview_truncation() {
        let dir = tempdir().unwrap();
        let mut raw = vec![b'a'; MAX_PREVIEW_BYTES - 1];
        // Push a 3-byte UTF-8 character '中' straddling MAX_PREVIEW_BYTES, plus trailing bytes
        raw.extend_from_slice("中文".as_bytes());
        tokio::fs::write(dir.path().join("utf8.txt"), &raw)
            .await
            .unwrap();

        let fs_driver = LocalWorkspaceFs::new(dir.path().to_path_buf());
        let file = fs_driver.read_file("utf8.txt").await.unwrap();
        assert!(file.truncated);
        assert!(!file.is_binary);
        assert!(!file.content.contains('\u{FFFD}'));
        assert_eq!(file.content.len(), MAX_PREVIEW_BYTES - 1);
    }
}
