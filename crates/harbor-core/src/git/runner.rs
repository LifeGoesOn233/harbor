use std::path::{Component, Path, PathBuf};
use std::process::{Output, Stdio};
use std::time::Duration;

use tokio::io::AsyncReadExt;
use tokio::process::Command;

use crate::path::ensure_within_root;
use crate::{CoreError, CoreResult};

pub(super) const MAX_DIFF_BYTES: usize = 512 * 1024;
pub(super) const MAX_STRUCTURED_DIFF_FILES: usize = 40;
pub(super) const MAX_STRUCTURED_FILE_BYTES: usize = 256 * 1024;
pub(super) const DEFAULT_GIT_TIMEOUT: Duration = Duration::from_secs(30);
pub(super) const SYNC_GIT_TIMEOUT: Duration = Duration::from_secs(120);

pub(super) fn git_cmd(repo_dir: &Path) -> Command {
    let mut cmd = Command::new("git");
    cmd.arg("-C")
        .arg(repo_dir)
        .args(["-c", "core.quotepath=false"])
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("LC_ALL", "C")
        .kill_on_drop(true);
    cmd
}

pub(super) async fn run_git_output(mut cmd: Command, timeout: Duration) -> CoreResult<Output> {
    tokio::time::timeout(timeout, cmd.output())
        .await
        .map_err(|_| {
            CoreError::Git(format!(
                "git command timed out after {}s",
                timeout.as_secs()
            ))
        })?
        .map_err(CoreError::Io)
}

/// Runs a git command whose stdout is bounded to `max_bytes`, terminating the child early if
/// output exceeds `max_bytes` or `timeout` elapses so huge patches cannot exhaust memory.
pub(super) async fn run_git_capped(
    mut cmd: Command,
    max_bytes: usize,
    timeout: Duration,
) -> CoreResult<(bool, Vec<u8>, Vec<u8>, bool)> {
    cmd.stdout(Stdio::piped()).stderr(Stdio::piped());
    let mut child = cmd.spawn()?;
    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| CoreError::Git("failed to capture git stdout".into()))?;
    let stderr = child
        .stderr
        .take()
        .ok_or_else(|| CoreError::Git("failed to capture git stderr".into()))?;

    let err_task = tokio::spawn(async move {
        let mut err_reader = stderr.take(64 * 1024);
        let mut err_buf = Vec::new();
        let _ = err_reader.read_to_end(&mut err_buf).await;
        err_buf
    });

    let read_fut = async {
        let mut out_buf = Vec::new();
        {
            let mut out_reader = stdout.take((max_bytes + 1) as u64);
            out_reader.read_to_end(&mut out_buf).await?;
        }
        let truncated = out_buf.len() > max_bytes;
        if truncated {
            out_buf.truncate(max_bytes);
            let _ = child.kill().await;
        }
        let status = child.wait().await?;
        let err_buf = tokio::time::timeout(Duration::from_millis(200), err_task)
            .await
            .ok()
            .and_then(|r| r.ok())
            .unwrap_or_default();
        CoreResult::Ok((status.success(), out_buf, err_buf, truncated))
    };

    match tokio::time::timeout(timeout, read_fut).await {
        Ok(res) => res,
        Err(_) => {
            let _ = child.kill().await;
            Err(CoreError::Git(format!(
                "git command timed out after {}s",
                timeout.as_secs()
            )))
        }
    }
}

pub(super) fn format_git_stderr(stdout: &[u8], stderr: &[u8]) -> String {
    let err = String::from_utf8_lossy(stderr).trim().to_string();
    if !err.is_empty() {
        return err;
    }
    let out = String::from_utf8_lossy(stdout).trim().to_string();
    if !out.is_empty() {
        return out;
    }
    "git command failed".into()
}

pub(super) fn validate_commit_hash(hash: &str) -> CoreResult<&str> {
    let trimmed = hash.trim();
    if !(4..=40).contains(&trimmed.len()) || !trimmed.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(CoreError::InvalidPath(format!(
            "invalid commit hash '{hash}'"
        )));
    }
    Ok(trimmed)
}

pub(super) fn validate_branch_name(name: &str) -> CoreResult<&str> {
    let trimmed = name.trim();
    if trimmed.is_empty()
        || trimmed.len() > 200
        || trimmed == "@"
        || trimmed.starts_with('-')
        || trimmed.starts_with('/')
        || trimmed.ends_with('/')
        || trimmed.ends_with('.')
        || trimmed.ends_with(".lock")
        || trimmed.contains("..")
        || trimmed.contains("@{")
        || trimmed.contains("//")
        || trimmed.contains("/.")
        || trimmed.chars().any(|c| {
            c.is_whitespace()
                || c.is_control()
                || matches!(c, '~' | '^' | ':' | '\\' | '?' | '*' | '[')
        })
    {
        return Err(CoreError::InvalidPath(format!(
            "invalid branch name '{name}'"
        )));
    }
    Ok(trimmed)
}

pub(super) fn resolve_repo_dir(project_root: &Path, repo_rel_path: &str) -> CoreResult<PathBuf> {
    let trimmed = repo_rel_path.trim();
    if trimmed.is_empty() || trimmed == "." {
        return ensure_within_root(project_root, project_root);
    }
    validate_rel_subpath(trimmed)?;
    ensure_within_root(project_root, &project_root.join(trimmed))
}

pub(super) fn validate_rel_subpath(rel: &str) -> CoreResult<()> {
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

pub(super) fn truncate_diff(diff: &mut String, max_bytes: usize) {
    if diff.len() > max_bytes {
        let mut end = max_bytes;
        while end > 0 && !diff.is_char_boundary(end) {
            end -= 1;
        }
        diff.truncate(end);
        diff.push_str("\n... [diff truncated at 512 KiB]\n");
    }
}

pub(super) fn append_truncation_marker(diff: &mut String) {
    if !diff.ends_with('\n') {
        diff.push('\n');
    }
    diff.push_str("... [diff truncated at 512 KiB]\n");
}
