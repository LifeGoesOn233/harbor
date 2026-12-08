import { FileContextActions } from "./FileContextActions";
import { ViewportContextMenu } from "./ViewportContextMenu";
import {
  ArrowDown,
  ArrowUp,
  Check,
  ChevronDown,
  ChevronRight,
  FolderOpen,
  GitBranch,
  GitCommitHorizontal,
  GitCompareArrows,
  Minus,
  Plus,
  RefreshCw,
  RotateCcw,
  Send,
} from "lucide-react";
import { memo, useCallback, useEffect, useRef, useState } from "react";
import { harborApi } from "../api/client";
import { canOpenOwnedPath, openOwnedPath } from "../api/desktopPaths";
import { isSessionStopped } from "../utils/sessionStatus";
import type {
  FsEntry,
  GitBranchesResponse,
  GitCommitEntry,
  GitFileStatusKind,
  GitSyncAction,
  RepoGitStatus,
  SessionSummary,
} from "../generated";
import { FileTypeIcon, FolderTypeIcon } from "./icons/FileTypeIcon";
import { TodoPanel } from "./TodoPanel";

type RightTab = "files" | "git" | "todo";

interface RepoLogCache {
  commits: GitCommitEntry[];
  loading: boolean;
  loaded: boolean;
  error: string | null;
}

interface RepoBranchCache {
  data: GitBranchesResponse | null;
  loading: boolean;
  error: string | null;
}

interface RepoFeedback {
  kind: "ok" | "err";
  text: string;
}

interface ExplorerCacheEntry {
  dirMap: Record<string, FsEntry[]>;
  expanded: Record<string, boolean>;
  gitRepos: RepoGitStatus[];
  hasLoadedGit: boolean;
}

interface RightSidebarProps {
  session: SessionSummary | null;
  activeFilePath: string | null;
  requestedTab?: { tab: RightTab; seq: number } | null;
  onOpenNewSession: () => void;
  onSelectFile: (
    relPath: string,
    opts?: { startLine?: number; endLine?: number; pin?: boolean },
  ) => void;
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
  onQuickPasteRef: (relPath: string) => void;
  onSendToTui?: (text: string) => void;
  onDragStartFile?: (sessionId: string, relPath: string) => void;
  onDragStartDiff?: (
    sessionId: string,
    repoRelPath: string,
    filePath?: string,
    staged?: boolean,
  ) => void;
  onDragEndWorkbench?: () => void;
}

