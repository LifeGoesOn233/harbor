import {
  ChevronDown,
  ChevronRight,
  File,
  Folder,
  FolderOpen,
  GitBranch,
  GitCompareArrows,
  Play,
  RefreshCw,
  Send,
  Server,
} from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { harborApi } from "../api/client";
import type {
  CommandSpec,
  FsEntry,
  GitFileStatusKind,
  Project,
  RepoGitStatus,
} from "../generated";

type RightTab = "files" | "git" | "run";

interface ExplorerCacheEntry {
  dirMap: Record<string, FsEntry[]>;
  expanded: Record<string, boolean>;
  gitRepos: RepoGitStatus[];
  hasLoadedGit: boolean;
}

interface RightSidebarProps {
  project: Project | null;
  selectedEnv: string;
  activeFilePath: string | null;
  hasActiveSession: boolean;
  onChangeEnv: (envId: string) => void;
  onSelectFile: (relPath: string) => void;
  onSelectDiff: (repoRelPath: string, filePath?: string, staged?: boolean) => void;
  onQuickPasteRef: (relPath: string) => void;
  onRunLocalCommand: (cmd: CommandSpec) => void;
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
  project,
  selectedEnv,
  activeFilePath,
  hasActiveSession,
  onChangeEnv,
  onSelectFile,
  onSelectDiff,
  onQuickPasteRef,
  onRunLocalCommand,
}: RightSidebarProps) {
  const [tab, setTab] = useState<RightTab>("files");
  const [dirMap, setDirMap] = useState<Record<string, FsEntry[]>>({});
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [fsError, setFsError] = useState<string | null>(null);
  const [loadingRoot, setLoadingRoot] = useState(false);

  const [gitRepos, setGitRepos] = useState<RepoGitStatus[]>([]);
  const [gitLoading, setGitLoading] = useState(false);
  const [gitError, setGitError] = useState<string | null>(null);

  const cacheRef = useRef<Record<string, ExplorerCacheEntry>>({});
  const projectId = project?.id ?? null;

  const activeProjectIdRef = useRef<string | null>(projectId);
  activeProjectIdRef.current = projectId;

  const ensureCacheEntry = useCallback((pid: string): ExplorerCacheEntry => {
    let entry = cacheRef.current[pid];
    if (!entry) {
      entry = {
        dirMap: {},
        expanded: {},
        gitRepos: [],
        hasLoadedGit: false,
      };
      cacheRef.current[pid] = entry;
    }
    return entry;
  }, []);

  const loadDir = useCallback(
    async (relPath: string, options?: { silent?: boolean }) => {
      if (!projectId || selectedEnv !== "local") return;
      const targetProjectId = projectId;
      try {
        if (relPath === "" && !options?.silent) setLoadingRoot(true);
        setFsError(null);
        const res = await harborApi.listFiles(targetProjectId, relPath);
        const cached = ensureCacheEntry(targetProjectId);
        cached.dirMap = { ...cached.dirMap, [relPath]: res.entries };
        if (activeProjectIdRef.current === targetProjectId) {
          setDirMap((prev) => ({ ...prev, [relPath]: res.entries }));
        }
      } catch (err) {
        if (activeProjectIdRef.current === targetProjectId) {
          setFsError(err instanceof Error ? err.message : String(err));
        }
      } finally {
        if (relPath === "" && activeProjectIdRef.current === targetProjectId) {
          setLoadingRoot(false);
        }
      }
    },
    [projectId, selectedEnv, ensureCacheEntry],
  );

  const loadGitStatus = useCallback(
    async (options?: { silent?: boolean }) => {
      if (!projectId || selectedEnv !== "local") return;
      const targetProjectId = projectId;
      try {
        if (!options?.silent) setGitLoading(true);
        setGitError(null);
        const res = await harborApi.getGitStatus(targetProjectId);
        const cached = ensureCacheEntry(targetProjectId);
        cached.gitRepos = res.repos;
        cached.hasLoadedGit = true;
        if (activeProjectIdRef.current === targetProjectId) {
          setGitRepos(res.repos);
        }
      } catch (err) {
        if (activeProjectIdRef.current === targetProjectId) {
          setGitError(err instanceof Error ? err.message : String(err));
        }
      } finally {
        if (activeProjectIdRef.current === targetProjectId) {
          setGitLoading(false);
        }
      }
    },
    [projectId, selectedEnv, ensureCacheEntry],
  );

  useEffect(() => {
    setFsError(null);
    setGitError(null);
    setLoadingRoot(false);

    if (projectId && selectedEnv === "local") {
      const cached = cacheRef.current[projectId];
      if (cached) {
        setDirMap(cached.dirMap);
        setExpanded(cached.expanded);
        setGitRepos(cached.gitRepos);
        const hasRoot = Array.isArray(cached.dirMap[""]);
        void loadDir("", { silent: hasRoot });
        if (tab === "git" || !cached.hasLoadedGit) {
          void loadGitStatus({ silent: cached.hasLoadedGit });
        }
      } else {
        setDirMap({});
        setExpanded({});
        setGitRepos([]);
        void loadDir("");
        void loadGitStatus();
      }
    } else {
      setDirMap({});
      setExpanded({});
      setGitRepos([]);
    }
    // Intentionally omit `tab` so switching tabs doesn't reset tree state; git tab triggers loadGitStatus directly.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId, selectedEnv, loadDir, loadGitStatus]);

  const toggleDir = (relPath: string) => {
    const next = !expanded[relPath];
    setExpanded((prev) => {
      const updated = { ...prev, [relPath]: next };
      if (projectId) {
        const cached = ensureCacheEntry(projectId);
        cached.expanded = updated;
      }
      return updated;
    });
    if (next && !dirMap[relPath]) {
      void loadDir(relPath);
    }
  };

  const refreshFiles = () => {
    const expandedDirs = Object.keys(expanded).filter((k) => expanded[k]);
    void loadDir("", { silent: Array.isArray(dirMap[""]) });
    for (const dir of expandedDirs) {
      void loadDir(dir, { silent: true });
    }
  };

  const totalGitChanges = gitRepos.reduce((sum, r) => sum + r.changes.length, 0);

  const renderTree = (parentPath: string, depth: number) => {
    const entries = dirMap[parentPath] ?? [];
    return entries.map((entry) => {
      const isOpen = !!expanded[entry.rel_path];
      const isActive = !entry.is_dir && activeFilePath === entry.rel_path;
      return (
        <div key={entry.rel_path}>
          <div className="tree-row-wrap">
            <button
              className={`tree-row ${isActive ? "active" : ""}`}
              style={{ paddingLeft: 6 + depth * 14 }}
              onClick={() =>
                entry.is_dir ? toggleDir(entry.rel_path) : onSelectFile(entry.rel_path)
              }
              title={entry.rel_path}
            >
              {entry.is_dir ? (
                <>
                  {isOpen ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                  {isOpen ? (
                    <FolderOpen size={14} color="var(--accent)" />
                  ) : (
                    <Folder size={14} color="var(--text-secondary)" />
                  )}
                </>
              ) : (
                <>
                  <span style={{ width: 13 }} />
                  <File size={13} color="var(--text-muted)" />
                </>
              )}
              <span className="tree-name">{entry.name}</span>
            </button>
            {!entry.is_dir && hasActiveSession && (
              <button
                className="tree-quick-send"
                title={`Paste @${entry.rel_path} to active TUI`}
                onClick={() => onQuickPasteRef(entry.rel_path)}
              >
                <Send size={11} />
              </button>
            )}
          </div>
          {entry.is_dir && isOpen && renderTree(entry.rel_path, depth + 1)}
        </div>
      );
    });
  };

  const activeRemote = project?.remotes.find((r) => r.id === selectedEnv) ?? null;

  return (
    <aside className="pane" aria-label="Context Explorer">
      <div className="pane-header">
        <span>Explorer</span>
        {project && selectedEnv === "local" && (
          <button
            className="icon-btn"
            onClick={() => {
              if (tab === "git") void loadGitStatus({ silent: gitRepos.length > 0 });
              else refreshFiles();
            }}
            title="Refresh"
          >
            <RefreshCw size={12} />
          </button>
        )}
      </div>

      {!project ? (
        <div className="empty-state">Select a project to inspect files &amp; repos.</div>
      ) : (
        <>
          <div className="env-switcher">
            <select
              className="env-select"
              value={selectedEnv}
              onChange={(e) => onChangeEnv(e.target.value)}
              aria-label="Target Environment"
            >
              <option value="local">Local — {project.name}</option>
              {project.remotes.map((r) => (
                <option key={r.id} value={r.id}>
                  SSH — {r.name} ({r.ssh_host})
                </option>
              ))}
            </select>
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
                void loadGitStatus({ silent: gitRepos.length > 0 });
              }}
            >
              Git {totalGitChanges > 0 ? `(${totalGitChanges})` : `(${project.repos.length})`}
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
                {activeRemote ? (
                  <div className="repo-card">
                    <div style={{ display: "flex", alignItems: "center", gap: 6, fontWeight: 500 }}>
                      <Server size={14} color="var(--status-warn)" />
                      <span>{activeRemote.name}</span>
                    </div>
                    <div className="project-path">
                      {activeRemote.ssh_host}:{activeRemote.remote_path}
                    </div>
                    <div style={{ fontSize: 11.5, color: "var(--text-muted)" }}>
                      Zero-invasion SFTP file tree (via <code>russh-sftp</code>) wires into this
                      exact view in Phase 2.
                    </div>
                  </div>
                ) : fsError ? (
                  <div className="error-banner">{fsError}</div>
                ) : loadingRoot && !dirMap[""] ? (
                  <div style={{ padding: 10, color: "var(--text-muted)" }}>Scanning directory…</div>
                ) : (
                  renderTree("", 0)
                )}
              </>
            )}

            {tab === "git" && (
              <>
                {gitError ? (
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
                {activeRemote ? (
                  <>
                    <div className="section-label">
                      <span>Remote Commands</span>
                    </div>
                    {activeRemote.commands.length === 0 ? (
                      <div style={{ padding: 6, fontSize: 12, color: "var(--text-muted)" }}>
                        No remote commands configured.
                      </div>
                    ) : (
                      activeRemote.commands.map((c) => (
                        <div key={c.name} className="repo-card">
                          <div className="project-row">
                            <span style={{ fontWeight: 500 }}>{c.name}</span>
                            <Play size={12} color="var(--accent)" />
                          </div>
                          <div className="project-path">{c.cmd}</div>
                        </div>
                      ))
                    )}
                    <div className="section-label" style={{ marginTop: 10 }}>
                      <span>Port Forwards</span>
                    </div>
                    {activeRemote.forwards.map((f) => (
                      <div key={f.name} className="repo-card">
                        <div className="project-row">
                          <span>{f.name}</span>
                          <span className="tag">
                            :{f.local_port} → :{f.remote_port}
                          </span>
                        </div>
                      </div>
                    ))}
                  </>
                ) : (
                  <>
                    <div className="section-label">
                      <span>Local Project Commands</span>
                    </div>
                    {project.commands.length === 0 ? (
                      <div style={{ padding: 6, fontSize: 12, color: "var(--text-muted)" }}>
                        Define <code>[[commands]]</code> in <code>.harbor.toml</code> for one-click
                        project scripts.
                      </div>
                    ) : (
                      project.commands.map((c) => (
                        <button
                          type="button"
                          key={c.name}
                          className="repo-card"
                          style={{ width: "100%", textAlign: "left", cursor: "pointer" }}
                          onClick={() => onRunLocalCommand(c)}
                          title={`Run "${c.cmd}" in a new PTY session`}
                        >
                          <div className="project-row">
                            <span style={{ fontWeight: 500 }}>{c.name}</span>
                            <Play size={12} color="var(--accent)" />
                          </div>
                          <div className="project-path">{c.cmd}</div>
                        </button>
                      ))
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
