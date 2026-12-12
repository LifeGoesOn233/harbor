import { FolderOpen, Plus, RefreshCw } from "lucide-react";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { harborApi } from "../api/client";
import { canOpenOwnedPath, openOwnedPath } from "../api/desktopPaths";
import type { FsEntry, GitSyncAction, RepoGitStatus, SessionSummary } from "../generated";
import { useHubStore } from "../stores/hubStore";
import { isSessionStopped } from "../utils/sessionStatus";
import { FileContextActions } from "./FileContextActions";
import { TodoPanel } from "./TodoPanel";
import { ViewportContextMenu } from "./ViewportContextMenu";
import { FileTreePanel } from "./sidebar/FileTreePanel";
import {
  GitPanel,
  type RepoBranchCache,
  type RepoFeedback,
  type RepoLogCache,
} from "./sidebar/GitPanel";

type RightTab = "files" | "git" | "todo";

const MAX_EXPLORER_CACHE = 16;

function repoStateKey(contextKey: string, repoRelPath: string): string {
  return `${contextKey}::${repoRelPath}`;
}

function projectRepoMap<T>(
  map: Record<string, T>,
  contextKey: string | null,
): Record<string, T> {
  if (!contextKey) return {};
  const prefix = `${contextKey}::`;
  const out: Record<string, T> = {};
  for (const [k, v] of Object.entries(map)) {
    if (k.startsWith(prefix)) {
      out[k.slice(prefix.length)] = v;
    }
  }
  return out;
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
  const [fileMenu, setFileMenu] = useState<{
    x: number;
    y: number;
    sessionId: string;
    relPath: string;
    isDirectory: boolean;
  } | null>(null);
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

  const hubScope = useHubStore((s) => s.scope);
  const cacheRef = useRef<Map<string, ExplorerCacheEntry>>(new Map());
  const sessionId = session?.id ?? null;
  const contextKey = sessionId ? `${hubScope}::${sessionId}` : null;
  const supportsFsList = Boolean(session?.capabilities.fs_list);
  const supportsGit = Boolean(session?.capabilities.git);
  const isStopped = Boolean(session && isSessionStopped(session));

  const activeContextRef = useRef<string | null>(contextKey);
  activeContextRef.current = contextKey;
  const contextAbortRef = useRef<AbortController | null>(null);
  const repoLogsLoadingRef = useRef<Set<string>>(new Set());
  const lastRequestedTabSeqRef = useRef(0);
  const feedbackTimersRef = useRef<Record<string, number>>({});

  useEffect(() => {
    contextAbortRef.current?.abort();
    const controller = new AbortController();
    contextAbortRef.current = controller;
    return () => {
      controller.abort();
      if (contextAbortRef.current === controller) {
        contextAbortRef.current = null;
      }
    };
  }, [contextKey]);

  useEffect(() => {
    const timers = feedbackTimersRef.current;
    return () => {
      for (const timerId of Object.values(timers)) {
        window.clearTimeout(timerId);
      }
    };
  }, []);

  const updateCache = useCallback((key: string, patch: Partial<ExplorerCacheEntry>) => {
    const map = cacheRef.current;
    const prev = map.get(key) ?? {
      dirMap: {},
      expanded: {},
      gitRepos: [],
      hasLoadedGit: false,
    };
    if (map.has(key)) map.delete(key);
    map.set(key, { ...prev, ...patch });
    while (map.size > MAX_EXPLORER_CACHE) {
      const oldestKey = map.keys().next().value;
      if (oldestKey === undefined) break;
      map.delete(oldestKey);
    }
  }, []);

  const loadDir = useCallback(
    async (relPath: string, opts?: { silent?: boolean }) => {
      if (!sessionId || !contextKey || !supportsFsList) return;
      const requestKey = contextKey;
      const signal = contextAbortRef.current?.signal;
      if (relPath === "" && !opts?.silent) setLoadingRoot(true);
      setFsError(null);
      try {
        const res = await harborApi.listSessionFiles(sessionId, relPath, signal);
        if (signal?.aborted || activeContextRef.current !== requestKey) return;
        setDirMap((prev) => {
          const next = { ...prev, [relPath]: res.entries };
          updateCache(requestKey, { dirMap: next });
          return next;
        });
      } catch (err) {
        if (signal?.aborted || activeContextRef.current !== requestKey) return;
        setFsError(err instanceof Error ? err.message : String(err));
      } finally {
        if (relPath === "" && !signal?.aborted && activeContextRef.current === requestKey) {
          setLoadingRoot(false);
        }
      }
    },
    [sessionId, contextKey, supportsFsList, updateCache],
  );

  const loadGitStatus = useCallback(
    async (opts?: { silent?: boolean }) => {
      if (!sessionId || !contextKey || !supportsGit) {
        setGitRepos([]);
        return;
      }
      const requestKey = contextKey;
      const signal = contextAbortRef.current?.signal;
      if (!opts?.silent) setGitLoading(true);
      setGitError(null);
      try {
        const res = await harborApi.getSessionGitStatus(sessionId, signal);
        if (signal?.aborted || activeContextRef.current !== requestKey) return;
        setGitRepos(res.repos);
        updateCache(requestKey, { gitRepos: res.repos, hasLoadedGit: true });
      } catch (err) {
        if (signal?.aborted || activeContextRef.current !== requestKey) return;
        setGitError(err instanceof Error ? err.message : String(err));
      } finally {
        if (!signal?.aborted && activeContextRef.current === requestKey) setGitLoading(false);
      }
    },
    [sessionId, contextKey, supportsGit, updateCache],
  );

  const loadRepoLog = useCallback(
    async (repoRelPath: string, opts?: { force?: boolean }) => {
      if (!sessionId || !contextKey || !supportsGit) return;
      const requestKey = contextKey;
      const loadingKey = repoStateKey(requestKey, repoRelPath);
      if (!opts?.force && repoLogsLoadingRef.current.has(loadingKey)) return;
      repoLogsLoadingRef.current.add(loadingKey);
      const signal = contextAbortRef.current?.signal;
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
        const res = await harborApi.getSessionGitLog(sessionId, repoRelPath, 12, signal);
        if (signal?.aborted || activeContextRef.current !== requestKey) return;
        setRepoLogs((prev) => ({
          ...prev,
          [repoRelPath]: { commits: res.commits, loading: false, loaded: true, error: null },
        }));
      } catch (err) {
        if (signal?.aborted || activeContextRef.current !== requestKey) return;
        setRepoLogs((prev) => ({
          ...prev,
          [repoRelPath]: {
            commits: prev[repoRelPath]?.commits ?? [],
            loading: false,
            loaded: true,
            error: formatGitErr(err),
          },
        }));
      } finally {
        repoLogsLoadingRef.current.delete(loadingKey);
      }
    },
    [sessionId, contextKey, supportsGit],
  );

  const loadRepoBranches = useCallback(
    async (repoRelPath: string) => {
      if (!sessionId || !contextKey || !supportsGit) return;
      const requestKey = contextKey;
      const signal = contextAbortRef.current?.signal;
      setRepoBranches((prev) => ({
        ...prev,
        [repoRelPath]: {
          data: prev[repoRelPath]?.data ?? null,
          loading: true,
          error: null,
        },
      }));
      try {
        const data = await harborApi.getSessionGitBranches(sessionId, repoRelPath, signal);
        if (signal?.aborted || activeContextRef.current !== requestKey) return;
        setRepoBranches((prev) => ({
          ...prev,
          [repoRelPath]: { data, loading: false, error: null },
        }));
      } catch (err) {
        if (signal?.aborted || activeContextRef.current !== requestKey) return;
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
    [sessionId, contextKey, supportsGit],
  );

  useEffect(() => {
    setFsError(null);
    setGitError(null);
    setRepoExpanded({});
    setRepoLogs({});
    setRepoBranches({});
    setBranchPickerRepo(null);
    setConfirmDiscardKey(null);
    if (!contextKey) {
      setDirMap({});
      setExpanded({});
      setGitRepos([]);
      setLoadingRoot(false);
      setGitLoading(false);
      return;
    }

    const cached = cacheRef.current.get(contextKey);
    if (cached) {
      cacheRef.current.delete(contextKey);
      cacheRef.current.set(contextKey, cached);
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
  }, [contextKey, supportsGit, loadDir, loadGitStatus]);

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
    const onFocus = () => void loadGitStatus({ silent: true });
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [tab, supportsGit, loadGitStatus]);

  useEffect(() => {
    if (tab !== "git" || !supportsGit || !sessionId || gitRepos.length === 0) return;
    for (const repo of gitRepos) {
      const isOpen = repoExpanded[repo.rel_path] ?? (repo.changes.length > 0 || gitRepos.length === 1);
      if (isOpen) {
        const cache = repoLogs[repo.rel_path];
        if (!cache?.loaded && !cache?.loading) void loadRepoLog(repo.rel_path);
      }
    }
  }, [tab, supportsGit, sessionId, gitRepos, repoExpanded, repoLogs, loadRepoLog]);

  const setTransientRepoFeedback = useCallback(
    (fullKey: string, feedback: RepoFeedback) => {
      const prevTimer = feedbackTimersRef.current[fullKey];
      if (prevTimer !== undefined) {
        window.clearTimeout(prevTimer);
        delete feedbackTimersRef.current[fullKey];
      }
      setRepoFeedback((prev) => ({ ...prev, [fullKey]: feedback }));
      if (feedback.kind === "ok") {
        feedbackTimersRef.current[fullKey] = window.setTimeout(() => {
          delete feedbackTimersRef.current[fullKey];
          setRepoFeedback((prev) => {
            if (prev[fullKey]?.text !== feedback.text) return prev;
            const next = { ...prev };
            delete next[fullKey];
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
    if (nextOpen && !repoLogs[repo.rel_path]?.loaded) void loadRepoLog(repo.rel_path);
  };

  const toggleBranchPicker = (repoRelPath: string) => {
    const next = branchPickerRepo === repoRelPath ? null : repoRelPath;
    setBranchPickerRepo(next);
    if (next) void loadRepoBranches(repoRelPath);
  };

  const refreshGitAndExpandedLogs = useCallback(
    async (opts?: { forceRepo?: string }) => {
      await loadGitStatus({ silent: gitRepos.length > 0 });
      if (opts?.forceRepo) {
        await loadRepoLog(opts.forceRepo, { force: true });
        if (branchPickerRepo === opts.forceRepo) await loadRepoBranches(opts.forceRepo);
        return;
      }
      for (const repo of gitRepos) {
        if (repoExpanded[repo.rel_path] ?? (repo.changes.length > 0 || gitRepos.length === 1)) {
          void loadRepoLog(repo.rel_path, { force: true });
        }
      }
    },
    [loadGitStatus, loadRepoLog, loadRepoBranches, gitRepos, repoExpanded, branchPickerRepo],
  );

  const runRepoAction = async (
    repoRelPath: string,
    fn: () => Promise<{ summary: string }>,
    opts?: { refreshLog?: boolean; refreshBranches?: boolean; clearCommitMsg?: boolean },
  ): Promise<boolean> => {
    const actionCtx = contextKey;
    if (!sessionId || !actionCtx) return false;
    const fullKey = repoStateKey(actionCtx, repoRelPath);
    if (repoBusy[fullKey]) return false;
    setRepoExpanded((prev) => ({ ...prev, [repoRelPath]: true }));
    setRepoBusy((prev) => ({ ...prev, [fullKey]: true }));
    setConfirmDiscardKey(null);
    const prevTimer = feedbackTimersRef.current[fullKey];
    if (prevTimer !== undefined) {
      window.clearTimeout(prevTimer);
      delete feedbackTimersRef.current[fullKey];
    }
    setRepoFeedback((prev) => {
      const next = { ...prev };
      delete next[fullKey];
      return next;
    });
    try {
      const res = await fn();
      if (opts?.clearCommitMsg) {
        setCommitInputs((prev) => ({ ...prev, [fullKey]: "" }));
      }
      if (res.summary) {
        setTransientRepoFeedback(fullKey, { kind: "ok", text: res.summary });
      }
      if (activeContextRef.current === actionCtx) {
        await loadGitStatus({ silent: true });
        if (activeContextRef.current === actionCtx && opts?.refreshLog) {
          await loadRepoLog(repoRelPath, { force: true });
        }
        if (activeContextRef.current === actionCtx && opts?.refreshBranches) {
          await loadRepoBranches(repoRelPath);
        }
      }
      return true;
    } catch (err) {
      setTransientRepoFeedback(fullKey, { kind: "err", text: formatGitErr(err) });
      return false;
    } finally {
      setRepoBusy((prev) => ({ ...prev, [fullKey]: false }));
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
      harborApi.discardSessionGit(sessionId, { repo_rel_path: repoRelPath, path: filePath, untracked }),
    );
  };

  const handleCommit = (repo: RepoGitStatus, hasStaged: boolean) => {
    if (!sessionId || !contextKey) return;
    const fullKey = repoStateKey(contextKey, repo.rel_path);
    const msg = (commitInputs[fullKey] ?? "").trim();
    if (!msg) {
      setTransientRepoFeedback(fullKey, { kind: "err", text: "Enter a commit message first" });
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
    if (!sessionId || !contextKey) return;
    const trimmed = branch.trim();
    if (!trimmed) return;
    const actionCtx = contextKey;
    const fullKey = repoStateKey(actionCtx, repoRelPath);
    void runRepoAction(
      repoRelPath,
      () =>
        harborApi.checkoutSessionGit(sessionId, { repo_rel_path: repoRelPath, branch: trimmed, create }),
      { refreshLog: true, refreshBranches: true },
    ).then((ok) => {
      if (!ok) return;
      if (create) setNewBranchInputs((prev) => ({ ...prev, [fullKey]: "" }));
      if (activeContextRef.current === actionCtx) {
        setBranchPickerRepo(null);
      }
    });
  };

  const handleSync = (repoRelPath: string, action: GitSyncAction) => {
    if (!sessionId) return;
    void runRepoAction(
      repoRelPath,
      () => harborApi.syncSessionGit(sessionId, { repo_rel_path: repoRelPath, action }),
      { refreshLog: action !== "push" },
    );
  };

  const toggleDir = (relPath: string) => {
    if (!contextKey) return;
    const isOpen = Boolean(expanded[relPath]);
    const nextExpanded = { ...expanded, [relPath]: !isOpen };
    setExpanded(nextExpanded);
    updateCache(contextKey, { expanded: nextExpanded });
    if (!isOpen && !dirMap[relPath]) void loadDir(relPath);
  };

  const currentNewBranchInputs = useMemo(
    () => projectRepoMap(newBranchInputs, contextKey),
    [newBranchInputs, contextKey],
  );
  const currentCommitInputs = useMemo(
    () => projectRepoMap(commitInputs, contextKey),
    [commitInputs, contextKey],
  );
  const currentRepoBusy = useMemo(
    () => projectRepoMap(repoBusy, contextKey),
    [repoBusy, contextKey],
  );
  const currentRepoFeedback = useMemo(
    () => projectRepoMap(repoFeedback, contextKey),
    [repoFeedback, contextKey],
  );

  const refreshFiles = () => {
    void loadDir("", { silent: Boolean(dirMap[""]) });
    for (const [path, isOpen] of Object.entries(expanded)) {
      if (isOpen && path !== "") void loadDir(path, { silent: true });
    }
  };

  const totalGitChanges = gitRepos.reduce((acc, r) => acc + r.changes.length, 0);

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
              <button className={`seg-tab ${tab === "files" ? "active" : ""}`} onClick={() => setTab("files")}>
                Files
              </button>
              <button
                className={`seg-tab ${tab === "git" ? "active" : ""}`}
                onClick={() => {
                  setTab("git");
                  if (supportsGit) void loadGitStatus({ silent: gitRepos.length > 0 });
                }}
              >
                {totalGitChanges > 0 ? `Git (${totalGitChanges})` : "Git"}
              </button>
              <button className={`seg-tab ${tab === "todo" ? "active" : ""}`} onClick={() => setTab("todo")}>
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
                  if (tab === "git" && supportsGit) void refreshGitAndExpandedLogs();
                  else if (tab === "todo") setTodoRefreshSeq((n) => n + 1);
                  else refreshFiles();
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
              <FileTreePanel
                session={session}
                supportsFsList={supportsFsList}
                isStopped={isStopped}
                fsError={fsError}
                loadingRoot={loadingRoot}
                dirMap={dirMap}
                expanded={expanded}
                activeFilePath={activeFilePath}
                onToggleDir={toggleDir}
                onSelectFile={onSelectFile}
                onQuickPasteRef={onQuickPasteRef}
                onOpenFileMenu={(x, y, relPath, isDirectory) =>
                  setFileMenu({ x, y, sessionId: session.id, relPath, isDirectory })
                }
                onDragStartFile={onDragStartFile}
                onDragEndWorkbench={onDragEndWorkbench}
              />
            )}

            {tab === "git" && sessionId && (
              <GitPanel
                sessionId={sessionId}
                supportsGit={supportsGit}
                gitLoading={gitLoading}
                gitError={gitError}
                gitRepos={gitRepos}
                repoLogs={repoLogs}
                repoBranches={repoBranches}
                branchPickerRepo={branchPickerRepo}
                newBranchInputs={currentNewBranchInputs}
                commitInputs={currentCommitInputs}
                repoBusy={currentRepoBusy}
                repoFeedback={currentRepoFeedback}
                confirmDiscardKey={confirmDiscardKey}
                isRepoExpanded={isRepoExpanded}
                onToggleRepoCard={toggleRepoCard}
                onToggleBranchPicker={toggleBranchPicker}
                onSetNewBranchInput={(r, v) => {
                  if (!contextKey) return;
                  const fullKey = repoStateKey(contextKey, r);
                  setNewBranchInputs((prev) => ({ ...prev, [fullKey]: v }));
                }}
                onSetCommitInput={(r, v) => {
                  if (!contextKey) return;
                  const fullKey = repoStateKey(contextKey, r);
                  setCommitInputs((prev) => ({ ...prev, [fullKey]: v }));
                }}
                onStage={handleStage}
                onUnstage={handleUnstage}
                onDiscard={handleDiscard}
                onCommit={handleCommit}
                onCheckout={handleCheckout}
                onSync={handleSync}
                onSelectDiff={onSelectDiff}
                onSelectCommitDiff={onSelectCommitDiff}
                onDragStartDiff={onDragStartDiff}
                onDragEndWorkbench={onDragEndWorkbench}
              />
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
          <FileContextActions
            session={session}
            relPath={fileMenu.relPath}
            isDirectory={fileMenu.isDirectory}
            onClose={() => setFileMenu(null)}
          />
        </ViewportContextMenu>
      )}
    </aside>
  );
});
