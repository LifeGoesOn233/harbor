import { Columns2, PanelLeft, PanelRight } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { harborApi, harborWs } from "./api/client";
import { AgentStage } from "./components/AgentStage";
import { LeftSidebar } from "./components/LeftSidebar";
import { PreviewStage, type PreviewTarget } from "./components/PreviewStage";
import { RightSidebar } from "./components/RightSidebar";
import type { AgentPreset, HealthResponse, Project, SessionSummary } from "./generated";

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

  // Active TUI sessions (primary + optional right split + focused target for @ref paste)
  const [activeSessionId, setActiveSessionId] = useState<string | null>(null);
  const [secondarySessionId, setSecondarySessionId] = useState<string | null>(null);
  const [focusedSessionId, setFocusedSessionId] = useState<string | null>(null);
  const [spawnError, setSpawnError] = useState<string | null>(null);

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
      }
    });
    return () => {
      unsubStatus();
      unsubControl();
    };
  }, [refreshData, refreshSessions]);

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
  const effectivePasteSessionId =
    (focusedSessionId && activeProjectSessions.some((s) => s.id === focusedSessionId)
      ? focusedSessionId
      : null) ??
    (activeSessionId && activeProjectSessions.some((s) => s.id === activeSessionId)
      ? activeSessionId
      : null) ??
    activeProjectSessions[0]?.id ??
    null;

  const handleSelectProject = (id: string) => {
    setActiveProjectId(id);
    setSelectedEnv("local");
    setPreviewTarget(null);
    setPreviewError(null);
    setSpawnError(null);
    const first = sessions.find((s) => s.project_id === id);
    setActiveSessionId(first?.id ?? null);
    setFocusedSessionId(first?.id ?? null);
    setSecondarySessionId(null);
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
        title: null,
        cols: 120,
        rows: 36,
      });
      setSessions((prev) => [...prev.filter((s) => s.id !== created.id), created]);
      setActiveSessionId(created.id);
      setFocusedSessionId(created.id);
    } catch (err) {
      setSpawnError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleRestartSession = async (session: SessionSummary) => {
    const preset = presets.find((p) => p.id === session.preset_id);
    await handleKillSession(session.id);
    if (preset) {
      await handleLaunchPreset(preset);
    } else if (activeProject) {
      const created = await harborApi.createSession({
        project_id: activeProject.id,
        preset_id: null,
        command: session.command,
        args: [],
        cwd_rel: null,
        title: session.title,
        cols: 120,
        rows: 36,
      });
      setSessions((prev) => [...prev.filter((s) => s.id !== created.id), created]);
      setActiveSessionId(created.id);
      setFocusedSessionId(created.id);
    }
  };

  const handleKillSession = async (id: string) => {
    try {
      await harborApi.deleteSession(id);
      setSessions((prev) => prev.filter((s) => s.id !== id));
      if (activeSessionId === id) setActiveSessionId(null);
      if (secondarySessionId === id) setSecondarySessionId(null);
      if (focusedSessionId === id) setFocusedSessionId(null);
    } catch {
      // ignore
    }
  };

  const handleSelectFile = async (relPath: string) => {
    if (!activeProject) return;
    setShowPreview(true);
    setPreviewLoading(true);
    setPreviewError(null);
    try {
      const res = await harborApi.readFile(activeProject.id, relPath);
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
    setter: React.Dispatch<React.SetStateAction<number>>,
    initial: number,
    sign: 1 | -1,
    min: number,
    max: number,
  ) => {
    return (e: React.MouseEvent) => {
      e.preventDefault();
      const startX = e.clientX;
      const onMove = (ev: MouseEvent) => {
        const delta = (ev.clientX - startX) * sign;
        setter(Math.max(min, Math.min(max, initial + delta)));
      };
      const onUp = () => {
        window.removeEventListener("mousemove", onMove);
        window.removeEventListener("mouseup", onUp);
      };
      window.addEventListener("mousemove", onMove);
      window.addEventListener("mouseup", onUp);
    };
  };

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
          <div className="daemon-pill" title={`Daemon endpoint: ${harborApi.baseUrl}`}>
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
            <div style={{ width: leftWidth, flexShrink: 0, display: "flex" }}>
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
                  setActiveSessionId(sessionId);
                  setFocusedSessionId(sessionId);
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
              />
            </div>
            <div
              className="resizer"
              onMouseDown={startResize(setLeftWidth, leftWidth, 1, 190, 420)}
            />
          </>
        )}

        <AgentStage
          project={activeProject}
          sessions={sessions}
          activeSessionId={activeSessionId}
          secondarySessionId={secondarySessionId}
          focusedSessionId={focusedSessionId}
          presets={presets}
          spawnError={spawnError}
          onSelectSession={setActiveSessionId}
          onSelectSecondary={setSecondarySessionId}
          onFocusSession={setFocusedSessionId}
          onKillSession={(id) => void handleKillSession(id)}
          onLaunchPreset={(preset, cwdRel) => void handleLaunchPreset(preset, cwdRel)}
          onRestartSession={(s) => void handleRestartSession(s)}
        />

        {showPreview && (
          <>
            <div
              className="resizer"
              onMouseDown={startResize(setPreviewWidth, previewWidth, -1, 280, 920)}
            />
            <div style={{ width: previewWidth, flexShrink: 0, display: "flex" }}>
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
              onMouseDown={startResize(setRightWidth, rightWidth, -1, 220, 480)}
            />
            <div style={{ width: rightWidth, flexShrink: 0, display: "flex" }}>
              <RightSidebar
                project={activeProject}
                selectedEnv={selectedEnv}
                activeFilePath={
                  previewTarget?.kind === "file" ? previewTarget.data.rel_path : null
                }
                hasActiveSession={effectivePasteSessionId !== null}
                onChangeEnv={setSelectedEnv}
                onSelectFile={handleSelectFile}
                onSelectDiff={(repo, file, staged) =>
                  void handleSelectDiff(repo, file, staged)
                }
                onQuickPasteRef={(relPath) => void handleSendToTui(`@${relPath} `)}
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
                placeholder="/home/antigravity/harbor"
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
