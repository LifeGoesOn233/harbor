import { PanelLeft, PanelRight, Columns2 } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { harborApi } from "./api/client";
import { AgentStage, type LocalDraftTab } from "./components/AgentStage";
import { LeftSidebar } from "./components/LeftSidebar";
import { PreviewStage } from "./components/PreviewStage";
import { RightSidebar } from "./components/RightSidebar";
import type { AgentPreset, FsReadResponse, HealthResponse, Project } from "./generated";

export function App() {
  const [health, setHealth] = useState<HealthResponse | null>(null);
  const [wsConnected, setWsConnected] = useState(false);
  const [projects, setProjects] = useState<Project[]>([]);
  const [presets, setPresets] = useState<AgentPreset[]>([]);
  const [activeProjectId, setActiveProjectId] = useState<string | null>(null);
  const [selectedEnv, setSelectedEnv] = useState<string>("local");

  // Four-pane visibility & widths
  const [showLeft, setShowLeft] = useState(true);
  const [showPreview, setShowPreview] = useState(false);
  const [showRight, setShowRight] = useState(true);
  const [leftWidth, setLeftWidth] = useState(250);
  const [previewWidth, setPreviewWidth] = useState(460);
  const [rightWidth, setRightWidth] = useState(270);

  // TUI draft tabs (wired to real PTY streams in Phase 1)
  const [tabs, setTabs] = useState<LocalDraftTab[]>([]);
  const [activeTabId, setActiveTabId] = useState<string | null>(null);

  // Live file preview state
  const [previewFile, setPreviewFile] = useState<FsReadResponse | null>(null);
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
      const [h, ps, prs] = await Promise.all([
        harborApi.health(),
        harborApi.listProjects(),
        harborApi.listPresets(),
      ]);
      setHealth(h);
      setProjects(ps);
      setPresets(prs);
      setActiveProjectId((curr) => {
        if (curr && ps.some((p) => p.id === curr)) return curr;
        return ps[0]?.id ?? null;
      });
    } catch {
      setHealth(null);
    }
  }, []);

  useEffect(() => {
    void refreshData();
    const disconnect = harborApi.connectEvents(
      (evt) => {
        if (evt.type === "projects_changed" || evt.type === "hello") {
          void refreshData();
        }
      },
      (connected) => {
        setWsConnected(connected);
        if (connected) void refreshData();
      },
    );
    return disconnect;
  }, [refreshData]);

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

  const handleSelectProject = (id: string) => {
    setActiveProjectId(id);
    setSelectedEnv("local");
    setPreviewFile(null);
    setPreviewError(null);
  };

  const handleDeleteProject = async (id: string) => {
    try {
      await harborApi.deleteProject(id);
      setTabs((prev) => prev.filter((t) => t.projectId !== id));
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

  const handleLaunchPreset = (preset: AgentPreset) => {
    if (!activeProject) return;
    const id = `${preset.id}-${Date.now()}`;
    const next: LocalDraftTab = {
      id,
      projectId: activeProject.id,
      preset,
      createdAt: new Date().toISOString(),
    };
    setTabs((prev) => [...prev, next]);
    setActiveTabId(id);
  };

  const handleCloseTab = (id: string) => {
    setTabs((prev) => prev.filter((t) => t.id !== id));
    if (activeTabId === id) {
      setActiveTabId(null);
    }
  };

  const handleSelectFile = async (relPath: string) => {
    if (!activeProject) return;
    setShowPreview(true);
    setPreviewLoading(true);
    setPreviewError(null);
    try {
      const res = await harborApi.readFile(activeProject.id, relPath);
      setPreviewFile(res);
    } catch (err) {
      setPreviewFile(null);
      setPreviewError(err instanceof Error ? err.message : String(err));
    } finally {
      setPreviewLoading(false);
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
            {health ? `daemon v${health.version} · pid ${health.pid}` : "daemon offline"}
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
                activeProjectId={activeProjectId}
                presets={presets}
                onSelectProject={handleSelectProject}
                onDeleteProject={handleDeleteProject}
                onOpenAddModal={() => {
                  setAddError(null);
                  setShowAddModal(true);
                }}
                onLaunchPreset={handleLaunchPreset}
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
          tabs={tabs}
          activeTabId={activeTabId}
          presets={presets}
          wsConnected={wsConnected}
          onSelectTab={setActiveTabId}
          onCloseTab={handleCloseTab}
          onLaunchPreset={handleLaunchPreset}
        />

        {showPreview && (
          <>
            <div
              className="resizer"
              onMouseDown={startResize(setPreviewWidth, previewWidth, -1, 280, 900)}
            />
            <div style={{ width: previewWidth, flexShrink: 0, display: "flex" }}>
              <PreviewStage
                file={previewFile}
                loading={previewLoading}
                error={previewError}
                onClose={() => setShowPreview(false)}
              />
            </div>
          </>
        )}

        {showRight && (
          <>
            <div
              className="resizer"
              onMouseDown={startResize(setRightWidth, rightWidth, -1, 210, 460)}
            />
            <div style={{ width: rightWidth, flexShrink: 0, display: "flex" }}>
              <RightSidebar
                project={activeProject}
                selectedEnv={selectedEnv}
                activeFilePath={previewFile?.rel_path ?? null}
                onChangeEnv={setSelectedEnv}
                onSelectFile={handleSelectFile}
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
