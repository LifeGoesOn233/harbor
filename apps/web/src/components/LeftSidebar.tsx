import {
  Archive,
  ArchiveRestore,
  ImagePlus,
  Pencil,
  Pin,
  PinOff,
  Plus,
  RotateCcw,
  SquareTerminal,
  Trash2,
} from "lucide-react";
import { memo, useMemo, useState } from "react";
import type { NodeRef, Project, SessionSummary } from "../generated";
import { useWorkbenchStore } from "../stores/workbenchStore";
import { isSessionStopped } from "../utils/sessionStatus";
import { ProjectIconDialog } from "./ProjectIcon";
import { MenuAction, ViewportContextMenu } from "./ViewportContextMenu";
import { ArchivedView } from "./sidebar/ArchivedView";
import { ProjectsTree } from "./sidebar/ProjectsTree";
import { StatesView } from "./sidebar/StatesView";

type SidebarViewMode = "projects" | "states" | "archived";

interface LeftSidebarProps {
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

export const LeftSidebar = memo(function LeftSidebar({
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
  const collapsedProjects = useWorkbenchStore((s) => s.collapsedProjects);
  const toggleCollapse = useWorkbenchStore((s) => s.toggleProjectCollapsed);
  const [editing, setEditing] = useState<{
    kind: "project" | "session";
    id: string;
    value: string;
  } | null>(null);
  const [iconProjectId, setIconProjectId] = useState<string | null>(null);
  const iconProject = projects.find((project) => project.id === iconProjectId);
  const [ctxMenu, setCtxMenu] = useState<
    | { kind: "project"; project: Project; x: number; y: number }
    | { kind: "session"; session: SessionSummary; x: number; y: number }
    | null
  >(null);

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
          <StatesView
            activeSessions={activeSessions}
            projectMap={projectMap}
            activeProjectId={activeProjectId}
            activeSessionId={activeSessionId}
            editing={editing}
            onSetEditing={setEditing}
            onCommitRename={commitRename}
            onSelectSession={onSelectSession}
            onPinSession={onPinSession}
            onRestartSession={onRestartSession}
            onArchiveSession={onArchiveSession}
            onOpenNewSessionModal={onOpenNewSessionModal}
            onDeleteSession={onDeleteSession}
            onOpenSessionContextMenu={(session, x, y) => setCtxMenu({ kind: "session", session, x, y })}
            onDragStartSession={onDragStartSession}
            onDragEndWorkbench={onDragEndWorkbench}
          />
        ) : viewMode === "archived" ? (
          <ArchivedView
            archivedProjects={archivedProjects}
            archivedSessions={archivedSessions}
            allSessions={sessions}
            projectMap={projectMap}
            activeProjectId={activeProjectId}
            activeSessionId={activeSessionId}
            editing={editing}
            onSetEditing={setEditing}
            onCommitRename={commitRename}
            onArchiveProject={onArchiveProject}
            onDeleteProject={onDeleteProject}
            onSelectSession={onSelectSession}
            onPinSession={onPinSession}
            onRestartSession={onRestartSession}
            onArchiveSession={onArchiveSession}
            onOpenNewSessionModal={onOpenNewSessionModal}
            onDeleteSession={onDeleteSession}
            onOpenProjectContextMenu={(project, x, y) => setCtxMenu({ kind: "project", project, x, y })}
            onOpenSessionContextMenu={(session, x, y) => setCtxMenu({ kind: "session", session, x, y })}
            onDragStartSession={onDragStartSession}
            onDragEndWorkbench={onDragEndWorkbench}
          />
        ) : (
          <ProjectsTree
            allProjects={projects}
            activeProjects={activeProjects}
            activeSessions={activeSessions}
            projectMap={projectMap}
            activeProjectId={activeProjectId}
            activeSessionId={activeSessionId}
            collapsedProjects={collapsedProjects}
            editing={editing}
            onSetEditing={setEditing}
            onCommitRename={commitRename}
            onToggleCollapse={toggleCollapse}
            onSelectProject={onSelectProject}
            onTogglePinProject={onTogglePinProject}
            onArchiveProject={onArchiveProject}
            onReorderProjects={onReorderProjects}
            onDeleteProject={onDeleteProject}
            onOpenAddProjectModal={onOpenAddProjectModal}
            onOpenNewSessionModal={onOpenNewSessionModal}
            onSelectSession={onSelectSession}
            onPinSession={onPinSession}
            onRestartSession={onRestartSession}
            onArchiveSession={onArchiveSession}
            onDeleteSession={onDeleteSession}
            onOpenProjectContextMenu={(project, x, y) => setCtxMenu({ kind: "project", project, x, y })}
            onOpenSessionContextMenu={(session, x, y) => setCtxMenu({ kind: "session", session, x, y })}
            onDragStartSession={onDragStartSession}
            onDragEndWorkbench={onDragEndWorkbench}
          />
        )}
      </div>

      {iconProject && (
        <ProjectIconDialog
          key={iconProject.id}
          project={iconProject}
          onSaved={onIconSaved}
          onClose={() => setIconProjectId(null)}
        />
      )}

      {ctxMenu && (
        <ViewportContextMenu
          x={ctxMenu.x}
          y={ctxMenu.y}
          label={ctxMenu.kind === "project" ? "Project actions" : "Session actions"}
          onClose={() => setCtxMenu(null)}
        >
          {ctxMenu.kind === "project" ? (
            <>
              {!ctxMenu.project.archived && (
                <>
                  <MenuAction
                    icon={SquareTerminal}
                    onClick={() => {
                      const pid = ctxMenu.project.id;
                      setCtxMenu(null);
                      onOpenNewSessionModal(pid);
                    }}
                  >
                    New Session
                  </MenuAction>
                  <MenuAction
                    icon={ctxMenu.project.pinned ? PinOff : Pin}
                    onClick={() => {
                      const p = ctxMenu.project;
                      setCtxMenu(null);
                      onTogglePinProject(p);
                    }}
                  >
                    {ctxMenu.project.pinned ? "Unpin Project" : "Pin Project"}
                  </MenuAction>
                  <MenuAction
                    icon={Pencil}
                    onClick={() => {
                      const p = ctxMenu.project;
                      setCtxMenu(null);
                      setEditing({ kind: "project", id: p.id, value: p.name });
                    }}
                  >
                    Rename Project
                  </MenuAction>
                  <MenuAction
                    icon={ImagePlus}
                    onClick={() => {
                      setIconProjectId(ctxMenu.project.id);
                      setCtxMenu(null);
                    }}
                  >
                    Change Icon…
                  </MenuAction>
                </>
              )}
              <MenuAction
                icon={ctxMenu.project.archived ? ArchiveRestore : Archive}
                onClick={() => {
                  const p = ctxMenu.project;
                  setCtxMenu(null);
                  onArchiveProject(p.id, !p.archived);
                }}
              >
                {ctxMenu.project.archived ? "Unarchive Project" : "Archive Project"}
              </MenuAction>
              <div className="term-ctx-sep" />
              <MenuAction
                icon={Trash2}
                danger
                onClick={() => {
                  const pid = ctxMenu.project.id;
                  setCtxMenu(null);
                  onDeleteProject(pid);
                }}
              >
                Delete Project
              </MenuAction>
            </>
          ) : (
            <>
              <MenuAction
                icon={Pencil}
                onClick={() => {
                  const s = ctxMenu.session;
                  setCtxMenu(null);
                  setEditing({ kind: "session", id: s.id, value: s.title });
                }}
              >
                Rename Session
              </MenuAction>
              {isSessionStopped(ctxMenu.session) && (
                <MenuAction
                  icon={RotateCcw}
                  onClick={() => {
                    const s = ctxMenu.session;
                    setCtxMenu(null);
                    onRestartSession(s);
                  }}
                >
                  Restart Session
                </MenuAction>
              )}
              <MenuAction
                icon={ctxMenu.session.archived ? ArchiveRestore : Archive}
                onClick={() => {
                  const s = ctxMenu.session;
                  setCtxMenu(null);
                  onArchiveSession(s.id, !s.archived);
                }}
              >
                {ctxMenu.session.archived ? "Unarchive Session" : "Archive Session"}
              </MenuAction>
              <div className="term-ctx-sep" />
              <MenuAction
                icon={Trash2}
                danger
                onClick={() => {
                  const sid = ctxMenu.session.id;
                  setCtxMenu(null);
                  onDeleteSession(sid);
                }}
              >
                Delete Session
              </MenuAction>
            </>
          )}
        </ViewportContextMenu>
      )}
    </aside>
  );
});
