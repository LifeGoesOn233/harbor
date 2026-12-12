use std::path::{Path, PathBuf};

use harbor_protocol::{FsEntry, FsListResponse, FsReadResponse, FsWriteResponse};
use tokio::io::AsyncReadExt;

use crate::path::{list_safe_dir, open_safe_file, write_safe_file};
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

static PASTE_IMAGE_SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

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
    let seq = PASTE_IMAGE_SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let file_path = dir.join(format!("paste-{stamp}-{seq}.{ext}"));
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

/// Local filesystem driver anchored strictly to `root_path` (shared across Local Hub & Remote NodeCore).
#[derive(Debug, Clone)]
pub struct LocalWorkspaceFs {
    root_path: PathBuf,
}

impl LocalWorkspaceFs {
    pub fn new(root_path: PathBuf) -> Self {
        Self { root_path }
    }

    /// Markup can request these assets without a separate user gesture. Opening beneath a
    /// directory handle prevents symlink changes from redirecting the read outside the root.
    pub async fn open_gallery_asset(
        &self,
        rel_path: &str,
    ) -> CoreResult<(tokio::fs::File, u64, &'static str)> {
        let root = self.root_path.clone();
        let rel_owned = rel_path.to_string();
        tokio::task::spawn_blocking(move || {
            let (file, len, rel) = open_safe_file(&root, &rel_owned)?;
            let mime = if rel.to_ascii_lowercase().ends_with(".css") {
                "text/plain"
            } else {
                guess_mime_type(&rel)
            };
            if mime != "text/plain" && (!mime.starts_with("image/") || mime == "image/svg+xml") {
                return Err(CoreError::InvalidPath("Unsupported gallery asset".into()));
            }
            let limit = if mime == "text/plain" {
                MAX_PREVIEW_BYTES
            } else {
                MAX_RAW_FILE_BYTES
            };
            if len > limit as u64 {
                return Err(CoreError::InvalidPath(
                    "Unsupported gallery asset size or type".into(),
                ));
            }
            Ok((tokio::fs::File::from_std(file), len, mime))
        })
        .await
        .map_err(std::io::Error::other)?
    }

    /// Opens a workspace file for chunked/Range HTTP streaming (`<= MAX_STREAM_FILE_BYTES`).
    pub async fn open_raw_file(
        &self,
        rel_path: &str,
    ) -> CoreResult<(tokio::fs::File, u64, &'static str)> {
        let root = self.root_path.clone();
        let rel_owned = rel_path.to_string();
        let (file, len, clean_rel) =
            tokio::task::spawn_blocking(move || open_safe_file(&root, &rel_owned))
                .await
                .map_err(std::io::Error::other)??;
        if len > MAX_STREAM_FILE_BYTES {
            return Err(CoreError::InvalidPath(format!(
                "'{clean_rel}' exceeds raw stream limit ({MAX_STREAM_FILE_BYTES} bytes)"
            )));
        }
        Ok((
            tokio::fs::File::from_std(file),
            len,
            guess_mime_type(&clean_rel),
        ))
    }

    pub async fn list_dir(&self, rel_path: &str) -> CoreResult<FsListResponse> {
        let root = self.root_path.clone();
        let rel_owned = rel_path.to_string();
        let (resolved_root, clean_rel, raw_entries) =
            tokio::task::spawn_blocking(move || list_safe_dir(&root, &rel_owned))
                .await
                .map_err(std::io::Error::other)??;

        let mut entries: Vec<FsEntry> = raw_entries
            .into_iter()
            .map(|e| {
                let entry_rel = if clean_rel.is_empty() {
                    e.name.clone()
                } else {
                    format!("{clean_rel}/{}", e.name)
                };
                FsEntry {
                    name: e.name,
                    rel_path: entry_rel,
                    is_dir: e.is_dir,
                    size: e.size,
                    is_symlink: e.is_symlink,
                }
            })
            .collect();

        // Directories first, then alphabetical case-insensitive
        entries.sort_by(|a, b| {
            b.is_dir
                .cmp(&a.is_dir)
                .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
        });

        Ok(FsListResponse {
            resolved_root: Some(resolved_root),
            rel_path: clean_rel,
            entries,
        })
    }

    pub async fn read_file(&self, rel_path: &str) -> CoreResult<FsReadResponse> {
        let root = self.root_path.clone();
        let rel_owned = rel_path.to_string();
        let (std_file, total_size, clean_rel) =
            tokio::task::spawn_blocking(move || open_safe_file(&root, &rel_owned))
                .await
                .map_err(std::io::Error::other)??;

        let file = tokio::fs::File::from_std(std_file);
        let mut bytes = Vec::new();
        file.take((MAX_PREVIEW_BYTES + 1) as u64)
            .read_to_end(&mut bytes)
            .await?;

        Ok(decode_preview_bytes(clean_rel, total_size, &bytes))
    }

