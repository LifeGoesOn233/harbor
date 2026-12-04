use std::collections::{BTreeSet, HashMap};
use std::path::{Component, Path, PathBuf};

use harbor_protocol::{
    GitActionResponse, GitBranchEntry, GitBranchesResponse, GitCommitEntry, GitDiffResponse,
    GitFileChange, GitFileDiffEntry, GitFileLineChangesResponse, GitFileStatusKind,
    GitLogResponse, GitRepoRef, GitStructuredDiffResponse, GitSyncAction, RepoGitStatus,
};
use tokio::io::AsyncReadExt;
use tokio::process::Command;

use crate::{CoreError, CoreResult};

const MAX_DIFF_BYTES: usize = 512 * 1024;
const MAX_STRUCTURED_DIFF_FILES: usize = 40;
const MAX_STRUCTURED_FILE_BYTES: usize = 256 * 1024;
const EMPTY_TREE_OID: &str = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

fn git_cmd(repo_dir: &Path) -> Command {
    let mut cmd = Command::new("git");
    cmd.arg("-C")
        .arg(repo_dir)
        .args(["-c", "core.quotepath=false"])
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("LC_ALL", "C");
    cmd
}

fn format_git_stderr(stdout: &[u8], stderr: &[u8]) -> String {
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

fn validate_commit_hash(hash: &str) -> CoreResult<&str> {
    let trimmed = hash.trim();
    if !(4..=40).contains(&trimmed.len()) || !trimmed.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(CoreError::InvalidPath(format!(
            "invalid commit hash '{hash}'"
        )));
    }
    Ok(trimmed)
}

fn validate_branch_name(name: &str) -> CoreResult<&str> {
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
    let output = git_cmd(repo_dir)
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

    let mut cmd = git_cmd(&repo_dir);
    cmd.arg("diff").arg("--no-color");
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
        commit: None,
        diff,
    })
}

