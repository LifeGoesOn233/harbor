import {
  Archive,
  ArchiveRestore,
  ChevronDown,
  ChevronRight,
  ImagePlus,
  FolderGit2,
  Pencil,
  Pin,
  Plus,
  RotateCcw,
  Trash2,
  X,
} from "lucide-react";
import { memo, useEffect, useMemo, useState } from "react";
import type { NodeRef, Project, SessionSummary } from "../generated";
import { ViewportContextMenu } from "./ViewportContextMenu";
import { ProjectIcon, ProjectIconDialog } from "./ProjectIcon";
import { AgentPresetIcon } from "./icons/AgentPresetIcon";
import { SessionStateGlyph, SessionStatePill, sessionStateLabel } from "./SessionStateBadge";

import { needsAttention, useDisplayState, type DisplayState } from "../utils/sessionStatus";

type SidebarViewMode = "projects" | "states" | "archived";

interface StateGroupDef {
  id: "needs_input" | "working" | "done" | "idle" | "ended" | "offline";
  label: string;
  states: DisplayState[];
  dotClass: string;
}

const STATE_GROUPS: readonly StateGroupDef[] = [
  {
    id: "needs_input",
    label: "Needs attention",
    states: ["waiting_approval", "needs_input", "blocked"],
    dotClass: "dot-warn",
  },
  {
    id: "working",
    label: "Working",
    states: ["working"],
    dotClass: "dot-working",
  },
  {
    id: "done",
    label: "Turn ended",
    states: ["done", "failed", "interrupted"],
    dotClass: "dot-done",
  },
  {
    id: "idle",
    label: "Idle / Running",
    states: ["idle", "running"],
    dotClass: "dot-idle",
  },
  {
    id: "ended",
    label: "Process ended",
    states: ["stopped", "exited"],
    dotClass: "dot-idle",
  },
  {
    id: "offline",
    label: "Disconnected",
    states: ["offline"],
    dotClass: "dot-idle",
  },
];

