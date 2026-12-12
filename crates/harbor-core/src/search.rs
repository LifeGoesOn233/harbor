use std::path::{Path, PathBuf};

use harbor_protocol::{FsQuickOpenResponse, FsSearchMatch, FsSearchResponse};
use tokio::process::Command;

use crate::CoreResult;

const SKIP_DIRS: &[&str] = &[
    ".git",
    "node_modules",
    "target",
    "dist",
    ".venv",
    "__pycache__",
];
const MAX_ENUMERATED_FILES: usize = 8000;
const MAX_FALLBACK_FILE_BYTES: u64 = 1024 * 1024;

/// Lists and fuzzy-filters workspace files for Quick Open (`Ctrl/Cmd+P`).
/// Uses ripgrep (`rg --files`) when available so `.gitignore` across multi-repo workspaces
/// is respected, with a pure-Rust fallback directory walker.
pub async fn quick_open_files(
    root: &Path,
    query: &str,
    limit: usize,
) -> CoreResult<FsQuickOpenResponse> {
    let cap = limit.clamp(1, 200);
    let mut all_files = collect_workspace_files(root).await?;
    let trimmed = query.trim().to_lowercase();

    if trimmed.is_empty() {
        let truncated = all_files.len() > cap;
        all_files.truncate(cap);
        return Ok(FsQuickOpenResponse {
            files: all_files,
            truncated,
        });
    }

    let mut scored: Vec<(i32, String)> = all_files
        .into_iter()
        .filter_map(|p| score_file_match(&p, &trimmed).map(|s| (s, p)))
        .collect();
    scored.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| a.1.cmp(&b.1)));

    let truncated = scored.len() > cap;
    let files = scored.into_iter().take(cap).map(|(_, p)| p).collect();
    Ok(FsQuickOpenResponse { files, truncated })
}

/// Performs fast cross-repo workspace text search powered by `rg --json` (with pure-Rust fallback).
pub async fn search_workspace_text(
    root: &Path,
    query: &str,
    case_sensitive: bool,
    is_regex: bool,
    limit: usize,
) -> CoreResult<FsSearchResponse> {
    let trimmed = query.trim();
    if trimmed.is_empty() {
        return Ok(FsSearchResponse {
            query: String::new(),
            matches: Vec::new(),
            truncated: false,
        });
    }

    let cap = limit.clamp(1, 200);
    if let Some((matches, truncated)) =
        try_rg_text_search(root, trimmed, case_sensitive, is_regex, cap).await
    {
        return Ok(FsSearchResponse {
            query: trimmed.to_string(),
            matches,
            truncated,
        });
    }

    let root_owned = root.to_path_buf();
    let files = tokio::task::spawn_blocking(move || collect_workspace_files_fallback(&root_owned))
        .await
        .map_err(|e| crate::CoreError::Io(std::io::Error::other(e)))?;
    let needle = if case_sensitive {
        trimmed.to_string()
    } else {
        trimmed.to_lowercase()
    };

    let mut matches = Vec::new();
    let mut truncated = false;
    for rel_path in files {
        let abs = root.join(&rel_path);
        let Ok(meta) = tokio::fs::metadata(&abs).await else {
            continue;
        };
        if !meta.is_file() || meta.len() > MAX_FALLBACK_FILE_BYTES {
            continue;
        }
        let Ok(bytes) = tokio::fs::read(&abs).await else {
            continue;
        };
        if bytes[..bytes.len().min(8192)].contains(&0) {
            continue;
        }
        let text = String::from_utf8_lossy(&bytes);
        for (idx, line) in text.lines().enumerate() {
            let hay = if case_sensitive {
                line.to_string()
            } else {
                line.to_lowercase()
            };
            if let Some(byte_idx) = hay.find(&needle) {
                matches.push(FsSearchMatch {
                    rel_path: rel_path.clone(),
                    line_number: idx + 1,
                    line_text: truncate_line_snippet(line, 200),
                    col_start: byte_idx,
                    col_end: byte_idx + needle.len(),
                });
                if matches.len() >= cap {
                    truncated = true;
                    break;
                }
            }
        }
        if truncated {
            break;
        }
    }

    Ok(FsSearchResponse {
        query: trimmed.to_string(),
        matches,
        truncated,
    })
}

