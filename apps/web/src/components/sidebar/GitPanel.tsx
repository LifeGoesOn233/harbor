import {
  ArrowDown,
  ArrowUp,
  Check,
  ChevronDown,
  ChevronRight,
  GitBranch,
  GitCommitHorizontal,
  GitCompareArrows,
  Minus,
  Plus,
  RefreshCw,
  RotateCcw,
} from "lucide-react";
import type {
  GitBranchesResponse,
  GitCommitEntry,
  GitFileStatusKind,
  GitSyncAction,
  RepoGitStatus,
} from "../../generated";
import { FileTypeIcon } from "../icons/FileTypeIcon";

export interface RepoLogCache {
  commits: GitCommitEntry[];
  loading: boolean;
  loaded: boolean;
  error: string | null;
}

export interface RepoBranchCache {
  data: GitBranchesResponse | null;
  loading: boolean;
  error: string | null;
}

export interface RepoFeedback {
  kind: "ok" | "err";
  text: string;
}

function statusLetter(kind: GitFileStatusKind): { char: string; cls: string } {
  switch (kind) {
    case "added":
      return { char: "A", cls: "git-badge-add" };
    case "deleted":
      return { char: "D", cls: "git-badge-del" };
    case "renamed":
      return { char: "R", cls: "git-badge-mod" };
    case "untracked":
      return { char: "?", cls: "git-badge-new" };
    case "conflicted":
      return { char: "U", cls: "git-badge-del" };
    default:
      return { char: "M", cls: "git-badge-mod" };
  }
}

interface GitPanelProps {
  sessionId: string;
  supportsGit: boolean;
  gitLoading: boolean;
  gitError: string | null;
  gitRepos: RepoGitStatus[];
  repoLogs: Record<string, RepoLogCache>;
  repoBranches: Record<string, RepoBranchCache>;
  branchPickerRepo: string | null;
  newBranchInputs: Record<string, string>;
  commitInputs: Record<string, string>;
  repoBusy: Record<string, boolean>;
  repoFeedback: Record<string, RepoFeedback>;
  confirmDiscardKey: string | null;
  isRepoExpanded: (repo: RepoGitStatus) => boolean;
  onToggleRepoCard: (repo: RepoGitStatus) => void;
  onToggleBranchPicker: (repoRelPath: string) => void;
  onSetNewBranchInput: (repoRelPath: string, value: string) => void;
  onSetCommitInput: (repoRelPath: string, value: string) => void;
  onStage: (repoRelPath: string, paths: string[]) => void;
  onUnstage: (repoRelPath: string, paths: string[]) => void;
  onDiscard: (repoRelPath: string, filePath: string, untracked: boolean) => void;
  onCommit: (repo: RepoGitStatus, hasStaged: boolean) => void;
  onCheckout: (repoRelPath: string, branch: string, create?: boolean) => void;
  onSync: (repoRelPath: string, action: GitSyncAction) => void;
  onSelectDiff: (
    repoRelPath: string,
    filePath?: string,
    staged?: boolean,
    opts?: { pin?: boolean },
  ) => void;
  onSelectCommitDiff: (
    repoRelPath: string,
    commitHash: string,
    opts?: { pin?: boolean },
  ) => void;
  onDragStartDiff?: (
    sessionId: string,
    repoRelPath: string,
    filePath?: string,
    staged?: boolean,
  ) => void;
  onDragEndWorkbench?: () => void;
}

