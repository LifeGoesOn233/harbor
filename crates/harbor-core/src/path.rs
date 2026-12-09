use std::io::{Read, Write};
use std::path::{Component, Path, PathBuf};

use cap_primitives::ambient_authority;
use cap_primitives::fs::{
    DirOptions, FollowSymlinks, OpenOptions, create_dir, open as cap_open, open_ambient_dir,
    open_dir, read_base_dir, remove_dir_all, remove_file, stat as cap_stat,
};

use crate::{CoreError, CoreResult};

#[derive(Debug, Clone)]
pub struct SafeDirEntry {
    pub name: String,
    pub is_dir: bool,
    pub size: u64,
    pub is_symlink: bool,
}

/// Expands a leading `~` or `~/` using `$HOME`.
pub fn expand_home_path(raw: &str) -> PathBuf {
    let path = raw.trim();
    if let Some(rest) = path.strip_prefix("~/")
        && let Some(home) = std::env::var_os("HOME")
    {
        return PathBuf::from(home).join(rest);
    }
    if path == "~"
        && let Some(home) = std::env::var_os("HOME")
    {
        return PathBuf::from(home);
    }
    PathBuf::from(path)
}

/// Validates a relative subpath lexically (no `..`, root `/`, or Windows prefixes) and returns
/// `(normalized_rel, root.join(normalized_rel))`.
pub fn resolve_safe_subpath(root: &Path, rel_path: &str) -> CoreResult<(String, PathBuf)> {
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
        root.to_path_buf()
    } else {
        root.join(&normalized)
    };
    let rel_str = normalized.to_string_lossy().into_owned();
    Ok((rel_str, target))
}

fn ensure_non_git_rel(clean_rel: &str, raw_input: &str) -> CoreResult<()> {
    if clean_rel.is_empty()
        || clean_rel == ".git"
        || clean_rel.starts_with(".git/")
        || clean_rel.contains("/.git/")
        || clean_rel.ends_with("/.git")
    {
        return Err(CoreError::PathEscape(raw_input.to_string()));
    }
    Ok(())
}

/// Verifies `target` stays contained inside `root` after resolving symlinks (including rejecting
/// dangling symlinks on write targets). Returns the canonical root (or canonical target if existing).
pub fn ensure_within_root(root: &Path, target: &Path) -> CoreResult<PathBuf> {
    let canon_root = std::fs::canonicalize(root)?;

    // Reject existing targets or dangling symlinks that resolve outside `canon_root`.
    if std::fs::symlink_metadata(target).is_ok() {
        let canon_target = std::fs::canonicalize(target)
            .map_err(|_| CoreError::PathEscape(target.to_string_lossy().into_owned()))?;
        if !canon_target.starts_with(&canon_root) {
            return Err(CoreError::PathEscape(target.to_string_lossy().into_owned()));
        }
        return Ok(canon_target);
    }

    // For not-yet-created files/dirs, walk up to the deepest existing ancestor (without skipping symlinks).
    let mut probe = target.to_path_buf();
    let mut suffix_parts = Vec::new();
    while std::fs::symlink_metadata(&probe).is_err() {
        let Some(name) = probe.file_name() else {
            return Err(CoreError::PathEscape(target.to_string_lossy().into_owned()));
        };
        suffix_parts.push(name.to_os_string());
        if !probe.pop() {
            return Err(CoreError::PathEscape(target.to_string_lossy().into_owned()));
        }
    }

    let canon_ancestor = std::fs::canonicalize(&probe)
        .map_err(|_| CoreError::PathEscape(target.to_string_lossy().into_owned()))?;
    if !canon_ancestor.starts_with(&canon_root) {
        return Err(CoreError::PathEscape(target.to_string_lossy().into_owned()));
    }

    let mut resolved = canon_ancestor;
    for part in suffix_parts.into_iter().rev() {
        resolved.push(part);
    }
    Ok(resolved)
}

/// Opens an existing regular file strictly beneath `root` via directory capability handle
/// (blocking symlinks that escape `root` as well as directories, FIFOs, and device nodes).
pub fn open_safe_file(root: &Path, rel_path: &str) -> CoreResult<(std::fs::File, u64, String)> {
    let (clean_rel, _) = resolve_safe_subpath(root, rel_path)?;
    if clean_rel.is_empty() {
        return Err(CoreError::InvalidPath("'' is not a regular file".into()));
    }
    let dir = open_ambient_dir(root, ambient_authority())?;
    let mut options = OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    options._cap_fs_ext_nonblock(true);
    let file = cap_open(&dir, Path::new(&clean_rel), &options)?;
    let meta = file.metadata()?;
    if !meta.is_file() {
        return Err(CoreError::InvalidPath(format!(
            "'{clean_rel}' is not a regular file"
        )));
    }
    Ok((file, meta.len(), clean_rel))
}

/// Lists immediate directory entries strictly beneath `root` using a `cap_primitives` directory handle.
pub fn list_safe_dir(root: &Path, rel_path: &str) -> CoreResult<(String, String, Vec<SafeDirEntry>)> {
    let (clean_rel, _) = resolve_safe_subpath(root, rel_path)?;
    let canonical_root = std::fs::canonicalize(root)?.to_string_lossy().into_owned();
    let root_dir = open_ambient_dir(root, ambient_authority())?;

    let target_dir = if clean_rel.is_empty() {
        root_dir
    } else {
        open_dir(&root_dir, Path::new(&clean_rel))?
    };

    let mut entries = Vec::new();
    for item in read_base_dir(&target_dir)? {
        let entry = item?;
        let name = entry.file_name().to_string_lossy().into_owned();
        if name == ".git" {
            continue;
        }
        let name_path = Path::new(&name);
        let sym_meta = cap_stat(&target_dir, name_path, FollowSymlinks::No)?;
        let is_symlink = sym_meta.file_type().is_symlink();
        let meta = if is_symlink {
            cap_stat(&target_dir, name_path, FollowSymlinks::Yes).unwrap_or(sym_meta)
        } else {
            sym_meta
        };
        entries.push(SafeDirEntry {
            name,
            is_dir: meta.is_dir(),
            size: if meta.is_dir() { 0 } else { meta.len() },
            is_symlink,
        });
    }

    Ok((canonical_root, clean_rel, entries))
}