async fn collect_workspace_files(root: &Path) -> CoreResult<Vec<String>> {
    let mut cmd = Command::new("rg");
    cmd.arg("--files")
        .arg("--hidden")
        .args([
            "--glob",
            "!.git",
            "--glob",
            "!node_modules",
            "--glob",
            "!target",
        ])
        .current_dir(root)
        .kill_on_drop(true);
    let out = tokio::time::timeout(std::time::Duration::from_secs(15), cmd.output()).await;

    if let Ok(Ok(output)) = out
        && (output.status.success() || output.status.code() == Some(1))
    {
        let stdout = String::from_utf8_lossy(&output.stdout);
        let mut files: Vec<String> = stdout
            .lines()
            .map(|l| l.trim().trim_start_matches("./").to_string())
            .filter(|l| !l.is_empty())
            .take(MAX_ENUMERATED_FILES)
            .collect();
        files.sort();
        return Ok(files);
    }

    let root_owned = root.to_path_buf();
    tokio::task::spawn_blocking(move || collect_workspace_files_fallback(&root_owned))
        .await
        .map_err(|e| crate::CoreError::Io(std::io::Error::other(e)))
}

fn collect_workspace_files_fallback(root: &Path) -> Vec<String> {
    let mut files = Vec::new();
    let mut stack: Vec<(PathBuf, String)> = vec![(root.to_path_buf(), String::new())];

    while let Some((dir, prefix)) = stack.pop() {
        let Ok(entries) = std::fs::read_dir(&dir) else {
            continue;
        };
        let mut children: Vec<(String, PathBuf, bool)> = Vec::new();
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().into_owned();
            let path = entry.path();
            let Ok(meta) = std::fs::symlink_metadata(&path) else {
                continue;
            };
            if meta.file_type().is_symlink() {
                continue;
            }
            let is_dir = meta.is_dir();
            if is_dir && SKIP_DIRS.contains(&name.as_str()) {
                continue;
            }
            children.push((name, path, is_dir));
        }
        children.sort_by(|a, b| a.0.cmp(&b.0));

        for (name, path, is_dir) in children {
            let rel = if prefix.is_empty() {
                name
            } else {
                format!("{prefix}/{name}")
            };
            if is_dir {
                stack.push((path, rel));
            } else {
                files.push(rel);
                if files.len() >= MAX_ENUMERATED_FILES {
                    files.sort();
                    return files;
                }
            }
        }
    }

    files.sort();
    files
}

fn score_file_match(rel_path: &str, needle: &str) -> Option<i32> {
    let lower = rel_path.to_lowercase();
    let base = lower.rsplit('/').next().unwrap_or(&lower);
    if base == needle {
        return Some(0);
    }
    if base.starts_with(needle) {
        return Some(1);
    }
    if base.contains(needle) {
        return Some(2 + (base.len() as i32));
    }
    if lower.contains(needle) {
        return Some(100 + (lower.len() as i32));
    }

    // Subsequence match on path characters
    let mut q_chars = needle.chars();
    let mut curr = q_chars.next()?;
    let mut matched_gaps = 0i32;
    for ch in lower.chars() {
        if ch == curr {
            if let Some(next_q) = q_chars.next() {
                curr = next_q;
            } else {
                return Some(400 + matched_gaps);
            }
        } else {
            matched_gaps += 1;
        }
    }
    None
}