export function GitPanel({
  sessionId,
  supportsGit,
  gitLoading,
  gitError,
  gitRepos,
  repoLogs,
  repoBranches,
  branchPickerRepo,
  newBranchInputs,
  commitInputs,
  repoBusy,
  repoFeedback,
  confirmDiscardKey,
  isRepoExpanded,
  onToggleRepoCard,
  onToggleBranchPicker,
  onSetNewBranchInput,
  onSetCommitInput,
  onStage,
  onUnstage,
  onDiscard,
  onCommit,
  onCheckout,
  onSync,
  onSelectDiff,
  onSelectCommitDiff,
  onDragStartDiff,
  onDragEndWorkbench,
}: GitPanelProps) {
  if (!supportsGit) {
    return (
      <div
        data-testid="git-unsupported-state"
        style={{ padding: 10, color: "var(--text-muted)", fontSize: "var(--ui-text-12)" }}
      >
        Git is not supported for this session.
      </div>
    );
  }
  if (gitError) {
    return <div className="error-banner">{gitError}</div>;
  }
  if (gitLoading && gitRepos.length === 0) {
    return (
      <div style={{ padding: 10, color: "var(--text-muted)" }}>
        Inspecting Git repositories…
      </div>
    );
  }
  if (gitRepos.length === 0) {
    return (
      <div
        data-testid="git-empty-state"
        style={{ padding: 10, color: "var(--text-muted)", fontSize: "var(--ui-text-12)" }}
      >
        No Git repositories detected in this directory.
      </div>
    );
  }

  const visibleGitRepos = [...gitRepos].sort(
    (a, b) => (b.changes.length > 0 ? 1 : 0) - (a.changes.length > 0 ? 1 : 0),
  );

  return (
    <div className="git-panel">
      {visibleGitRepos.map((repo) => {
        const expandedNow = isRepoExpanded(repo);
        const busy = Boolean(repoBusy[repo.rel_path]);
        const feedback = repoFeedback[repo.rel_path];
        const stagedFiles = repo.changes.filter((c) => c.staged);
        const unstagedFiles = repo.changes.filter((c) => c.unstaged);
        const branchPickerOpen = branchPickerRepo === repo.rel_path;
        const branchCache = repoBranches[repo.rel_path];
        const logCache = repoLogs[repo.rel_path];
        const commitMsg = commitInputs[repo.rel_path] ?? "";
        const newBranchName = newBranchInputs[repo.rel_path] ?? "";

        return (
          <div
            key={repo.rel_path}
            className={`repo-card ${expandedNow ? "repo-card-open" : ""}`}
            data-repo-path={repo.rel_path}
          >
            <div
              className="repo-header-row"
              role="button"
              tabIndex={0}
              onClick={() => onToggleRepoCard(repo)}
              onKeyDown={(e) => {
                if (e.key === "Enter" || e.key === " ") {
                  e.preventDefault();
                  onToggleRepoCard(repo);
                }
              }}
              aria-expanded={expandedNow}
              title={`Expand/collapse ${repo.name} (${repo.rel_path})`}
            >
              <div className="repo-title-wrap">
                {expandedNow ? (
                  <ChevronDown size={13} className="repo-chevron" />
                ) : (
                  <ChevronRight size={13} className="repo-chevron" />
                )}
                <GitBranch size={13} color="var(--text-secondary)" style={{ flexShrink: 0 }} />
                <span className="repo-name">{repo.name}</span>
              </div>

              <div className="repo-header-actions" onClick={(e) => e.stopPropagation()}>
                {repo.changes.length > 0 && (
                  <span className="tag tag-warn" title={`${repo.changes.length} changed file(s)`}>
                    {repo.changes.length}
                  </span>
                )}
                <button
                  type="button"
                  className="icon-btn repo-act-btn"
                  disabled={busy}
                  onClick={() => onSync(repo.rel_path, "fetch")}
                  title="git fetch --prune"
                  aria-label={`Fetch ${repo.name}`}
                >
                  <RefreshCw size={11} className={busy ? "spin-icon" : ""} />
                </button>
                <button
                  type="button"
                  className="icon-btn repo-act-btn"
                  disabled={busy}
                  onClick={() => onSync(repo.rel_path, "pull")}
                  title="git pull --ff-only"
                  aria-label={`Pull ${repo.name}`}
                >
                  <ArrowDown size={11} />
                </button>
                <button
                  type="button"
                  className="icon-btn repo-act-btn"
                  disabled={busy}
                  onClick={() => onSync(repo.rel_path, "push")}
                  title="git push"
                  aria-label={`Push ${repo.name}`}
                >
                  <ArrowUp size={11} />
                </button>
              </div>
            </div>

            <div className="repo-meta-row">
              <button
                type="button"
                className={`repo-branch-pill ${branchPickerOpen ? "active" : ""}`}
                onClick={() => onToggleBranchPicker(repo.rel_path)}
                title={`${repo.branch ?? "detached"} — Click to switch or create branch`}
              >
                <span className="repo-branch-text">{repo.branch ?? "detached"}</span>
                <ChevronDown size={11} style={{ flexShrink: 0 }} />
              </button>

              {(repo.ahead > 0 || repo.behind > 0) && (
                <span className="tag repo-ab-tag" title="Ahead / Behind upstream">
                  ↑{repo.ahead} ↓{repo.behind}
                </span>
              )}

              {repo.is_worktree && (
                <span
                  className="tag repo-wt-tag"
                  title={
                    repo.common_git_dir ? `worktree → ${repo.common_git_dir}` : "Linked git worktree"
                  }
                >
                  wt
                </span>
              )}
            </div>

            {branchPickerOpen && (
              <div className="git-branch-popover">
                <div className="git-branch-create">
                  <input
                    type="text"
                    className="git-inline-input"
                    value={newBranchName}
                    onChange={(e) => onSetNewBranchInput(repo.rel_path, e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        e.preventDefault();
                        onCheckout(repo.rel_path, newBranchName, true);
                      }
                    }}
                    placeholder="New branch name…"
                    disabled={busy}
                  />
                  <button
                    type="button"
                    className="mini-action-btn accent"
                    disabled={busy || !newBranchName.trim()}
                    onClick={() => onCheckout(repo.rel_path, newBranchName, true)}
                  >
                    Create
                  </button>
                </div>

                {branchCache?.loading ? (
                  <div className="git-muted-note">Loading branches…</div>
                ) : branchCache?.error ? (
                  <div className="git-inline-err">{branchCache.error}</div>
                ) : (branchCache?.data?.branches.length ?? 0) === 0 ? (
                  <div className="git-muted-note">No local branches</div>
                ) : (
                  <div className="git-branch-list">
                    {branchCache?.data?.branches.map((b) => (
                      <button
                        key={b.name}
                        type="button"
                        className={`tree-row git-branch-item ${b.current ? "active" : ""}`}
                        disabled={busy || b.current}
                        onClick={() => onCheckout(repo.rel_path, b.name, false)}
                        title={b.subject ? `${b.name}: ${b.subject}` : b.name}
                      >
                        <span className="tree-name">{b.name}</span>
                        {b.current ? (
                          <Check size={12} color="var(--accent)" style={{ flexShrink: 0 }} />
                        ) : (
                          b.commit_short && <span className="commit-hash">{b.commit_short}</span>
                        )}
                      </button>
                    ))}
                  </div>
                )}
              </div>
            )}

            {feedback && (
              <div className={feedback.kind === "err" ? "git-inline-err" : "git-inline-ok"}>
                <span>{feedback.text}</span>
              </div>
            )}

            {expandedNow && (
              <div className="repo-body">
                {repo.changes.length > 0 ? (
                  <>
                    <div className="git-commit-box">
                      <input
                        type="text"
                        className="git-inline-input"
                        value={commitMsg}
                        onChange={(e) => onSetCommitInput(repo.rel_path, e.target.value)}
                        onKeyDown={(e) => {
                          if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
                            e.preventDefault();
                            onCommit(repo, stagedFiles.length > 0);
                          }
                        }}
                        placeholder="Commit message…"
                        aria-label={`Commit message for ${repo.name}`}
                        disabled={busy}
                      />
                      <button
                        type="button"
                        className="mini-action-btn accent"
                        disabled={busy || !commitMsg.trim()}
                        onClick={() => onCommit(repo, stagedFiles.length > 0)}
                        title={
                          stagedFiles.length > 0
                            ? "Commit staged changes (Ctrl/Cmd+Enter)"
                            : "Stage all & commit changes (Ctrl/Cmd+Enter)"
                        }
                      >
                        {stagedFiles.length > 0 ? "Commit" : "Stage & Commit"}
                      </button>
                    </div>

                    {stagedFiles.length > 0 && (
                      <div className="git-subsection" data-git-section="staged">
                        <div className="git-subsection-head">
                          <span>Staged ({stagedFiles.length})</span>
                          <button
                            type="button"
                            className="mini-link-btn"
                            disabled={busy}
                            onClick={() => onUnstage(repo.rel_path, [])}
                          >
                            Unstage all
                          </button>
                        </div>
                        {stagedFiles.map((chg) => {
                          const badge = statusLetter(chg.status);
                          return (
                            <div key={`staged-${chg.path}`} className="git-file-row">
                              <button
                                type="button"
                                className="tree-row git-file-main"
                                draggable
                                onDragStart={(e) => {
                                  e.dataTransfer.effectAllowed = "copyMove";
                                  e.dataTransfer.setData(
                                    "text/plain",
                                    `diff:${sessionId}:${repo.rel_path}:${chg.path}`,
                                  );
                                  onDragStartDiff?.(sessionId, repo.rel_path, chg.path, true);
                                }}
                                onDragEnd={() => onDragEndWorkbench?.()}
                                onClick={() => onSelectDiff(repo.rel_path, chg.path, true)}
                                onDoubleClick={() =>
                                  onSelectDiff(repo.rel_path, chg.path, true, { pin: true })
                                }
                                title={`Staged: ${chg.path}`}
                              >
                                <FileTypeIcon path={chg.path} size={12} />
                                <span className="tree-name">{chg.path}</span>
                                <span className={`git-badge ${badge.cls}`}>{badge.char}</span>
                              </button>
                              <div className="git-file-actions">
                                <button
                                  type="button"
                                  className="icon-btn git-row-act"
                                  disabled={busy}
                                  onClick={() => onUnstage(repo.rel_path, [chg.path])}
                                  title={`Unstage ${chg.path}`}
                                  aria-label={`Unstage ${chg.path}`}
                                >
                                  <Minus size={11} />
                                </button>
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    )}

                    {unstagedFiles.length > 0 && (
                      <div className="git-subsection" data-git-section="changes">
                        <div className="git-subsection-head">
                          <span>Changes ({unstagedFiles.length})</span>
                          <div style={{ display: "inline-flex", gap: 6 }}>
                            <button
                              type="button"
                              className="mini-link-btn"
                              onClick={() => onSelectDiff(repo.rel_path, undefined, false)}
                              title="View full unstaged diff"
                            >
                              Full Diff
                            </button>
                            <button
                              type="button"
                              className="mini-link-btn"
                              disabled={busy}
                              onClick={() => onStage(repo.rel_path, [])}
                            >
                              Stage all
                            </button>
                          </div>
                        </div>
                        {unstagedFiles.map((chg) => {
                          const badge = statusLetter(chg.status);
                          const discardKey = `${repo.rel_path}::${chg.path}`;
                          const confirmingDiscard = confirmDiscardKey === discardKey;
                          return (
                            <div key={`unstaged-${chg.path}`} className="git-file-row">
                              <button
                                type="button"
                                className="tree-row git-file-main"
                                draggable
                                onDragStart={(e) => {
                                  e.dataTransfer.effectAllowed = "copyMove";
                                  e.dataTransfer.setData(
                                    "text/plain",
                                    `diff:${sessionId}:${repo.rel_path}:${chg.path}`,
                                  );
                                  onDragStartDiff?.(sessionId, repo.rel_path, chg.path, false);
                                }}
                                onDragEnd={() => onDragEndWorkbench?.()}
                                onClick={() => onSelectDiff(repo.rel_path, chg.path, false)}
                                onDoubleClick={() =>
                                  onSelectDiff(repo.rel_path, chg.path, false, { pin: true })
                                }
                                title={chg.path}
                              >
                                <FileTypeIcon path={chg.path} size={12} />
                                <span className="tree-name">{chg.path}</span>
                                <span className={`git-badge ${badge.cls}`}>{badge.char}</span>
                              </button>
                              <div className="git-file-actions">
                                <button
                                  type="button"
                                  className="icon-btn git-row-act"
                                  disabled={busy}
                                  onClick={() => onStage(repo.rel_path, [chg.path])}
                                  title={`Stage ${chg.path}`}
                                  aria-label={`Stage ${chg.path}`}
                                >
                                  <Plus size={11} />
                                </button>
                                <button
                                  type="button"
                                  className={`icon-btn git-row-act ${confirmingDiscard ? "danger-confirm" : ""}`}
                                  disabled={busy}
                                  onClick={() =>
                                    onDiscard(
                                      repo.rel_path,
                                      chg.path,
                                      chg.status === "untracked",
                                    )
                                  }
                                  title={
                                    confirmingDiscard
                                      ? "Click again to confirm discard!"
                                      : `Discard changes to ${chg.path}`
                                  }
                                  aria-label={`Discard ${chg.path}`}
                                >
                                  {confirmingDiscard ? (
                                    <Check size={11} />
                                  ) : (
                                    <RotateCcw size={11} />
                                  )}
                                </button>
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </>
                ) : (
                  <div className="git-clean-line">
                    <span>Working tree clean</span>
                    {stagedFiles.length === 0 && (
                      <button
                        type="button"
                        className="mini-link-btn"
                        onClick={() => onSelectDiff(repo.rel_path, undefined, false)}
                        title="Open repo diff"
                      >
                        <GitCompareArrows size={11} />
                      </button>
                    )}
                  </div>
                )}

                <div className="git-subsection" data-git-section="commits">
                  <div className="git-subsection-head">
                    <span style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
                      <GitCommitHorizontal size={11} />
                      Recent Commits
                    </span>
                  </div>
                  {logCache?.loading && logCache.commits.length === 0 ? (
                    <div className="git-muted-note">Loading commits…</div>
                  ) : logCache?.error ? (
                    <div className="git-inline-err">{logCache.error}</div>
                  ) : (logCache?.commits.length ?? 0) === 0 ? (
                    <div className="git-muted-note">No commits yet</div>
                  ) : (
                    logCache?.commits.map((c) => (
                      <button
                        key={c.hash}
                        type="button"
                        className="tree-row git-commit-row"
                        onClick={() => onSelectCommitDiff(repo.rel_path, c.hash)}
                        onDoubleClick={() =>
                          onSelectCommitDiff(repo.rel_path, c.hash, { pin: true })
                        }
                        title={`${c.short_hash} · ${c.author} (${c.relative_time})\n${c.subject}`}
                      >
                        <span className="commit-hash">{c.short_hash}</span>
                        <span className="tree-name commit-subject">{c.subject}</span>
                        <span className="commit-time">{c.relative_time}</span>
                      </button>
                    ))
                  )}
                </div>
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}
