use std::collections::{BTreeSet, HashMap};
use std::path::Path;
use std::process::Stdio;

use harbor_protocol::{
    GitDiffResponse, GitFileDiffEntry, GitFileLineChangesResponse, GitFileStatusKind,
    GitStructuredDiffResponse,
};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};

use super::runner::{
    DEFAULT_GIT_TIMEOUT, MAX_DIFF_BYTES, MAX_STRUCTURED_DIFF_FILES, MAX_STRUCTURED_FILE_BYTES,
    append_truncation_marker, format_git_stderr, git_cmd, resolve_repo_dir, run_git_capped,
    run_git_output, truncate_diff, validate_commit_hash, validate_rel_subpath,
};
use crate::path::open_safe_file;
use crate::{CoreError, CoreResult};

const EMPTY_TREE_OID: &str = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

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

    let (_, stdout, _, truncated) =
        run_git_capped(cmd, MAX_DIFF_BYTES, DEFAULT_GIT_TIMEOUT).await?;
    let mut diff = String::from_utf8_lossy(&stdout).into_owned();
    if truncated {
        truncate_diff(&mut diff, MAX_DIFF_BYTES.saturating_sub(1));
        if !diff.contains("[diff truncated") {
            append_truncation_marker(&mut diff);
        }
    }

    // If diff is empty for a single unstaged file, only synthesize if Git confirms it is untracked.
    if diff.is_empty()
        && !staged
        && let Some(file) = file_path
    {
        let (clean_rel, _) = crate::path::resolve_safe_subpath(&repo_dir, file)?;
        let mut ls_cmd = git_cmd(&repo_dir);
        ls_cmd.args([
            "ls-files",
            "--others",
            "--exclude-standard",
            "-z",
            "--",
            &clean_rel,
        ]);
        let ls_out = run_git_output(ls_cmd, DEFAULT_GIT_TIMEOUT).await?;
        let is_untracked = ls_out.status.success()
            && ls_out
                .stdout
                .split(|&b| b == 0)
                .any(|entry| entry == clean_rel.as_bytes());
        if is_untracked {
            let dir_owned = repo_dir.clone();
            let file_owned = clean_rel;
            if let Ok((std_file, total_len, _)) =
                tokio::task::spawn_blocking(move || open_safe_file(&dir_owned, &file_owned))
                    .await
                    .map_err(std::io::Error::other)?
            {
                let f = tokio::fs::File::from_std(std_file);
                let mut bytes = Vec::new();
                f.take((MAX_DIFF_BYTES + 1) as u64)
                    .read_to_end(&mut bytes)
                    .await?;
                let probe = &bytes[..bytes.len().min(8192)];
                if probe.contains(&0) {
                    diff = format!(
                        "diff --git a/{file} b/{file}\nnew file\nBinary file ({total_len} bytes)\n"
                    );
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

/// Returns the full unified patch (`git show`) for a specific commit hash.
pub async fn get_commit_diff(
    project_root: &Path,
    repo_rel_path: &str,
    commit_hash: &str,
) -> CoreResult<GitDiffResponse> {
    let repo_dir = resolve_repo_dir(project_root, repo_rel_path)?;
    let hash = validate_commit_hash(commit_hash)?;
    let mut cmd = git_cmd(&repo_dir);
    cmd.args([
        "show",
        "--no-color",
        "-m",
        "--first-parent",
        "--stat",
        "--patch",
        hash,
    ]);
    let (success, stdout, stderr, truncated) =
        run_git_capped(cmd, MAX_DIFF_BYTES, DEFAULT_GIT_TIMEOUT).await?;

    if !success && !truncated {
        return Err(CoreError::Git(format_git_stderr(&stdout, &stderr)));
    }

    let mut diff = String::from_utf8_lossy(&stdout).into_owned();
    if truncated {
        truncate_diff(&mut diff, MAX_DIFF_BYTES.saturating_sub(1));
        if !diff.contains("[diff truncated") {
            append_truncation_marker(&mut diff);
        }
    } else {
        truncate_diff(&mut diff, MAX_DIFF_BYTES);
    }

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
        Err(err) if truncated => String::from_utf8_lossy(&slice[..err.valid_up_to()]).into_owned(),
        Err(_) => String::from_utf8_lossy(slice).into_owned(),
    };
    (text, false, truncated)
}

/// Fetches multiple `<rev>:<path>` objects in a single `git cat-file --batch` invocation,
/// capping buffered bytes per object at `max_bytes + 1` and draining oversized payloads safely.
/// Specs containing newlines (`\n`/`\r`) are fetched individually via `git show` so they cannot
/// desynchronize line-delimited `--batch` framing even on older Git versions (e.g., 2.34).
async fn read_git_objects_batch(
    repo_dir: &Path,
    specs: &[String],
    max_bytes: usize,
) -> CoreResult<Vec<Vec<u8>>> {
    if specs.is_empty() {
        return Ok(Vec::new());
    }
    let mut results = vec![Vec::new(); specs.len()];
    let mut batch_indices = Vec::new();
    let mut batch_specs = Vec::new();
    let mut special_indices = Vec::new();

    for (idx, spec) in specs.iter().enumerate() {
        if spec.contains('\n') || spec.contains('\r') || spec.is_empty() {
            special_indices.push(idx);
        } else {
            batch_indices.push(idx);
            batch_specs.push(spec.as_str());
        }
    }

    if !batch_specs.is_empty() {
        let mut cmd = git_cmd(repo_dir);
        cmd.args(["cat-file", "--batch"])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        let mut child = cmd.spawn()?;
        let mut stdin = child
            .stdin
            .take()
            .ok_or_else(|| CoreError::Git("failed to capture git cat-file stdin".into()))?;
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| CoreError::Git("failed to capture git cat-file stdout".into()))?;

        let input_bytes = format!("{}\n", batch_specs.join("\n"));
        let write_task = tokio::spawn(async move {
            let _ = stdin.write_all(input_bytes.as_bytes()).await;
            let _ = stdin.shutdown().await;
        });

        let read_fut = async {
            let mut reader = BufReader::new(stdout);
            let mut batch_out = Vec::with_capacity(batch_specs.len());
            let mut scratch = [0u8; 16 * 1024];

            for _ in &batch_specs {
                let mut header = String::new();
                let n = reader.read_line(&mut header).await?;
                if n == 0 {
                    batch_out.push(Vec::new());
                    continue;
                }
                let trimmed = header.trim_end_matches(['\r', '\n']);
                if trimmed.ends_with(" missing") || trimmed.ends_with(" ambiguous") {
                    batch_out.push(Vec::new());
                    continue;
                }
                let size: usize = trimmed
                    .rsplit_once(' ')
                    .and_then(|(_, sz)| sz.parse().ok())
                    .unwrap_or(0);

                let keep = size.min(max_bytes + 1);
                let mut buf = vec![0u8; keep];
                reader.read_exact(&mut buf).await?;

                let mut remaining = size - keep;
                while remaining > 0 {
                    let to_read = remaining.min(scratch.len());
                    reader.read_exact(&mut scratch[..to_read]).await?;
                    remaining -= to_read;
                }

                let mut nl = [0u8; 1];
                let _ = reader.read_exact(&mut nl).await;
                batch_out.push(buf);
            }
            let _ = child.wait().await;
            CoreResult::Ok(batch_out)
        };

        let res = tokio::time::timeout(DEFAULT_GIT_TIMEOUT, read_fut).await;
        let batch_out = match res {
            Ok(r) => {
                let _ = write_task.await;
                r?
            }
            Err(_) => {
                let _ = child.kill().await;
                let _ = child.wait().await;
                write_task.abort();
                return Err(CoreError::Git("git cat-file --batch timed out".into()));
            }
        };
        for (slot_idx, data) in batch_indices.into_iter().zip(batch_out) {
            results[slot_idx] = data;
        }
    }

    for idx in special_indices {
        let mut cmd = git_cmd(repo_dir);
        cmd.arg("show").arg(&specs[idx]);
        let (success, stdout, _, truncated) =
            run_git_capped(cmd, max_bytes + 1, DEFAULT_GIT_TIMEOUT).await?;
        if success || truncated {
            results[idx] = stdout;
        }
    }

    Ok(results)
}

async fn read_worktree_bytes(repo_dir: &Path, rel_path: &str) -> Vec<u8> {
    let dir_owned = repo_dir.to_path_buf();
    let rel_owned = rel_path.to_string();
    let Ok(Ok((std_file, _, _))) =
        tokio::task::spawn_blocking(move || open_safe_file(&dir_owned, &rel_owned)).await
    else {
        return Vec::new();
    };
    let f = tokio::fs::File::from_std(std_file);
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
        let mut meta_cmd = git_cmd(&repo_dir);
        meta_cmd.args(["show", "-s", "--format=%s%x1f%an%x1f%ar", hash]);
        let meta_out = run_git_output(meta_cmd, DEFAULT_GIT_TIMEOUT).await?;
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

        let mut parent_cmd = git_cmd(&repo_dir);
        parent_cmd.args(["rev-parse", "--verify", &format!("{hash}^")]);
        let has_parent = run_git_output(parent_cmd, DEFAULT_GIT_TIMEOUT)
            .await?
            .status
            .success();
        let parent_ref = if has_parent {
            format!("{hash}^")
        } else {
            EMPTY_TREE_OID.to_string()
        };

        let mut ns_cmd = git_cmd(&repo_dir);
        ns_cmd.args([
            "diff-tree",
            "--no-commit-id",
            "-m",
            "--first-parent",
            "-r",
            "--root",
            "-M",
            "--name-status",
            "-z",
            hash,
        ]);
        if let Some(f) = file_path {
            ns_cmd.arg("--").arg(f);
        }
        let ns_out = run_git_output(ns_cmd, DEFAULT_GIT_TIMEOUT).await?;

        let mut num_cmd = git_cmd(&repo_dir);
        num_cmd.args([
            "diff-tree",
            "--no-commit-id",
            "-m",
            "--first-parent",
            "-r",
            "--root",
            "-M",
            "--numstat",
            "-z",
            hash,
        ]);
        if let Some(f) = file_path {
            num_cmd.arg("--").arg(f);
        }
        let num_out = run_git_output(num_cmd, DEFAULT_GIT_TIMEOUT).await?;

        StructuredDiffSource {
            old_rev: Some(parent_ref),
            new_rev: Some(hash.to_string()),
            entries: parse_name_status_z(&ns_out.stdout),
            numstats: parse_numstat_z(&num_out.stdout),
        }
    } else if staged {
        let mut head_cmd = git_cmd(&repo_dir);
        head_cmd.args(["rev-parse", "--verify", "HEAD"]);
        let has_head = run_git_output(head_cmd, DEFAULT_GIT_TIMEOUT)
            .await?
            .status
            .success();

        let mut ns_cmd = git_cmd(&repo_dir);
        ns_cmd.args(["diff", "--cached", "-M", "--name-status", "-z"]);
        if let Some(f) = file_path {
            ns_cmd.arg("--").arg(f);
        }
        let ns_out = run_git_output(ns_cmd, DEFAULT_GIT_TIMEOUT).await?;

        let mut num_cmd = git_cmd(&repo_dir);
        num_cmd.args(["diff", "--cached", "-M", "--numstat", "-z"]);
        if let Some(f) = file_path {
            num_cmd.arg("--").arg(f);
        }
        let num_out = run_git_output(num_cmd, DEFAULT_GIT_TIMEOUT).await?;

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
        let ns_out = run_git_output(ns_cmd, DEFAULT_GIT_TIMEOUT).await?;

        let mut num_cmd = git_cmd(&repo_dir);
        num_cmd.args(["diff", "-M", "--numstat", "-z"]);
        if let Some(f) = file_path {
            num_cmd.arg("--").arg(f);
        }
        let num_out = run_git_output(num_cmd, DEFAULT_GIT_TIMEOUT).await?;

        let mut entries = parse_name_status_z(&ns_out.stdout);

        let mut untracked_cmd = git_cmd(&repo_dir);
        untracked_cmd.args(["ls-files", "--others", "--exclude-standard", "-z"]);
        if let Some(f) = file_path {
            untracked_cmd.arg("--").arg(f);
        }
        if let Ok(u_out) = run_git_output(untracked_cmd, DEFAULT_GIT_TIMEOUT).await {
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
            new_rev: None,
            entries,
            numstats: parse_numstat_z(&num_out.stdout),
        }
    };

    let truncated_files = raw_entries.len() > MAX_STRUCTURED_DIFF_FILES;
    let selected: Vec<_> = raw_entries
        .into_iter()
        .take(MAX_STRUCTURED_DIFF_FILES)
        .collect();

    // Collect every `<rev>:<path>` spec to fetch in a single `git cat-file --batch` call.
    let mut specs = Vec::new();
    let mut old_spec_idx: Vec<Option<usize>> = Vec::with_capacity(selected.len());
    let mut new_spec_idx: Vec<Option<usize>> = Vec::with_capacity(selected.len());

    for (status, old_path, path) in &selected {
        let old_lookup = old_path.as_deref().unwrap_or(path);
        let old_idx = if matches!(
            status,
            GitFileStatusKind::Added | GitFileStatusKind::Untracked
        ) {
            None
        } else if let Some(ref rev) = old_rev
            && rev != EMPTY_TREE_OID
        {
            let idx = specs.len();
            specs.push(format!("{rev}:{old_lookup}"));
            Some(idx)
        } else {
            None
        };
        old_spec_idx.push(old_idx);

        let new_idx = if *status == GitFileStatusKind::Deleted {
            None
        } else if let Some(ref rev) = new_rev {
            let idx = specs.len();
            specs.push(format!("{rev}:{path}"));
            Some(idx)
        } else {
            None
        };
        new_spec_idx.push(new_idx);
    }

    let batch_blobs = read_git_objects_batch(&repo_dir, &specs, MAX_STRUCTURED_FILE_BYTES).await?;
    let mut files = Vec::with_capacity(selected.len());

    for (i, (status, old_path, path)) in selected.into_iter().enumerate() {
        let old_bytes = old_spec_idx[i]
            .and_then(|idx| batch_blobs.get(idx))
            .map(Vec::as_slice)
            .unwrap_or(&[]);

        let new_worktree_bytes;
        let new_bytes: &[u8] = if status == GitFileStatusKind::Deleted {
            &[]
        } else if let Some(idx) = new_spec_idx[i] {
            batch_blobs.get(idx).map(Vec::as_slice).unwrap_or(&[])
        } else {
            new_worktree_bytes = read_worktree_bytes(&repo_dir, &path).await;
            &new_worktree_bytes
        };

        let (old_text, old_bin, old_trunc) = bytes_to_capped_text(old_bytes);
        let (new_text, new_bin, new_trunc) = bytes_to_capped_text(new_bytes);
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
    let repos = crate::discovery::discover_project_repos(project_root)?;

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
    let mut head_cmd = git_cmd(&repo_dir);
    head_cmd.args(["rev-parse", "--verify", "HEAD"]);
    let has_head = run_git_output(head_cmd, DEFAULT_GIT_TIMEOUT)
        .await?
        .status
        .success();

    let in_head = if has_head {
        let mut cat_cmd = git_cmd(&repo_dir);
        cat_cmd.args(["cat-file", "-e", &format!("HEAD:{subpath}")]);
        run_git_output(cat_cmd, DEFAULT_GIT_TIMEOUT)
            .await?
            .status
            .success()
    } else {
        false
    };

    if !in_head {
        let bytes = read_worktree_bytes(&repo_dir, subpath).await;
        if !bytes.is_empty() {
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

    let mut diff_cmd = git_cmd(&repo_dir);
    diff_cmd.args(["diff", "-U0", "--no-color", "HEAD", "--", subpath]);
    let (_, stdout, _, _) = run_git_capped(diff_cmd, MAX_DIFF_BYTES, DEFAULT_GIT_TIMEOUT).await?;
    let diff_text = String::from_utf8_lossy(&stdout);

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
