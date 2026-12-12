use std::path::Path;

use harbor_protocol::{
    GitBranchEntry, GitBranchesResponse, GitCommitEntry, GitFileChange, GitFileStatusKind,
    GitLogResponse, GitRepoRef, RepoGitStatus,
};

use super::runner::{
    DEFAULT_GIT_TIMEOUT, format_git_stderr, git_cmd, resolve_repo_dir, run_git_output,
};
use crate::{CoreError, CoreResult};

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
    let mut cmd = git_cmd(repo_dir);
    cmd.args(["status", "--porcelain=v2", "--branch", "-uall"]);
    let output = run_git_output(cmd, DEFAULT_GIT_TIMEOUT).await?;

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

pub(super) struct ParsedStatus {
    pub branch: Option<String>,
    pub ahead: u32,
    pub behind: u32,
    pub changes: Vec<GitFileChange>,
}

pub(super) fn parse_porcelain_v2(stdout: &str) -> ParsedStatus {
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
            let mut parts = rest.split_whitespace();
            if let Some(a) = parts.next().and_then(|s| s.strip_prefix('+')) {
                ahead = a.parse().unwrap_or(0);
            }
            if let Some(b) = parts.next().and_then(|s| s.strip_prefix('-')) {
                behind = b.parse().unwrap_or(0);
            }
        } else if let Some(rest) = line.strip_prefix("1 ") {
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

/// Returns recent commits for a repository (`limit` clamped to `1..=50`).
pub async fn get_repo_log(
    project_root: &Path,
    repo_rel_path: &str,
    limit: usize,
) -> CoreResult<GitLogResponse> {
    let repo_dir = resolve_repo_dir(project_root, repo_rel_path)?;
    let count = limit.clamp(1, 50);
    let mut cmd = git_cmd(&repo_dir);
    cmd.args([
        "log",
        "-n",
        &count.to_string(),
        "--format=%H%x1f%h%x1f%an%x1f%ar%x1f%s",
    ]);
    let output = run_git_output(cmd, DEFAULT_GIT_TIMEOUT).await?;

    if !output.status.success() {
        let err = String::from_utf8_lossy(&output.stderr);
        if err.contains("does not have any commits yet") || err.contains("unborn") {
            return Ok(GitLogResponse {
                repo_rel_path: repo_rel_path.to_string(),
                commits: Vec::new(),
            });
        }
        return Err(CoreError::Git(format_git_stderr(
            &output.stdout,
            &output.stderr,
        )));
    }

    let stdout = String::from_utf8_lossy(&output.stdout);
    let mut commits = Vec::new();
    for line in stdout.lines() {
        let mut parts = line.splitn(5, '\x1f');
        let Some(hash) = parts.next() else { continue };
        let Some(short_hash) = parts.next() else {
            continue;
        };
        let Some(author) = parts.next() else { continue };
        let Some(relative_time) = parts.next() else {
            continue;
        };
        let subject = parts.next().unwrap_or("");
        if !hash.is_empty() {
            commits.push(GitCommitEntry {
                hash: hash.to_string(),
                short_hash: short_hash.to_string(),
                author: author.to_string(),
                relative_time: relative_time.to_string(),
                subject: subject.to_string(),
            });
        }
    }

    Ok(GitLogResponse {
        repo_rel_path: repo_rel_path.to_string(),
        commits,
    })
}

/// Lists local branches (`refs/heads`) sorted by most recent commit.
pub async fn list_repo_branches(
    project_root: &Path,
    repo_rel_path: &str,
) -> CoreResult<GitBranchesResponse> {
    let repo_dir = resolve_repo_dir(project_root, repo_rel_path)?;
    let mut cmd = git_cmd(&repo_dir);
    cmd.args([
        "for-each-ref",
        "--sort=-committerdate",
        "--format=%(HEAD)%1f%(refname:short)%1f%(upstream:short)%1f%(objectname:short)%1f%(subject)",
        "refs/heads",
    ]);
    let output = run_git_output(cmd, DEFAULT_GIT_TIMEOUT).await?;

    if !output.status.success() {
        return Err(CoreError::Git(format_git_stderr(
            &output.stdout,
            &output.stderr,
        )));
    }

    let stdout = String::from_utf8_lossy(&output.stdout);
    let mut current: Option<String> = None;
    let mut branches = Vec::new();
    for line in stdout.lines() {
        let mut parts = line.splitn(5, '\x1f');
        let head_mark = parts.next().unwrap_or("");
        let name = parts.next().unwrap_or("").trim();
        let upstream = parts.next().unwrap_or("").trim();
        let commit_short = parts.next().unwrap_or("").trim();
        let subject = parts.next().unwrap_or("").trim();
        if name.is_empty() {
            continue;
        }
        let is_current = head_mark.trim() == "*";
        if is_current {
            current = Some(name.to_string());
        }
        branches.push(GitBranchEntry {
            name: name.to_string(),
            current: is_current,
            upstream: (!upstream.is_empty()).then(|| upstream.to_string()),
            commit_short: (!commit_short.is_empty()).then(|| commit_short.to_string()),
            subject: (!subject.is_empty()).then(|| subject.to_string()),
        });
    }

    let mut detached = false;
    if current.is_none() {
        let mut head_cmd = git_cmd(&repo_dir);
        head_cmd.args(["rev-parse", "--short", "HEAD"]);
        let head_out = run_git_output(head_cmd, DEFAULT_GIT_TIMEOUT).await?;
        if head_out.status.success() {
            let sha = String::from_utf8_lossy(&head_out.stdout).trim().to_string();
            if !sha.is_empty() {
                current = Some(sha);
                detached = true;
            }
        }
    }

    Ok(GitBranchesResponse {
        repo_rel_path: repo_rel_path.to_string(),
        current,
        detached,
        branches,
    })
}
