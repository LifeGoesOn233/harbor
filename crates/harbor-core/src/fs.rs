use std::future::Future;
use std::path::{Component, Path, PathBuf};

use harbor_protocol::{FsEntry, FsListResponse, FsReadResponse, FsWriteResponse};
use tokio::io::AsyncReadExt;

use crate::{CoreError, CoreResult};

/// Maximum bytes returned in a single preview read (512 KiB).
pub const MAX_PREVIEW_BYTES: usize = 512 * 1024;
/// Maximum bytes returned by buffered raw image/paste endpoints (10 MiB).
pub const MAX_RAW_FILE_BYTES: usize = 10 * 1024 * 1024;
/// Maximum bytes allowed for HTTP Range streaming preview (PDF / Video / Audio / Images, 512 MiB).
pub const MAX_STREAM_FILE_BYTES: u64 = 512 * 1024 * 1024;
/// Maximum bytes allowed for lightweight inline editing via `POST /fs/write` (1 MiB).
pub const MAX_WRITE_FILE_BYTES: usize = 1024 * 1024;

/// Parses a standard single HTTP `Range: bytes=...` header against `total_len`.
/// Returns inclusive `(start, end)` bounds, or `None` if malformed / unsatisfiable.
pub fn parse_byte_range(range_header: &str, total_len: u64) -> Option<(u64, u64)> {
    if total_len == 0 {
        return None;
    }
    let spec = range_header.trim().strip_prefix("bytes=")?;
    if spec.contains(',') {
        return None;
    }
    let (raw_start, raw_end) = spec.split_once('-')?;
    let raw_start = raw_start.trim();
    let raw_end = raw_end.trim();

    if raw_start.is_empty() {
        let suffix: u64 = raw_end.parse().ok()?;
        if suffix == 0 {
            return None;
        }
        let start = total_len.saturating_sub(suffix);
        return Some((start, total_len - 1));
    }

    let start: u64 = raw_start.parse().ok()?;
    if start >= total_len {
        return None;
    }

    if raw_end.is_empty() {
        Some((start, total_len - 1))
    } else {
        let end: u64 = raw_end.parse().ok()?;
        if start > end {
            return None;
        }
        Some((start, end.min(total_len - 1)))
    }
}

