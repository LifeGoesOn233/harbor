import { Archive, ChevronDown, ChevronRight, FolderGit2, Pencil, Pin, Plus, Trash2 } from "lucide-react";
import { useState } from "react";
import type { NodeRef, Project, SessionSummary } from "../../generated";
import { needsAttention, useDisplayState } from "../../utils/sessionStatus";
import { ProjectIcon } from "../ProjectIcon";
import { SessionRow } from "./SessionRow";

interface ProjectsTreeProps {
  allProjects: Project[];
  activeProjects: Project[];
  activeSessions: SessionSummary[];
  projectMap: Map<string, Project>;
  activeProjectId: string | null;
  activeSessionId: string | null;
  collapsedProjects: Record<string, boolean>;
  editing: { kind: "project" | "session"; id: string; value: string } | null;
  onSetEditing: (next: { kind: "project" | "session"; id: string; value: string } | null) => void;
  onCommitRename: (originalValue: string) => void;
  onToggleCollapse: (projectId: string) => void;
  onSelectProject: (id: string) => void;
  onTogglePinProject: (project: Project) => void;
  onArchiveProject: (projectId: string, archived: boolean) => void;
  onReorderProjects: (
    orderedIds: string[],
    pinSync?: { id: string; pinned: boolean },
  ) => void;
  onDeleteProject: (id: string) => void;
  onOpenAddProjectModal: () => void;
  onOpenNewSessionModal: (projectId: string, presetNode?: NodeRef, presetPath?: string) => void;
  onSelectSession: (projectId: string, sessionId: string) => void;
  onPinSession?: (projectId: string, sessionId: string) => void;
  onRestartSession: (session: SessionSummary) => void;
  onArchiveSession: (sessionId: string, archived: boolean) => void;
  onDeleteSession: (sessionId: string) => void;
  onOpenProjectContextMenu: (project: Project, x: number, y: number) => void;
  onOpenSessionContextMenu: (session: SessionSummary, x: number, y: number) => void;
  onDragStartSession?: (sessionId: string) => void;
  onDragEndWorkbench?: () => void;
}

export function ProjectsTree({
  allProjects,
  activeProjects,
  activeSessions,
  projectMap,
  activeProjectId,
  activeSessionId,
  collapsedProjects,
  editing,
  onSetEditing,
  onCommitRename,
  onToggleCollapse,
  onSelectProject,
  onTogglePinProject,
  onArchiveProject,
  onReorderProjects,
  onDeleteProject,
  onOpenAddProjectModal,
  onOpenNewSessionModal,
  onSelectSession,
  onPinSession,
  onRestartSession,
  onArchiveSession,
  onDeleteSession,
  onOpenProjectContextMenu,
  onOpenSessionContextMenu,
  onDragStartSession,
  onDragEndWorkbench,
}: ProjectsTreeProps) {
  const statusFor = useDisplayState();
  const [dragProjectId, setDragProjectId] = useState<string | null>(null);
  const [dropTarget, setDropTarget] = useState<{
    id: string;
    position: "before" | "after";
  } | null>(null);

  if (activeProjects.length === 0) {
    return (
      <div className="empty-state" style={{ height: "auto", padding: "28px 12px" }}>
        <FolderGit2 size={24} />
        <div>{allProjects.length === 0 ? "No projects" : "All projects archived"}</div>
        <button className="btn-ghost" onClick={onOpenAddProjectModal}>
          <Plus size={14} />
          Create Project
        </button>
      </div>
    );
  }

  // Clicking a Project with active sessions ONLY expands/collapses it; switching focus requires clicking a Session.
  const handleProjectCardClick = (projectId: string, hasSessions: boolean) => {
    if (!hasSessions) {
      onSelectProject(projectId);
      return;
    }
    onToggleCollapse(projectId);
  };

  const handleDropOnProject = (targetId: string, position: "before" | "after") => {
    if (!dragProjectId || dragProjectId === targetId) {
      setDragProjectId(null);
      setDropTarget(null);
      return;
    }
    const ids = allProjects.map((p) => p.id);
    const fromIdx = ids.indexOf(dragProjectId);
    const targetIdx = ids.indexOf(targetId);
    if (fromIdx === -1 || targetIdx === -1) {
      setDragProjectId(null);
      setDropTarget(null);
      return;
    }

    const draggedProj = allProjects[fromIdx];
    const targetProj = allProjects[targetIdx];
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

  return (
    <>
      {activeProjects.map((project) => {
        const isSelected = project.id === activeProjectId;
        const isCollapsed = Boolean(collapsedProjects[project.id]);
        const projectSessions = activeSessions.filter((s) => s.project_id === project.id);
        const hasSessions = projectSessions.length > 0;
        const waitingCount = projectSessions.filter((s) => needsAttention(statusFor(s))).length;
        const workingCount = projectSessions.filter((s) => statusFor(s) === "working").length;
        const doneCount = projectSessions.filter((s) => statusFor(s) === "done").length;
        const errCount = projectSessions.filter(
          (s) => s.facts.process === "exited" && (s.facts.exit_code ?? 0) !== 0,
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
                onOpenProjectContextMenu(project, e.clientX, e.clientY);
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
                const position = e.clientY < rect.top + rect.height / 2 ? "before" : "after";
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
                const position = e.clientY < rect.top + rect.height / 2 ? "before" : "after";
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
                        onToggleCollapse(project.id);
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
                        onSetEditing({ kind: "project", id: project.id, value: e.target.value })
                      }
                      onBlur={() => onCommitRename(project.name)}
                      onKeyDown={(e) => {
                        e.stopPropagation();
                        if (e.key === "Enter") {
                          e.preventDefault();
                          onCommitRename(project.name);
                        } else if (e.key === "Escape") {
                          e.preventDefault();
                          onSetEditing(null);
                        }
                      }}
                    />
                  ) : (
                    <span
                      className="tree-name"
                      onDoubleClick={(e) => {
                        e.stopPropagation();
                        onSetEditing({ kind: "project", id: project.id, value: project.name });
                      }}
                    >
                      {project.name}
                    </span>
                  )}
                </div>
                <div className="row-actions">
                  {(waitingCount > 0 || workingCount > 0 || doneCount > 0 || errCount > 0) && (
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
                      <Pin size={11} color={project.pinned ? "var(--accent)" : undefined} />
                    </button>
                    <button
                      className="icon-btn row-action-btn"
                      style={{ padding: 2 }}
                      aria-label={`Rename project ${project.name}`}
                      title="Rename project"
                      onClick={(e) => {
                        e.stopPropagation();
                        onSetEditing({ kind: "project", id: project.id, value: project.name });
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
                {projectSessions.map((s) => (
                  <SessionRow
                    key={s.id}
                    session={s}
                    projectMap={projectMap}
                    activeProjectId={activeProjectId}
                    activeSessionId={activeSessionId}
                    editing={editing}
                    onSetEditing={onSetEditing}
                    onCommitRename={onCommitRename}
                    onSelectSession={onSelectSession}
                    onPinSession={onPinSession}
                    onRestartSession={onRestartSession}
                    onArchiveSession={onArchiveSession}
                    onOpenNewSessionModal={onOpenNewSessionModal}
                    onDeleteSession={onDeleteSession}
                    onOpenContextMenu={onOpenSessionContextMenu}
                    onDragStartSession={onDragStartSession}
                    onDragEndWorkbench={onDragEndWorkbench}
                  />
                ))}
              </div>
            )}
          </div>
        );
      })}
    </>
  );
}
