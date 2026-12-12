use std::path::Path;

use harbor_protocol::{GitActionResponse, GitSyncAction};

use super::runner::{
    DEFAULT_GIT_TIMEOUT, SYNC_GIT_TIMEOUT, format_git_stderr, git_cmd, resolve_repo_dir,
    run_git_output, validate_branch_name, validate_rel_subpath,
};
use crate::path::remove_safe_untracked_entry;
use crate::{CoreError, CoreResult};

/// Stages either specific relative paths or all changes when `paths` is empty.
pub async fn stage_repo_paths(
    project_root: &Path,
    repo_rel_path: &str,
    paths: &[String],
) -> CoreResult<GitActionResponse> {
    let repo_dir = resolve_repo_dir(project_root, repo_rel_path)?;
    let mut cmd = git_cmd(&repo_dir);
    if paths.is_empty() {
        cmd.args(["add", "-A"]);
    } else {
        for p in paths {
            validate_rel_subpath(p)?;
        }
        cmd.args(["add", "--"]);
        for p in paths {
            cmd.arg(p);
        }
    }

    let output = run_git_output(cmd, DEFAULT_GIT_TIMEOUT).await?;
    if !output.status.success() {
        return Err(CoreError::Git(format_git_stderr(
            &output.stdout,
            &output.stderr,
        )));
    }

    let summary = if paths.is_empty() {
        "Staged all changes".to_string()
    } else if paths.len() == 1 {
        format!("Staged {}", paths[0])
    } else {
        format!("Staged {} files", paths.len())
    };
    Ok(GitActionResponse {
        repo_rel_path: repo_rel_path.to_string(),
        summary,
        output: String::from_utf8_lossy(&output.stdout).trim().to_string(),
    })
}

/// Unstages either specific relative paths or all staged changes (including unborn HEAD).
pub async fn unstage_repo_paths(
    project_root: &Path,
    repo_rel_path: &str,
    paths: &[String],
) -> CoreResult<GitActionResponse> {
    let repo_dir = resolve_repo_dir(project_root, repo_rel_path)?;
    for p in paths {
        validate_rel_subpath(p)?;
    }

    let mut head_cmd = git_cmd(&repo_dir);
    head_cmd.args(["rev-parse", "--verify", "HEAD"]);
    let has_head = run_git_output(head_cmd, DEFAULT_GIT_TIMEOUT)
        .await?
        .status
        .success();

    let mut cmd = git_cmd(&repo_dir);
    if has_head {
        cmd.args(["reset", "-q", "HEAD"]);
        if !paths.is_empty() {
            cmd.arg("--");
            for p in paths {
                cmd.arg(p);
            }
        }
    } else {
        cmd.args(["rm", "--cached", "-r", "-f"]);
        if paths.is_empty() {
            cmd.arg(".");
        } else {
            cmd.arg("--");
            for p in paths {
                cmd.arg(p);
            }
        }
    }

    let output = run_git_output(cmd, DEFAULT_GIT_TIMEOUT).await?;
    if !output.status.success() {
        return Err(CoreError::Git(format_git_stderr(
            &output.stdout,
            &output.stderr,
        )));
    }

    let summary = if paths.is_empty() {
        "Unstaged all changes".to_string()
    } else if paths.len() == 1 {
        format!("Unstaged {}", paths[0])
    } else {
        format!("Unstaged {} files", paths.len())
    };
    Ok(GitActionResponse {
        repo_rel_path: repo_rel_path.to_string(),
        summary,
        output: String::from_utf8_lossy(&output.stdout).trim().to_string(),
    })
}