interface LeftSidebarProps {
  hubUrl: string;
  projects: Project[];
  sessions: SessionSummary[];
  activeProjectId: string | null;
  activeSessionId: string | null;
  onSelectProject: (id: string) => void;
  onTogglePinProject: (project: Project) => void;
  onIconSaved: (updated: Project) => void;
  onRenameProject: (projectId: string, name: string) => void;
  onArchiveProject: (projectId: string, archived: boolean) => void;
  onReorderProjects: (
    orderedIds: string[],
    pinSync?: { id: string; pinned: boolean },
  ) => void;
  onDeleteProject: (id: string) => void;
  onSelectSession: (projectId: string, sessionId: string) => void;
  onPinSession?: (projectId: string, sessionId: string) => void;
  onRenameSession: (sessionId: string, title: string) => void;
  onArchiveSession: (sessionId: string, archived: boolean) => void;
  onRestartSession: (session: SessionSummary) => void;
  onDeleteSession: (sessionId: string) => void;
  onOpenAddProjectModal: () => void;
  onOpenNewSessionModal: (projectId: string, presetNode?: NodeRef, presetPath?: string) => void;
  onDragStartSession?: (sessionId: string) => void;
  onDragEndWorkbench?: () => void;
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

export const LeftSidebar = memo(function LeftSidebar({
  hubUrl,
  projects,
  sessions,
  activeProjectId,
  activeSessionId,
  onSelectProject,
  onTogglePinProject,
  onRenameProject,
  onIconSaved,
  onArchiveProject,
  onReorderProjects,
  onDeleteProject,
  onSelectSession,
  onPinSession,
  onRenameSession,
  onArchiveSession,
  onRestartSession,
  onDeleteSession,
  onOpenAddProjectModal,
  onOpenNewSessionModal,
  onDragStartSession,
  onDragEndWorkbench,
}: LeftSidebarProps) {
  const [viewMode, setViewMode] = useState<SidebarViewMode>("projects");
  // Independent keys keep two browser tabs from overwriting unrelated Project folds.
  const foldPrefix = `harbor.collapsedProject.v1:${encodeURIComponent(hubUrl)}:`;
  const [collapsedProjects, setCollapsedProjects] = useState(() => {
    const ids = new Set<string>();
    try {
      for (let i = 0; i < localStorage.length; i++) {
        const key = localStorage.key(i);
        if (key?.startsWith(foldPrefix)) ids.add(key.slice(foldPrefix.length));
      }
    } catch { /* Browser storage is optional. */ }
    return ids;
  });
  useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      if (event.storageArea !== localStorage) return;
      if (event.key === null) setCollapsedProjects(new Set());
      else if (event.key.startsWith(foldPrefix)) {
        const id = event.key.slice(foldPrefix.length);
        setCollapsedProjects((prev) => {
          const next = new Set(prev);
          if (event.newValue === null) next.delete(id);
          else next.add(id);
          return next;
        });
      }
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, [foldPrefix]);
  const [collapsedStateGroups, setCollapsedStateGroups] = useState<Record<string, boolean>>({});
  const [editing, setEditing] = useState<{
    kind: "project" | "session";
    id: string;
    value: string;
  } | null>(null);
  const statusFor = useDisplayState();
  const [iconProjectId, setIconProjectId] = useState<string | null>(null);
  const iconProject = projects.find(project => project.id === iconProjectId);
  const [ctxMenu, setCtxMenu] = useState<
    | { kind: "project"; project: Project; x: number; y: number }
    | { kind: "session"; session: SessionSummary; x: number; y: number }
    | null
  >(null);
  const [dragProjectId, setDragProjectId] = useState<string | null>(null);
  const [dropTarget, setDropTarget] = useState<{
    id: string;
    position: "before" | "after";
  } | null>(null);

  const activeProjects = useMemo(() => projects.filter((p) => !p.archived), [projects]);
  const archivedProjects = useMemo(() => projects.filter((p) => p.archived), [projects]);
  const projectMap = useMemo(() => new Map(projects.map((p) => [p.id, p])), [projects]);
  const activeSessions = useMemo(
    () => sessions.filter((s) => !s.archived && !projectMap.get(s.project_id)?.archived),
    [sessions, projectMap],
  );
  const archivedSessions = useMemo(
    () => sessions.filter((s) => s.archived && !projectMap.get(s.project_id)?.archived),
    [sessions, projectMap],
  );
  const archivedTotalCount = archivedProjects.length + archivedSessions.length;

  const commitRename = (originalValue: string) => {
    if (!editing) return;
    const trimmed = editing.value.trim();
    const { kind, id } = editing;
    setEditing(null);
    if (!trimmed || trimmed === originalValue) return;
    if (kind === "project") {
      onRenameProject(id, trimmed);
    } else {
      onRenameSession(id, trimmed);
    }
  };

  const toggleCollapse = (projectId: string) => {
    const next = new Set(collapsedProjects);
    if (next.has(projectId)) next.delete(projectId);
    else next.add(projectId);
    setCollapsedProjects(next);
    try {
      if (next.has(projectId)) localStorage.setItem(foldPrefix + projectId, "1");
      else localStorage.removeItem(foldPrefix + projectId);
    } catch {
      // Keep folding usable when browser storage is unavailable.
    }
  };

  // Clicking a Project with active sessions ONLY expands/collapses it; switching focus requires clicking a Session.
  // Empty Projects (0 active sessions) still select the project so the quick-launch canvas opens.
  const handleProjectCardClick = (projectId: string, hasSessions: boolean) => {
    if (!hasSessions) {
      onSelectProject(projectId);
      return;
    }
    toggleCollapse(projectId);
  };

  const handleDropOnProject = (targetId: string, position: "before" | "after") => {
    if (!dragProjectId || dragProjectId === targetId) {
      setDragProjectId(null);
      setDropTarget(null);
      return;
    }
    const ids = projects.map((p) => p.id);
    const fromIdx = ids.indexOf(dragProjectId);
    const targetIdx = ids.indexOf(targetId);
    if (fromIdx === -1 || targetIdx === -1) {
      setDragProjectId(null);
      setDropTarget(null);
      return;
    }

    const draggedProj = projects[fromIdx];
    const targetProj = projects[targetIdx];
    const without = ids.filter((id) => id !== dragProjectId);
    const adjustedTargetIdx = without.indexOf(targetId);
    const insertIdx = position === "after" ? adjustedTargetIdx + 1 : adjustedTargetIdx;
    without.splice(insertIdx, 0, dragProjectId);

    const pinSync =
      draggedProj.pinned !== targetProj.pinned
        ? { id: dragProjectId, pinned: targetProj.pinned }
        : undefined;

    setDragProjectId(null);
    setDropTarget(null);
    onReorderProjects(without, pinSync);
  };

  const renderSessionRow = (s: SessionSummary, opts?: { showProject?: boolean }) => {
    const locMeta = sessionLocationMeta(s);
    const status = statusFor(s);
    const isStopped = s.state === "stopped" || s.state === "exited";
    const projName = opts?.showProject ? projectMap.get(s.project_id)?.name : undefined;
    return (
      <div
        key={s.id}
        role="button"
        tabIndex={0}
        className={`sidebar-session-row ${s.id === activeSessionId ? "active" : ""}`}
        data-session-id={s.id}
        data-session-state={s.state}
        data-session-status={status}
        data-session-archived={s.archived ? "true" : "false"}
        draggable={editing?.id !== s.id && !s.archived && s.project_id === activeProjectId}
        onDragStart={(e) => {
          if (editing?.id === s.id || s.archived || s.project_id !== activeProjectId) return;
          e.dataTransfer.effectAllowed = "copyMove";
          e.dataTransfer.setData("text/plain", `session:${s.id}`);
          onDragStartSession?.(s.id);
        }}
        onDragEnd={() => onDragEndWorkbench?.()}
        onClick={() => onSelectSession(s.project_id, s.id)}
        onDoubleClick={(e) => {
          if (editing?.id === s.id) return;
          e.stopPropagation();
          onPinSession?.(s.project_id, s.id);
        }}
        onContextMenu={(e) => {
          e.preventDefault();
          e.stopPropagation();
          setCtxMenu({
            kind: "session",
            session: s,
            x: e.clientX,
            y: e.clientY,
          });
        }}
        onKeyDown={(e) => {
          if (e.target !== e.currentTarget) return;
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            onSelectSession(s.project_id, s.id);
          }
        }}
        title={`${s.title} (${sessionStateLabel(status, s.exit_code)}) — ${s.root_path}`}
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
            <SessionStateGlyph state={status} exitCode={s.exit_code} />
            {editing?.kind === "session" && editing.id === s.id ? (
              <input
                className="inline-rename-input"
                value={editing.value}
                autoFocus
                aria-label={`Rename session ${s.title}`}
                onClick={(e) => e.stopPropagation()}
                onChange={(e) =>
                  setEditing({
                    kind: "session",
                    id: s.id,
                    value: e.target.value,
                  })
                }
                onBlur={() => commitRename(s.title)}
                onKeyDown={(e) => {
                  e.stopPropagation();
                  if (e.key === "Enter") {
                    e.preventDefault();
                    commitRename(s.title);
                  } else if (e.key === "Escape") {
                    e.preventDefault();
                    setEditing(null);
                  }
                }}
              />
            ) : (
              <span className="tree-name">{s.title}</span>
            )}
            {locMeta.badge && <span className="kbd">{locMeta.badge}</span>}
          </span>
          <span className="session-state-pill-wrap">
            <SessionStatePill state={status} exitCode={s.exit_code} />
          </span>
          <span className="row-action-tray">
            <button
              className="icon-btn row-action-btn"
              style={{ padding: 2 }}
              aria-label={`Rename session ${s.title}`}
              title="Rename session"
              onClick={(e) => {
                e.stopPropagation();
                setEditing({ kind: "session", id: s.id, value: s.title });
              }}
            >
              <Pencil size={10} />
            </button>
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
              aria-label={s.archived ? `Unarchive ${s.title}` : `Archive ${s.title}`}
              title={s.archived ? "Restore from archive" : "Archive session (keeps files browsable)"}
              onClick={(e) => {
                e.stopPropagation();
                onArchiveSession(s.id, !s.archived);
              }}
            >
              {s.archived ? <ArchiveRestore size={11} /> : <Archive size={11} />}
            </button>
            {!s.archived && (
              <button
                className="icon-btn row-action-btn"
                style={{ padding: 2 }}
                aria-label={`New session in ${s.root_path}`}
                title="New session in same directory"
                onClick={(e) => {
                  e.stopPropagation();
                  onOpenNewSessionModal(s.project_id, s.node, s.root_path);
                }}
              >
                <Plus size={11} />
              </button>
            )}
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
        <div className="sidebar-session-meta" style={{ display: "flex", alignItems: "center", gap: 5 }}>
          <AgentPresetIcon presetId={s.preset_id} size={11} />
          <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
            {projName ? `${projName} · ${locMeta.label}` : locMeta.label}
          </span>
        </div>
      </div>
    );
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

      <div className="seg-tabs" role="tablist" aria-label="Sidebar View Mode">
        <button
          type="button"
          role="tab"
          aria-selected={viewMode === "projects"}
          className={`seg-tab ${viewMode === "projects" ? "active" : ""}`}
          onClick={() => setViewMode("projects")}
        >
          Projects
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={viewMode === "states"}
          className={`seg-tab ${viewMode === "states" ? "active" : ""}`}
          onClick={() => setViewMode("states")}
        >
          States{activeSessions.length > 0 ? ` (${activeSessions.length})` : ""}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={viewMode === "archived"}
          className={`seg-tab ${viewMode === "archived" ? "active" : ""}`}
          onClick={() => setViewMode("archived")}
        >
          Archived{archivedTotalCount > 0 ? ` (${archivedTotalCount})` : ""}
        </button>
      </div>

      <div className="pane-body">
        {viewMode === "states" ? (
          activeSessions.length === 0 ? (
            <div className="empty-state" style={{ height: "auto", padding: "28px 12px" }}>
              <div>No active sessions</div>
            </div>
          ) : (
            <div className="state-view-list">
              {STATE_GROUPS.map((group) => {
                const items = activeSessions.filter((s) => group.states.includes(statusFor(s)));
                if (items.length === 0) return null;
                const isGroupCollapsed = Boolean(collapsedStateGroups[group.id]);
                return (
                  <div key={group.id} className="state-group" data-state-group={group.id}>
                    <button
                      type="button"
                      className="state-group-header"
                      onClick={() =>
                        setCollapsedStateGroups((prev) => ({
                          ...prev,
                          [group.id]: !isGroupCollapsed,
                        }))
                      }
                    >
                      <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                        {isGroupCollapsed ? <ChevronRight size={12} /> : <ChevronDown size={12} />}
                        <span className={`dot ${group.dotClass}`} />
                        <span>{group.label}</span>
                      </span>
                      <span className="tag">{items.length}</span>
                    </button>
                    {!isGroupCollapsed && (
                      <div className="state-group-items">
                        {items.map((s) => renderSessionRow(s, { showProject: true }))}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )
        ) : viewMode === "archived" ? (
          archivedTotalCount === 0 ? (
            <div className="empty-state" style={{ height: "auto", padding: "28px 12px" }}>
              <Archive size={20} />
              <div>No archived items</div>
              <div style={{ fontSize: "var(--ui-text-11-5)", color: "var(--text-muted)" }}>
                Archive projects or sessions from hover actions or right-click menu.
              </div>
            </div>
          ) : (
            <div className="state-view-list">
              {archivedProjects.length > 0 && (
                <div className="state-group" data-archived-group="projects">
                  <div className="state-group-header" style={{ cursor: "default" }}>
                    <span>Archived Projects</span>
                    <span className="tag">{archivedProjects.length}</span>
                  </div>
                  <div className="state-group-items">
                    {archivedProjects.map((project) => {
                      const pSessions = sessions.filter((s) => s.project_id === project.id);
                      const primaryLoc = project.locations[0]?.root_path ?? project.name;
                      return (
                        <div
                          key={project.id}
                          className="project-card"
                          data-project-id={project.id}
                          data-project-archived="true"
                          title={primaryLoc}
                          onContextMenu={(e) => {
                            e.preventDefault();
                            e.stopPropagation();
                            setCtxMenu({
                              kind: "project",
                              project,
                              x: e.clientX,
                              y: e.clientY,
                            });
                          }}
                        >
                          <div className="project-row">
                            <div className="project-title">
                              <ProjectIcon project={project} />
                              <span className="tree-name">{project.name}</span>
                              {pSessions.length > 0 && (
                                <span className="tag">{pSessions.length}</span>
                              )}
                            </div>
                            <div className="row-actions">
                              <button
                                type="button"
                                className="icon-btn row-action-btn"
                                style={{ padding: 3 }}
                                aria-label={`Unarchive project ${project.name}`}
                                title="Restore project"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  onArchiveProject(project.id, false);
                                }}
                              >
                                <ArchiveRestore size={12} />
                              </button>
                              <button
                                type="button"
                                className="icon-btn row-action-btn danger"
                                style={{ padding: 3 }}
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
                      );
                    })}
                  </div>
                </div>
              )}

              {archivedSessions.length > 0 && (
                <div className="state-group" data-archived-group="sessions">
                  <div className="state-group-header" style={{ cursor: "default" }}>
                    <span>Archived Sessions</span>
                    <span className="tag">{archivedSessions.length}</span>
                  </div>
                  <div className="state-group-items">
                    {archivedSessions.map((s) => renderSessionRow(s, { showProject: true }))}
                  </div>
                </div>
              )}
            </div>
          )
        ) : activeProjects.length === 0 ? (
          <div className="empty-state" style={{ height: "auto", padding: "28px 12px" }}>
            <FolderGit2 size={24} />
            <div>{projects.length === 0 ? "No projects" : "All projects archived"}</div>
            <button className="btn-ghost" onClick={onOpenAddProjectModal}>
              <Plus size={14} />
              Create Project
            </button>
          </div>
        ) : (
          activeProjects.map((project) => {
            const isSelected = project.id === activeProjectId;
            const isCollapsed = collapsedProjects.has(project.id);
            const projectSessions = activeSessions.filter((s) => s.project_id === project.id);
            const hasSessions = projectSessions.length > 0;
            const waitingCount = projectSessions.filter(
              (s) => needsAttention(statusFor(s)),
            ).length;
            const workingCount = projectSessions.filter((s) => statusFor(s) === "working").length;
            const doneCount = projectSessions.filter((s) => statusFor(s) === "done").length;
            const errCount = projectSessions.filter(
              (s) => s.state === "exited" && s.exit_code !== null && s.exit_code !== 0,
            ).length;
            const primaryLoc = project.locations[0]?.root_path ?? project.name;
            const isDragging = dragProjectId === project.id;
            const dropPos = dropTarget?.id === project.id ? dropTarget.position : null;

            return (
              <div key={project.id} className="project-group">
                <div
                  role="button"
                  tabIndex={0}
                  draggable={!editing}
                  className={`project-card ${isSelected ? "selected" : ""} ${isDragging ? "dragging" : ""} ${
                    dropPos === "before"
                      ? "drag-over-before"
                      : dropPos === "after"
                        ? "drag-over-after"
                        : ""
                  }`}
                  style={{ marginBottom: 2 }}
                  data-project-id={project.id}
                  title={primaryLoc}
                  onClick={() => handleProjectCardClick(project.id, hasSessions)}
                  onContextMenu={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    setCtxMenu({
                      kind: "project",
                      project,
                      x: e.clientX,
                      y: e.clientY,
                    });
                  }}
                  onDragStart={(e) => {
                    if (editing) {
                      e.preventDefault();
                      return;
                    }
                    setDragProjectId(project.id);
                    e.dataTransfer.effectAllowed = "move";
                    e.dataTransfer.setData("text/plain", project.id);
                  }}
                  onDragOver={(e) => {
                    if (!dragProjectId || dragProjectId === project.id) return;
                    e.preventDefault();
                    e.dataTransfer.dropEffect = "move";
                    const rect = e.currentTarget.getBoundingClientRect();
                    const position =
                      e.clientY < rect.top + rect.height / 2 ? "before" : "after";
                    setDropTarget((curr) =>
                      curr?.id === project.id && curr.position === position
                        ? curr
                        : { id: project.id, position },
                    );
                  }}
                  onDragLeave={(e) => {
                    if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
                      setDropTarget((curr) => (curr?.id === project.id ? null : curr));
                    }
                  }}
                  onDrop={(e) => {
                    e.preventDefault();
                    const rect = e.currentTarget.getBoundingClientRect();
                    const position =
                      e.clientY < rect.top + rect.height / 2 ? "before" : "after";
                    handleDropOnProject(project.id, position);
                  }}
                  onDragEnd={() => {
                    setDragProjectId(null);
                    setDropTarget(null);
                  }}
                  onKeyDown={(e) => {
                    if (e.target !== e.currentTarget) return;
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      handleProjectCardClick(project.id, hasSessions);
                    }
                  }}
                >
                  <div className="project-row">
                    <div className="project-title">
                      {hasSessions ? (
                        <button
                          className="icon-btn"
                          style={{ padding: 1, flexShrink: 0 }}
                          aria-label={
                            isCollapsed ? `Expand ${project.name}` : `Collapse ${project.name}`
                          }
                          title={isCollapsed ? "Expand project" : "Collapse project"}
                          onClick={(e) => {
                            e.stopPropagation();
                            toggleCollapse(project.id);
                          }}
                        >
                          {isCollapsed ? <ChevronRight size={12} /> : <ChevronDown size={12} />}
                        </button>
                      ) : (
                        <span style={{ width: 14, flexShrink: 0 }} aria-hidden="true" />
                      )}
                      <ProjectIcon project={project} />
                      {project.pinned && (
                        <Pin size={10} color="var(--accent)" style={{ flexShrink: 0 }} />
                      )}
                      {editing?.kind === "project" && editing.id === project.id ? (
                        <input
                          className="inline-rename-input"
                          value={editing.value}
                          autoFocus
                          aria-label={`Rename project ${project.name}`}
                          onClick={(e) => e.stopPropagation()}
                          onChange={(e) =>
                            setEditing({ kind: "project", id: project.id, value: e.target.value })
                          }
                          onBlur={() => commitRename(project.name)}
                          onKeyDown={(e) => {
                            e.stopPropagation();
                            if (e.key === "Enter") {
                              e.preventDefault();
                              commitRename(project.name);
                            } else if (e.key === "Escape") {
                              e.preventDefault();
                              setEditing(null);
                            }
                          }}
                        />
                      ) : (
                        <span
                          className="tree-name"
                          onDoubleClick={(e) => {
                            e.stopPropagation();
                            setEditing({ kind: "project", id: project.id, value: project.name });
                          }}
                        >
                          {project.name}
                        </span>
                      )}
                    </div>
                    <div className="row-actions">
                      {(waitingCount > 0 ||
                        workingCount > 0 ||
                        doneCount > 0 ||
                        errCount > 0) && (
                        <span className="project-state-summary">
                          {waitingCount > 0 && (
                            <span
                              className="state-chip state-chip-warn"
                              title={`${waitingCount} needing attention`}
                            >
                              <span className="dot dot-warn" />
                              {waitingCount}
                            </span>
                          )}
                          {workingCount > 0 && (
                            <span
                              className="state-chip state-chip-working"
                              title={`${workingCount} running`}
                            >
                              <span className="dot dot-working" />
                              {workingCount}
                            </span>
                          )}
                          {doneCount > 0 && (
                            <span
                              className="state-chip state-chip-done"
                              title={`${doneCount} completed`}
                            >
                              <span className="dot dot-done" />
                              {doneCount}
                            </span>
                          )}
                          {errCount > 0 && (
                            <span
                              className="state-chip state-chip-err"
                              title={`${errCount} failed`}
                            >
                              <span className="dot dot-err" />
                              {errCount}
                            </span>
                          )}
                        </span>
                      )}
                      <div className="row-action-tray">
                        <button
                          className="icon-btn row-action-btn"
                          style={{ padding: 2 }}
                          aria-label={
                            project.pinned ? `Unpin ${project.name}` : `Pin ${project.name}`
                          }
                          title={project.pinned ? "Unpin project" : "Pin project"}
                          onClick={(e) => {
                            e.stopPropagation();
                            onTogglePinProject(project);
                          }}
                        >
                          <Pin
                            size={11}
                            color={project.pinned ? "var(--accent)" : undefined}
                          />
                        </button>
                        <button
                          className="icon-btn row-action-btn"
                          style={{ padding: 2 }}
                          aria-label={`Rename project ${project.name}`}
                          title="Rename project"
                          onClick={(e) => {
                            e.stopPropagation();
                            setEditing({ kind: "project", id: project.id, value: project.name });
                          }}
                        >
                          <Pencil size={11} />
                        </button>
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
                          className="icon-btn row-action-btn"
                          style={{ padding: 2 }}
                          aria-label={`Archive project ${project.name}`}
                          title="Archive project (stops live sessions)"
                          onClick={(e) => {
                            e.stopPropagation();
                            onArchiveProject(project.id, true);
                          }}
                        >
                          <Archive size={11} />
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
                    {projectSessions.map((s) => renderSessionRow(s))}
                  </div>
                )}
              </div>
            );
          })
        )}
      </div>