function formatGitErr(err: unknown): string {
  const status =
    typeof err === "object" && err !== null && "status" in err
      ? (err as { status?: number }).status
      : undefined;
  const msg = err instanceof Error ? err.message : String(err);
  if (status === 404) {
    return "Git action unavailable on running daemon — restart harbor-daemon to enable";
  }
  return msg;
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

export const RightSidebar = memo(function RightSidebar({
  session,
  activeFilePath,
  requestedTab,
  onOpenNewSession,
  onSelectFile,
  onSelectDiff,
  onSelectCommitDiff,
  onQuickPasteRef,
  onSendToTui,
  onDragStartFile,
  onDragStartDiff,
  onDragEndWorkbench,
}: RightSidebarProps) {
  const [tab, setTab] = useState<RightTab>("files");
  const [todoRefreshSeq, setTodoRefreshSeq] = useState(0);
  const [dirMap, setDirMap] = useState<Record<string, FsEntry[]>>({});
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [fsError, setFsError] = useState<string | null>(null);
  const [fileMenu, setFileMenu] = useState<{ x: number; y: number; sessionId: string; relPath: string; isDirectory: boolean } | null>(null);
  useEffect(() => setFileMenu(null), [session?.id, tab]);
  const [loadingRoot, setLoadingRoot] = useState(false);

  const [gitRepos, setGitRepos] = useState<RepoGitStatus[]>([]);
  const [gitLoading, setGitLoading] = useState(false);
  const [gitError, setGitError] = useState<string | null>(null);
  const [repoExpanded, setRepoExpanded] = useState<Record<string, boolean>>({});
  const [repoLogs, setRepoLogs] = useState<Record<string, RepoLogCache>>({});
  const [repoBranches, setRepoBranches] = useState<Record<string, RepoBranchCache>>({});
  const [branchPickerRepo, setBranchPickerRepo] = useState<string | null>(null);
  const [newBranchInputs, setNewBranchInputs] = useState<Record<string, string>>({});
  const [commitInputs, setCommitInputs] = useState<Record<string, string>>({});
  const [repoBusy, setRepoBusy] = useState<Record<string, boolean>>({});
  const [repoFeedback, setRepoFeedback] = useState<Record<string, RepoFeedback>>({});
  const [confirmDiscardKey, setConfirmDiscardKey] = useState<string | null>(null);

  const cacheRef = useRef<Record<string, ExplorerCacheEntry>>({});
  const sessionId = session?.id ?? null;
  const supportsFsList = Boolean(session?.capabilities.fs_list);
  const supportsGit = Boolean(session?.capabilities.git);
  const isStopped = Boolean(session && isSessionStopped(session));

  const activeContextRef = useRef<string | null>(sessionId);
  activeContextRef.current = sessionId;
  const lastRequestedTabSeqRef = useRef(0);

  const updateCache = useCallback((key: string, patch: Partial<ExplorerCacheEntry>) => {
    const prev = cacheRef.current[key] ?? {
      dirMap: {},
      expanded: {},
      gitRepos: [],
      hasLoadedGit: false,
    };
    cacheRef.current[key] = { ...prev, ...patch };
  }, []);

  const loadDir = useCallback(
    async (relPath: string, opts?: { silent?: boolean }) => {
      if (!sessionId || !supportsFsList) return;
      const requestKey = sessionId;
      if (relPath === "" && !opts?.silent) {
        setLoadingRoot(true);
      }
      setFsError(null);
      try {
        const res = await harborApi.listSessionFiles(sessionId, relPath);
        if (activeContextRef.current !== requestKey) return;
        setDirMap((prev) => {
          const next = { ...prev, [relPath]: res.entries };
          updateCache(requestKey, { dirMap: next });
          return next;
        });
      } catch (err) {
        if (activeContextRef.current !== requestKey) return;
        setFsError(err instanceof Error ? err.message : String(err));
      } finally {
        if (relPath === "" && activeContextRef.current === requestKey) {
          setLoadingRoot(false);
        }
      }
    },
    [sessionId, supportsFsList, updateCache],
  );

  const loadGitStatus = useCallback(
    async (opts?: { silent?: boolean }) => {
      if (!sessionId || !supportsGit) {
        setGitRepos([]);
        return;
      }
      const requestKey = sessionId;
      if (!opts?.silent) {
        setGitLoading(true);
      }
      setGitError(null);
      try {
        const res = await harborApi.getSessionGitStatus(sessionId);
        if (activeContextRef.current !== requestKey) return;
        setGitRepos(res.repos);
        updateCache(requestKey, { gitRepos: res.repos, hasLoadedGit: true });
      } catch (err) {
        if (activeContextRef.current !== requestKey) return;
        setGitError(err instanceof Error ? err.message : String(err));
      } finally {
        if (activeContextRef.current === requestKey) {
          setGitLoading(false);
        }
      }
    },
    [sessionId, supportsGit, updateCache],
  );

  const loadRepoLog = useCallback(
    async (repoRelPath: string, opts?: { force?: boolean }) => {
      if (!sessionId || !supportsGit) return;
      const requestKey = sessionId;
      if (!opts?.force && repoLogs[repoRelPath]?.loading) return;
      setRepoLogs((prev) => ({
        ...prev,
        [repoRelPath]: {
          commits: prev[repoRelPath]?.commits ?? [],
          loading: true,
          loaded: prev[repoRelPath]?.loaded ?? false,
          error: null,
        },
      }));
      try {
        const res = await harborApi.getSessionGitLog(sessionId, repoRelPath, 12);
        if (activeContextRef.current !== requestKey) return;
        setRepoLogs((prev) => ({
          ...prev,
          [repoRelPath]: {
            commits: res.commits,
            loading: false,
            loaded: true,
            error: null,
          },
        }));
      } catch (err) {
        if (activeContextRef.current !== requestKey) return;
        setRepoLogs((prev) => ({
          ...prev,
          [repoRelPath]: {
            commits: prev[repoRelPath]?.commits ?? [],
            loading: false,
            loaded: true,
            error: formatGitErr(err),
          },
        }));
      }
    },
    [sessionId, supportsGit],
  );

  const loadRepoBranches = useCallback(
    async (repoRelPath: string) => {
      if (!sessionId || !supportsGit) return;
      const requestKey = sessionId;
      setRepoBranches((prev) => ({
        ...prev,
        [repoRelPath]: {
          data: prev[repoRelPath]?.data ?? null,
          loading: true,
          error: null,
        },
      }));
      try {
        const data = await harborApi.getSessionGitBranches(sessionId, repoRelPath);
        if (activeContextRef.current !== requestKey) return;
        setRepoBranches((prev) => ({
          ...prev,
          [repoRelPath]: { data, loading: false, error: null },
        }));
      } catch (err) {
        if (activeContextRef.current !== requestKey) return;
        setRepoBranches((prev) => ({
          ...prev,
          [repoRelPath]: {
            data: prev[repoRelPath]?.data ?? null,
            loading: false,
            error: formatGitErr(err),
          },
        }));
      }
    },
    [sessionId, supportsGit],
  );

  useEffect(() => {
    setFsError(null);
    setGitError(null);
    setRepoExpanded({});
    setRepoLogs({});
    setRepoBranches({});
    setBranchPickerRepo(null);
    setRepoBusy({});
    setRepoFeedback({});
    setConfirmDiscardKey(null);
    if (!sessionId) {
      setDirMap({});
      setExpanded({});
      setGitRepos([]);
      setLoadingRoot(false);
      setGitLoading(false);
      return;
    }

    const cached = cacheRef.current[sessionId];
    if (cached) {
      setDirMap(cached.dirMap);
      setExpanded(cached.expanded);
      setGitRepos(cached.gitRepos);
      setLoadingRoot(false);
      setGitLoading(false);
      void loadDir("", { silent: Boolean(cached.dirMap[""]) });
      if (supportsGit) {
        void loadGitStatus({ silent: cached.hasLoadedGit });
      } else {
        setGitRepos([]);
      }
    } else {
      setDirMap({});
      setExpanded({});
      setGitRepos([]);
      void loadDir("");
      if (supportsGit) {
        void loadGitStatus();
      }
    }
  }, [sessionId, supportsGit, loadDir, loadGitStatus]);

  useEffect(() => {
    if (!requestedTab || requestedTab.seq === lastRequestedTabSeqRef.current) return;
    lastRequestedTabSeqRef.current = requestedTab.seq;
    setTab(requestedTab.tab);
    if (requestedTab.tab === "git" && supportsGit) {
      void loadGitStatus({ silent: true });
    }
  }, [requestedTab, supportsGit, loadGitStatus]);

  useEffect(() => {
    if (tab !== "git" || !supportsGit) return;
    const onFocus = () => {
      void loadGitStatus({ silent: true });
    };
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [tab, supportsGit, loadGitStatus]);

  useEffect(() => {
    if (tab !== "git" || !supportsGit || !sessionId || gitRepos.length === 0) return;
    for (const repo of gitRepos) {
      const isOpen = repoExpanded[repo.rel_path] ?? (repo.changes.length > 0 || gitRepos.length === 1);
      if (isOpen) {
        const cache = repoLogs[repo.rel_path];
        if (!cache?.loaded && !cache?.loading) {
          void loadRepoLog(repo.rel_path);
        }
      }
    }
  }, [tab, supportsGit, sessionId, gitRepos, repoExpanded, repoLogs, loadRepoLog]);

  const setTransientRepoFeedback = useCallback(
    (repoRelPath: string, feedback: RepoFeedback) => {
      setRepoFeedback((prev) => ({ ...prev, [repoRelPath]: feedback }));
      if (feedback.kind === "ok") {
        window.setTimeout(() => {
          setRepoFeedback((prev) => {
            if (prev[repoRelPath]?.text !== feedback.text) return prev;
            const next = { ...prev };
            delete next[repoRelPath];
            return next;
          });
        }, 2800);
      }
    },
    [],
  );

  const isRepoExpanded = (repo: RepoGitStatus) =>
    repoExpanded[repo.rel_path] ?? (repo.changes.length > 0 || gitRepos.length === 1);

  const toggleRepoCard = (repo: RepoGitStatus) => {
    const nextOpen = !isRepoExpanded(repo);
    setRepoExpanded((prev) => ({ ...prev, [repo.rel_path]: nextOpen }));
    if (nextOpen && !repoLogs[repo.rel_path]?.loaded) {
      void loadRepoLog(repo.rel_path);
    }
  };

  const toggleBranchPicker = (repoRelPath: string) => {
    const next = branchPickerRepo === repoRelPath ? null : repoRelPath;
    setBranchPickerRepo(next);
    if (next) {
      void loadRepoBranches(repoRelPath);
    }
  };

  const refreshGitAndExpandedLogs = useCallback(
    async (opts?: { forceRepo?: string }) => {
      await loadGitStatus({ silent: gitRepos.length > 0 });
      if (opts?.forceRepo) {
        await loadRepoLog(opts.forceRepo, { force: true });
        if (branchPickerRepo === opts.forceRepo) {
          await loadRepoBranches(opts.forceRepo);
        }
        return;
      }
      for (const repo of gitRepos) {
        if (repoExpanded[repo.rel_path] ?? (repo.changes.length > 0 || gitRepos.length === 1)) {
          void loadRepoLog(repo.rel_path, { force: true });
        }
      }
    },
    [
      loadGitStatus,
      loadRepoLog,
      loadRepoBranches,
      gitRepos,
      repoExpanded,
      branchPickerRepo,
    ],
  );

  const runRepoAction = async (
    repoRelPath: string,
    fn: () => Promise<{ summary: string }>,
    opts?: { refreshLog?: boolean; refreshBranches?: boolean; clearCommitMsg?: boolean },
  ): Promise<boolean> => {
    if (!sessionId || repoBusy[repoRelPath]) return false;
    setRepoExpanded((prev) => ({ ...prev, [repoRelPath]: true }));
    setRepoBusy((prev) => ({ ...prev, [repoRelPath]: true }));
    setConfirmDiscardKey(null);
    setRepoFeedback((prev) => {
      const next = { ...prev };
      delete next[repoRelPath];
      return next;
    });
    try {
      const res = await fn();
      if (opts?.clearCommitMsg) {
        setCommitInputs((prev) => ({ ...prev, [repoRelPath]: "" }));
      }
      if (res.summary) {
        setTransientRepoFeedback(repoRelPath, { kind: "ok", text: res.summary });
      }
      await loadGitStatus({ silent: true });
      if (opts?.refreshLog) {
        await loadRepoLog(repoRelPath, { force: true });
      }
      if (opts?.refreshBranches) {
        await loadRepoBranches(repoRelPath);
      }
      return true;
    } catch (err) {
      setTransientRepoFeedback(repoRelPath, { kind: "err", text: formatGitErr(err) });
      return false;
    } finally {
      setRepoBusy((prev) => ({ ...prev, [repoRelPath]: false }));
    }
  };

  const handleStage = (repoRelPath: string, paths: string[]) => {
    if (!sessionId) return;
    void runRepoAction(repoRelPath, () =>
      harborApi.stageSessionGit(sessionId, { repo_rel_path: repoRelPath, paths }),
    );
  };

  const handleUnstage = (repoRelPath: string, paths: string[]) => {
    if (!sessionId) return;
    void runRepoAction(repoRelPath, () =>
      harborApi.unstageSessionGit(sessionId, { repo_rel_path: repoRelPath, paths }),
    );
  };

  const handleDiscard = (repoRelPath: string, filePath: string, untracked: boolean) => {
    if (!sessionId) return;
    const key = `${repoRelPath}::${filePath}`;
    if (confirmDiscardKey !== key) {
      setConfirmDiscardKey(key);
      return;
    }
    setConfirmDiscardKey(null);
    void runRepoAction(repoRelPath, () =>
      harborApi.discardSessionGit(sessionId, {
        repo_rel_path: repoRelPath,
        path: filePath,
        untracked,
      }),
    );
  };

  const handleCommit = (repo: RepoGitStatus, hasStaged: boolean) => {
    if (!sessionId) return;
    const msg = (commitInputs[repo.rel_path] ?? "").trim();
    if (!msg) {
      setTransientRepoFeedback(repo.rel_path, {
        kind: "err",
        text: "Enter a commit message first",
      });
      return;
    }
    void runRepoAction(
      repo.rel_path,
      () =>
        harborApi.commitSessionGit(sessionId, {
          repo_rel_path: repo.rel_path,
          message: msg,
          stage_all: !hasStaged,
        }),
      { refreshLog: true, clearCommitMsg: true },
    );
  };

  const handleCheckout = (repoRelPath: string, branch: string, create = false) => {
    if (!sessionId) return;
    const trimmed = branch.trim();
    if (!trimmed) return;
    void runRepoAction(
      repoRelPath,
      () =>
        harborApi.checkoutSessionGit(sessionId, {
          repo_rel_path: repoRelPath,
          branch: trimmed,
          create,
        }),
      { refreshLog: true, refreshBranches: true },
    ).then((ok) => {
      if (!ok) return;
      if (create) {
        setNewBranchInputs((prev) => ({ ...prev, [repoRelPath]: "" }));
      }
      setBranchPickerRepo(null);
    });
  };

  const handleSync = (repoRelPath: string, action: GitSyncAction) => {
    if (!sessionId) return;
    void runRepoAction(
      repoRelPath,
      () =>
        harborApi.syncSessionGit(sessionId, {
          repo_rel_path: repoRelPath,
          action,
        }),
      { refreshLog: action !== "push" },
    );
  };

  const toggleDir = (relPath: string) => {
    if (!sessionId) return;
    const isOpen = Boolean(expanded[relPath]);
    const nextExpanded = { ...expanded, [relPath]: !isOpen };
    setExpanded(nextExpanded);
    updateCache(sessionId, { expanded: nextExpanded });
    if (!isOpen && !dirMap[relPath]) {
      void loadDir(relPath);
    }
  };

  const refreshFiles = () => {
    void loadDir("", { silent: Boolean(dirMap[""]) });
    for (const [path, isOpen] of Object.entries(expanded)) {
      if (isOpen && path !== "") {
        void loadDir(path, { silent: true });
      }
    }
  };

  const renderTree = (parentRel: string, depth: number) => {
    const entries = dirMap[parentRel] ?? [];
    return entries.map((entry) => {
      const isOpen = Boolean(expanded[entry.rel_path]);
      const isActive = activeFilePath === entry.rel_path;
      return (
        <div key={entry.rel_path}>
          <div className="tree-row-wrap">
            <button
              className={`tree-row ${isActive ? "active" : ""}`}
              style={{ paddingLeft: 6 + depth * 14, flex: 1 }}
              onContextMenu={e => {
                if (!session) return;
                e.preventDefault();
                setFileMenu({ x: e.clientX, y: e.clientY, sessionId: session.id, relPath: entry.rel_path, isDirectory: entry.is_dir });
              }}
              draggable={!entry.is_dir && Boolean(sessionId)}
              onDragStart={(e) => {
                if (entry.is_dir || !sessionId) return;
                e.dataTransfer.effectAllowed = "copyMove";
                e.dataTransfer.setData("text/plain", `file:${sessionId}:${entry.rel_path}`);
                onDragStartFile?.(sessionId, entry.rel_path);
              }}
              onDragEnd={() => onDragEndWorkbench?.()}
              onClick={() => {
                if (entry.is_dir) {
                  toggleDir(entry.rel_path);
                } else {
                  onSelectFile(entry.rel_path);
                }
              }}
              onDoubleClick={() => {
                if (!entry.is_dir) {
                  onSelectFile(entry.rel_path, { pin: true });
                }
              }}
              title={entry.rel_path}
            >
              {entry.is_dir ? (
                <>
                  {isOpen ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                  <FolderTypeIcon name={entry.name} open={isOpen} size={13} />
                </>
              ) : (
                <>
                  <span style={{ width: 12, display: "inline-block" }} />
                  <FileTypeIcon path={entry.rel_path} size={13} />
                </>
              )}
              <span className="tree-name">{entry.name}</span>
            </button>
            {!isStopped && (
              <button
                className="tree-quick-send"
                onClick={() => onQuickPasteRef(entry.rel_path)}
                aria-label={`Paste @${entry.rel_path} to active TUI`}
                title={`Paste @${entry.rel_path} to active TUI`}
              >
                <Send size={10} />
              </button>
            )}
          </div>
          {entry.is_dir && isOpen && renderTree(entry.rel_path, depth + 1)}
        </div>
      );
    });
  };

  const totalGitChanges = gitRepos.reduce((acc, r) => acc + r.changes.length, 0);
  const visibleGitRepos = [...gitRepos].sort(
    (a, b) => (b.changes.length > 0 ? 1 : 0) - (a.changes.length > 0 ? 1 : 0),
  );

  return (
    <aside className="pane" aria-label="Context Explorer">
      {!session ? (
        <div className="empty-state">
          <div>No active session</div>
          <button className="btn-ghost" onClick={onOpenNewSession}>
            <Plus size={13} />
            New Session
          </button>
        </div>
      ) : (
        <>
          <div className="right-top-bar">
            <div className="seg-tabs" style={{ flex: 1, borderBottom: "none" }}>
              <button
                className={`seg-tab ${tab === "files" ? "active" : ""}`}
                onClick={() => setTab("files")}
              >
                Files
              </button>
              <button
                className={`seg-tab ${tab === "git" ? "active" : ""}`}
                onClick={() => {
                  setTab("git");
                  if (supportsGit) {
                    void loadGitStatus({ silent: gitRepos.length > 0 });
                  }
                }}
              >
                {totalGitChanges > 0 ? `Git (${totalGitChanges})` : "Git"}
              </button>
              <button
                className={`seg-tab ${tab === "todo" ? "active" : ""}`}
                onClick={() => setTab("todo")}
              >
                TODO
              </button>
            </div>
            <div style={{ display: "inline-flex", alignItems: "center", gap: 2, paddingRight: 6 }}>
              {canOpenOwnedPath(session.node.kind) && (
                <button
                  className="icon-btn"
                  onClick={() => openOwnedPath(session.node.kind, session.root_path)}
                  aria-label="Open directory in file manager"
                  title="Open directory in file manager"
                >
                  <FolderOpen size={12} />
                </button>
              )}
              <button
                className="icon-btn"
                onClick={() => {
                  if (tab === "git" && supportsGit) {
                    void refreshGitAndExpandedLogs();
                  } else if (tab === "todo") {
                    setTodoRefreshSeq((n) => n + 1);
                  } else {
                    refreshFiles();
                  }
                }}
                aria-label="Refresh Explorer"
                title="Refresh"
              >
                <RefreshCw size={12} />
              </button>
            </div>
          </div>

          <div className="pane-body">
            {tab === "files" && (
              <>
                {!supportsFsList ? (
                  <div
                    data-testid="fs-unsupported-state"
                    style={{ padding: 10, color: "var(--text-muted)", fontSize: "var(--ui-text-12)" }}
                  >
                    File browsing is not supported for this session.
                  </div>
                ) : fsError ? (
                  <div className="error-banner">{fsError}</div>
                ) : loadingRoot && !dirMap[""] ? (
                  <div style={{ padding: 10, color: "var(--text-muted)" }}>
                    {session.node.kind === "ssh"
                      ? `Connecting SFTP (${session.node.ssh_host})…`
                      : session.node.kind === "remote_daemon"
                        ? "Connecting Harbor Node…"
                        : "Scanning directory…"}
                  </div>
                ) : (
                  renderTree("", 0)
                )}
              </>
            )}

            {tab === "git" && (
              <>
                {!supportsGit ? (
                  <div
                    data-testid="git-unsupported-state"
                    style={{ padding: 10, color: "var(--text-muted)", fontSize: "var(--ui-text-12)" }}
                  >
                    Git is not supported for this session.
                  </div>
                ) : gitError ? (
                  <div className="error-banner">{gitError}</div>
                ) : gitLoading && gitRepos.length === 0 ? (
                  <div style={{ padding: 10, color: "var(--text-muted)" }}>
                    Inspecting Git repositories…
                  </div>
                ) : gitRepos.length === 0 ? (
                  <div
                    data-testid="git-empty-state"
                    style={{ padding: 10, color: "var(--text-muted)", fontSize: "var(--ui-text-12)" }}
                  >
                    No Git repositories detected in this directory.
                  </div>
                ) : (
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
                              onClick={() => toggleRepoCard(repo)}
                              onKeyDown={(e) => {
                                if (e.key === "Enter" || e.key === " ") {
                                  e.preventDefault();
                                  toggleRepoCard(repo);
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

                              <div
                                className="repo-header-actions"
                                onClick={(e) => e.stopPropagation()}
                              >
                                {repo.changes.length > 0 && (
                                  <span className="tag tag-warn" title={`${repo.changes.length} changed file(s)`}>
                                    {repo.changes.length}
                                  </span>
                                )}
                                <button
                                  type="button"
                                  className="icon-btn repo-act-btn"
                                  disabled={busy}
                                  onClick={() => handleSync(repo.rel_path, "fetch")}
                                  title="git fetch --prune"
                                  aria-label={`Fetch ${repo.name}`}
                                >
                                  <RefreshCw size={11} className={busy ? "spin-icon" : ""} />
                                </button>
                                <button
                                  type="button"
                                  className="icon-btn repo-act-btn"
                                  disabled={busy}
                                  onClick={() => handleSync(repo.rel_path, "pull")}
                                  title="git pull --ff-only"
                                  aria-label={`Pull ${repo.name}`}
                                >
                                  <ArrowDown size={11} />
                                </button>
                                <button
                                  type="button"
                                  className="icon-btn repo-act-btn"
                                  disabled={busy}
                                  onClick={() => handleSync(repo.rel_path, "push")}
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
                                onClick={() => toggleBranchPicker(repo.rel_path)}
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
                                  title={repo.common_git_dir ? `worktree → ${repo.common_git_dir}` : "Linked git worktree"}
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
                                    onChange={(e) =>
                                      setNewBranchInputs((prev) => ({
                                        ...prev,
                                        [repo.rel_path]: e.target.value,
                                      }))
                                    }
                                    onKeyDown={(e) => {
                                      if (e.key === "Enter") {
                                        e.preventDefault();
                                        handleCheckout(repo.rel_path, newBranchName, true);
                                      }
                                    }}
                                    placeholder="New branch name…"
                                    disabled={busy}
                                  />
                                  <button
                                    type="button"
                                    className="mini-action-btn accent"
                                    disabled={busy || !newBranchName.trim()}
                                    onClick={() => handleCheckout(repo.rel_path, newBranchName, true)}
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
                                        onClick={() => handleCheckout(repo.rel_path, b.name, false)}
                                        title={b.subject ? `${b.name}: ${b.subject}` : b.name}
                                      >
                                        <span className="tree-name">{b.name}</span>
                                        {b.current ? (
                                          <Check size={12} color="var(--accent)" style={{ flexShrink: 0 }} />
                                        ) : (
                                          b.commit_short && (
                                            <span className="commit-hash">{b.commit_short}</span>
                                          )
                                        )}
                                      </button>
                                    ))}
                                  </div>
                                )}
                              </div>
                            )}

                            {feedback && (
                              <div
                                className={
                                  feedback.kind === "err" ? "git-inline-err" : "git-inline-ok"
                                }
                              >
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
                                        onChange={(e) =>
                                          setCommitInputs((prev) => ({
                                            ...prev,
                                            [repo.rel_path]: e.target.value,
                                          }))
                                        }
                                        onKeyDown={(e) => {
                                          if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
                                            e.preventDefault();
                                            handleCommit(repo, stagedFiles.length > 0);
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
                                        onClick={() => handleCommit(repo, stagedFiles.length > 0)}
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
                                            onClick={() => handleUnstage(repo.rel_path, [])}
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
                                                draggable={Boolean(sessionId)}
                                                onDragStart={(e) => {
                                                  if (!sessionId) return;
                                                  e.dataTransfer.effectAllowed = "copyMove";
                                                  e.dataTransfer.setData(
                                                    "text/plain",
                                                    `diff:${sessionId}:${repo.rel_path}:${chg.path}`,
                                                  );
                                                  onDragStartDiff?.(
                                                    sessionId,
                                                    repo.rel_path,
                                                    chg.path,
                                                    true,
                                                  );
                                                }}
                                                onDragEnd={() => onDragEndWorkbench?.()}
                                                onClick={() =>
                                                  onSelectDiff(repo.rel_path, chg.path, true)
                                                }
                                                onDoubleClick={() =>
                                                  onSelectDiff(repo.rel_path, chg.path, true, {
                                                    pin: true,
                                                  })
                                                }
                                                title={`Staged: ${chg.path}`}
                                              >
                                                <FileTypeIcon path={chg.path} size={12} />
                                                <span className="tree-name">{chg.path}</span>
                                                <span className={`git-badge ${badge.cls}`}>
                                                  {badge.char}
                                                </span>
                                              </button>
                                              <div className="git-file-actions">
                                                <button
                                                  type="button"
                                                  className="icon-btn git-row-act"
                                                  disabled={busy}
                                                  onClick={() =>
                                                    handleUnstage(repo.rel_path, [chg.path])
                                                  }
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
                                              onClick={() =>
                                                onSelectDiff(repo.rel_path, undefined, false)
                                              }
                                              title="View full unstaged diff"
                                            >
                                              Full Diff
                                            </button>
                                            <button
                                              type="button"
                                              className="mini-link-btn"
                                              disabled={busy}
                                              onClick={() => handleStage(repo.rel_path, [])}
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
                                                draggable={Boolean(sessionId)}
                                                onDragStart={(e) => {
                                                  if (!sessionId) return;
                                                  e.dataTransfer.effectAllowed = "copyMove";
                                                  e.dataTransfer.setData(
                                                    "text/plain",
                                                    `diff:${sessionId}:${repo.rel_path}:${chg.path}`,
                                                  );
                                                  onDragStartDiff?.(
                                                    sessionId,
                                                    repo.rel_path,
                                                    chg.path,
                                                    false,
                                                  );
                                                }}
                                                onDragEnd={() => onDragEndWorkbench?.()}
                                                onClick={() =>
                                                  onSelectDiff(repo.rel_path, chg.path, false)
                                                }
                                                onDoubleClick={() =>
                                                  onSelectDiff(repo.rel_path, chg.path, false, {
                                                    pin: true,
                                                  })
                                                }
                                                title={chg.path}
                                              >
                                                <FileTypeIcon path={chg.path} size={12} />
                                                <span className="tree-name">{chg.path}</span>
                                                <span className={`git-badge ${badge.cls}`}>
                                                  {badge.char}
                                                </span>
                                              </button>
                                              <div className="git-file-actions">
                                                <button
                                                  type="button"
                                                  className="icon-btn git-row-act"
                                                  disabled={busy}
                                                  onClick={() =>
                                                    handleStage(repo.rel_path, [chg.path])
                                                  }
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
                                                    handleDiscard(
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
                                        onClick={() =>
                                          onSelectDiff(repo.rel_path, undefined, false)
                                        }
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
                                  {logCache?.loading && (logCache.commits.length ?? 0) === 0 ? (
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
                )}
              </>
            )}

            {tab === "todo" && (
              <TodoPanel
                session={session}
                refreshSeq={todoRefreshSeq}
                onOpenFile={onSelectFile}
                onSendToTui={(txt) => onSendToTui?.(txt)}
              />
            )}
          </div>
        </>
      )}
      {fileMenu && session && fileMenu.sessionId === session.id && (
        <ViewportContextMenu x={fileMenu.x} y={fileMenu.y} onClose={() => setFileMenu(null)}>
          <FileContextActions session={session} relPath={fileMenu.relPath} isDirectory={fileMenu.isDirectory} onClose={() => setFileMenu(null)} />
        </ViewportContextMenu>
      )}
    </aside>
  );
});
