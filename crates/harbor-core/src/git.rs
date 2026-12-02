use std::path::{Component, Path, PathBuf};

use harbor_protocol::{
    GitDiffResponse, GitFileChange, GitFileStatusKind, GitRepoRef, RepoGitStatus,
};
use tokio::io::AsyncReadExt;
use tokio::process::Command;

use crate::{CoreError, CoreResult};

const MAX_DIFF_BYTES: usize = 512 * 1024;

/// Collects live Git status concurrently across all discovered repos of a Project.
pub async fn collect_project_git_status(
    project_root: &Path,
    repos: &[GitRepoRef],
) -> CoreResult<Vec<RepoGitStatus>> {
    let mut handles = Vec::with_capacity(repos.len());

    for repo in repos {
        let repo_dir = resolve_repo_dir(project_root, &repo.rel_path)?;
        let repo_clone = repo.clone();
        handles.push(tokio::spawn(async move {
            collect_single_repo_status(&repo_dir, &repo_clone).await
        }));
    }

    let mut out = Vec::with_capacity(handles.len());
    for h in handles {
        match h.await {
            Ok(Ok(status)) => out.push(status),
            Ok(Err(e)) => return Err(e),
            Err(join_err) => {
                return Err(CoreError::InvalidPath(format!(
                    "git status task failed: {join_err}"
                )));
            }
        }
    }
    Ok(out)
}

async fn collect_single_repo_status(
    repo_dir: &Path,
    repo_ref: &GitRepoRef,
) -> CoreResult<RepoGitStatus> {
    let output = Command::new("git")
        .arg("-C")
        .arg(repo_dir)
        .args(["status", "--porcelain=v2", "--branch", "-uall"])
        .output()
        .await?;

    if !output.status.success() {
        return Ok(RepoGitStatus {
            rel_path: repo_ref.rel_path.clone(),
            name: repo_ref.name.clone(),
            branch: repo_ref.branch.clone(),
            is_worktree: repo_ref.is_worktree,
            common_git_dir: repo_ref.common_git_dir.clone(),
            ahead: 0,
            behind: 0,
            changes: Vec::new(),
        });
    }

    let stdout = String::from_utf8_lossy(&output.stdout);
    let parsed = parse_porcelain_v2(&stdout);

    Ok(RepoGitStatus {
        rel_path: repo_ref.rel_path.clone(),
        name: repo_ref.name.clone(),
        branch: parsed.branch.or_else(|| repo_ref.branch.clone()),
        is_worktree: repo_ref.is_worktree,
        common_git_dir: repo_ref.common_git_dir.clone(),
        ahead: parsed.ahead,
        behind: parsed.behind,
        changes: parsed.changes,
    })
}

struct ParsedStatus {
    branch: Option<String>,
    ahead: u32,
    behind: u32,
    changes: Vec<GitFileChange>,
}

fn parse_porcelain_v2(stdout: &str) -> ParsedStatus {
    let mut branch = None;
    let mut ahead = 0u32;
    let mut behind = 0u32;
    let mut changes = Vec::new();

    for line in stdout.lines() {
        if let Some(rest) = line.strip_prefix("# branch.head ") {
            if rest != "(detached)" {
                branch = Some(rest.to_string());
            }
        } else if let Some(rest) = line.strip_prefix("# branch.ab ") {
            // Format: `+<ahead> -<behind>`
            let mut parts = rest.split_whitespace();
            if let Some(a) = parts.next().and_then(|s| s.strip_prefix('+')) {
                ahead = a.parse().unwrap_or(0);
            }
            if let Some(b) = parts.next().and_then(|s| s.strip_prefix('-')) {
                behind = b.parse().unwrap_or(0);
            }
        } else if let Some(rest) = line.strip_prefix("1 ") {
            // Ordinary changed entry: `1 <XY> <sub> <mH> <mI> <mW> <hH> <hI> <path>`
            let mut fields = rest.splitn(8, ' ');
            let xy = fields.next().unwrap_or("..");
            let path = fields.nth(6).unwrap_or("").to_string();
            if !path.is_empty() {
                let (staged, unstaged, status) = classify_xy(xy);
                changes.push(GitFileChange {
                    path,
                    old_path: None,
                    status,
                    staged,
                    unstaged,
                });
            }
        } else if let Some(rest) = line.strip_prefix("2 ") {
            // Renamed/copied entry: `2 <XY> <sub> <mH> <mI> <mW> <hH> <hI> <Xscore> <path>\t<origPath>`
            let mut fields = rest.splitn(9, ' ');
            let xy = fields.next().unwrap_or("..");
            let paths = fields.nth(7).unwrap_or("");
            let mut split_paths = paths.splitn(2, '\t');
            let new_path = split_paths.next().unwrap_or("").to_string();
            let old_path = split_paths.next().map(|s| s.to_string());
            if !new_path.is_empty() {
                let (staged, unstaged, _) = classify_xy(xy);
                changes.push(GitFileChange {
                    path: new_path,
                    old_path,
                    status: GitFileStatusKind::Renamed,
                    staged,
                    unstaged,
                });
            }
        } else if let Some(rest) = line.strip_prefix("u ") {
            // Unmerged / conflicted entry
            let mut fields = rest.splitn(10, ' ');
            let path = fields.nth(9).unwrap_or("").to_string();
            if !path.is_empty() {
                changes.push(GitFileChange {
                    path,
                    old_path: None,
                    status: GitFileStatusKind::Conflicted,
                    staged: false,
                    unstaged: true,
                });
            }
        } else if let Some(path) = line.strip_prefix("? ") {
            changes.push(GitFileChange {
                path: path.to_string(),
                old_path: None,
                status: GitFileStatusKind::Untracked,
                staged: false,
                unstaged: true,
            });
        }
    }

    ParsedStatus {
        branch,
        ahead,
        behind,
        changes,
    }
}

