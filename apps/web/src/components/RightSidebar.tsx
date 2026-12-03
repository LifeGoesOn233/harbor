import {
  ChevronDown,
  ChevronRight,
  Cpu,
  File,
  Folder,
  FolderGit2,
  FolderOpen,
  GitBranch,
  GitCompareArrows,
  Play,
  Plus,
  RefreshCw,
  Send,
  Server,
  Square,
} from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { harborApi } from "../api/client";
import type {
  CommandSpec,
  FsEntry,
  GitFileStatusKind,
  PortForwardStatus,
  RepoGitStatus,
  SessionSummary,
} from "../generated";

type RightTab = "files" | "git" | "run";

interface ExplorerCacheEntry {
  dirMap: Record<string, FsEntry[]>;
  expanded: Record<string, boolean>;
  gitRepos: RepoGitStatus[];
  hasLoadedGit: boolean;
}

interface RightSidebarProps {
  session: SessionSummary | null;
  activeFilePath: string | null;
  forwardsRevision: number;
  requestedTab?: { tab: RightTab; seq: number } | null;
  onOpenNewSession: () => void;
  onSelectFile: (relPath: string) => void;
  onSelectDiff: (repoRelPath: string, filePath?: string, staged?: boolean) => void;
  onQuickPasteRef: (relPath: string) => void;
  onRunCommand: (session: SessionSummary, cmd: CommandSpec) => void;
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

export function RightSidebar({
  session,
  activeFilePath,
  forwardsRevision,
  requestedTab,
  onOpenNewSession,
  onSelectFile,
  onSelectDiff,
  onQuickPasteRef,
  onRunCommand,
}: RightSidebarProps) {
  const [tab, setTab] = useState<RightTab>("files");
  const [dirMap, setDirMap] = useState<Record<string, FsEntry[]>>({});
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [fsError, setFsError] = useState<string | null>(null);
  const [loadingRoot, setLoadingRoot] = useState(false);

  const [gitRepos, setGitRepos] = useState<RepoGitStatus[]>([]);
  const [gitLoading, setGitLoading] = useState(false);
  const [gitError, setGitError] = useState<string | null>(null);

  const [forwards, setForwards] = useState<PortForwardStatus[]>([]);
  const [forwardBusy, setForwardBusy] = useState<string | null>(null);
  const [forwardError, setForwardError] = useState<string | null>(null);

  const cacheRef = useRef<Record<string, ExplorerCacheEntry>>({});
  const sessionId = session?.id ?? null;
  const nodeKind = session?.node.kind ?? null;
  const supportsGit = Boolean(sessionId && nodeKind !== "ssh");
  const isSsh = nodeKind === "ssh";
  const isStopped = session?.state === "stopped" || session?.state === "exited";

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
      if (!sessionId) return;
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
    [sessionId, updateCache],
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

  const loadForwards = useCallback(async () => {
    if (!sessionId || !isSsh) {
      setForwards([]);
      return;
    }
    const requestKey = sessionId;
    setForwardError(null);
    try {
      const list = await harborApi.listSessionForwards(sessionId);
      if (activeContextRef.current !== requestKey) return;
      setForwards(list);
    } catch (err) {
      if (activeContextRef.current !== requestKey) return;
      setForwardError(err instanceof Error ? err.message : String(err));
    }
  }, [sessionId, isSsh]);

  useEffect(() => {
    setFsError(null);
    setGitError(null);
    setForwardError(null);
    if (!sessionId) {
      setDirMap({});
      setExpanded({});
      setGitRepos([]);
      setForwards([]);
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
    if (isSsh && tab === "run") {
      void loadForwards();
    }
  }, [isSsh, tab, forwardsRevision, loadForwards]);

  useEffect(() => {
    if (!requestedTab || requestedTab.seq === lastRequestedTabSeqRef.current) return;
    lastRequestedTabSeqRef.current = requestedTab.seq;
    setTab(requestedTab.tab);
    if (requestedTab.tab === "git" && supportsGit) {
      void loadGitStatus({ silent: true });
    }
  }, [requestedTab, supportsGit, loadGitStatus]);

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

  const handleToggleForward = async (fwd: PortForwardStatus) => {
    if (!sessionId) return;
    setForwardBusy(fwd.name);
    setForwardError(null);
    try {
      const updated = fwd.active
        ? await harborApi.stopSessionForward(sessionId, fwd.name)
        : await harborApi.startSessionForward(sessionId, fwd.name);
      setForwards((prev) => {
        const idx = prev.findIndex((p) => p.name === updated.name);
        if (idx === -1) return [...prev, updated];
        return prev.map((p) => (p.name === updated.name ? updated : p));
      });
    } catch (err) {
      setForwardError(err instanceof Error ? err.message : String(err));
    } finally {
      setForwardBusy(null);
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
              onClick={() => {
                if (entry.is_dir) {
                  toggleDir(entry.rel_path);
                } else {
                  onSelectFile(entry.rel_path);
                }
              }}
              title={entry.rel_path}
            >
              {entry.is_dir ? (
                <>
                  {isOpen ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                  {isOpen ? (
                    <FolderOpen size={13} color="var(--accent)" />
                  ) : (
                    <Folder size={13} color="var(--text-secondary)" />
                  )}
                </>
              ) : (
                <>
                  <span style={{ width: 12, display: "inline-block" }} />
                  <File size={13} color="var(--text-muted)" />
                </>
              )}
              <span className="tree-name">{entry.name}</span>
            </button>
            {!isStopped && (
              <button
                className="tree-quick-send"
                onClick={() => onQuickPasteRef(entry.rel_path)}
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
  const gitCountLabel = totalGitChanges > 0 ? totalGitChanges : (session?.repos.length ?? 0);

  return (
    <aside className="pane" aria-label="Context Explorer">
      <div className="pane-header">
        <span>Explorer</span>
        {session && (
          <button
            className="icon-btn"
            onClick={() => {
              if (tab === "git" && supportsGit) {
                void loadGitStatus({ silent: gitRepos.length > 0 });
              } else if (tab === "run" && isSsh) {
                void loadForwards();
              } else {
                refreshFiles();
              }
            }}
            title="Refresh"
          >
            <RefreshCw size={12} />
          </button>
        )}
      </div>

      {!session ? (
        <div className="empty-state">
          <div>Select or create a Session to inspect its files, Git, and commands.</div>
          <button className="btn-primary" onClick={onOpenNewSession}>
            <Plus size={13} />
            New Session
          </button>
        </div>
      ) : (
        <>
          <div className="env-switcher">
            <div className="session-context-pill" title={`${session.title} — ${session.root_path}`}>
              <div className="project-row">
                <span style={{ display: "inline-flex", alignItems: "center", gap: 6, minWidth: 0 }}>
                  {session.node.kind === "ssh" ? (
                    <Server size={12} color="var(--status-warn)" style={{ flexShrink: 0 }} />
                  ) : session.node.kind === "remote_daemon" ? (
                    <Cpu size={12} color="var(--accent)" style={{ flexShrink: 0 }} />
                  ) : (
                    <FolderGit2 size={12} color="var(--accent)" style={{ flexShrink: 0 }} />
                  )}
                  <span className="tree-name" style={{ fontWeight: 500, fontSize: 12 }}>
                    {session.title}
                  </span>
                </span>
                <span className="tag">
                  {session.node.kind === "ssh"
                    ? `ssh · ${session.node.ssh_host}`
                    : session.node.kind === "remote_daemon"
                      ? `node · ${session.node.endpoint.replace(/^https?:\/\//, "")}`
                      : "local"}
                </span>
              </div>
              <div className="project-path">
                {session.node.kind === "ssh"
                  ? `${session.node.ssh_host}:${session.root_path}`
                  : session.node.kind === "remote_daemon"
                    ? `${session.node.endpoint.replace(/^https?:\/\//, "")}:${session.root_path}`
                    : session.root_path}
              </div>
            </div>
          </div>

          <div className="seg-tabs">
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
              Git ({gitCountLabel})
            </button>
            <button
              className={`seg-tab ${tab === "run" ? "active" : ""}`}
              onClick={() => setTab("run")}
            >
              Run
            </button>
          </div>

          <div className="pane-body">
            {tab === "files" && (
              <>
                {fsError ? (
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
                {session.node.kind === "ssh" ? (
                  <div style={{ padding: 10, color: "var(--text-muted)", fontSize: 12 }}>
                    Multi-repo Git status is available on Local and Harbor Node sessions. Use the
                    SSH terminal on <code>{session.node.ssh_host}</code> or run a remote{" "}
                    <code>harbor-daemon --mode node</code> for native Git integration.
                  </div>
                ) : gitError ? (
                  <div className="error-banner">{gitError}</div>
                ) : gitLoading && gitRepos.length === 0 ? (
                  <div style={{ padding: 10, color: "var(--text-muted)" }}>
                    Inspecting Git repositories…
                  </div>
                ) : gitRepos.length === 0 ? (
                  <div style={{ padding: 10, color: "var(--text-muted)", fontSize: 12 }}>
                    No Git repositories detected in this directory.
                  </div>
                ) : (
                  gitRepos.map((repo) => (
                    <div key={repo.rel_path} className="repo-card">
                      <div className="project-row">
                        <span
                          style={{
                            fontWeight: 500,
                            display: "inline-flex",
                            gap: 6,
                            alignItems: "center",
                            minWidth: 0,
                          }}
                        >
                          <GitBranch size={13} color="var(--accent)" />
                          <span className="tree-name">{repo.name}</span>
                        </span>
                        <div style={{ display: "flex", alignItems: "center", gap: 4 }}>
                          {(repo.ahead > 0 || repo.behind > 0) && (
                            <span className="tag">
                              ↑{repo.ahead} ↓{repo.behind}
                            </span>
                          )}
                          <span className="tag tag-accent">{repo.branch ?? "detached"}</span>
                        </div>
                      </div>

                      {repo.is_worktree && (
                        <div className="project-path" title={repo.common_git_dir ?? ""}>
                          wt → {repo.common_git_dir ?? "linked"}
                        </div>
                      )}

                      {repo.changes.length === 0 ? (
                        <div style={{ fontSize: 11.5, color: "var(--text-muted)", marginTop: 2 }}>
                          Working tree clean
                        </div>
                      ) : (
                        <div style={{ marginTop: 4, display: "flex", flexDirection: "column", gap: 2 }}>
                          <button
                            className="icon-btn"
                            style={{ justifyContent: "space-between", padding: "3px 6px", fontSize: 11 }}
                            onClick={() => onSelectDiff(repo.rel_path, undefined, false)}
                          >
                            <span style={{ display: "inline-flex", alignItems: "center", gap: 5 }}>
                              <GitCompareArrows size={12} color="var(--status-warn)" />
                              {repo.changes.length} changed file(s)
                            </span>
                            <span style={{ color: "var(--accent)" }}>Full Diff</span>
                          </button>

                          {repo.changes.map((chg) => {
                            const badge = statusLetter(chg.status);
                            return (
                              <button
                                key={`${chg.path}-${chg.staged}`}
                                className="tree-row"
                                style={{ padding: "3px 6px", justifyContent: "space-between" }}
                                onClick={() =>
                                  onSelectDiff(
                                    repo.rel_path,
                                    chg.path,
                                    chg.staged && !chg.unstaged,
                                  )
                                }
                                title={chg.path}
                              >
                                <span className="tree-name" style={{ fontSize: 12 }}>
                                  {chg.path}
                                </span>
                                <span style={{ display: "inline-flex", gap: 4, alignItems: "center" }}>
                                  {chg.staged && <span className="tag">S</span>}
                                  <span className={`git-badge ${badge.cls}`}>{badge.char}</span>
                                </span>
                              </button>
                            );
                          })}
                        </div>
                      )}
                    </div>
                  ))
                )}
              </>
            )}

            {tab === "run" && (
              <>
                <div className="section-label">
                  <span>Directory Commands</span>
                </div>
                {session.commands.length === 0 ? (
                  <div style={{ padding: 6, fontSize: 12, color: "var(--text-muted)" }}>
                    {session.node.kind === "local" ? (
                      <>
                        Define <code>[[commands]]</code> in <code>.harbor.toml</code> for one-click
                        scripts in this directory.
                      </>
                    ) : (
                      "No commands configured for this target."
                    )}
                  </div>
                ) : (
                  session.commands.map((c) => (
                    <button
                      type="button"
                      key={c.name}
                      className="repo-card"
                      style={{ width: "100%", textAlign: "left", cursor: "pointer" }}
                      onClick={() => onRunCommand(session, c)}
                      title={`Run "${c.cmd}" in ${session.root_path}`}
                    >
                      <div className="project-row">
                        <span style={{ fontWeight: 500 }}>{c.name}</span>
                        <Play size={12} color="var(--accent)" />
                      </div>
                      <div className="project-path">{c.cmd}</div>
                    </button>
                  ))
                )}

                {session.node.kind === "ssh" && (
                  <>
                    <div className="section-label" style={{ marginTop: 10 }}>
                      <span>Port Forwards</span>
                    </div>
                    {forwardError && (
                      <div className="error-banner" style={{ marginBottom: 6 }}>
                        {forwardError}
                      </div>
                    )}
                    {session.forwards.length === 0 ? (
                      <div style={{ padding: 6, fontSize: 12, color: "var(--text-muted)" }}>
                        No port forwards configured in <code>.harbor.toml</code>.
                      </div>
                    ) : (
                      session.forwards.map((spec) => {
                        const live = forwards.find((f) => f.name === spec.name);
                        const active = live?.active ?? false;
                        const busy = forwardBusy === spec.name;
                        const sshHost =
                          session.node.kind === "ssh" ? session.node.ssh_host : "";
                        return (
                          <div key={spec.name} className="repo-card">
                            <div className="project-row">
                              <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                                <span className={`dot ${active ? "dot-ok dot-pulse" : "dot-idle"}`} />
                                <span style={{ fontWeight: 500 }}>{spec.name}</span>
                              </span>
                              <button
                                className={`icon-btn ${active ? "active" : ""}`}
                                style={{ padding: "2px 6px", fontSize: 11 }}
                                disabled={busy}
                                onClick={() =>
                                  void handleToggleForward(
                                    live ?? {
                                      project_id: session.project_id,
                                      session_id: session.id,
                                      target_key: `${sshHost}:${session.root_path}`,
                                      name: spec.name,
                                      local_port: spec.local_port,
                                      remote_port: spec.remote_port,
                                      active: false,
                                      error: null,
                                    },
                                  )
                                }
                              >
                                {active ? <Square size={10} /> : <Play size={10} />}
                                {busy ? "…" : active ? "Stop" : "Start"}
                              </button>
                            </div>
                            <div className="project-path" style={{ marginTop: 2 }}>
                              127.0.0.1:{spec.local_port} → {sshHost}:{spec.remote_port}
                            </div>
                            {live?.error && (
                              <div style={{ fontSize: 11, color: "var(--status-err)", marginTop: 2 }}>
                                {live.error}
                              </div>
                            )}
                          </div>
                        );
                      })
                    )}
                  </>
                )}
              </>
            )}
          </div>
        </>
      )}
    </aside>
  );
}
