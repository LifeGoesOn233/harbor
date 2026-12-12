use std::io::{Read, Write};
use std::path::{Component, Path, PathBuf};

use cap_primitives::ambient_authority;
use cap_primitives::fs::{
    DirOptions, FollowSymlinks, OpenOptions, create_dir, open as cap_open, open_ambient_dir,
    open_dir_nofollow, read_base_dir, remove_dir_all, remove_file, stat as cap_stat,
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

fn ensure_non_git_path(rel_path: &Path, raw_input: &str) -> CoreResult<()> {
    for comp in rel_path.components() {
        if let Component::Normal(part) = comp
            && part.to_string_lossy().eq_ignore_ascii_case(".git")
        {
            return Err(CoreError::PathEscape(raw_input.to_string()));
        }
    }
    Ok(())
}

fn verify_canonical_non_git(root: &Path, target: &Path, raw_input: &str) -> CoreResult<PathBuf> {
    let canon_root = std::fs::canonicalize(root)?;
    let resolved = ensure_within_root(root, target)?;
    let rel_after_canon = resolved
        .strip_prefix(&canon_root)
        .map_err(|_| CoreError::PathEscape(raw_input.to_string()))?;
    ensure_non_git_path(rel_after_canon, raw_input)?;
    Ok(rel_after_canon.to_path_buf())
}

fn open_dir_chain_nofollow(
    root_dir: &std::fs::File,
    rel_dir: &Path,
    create_missing: bool,
    raw_input: &str,
) -> CoreResult<std::fs::File> {
    let mut cur = root_dir.try_clone()?;
    for comp in rel_dir.components() {
        match comp {
            Component::CurDir => {}
            Component::Normal(part) => {
                if part.to_string_lossy().eq_ignore_ascii_case(".git") {
                    return Err(CoreError::PathEscape(raw_input.to_string()));
                }
                let next = match open_dir_nofollow(&cur, Path::new(part)) {
                    Ok(dir) => dir,
                    Err(e) if create_missing && e.kind() == std::io::ErrorKind::NotFound => {
                        create_dir(&cur, Path::new(part), &DirOptions::new())?;
                        open_dir_nofollow(&cur, Path::new(part))?
                    }
                    Err(e) => return Err(CoreError::Io(e)),
                };
                cur = next;
            }
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                return Err(CoreError::PathEscape(raw_input.to_string()));
            }
        }
    }
    Ok(cur)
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

/// Opens an existing regular file strictly beneath `root` via canonicalized directory handles
/// (blocking symlinks that escape `root`, `.git` symlink traversal, directories, FIFOs, and device nodes).
pub fn open_safe_file(root: &Path, rel_path: &str) -> CoreResult<(std::fs::File, u64, String)> {
    let (clean_rel, target) = resolve_safe_subpath(root, rel_path)?;
    if clean_rel.is_empty() {
        return Err(CoreError::InvalidPath("'' is not a regular file".into()));
    }
    ensure_non_git_path(Path::new(&clean_rel), rel_path)?;
    let resolved_rel = verify_canonical_non_git(root, &target, rel_path)?;
    let Some(file_name) = resolved_rel.file_name() else {
        return Err(CoreError::InvalidPath("'' is not a regular file".into()));
    };
    let parent_rel = resolved_rel.parent().unwrap_or_else(|| Path::new(""));

    let root_dir = open_ambient_dir(root, ambient_authority())?;
    let parent_dir = open_dir_chain_nofollow(&root_dir, parent_rel, false, rel_path)?;
    let mut options = OpenOptions::new();
    options.read(true);
    options._cap_fs_ext_follow(FollowSymlinks::No);
    #[cfg(unix)]
    options._cap_fs_ext_nonblock(true);
    let file = cap_open(&parent_dir, Path::new(file_name), &options)?;
    let meta = file.metadata()?;
    if !meta.is_file() {
        return Err(CoreError::InvalidPath(format!(
            "'{clean_rel}' is not a regular file"
        )));
    }
    Ok((file, meta.len(), clean_rel))
}

/// Lists immediate directory entries strictly beneath `root` using canonicalized no-follow handles.
pub fn list_safe_dir(
    root: &Path,
    rel_path: &str,
) -> CoreResult<(String, String, Vec<SafeDirEntry>)> {
    let (clean_rel, target) = resolve_safe_subpath(root, rel_path)?;
    if !clean_rel.is_empty() {
        ensure_non_git_path(Path::new(&clean_rel), rel_path)?;
    }
    let resolved_rel = verify_canonical_non_git(root, &target, rel_path)?;
    let canonical_root = std::fs::canonicalize(root)?.to_string_lossy().into_owned();
    let root_dir = open_ambient_dir(root, ambient_authority())?;
    let target_dir = open_dir_chain_nofollow(&root_dir, &resolved_rel, false, rel_path)?;

    let mut entries = Vec::new();
    for item in read_base_dir(&target_dir)? {
        let entry = item?;
        let name = entry.file_name().to_string_lossy().into_owned();
        if name.eq_ignore_ascii_case(".git") {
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

/// Writes `bytes` to `rel_path` strictly inside `root` via canonicalized no-follow handles,
/// rejecting symlink escapes and any in-workspace symlink targeting `.git`.
pub fn write_safe_file(root: &Path, rel_path: &str, bytes: &[u8]) -> CoreResult<String> {
    let (clean_rel, target) = resolve_safe_subpath(root, rel_path)?;
    if clean_rel.is_empty() {
        return Err(CoreError::PathEscape(rel_path.to_string()));
    }
    ensure_non_git_path(Path::new(&clean_rel), rel_path)?;
    let resolved_rel = verify_canonical_non_git(root, &target, rel_path)?;
    let Some(file_name) = resolved_rel.file_name() else {
        return Err(CoreError::PathEscape(rel_path.to_string()));
    };
    let parent_rel = resolved_rel.parent().unwrap_or_else(|| Path::new(""));

    let root_dir = open_ambient_dir(root, ambient_authority())?;
    let parent_dir = open_dir_chain_nofollow(&root_dir, parent_rel, true, rel_path)?;
    let entry_path = Path::new(file_name);

    if let Ok(meta) = cap_stat(&parent_dir, entry_path, FollowSymlinks::No) {
        if meta.is_dir() {
            return Err(CoreError::InvalidPath(format!(
                "'{clean_rel}' is a directory"
            )));
        }
        if meta.file_type().is_symlink() {
            return Err(CoreError::PathEscape(rel_path.to_string()));
        }
    }

    let mut opts = OpenOptions::new();
    opts.write(true).create(true).truncate(true);
    opts._cap_fs_ext_follow(FollowSymlinks::No);
    let mut file = cap_open(&parent_dir, entry_path, &opts)?;
    file.write_all(bytes)?;
    file.flush()?;
    Ok(clean_rel)
}

/// Removes a verified untracked file, symlink, or real directory strictly within `root` without
/// ever following symlinks on the final entry or traversing into `.git`.
pub fn remove_safe_untracked_entry(root: &Path, rel_path: &str) -> CoreResult<()> {
    let (clean_rel, _) = resolve_safe_subpath(root, rel_path)?;
    if clean_rel.is_empty() {
        return Err(CoreError::PathEscape(rel_path.to_string()));
    }
    let rel_p = Path::new(&clean_rel);
    ensure_non_git_path(rel_p, rel_path)?;
    let Some(file_name) = rel_p.file_name() else {
        return Err(CoreError::PathEscape(rel_path.to_string()));
    };
    let raw_parent = rel_p.parent().unwrap_or_else(|| Path::new(""));
    let parent_target = if raw_parent.as_os_str().is_empty() {
        root.to_path_buf()
    } else {
        root.join(raw_parent)
    };
    let resolved_parent = verify_canonical_non_git(root, &parent_target, rel_path)?;

    let root_dir = open_ambient_dir(root, ambient_authority())?;
    let parent_dir = open_dir_chain_nofollow(&root_dir, &resolved_parent, false, rel_path)?;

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
pub fn read_safe_prefix(
    root: &Path,
    rel_path: &str,
    max_bytes: usize,
) -> CoreResult<(Vec<u8>, u64)> {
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

            // In-workspace `.git` and symlinks pointing into `.git` must be blocked for both read and write.
            std::fs::create_dir_all(root.join(".git/hooks")).unwrap();
            std::fs::write(root.join(".git/config"), "[core]\n").unwrap();
            std::fs::write(root.join(".git/hooks/post-checkout"), "safe-hook").unwrap();
            std::fs::create_dir_all(root.join("nested/.git")).unwrap();
            std::fs::write(root.join("nested/.git/HEAD"), "ref: refs/heads/main\n").unwrap();

            for direct_git in [".git/config", ".GIT/config", "nested/.git/HEAD"] {
                assert!(open_safe_file(&root, direct_git).is_err());
                assert!(write_safe_file(&root, direct_git, b"evil").is_err());
                assert!(remove_safe_untracked_entry(&root, direct_git).is_err());
            }
            assert!(list_safe_dir(&root, ".git").is_err());

            std::os::unix::fs::symlink(
                root.join(".git/hooks/post-checkout"),
                root.join("hook_link"),
            )
            .unwrap();
            std::os::unix::fs::symlink(root.join(".git"), root.join("git_dir_link")).unwrap();

            assert!(open_safe_file(&root, "hook_link").is_err());
            assert!(write_safe_file(&root, "hook_link", b"pwned").is_err());
            assert_eq!(
                std::fs::read_to_string(root.join(".git/hooks/post-checkout")).unwrap(),
                "safe-hook"
            );

            assert!(open_safe_file(&root, "git_dir_link/config").is_err());
            assert!(list_safe_dir(&root, "git_dir_link").is_err());
            assert!(write_safe_file(&root, "git_dir_link/hooks/new", b"bad").is_err());
            assert!(
                remove_safe_untracked_entry(&root, "git_dir_link/hooks/post-checkout").is_err()
            );

            // Legitimate in-root symlinks remain readable/writable and untracked symlinks can be removed safely.
            std::os::unix::fs::symlink(root.join("ok.txt"), root.join("alias.txt")).unwrap();
            let (mut f, _, _) = open_safe_file(&root, "alias.txt").unwrap();
            let mut s = String::new();
            f.read_to_string(&mut s).unwrap();
            assert_eq!(s, "hello");
            write_safe_file(&root, "alias.txt", b"updated").unwrap();
            assert_eq!(
                std::fs::read_to_string(root.join("ok.txt")).unwrap(),
                "updated"
            );

            std::os::unix::fs::symlink(root.join("ok.txt"), root.join("untracked_link")).unwrap();
            remove_safe_untracked_entry(&root, "untracked_link").unwrap();
            assert!(std::fs::symlink_metadata(root.join("untracked_link")).is_err());
            assert_eq!(
                std::fs::read_to_string(root.join("ok.txt")).unwrap(),
                "updated"
            );
        }
    }
}