      {iconProject && <ProjectIconDialog key={iconProject.id} project={iconProject} onSaved={onIconSaved} onClose={() => setIconProjectId(null)} />}
      {ctxMenu && (
        <ViewportContextMenu x={ctxMenu.x} y={ctxMenu.y} label={ctxMenu.kind === "project" ? "Project actions" : "Session actions"} onClose={() => setCtxMenu(null)}>
          {ctxMenu.kind === "project" ? (
            <>
              {!ctxMenu.project.archived && (
                <>
                  <button
                    type="button"
                    className="term-ctx-item"
                    onClick={() => {
                      const pid = ctxMenu.project.id;
                      setCtxMenu(null);
                      onOpenNewSessionModal(pid);
                    }}
                  >
                    New Session
                  </button>
                  <button
                    type="button"
                    className="term-ctx-item"
                    onClick={() => {
                      const p = ctxMenu.project;
                      setCtxMenu(null);
                      onTogglePinProject(p);
                    }}
                  >
                    {ctxMenu.project.pinned ? "Unpin Project" : "Pin Project"}
                  </button>
                  <button
                    type="button"
                    className="term-ctx-item"
                    onClick={() => {
                      const p = ctxMenu.project;
                      setCtxMenu(null);
                      setEditing({ kind: "project", id: p.id, value: p.name });
                    }}
                  >
                    Rename Project
                  </button>
                  <button type="button" className="term-ctx-item" onClick={() => { setIconProjectId(ctxMenu.project.id); setCtxMenu(null); }}>
                    Change Icon… <ImagePlus size={14} aria-hidden="true" />
                  </button>
                </>
              )}
              <button
                type="button"
                className="term-ctx-item"
                onClick={() => {
                  const p = ctxMenu.project;
                  setCtxMenu(null);
                  onArchiveProject(p.id, !p.archived);
                }}
              >
                {ctxMenu.project.archived ? "Unarchive Project" : "Archive Project"}
              </button>
              <div className="term-ctx-sep" />
              <button
                type="button"
                className="term-ctx-item"
                style={{ color: "var(--status-err)" }}
                onClick={() => {
                  const pid = ctxMenu.project.id;
                  setCtxMenu(null);
                  onDeleteProject(pid);
                }}
              >
                Delete Project
              </button>
            </>
          ) : (
            <>
              <button
                type="button"
                className="term-ctx-item"
                onClick={() => {
                  const s = ctxMenu.session;
                  setCtxMenu(null);
                  setEditing({ kind: "session", id: s.id, value: s.title });
                }}
              >
                Rename Session
              </button>
              {(ctxMenu.session.state === "stopped" || ctxMenu.session.state === "exited") && (
                <button
                  type="button"
                  className="term-ctx-item"
                  onClick={() => {
                    const s = ctxMenu.session;
                    setCtxMenu(null);
                    onRestartSession(s);
                  }}
                >
                  Restart Session
                </button>
              )}
              <button
                type="button"
                className="term-ctx-item"
                onClick={() => {
                  const s = ctxMenu.session;
                  setCtxMenu(null);
                  onArchiveSession(s.id, !s.archived);
                }}
              >
                {ctxMenu.session.archived ? "Unarchive Session" : "Archive Session"}
              </button>
              <div className="term-ctx-sep" />
              <button
                type="button"
                className="term-ctx-item"
                style={{ color: "var(--status-err)" }}
                onClick={() => {
                  const sid = ctxMenu.session.id;
                  setCtxMenu(null);
                  onDeleteSession(sid);
                }}
              >
                Delete Session
              </button>
            </>
          )}
        </ViewportContextMenu>
      )}
    </aside>
  );
});