async fn try_rg_text_search(
    root: &Path,
    query: &str,
    case_sensitive: bool,
    is_regex: bool,
    cap: usize,
) -> Option<(Vec<FsSearchMatch>, bool)> {
    let mut cmd = Command::new("rg");
    cmd.args([
        "--json",
        "--hidden",
        "--max-filesize",
        "1M",
        "--glob",
        "!.git",
        "--glob",
        "!node_modules",
        "--glob",
        "!target",
    ]);
    if !case_sensitive {
        cmd.arg("-i");
    }
    if !is_regex {
        cmd.arg("--fixed-strings");
    }
    cmd.arg("-e")
        .arg(query)
        .arg(".")
        .current_dir(root)
        .kill_on_drop(true);

    let output = tokio::time::timeout(std::time::Duration::from_secs(15), cmd.output())
        .await
        .ok()?
        .ok()?;
    if !output.status.success() && output.status.code() != Some(1) {
        return Some((Vec::new(), false));
    }

    let stdout = String::from_utf8_lossy(&output.stdout);
    let mut matches = Vec::new();
    let mut truncated = false;

    for line in stdout.lines() {
        let Ok(val) = serde_json::from_str::<serde_json::Value>(line) else {
            continue;
        };
        if val.get("type").and_then(|v| v.as_str()) != Some("match") {
            continue;
        }
        let Some(data) = val.get("data") else {
            continue;
        };
        let Some(raw_path) = data
            .get("path")
            .and_then(|p| p.get("text"))
            .and_then(|t| t.as_str())
        else {
            continue;
        };
        let rel_path = raw_path.trim_start_matches("./").to_string();
        let Some(line_number) = data.get("line_number").and_then(|n| n.as_u64()) else {
            continue;
        };
        let raw_line = data
            .get("lines")
            .and_then(|l| l.get("text"))
            .and_then(|t| t.as_str())
            .unwrap_or("")
            .trim_end_matches(['\r', '\n']);

        let first_sub = data
            .get("submatches")
            .and_then(|s| s.as_array())
            .and_then(|arr| arr.first());
        let col_start = first_sub
            .and_then(|m| m.get("start"))
            .and_then(|v| v.as_u64())
            .unwrap_or(0) as usize;
        let col_end = first_sub
            .and_then(|m| m.get("end"))
            .and_then(|v| v.as_u64())
            .unwrap_or(col_start as u64) as usize;

        matches.push(FsSearchMatch {
            rel_path,
            line_number: line_number as usize,
            line_text: truncate_line_snippet(raw_line, 200),
            col_start,
            col_end,
        });

        if matches.len() >= cap {
            truncated = true;
            break;
        }
    }

    Some((matches, truncated))
}

fn truncate_line_snippet(line: &str, max_chars: usize) -> String {
    let trimmed = line.trim();
    if trimmed.chars().count() <= max_chars {
        return trimmed.to_string();
    }
    let prefix: String = trimmed.chars().take(max_chars).collect();
    format!("{prefix}…")
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[tokio::test]
    async fn quick_opens_and_searches_across_multi_repo_workspace() {
        let dir = tempdir().unwrap();
        let repo_a = dir.path().join("repo-a/src");
        let repo_b = dir.path().join("repo-b");
        let git_internal = dir.path().join("repo-a/.git");
        std::fs::create_dir_all(&repo_a).unwrap();
        std::fs::create_dir_all(&repo_b).unwrap();
        std::fs::create_dir_all(&git_internal).unwrap();

        std::fs::write(
            repo_a.join("controller.rs"),
            "pub fn compute_torque() -> f64 {\n    42.0\n}\n",
        )
        .unwrap();
        std::fs::write(
            repo_b.join("notes.md"),
            "Compare compute_torque telemetry\n",
        )
        .unwrap();
        std::fs::write(
            git_internal.join("HEAD"),
            "compute_torque secret internal\n",
        )
        .unwrap();

        let qo = quick_open_files(dir.path(), "ctrl", 20).await.unwrap();
        assert_eq!(qo.files, vec!["repo-a/src/controller.rs"]);

        let search = search_workspace_text(dir.path(), "compute_torque", false, false, 20)
            .await
            .unwrap();
        assert_eq!(search.matches.len(), 2);
        assert!(
            search
                .matches
                .iter()
                .any(|m| m.rel_path == "repo-a/src/controller.rs" && m.line_number == 1)
        );
        assert!(
            search
                .matches
                .iter()
                .any(|m| m.rel_path == "repo-b/notes.md" && m.line_number == 1)
        );
        // .git must never leak into results
        assert!(!search.matches.iter().any(|m| m.rel_path.contains(".git")));
    }
}
