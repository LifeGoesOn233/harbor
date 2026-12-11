import { Archive, ArchiveRestore, Trash2 } from "lucide-react";
import type { NodeRef, Project, SessionSummary } from "../../generated";
import { ProjectIcon } from "../ProjectIcon";
import { SessionRow } from "./SessionRow";

interface ArchivedViewProps {
  archivedProjects: Project[];
  archivedSessions: SessionSummary[];
  allSessions: SessionSummary[];
  projectMap: Map<string, Project>;
  activeProjectId: string | null;
  activeSessionId: string | null;
  editing: { kind: "project" | "session"; id: string; value: string } | null;
  onSetEditing: (next: { kind: "project" | "session"; id: string; value: string } | null) => void;
  onCommitRename: (originalValue: string) => void;
  onArchiveProject: (projectId: string, archived: boolean) => void;
  onDeleteProject: (id: string) => void;
  onSelectSession: (projectId: string, sessionId: string) => void;
  onPinSession?: (projectId: string, sessionId: string) => void;
  onRestartSession: (session: SessionSummary) => void;
  onArchiveSession: (sessionId: string, archived: boolean) => void;
  onOpenNewSessionModal: (projectId: string, presetNode?: NodeRef, presetPath?: string) => void;
  onDeleteSession: (sessionId: string) => void;
  onOpenProjectContextMenu: (project: Project, x: number, y: number) => void;
  onOpenSessionContextMenu: (session: SessionSummary, x: number, y: number) => void;
  onDragStartSession?: (sessionId: string) => void;
  onDragEndWorkbench?: () => void;
}

export function ArchivedView({
  archivedProjects,
  archivedSessions,
  allSessions,
  projectMap,
  activeProjectId,
  activeSessionId,
  editing,
  onSetEditing,
  onCommitRename,
  onArchiveProject,
  onDeleteProject,
  onSelectSession,
  onPinSession,
  onRestartSession,
  onArchiveSession,
  onOpenNewSessionModal,
  onDeleteSession,
  onOpenProjectContextMenu,
  onOpenSessionContextMenu,
  onDragStartSession,
  onDragEndWorkbench,
}: ArchivedViewProps) {
  if (archivedProjects.length + archivedSessions.length === 0) {
    return (
      <div className="empty-state" style={{ height: "auto", padding: "28px 12px" }}>
        <Archive size={20} />
        <div>No archived items</div>
        <div style={{ fontSize: "var(--ui-text-11-5)", color: "var(--text-muted)" }}>
          Archive projects or sessions from hover actions or right-click menu.
        </div>
      </div>
    );
  }

  return (
    <div className="state-view-list">
      {archivedProjects.length > 0 && (
        <div className="state-group" data-archived-group="projects">
          <div className="state-group-header" style={{ cursor: "default" }}>
            <span>Archived Projects</span>
            <span className="tag">{archivedProjects.length}</span>
          </div>
          <div className="state-group-items">
            {archivedProjects.map((project) => {
              const pSessions = allSessions.filter((s) => s.project_id === project.id);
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
                    onOpenProjectContextMenu(project, e.clientX, e.clientY);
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
            {archivedSessions.map((s) => (
              <SessionRow
                key={s.id}
                session={s}
                projectMap={projectMap}
                activeProjectId={activeProjectId}
                activeSessionId={activeSessionId}
                showProject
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
        </div>
      )}
    </div>
  );
}