/// Infers a safe MIME type for workspace image/media/document assets from file extension.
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
        Some("pdf") => "application/pdf",
        Some("csv") => "text/csv; charset=utf-8",
        Some("mp4" | "m4v") => "video/mp4",
        Some("webm") => "video/webm",
        Some("ogv") => "video/ogg",
        Some("mov") => "video/quicktime",
        Some("mkv") => "video/x-matroska",
        Some("mp3") => "audio/mpeg",
        Some("wav") => "audio/wav",
        Some("ogg" | "oga") => "audio/ogg",
        Some("flac") => "audio/flac",
        Some("m4a") => "audio/mp4",
        Some("aac") => "audio/aac",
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

    /// Markup can request these assets without a separate user gesture. Opening beneath a
    /// directory handle prevents symlink changes from redirecting the read outside the root.
    pub async fn open_gallery_asset(
        &self,
        rel_path: &str,
    ) -> CoreResult<(tokio::fs::File, u64, &'static str)> {
        let (rel, _) = self.resolve_safe_path(rel_path)?;
        let mime = if rel.to_ascii_lowercase().ends_with(".css") {
            "text/plain"
        } else {
            guess_mime_type(&rel)
        };
        if mime != "text/plain" && (!mime.starts_with("image/") || mime == "image/svg+xml") {
            return Err(CoreError::InvalidPath("Unsupported gallery asset".into()));
        }
        let root = self.root_path.clone();
        tokio::task::spawn_blocking(move || {
            use cap_primitives::fs::{OpenOptions, open, open_ambient_dir};
            let dir = open_ambient_dir(&root, cap_primitives::ambient_authority())?;
            let mut options = OpenOptions::new();
            options.read(true);
            #[cfg(unix)]
            options._cap_fs_ext_nonblock(true);
            let file = open(&dir, Path::new(&rel), &options)?;
            let meta = file.metadata()?;
            let limit = if mime == "text/plain" {
                MAX_PREVIEW_BYTES
            } else {
                MAX_RAW_FILE_BYTES
            };
            if !meta.is_file() || meta.len() > limit as u64 {
                return Err(CoreError::InvalidPath(
                    "Unsupported gallery asset size or type".into(),
                ));
            }
            Ok((tokio::fs::File::from_std(file), meta.len(), mime))
        })
        .await
        .map_err(std::io::Error::other)?
    }

    async fn open_regular_file(&self, rel_path: &str) -> CoreResult<(tokio::fs::File, u64, String)> {
        let (rel, target) = self.resolve_safe_path(rel_path)?;
        tokio::task::spawn_blocking(move || {
            use cap_primitives::fs::{OpenOptions, open_ambient};
            let mut options = OpenOptions::new();
            options.read(true);
            #[cfg(unix)]
            options._cap_fs_ext_nonblock(true);
            let file = open_ambient(&target, &options, cap_primitives::ambient_authority())?;
            let meta = file.metadata()?;
            if !meta.is_file() {
                return Err(CoreError::InvalidPath(format!("'{rel}' is not a regular file")));
            }
            Ok((tokio::fs::File::from_std(file), meta.len(), rel))
        })
        .await
        .map_err(std::io::Error::other)?
    }

    /// Opens a workspace file for chunked/Range HTTP streaming (`<= MAX_STREAM_FILE_BYTES`).
    pub async fn open_raw_file(
        &self,
        rel_path: &str,
    ) -> CoreResult<(tokio::fs::File, u64, &'static str)> {
        let (file, len, clean_rel) = self.open_regular_file(rel_path).await?;
        if len > MAX_STREAM_FILE_BYTES {
            return Err(CoreError::InvalidPath(format!(
                "'{clean_rel}' exceeds raw stream limit ({MAX_STREAM_FILE_BYTES} bytes)"
            )));
        }
        Ok((file, len, guess_mime_type(&clean_rel)))
    }

    /// Reads raw bytes (up to `MAX_RAW_FILE_BYTES`) and inferred MIME type from inside `root_path`.
    pub async fn read_file_raw(&self, rel_path: &str) -> CoreResult<(Vec<u8>, &'static str)> {
        let (file, len, clean_rel) = self.open_regular_file(rel_path).await?;
        if len > MAX_RAW_FILE_BYTES as u64 {
            return Err(CoreError::InvalidPath(format!(
                "'{clean_rel}' exceeds raw file limit ({MAX_RAW_FILE_BYTES} bytes)"
            )));
        }
        let mut bytes = Vec::with_capacity(len as usize);
        file.take(MAX_RAW_FILE_BYTES as u64 + 1).read_to_end(&mut bytes).await?;
        if bytes.len() > MAX_RAW_FILE_BYTES {
            return Err(CoreError::InvalidPath(format!(
                "'{clean_rel}' exceeds raw file limit ({MAX_RAW_FILE_BYTES} bytes)"
            )));
        }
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
            resolved_root: None,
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

    #[cfg(unix)]
    #[tokio::test]
    async fn raw_files_reject_character_devices() {
        let fs = LocalWorkspaceFs::new(PathBuf::from("/dev"));
        assert!(matches!(fs.open_raw_file("null").await, Err(CoreError::InvalidPath(_))));
        assert!(matches!(fs.read_file_raw("null").await, Err(CoreError::InvalidPath(_))));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn raw_stream_length_matches_handle_after_path_replacement() {
        let dir = tempdir().unwrap();
        let path = dir.path().join("image.png");
        std::fs::write(&path, b"original").unwrap();
        let fs = LocalWorkspaceFs::new(dir.path().to_owned());
        let (mut file, len, _) = fs.open_raw_file("image.png").await.unwrap();
        let replacement = dir.path().join("replacement");
        std::fs::write(&replacement, b"new").unwrap();
        std::fs::rename(replacement, path).unwrap();
        let mut bytes = Vec::new();
        file.read_to_end(&mut bytes).await.unwrap();
        assert_eq!(bytes, b"original");
        assert_eq!(len, bytes.len() as u64);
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

    #[test]
    fn infers_extended_mime_types_and_parses_byte_ranges() {
        assert_eq!(guess_mime_type("docs/spec.PDF"), "application/pdf");
        assert_eq!(guess_mime_type("videos/run.mp4"), "video/mp4");
        assert_eq!(guess_mime_type("videos/clip.webm"), "video/webm");
        assert_eq!(guess_mime_type("audio/bell.mp3"), "audio/mpeg");
        assert_eq!(guess_mime_type("audio/tone.wav"), "audio/wav");
        assert_eq!(guess_mime_type("data/metrics.csv"), "text/csv; charset=utf-8");
        assert_eq!(guess_mime_type("img/hero.png"), "image/png");
        assert_eq!(guess_mime_type("bin/data.bin"), "application/octet-stream");

        assert_eq!(parse_byte_range("bytes=0-99", 1000), Some((0, 99)));
        assert_eq!(parse_byte_range("bytes=50-", 100), Some((50, 99)));
        assert_eq!(parse_byte_range("bytes=-20", 100), Some((80, 99)));
        assert_eq!(parse_byte_range("bytes=0-9999", 100), Some((0, 99)));
        assert_eq!(parse_byte_range("bytes=1000-", 100), None);
        assert_eq!(parse_byte_range("bytes=0-10", 0), None);
        assert_eq!(parse_byte_range("bytes=0-1, 2-3", 100), None);
        assert_eq!(parse_byte_range("items=0-5", 100), None);
    }
}