/// Returns recent commits for a repository (`limit` clamped to `1..=50`).
pub async fn get_repo_log(
    project_root: &Path,
    repo_rel_path: &str,
    limit: usize,
) -> CoreResult<GitLogResponse> {
    let repo_dir = resolve_repo_dir(project_root, repo_rel_path)?;
    let count = limit.clamp(1, 50);
    let output = git_cmd(&repo_dir)
        .args([
            "log",
            "-n",
            &count.to_string(),
            "--format=%H%x1f%h%x1f%an%x1f%ar%x1f%s",
        ])
        .output()
        .await?;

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

/// Returns the full unified patch (`git show`) for a specific commit hash.
pub async fn get_commit_diff(
    project_root: &Path,
    repo_rel_path: &str,
    commit_hash: &str,
) -> CoreResult<GitDiffResponse> {
    let repo_dir = resolve_repo_dir(project_root, repo_rel_path)?;
    let hash = validate_commit_hash(commit_hash)?;
    let output = git_cmd(&repo_dir)
        .args(["show", "--no-color", "--stat", "--patch", hash])
        .output()
        .await?;

    if !output.status.success() {
        return Err(CoreError::Git(format_git_stderr(
            &output.stdout,
            &output.stderr,
        )));
    }

    let mut diff = String::from_utf8_lossy(&output.stdout).into_owned();
    truncate_diff(&mut diff, MAX_DIFF_BYTES);

    Ok(GitDiffResponse {
        repo_rel_path: repo_rel_path.to_string(),
        file_path: None,
        staged: false,
        commit: Some(hash.to_string()),
        diff,
    })
}

fn parse_status_kind_letter(code: &str) -> GitFileStatusKind {
    match code.chars().next().unwrap_or('M') {
        'A' => GitFileStatusKind::Added,
        'D' => GitFileStatusKind::Deleted,
        'R' | 'C' => GitFileStatusKind::Renamed,
        'U' => GitFileStatusKind::Conflicted,
        _ => GitFileStatusKind::Modified,
    }
}

fn parse_name_status_z(bytes: &[u8]) -> Vec<(GitFileStatusKind, Option<String>, String)> {
    let parts: Vec<&[u8]> = bytes.split(|&b| b == 0).collect();
    let mut out = Vec::new();
    let mut i = 0;
    while i < parts.len() {
        if parts[i].is_empty() {
            i += 1;
            continue;
        }
        let code = String::from_utf8_lossy(parts[i]);
        let ch = code.chars().next().unwrap_or('M');
        if (ch == 'R' || ch == 'C') && i + 2 < parts.len() {
            let old_p = String::from_utf8_lossy(parts[i + 1]).into_owned();
            let new_p = String::from_utf8_lossy(parts[i + 2]).into_owned();
            if !new_p.is_empty() {
                out.push((parse_status_kind_letter(&code), Some(old_p), new_p));
            }
            i += 3;
        } else if i + 1 < parts.len() {
            let p = String::from_utf8_lossy(parts[i + 1]).into_owned();
            if !p.is_empty() {
                out.push((parse_status_kind_letter(&code), None, p));
            }
            i += 2;
        } else {
            break;
        }
    }
    out
}

fn parse_numstat_z(bytes: &[u8]) -> HashMap<String, (u32, u32)> {
    let parts: Vec<&[u8]> = bytes.split(|&b| b == 0).collect();
    let mut map = HashMap::new();
    let mut i = 0;
    while i < parts.len() {
        if parts[i].is_empty() {
            i += 1;
            continue;
        }
        let rec = String::from_utf8_lossy(parts[i]);
        let mut fields = rec.splitn(3, '\t');
        let add_s = fields.next().unwrap_or("0");
        let del_s = fields.next().unwrap_or("0");
        let path_s = fields.next().unwrap_or("");
        let adds = add_s.parse::<u32>().unwrap_or(0);
        let dels = del_s.parse::<u32>().unwrap_or(0);
        if path_s.is_empty() && i + 2 < parts.len() {
            let new_p = String::from_utf8_lossy(parts[i + 2]).into_owned();
            if !new_p.is_empty() {
                map.insert(new_p, (adds, dels));
            }
            i += 3;
        } else {
            if !path_s.is_empty() {
                map.insert(path_s.to_string(), (adds, dels));
            }
            i += 1;
        }
    }
    map
}

fn bytes_to_capped_text(bytes: &[u8]) -> (String, bool, bool) {
    if bytes.is_empty() {
        return (String::new(), false, false);
    }
    let probe = &bytes[..bytes.len().min(8192)];
    if probe.contains(&0) {
        return (String::new(), true, false);
    }
    let truncated = bytes.len() > MAX_STRUCTURED_FILE_BYTES;
    let slice = if truncated {
        &bytes[..MAX_STRUCTURED_FILE_BYTES]
    } else {
        bytes
    };
    let text = match std::str::from_utf8(slice) {
        Ok(s) => s.to_string(),
        Err(err) if truncated => {
            // Trim partial UTF-8 sequence at the cap boundary cleanly
            String::from_utf8_lossy(&slice[..err.valid_up_to()]).into_owned()
        }
        Err(_) => String::from_utf8_lossy(slice).into_owned(),
    };
    (text, false, truncated)
}

async fn read_git_object_bytes(repo_dir: &Path, spec: &str) -> Vec<u8> {
    let Ok(output) = git_cmd(repo_dir).args(["show", spec]).output().await else {
        return Vec::new();
    };
    if !output.status.success() {
        return Vec::new();
    }
    output.stdout
}

async fn read_worktree_bytes(path: &Path) -> Vec<u8> {
    let Ok(f) = tokio::fs::File::open(path).await else {
        return Vec::new();
    };
    let mut bytes = Vec::new();
    let _ = f
        .take((MAX_STRUCTURED_FILE_BYTES + 1) as u64)
        .read_to_end(&mut bytes)
        .await;
    bytes
}

type NameStatusItem = (GitFileStatusKind, Option<String>, String);

struct StructuredDiffSource {
    old_rev: Option<String>,
    new_rev: Option<String>,
    entries: Vec<NameStatusItem>,
    numstats: HashMap<String, (u32, u32)>,
}

/// Returns structured per-file before/after text for Zed/VS Code-style diff rendering.
pub async fn get_structured_diff(
    project_root: &Path,
    repo_rel_path: &str,
    file_path: Option<&str>,
    staged: bool,
    commit_hash: Option<&str>,
) -> CoreResult<GitStructuredDiffResponse> {
    let repo_dir = resolve_repo_dir(project_root, repo_rel_path)?;
    if let Some(f) = file_path {
        validate_rel_subpath(f)?;
    }

    let mut commit_subject: Option<String> = None;
    let mut commit_author: Option<String> = None;
    let mut commit_date: Option<String> = None;

    let StructuredDiffSource {
        old_rev,
        new_rev,
        entries: raw_entries,
        numstats,
    } = if let Some(raw_commit) = commit_hash {
        let hash = validate_commit_hash(raw_commit)?;
        let meta_out = git_cmd(&repo_dir)
            .args(["show", "-s", "--format=%s%x1f%an%x1f%ar", hash])
            .output()
            .await?;
        if !meta_out.status.success() {
            return Err(CoreError::Git(format_git_stderr(
                &meta_out.stdout,
                &meta_out.stderr,
            )));
        }
        let meta_str = String::from_utf8_lossy(&meta_out.stdout);
        let meta_line = meta_str.lines().next().unwrap_or("");
        let mut mp = meta_line.splitn(3, '\x1f');
        commit_subject = mp
            .next()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        commit_author = mp
            .next()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        commit_date = mp
            .next()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());

        let has_parent = git_cmd(&repo_dir)
            .args(["rev-parse", "--verify", &format!("{hash}^")])
            .output()
            .await?
            .status
            .success();
        let parent_ref = if has_parent {
            format!("{hash}^")
        } else {
            EMPTY_TREE_OID.to_string()
        };

        let mut ns_cmd = git_cmd(&repo_dir);
        ns_cmd.args(["diff-tree", "--no-commit-id", "-r", "--root", "-M", "--name-status", "-z", hash]);
        if let Some(f) = file_path {
            ns_cmd.arg("--").arg(f);
        }
        let ns_out = ns_cmd.output().await?;

        let mut num_cmd = git_cmd(&repo_dir);
        num_cmd.args(["diff-tree", "--no-commit-id", "-r", "--root", "-M", "--numstat", "-z", hash]);
        if let Some(f) = file_path {
            num_cmd.arg("--").arg(f);
        }
        let num_out = num_cmd.output().await?;

        StructuredDiffSource {
            old_rev: Some(parent_ref),
            new_rev: Some(hash.to_string()),
            entries: parse_name_status_z(&ns_out.stdout),
            numstats: parse_numstat_z(&num_out.stdout),
        }
    } else if staged {
        let has_head = git_cmd(&repo_dir)
            .args(["rev-parse", "--verify", "HEAD"])
            .output()
            .await?
            .status
            .success();
        let mut ns_cmd = git_cmd(&repo_dir);
        ns_cmd.args(["diff", "--cached", "-M", "--name-status", "-z"]);
        if let Some(f) = file_path {
            ns_cmd.arg("--").arg(f);
        }
        let ns_out = ns_cmd.output().await?;

        let mut num_cmd = git_cmd(&repo_dir);
        num_cmd.args(["diff", "--cached", "-M", "--numstat", "-z"]);
        if let Some(f) = file_path {
            num_cmd.arg("--").arg(f);
        }
        let num_out = num_cmd.output().await?;

        StructuredDiffSource {
            old_rev: has_head.then(|| "HEAD".to_string()),
            new_rev: Some(":0".to_string()),
            entries: parse_name_status_z(&ns_out.stdout),
            numstats: parse_numstat_z(&num_out.stdout),
        }
    } else {
        let mut ns_cmd = git_cmd(&repo_dir);
        ns_cmd.args(["diff", "-M", "--name-status", "-z"]);
        if let Some(f) = file_path {
            ns_cmd.arg("--").arg(f);
        }
        let ns_out = ns_cmd.output().await?;

        let mut num_cmd = git_cmd(&repo_dir);
        num_cmd.args(["diff", "-M", "--numstat", "-z"]);
        if let Some(f) = file_path {
            num_cmd.arg("--").arg(f);
        }
        let num_out = num_cmd.output().await?;

        let mut entries = parse_name_status_z(&ns_out.stdout);

        let mut untracked_cmd = git_cmd(&repo_dir);
        untracked_cmd.args(["ls-files", "--others", "--exclude-standard", "-z"]);
        if let Some(f) = file_path {
            untracked_cmd.arg("--").arg(f);
        }
        if let Ok(u_out) = untracked_cmd.output().await {
            for p_bytes in u_out.stdout.split(|&b| b == 0) {
                if p_bytes.is_empty() {
                    continue;
                }
                let p = String::from_utf8_lossy(p_bytes).into_owned();
                if !entries.iter().any(|(_, _, existing)| existing == &p) {
                    entries.push((GitFileStatusKind::Untracked, None, p));
                }
            }
        }

        StructuredDiffSource {
            old_rev: Some(":0".to_string()),
            new_rev: None, // Read working tree directly from disk
            entries,
            numstats: parse_numstat_z(&num_out.stdout),
        }
    };

    let truncated_files = raw_entries.len() > MAX_STRUCTURED_DIFF_FILES;
    let mut files = Vec::with_capacity(raw_entries.len().min(MAX_STRUCTURED_DIFF_FILES));

    for (status, old_path, path) in raw_entries.into_iter().take(MAX_STRUCTURED_DIFF_FILES) {
        let old_lookup = old_path.as_deref().unwrap_or(&path);

        let old_bytes = if matches!(status, GitFileStatusKind::Added | GitFileStatusKind::Untracked) {
            Vec::new()
        } else if let Some(ref rev) = old_rev {
            if rev == EMPTY_TREE_OID {
                Vec::new()
            } else if rev == ":0" {
                read_git_object_bytes(&repo_dir, &format!(":0:{old_lookup}")).await
            } else {
                read_git_object_bytes(&repo_dir, &format!("{rev}:{old_lookup}")).await
            }
        } else {
            Vec::new()
        };

        let new_bytes = if status == GitFileStatusKind::Deleted {
            Vec::new()
        } else if let Some(ref rev) = new_rev {
            if rev == ":0" {
                read_git_object_bytes(&repo_dir, &format!(":0:{path}")).await
            } else {
                read_git_object_bytes(&repo_dir, &format!("{rev}:{path}")).await
            }
        } else {
            read_worktree_bytes(&repo_dir.join(&path)).await
        };

        let (old_text, old_bin, old_trunc) = bytes_to_capped_text(&old_bytes);
        let (new_text, new_bin, new_trunc) = bytes_to_capped_text(&new_bytes);
        let is_binary = old_bin || new_bin;
        let truncated = !is_binary && (old_trunc || new_trunc);

        let (additions, deletions) = if status == GitFileStatusKind::Untracked {
            let lines = if is_binary || new_text.is_empty() {
                0
            } else {
                new_text.lines().count() as u32
            };
            (lines, 0)
        } else {
            numstats.get(&path).copied().unwrap_or((0, 0))
        };

        files.push(GitFileDiffEntry {
            path,
            old_path,
            status,
            old_content: if is_binary { String::new() } else { old_text },
            new_content: if is_binary { String::new() } else { new_text },
            is_binary,
            truncated,
            additions,
            deletions,
        });
    }

    Ok(GitStructuredDiffResponse {
        repo_rel_path: repo_rel_path.to_string(),
        file_path: file_path.map(|s| s.to_string()),
        staged,
        commit: commit_hash.map(|s| s.trim().to_string()),
        commit_subject,
        commit_author,
        commit_date,
        files,
        truncated_files,
    })
}