/// Discards working tree modifications for a tracked file or removes a verified untracked path.
pub async fn discard_repo_file(
    project_root: &Path,
    repo_rel_path: &str,
    file_path: &str,
    untracked: bool,
) -> CoreResult<GitActionResponse> {
    let repo_dir = resolve_repo_dir(project_root, repo_rel_path)?;
    let trimmed = file_path.trim();
    if trimmed.is_empty()
        || trimmed == "."
        || trimmed == ".git"
        || trimmed.starts_with(".git/")
        || trimmed.starts_with(".git\\")
    {
        return Err(CoreError::PathEscape(file_path.to_string()));
    }
    validate_rel_subpath(trimmed)?;

    if untracked {
        // Verify via git ls-files that `trimmed` is actually an untracked non-ignored path.
        let mut check_cmd = git_cmd(&repo_dir);
        check_cmd.args([
            "ls-files",
            "--others",
            "--exclude-standard",
            "-z",
            "--",
            trimmed,
        ]);
        let check_out = run_git_output(check_cmd, DEFAULT_GIT_TIMEOUT).await?;
        if !check_out.status.success() {
            return Err(CoreError::Git(format_git_stderr(
                &check_out.stdout,
                &check_out.stderr,
            )));
        }
        let norm_trimmed = trimmed.trim_start_matches("./").trim_end_matches('/');
        let is_untracked = check_out
            .stdout
            .split(|&b| b == 0)
            .filter(|s| !s.is_empty())
            .any(|entry| {
                let p = String::from_utf8_lossy(entry);
                p == norm_trimmed || p.starts_with(&format!("{norm_trimmed}/"))
            });
        if !is_untracked {
            return Err(CoreError::Git(format!(
                "Path '{trimmed}' is not an untracked file"
            )));
        }

        let dir_owned = repo_dir.clone();
        let path_owned = trimmed.to_string();
        tokio::task::spawn_blocking(move || remove_safe_untracked_entry(&dir_owned, &path_owned))
            .await
            .map_err(std::io::Error::other)??;
    } else {
        let mut cmd = git_cmd(&repo_dir);
        cmd.args(["checkout", "--", trimmed]);
        let output = run_git_output(cmd, DEFAULT_GIT_TIMEOUT).await?;
        if !output.status.success() {
            return Err(CoreError::Git(format_git_stderr(
                &output.stdout,
                &output.stderr,
            )));
        }
    }

    Ok(GitActionResponse {
        repo_rel_path: repo_rel_path.to_string(),
        summary: format!("Discarded {trimmed}"),
        output: String::new(),
    })
}

/// Commits staged changes (or stages all first when `stage_all == true`) with `message`.
pub async fn commit_repo(
    project_root: &Path,
    repo_rel_path: &str,
    message: &str,
    stage_all: bool,
) -> CoreResult<GitActionResponse> {
    let trimmed_msg = message.trim();
    if trimmed_msg.is_empty() {
        return Err(CoreError::Git("Commit message cannot be empty".into()));
    }
    let repo_dir = resolve_repo_dir(project_root, repo_rel_path)?;

    if stage_all {
        let mut add_cmd = git_cmd(&repo_dir);
        add_cmd.args(["add", "-A"]);
        let add_out = run_git_output(add_cmd, DEFAULT_GIT_TIMEOUT).await?;
        if !add_out.status.success() {
            return Err(CoreError::Git(format_git_stderr(
                &add_out.stdout,
                &add_out.stderr,
            )));
        }
    }

    let mut commit_cmd = git_cmd(&repo_dir);
    commit_cmd.args(["commit", "-m", trimmed_msg]);
    let output = run_git_output(commit_cmd, DEFAULT_GIT_TIMEOUT).await?;
    if !output.status.success() {
        return Err(CoreError::Git(format_git_stderr(
            &output.stdout,
            &output.stderr,
        )));
    }

    let raw_out = String::from_utf8_lossy(&output.stdout).trim().to_string();
    let first_line = raw_out
        .lines()
        .next()
        .unwrap_or("Committed changes")
        .trim()
        .to_string();
    Ok(GitActionResponse {
        repo_rel_path: repo_rel_path.to_string(),
        summary: first_line,
        output: raw_out,
    })
}