fn classify_xy(xy: &str) -> (bool, bool, GitFileStatusKind) {
    let mut chars = xy.chars();
    let x = chars.next().unwrap_or('.');
    let y = chars.next().unwrap_or('.');
    let staged = x != '.';
    let unstaged = y != '.';

    let status = match (x, y) {
        ('A', _) | (_, 'A') => GitFileStatusKind::Added,
        ('D', _) | (_, 'D') => GitFileStatusKind::Deleted,
        ('R', _) | (_, 'R') => GitFileStatusKind::Renamed,
        ('U', _) | (_, 'U') => GitFileStatusKind::Conflicted,
        _ => GitFileStatusKind::Modified,
    };
    (staged, unstaged, status)
}

/// Returns unified diff for a specific file or an entire repository inside a Project.
/// For untracked files (when `staged == false`), synthesizes a clean unified diff.
pub async fn get_repo_diff(
    project_root: &Path,
    repo_rel_path: &str,
    file_path: Option<&str>,
    staged: bool,
) -> CoreResult<GitDiffResponse> {
    let repo_dir = resolve_repo_dir(project_root, repo_rel_path)?;

    let mut cmd = Command::new("git");
    cmd.arg("-C").arg(&repo_dir).arg("diff").arg("--no-color");
    if staged {
        cmd.arg("--cached");
    }
    if let Some(file) = file_path {
        validate_rel_subpath(file)?;
        cmd.arg("--").arg(file);
    }

    let output = cmd.output().await?;
    let mut diff = String::from_utf8_lossy(&output.stdout).into_owned();

    // If diff is empty for a single unstaged file, check whether it's an untracked file
    if diff.is_empty() && !staged && let Some(file) = file_path {
        let abs = repo_dir.join(file);
        if abs.is_file() {
            let total_len = tokio::fs::metadata(&abs).await?.len();
            let f = tokio::fs::File::open(&abs).await?;
            let mut bytes = Vec::new();
            f.take((MAX_DIFF_BYTES + 1) as u64)
                .read_to_end(&mut bytes)
                .await?;
            let probe = &bytes[..bytes.len().min(8192)];
            if probe.contains(&0) {
                diff = format!("diff --git a/{file} b/{file}\nnew file\nBinary file ({total_len} bytes)\n");
            } else {
                let text = String::from_utf8_lossy(&bytes);
                let lines: Vec<&str> = text.lines().collect();
                let mut synthetic = format!(
                    "diff --git a/{file} b/{file}\nnew file mode 100644\n--- /dev/null\n+++ b/{file}\n@@ -0,0 +1,{} @@\n",
                    lines.len()
                );
                for l in lines {
                    synthetic.push('+');
                    synthetic.push_str(l);
                    synthetic.push('\n');
                }
                diff = synthetic;
            }
        }
    }

    truncate_diff(&mut diff, MAX_DIFF_BYTES);

    Ok(GitDiffResponse {
        repo_rel_path: repo_rel_path.to_string(),
        file_path: file_path.map(|s| s.to_string()),
        staged,
        diff,
    })
}

