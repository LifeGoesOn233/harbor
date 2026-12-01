use std::fs;
use std::path::{Path, PathBuf};

use harbor_protocol::{GitRepoRef, ProjectLayoutKind};

use crate::CoreResult;

/// Auto-discovers Git repositories inside any local directory without enforcing a fixed layout.
///
/// Supports:
/// - Plain non-Git directories (`ProjectLayoutKind::PlainDir`, 0 repos)
/// - Single Git repositories or single Git worktrees at `root` (`ProjectLayoutKind::SingleRepo`)
/// - Multi-repo composite folders and bare-repo worktree collections such as
///   `~/ws/projects/proj-a/{repo-a-worktree, repo-b-worktree}` (`ProjectLayoutKind::MultiRepo`)
pub fn discover_project_repos(root: &Path) -> CoreResult<(ProjectLayoutKind, Vec<GitRepoRef>)> {
    let mut repos = Vec::new();

    if let Some(root_repo) = inspect_git_dir(root, ".")? {
        repos.push(root_repo);
    }

    // Scan direct child directories (depth 1) for sibling repos / worktrees
    if let Ok(entries) = fs::read_dir(root) {
        let mut child_dirs: Vec<(String, PathBuf)> = entries
            .filter_map(|e| e.ok())
            .filter_map(|e| {
                let name = e.file_name().into_string().ok()?;
                if name.starts_with('.') {
                    return None;
                }
                let path = e.path();
                if path.is_dir() {
                    Some((name, path))
                } else {
                    None
                }
            })
            .collect();

        child_dirs.sort_by(|a, b| a.0.cmp(&b.0));

        for (name, path) in child_dirs {
            if let Some(child_repo) = inspect_git_dir(&path, &name)? {
                repos.push(child_repo);
            }
        }
    }

    let layout = match repos.len() {
        0 => ProjectLayoutKind::PlainDir,
        1 => ProjectLayoutKind::SingleRepo,
        _ => ProjectLayoutKind::MultiRepo,
    };

    Ok((layout, repos))
}

fn inspect_git_dir(dir: &Path, rel_path: &str) -> CoreResult<Option<GitRepoRef>> {
    let dot_git = dir.join(".git");
    if !dot_git.exists() {
        return Ok(None);
    }

    let name = if rel_path == "." {
        dir.file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("root")
            .to_string()
    } else {
        rel_path.to_string()
    };

    if dot_git.is_dir() {
        let branch = read_head_branch(&dot_git);
        return Ok(Some(GitRepoRef {
            rel_path: rel_path.to_string(),
            name,
            branch,
            is_worktree: false,
            common_git_dir: None,
        }));
    }

    if dot_git.is_file() {
        // Git worktree or submodule pointer file: `gitdir: <path>`
        let pointer = fs::read_to_string(&dot_git)?;
        let git_dir = parse_gitdir_pointer(dir, &pointer);
        let branch = git_dir.as_deref().and_then(read_head_branch);
        let common_git_dir = git_dir
            .as_deref()
            .and_then(resolve_common_git_dir)
            .map(|p| p.to_string_lossy().into_owned());

        return Ok(Some(GitRepoRef {
            rel_path: rel_path.to_string(),
            name,
            branch,
            is_worktree: true,
            common_git_dir,
        }));
    }

    Ok(None)
}

fn parse_gitdir_pointer(base_dir: &Path, content: &str) -> Option<PathBuf> {
    let line = content.lines().next()?.trim();
    let raw = line.strip_prefix("gitdir:")?.trim();
    let p = PathBuf::from(raw);
    if p.is_absolute() {
        Some(p)
    } else {
        Some(base_dir.join(p))
    }
}

/// Resolves the backing bare/common git directory from a worktree's gitdir
/// (reads `commondir` if present, otherwise strips `/worktrees/<name>`).
fn resolve_common_git_dir(git_dir: &Path) -> Option<PathBuf> {
    let commondir_file = git_dir.join("commondir");
    if let Ok(raw) = fs::read_to_string(&commondir_file) {
        let rel = raw.trim();
        if !rel.is_empty() {
            let joined = git_dir.join(rel);
            return Some(fs::canonicalize(&joined).unwrap_or(joined));
        }
    }

    // Fallback: `<common_git_dir>/worktrees/<wt_name>`
    let parent = git_dir.parent()?;
    if parent.file_name().and_then(|n| n.to_str()) == Some("worktrees") {
        let common = parent.parent()?;
        return Some(fs::canonicalize(common).unwrap_or_else(|_| common.to_path_buf()));
    }

    None
}

