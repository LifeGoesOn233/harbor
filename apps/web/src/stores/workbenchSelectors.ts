import type { Project, RuntimeStatusResponse, SessionSummary } from "../generated";
import { displayState, isSessionLive, type DisplayState } from "../utils/sessionStatus";
import {
  activeTabInPane,
  createEmptyLayout,
  listPanes,
  reconcileLayoutWithSessions,
  type PaneNode,
  type ProjectWorkbenchLayout,
  type WorkbenchTab,
} from "../utils/workbenchLayout";
import { useHubStore } from "./hubStore";
import { GLOBAL_SURFACE_KEY, useWorkbenchStore, type WorkbenchSurface } from "./workbenchStore";

export interface ActiveWorkbenchContext {
  activeSurface: WorkbenchSurface;
  activeLayoutKey: string | null;
  activeProject: Project | null;
  activeProjectSessions: SessionSummary[];
  currentLayout: ProjectWorkbenchLayout;
  layoutPanes: PaneNode[];
  focusedPane: PaneNode | null;
  focusedActiveTab: WorkbenchTab | null;
  focusedTerminalSession: SessionSummary | null;
  focusedSession: SessionSummary | null;
  pasteTargetSession: SessionSummary | null;
  effectivePasteSessionId: string | null;
  activePreviewFilePath: string | null;
}

export function deriveWorkbenchContext(
  projects: readonly Project[],
  sessions: readonly SessionSummary[],
  activeProjectId: string | null,
  layouts: Record<string, ProjectWorkbenchLayout>,
  activeSurface: WorkbenchSurface = "project",
): ActiveWorkbenchContext {
  const activeProject =
    projects.find((p) => p.id === activeProjectId && !p.archived) ??
    projects.find((p) => !p.archived) ??
    null;

  const activeLayoutKey =
    activeSurface === "global" ? GLOBAL_SURFACE_KEY : (activeProject?.id ?? null);

  const activeProjectSessions =
    activeSurface === "global"
      ? sessions.filter((s) => !s.archived)
      : activeProject
        ? sessions.filter((s) => s.project_id === activeProject.id && !s.archived)
        : [];

  const currentLayout = activeLayoutKey
    ? reconcileLayoutWithSessions(
        layouts[activeLayoutKey] ?? createEmptyLayout(),
        activeProjectSessions,
      )
    : createEmptyLayout();

  const layoutPanes = listPanes(currentLayout.root);
  const focusedPane =
    layoutPanes.find((p) => p.id === currentLayout.focusedPaneId) ?? layoutPanes[0] ?? null;
  const focusedActiveTab = activeTabInPane(focusedPane);

  const focusedTerminalSession =
    focusedActiveTab?.kind === "terminal"
      ? (activeProjectSessions.find((s) => s.id === focusedActiveTab.sessionId) ?? null)
      : null;

  const lastFocusedTerminal = currentLayout.lastFocusedSessionId
    ? (activeProjectSessions.find((s) => s.id === currentLayout.lastFocusedSessionId) ?? null)
    : null;

  const focusedActiveOwnerId =
    focusedActiveTab && focusedActiveTab.kind !== "surface" ? focusedActiveTab.sessionId : null;

  const focusedSession =
    focusedTerminalSession ??
    (focusedActiveOwnerId
      ? (activeProjectSessions.find((s) => s.id === focusedActiveOwnerId) ?? null)
      : null) ??
    lastFocusedTerminal ??
    activeProjectSessions[0] ??
    null;

  const pasteTargetSession =
    (focusedTerminalSession && isSessionLive(focusedTerminalSession)
      ? focusedTerminalSession
      : null) ??
    (lastFocusedTerminal && isSessionLive(lastFocusedTerminal)
      ? lastFocusedTerminal
      : null) ??
    (focusedSession && isSessionLive(focusedSession) ? focusedSession : null) ??
    activeProjectSessions.find((s) => isSessionLive(s)) ??
    null;

  let activePreviewFilePath: string | null = null;
  if (focusedActiveTab?.kind === "preview" && focusedActiveTab.descriptor.kind === "file") {
    activePreviewFilePath = focusedActiveTab.descriptor.relPath;
  } else {
    for (const p of layoutPanes) {
      const act = activeTabInPane(p);
      if (act?.kind === "preview" && act.descriptor.kind === "file") {
        activePreviewFilePath = act.descriptor.relPath;
        break;
      }
    }
  }

  return {
    activeSurface,
    activeLayoutKey,
    activeProject,
    activeProjectSessions,
    currentLayout,
    layoutPanes,
    focusedPane,
    focusedActiveTab,
    focusedTerminalSession,
    focusedSession,
    pasteTargetSession,
    effectivePasteSessionId: pasteTargetSession?.id ?? null,
    activePreviewFilePath,
  };
}

export function buildOfflineNodesSet(runtimeStatus: RuntimeStatusResponse | null): Set<string> {
  return new Set(runtimeStatus?.nodes?.filter((n) => !n.connected).map((n) => n.endpoint));
}

export function isSessionOffline(
  session: SessionSummary,
  wsConnected: boolean,
  offlineNodes: ReadonlySet<string>,
): boolean {
  if (!wsConnected) return true;
  if (session.node.kind !== "remote_daemon") return false;
  const endpoint = session.node.endpoint.replace(/\/+$/, "");
  return offlineNodes.has(endpoint.includes("://") ? endpoint : `http://${endpoint}`);
}

export function computeSessionStatus(
  session: SessionSummary,
  wsConnected: boolean,
  offlineNodes: ReadonlySet<string>,
  readResults: Record<string, string>,
): DisplayState {
  return isSessionOffline(session, wsConnected, offlineNodes)
    ? "offline"
    : displayState(session, readResults);
}

/** Snapshot helper used inside global commands/shortcuts without adding React subscriptions. */
export function getActiveContextSnapshot(): ActiveWorkbenchContext {
  const { projects, sessions } = useHubStore.getState();
  const { activeProjectId, layouts, activeSurface } = useWorkbenchStore.getState();
  return deriveWorkbenchContext(projects, sessions, activeProjectId, layouts, activeSurface);
}
