use std::future::Future;
use std::path::{Component, Path, PathBuf};

use harbor_protocol::{FsEntry, FsListResponse, FsReadResponse, FsWriteResponse};
use tokio::io::AsyncReadExt;

use crate::{CoreError, CoreResult};

/// Maximum bytes returned in a single preview read (512 KiB).
pub const MAX_PREVIEW_BYTES: usize = 512 * 1024;
/// Maximum bytes returned by raw binary/image asset streaming (10 MiB).
pub const MAX_RAW_FILE_BYTES: usize = 10 * 1024 * 1024;
/// Maximum bytes allowed for lightweight inline editing via `POST /fs/write` (1 MiB).
pub const MAX_WRITE_FILE_BYTES: usize = 1024 * 1024;

/// Infers a safe MIME type for workspace image/binary assets from file extension.
pub fn guess_mime_type(rel_path: &str) -> &'static str {
    let ext = Path::new(rel_path)
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase());
    match ext.as_deref() {
        Some("png") => "image/png",
        Some("jpg" | "jpeg") => "image/jpeg",
        Some("gif") => "image/gif",
        Some("webp") => "image/webp",
        Some("svg") => "image/svg+xml",
        Some("bmp") => "image/bmp",
        Some("ico") => "image/x-icon",
        Some("avif") => "image/avif",
        _ => "application/octet-stream",
    }
}

/// Saves a pasted/dropped clipboard image under `/tmp/harbor-paste/<session_id>/`
/// so temporary screenshots never pollute the user's Git repository.
pub async fn save_pasted_image(
    session_id: &str,
    content_type: &str,
    bytes: &[u8],
) -> CoreResult<String> {
    if bytes.is_empty() {
        return Err(CoreError::InvalidPath("Empty image payload".into()));
    }
    if bytes.len() > MAX_RAW_FILE_BYTES {
        return Err(CoreError::InvalidPath(format!(
            "Pasted image exceeds {MAX_RAW_FILE_BYTES} bytes"
        )));
    }
    let mime = content_type
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    let ext = match mime.as_str() {
        "image/png" => "png",
        "image/jpeg" | "image/jpg" => "jpg",
        "image/webp" => "webp",
        "image/gif" => "gif",
        _ => {
            return Err(CoreError::InvalidPath(format!(
                "Unsupported image content-type '{mime}'"
            )));
        }
    };

    let clean_sid: String = session_id
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_')
        .collect();
    let folder = if clean_sid.is_empty() {
        "session".to_string()
    } else {
        clean_sid
    };

    let dir = std::env::temp_dir().join("harbor-paste").join(folder);
    tokio::fs::create_dir_all(&dir).await?;
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis();
    let file_path = dir.join(format!("paste-{stamp}.{ext}"));
    tokio::fs::write(&file_path, bytes).await?;
    Ok(file_path.to_string_lossy().into_owned())
}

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

    /// Reads raw bytes (up to `MAX_RAW_FILE_BYTES`) and inferred MIME type from inside `root_path`.
    pub async fn read_file_raw(&self, rel_path: &str) -> CoreResult<(Vec<u8>, &'static str)> {
        let (clean_rel, target) = self.resolve_safe_path(rel_path)?;
        let meta = tokio::fs::metadata(&target).await?;
        if meta.is_dir() {
            return Err(CoreError::InvalidPath(format!(
                "'{clean_rel}' is a directory"
            )));
        }
        if meta.len() > MAX_RAW_FILE_BYTES as u64 {
            return Err(CoreError::InvalidPath(format!(
                "'{clean_rel}' exceeds raw file limit ({MAX_RAW_FILE_BYTES} bytes)"
            )));
        }
        let bytes = tokio::fs::read(&target).await?;
        Ok((bytes, guess_mime_type(&clean_rel)))
    }

    /// Writes UTF-8 text content back to an existing or new relative file inside `root_path`
    /// (blocks `.git` internals, path escapes, directories, and payloads > `MAX_WRITE_FILE_BYTES`).
    pub async fn write_file(&self, rel_path: &str, content: &str) -> CoreResult<FsWriteResponse> {
        let (clean_rel, target) = self.resolve_safe_path(rel_path)?;
        if clean_rel.is_empty()
            || clean_rel == ".git"
            || clean_rel.starts_with(".git/")
            || clean_rel.contains("/.git/")
            || clean_rel.ends_with("/.git")
        {
            return Err(CoreError::PathEscape(rel_path.to_string()));
        }
        if content.len() > MAX_WRITE_FILE_BYTES {
            return Err(CoreError::InvalidPath(format!(
                "'{clean_rel}' write exceeds {MAX_WRITE_FILE_BYTES} bytes"
            )));
        }
        if let Ok(meta) = tokio::fs::metadata(&target).await
            && meta.is_dir()
        {
            return Err(CoreError::InvalidPath(format!(
                "'{clean_rel}' is a directory"
            )));
        }
        if let Some(parent) = target.parent() {
            tokio::fs::create_dir_all(parent).await?;
        }
        tokio::fs::write(&target, content.as_bytes()).await?;
        Ok(FsWriteResponse {
            rel_path: clean_rel,
            size: content.len() as u64,
        })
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

        // Safe inline write_file round-trip & .git write guard
        let wrote = fs_driver
            .write_file("src/main.rs", "fn main() { println!(\"saved\"); }\n")
            .await
            .unwrap();
        assert_eq!(wrote.rel_path, "src/main.rs");
        assert!(fs_driver.write_file(".git/config", "bad").await.is_err());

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

    #[tokio::test]
    async fn reads_raw_images_safely_with_mime_type() {
        let dir = tempdir().unwrap();
        let png_bytes = b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR";
        tokio::fs::write(dir.path().join("plot.PNG"), png_bytes)
            .await
            .unwrap();

        let fs_driver = LocalWorkspaceFs::new(dir.path().to_path_buf());
        let (bytes, mime) = fs_driver.read_file_raw("plot.PNG").await.unwrap();
        assert_eq!(bytes, png_bytes);
        assert_eq!(mime, "image/png");

        // Reject path escape
        assert!(fs_driver.read_file_raw("../secret.png").await.is_err());

        // Reject oversize files cleanly
        let big = tokio::fs::File::create(dir.path().join("huge.png"))
            .await
            .unwrap();
        big.set_len((MAX_RAW_FILE_BYTES + 1) as u64).await.unwrap();
        assert!(fs_driver.read_file_raw("huge.png").await.is_err());

        let saved = save_pasted_image("sess-123", "image/png", png_bytes)
            .await
            .unwrap();
        assert!(saved.ends_with(".png"));
        assert_eq!(tokio::fs::read(&saved).await.unwrap(), png_bytes);
        let _ = tokio::fs::remove_file(&saved).await;
    }
}