/// Computes 1-based working-tree Git line changes against HEAD for a workspace-relative file path.
pub async fn get_file_line_changes(
    project_root: &Path,
    rel_path: &str,
) -> CoreResult<GitFileLineChangesResponse> {
    validate_rel_subpath(rel_path)?;
    let norm = rel_path.trim().trim_start_matches("./");
    let (_, repos) = crate::discovery::discover_project_repos(project_root)?;

    let mut best: Option<(&str, &str)> = None;
    for repo in &repos {
        if repo.rel_path == "." {
            if best.is_none_or(|(r, _)| r == ".") {
                best = Some((".", norm));
            }
        } else {
            let prefix = format!("{}/", repo.rel_path);
            if let Some(sub) = norm.strip_prefix(&prefix)
                && best.is_none_or(|(r, _)| repo.rel_path.len() > r.len())
            {
                best = Some((repo.rel_path.as_str(), sub));
            }
        }
    }

    let Some((repo_rel, subpath)) = best else {
        return Ok(GitFileLineChangesResponse {
            rel_path: rel_path.to_string(),
            repo_rel_path: None,
            added: Vec::new(),
            modified: Vec::new(),
            deleted_after: Vec::new(),
        });
    };

    let repo_dir = resolve_repo_dir(project_root, repo_rel)?;
    let has_head = git_cmd(&repo_dir)
        .args(["rev-parse", "--verify", "HEAD"])
        .output()
        .await?
        .status
        .success();

    let in_head = if has_head {
        git_cmd(&repo_dir)
            .args(["cat-file", "-e", &format!("HEAD:{subpath}")])
            .output()
            .await?
            .status
            .success()
    } else {
        false
    };

    if !in_head {
        let abs = repo_dir.join(subpath);
        if abs.is_file() {
            let bytes = read_worktree_bytes(&abs).await;
            let (text, is_bin, _) = bytes_to_capped_text(&bytes);
            if !is_bin && !text.is_empty() {
                let count = text.lines().count() as u32;
                return Ok(GitFileLineChangesResponse {
                    rel_path: rel_path.to_string(),
                    repo_rel_path: Some(repo_rel.to_string()),
                    added: (1..=count).collect(),
                    modified: Vec::new(),
                    deleted_after: Vec::new(),
                });
            }
        }
        return Ok(GitFileLineChangesResponse {
            rel_path: rel_path.to_string(),
            repo_rel_path: Some(repo_rel.to_string()),
            added: Vec::new(),
            modified: Vec::new(),
            deleted_after: Vec::new(),
        });
    }

    let diff_out = git_cmd(&repo_dir)
        .args(["diff", "-U0", "--no-color", "HEAD", "--", subpath])
        .output()
        .await?;
    let diff_text = String::from_utf8_lossy(&diff_out.stdout);

    let mut added = BTreeSet::new();
    let mut modified = BTreeSet::new();
    let mut deleted_after = BTreeSet::new();

    for line in diff_text.lines() {
        let Some(rest) = line.strip_prefix("@@ -") else {
            continue;
        };
        let Some((ranges, _)) = rest.split_once(" @@") else {
            continue;
        };
        let Some((old_part, new_part)) = ranges.split_once(" +") else {
            continue;
        };
        let (_, old_count) = parse_hunk_range(old_part);
        let (new_start, new_count) = parse_hunk_range(new_part);

        if old_count == 0 && new_count > 0 {
            for ln in new_start..new_start + new_count {
                added.insert(ln);
            }
        } else if old_count > 0 && new_count == 0 {
            deleted_after.insert(new_start.max(1));
        } else if old_count > 0 && new_count > 0 {
            let shared = old_count.min(new_count);
            for ln in new_start..new_start + shared {
                modified.insert(ln);
            }
            for ln in new_start + shared..new_start + new_count {
                added.insert(ln);
            }
            if old_count > new_count {
                deleted_after.insert(new_start + new_count - 1);
            }
        }
    }

    Ok(GitFileLineChangesResponse {
        rel_path: rel_path.to_string(),
        repo_rel_path: Some(repo_rel.to_string()),
        added: added.into_iter().collect(),
        modified: modified.into_iter().collect(),
        deleted_after: deleted_after.into_iter().collect(),
    })
}

