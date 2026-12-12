mod actions;
mod diff;
mod runner;
mod status;

pub use actions::{
    checkout_repo_branch, commit_repo, discard_repo_file, stage_repo_paths, sync_repo,
    unstage_repo_paths,
};
pub use diff::{get_commit_diff, get_file_line_changes, get_repo_diff, get_structured_diff};
pub use status::{collect_project_git_status, get_repo_log, list_repo_branches};

#[cfg(test)]
mod tests {
    use super::runner::{truncate_diff, validate_branch_name, validate_commit_hash};
    use super::status::parse_porcelain_v2;
    use super::*;
    use harbor_protocol::GitFileStatusKind;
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

        let repos = crate::discovery::discover_project_repos(dir.path()).unwrap();
        let statuses = collect_project_git_status(dir.path(), &repos)
            .await
            .unwrap();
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

        // Clean tracked file and `.git/config` must return empty diff rather than fabricated new-file diff.
        StdCommand::new("git")
            .args(["checkout", "--", "hello.txt"])
            .current_dir(dir.path())
            .output()
            .unwrap();
        let clean_diff = get_repo_diff(dir.path(), ".", Some("hello.txt"), false)
            .await
            .unwrap();
        assert_eq!(clean_diff.diff, "");
        let git_cfg_diff = get_repo_diff(dir.path(), ".", Some(".git/config"), false)
            .await
            .unwrap();
        assert_eq!(git_cfg_diff.diff, "");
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
        assert!(
            StdCommand::new("git")
                .args(["init", "-b", "main"])
                .current_dir(dir.path())
                .output()
                .unwrap()
                .status
                .success()
        );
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
        let repos = crate::discovery::discover_project_repos(dir.path()).unwrap();
        let st = collect_project_git_status(dir.path(), &repos)
            .await
            .unwrap();
        assert!(
            st[0]
                .changes
                .iter()
                .any(|c| c.path == "测试.txt" && c.staged)
        );

        unstage_repo_paths(dir.path(), ".", &["测试.txt".into()])
            .await
            .unwrap();
        let st2 = collect_project_git_status(dir.path(), &repos)
            .await
            .unwrap();
        assert!(
            st2[0]
                .changes
                .iter()
                .any(|c| c.path == "测试.txt" && !c.staged)
        );

        let committed = commit_repo(dir.path(), ".", "feat: initial commit", true)
            .await
            .unwrap();
        assert!(committed.summary.contains("initial commit"));

