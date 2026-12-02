import { Columns2, PanelLeft, PanelRight } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  harborApi,
  harborWs,
  onDesktopNotificationClick,
  sendDesktopNotification,
} from "./api/client";
import { AgentStage } from "./components/AgentStage";
import { LeftSidebar } from "./components/LeftSidebar";
import { PreviewStage, type PreviewTarget } from "./components/PreviewStage";
import { RightSidebar } from "./components/RightSidebar";
import type {
  AgentPreset,
  CommandSpec,
  HealthResponse,
  Project,
  RemoteTarget,
  SessionSummary,
} from "./generated";

interface ProjectViewState {
  activeSessionId: string | null;
  secondarySessionId: string | null;
  focusedSessionId: string | null;
  splitMode: boolean;
}

const EMPTY_PROJECT_VIEW: ProjectViewState = {
  activeSessionId: null,
  secondarySessionId: null,
  focusedSessionId: null,
  splitMode: false,
};

export function App() {
  const [health, setHealth] = useState<HealthResponse | null>(null);
  const [wsConnected, setWsConnected] = useState(false);
  const [projects, setProjects] = useState<Project[]>([]);
  const [presets, setPresets] = useState<AgentPreset[]>([]);
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [activeProjectId, setActiveProjectId] = useState<string | null>(null);
  const [selectedEnv, setSelectedEnv] = useState<string>("local");

  // Four-pane visibility & widths
  const [showLeft, setShowLeft] = useState(true);
  const [showPreview, setShowPreview] = useState(false);
  const [showRight, setShowRight] = useState(true);
  const [leftWidth, setLeftWidth] = useState(250);
  const [previewWidth, setPreviewWidth] = useState(480);
  const [rightWidth, setRightWidth] = useState(280);
  const [viewportWidth, setViewportWidth] = useState(() =>
    typeof window !== "undefined" ? window.innerWidth : 1440,
  );

  const leftWrapRef = useRef<HTMLDivElement | null>(null);
  const previewWrapRef = useRef<HTMLDivElement | null>(null);
  const rightWrapRef = useRef<HTMLDivElement | null>(null);

  // Per-project TUI session view memory (active tab, split mode, focused target)
  const [projectViews, setProjectViews] = useState<Record<string, ProjectViewState>>({});
  const [spawnError, setSpawnError] = useState<string | null>(null);
  const [forwardsRevision, setForwardsRevision] = useState(0);
  const effectivePasteRef = useRef<string | null>(null);

  // Preview state (code file OR multi-repo Git diff)
  const [previewTarget, setPreviewTarget] = useState<PreviewTarget | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);

  // Add project modal
  const [showAddModal, setShowAddModal] = useState(false);
  const [newPath, setNewPath] = useState("");
  const [newName, setNewName] = useState("");
  const [addError, setAddError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const updateProjectView = useCallback(
    (projectId: string, updater: (prev: ProjectViewState) => ProjectViewState) => {
      setProjectViews((prev) => {
        const current = prev[projectId] ?? EMPTY_PROJECT_VIEW;
        const next = updater(current);
        return { ...prev, [projectId]: next };
      });
    },
    [],
  );

  const refreshData = useCallback(async () => {
    try {
      const [h, ps, prs, ss] = await Promise.all([
        harborApi.health(),
        harborApi.listProjects(),
        harborApi.listPresets(),
        harborApi.listSessions(),
      ]);
      setHealth(h);
      setProjects(ps);
      setPresets(prs);
      setSessions(ss);
      setActiveProjectId((curr) => {
        if (curr && ps.some((p) => p.id === curr)) return curr;
        return ps[0]?.id ?? null;
      });
    } catch {
      setHealth(null);
    }
  }, []);

  const refreshSessions = useCallback(async () => {
    try {
      const ss = await harborApi.listSessions();
      setSessions(ss);
    } catch {
      // ignore transient errors
    }
  }, []);

  useEffect(() => {
    void refreshData();
    const unsubStatus = harborWs.onStatus((connected) => {
      setWsConnected(connected);
      if (connected) void refreshData();
    });
    const unsubControl = harborWs.onControl((evt) => {
      if (evt.type === "projects_changed" || evt.type === "hello") {
        void refreshData();
      } else if (evt.type === "sessions_changed") {
        void refreshSessions();
      } else if (evt.type === "session_state_changed") {
        setSessions((prev) =>
          prev.map((s) =>
            s.id === evt.session_id
              ? { ...s, state: evt.state, exit_code: evt.exit_code }
              : s,
          ),
        );
      } else if (evt.type === "port_forwards_changed") {
        setForwardsRevision((r) => r + 1);
      } else if (evt.type === "session_notification") {
        if (!document.hasFocus() || evt.session_id !== effectivePasteRef.current) {
          sendDesktopNotification({
            title: evt.title,
            body: evt.body,
            projectId: evt.project_id,
            sessionId: evt.session_id,
          });
        }
      }
    });
    const unsubNotifyClick = onDesktopNotificationClick(({ projectId, sessionId }) => {
      if (projectId) {
        setActiveProjectId(projectId);
        setSelectedEnv("local");
        if (sessionId) {
          updateProjectView(projectId, (prev) => ({
            ...prev,
            activeSessionId: sessionId,
            focusedSessionId: sessionId,
          }));
        }
      }
    });
    return () => {
      unsubStatus();
      unsubControl();
      unsubNotifyClick();
    };
  }, [refreshData, refreshSessions, updateProjectView]);

  useEffect(() => {
    const onWindowResize = () => setViewportWidth(window.innerWidth);
    window.addEventListener("resize", onWindowResize);
    return () => window.removeEventListener("resize", onWindowResize);
  }, []);

  // Global keyboard shortcuts for toggling panes: Cmd/Ctrl + B / E / J
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey)) return;
      const key = e.key.toLowerCase();
      if (key === "b") {
        e.preventDefault();
        setShowLeft((v) => !v);
      } else if (key === "e") {
        e.preventDefault();
        setShowPreview((v) => !v);
      } else if (key === "j") {
        e.preventDefault();
        setShowRight((v) => !v);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  const activeProject = projects.find((p) => p.id === activeProjectId) ?? null;
  const activeProjectSessions = activeProject
    ? sessions.filter((s) => s.project_id === activeProject.id)
    : [];
  const currentView = activeProject
    ? (projectViews[activeProject.id] ?? EMPTY_PROJECT_VIEW)
    : EMPTY_PROJECT_VIEW;

  const activeSessionId = currentView.activeSessionId;
  const secondarySessionId = currentView.secondarySessionId;
  const focusedSessionId = currentView.focusedSessionId;
  const splitMode = currentView.splitMode;

  const effectivePasteSessionId =
    (focusedSessionId && activeProjectSessions.some((s) => s.id === focusedSessionId)
      ? focusedSessionId
      : null) ??
    (activeSessionId && activeProjectSessions.some((s) => s.id === activeSessionId)
      ? activeSessionId
      : null) ??
    activeProjectSessions[0]?.id ??
    null;
  effectivePasteRef.current = effectivePasteSessionId;

  const handleSelectProject = (id: string) => {
    setActiveProjectId(id);
    setSelectedEnv("local");
    setPreviewTarget(null);
    setPreviewError(null);
    setSpawnError(null);
  };

  const handleDeleteProject = async (id: string) => {
    try {
      await harborApi.deleteProject(id);
      await refreshData();
    } catch {
      // handled on next refresh
    }
  };

  const handleRegisterProject = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newPath.trim()) return;
    setSubmitting(true);
    setAddError(null);
    try {
      const created = await harborApi.registerProject({
        root_path: newPath.trim(),
        name: newName.trim() ? newName.trim() : null,
      });
      setShowAddModal(false);
      setNewPath("");
      setNewName("");
      await refreshData();
      setActiveProjectId(created.id);
      setSelectedEnv("local");
    } catch (err) {
      setAddError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  const handleLaunchPreset = async (preset: AgentPreset, cwdRel?: string) => {
    if (!activeProject) return;
    setSpawnError(null);
    try {
      const created = await harborApi.createSession({
        project_id: activeProject.id,
        preset_id: preset.id,
        command: null,
        args: null,
        cwd_rel: cwdRel && cwdRel !== "." ? cwdRel : null,
        remote_target_id: null,
        title: null,
        cols: 120,
        rows: 36,
      });
      setSessions((prev) => [...prev.filter((s) => s.id !== created.id), created]);
      updateProjectView(activeProject.id, (prev) => ({
        ...prev,
        activeSessionId: created.id,
        focusedSessionId: created.id,
      }));
    } catch (err) {
      setSpawnError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleRunLocalCommand = async (cmd: CommandSpec) => {
    if (!activeProject) return;
    setSpawnError(null);
    try {
      const created = await harborApi.createSession({
        project_id: activeProject.id,
        preset_id: null,
        command: "/bin/bash",
        args: ["-lc", cmd.cmd],
        cwd_rel: null,
        remote_target_id: null,
        title: cmd.name,
        cols: 120,
        rows: 36,
      });
      setSessions((prev) => [...prev.filter((s) => s.id !== created.id), created]);
      updateProjectView(activeProject.id, (prev) => ({
        ...prev,
        activeSessionId: created.id,
        focusedSessionId: created.id,
      }));
    } catch (err) {
      setSpawnError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleLaunchRemoteShell = async (remote: RemoteTarget) => {
    if (!activeProject) return;
    setSpawnError(null);
    try {
      const created = await harborApi.createSession({
        project_id: activeProject.id,
        preset_id: null,
        command: null,
        args: null,
        cwd_rel: null,
        remote_target_id: remote.id,
        title: `SSH · ${remote.name}`,
        cols: 120,
        rows: 36,
      });
      setSessions((prev) => [...prev.filter((s) => s.id !== created.id), created]);
      updateProjectView(activeProject.id, (prev) => ({
        ...prev,
        activeSessionId: created.id,
        focusedSessionId: created.id,
      }));
    } catch (err) {
      setSpawnError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleRunRemoteCommand = async (remote: RemoteTarget, cmd: CommandSpec) => {
    if (!activeProject) return;
    setSpawnError(null);
    try {
      const created = await harborApi.createSession({
        project_id: activeProject.id,
        preset_id: null,
        command: cmd.cmd,
        args: null,
        cwd_rel: null,
        remote_target_id: remote.id,
        title: `${remote.name} · ${cmd.name}`,
        cols: 120,
        rows: 36,
      });
      setSessions((prev) => [...prev.filter((s) => s.id !== created.id), created]);
      updateProjectView(activeProject.id, (prev) => ({
        ...prev,
        activeSessionId: created.id,
        focusedSessionId: created.id,
      }));
    } catch (err) {
      setSpawnError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleRestartSession = async (session: SessionSummary) => {
    const preset = presets.find((p) => p.id === session.preset_id);
    const remote = session.remote_target_id
      ? activeProject?.remotes.find((r) => r.id === session.remote_target_id)
      : undefined;
    const matchedRemoteCmd = remote?.commands.find(
      (c) =>
        session.title === `${remote.name} · ${c.name}` ||
        session.command === `ssh ${remote.ssh_host} · ${c.cmd}`,
    );
    const matchedCmd = !preset && !remote
      ? activeProject?.commands.find((c) => c.name === session.title)
      : undefined;
    await handleKillSession(session.id);
    if (preset) {
      await handleLaunchPreset(preset);
    } else if (remote && matchedRemoteCmd) {
      await handleRunRemoteCommand(remote, matchedRemoteCmd);
    } else if (remote) {
      await handleLaunchRemoteShell(remote);
    } else if (matchedCmd) {
      await handleRunLocalCommand(matchedCmd);
    } else if (activeProject) {
      const created = await harborApi.createSession({
        project_id: activeProject.id,
        preset_id: null,
        command: session.command,
        args: [],
        cwd_rel: null,
        remote_target_id: null,
        title: session.title,
        cols: 120,
        rows: 36,
      });
      setSessions((prev) => [...prev.filter((s) => s.id !== created.id), created]);
      updateProjectView(activeProject.id, (prev) => ({
        ...prev,
        activeSessionId: created.id,
        focusedSessionId: created.id,
      }));
    }
  };

  const handleKillSession = async (id: string) => {
    try {
      await harborApi.deleteSession(id);
      setSessions((prev) => prev.filter((s) => s.id !== id));
      setProjectViews((prev) => {
        const next: Record<string, ProjectViewState> = {};
        for (const [pid, view] of Object.entries(prev)) {
          next[pid] = {
            ...view,
            activeSessionId: view.activeSessionId === id ? null : view.activeSessionId,
            secondarySessionId: view.secondarySessionId === id ? null : view.secondarySessionId,
            focusedSessionId: view.focusedSessionId === id ? null : view.focusedSessionId,
          };
        }
        return next;
      });
    } catch {
      // ignore
    }
  };

  const handleToggleSplit = () => {
    if (!activeProject) return;
    updateProjectView(activeProject.id, (prev) => {
      const nextSplit = !prev.splitMode;
      let nextSecondary = prev.secondarySessionId;
      if (nextSplit && !nextSecondary) {
        const primary =
          activeProjectSessions.find((s) => s.id === prev.activeSessionId)?.id ??
          activeProjectSessions[0]?.id ??
          null;
        nextSecondary = activeProjectSessions.find((s) => s.id !== primary)?.id ?? null;
      }
      return {
        ...prev,
        splitMode: nextSplit,
        secondarySessionId: nextSecondary,
      };
    });
  };

  const handleSelectFile = async (relPath: string) => {
    if (!activeProject) return;
    setShowPreview(true);
    setPreviewLoading(true);
    setPreviewError(null);
    try {
      const remoteId = selectedEnv !== "local" ? selectedEnv : undefined;
      const res = await harborApi.readFile(activeProject.id, relPath, remoteId);
      setPreviewTarget({ kind: "file", data: res });
    } catch (err) {
      setPreviewTarget(null);
      setPreviewError(err instanceof Error ? err.message : String(err));
    } finally {
      setPreviewLoading(false);
    }
  };

  const handleSelectDiff = async (repoRelPath: string, filePath?: string, staged = false) => {
    if (!activeProject) return;
    setShowPreview(true);
    setPreviewLoading(true);
    setPreviewError(null);
    try {
      const res = await harborApi.getGitDiff(activeProject.id, repoRelPath, filePath, staged);
      setPreviewTarget({ kind: "diff", data: res });
    } catch (err) {
      setPreviewTarget(null);
      setPreviewError(err instanceof Error ? err.message : String(err));
    } finally {
      setPreviewLoading(false);
    }
  };

  const handleSendToTui = async (text: string) => {
    if (!effectivePasteSessionId) return;
    try {
      await harborApi.pasteSession(effectivePasteSessionId, { text, submit: false });
    } catch {
      // ignore
    }
  };

  const startResize = (
    wrapRef: React.RefObject<HTMLDivElement | null>,
    setter: React.Dispatch<React.SetStateAction<number>>,
    initial: number,
    sign: 1 | -1,
    min: number,
    max: number,
  ) => {
    return (e: React.MouseEvent<HTMLDivElement>) => {
      e.preventDefault();
      const resizerEl = e.currentTarget;
      const startX = e.clientX;
      const startWidth = wrapRef.current?.offsetWidth ?? initial;
      let latestWidth = startWidth;

      const otherSideWidths =
        (wrapRef !== leftWrapRef && showLeft
          ? (leftWrapRef.current?.offsetWidth ?? leftWidth)
          : 0) +
        (wrapRef !== previewWrapRef && showPreview
          ? (previewWrapRef.current?.offsetWidth ?? previewWidth)
          : 0) +
        (wrapRef !== rightWrapRef && showRight
          ? (rightWrapRef.current?.offsetWidth ?? rightWidth)
          : 0);
      const resizerCount = (showLeft ? 1 : 0) + (showPreview ? 1 : 0) + (showRight ? 1 : 0);
      const viewportLimit = Math.max(
        min,
        window.innerWidth - 260 - otherSideWidths - resizerCount * 4,
      );
      const effectiveMax = Math.min(max, viewportLimit);

      resizerEl.classList.add("dragging");
      const prevSelect = document.body.style.userSelect;
      const prevCursor = document.body.style.cursor;
      document.body.style.userSelect = "none";
      document.body.style.cursor = "col-resize";

      const onMove = (ev: MouseEvent) => {
        const delta = (ev.clientX - startX) * sign;
        latestWidth = Math.max(min, Math.min(effectiveMax, startWidth + delta));
        if (wrapRef.current) {
          wrapRef.current.style.width = `${latestWidth}px`;
        }
      };

      const onUp = () => {
        window.removeEventListener("mousemove", onMove);
        window.removeEventListener("mouseup", onUp);
        resizerEl.classList.remove("dragging");
        document.body.style.userSelect = prevSelect;
        document.body.style.cursor = prevCursor;
        setter(latestWidth);
      };

      window.addEventListener("mousemove", onMove);
      window.addEventListener("mouseup", onUp);
    };
  };

  // Clamp side pane widths so the central Agent stage always retains at least 260px
  const rawLeft = showLeft ? leftWidth : 0;
  const rawPreview = showPreview ? previewWidth : 0;
  const rawRight = showRight ? rightWidth : 0;
  const resizerAllowance =
    ((showLeft ? 1 : 0) + (showPreview ? 1 : 0) + (showRight ? 1 : 0)) * 4;
  const maxSideBudget = Math.max(240, viewportWidth - 260 - resizerAllowance);
  const totalSide = rawLeft + rawPreview + rawRight;
  const scale = totalSide > maxSideBudget ? maxSideBudget / totalSide : 1;

  const displayLeftWidth = Math.round(rawLeft * scale);
  const displayPreviewWidth = Math.round(rawPreview * scale);
  const displayRightWidth = Math.round(rawRight * scale);

  return (
    <div className="harbor-shell">
      <header className="topbar">
        <div className="topbar-left">
          <div className="brand">
            <span className="brand-mark">H</span>
            <span>Harbor</span>
          </div>
          <span className="divider-v" />
          <div className="breadcrumb">
            {activeProject ? (
              <>
                <span className="breadcrumb-name">{activeProject.name}</span>
                <span className="tag">
                  {activeProject.layout_kind === "multi_repo"
                    ? `multi-repo (${activeProject.repos.length})`
                    : activeProject.layout_kind === "single_repo"
                      ? `single-repo · ${activeProject.repos[0]?.branch ?? "git"}`
                      : "plain-dir"}
                </span>
              </>
            ) : (
              <span>No project selected</span>
            )}
          </div>
        </div>

        <div className="topbar-right">
          <div
            className="daemon-pill"
            title={`Daemon endpoint: ${harborApi.baseUrl || window.location.origin}`}
          >
            <span className={`dot ${health && wsConnected ? "dot-ok" : "dot-err"}`} />
            {health
              ? `daemon v${health.version} · ${sessions.length} pty`
              : "daemon offline"}
          </div>

          <span className="divider-v" />

          <button
            className={`icon-btn ${showLeft ? "active" : ""}`}
            onClick={() => setShowLeft((v) => !v)}
            title="Toggle Left Sidebar (Cmd/Ctrl+B)"
          >
            <PanelLeft size={14} />
          </button>
          <button
            className={`icon-btn ${showPreview ? "active" : ""}`}
            onClick={() => setShowPreview((v) => !v)}
            title="Toggle Preview Stage (Cmd/Ctrl+E)"
          >
            <Columns2 size={14} />
            Preview
          </button>
          <button
            className={`icon-btn ${showRight ? "active" : ""}`}
            onClick={() => setShowRight((v) => !v)}
            title="Toggle Right Sidebar (Cmd/Ctrl+J)"
          >
            <PanelRight size={14} />
          </button>
        </div>
      </header>

      <div className="panes">
        {showLeft && (
          <>
            <div
              ref={leftWrapRef}
              style={{
                width: displayLeftWidth,
                maxWidth: "30vw",
                flexShrink: 0,
                display: "flex",
                overflow: "hidden",
              }}
            >
              <LeftSidebar
                projects={projects}
                sessions={sessions}
                activeProjectId={activeProjectId}
                activeSessionId={effectivePasteSessionId}
                presets={presets}
                onSelectProject={handleSelectProject}
                onDeleteProject={handleDeleteProject}
                onSelectSession={(projectId, sessionId) => {
                  if (projectId !== activeProjectId) {
                    setActiveProjectId(projectId);
                    setSelectedEnv("local");
                  }
                  updateProjectView(projectId, (prev) => ({
                    ...prev,
                    activeSessionId: sessionId,
                    focusedSessionId: sessionId,
                  }));
                }}
                onKillSession={handleKillSession}
                onOpenAddModal={() => {
                  setAddError(null);
                  setShowAddModal(true);
                }}
                onLaunchPreset={(preset) => void handleLaunchPreset(preset)}
                onSelectRemote={(remoteId) => {
                  setSelectedEnv(remoteId);
                  setShowRight(true);
                }}
                onLaunchRemoteShell={(remote) => void handleLaunchRemoteShell(remote)}
              />
            </div>
            <div
              className="resizer"
              onMouseDown={startResize(leftWrapRef, setLeftWidth, leftWidth, 1, 190, 420)}
            />
          </>
        )}

        <AgentStage
          project={activeProject}
          sessions={sessions}
          activeSessionId={activeSessionId}
          secondarySessionId={secondarySessionId}
          focusedSessionId={focusedSessionId}
          splitMode={splitMode}
          presets={presets}
          spawnError={spawnError}
          onSelectSession={(id) => {
            if (activeProject) {
              updateProjectView(activeProject.id, (prev) => ({
                ...prev,
                activeSessionId: id,
              }));
            }
          }}
          onSelectSecondary={(id) => {
            if (activeProject) {
              updateProjectView(activeProject.id, (prev) => ({
                ...prev,
                secondarySessionId: id,
              }));
            }
          }}
          onFocusSession={(id) => {
            if (activeProject) {
              updateProjectView(activeProject.id, (prev) => ({
                ...prev,
                focusedSessionId: id,
              }));
            }
          }}
          onToggleSplit={handleToggleSplit}
          onKillSession={(id) => void handleKillSession(id)}
          onLaunchPreset={(preset, cwdRel) => void handleLaunchPreset(preset, cwdRel)}
          onRestartSession={(s) => void handleRestartSession(s)}
        />

        {showPreview && (
          <>
            <div
              className="resizer"
              onMouseDown={startResize(
                previewWrapRef,
                setPreviewWidth,
                previewWidth,
                -1,
                280,
                920,
              )}
            />
            <div
              ref={previewWrapRef}
              style={{
                width: displayPreviewWidth,
                maxWidth: "45vw",
                flexShrink: 0,
                display: "flex",
                overflow: "hidden",
              }}
            >
              <PreviewStage
                target={previewTarget}
                loading={previewLoading}
                error={previewError}
                hasActiveSession={effectivePasteSessionId !== null}
                onToggleDiffStaged={(staged) => {
                  if (previewTarget?.kind === "diff") {
                    void handleSelectDiff(
                      previewTarget.data.repo_rel_path,
                      previewTarget.data.file_path ?? undefined,
                      staged,
                    );
                  }
                }}
                onSendToTui={(text) => void handleSendToTui(text)}
                onClose={() => setShowPreview(false)}
              />
            </div>
          </>
        )}

        {showRight && (
          <>
            <div
              className="resizer"
              onMouseDown={startResize(rightWrapRef, setRightWidth, rightWidth, -1, 220, 480)}
            />
            <div
              ref={rightWrapRef}
              style={{
                width: displayRightWidth,
                maxWidth: "30vw",
                flexShrink: 0,
                display: "flex",
                overflow: "hidden",
              }}
            >
              <RightSidebar
                project={activeProject}
                selectedEnv={selectedEnv}
                activeFilePath={
                  previewTarget?.kind === "file" ? previewTarget.data.rel_path : null
                }
                hasActiveSession={effectivePasteSessionId !== null}
                forwardsRevision={forwardsRevision}
                onChangeEnv={setSelectedEnv}
                onSelectFile={handleSelectFile}
                onSelectDiff={(repo, file, staged) =>
                  void handleSelectDiff(repo, file, staged)
                }
                onQuickPasteRef={(relPath) => void handleSendToTui(`@${relPath} `)}
                onRunLocalCommand={(cmd) => void handleRunLocalCommand(cmd)}
                onLaunchRemoteShell={(remote) => void handleLaunchRemoteShell(remote)}
                onRunRemoteCommand={(remote, cmd) => void handleRunRemoteCommand(remote, cmd)}
              />
            </div>
          </>
        )}
      </div>

      {showAddModal && (
        <div className="modal-backdrop" onClick={() => setShowAddModal(false)}>
          <form
            className="modal"
            onClick={(e) => e.stopPropagation()}
            onSubmit={handleRegisterProject}
          >
            <h2>Register Local Project</h2>
            <div style={{ fontSize: 12, color: "var(--text-secondary)" }}>
              Point Harbor at any local folder — a single Git repo, a multi-repo worktree folder
              (e.g. <code>~/ws/projects/proj-a</code>), or a plain directory.
            </div>
            <div className="field">
              <label htmlFor="project-path">Local Folder Path</label>
              <input
                id="project-path"
                autoFocus
                placeholder="~/ws/harbor"
                value={newPath}
                onChange={(e) => setNewPath(e.target.value)}
                required
              />
            </div>
            <div className="field">
              <label htmlFor="project-name">Display Name (optional)</label>
              <input
                id="project-name"
                placeholder="Defaults to folder name or .harbor.toml"
                value={newName}
                onChange={(e) => setNewName(e.target.value)}
              />
            </div>
            {addError && <div className="error-banner">{addError}</div>}
            <div className="modal-actions">
              <button
                type="button"
                className="btn-ghost"
                onClick={() => setShowAddModal(false)}
              >
                Cancel
              </button>
              <button type="submit" className="btn-primary" disabled={submitting}>
                {submitting ? "Registering…" : "Register Project"}
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}