fn read_head_branch(git_dir: &Path) -> Option<String> {
    let raw = fs::read_to_string(git_dir.join("HEAD")).ok()?;
    let trimmed = raw.trim();
    if let Some(ref_name) = trimmed.strip_prefix("ref: refs/heads/") {
        Some(ref_name.to_string())
    } else if let Some(ref_name) = trimmed.strip_prefix("ref: ") {
        Some(ref_name.to_string())
    } else if trimmed.len() >= 7 {
        Some(trimmed[..7].to_string())
    } else if !trimmed.is_empty() {
        Some(trimmed.to_string())
    } else {
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn discovers_plain_directory() {
        let dir = tempdir().unwrap();
        let (layout, repos) = discover_project_repos(dir.path()).unwrap();
        assert_eq!(layout, ProjectLayoutKind::PlainDir);
        assert!(repos.is_empty());
    }

    #[test]
    fn discovers_single_standard_repo() {
        let dir = tempdir().unwrap();
        let dot_git = dir.path().join(".git");
        fs::create_dir(&dot_git).unwrap();
        fs::write(dot_git.join("HEAD"), "ref: refs/heads/main\n").unwrap();

        let (layout, repos) = discover_project_repos(dir.path()).unwrap();
        assert_eq!(layout, ProjectLayoutKind::SingleRepo);
        assert_eq!(repos.len(), 1);
        assert_eq!(repos[0].rel_path, ".");
        assert_eq!(repos[0].branch.as_deref(), Some("main"));
        assert!(!repos[0].is_worktree);
    }

    #[test]
    fn discovers_multi_repo_bare_worktree_layout() {
        let ws = tempdir().unwrap();
        let bare_a = ws.path().join("git-repos/repo-a.git");
        let bare_b = ws.path().join("git-repos/repo-b.git");
        let wt_meta_a = bare_a.join("worktrees/proj-a");
        let wt_meta_b = bare_b.join("worktrees/proj-a");
        fs::create_dir_all(&wt_meta_a).unwrap();
        fs::create_dir_all(&wt_meta_b).unwrap();
        fs::write(wt_meta_a.join("HEAD"), "ref: refs/heads/feat/auth\n").unwrap();
        fs::write(wt_meta_a.join("commondir"), "../..\n").unwrap();
        fs::write(wt_meta_b.join("HEAD"), "ref: refs/heads/main\n").unwrap();
        fs::write(wt_meta_b.join("commondir"), "../..\n").unwrap();

        let proj_a = ws.path().join("projects/proj-a");
        let wt_dir_a = proj_a.join("repo-a-worktree");
        let wt_dir_b = proj_a.join("repo-b-worktree");
        fs::create_dir_all(&wt_dir_a).unwrap();
        fs::create_dir_all(&wt_dir_b).unwrap();
        fs::write(
            wt_dir_a.join(".git"),
            format!("gitdir: {}\n", wt_meta_a.display()),
        )
        .unwrap();
        fs::write(
            wt_dir_b.join(".git"),
            format!("gitdir: {}\n", wt_meta_b.display()),
        )
        .unwrap();

        let (layout, repos) = discover_project_repos(&proj_a).unwrap();
        assert_eq!(layout, ProjectLayoutKind::MultiRepo);
        assert_eq!(repos.len(), 2);

        assert_eq!(repos[0].rel_path, "repo-a-worktree");
        assert_eq!(repos[0].branch.as_deref(), Some("feat/auth"));
        assert!(repos[0].is_worktree);
        assert_eq!(
            repos[0].common_git_dir.as_deref(),
            Some(fs::canonicalize(&bare_a).unwrap().to_str().unwrap())
        );

        assert_eq!(repos[1].rel_path, "repo-b-worktree");
        assert_eq!(repos[1].branch.as_deref(), Some("main"));
        assert!(repos[1].is_worktree);
    }
}