fn parse_hunk_range(spec: &str) -> (u32, u32) {
    if let Some((a, b)) = spec.split_once(',') {
        (a.parse().unwrap_or(0), b.parse().unwrap_or(1))
    } else {
        (spec.parse().unwrap_or(0), 1)
    }
}

/// Lists local branches (`refs/heads`) sorted by most recent commit.
pub async fn list_repo_branches(
    project_root: &Path,
    repo_rel_path: &str,
) -> CoreResult<GitBranchesResponse> {
    let repo_dir = resolve_repo_dir(project_root, repo_rel_path)?;
    let output = git_cmd(&repo_dir)
        .args([
            "for-each-ref",
            "--sort=-committerdate",
            "--format=%(HEAD)%1f%(refname:short)%1f%(upstream:short)%1f%(objectname:short)%1f%(subject)",
            "refs/heads",
        ])
        .output()
        .await?;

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
        let head_out = git_cmd(&repo_dir)
            .args(["rev-parse", "--short", "HEAD"])
            .output()
            .await?;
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

    let output = cmd.output().await?;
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

    let has_head = git_cmd(&repo_dir)
        .args(["rev-parse", "--verify", "HEAD"])
        .output()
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

    let output = cmd.output().await?;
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

/// Discards working tree modifications for a tracked file or removes an untracked path.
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
        let target = repo_dir.join(trimmed);
        match tokio::fs::symlink_metadata(&target).await {
            Ok(meta) => {
                if meta.is_dir() && !meta.file_type().is_symlink() {
                    tokio::fs::remove_dir_all(&target).await?;
                } else {
                    tokio::fs::remove_file(&target).await?;
                }
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => return Err(CoreError::Io(e)),
        }
    } else {
        let output = git_cmd(&repo_dir)
            .args(["checkout", "--", trimmed])
            .output()
            .await?;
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
        let add_out = git_cmd(&repo_dir).args(["add", "-A"]).output().await?;
        if !add_out.status.success() {
            return Err(CoreError::Git(format_git_stderr(
                &add_out.stdout,
                &add_out.stderr,
            )));
        }
    }

    let output = git_cmd(&repo_dir)
        .args(["commit", "-m", trimmed_msg])
        .output()
        .await?;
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

    let output = cmd.output().await?;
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
            git_cmd(&repo_dir)
                .args(["fetch", "--prune"])
                .output()
                .await?
        }
        GitSyncAction::Pull => {
            git_cmd(&repo_dir)
                .args(["pull", "--ff-only"])
                .output()
                .await?
        }
        GitSyncAction::Push => {
            let first = git_cmd(&repo_dir).arg("push").output().await?;
            if first.status.success() {
                first
            } else {
                let err = String::from_utf8_lossy(&first.stderr);
                let head_ref = git_cmd(&repo_dir)
                    .args(["symbolic-ref", "--short", "HEAD"])
                    .output()
                    .await?;
                let on_named_branch = head_ref.status.success()
                    && !String::from_utf8_lossy(&head_ref.stdout).trim().is_empty();
                if on_named_branch
                    && (err.contains("has no upstream branch") || err.contains("no upstream"))
                {
                    git_cmd(&repo_dir)
                        .args(["push", "-u", "origin", "HEAD"])
                        .output()
                        .await?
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

    #[test]
    fn validates_branch_names_and_commit_hashes() {
        assert!(validate_branch_name("feat/git-panel").is_ok());
        assert!(validate_branch_name("-c").is_err());
        assert!(validate_branch_name("../oops").is_err());
        assert!(validate_branch_name("bad..ref").is_err());
        assert!(validate_branch_name("bad branch").is_err());
        assert!(validate_branch_name("bad.lock").is_err());

        assert!(validate_commit_hash("abc1234").is_ok());
        assert!(validate_commit_hash("a1").is_err());
        assert!(validate_commit_hash("not-hex!").is_err());
    }

    #[tokio::test]
    async fn performs_stage_unstage_commit_log_branches_and_discard() {
        let dir = tempdir().unwrap();
        assert!(StdCommand::new("git")
            .args(["init", "-b", "main"])
            .current_dir(dir.path())
            .output()
            .unwrap()
            .status
            .success());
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

        // Unborn repo: stage, unstage, then stage & commit with UTF-8 filename
        std::fs::write(dir.path().join("测试.txt"), "initial utf8\n").unwrap();
        stage_repo_paths(dir.path(), ".", &["测试.txt".into()])
            .await
            .unwrap();
        let (_, repos) = crate::discovery::discover_project_repos(dir.path()).unwrap();
        let st = collect_project_git_status(dir.path(), &repos).await.unwrap();
        assert!(st[0].changes.iter().any(|c| c.path == "测试.txt" && c.staged));

        unstage_repo_paths(dir.path(), ".", &["测试.txt".into()])
            .await
            .unwrap();
        let st2 = collect_project_git_status(dir.path(), &repos).await.unwrap();
        assert!(st2[0].changes.iter().any(|c| c.path == "测试.txt" && !c.staged));

        let committed = commit_repo(dir.path(), ".", "feat: initial commit", true)
            .await
            .unwrap();
        assert!(committed.summary.contains("initial commit"));

        // Modify + add untracked, test normal stage/unstage + discard
        std::fs::write(dir.path().join("测试.txt"), "edited utf8\n").unwrap();
        std::fs::write(dir.path().join("scratch.tmp"), "drop me\n").unwrap();

        stage_repo_paths(dir.path(), ".", &["测试.txt".into()])
            .await
            .unwrap();
        unstage_repo_paths(dir.path(), ".", &["测试.txt".into()])
            .await
            .unwrap();

        discard_repo_file(dir.path(), ".", "scratch.tmp", true)
            .await
            .unwrap();
        assert!(!dir.path().join("scratch.tmp").exists());
        discard_repo_file(dir.path(), ".", "测试.txt", false)
            .await
            .unwrap();
        assert_eq!(
            std::fs::read_to_string(dir.path().join("测试.txt")).unwrap(),
            "initial utf8\n"
        );

        // Log & commit diff
        let log = get_repo_log(dir.path(), ".", 10).await.unwrap();
        assert_eq!(log.commits.len(), 1);
        assert_eq!(log.commits[0].subject, "feat: initial commit");
        let show = get_commit_diff(dir.path(), ".", &log.commits[0].hash)
            .await
            .unwrap();
        assert_eq!(show.commit.as_deref(), Some(log.commits[0].hash.as_str()));
        assert!(show.diff.contains("+initial utf8"));

        // Branch create & switch
        checkout_repo_branch(dir.path(), ".", "feat/ui", true)
            .await
            .unwrap();
        let branches = list_repo_branches(dir.path(), ".").await.unwrap();
        assert_eq!(branches.current.as_deref(), Some("feat/ui"));
        assert_eq!(branches.branches.len(), 2);

        checkout_repo_branch(dir.path(), ".", "main", false)
            .await
            .unwrap();
        let branches2 = list_repo_branches(dir.path(), ".").await.unwrap();
        assert_eq!(branches2.current.as_deref(), Some("main"));
    }

    #[tokio::test]
    async fn builds_structured_diff_and_file_line_changes() {
        let dir = tempdir().unwrap();
        let sub_repo = dir.path().join("pkg-a");
        std::fs::create_dir_all(&sub_repo).unwrap();

        assert!(StdCommand::new("git")
            .args(["init", "-b", "main"])
            .current_dir(&sub_repo)
            .output()
            .unwrap()
            .status
            .success());
        StdCommand::new("git")
            .args(["config", "user.email", "test@harbor.dev"])
            .current_dir(&sub_repo)
            .output()
            .unwrap();
        StdCommand::new("git")
            .args(["config", "user.name", "Harbor Test"])
            .current_dir(&sub_repo)
            .output()
            .unwrap();

        std::fs::write(sub_repo.join("lib.rs"), "line1\nline2\nline3\nline4\n").unwrap();
        stage_repo_paths(dir.path(), "pkg-a", &["lib.rs".into()])
            .await
            .unwrap();

        // Unborn staged structured diff should succeed
        let unborn_staged = get_structured_diff(dir.path(), "pkg-a", None, true, None)
            .await
            .unwrap();
        assert_eq!(unborn_staged.files.len(), 1);
        assert_eq!(unborn_staged.files[0].status, GitFileStatusKind::Added);
        assert!(unborn_staged.files[0].new_content.contains("line1"));

        commit_repo(dir.path(), "pkg-a", "init pkg-a", false)
            .await
            .unwrap();
        let log = get_repo_log(dir.path(), "pkg-a", 5).await.unwrap();
        let root_commit_diff =
            get_structured_diff(dir.path(), "pkg-a", None, false, Some(&log.commits[0].hash))
                .await
                .unwrap();
        assert_eq!(root_commit_diff.commit_subject.as_deref(), Some("init pkg-a"));
        assert_eq!(root_commit_diff.files.len(), 1);
        assert_eq!(root_commit_diff.files[0].old_content, "");

        // Modify line2, remove line3, append line5, plus untracked file
        std::fs::write(sub_repo.join("lib.rs"), "line1\nline2-mod\nline4\nline5\n").unwrap();
        std::fs::write(sub_repo.join("new.rs"), "a\nb\n").unwrap();

        let work_diff = get_structured_diff(dir.path(), "pkg-a", None, false, None)
            .await
            .unwrap();
        assert_eq!(work_diff.files.len(), 2);
        let lib_entry = work_diff.files.iter().find(|f| f.path == "lib.rs").unwrap();
        assert!(lib_entry.old_content.contains("line2"));
        assert!(lib_entry.new_content.contains("line2-mod"));

        let line_changes = get_file_line_changes(dir.path(), "pkg-a/lib.rs").await.unwrap();
        assert_eq!(line_changes.repo_rel_path.as_deref(), Some("pkg-a"));
        assert!(line_changes.modified.contains(&2));
        assert!(line_changes.added.contains(&4));

        let untracked_changes = get_file_line_changes(dir.path(), "pkg-a/new.rs").await.unwrap();
        assert_eq!(untracked_changes.added, vec![1, 2]);
    }
}