        // Tracked file must NOT be deleted when caller passes untracked = true.
        let tracked_err = discard_repo_file(dir.path(), ".", "测试.txt", true)
            .await
            .unwrap_err();
        assert!(tracked_err.to_string().contains("not an untracked"));
        assert!(dir.path().join("测试.txt").exists());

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
    async fn builds_structured_diff_via_cat_file_batch_and_file_line_changes() {
        let dir = tempdir().unwrap();
        let sub_repo = dir.path().join("pkg-a");
        std::fs::create_dir_all(&sub_repo).unwrap();

        assert!(
            StdCommand::new("git")
                .args(["init", "-b", "main"])
                .current_dir(&sub_repo)
                .output()
                .unwrap()
                .status
                .success()
        );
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
        std::fs::write(sub_repo.join("remove_me.rs"), "old\n").unwrap();
        stage_repo_paths(dir.path(), "pkg-a", &[]).await.unwrap();

        // Unborn staged structured diff should succeed
        let unborn_staged = get_structured_diff(dir.path(), "pkg-a", None, true, None)
            .await
            .unwrap();
        assert_eq!(unborn_staged.files.len(), 2);
        assert_eq!(unborn_staged.files[0].status, GitFileStatusKind::Added);

        commit_repo(dir.path(), "pkg-a", "init pkg-a", false)
            .await
            .unwrap();
        let log = get_repo_log(dir.path(), "pkg-a", 5).await.unwrap();
        let root_commit_diff =
            get_structured_diff(dir.path(), "pkg-a", None, false, Some(&log.commits[0].hash))
                .await
                .unwrap();
        assert_eq!(
            root_commit_diff.commit_subject.as_deref(),
            Some("init pkg-a")
        );
        assert_eq!(root_commit_diff.files.len(), 2);
        assert_eq!(root_commit_diff.files[0].old_content, "");

        // Modify line2, delete remove_me.rs, add untracked new.rs
        std::fs::write(sub_repo.join("lib.rs"), "line1\nline2-mod\nline4\nline5\n").unwrap();
        std::fs::remove_file(sub_repo.join("remove_me.rs")).unwrap();
        std::fs::write(sub_repo.join("new.rs"), "a\nb\n").unwrap();

        let work_diff = get_structured_diff(dir.path(), "pkg-a", None, false, None)
            .await
            .unwrap();
        assert_eq!(work_diff.files.len(), 3);
        let lib_entry = work_diff.files.iter().find(|f| f.path == "lib.rs").unwrap();
        assert!(lib_entry.old_content.contains("line2"));
        assert!(lib_entry.new_content.contains("line2-mod"));
        let del_entry = work_diff
            .files
            .iter()
            .find(|f| f.path == "remove_me.rs")
            .unwrap();
        assert_eq!(del_entry.status, GitFileStatusKind::Deleted);
        assert_eq!(del_entry.old_content, "old\n");
        assert_eq!(del_entry.new_content, "");

        let line_changes = get_file_line_changes(dir.path(), "pkg-a/lib.rs")
            .await
            .unwrap();
        assert_eq!(line_changes.repo_rel_path.as_deref(), Some("pkg-a"));
        assert!(line_changes.modified.contains(&2));
        assert!(line_changes.added.contains(&4));

        let untracked_changes = get_file_line_changes(dir.path(), "pkg-a/new.rs")
            .await
            .unwrap();
        assert_eq!(untracked_changes.added, vec![1, 2]);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn discard_untracked_symlinks_deletes_only_symlink_not_target() {
        let dir = tempdir().unwrap();
        let repo = dir.path().join("repo");
        let outside = dir.path().join("outside");
        std::fs::create_dir_all(repo.join("tracked_dir")).unwrap();
        std::fs::create_dir_all(&outside).unwrap();

        let init = StdCommand::new("git")
            .args(["init", "-b", "main"])
            .current_dir(&repo)
            .output()
            .unwrap();
        assert!(init.status.success());
        StdCommand::new("git")
            .args(["config", "user.email", "test@harbor.dev"])
            .current_dir(&repo)
            .output()
            .unwrap();
        StdCommand::new("git")
            .args(["config", "user.name", "Harbor Test"])
            .current_dir(&repo)
            .output()
            .unwrap();

        std::fs::write(repo.join("tracked.txt"), "keep-me\n").unwrap();
        std::fs::write(repo.join("tracked_dir/nested.txt"), "nested-keep\n").unwrap();
        std::fs::write(outside.join("secret.txt"), "outside-keep\n").unwrap();
        StdCommand::new("git")
            .args(["add", "tracked.txt", "tracked_dir/nested.txt"])
            .current_dir(&repo)
            .output()
            .unwrap();
        StdCommand::new("git")
            .args(["commit", "-m", "init"])
            .current_dir(&repo)
            .output()
            .unwrap();

        std::os::unix::fs::symlink(repo.join("tracked.txt"), repo.join("sym_tracked_file"))
            .unwrap();
        std::os::unix::fs::symlink(repo.join("tracked_dir"), repo.join("sym_tracked_dir")).unwrap();
        std::os::unix::fs::symlink(outside.join("secret.txt"), repo.join("sym_outside")).unwrap();
        std::fs::create_dir_all(repo.join("real_untracked_dir")).unwrap();
        std::fs::write(repo.join("real_untracked_dir/tmp.txt"), "bye").unwrap();

        discard_repo_file(&repo, ".", "sym_tracked_file", true)
            .await
            .unwrap();
        assert!(std::fs::symlink_metadata(repo.join("sym_tracked_file")).is_err());
        assert_eq!(
            std::fs::read_to_string(repo.join("tracked.txt")).unwrap(),
            "keep-me\n"
        );

        discard_repo_file(&repo, ".", "sym_tracked_dir", true)
            .await
            .unwrap();
        assert!(std::fs::symlink_metadata(repo.join("sym_tracked_dir")).is_err());
        assert_eq!(
            std::fs::read_to_string(repo.join("tracked_dir/nested.txt")).unwrap(),
            "nested-keep\n"
        );

        discard_repo_file(&repo, ".", "sym_outside", true)
            .await
            .unwrap();
        assert!(std::fs::symlink_metadata(repo.join("sym_outside")).is_err());
        assert_eq!(
            std::fs::read_to_string(outside.join("secret.txt")).unwrap(),
            "outside-keep\n"
        );

        discard_repo_file(&repo, ".", "real_untracked_dir", true)
            .await
            .unwrap();
        assert!(!repo.join("real_untracked_dir").exists());
    }

    #[tokio::test]
    async fn large_commit_and_working_tree_diffs_truncate_without_timeout() {
        let dir = tempdir().unwrap();
        let init = StdCommand::new("git")
            .args(["init", "-b", "main"])
            .current_dir(dir.path())
            .output()
            .unwrap();
        assert!(init.status.success());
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

        // > 2 MiB plain text commit to ensure pipe filling + kill + truncation works promptly.
        let huge =
            "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcde\n".repeat(40_000);
        std::fs::write(dir.path().join("big.txt"), &huge).unwrap();
        StdCommand::new("git")
            .args(["add", "big.txt"])
            .current_dir(dir.path())
            .output()
            .unwrap();
        StdCommand::new("git")
            .args(["commit", "-m", "huge commit"])
            .current_dir(dir.path())
            .output()
            .unwrap();

        let log = get_repo_log(dir.path(), ".", 5).await.unwrap();
        let commit_diff = tokio::time::timeout(
            std::time::Duration::from_secs(5),
            get_commit_diff(dir.path(), ".", &log.commits[0].hash),
        )
        .await
        .expect("large commit diff timed out")
        .expect("large commit diff must succeed with truncation");
        assert!(commit_diff.diff.contains("[diff truncated"));

        std::fs::write(dir.path().join("big.txt"), huge.replace("0123", "abcd")).unwrap();
        let work_diff = tokio::time::timeout(
            std::time::Duration::from_secs(5),
            get_repo_diff(dir.path(), ".", Some("big.txt"), false),
        )
        .await
        .expect("large working diff timed out")
        .unwrap();
        assert!(work_diff.diff.contains("[diff truncated"));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn newline_filename_does_not_corrupt_other_files_in_structured_diff() {
        let dir = tempdir().unwrap();
        let init = StdCommand::new("git")
            .args(["init", "-b", "main"])
            .current_dir(dir.path())
            .output()
            .unwrap();
        assert!(init.status.success());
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

        let nl_name = "a\nb.txt";
        std::fs::write(dir.path().join(nl_name), "old-nl\n").unwrap();
        std::fs::write(dir.path().join("z.txt"), "old-z\n").unwrap();
        StdCommand::new("git")
            .args(["add", "-A"])
            .current_dir(dir.path())
            .output()
            .unwrap();
        StdCommand::new("git")
            .args(["commit", "-m", "init"])
            .current_dir(dir.path())
            .output()
            .unwrap();

        std::fs::write(dir.path().join(nl_name), "new-nl\n").unwrap();
        std::fs::write(dir.path().join("z.txt"), "new-z\n").unwrap();

        let sdiff = get_structured_diff(dir.path(), ".", None, false, None)
            .await
            .unwrap();
        let nl_entry = sdiff.files.iter().find(|f| f.path == nl_name).unwrap();
        let z_entry = sdiff.files.iter().find(|f| f.path == "z.txt").unwrap();
        assert_eq!(nl_entry.old_content, "old-nl\n");
        assert_eq!(nl_entry.new_content, "new-nl\n");
        assert_eq!(z_entry.old_content, "old-z\n");
        assert_eq!(z_entry.new_content, "new-z\n");
    }

    #[tokio::test]
    async fn commit_diff_includes_merge_commit_changes_via_first_parent() {
        let dir = tempdir().unwrap();
        let run_git = |args: &[&str]| {
            let out = StdCommand::new("git")
                .args(args)
                .current_dir(dir.path())
                .output()
                .unwrap();
            assert!(
                out.status.success(),
                "git {:?} failed: {}",
                args,
                String::from_utf8_lossy(&out.stderr)
            );
        };
        run_git(&["init", "-b", "main"]);
        run_git(&["config", "user.email", "test@harbor.dev"]);
        run_git(&["config", "user.name", "Harbor Test"]);

        std::fs::write(dir.path().join("base.txt"), "base\n").unwrap();
        run_git(&["add", "-A"]);
        run_git(&["commit", "-m", "base"]);

        run_git(&["checkout", "-b", "feat"]);
        std::fs::write(dir.path().join("feat.txt"), "from-feat\n").unwrap();
        run_git(&["add", "-A"]);
        run_git(&["commit", "-m", "add feat"]);

        run_git(&["checkout", "main"]);
        run_git(&["merge", "--no-ff", "feat", "-m", "merge feat"]);

        let log = get_repo_log(dir.path(), ".", 5).await.unwrap();
        let merge_hash = &log.commits[0].hash;
        assert_eq!(log.commits[0].subject, "merge feat");

        let commit_diff = get_commit_diff(dir.path(), ".", merge_hash).await.unwrap();
        assert!(commit_diff.diff.contains("feat.txt"));
        assert!(commit_diff.diff.contains("from-feat"));

        let sdiff = get_structured_diff(dir.path(), ".", None, false, Some(merge_hash))
            .await
            .unwrap();
        assert!(sdiff.files.iter().any(|f| f.path == "feat.txt"));
    }
}
