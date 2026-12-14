import type { AgentPreset, NodeRef, Project, SessionLocation, SessionSummary } from "../generated";
import { previewDescriptorKey, type PreviewDescriptor } from "../utils/previewState";
import {
  closeOtherTabsInPane,
  closeTabInLayout,
  focusOrOpenTerminalTab,
  focusPaneAndTab,
  moveTab,
  openTabAtZone,
  pinTabInLayout,
  pinTerminalTabBySession,
  previewTabId,
  terminalTabId,
  updateSplitRatio,
  type DropZone,
  type WorkbenchDragPayload,
  type WorkbenchTab,
} from "../utils/workbenchLayout";
import { useHubStore } from "./hubStore";
import { useOverlayStore } from "./overlayStore";
import { usePreviewStore } from "./previewStore";
import { getActiveContextSnapshot } from "./workbenchSelectors";
import { useWorkbenchStore } from "./workbenchStore";

function resolveActiveLayoutKey(): { layoutKey: string | null; sessions: SessionSummary[]; focusedSession: SessionSummary | null } {
  const ctx = getActiveContextSnapshot();
  return {
    layoutKey: ctx.activeLayoutKey,
    sessions: useHubStore.getState().sessions,
    focusedSession: ctx.focusedSession,
  };
}

export const workbenchActions = {
  selectProject: (id: string) => {
    const wb = useWorkbenchStore.getState();
    wb.setActiveSurface("project");
    wb.setActiveProjectId(id);
    useHubStore.getState().setSpawnError(null);
  },

  togglePinProject: (project: Project) => {
    void useHubStore.getState().togglePinProject(project);
  },

  iconSaved: (updated: Project) => {
    useHubStore.getState().applyProjectUpdate(updated);
  },

  renameProject: (projectId: string, name: string) => {
    void useHubStore.getState().renameProject(projectId, name);
  },

  archiveProject: (projectId: string, archived: boolean) => {
    void useHubStore.getState().archiveProject(projectId, archived);
  },

  reorderProjects: (ids: string[], pinSync?: { id: string; pinned: boolean }) => {
    void useHubStore.getState().reorderProjects(ids, pinSync);
  },

  deleteProject: (id: string) => {
    void useHubStore.getState().deleteProject(id);
  },

  selectSession: (pid: string, sid: string) => {
    const sessions = useHubStore.getState().sessions;
    if (sessions.find((s) => s.id === sid)?.archived) return;
    const wb = useWorkbenchStore.getState();
    wb.setActiveSurface("project");
    wb.setActiveProjectId(pid);
    wb.updateLayout(
      pid,
      (p) => focusOrOpenTerminalTab(p, sid, { preview: true }),
      sessions,
    );
  },

  pinSession: (pid: string, sid: string) => {
    const sessions = useHubStore.getState().sessions;
    if (sessions.find((s) => s.id === sid)?.archived) return;
    const wb = useWorkbenchStore.getState();
    wb.setActiveSurface("project");
    wb.setActiveProjectId(pid);
    wb.updateLayout(
      pid,
      (p) => focusOrOpenTerminalTab(p, sid, { preview: false }),
      sessions,
    );
  },

  renameSession: (sid: string, title: string) => {
    void useHubStore.getState().renameSession(sid, title);
  },

  archiveSession: (sid: string, archived: boolean) => {
    void useHubStore.getState().archiveSession(sid, archived);
  },

  stopSession: (id: string) => {
    void useHubStore.getState().stopSession(id);
  },

  restartSession: (session: SessionSummary, resume?: boolean) => {
    void useHubStore.getState().restartSession(session, Boolean(resume));
  },

  deleteSession: (id: string) => {
    void useHubStore.getState().deleteSession(id);
  },

  openAddProjectModal: () => {
    useOverlayStore.getState().openCreateProject();
  },

  openNewSessionForSidebar: (pid: string, node?: NodeRef, path?: string) => {
    const wb = useWorkbenchStore.getState();
    wb.setActiveSurface("project");
    wb.setActiveProjectId(pid);
    useOverlayStore.getState().openNewSession({ projectId: pid, node, path });
  },

  openNewSessionForStage: (pid: string) => {
    useOverlayStore.getState().openNewSession({ projectId: pid });
  },

  openNewSessionFromRightSidebar: () => {
    const { activeProject } = getActiveContextSnapshot();
    const overlay = useOverlayStore.getState();
    if (activeProject) {
      overlay.openNewSession({ projectId: activeProject.id });
    } else {
      overlay.openCreateProject();
    }
  },

  dragStartSession: (sid: string) => {
    useOverlayStore.getState().setDragPayload({ kind: "session", sessionId: sid });
  },

  dragStartTab: (fromPaneId: string, tabId: string) => {
    useOverlayStore.getState().setDragPayload({ kind: "tab", fromPaneId, tabId });
  },

  dragStartFile: (sid: string, relPath: string) => {
    useOverlayStore.getState().setDragPayload({ kind: "file", sessionId: sid, relPath });
  },

  dragStartDiff: (sid: string, repoRelPath: string, filePath?: string, staged = false) => {
    useOverlayStore
      .getState()
      .setDragPayload({ kind: "diff", sessionId: sid, repoRelPath, filePath, staged });
  },

  dragEnd: () => {
    useOverlayStore.getState().setDragPayload(null);
  },

  dropPayloadOnPane: (
    payload: WorkbenchDragPayload,
    targetPaneId: string,
    zone: DropZone,
    insertBeforeTabId?: string,
  ) => {
    const { layoutKey, sessions } = resolveActiveLayoutKey();
    const wb = useWorkbenchStore.getState();
    if (!layoutKey) return;
    if (payload.kind === "tab") {
      wb.updateLayout(
        layoutKey,
        (p) => moveTab(p, payload.fromPaneId, payload.tabId, targetPaneId, zone, insertBeforeTabId),
        sessions,
      );
      return;
    }
    const belongs =
      layoutKey === "global"
        ? sessions.some((s) => s.id === payload.sessionId && !s.archived)
        : sessions.some((s) => s.id === payload.sessionId && s.project_id === layoutKey);
    if (!belongs) return;
    if (payload.kind === "session") {
      wb.updateLayout(
        layoutKey,
        (p) =>
          openTabAtZone(
            p,
            { id: terminalTabId(payload.sessionId), kind: "terminal", sessionId: payload.sessionId },
            targetPaneId,
            zone,
            insertBeforeTabId,
          ),
        sessions,
      );
      return;
    }
    const desc: PreviewDescriptor =
      payload.kind === "file"
        ? { kind: "file", relPath: payload.relPath }
        : {
            kind: "diff",
            repoRelPath: payload.repoRelPath,
            filePath: payload.filePath,
            staged: payload.staged,
            commit: payload.commit,
          };
    const tabKey = previewDescriptorKey(desc);
    if (!tabKey) return;
    wb.updateLayout(
      layoutKey,
      (p) =>
        openTabAtZone(
          p,
          {
            id: previewTabId(payload.sessionId, tabKey),
            kind: "preview",
            sessionId: payload.sessionId,
            previewKey: tabKey,
            descriptor: desc,
          },
          targetPaneId,
          zone,
          insertBeforeTabId,
        ),
      sessions,
    );
    void usePreviewStore
      .getState()
      .loadPreview(payload.sessionId, desc, { silent: false, resetView: false });
  },

  focusPane: (paneId: string, tabId?: string | null) => {
    const { layoutKey, sessions } = resolveActiveLayoutKey();
    if (!layoutKey) return;
    useWorkbenchStore.getState().updateLayout(layoutKey, (p) => focusPaneAndTab(p, paneId, tabId), sessions);
  },

  pinTab: (paneId: string, tabId: string) => {
    const { layoutKey, sessions } = resolveActiveLayoutKey();
    if (!layoutKey) return;
    useWorkbenchStore.getState().updateLayout(layoutKey, (p) => pinTabInLayout(p, paneId, tabId), sessions);
  },

  pinSessionTab: (sid: string) => {
    const { layoutKey, sessions } = resolveActiveLayoutKey();
    if (!layoutKey) return;
    useWorkbenchStore.getState().updateLayout(layoutKey, (p) => pinTerminalTabBySession(p, sid), sessions);
  },

  closeTab: (paneId: string, tab: WorkbenchTab) => {
    const { layoutKey, sessions } = resolveActiveLayoutKey();
    if (!layoutKey) return;
    if (tab.kind === "preview") {
      usePreviewStore.getState().setLastClosedPreview({
        projectId: layoutKey,
        sessionId: tab.sessionId,
        descriptor: tab.descriptor,
      });
    }
    useWorkbenchStore.getState().updateLayout(layoutKey, (p) => closeTabInLayout(p, paneId, tab.id), sessions);
  },

  closeOtherTabs: (paneId: string, tabId: string) => {
    const { layoutKey, sessions } = resolveActiveLayoutKey();
    if (!layoutKey) return;
    useWorkbenchStore
      .getState()
      .updateLayout(layoutKey, (p) => closeOtherTabsInPane(p, paneId, tabId), sessions);
  },

  updateSplitRatio: (splitId: string, ratio: number) => {
    const { layoutKey, sessions } = resolveActiveLayoutKey();
    if (!layoutKey) return;
    useWorkbenchStore
      .getState()
      .updateLayout(layoutKey, (p) => updateSplitRatio(p, splitId, ratio), sessions);
  },

  triggerTerminalSearch: (sid?: string) => {
    const ctx = getActiveContextSnapshot();
    const id =
      sid ?? (ctx.focusedActiveTab?.kind === "terminal" ? ctx.focusedActiveTab.sessionId : ctx.focusedSession?.id);
    if (id) useWorkbenchStore.getState().triggerTerminalSearch(id);
  },

  launchPresetAtLocation: (preset: AgentPreset, loc: SessionLocation, cwdRel?: string) => {
    const { activeProject } = getActiveContextSnapshot();
    if (activeProject) {
      void useHubStore.getState().launchPresetAtLocation(activeProject, preset, loc, cwdRel);
    }
  },

  launchShellInSession: (s: SessionSummary, cwdRel?: string) => {
    void useHubStore.getState().launchShellInSession(s, cwdRel);
  },

  openFileLink: (
    s: SessionSummary,
    relPath: string,
    opts?: { startLine?: number; endLine?: number; pin?: boolean },
  ) => {
    const ctx = getActiveContextSnapshot();
    const layoutKey = ctx.activeLayoutKey ?? s.project_id;
    useWorkbenchStore
      .getState()
      .openPreviewInWorkbench(
        s.id,
        layoutKey,
        { kind: "file", relPath },
        useHubStore.getState().sessions,
        { ...opts, preview: !opts?.pin },
      );
  },

  openSessionHistory: (s: SessionSummary) => {
    const ctx = getActiveContextSnapshot();
    const layoutKey = ctx.activeLayoutKey ?? s.project_id;
    useWorkbenchStore
      .getState()
      .openPreviewInWorkbench(
        s.id,
        layoutKey,
        { kind: "history", sessionId: s.id, title: s.title },
        useHubStore.getState().sessions,
        { resetView: true, preview: false },
      );
  },

  toggleDiffStaged: (sid: string, repoRelPath: string, filePath: string | undefined, staged: boolean) => {
    const ctx = getActiveContextSnapshot();
    const { sessions, focusedSession } = resolveActiveLayoutKey();
    const target = sessions.find((s) => s.id === sid) ?? focusedSession;
    if (!target) return;
    const layoutKey = ctx.activeLayoutKey ?? target.project_id;
    useWorkbenchStore
      .getState()
      .openPreviewInWorkbench(
        target.id,
        layoutKey,
        { kind: "diff", repoRelPath, filePath, staged },
        sessions,
        { preview: true },
      );
  },

  sendToTui: async (text: string) => {
    const ctx = getActiveContextSnapshot();
    if (!ctx.effectivePasteSessionId) throw new Error("No running session selected");
    await useHubStore.getState().sendToTui(text, ctx.effectivePasteSessionId);
  },

  sendToSession: (sessionId: string, text: string) =>
    useHubStore.getState().sendToTui(text, sessionId),

  selectFileFromSidebar: (
    relPath: string,
    opts?: { startLine?: number; endLine?: number; pin?: boolean },
  ) => {
    const { focusedSession, activeLayoutKey } = getActiveContextSnapshot();
    if (!focusedSession) return;
    useWorkbenchStore
      .getState()
      .openPreviewInWorkbench(
        focusedSession.id,
        activeLayoutKey ?? focusedSession.project_id,
        { kind: "file", relPath },
        useHubStore.getState().sessions,
        { ...opts, preview: !opts?.pin },
      );
  },

  selectDiffFromSidebar: (
    repo: string,
    filePath?: string,
    staged?: boolean,
    opts?: { pin?: boolean },
  ) => {
    const { focusedSession, activeLayoutKey } = getActiveContextSnapshot();
    if (!focusedSession) return;
    useWorkbenchStore
      .getState()
      .openPreviewInWorkbench(
        focusedSession.id,
        activeLayoutKey ?? focusedSession.project_id,
        { kind: "diff", repoRelPath: repo, filePath, staged: Boolean(staged) },
        useHubStore.getState().sessions,
        { preview: !opts?.pin },
      );
  },

  selectCommitDiffFromSidebar: (repo: string, commit: string, opts?: { pin?: boolean }) => {
    const { focusedSession, activeLayoutKey } = getActiveContextSnapshot();
    if (!focusedSession) return;
    useWorkbenchStore
      .getState()
      .openPreviewInWorkbench(
        focusedSession.id,
        activeLayoutKey ?? focusedSession.project_id,
        { kind: "diff", repoRelPath: repo, staged: false, commit },
        useHubStore.getState().sessions,
        { preview: !opts?.pin },
      );
  },

  quickPasteRefFromSidebar: (relPath: string) => {
    const ctx = getActiveContextSnapshot();
    const hub = useHubStore.getState();
    if (!ctx.effectivePasteSessionId) {
      hub.setSpawnError("Paste failed: No running session selected");
      return;
    }
    void hub
      .sendToTui(`@${relPath} `, ctx.effectivePasteSessionId)
      .catch((err) => hub.setSpawnError(`Paste failed: ${String(err)}`));
  },

  sendFromSidebar: (text: string) => {
    const ctx = getActiveContextSnapshot();
    const hub = useHubStore.getState();
    if (!ctx.effectivePasteSessionId) {
      hub.setSpawnError("Paste failed: No running session selected");
      return;
    }
    void hub
      .sendToTui(text, ctx.effectivePasteSessionId)
      .catch((err) => hub.setSpawnError(`Paste failed: ${String(err)}`));
  },
} as const;