/// Switches to an existing branch or creates a new branch (`create == true`).
pub async fn checkout_repo_branch(
    project_root: &Path,
    repo_rel_path: &str,
    branch: &str,
    create: bool,
) -> CoreResult<GitActionResponse> {
    let repo_dir = resolve_repo_dir(project_root, repo_rel_path)?;
    let branch = validate_branch_name(branch)?;

    let mut cmd = git_cmd(&repo_dir);
    cmd.arg("checkout");
    if create {
        cmd.arg("-b");
    }
    cmd.arg(branch);

    let output = run_git_output(cmd, DEFAULT_GIT_TIMEOUT).await?;
    if !output.status.success() {
        return Err(CoreError::Git(format_git_stderr(
            &output.stdout,
            &output.stderr,
        )));
    }

    let combined = {
        let out = String::from_utf8_lossy(&output.stdout).trim().to_string();
        if out.is_empty() {
            String::from_utf8_lossy(&output.stderr).trim().to_string()
        } else {
            out
        }
    };

    Ok(GitActionResponse {
        repo_rel_path: repo_rel_path.to_string(),
        summary: if create {
            format!("Created & switched to {branch}")
        } else {
            format!("Switched to {branch}")
        },
        output: combined,
    })
}

/// Runs Fetch (`fetch --prune`), Pull (`pull --ff-only`), or Push (with upstream fallback).
pub async fn sync_repo(
    project_root: &Path,
    repo_rel_path: &str,
    action: GitSyncAction,
) -> CoreResult<GitActionResponse> {
    let repo_dir = resolve_repo_dir(project_root, repo_rel_path)?;

    let output = match action {
        GitSyncAction::Fetch => {
            let mut cmd = git_cmd(&repo_dir);
            cmd.args(["fetch", "--prune"]);
            run_git_output(cmd, SYNC_GIT_TIMEOUT).await?
        }
        GitSyncAction::Pull => {
            let mut cmd = git_cmd(&repo_dir);
            cmd.args(["pull", "--ff-only"]);
            run_git_output(cmd, SYNC_GIT_TIMEOUT).await?
        }
        GitSyncAction::Push => {
            let mut push_cmd = git_cmd(&repo_dir);
            push_cmd.arg("push");
            let first = run_git_output(push_cmd, SYNC_GIT_TIMEOUT).await?;
            if first.status.success() {
                first
            } else {
                let err = String::from_utf8_lossy(&first.stderr);
                let mut sym_cmd = git_cmd(&repo_dir);
                sym_cmd.args(["symbolic-ref", "--short", "HEAD"]);
                let head_ref = run_git_output(sym_cmd, DEFAULT_GIT_TIMEOUT).await?;
                let on_named_branch = head_ref.status.success()
                    && !String::from_utf8_lossy(&head_ref.stdout).trim().is_empty();
                if on_named_branch
                    && (err.contains("has no upstream branch") || err.contains("no upstream"))
                {
                    let mut up_cmd = git_cmd(&repo_dir);
                    up_cmd.args(["push", "-u", "origin", "HEAD"]);
                    run_git_output(up_cmd, SYNC_GIT_TIMEOUT).await?
                } else {
                    first
                }
            }
        }
    };

    if !output.status.success() {
        return Err(CoreError::Git(format_git_stderr(
            &output.stdout,
            &output.stderr,
        )));
    }

    let raw = {
        let out = String::from_utf8_lossy(&output.stdout).trim().to_string();
        let err = String::from_utf8_lossy(&output.stderr).trim().to_string();
        match (out.is_empty(), err.is_empty()) {
            (false, true) => out,
            (true, false) => err,
            (false, false) => format!("{out}\n{err}"),
            (true, true) => String::new(),
        }
    };
    let label = match action {
        GitSyncAction::Fetch => "Fetched remotes",
        GitSyncAction::Pull => {
            if raw.contains("Already up to date") {
                "Already up to date"
            } else {
                "Pulled latest commits"
            }
        }
        GitSyncAction::Push => "Pushed to remote",
    };

    Ok(GitActionResponse {
        repo_rel_path: repo_rel_path.to_string(),
        summary: label.to_string(),
        output: raw,
    })
}