/// Writes `bytes` to `rel_path` strictly inside `root` via capability handles (never via check-then-use raw paths).
pub fn write_safe_file(root: &Path, rel_path: &str, bytes: &[u8]) -> CoreResult<String> {
    let (clean_rel, target) = resolve_safe_subpath(root, rel_path)?;
    ensure_non_git_rel(&clean_rel, rel_path)?;
    // Pre-check rejects dangling or out-of-root symlinks before touching parent directories.
    let _ = ensure_within_root(root, &target)?;

    let root_dir = open_ambient_dir(root, ambient_authority())?;
    let rel_p = Path::new(&clean_rel);

    if let Some(parent) = rel_p.parent()
        && !parent.as_os_str().is_empty()
    {
        let mut prefix = PathBuf::new();
        for comp in parent.components() {
            prefix.push(comp.as_os_str());
            match open_dir(&root_dir, &prefix) {
                Ok(_) => {}
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                    create_dir(&root_dir, &prefix, &DirOptions::new())?;
                }
                Err(e) => return Err(CoreError::Io(e)),
            }
        }
    }

    if let Ok(meta) = cap_stat(&root_dir, rel_p, FollowSymlinks::Yes)
        && meta.is_dir()
    {
        return Err(CoreError::InvalidPath(format!(
            "'{clean_rel}' is a directory"
        )));
    }
    // Re-check final target metadata without following symlinks to refuse dangling symlinks cleanly.
    if let Ok(sym_meta) = cap_stat(&root_dir, rel_p, FollowSymlinks::No)
        && sym_meta.file_type().is_symlink()
        && cap_stat(&root_dir, rel_p, FollowSymlinks::Yes).is_err()
    {
        return Err(CoreError::PathEscape(rel_path.to_string()));
    }

    let mut opts = OpenOptions::new();
    opts.write(true).create(true).truncate(true);
    let mut file = cap_open(&root_dir, rel_p, &opts)?;
    file.write_all(bytes)?;
    file.flush()?;
    Ok(clean_rel)
}

/// Removes a verified untracked file, symlink, or real directory strictly within `root` without
/// ever following symlinks on the final entry (prevents deleting symlink targets).
pub fn remove_safe_untracked_entry(root: &Path, rel_path: &str) -> CoreResult<()> {
    let (clean_rel, _) = resolve_safe_subpath(root, rel_path)?;
    ensure_non_git_rel(&clean_rel, rel_path)?;

    let root_dir = open_ambient_dir(root, ambient_authority())?;
    let rel_p = Path::new(&clean_rel);
    let Some(file_name) = rel_p.file_name() else {
        return Err(CoreError::PathEscape(rel_path.to_string()));
    };

    let parent_dir = match rel_p.parent() {
        Some(p) if !p.as_os_str().is_empty() => open_dir(&root_dir, p)?,
        _ => root_dir,
    };

    let entry_path = Path::new(file_name);
    match cap_stat(&parent_dir, entry_path, FollowSymlinks::No) {
        Ok(meta) => {
            if meta.is_dir() && !meta.file_type().is_symlink() {
                remove_dir_all(&parent_dir, entry_path)?;
            } else {
                remove_file(&parent_dir, entry_path)?;
            }
            Ok(())
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(CoreError::Io(e)),
    }
}

/// Reads an entire bounded file cleanly through `open_safe_file` (up to `max_bytes`).
#[allow(dead_code)]
pub fn read_safe_prefix(root: &Path, rel_path: &str, max_bytes: usize) -> CoreResult<(Vec<u8>, u64)> {
    let (file, total_len, _) = open_safe_file(root, rel_path)?;
    let mut buf = Vec::new();
    file.take(max_bytes as u64).read_to_end(&mut buf)?;
    Ok((buf, total_len))
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn rejects_lexical_and_symlink_escapes() {
        let dir = tempdir().unwrap();
        let root = dir.path().join("ws");
        let outside = dir.path().join("outside");
        std::fs::create_dir_all(&root).unwrap();
        std::fs::create_dir_all(&outside).unwrap();
        std::fs::write(root.join("ok.txt"), "hello").unwrap();
        std::fs::write(outside.join("secret.txt"), "secret").unwrap();

        assert!(resolve_safe_subpath(&root, "../secret").is_err());

        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(outside.join("secret.txt"), root.join("link.txt")).unwrap();
            std::os::unix::fs::symlink(&outside, root.join("linkdir")).unwrap();
            std::os::unix::fs::symlink(outside.join("missing.txt"), root.join("dangling.txt"))
                .unwrap();

            assert!(open_safe_file(&root, "link.txt").is_err());
            assert!(ensure_within_root(&root, &root.join("link.txt")).is_err());
            assert!(ensure_within_root(&root, &root.join("linkdir/sub.txt")).is_err());
            assert!(ensure_within_root(&root, &root.join("dangling.txt")).is_err());
            assert!(write_safe_file(&root, "linkdir/sub.txt", b"x").is_err());
            assert!(list_safe_dir(&root, "linkdir").is_err());
        }
    }
}
