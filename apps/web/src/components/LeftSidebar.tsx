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
import type { Project, SessionSummary } from "../generated";
import { useHubStore } from "../stores/hubStore";
import { workbenchActions } from "../stores/workbenchActions";
import { useFocusedSession } from "../stores/workbenchSelectors";
import { useWorkbenchStore } from "../stores/workbenchStore";
import { isSessionStopped } from "../utils/sessionStatus";
import { ProjectIconDialog } from "./ProjectIcon";
import { MenuAction, ViewportContextMenu } from "./ViewportContextMenu";
import { ArchivedView } from "./sidebar/ArchivedView";
import { ProjectsTree } from "./sidebar/ProjectsTree";
import { StatesView } from "./sidebar/StatesView";

type SidebarViewMode = "projects" | "states" | "archived";

export const LeftSidebar = memo(function LeftSidebar() {
  const projects = useHubStore((s) => s.projects);
  const sessions = useHubStore((s) => s.sessions);
  const activeSurface = useWorkbenchStore((s) => s.activeSurface);
  const storeActiveProjectId = useWorkbenchStore((s) => s.activeProjectId);
  const { focusedSession } = useFocusedSession();
  const activeProjectId = activeSurface === "project" ? storeActiveProjectId : null;
  const activeSessionId = focusedSession?.id ?? null;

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
      workbenchActions.renameProject(id, trimmed);
    } else {
      workbenchActions.renameSession(id, trimmed);
    }
  };

  return (
    <aside className="pane" aria-label="Projects and Sessions">
      <div className="pane-header">
        <span>Projects</span>
        <button className="icon-btn" onClick={workbenchActions.openAddProjectModal} title="Create Project">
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
            onSelectSession={workbenchActions.selectSession}
            onPinSession={workbenchActions.pinSession}
            onRestartSession={workbenchActions.restartSession}
            onArchiveSession={workbenchActions.archiveSession}
            onOpenNewSessionModal={workbenchActions.openNewSessionForSidebar}
            onDeleteSession={workbenchActions.deleteSession}
            onOpenSessionContextMenu={(session, x, y) => setCtxMenu({ kind: "session", session, x, y })}
            onDragStartSession={workbenchActions.dragStartSession}
            onDragEndWorkbench={workbenchActions.dragEnd}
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
            onArchiveProject={workbenchActions.archiveProject}
            onDeleteProject={workbenchActions.deleteProject}
            onRestartSession={workbenchActions.restartSession}
            onArchiveSession={workbenchActions.archiveSession}
            onOpenNewSessionModal={workbenchActions.openNewSessionForSidebar}
            onDeleteSession={workbenchActions.deleteSession}
            onOpenProjectContextMenu={(project, x, y) => setCtxMenu({ kind: "project", project, x, y })}
            onOpenSessionContextMenu={(session, x, y) => setCtxMenu({ kind: "session", session, x, y })}
            onDragStartSession={workbenchActions.dragStartSession}
            onDragEndWorkbench={workbenchActions.dragEnd}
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
            onSelectProject={workbenchActions.selectProject}
            onTogglePinProject={workbenchActions.togglePinProject}
            onArchiveProject={workbenchActions.archiveProject}
            onReorderProjects={workbenchActions.reorderProjects}
            onDeleteProject={workbenchActions.deleteProject}
            onOpenAddProjectModal={workbenchActions.openAddProjectModal}
            onOpenNewSessionModal={workbenchActions.openNewSessionForSidebar}
            onSelectSession={workbenchActions.selectSession}
            onPinSession={workbenchActions.pinSession}
            onRestartSession={workbenchActions.restartSession}
            onArchiveSession={workbenchActions.archiveSession}
            onDeleteSession={workbenchActions.deleteSession}
            onOpenProjectContextMenu={(project, x, y) => setCtxMenu({ kind: "project", project, x, y })}
            onOpenSessionContextMenu={(session, x, y) => setCtxMenu({ kind: "session", session, x, y })}
            onDragStartSession={workbenchActions.dragStartSession}
            onDragEndWorkbench={workbenchActions.dragEnd}
          />
        )}
      </div>

      {iconProject && (
        <ProjectIconDialog
          key={iconProject.id}
          project={iconProject}
          onSaved={workbenchActions.iconSaved}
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
                      workbenchActions.openNewSessionForSidebar(pid);
                    }}
                  >
                    New Session
                  </MenuAction>
                  <MenuAction
                    icon={ctxMenu.project.pinned ? PinOff : Pin}
                    onClick={() => {
                      const p = ctxMenu.project;
                      setCtxMenu(null);
                      workbenchActions.togglePinProject(p);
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
                  workbenchActions.archiveProject(p.id, !p.archived);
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
                  workbenchActions.deleteProject(pid);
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
                    workbenchActions.restartSession(s);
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
                  workbenchActions.archiveSession(s.id, !s.archived);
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
                  workbenchActions.deleteSession(sid);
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
