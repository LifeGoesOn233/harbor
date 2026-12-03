import {
  ChevronDown,
  ChevronRight,
  Folder,
  FolderGit2,
  Plus,
  RotateCcw,
  Trash2,
  X,
} from "lucide-react";
import { useState } from "react";
import type { NodeRef, Project, SessionSummary } from "../generated";
import { sessionDotClass } from "../utils/sessionUi";

interface LeftSidebarProps {
  projects: Project[];
  sessions: SessionSummary[];
  activeProjectId: string | null;
  activeSessionId: string | null;
  onSelectProject: (id: string) => void;
  onDeleteProject: (id: string) => void;
  onSelectSession: (projectId: string, sessionId: string) => void;
  onRestartSession: (session: SessionSummary) => void;
  onDeleteSession: (sessionId: string) => void;
  onOpenAddProjectModal: () => void;
  onOpenNewSessionModal: (projectId: string, presetNode?: NodeRef, presetPath?: string) => void;
}

function shortPath(rootPath: string): string {
  const clean = rootPath.replace(/\/+$/, "");
  if (!clean) return "/";
  const parts = clean.split("/");
  return parts.length <= 2 ? clean : parts.slice(-2).join("/");
}

function sessionLocationMeta(s: SessionSummary): { badge: string | null; label: string } {
  if (s.node.kind === "ssh") {
    return { badge: "SSH", label: `${s.node.ssh_host}:${shortPath(s.root_path)}` };
  }
  if (s.node.kind === "remote_daemon") {
    const ep = s.node.endpoint.replace(/^https?:\/\//, "");
    return { badge: "NODE", label: `${ep}:${shortPath(s.root_path)}` };
  }
  return { badge: null, label: shortPath(s.root_path) };
}

export function LeftSidebar({
  projects,
  sessions,
  activeProjectId,
  activeSessionId,
  onSelectProject,
  onDeleteProject,
  onSelectSession,
  onRestartSession,
  onDeleteSession,
  onOpenAddProjectModal,
  onOpenNewSessionModal,
}: LeftSidebarProps) {
  const [collapsedProjects, setCollapsedProjects] = useState<Record<string, boolean>>({});

  const toggleCollapse = (projectId: string) => {
    setCollapsedProjects((prev) => ({
      ...prev,
      [projectId]: !prev[projectId],
    }));
  };

  return (
    <aside className="pane" aria-label="Projects and Sessions">
      <div className="pane-header">
        <span>Projects</span>
        <button className="icon-btn" onClick={onOpenAddProjectModal} title="Create Project">
          <Plus size={14} />
          Add
        </button>
      </div>

      <div className="pane-body">
        {projects.length === 0 ? (
          <div className="empty-state" style={{ height: "auto", padding: "28px 12px" }}>
            <FolderGit2 size={24} />
            <div>No projects</div>
            <button className="btn-ghost" onClick={onOpenAddProjectModal}>
              <Plus size={14} />
              Create Project
            </button>
          </div>
        ) : (
          projects.map((project) => {
            const isSelected = project.id === activeProjectId;
            const isCollapsed = Boolean(collapsedProjects[project.id]);
            const projectSessions = sessions.filter((s) => s.project_id === project.id);
            const liveCount = projectSessions.filter(
              (s) => s.state !== "stopped" && s.state !== "exited",
            ).length;
            const primaryLoc = project.locations[0]?.root_path ?? "abstract project";

            return (
              <div key={project.id} className="project-group">
                <div
                  role="button"
                  tabIndex={0}
                  className={`project-card ${isSelected ? "selected" : ""}`}
                  style={{ marginBottom: 2 }}
                  data-project-id={project.id}
                  title={primaryLoc}
                  onClick={() => onSelectProject(project.id)}
                  onKeyDown={(e) => {
                    if (e.target !== e.currentTarget) return;
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      onSelectProject(project.id);
                    }
                  }}
                >
                  <div className="project-row">
                    <div className="project-title">
                      <button
                        className="icon-btn"
                        style={{ padding: 1, flexShrink: 0 }}
                        aria-label={isCollapsed ? `Expand ${project.name}` : `Collapse ${project.name}`}
                        title={isCollapsed ? "Expand project" : "Collapse project"}
                        onClick={(e) => {
                          e.stopPropagation();
                          toggleCollapse(project.id);
                        }}
                      >
                        {isCollapsed ? <ChevronRight size={12} /> : <ChevronDown size={12} />}
                      </button>
                      <Folder
                        size={14}
                        color={isSelected ? "var(--text-primary)" : "var(--text-muted)"}
                        style={{ flexShrink: 0 }}
                      />
                      <span className="tree-name">{project.name}</span>
                    </div>
                    <div className="row-actions">
                      <span
                        className="tag project-count-tag"
                        title={`${liveCount} live / ${projectSessions.length} total session(s)`}
                      >
                        {projectSessions.length}
                      </span>
                      <div className="row-action-tray">
                        <button
                          className="icon-btn row-action-btn"
                          style={{ padding: 2 }}
                          aria-label={`New Session in ${project.name}`}
                          title={isSelected ? "New Session" : `New Session in ${project.name}`}
                          onClick={(e) => {
                            e.stopPropagation();
                            onOpenNewSessionModal(project.id);
                          }}
                        >
                          <Plus size={12} />
                        </button>
                        <button
                          className="icon-btn row-action-btn danger"
                          style={{ padding: 2 }}
                          aria-label={`Delete project ${project.name}`}
                          title="Delete project"
                          onClick={(e) => {
                            e.stopPropagation();
                            onDeleteProject(project.id);
                          }}
                        >
                          <Trash2 size={12} />
                        </button>
                      </div>
                    </div>
                  </div>
                </div>

                {!isCollapsed && projectSessions.length > 0 && (
                  <div className="sidebar-sessions">
                    {projectSessions.map((s) => {
                      const locMeta = sessionLocationMeta(s);
                      const isStopped = s.state === "stopped" || s.state === "exited";
                      return (
                        <div
                          key={s.id}
                          role="button"
                          tabIndex={0}
                          className={`sidebar-session-row ${s.id === activeSessionId ? "active" : ""}`}
                          data-session-id={s.id}
                          data-session-state={s.state}
                          onClick={() => onSelectSession(project.id, s.id)}
                          onKeyDown={(e) => {
                            if (e.target !== e.currentTarget) return;
                            if (e.key === "Enter" || e.key === " ") {
                              e.preventDefault();
                              onSelectSession(project.id, s.id);
                            }
                          }}
                          title={`${s.title} (${s.state}) — ${s.root_path}`}
                        >
                          <div className="sidebar-session-top">
                            <span
                              style={{
                                display: "inline-flex",
                                alignItems: "center",
                                gap: 6,
                                minWidth: 0,
                                flex: "1 1 auto",
                              }}
                            >
                              <span className={`dot ${sessionDotClass(s.state)}`} />
                              <span className="tree-name">{s.title}</span>
                              {locMeta.badge && <span className="kbd">{locMeta.badge}</span>}
                            </span>
                            <span className="row-action-tray">
                              {isStopped && (
                                <button
                                  className="icon-btn row-action-btn"
                                  style={{ padding: 2 }}
                                  aria-label={`Restart ${s.title}`}
                                  title="Restart session"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    onRestartSession(s);
                                  }}
                                >
                                  <RotateCcw size={11} />
                                </button>
                              )}
                              <button
                                className="icon-btn row-action-btn"
                                style={{ padding: 2 }}
                                aria-label={`New session in ${s.root_path}`}
                                title="New session in same directory"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  onOpenNewSessionModal(project.id, s.node, s.root_path);
                                }}
                              >
                                <Plus size={11} />
                              </button>
                              <button
                                className="icon-btn row-action-btn danger"
                                style={{ padding: 2 }}
                                aria-label={`Delete session ${s.title}`}
                                title="Delete session"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  onDeleteSession(s.id);
                                }}
                              >
                                <X size={11} />
                              </button>
                            </span>
                          </div>
                          <div className="sidebar-session-meta">{locMeta.label}</div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            );
          })
        )}
      </div>
    </aside>
  );
}