    /// Writes UTF-8 text content back to an existing or new relative file inside `root_path`
    /// (blocks `.git` internals, path/symlink escapes, directories, and payloads > `MAX_WRITE_FILE_BYTES`).
    pub async fn write_file(&self, rel_path: &str, content: &str) -> CoreResult<FsWriteResponse> {
        if content.len() > MAX_WRITE_FILE_BYTES {
            return Err(CoreError::InvalidPath(format!(
                "'{rel_path}' write exceeds {MAX_WRITE_FILE_BYTES} bytes"
            )));
        }
        let root = self.root_path.clone();
        let rel_owned = rel_path.to_string();
        let bytes = content.as_bytes().to_vec();
        let size = bytes.len() as u64;
        let clean_rel =
            tokio::task::spawn_blocking(move || write_safe_file(&root, &rel_owned, &bytes))
                .await
                .map_err(std::io::Error::other)??;
        Ok(FsWriteResponse {
            rel_path: clean_rel,
            size,
        })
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
        assert!(root_list.resolved_root.is_some());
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

    #[cfg(unix)]
    #[tokio::test]
    async fn blocks_symlink_escapes_across_read_write_list_and_raw() {
        let dir = tempdir().unwrap();
        let root = dir.path().join("ws");
        let outside = dir.path().join("outside");
        std::fs::create_dir_all(&root).unwrap();
        std::fs::create_dir_all(&outside).unwrap();
        std::fs::write(outside.join("secret.txt"), "top-secret").unwrap();

        std::os::unix::fs::symlink(outside.join("secret.txt"), root.join("leak.txt")).unwrap();
        std::os::unix::fs::symlink(&outside, root.join("escape_dir")).unwrap();

        let fs_driver = LocalWorkspaceFs::new(root.clone());
        assert!(fs_driver.read_file("leak.txt").await.is_err());
        assert!(fs_driver.open_raw_file("leak.txt").await.is_err());
        assert!(fs_driver.write_file("leak.txt", "overwrite").await.is_err());
        assert!(
            fs_driver
                .write_file("escape_dir/new.txt", "evil")
                .await
                .is_err()
        );
        assert!(fs_driver.list_dir("escape_dir").await.is_err());
        assert_eq!(
            std::fs::read_to_string(outside.join("secret.txt")).unwrap(),
            "top-secret"
        );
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
        assert!(matches!(
            fs.open_raw_file("null").await,
            Err(CoreError::InvalidPath(_))
        ));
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
    async fn reads_raw_files_safely_with_mime_type() {
        let dir = tempdir().unwrap();
        let png_bytes = b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR";
        tokio::fs::write(dir.path().join("plot.PNG"), png_bytes)
            .await
            .unwrap();

        let fs_driver = LocalWorkspaceFs::new(dir.path().to_path_buf());
        let (mut file, len, mime) = fs_driver.open_raw_file("plot.PNG").await.unwrap();
        let mut bytes = Vec::new();
        file.read_to_end(&mut bytes).await.unwrap();
        assert_eq!(len as usize, png_bytes.len());
        assert_eq!(bytes, png_bytes);
        assert_eq!(mime, "image/png");

        // Reject path escape
        assert!(fs_driver.open_raw_file("../secret.png").await.is_err());

        let saved = save_pasted_image("sess-123", "image/png", png_bytes)
            .await
            .unwrap();
        let saved2 = save_pasted_image("sess-123", "image/png", png_bytes)
            .await
            .unwrap();
        assert_ne!(
            saved, saved2,
            "concurrent/same-ms pastes must produce distinct files"
        );
        assert!(saved.ends_with(".png"));
        assert_eq!(tokio::fs::read(&saved).await.unwrap(), png_bytes);
        let _ = tokio::fs::remove_file(&saved).await;
        let _ = tokio::fs::remove_file(&saved2).await;
    }

    #[test]
    fn infers_extended_mime_types_and_parses_byte_ranges() {
        assert_eq!(guess_mime_type("docs/spec.PDF"), "application/pdf");
        assert_eq!(guess_mime_type("videos/run.mp4"), "video/mp4");
        assert_eq!(guess_mime_type("videos/clip.webm"), "video/webm");
        assert_eq!(guess_mime_type("audio/bell.mp3"), "audio/mpeg");
        assert_eq!(guess_mime_type("audio/tone.wav"), "audio/wav");
        assert_eq!(
            guess_mime_type("data/metrics.csv"),
            "text/csv; charset=utf-8"
        );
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