fn truncate_diff(diff: &mut String, max_bytes: usize) {
    if diff.len() > max_bytes {
        let mut end = max_bytes;
        while end > 0 && !diff.is_char_boundary(end) {
            end -= 1;
        }
        diff.truncate(end);
        diff.push_str("\n... [diff truncated at 512 KiB]\n");
    }
}

fn resolve_repo_dir(project_root: &Path, repo_rel_path: &str) -> CoreResult<PathBuf> {
    let trimmed = repo_rel_path.trim();
    if trimmed.is_empty() || trimmed == "." {
        return Ok(project_root.to_path_buf());
    }
    validate_rel_subpath(trimmed)?;
    Ok(project_root.join(trimmed))
}

fn validate_rel_subpath(rel: &str) -> CoreResult<()> {
    for c in Path::new(rel).components() {
        match c {
            Component::CurDir | Component::Normal(_) => {}
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                return Err(CoreError::PathEscape(rel.to_string()));
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::process::Command as StdCommand;
    use tempfile::tempdir;

    #[test]
    fn parses_porcelain_v2_entries() {
        let sample = "\
# branch.oid 1234567
# branch.head feat/pty
# branch.upstream origin/feat/pty
# branch.ab +2 -1
1 .M N... 100644 100644 100644 abc def src/main.rs
1 A. N... 000000 100644 100644 000 def src/new.rs
? notes.md
";
        let parsed = parse_porcelain_v2(sample);
        assert_eq!(parsed.branch.as_deref(), Some("feat/pty"));
        assert_eq!(parsed.ahead, 2);
        assert_eq!(parsed.behind, 1);
        assert_eq!(parsed.changes.len(), 3);
        assert_eq!(parsed.changes[0].status, GitFileStatusKind::Modified);
        assert!(!parsed.changes[0].staged);
        assert!(parsed.changes[0].unstaged);
        assert_eq!(parsed.changes[1].status, GitFileStatusKind::Added);
        assert!(parsed.changes[1].staged);
        assert_eq!(parsed.changes[2].status, GitFileStatusKind::Untracked);
    }

    #[tokio::test]
    async fn collects_live_status_and_diff_for_repo() {
        let dir = tempdir().unwrap();
        let status = StdCommand::new("git")
            .args(["init", "-b", "main"])
            .current_dir(dir.path())
            .output()
            .unwrap();
        assert!(status.status.success());

        StdCommand::new("git")
            .args(["config", "user.email", "test@harbor.dev"])
            .current_dir(dir.path())
            .output()
            .unwrap();
        StdCommand::new("git")
            .args(["config", "user.name", "Harbor Test"])
            .current_dir(dir.path())
            .output()
            .unwrap();

        std::fs::write(dir.path().join("hello.txt"), "line1\nline2\n").unwrap();
        StdCommand::new("git")
            .args(["add", "hello.txt"])
            .current_dir(dir.path())
            .output()
            .unwrap();
        StdCommand::new("git")
            .args(["commit", "-m", "init"])
            .current_dir(dir.path())
            .output()
            .unwrap();

        // Modify tracked file and create untracked file
        std::fs::write(dir.path().join("hello.txt"), "line1\nline2-edited\n").unwrap();
        std::fs::write(dir.path().join("fresh.txt"), "brand new\n").unwrap();

        let (_, repos) = crate::discovery::discover_project_repos(dir.path()).unwrap();
        let statuses = collect_project_git_status(dir.path(), &repos).await.unwrap();
        assert_eq!(statuses.len(), 1);
        assert_eq!(statuses[0].branch.as_deref(), Some("main"));
        assert_eq!(statuses[0].changes.len(), 2);

        let diff = get_repo_diff(dir.path(), ".", Some("hello.txt"), false)
            .await
            .unwrap();
        assert!(diff.diff.contains("-line2"));
        assert!(diff.diff.contains("+line2-edited"));

        let untracked_diff = get_repo_diff(dir.path(), ".", Some("fresh.txt"), false)
            .await
            .unwrap();
        assert!(untracked_diff.diff.contains("+brand new"));
    }

    #[test]
    fn truncates_multibyte_diff_on_char_boundary() {
        let mut s = "abc中文测试".to_string();
        // '中' starts at byte 3 (3 bytes), so limit 4 lands inside '中'
        truncate_diff(&mut s, 4);
        assert!(s.starts_with("abc\n... [diff truncated"));
    }
}
