import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { onDesktopNotificationClick } from "./api/client";
import { LeftSidebar } from "./components/LeftSidebar";
import { RightSidebar } from "./components/RightSidebar";
import { WorkbenchStage } from "./components/WorkbenchStage";
import { ActivityRail } from "./components/shell/ActivityRail";
import { AppOverlays } from "./components/shell/AppOverlays";
import { Statusbar } from "./components/shell/Statusbar";
import { Topbar } from "./components/shell/Topbar";
import { splitPaneOrLaunchShell, useGlobalShortcuts } from "./hooks/useGlobalShortcuts";
import { usePaneResize } from "./hooks/usePaneResize";
import { useAppearanceStore } from "./stores/appearanceStore";
import { handleDesktopNotificationTarget, useHubStore } from "./stores/hubStore";
import { useOverlayStore } from "./stores/overlayStore";
import { usePreviewStore } from "./stores/previewStore";
import { workbenchActions } from "./stores/workbenchActions";
import { buildOfflineNodesSet, computeSessionStatus, deriveWorkbenchContext } from "./stores/workbenchSelectors";
import { useWorkbenchStore } from "./stores/workbenchStore";
import { SessionStatusContext, needsAttention, useReadResults } from "./utils/sessionStatus";

export function App() {
  const activeProfile = useHubStore((s) => s.activeProfile);
  useEffect(() => onDesktopNotificationClick(handleDesktopNotificationTarget), []);
  useEffect(() => useHubStore.getState().connectSubscriptions(), []);
  return <HubWorkbench key={`${activeProfile.id}:${activeProfile.url}`} />;
}

function HubWorkbench() {
  const scope = useHubStore((s) => s.scope);
  const daemonError = useHubStore((s) => s.daemonError);
  const runtimeStatus = useHubStore((s) => s.runtimeStatus);
  const wsConnected = useHubStore((s) => s.wsConnected);
  const projects = useHubStore((s) => s.projects);
  const presets = useHubStore((s) => s.presets);
  const sessions = useHubStore((s) => s.sessions);
  const spawnError = useHubStore((s) => s.spawnError);

  const activeSurface = useWorkbenchStore((s) => s.activeSurface);
  const activeProjectId = useWorkbenchStore((s) => s.activeProjectId);
  const layouts = useWorkbenchStore((s) => s.layouts);
  const showLeft = useWorkbenchStore((s) => s.showLeft);
  const showRight = useWorkbenchStore((s) => s.showRight);
  const leftWidth = useWorkbenchStore((s) => s.leftWidth);
  const rightWidth = useWorkbenchStore((s) => s.rightWidth);
  const stageMaximized = useWorkbenchStore((s) => s.stageMaximized);
  const rightRequestedTab = useWorkbenchStore((s) => s.rightRequestedTab);
  const searchTrigger = useWorkbenchStore((s) => s.searchTrigger);

  const dragPayload = useOverlayStore((s) => s.dragPayload);
  const appearance = useAppearanceStore((s) => s.appearance);
  const [viewportWidth, setViewportWidth] = useState(() => (typeof window !== "undefined" ? window.innerWidth : 1440));
  const leftWrapRef = useRef<HTMLDivElement | null>(null);
  const rightWrapRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const flushAll = () => { usePreviewStore.getState().flushPersist(); useWorkbenchStore.getState().flushPersist(); };
    const clearDrag = () => useOverlayStore.getState().setDragPayload(null);
    const onResize = () => setViewportWidth(window.innerWidth);
    const onStorage = (e: StorageEvent) => useWorkbenchStore.getState().handleStorageEvent(e);
    window.addEventListener("beforeunload", flushAll);
    window.addEventListener("dragend", clearDrag);
    window.addEventListener("drop", clearDrag);
    window.addEventListener("resize", onResize);
    window.addEventListener("storage", onStorage);
    return () => {
      window.removeEventListener("beforeunload", flushAll);
      window.removeEventListener("dragend", clearDrag);
      window.removeEventListener("drop", clearDrag);
      window.removeEventListener("resize", onResize);
      window.removeEventListener("storage", onStorage);
      flushAll();
    };
  }, []);

  const ctx = useMemo(
    () => deriveWorkbenchContext(projects, sessions, activeProjectId, layouts, activeSurface),
    [projects, sessions, activeProjectId, layouts, activeSurface],
  );
  const { activeProject, activeProjectSessions, currentLayout, focusedTerminalSession, focusedSession } = ctx;

  useEffect(() => {
    useHubStore.getState().setFocusedTerminalId(focusedTerminalSession?.id ?? null);
  }, [focusedTerminalSession?.id]);

  const offlineNodes = useMemo(() => buildOfflineNodesSet(runtimeStatus), [runtimeStatus]);
  const isOffline = useCallback((s: (typeof sessions)[number]) => computeSessionStatus(s, wsConnected, offlineNodes, {}), [wsConnected, offlineNodes]);
  const watchedSession = focusedTerminalSession && isOffline(focusedTerminalSession) !== "offline" ? focusedTerminalSession : null;
  const readResults = useReadResults(scope, watchedSession);
  const statusFor = useCallback((s: (typeof sessions)[number]) => computeSessionStatus(s, wsConnected, offlineNodes, readResults), [wsConnected, offlineNodes, readResults]);
  const waitingCount = useMemo(() => sessions.filter((s) => !s.archived && needsAttention(statusFor(s))).length, [sessions, statusFor]);

  useGlobalShortcuts(readResults);
  const startResize = usePaneResize(leftWrapRef, rightWrapRef, showLeft, showRight, leftWidth, rightWidth);

  const hub = useHubStore.getState();
  const wb = useWorkbenchStore.getState();
  const overlay = useOverlayStore.getState();
  const scale = Math.min(1, Math.max(240, viewportWidth - 320 - 58 - ((showLeft ? 1 : 0) + (showRight ? 1 : 0)) * 6) / Math.max(1, (showLeft ? leftWidth : 0) + (showRight ? rightWidth : 0)));

  return (
    <SessionStatusContext.Provider value={statusFor}>
      <div className="harbor-shell">
        <Topbar activeProject={activeProject} focusedSession={focusedSession} activeSessionCount={activeProjectSessions.length} />
        {daemonError && (
          <div className="hub-error-banner" role="alert" data-testid="hub-connection-error">
            <span className="dot dot-err" />
            <span className="hub-error-message">{daemonError}</span>
            <div className="hub-error-actions">
              <button type="button" className="mini-btn primary" onClick={() => void hub.handleRetryConnection()}>Retry</button>
              <button type="button" className="mini-btn" onClick={() => overlay.togglePopover("daemon")}>Switch Hub</button>
            </div>
          </div>
        )}
        <div className="panes">
          <ActivityRail activeProject={activeProject} />
          {showLeft && (
            <>
              <div ref={leftWrapRef} style={{ width: Math.round(leftWidth * scale), maxWidth: "30vw", flexShrink: 0, display: "flex", overflow: "hidden" }}>
                <LeftSidebar
                  projects={projects} sessions={sessions} activeProjectId={activeProjectId} activeSessionId={focusedSession?.id ?? null}
                  onSelectProject={workbenchActions.selectProject}
                  onTogglePinProject={workbenchActions.togglePinProject} onIconSaved={workbenchActions.iconSaved}
                  onRenameProject={workbenchActions.renameProject} onArchiveProject={workbenchActions.archiveProject}
                  onReorderProjects={workbenchActions.reorderProjects} onDeleteProject={workbenchActions.deleteProject}
                  onSelectSession={workbenchActions.selectSession}
                  onPinSession={workbenchActions.pinSession}
                  onRenameSession={workbenchActions.renameSession} onArchiveSession={workbenchActions.archiveSession}
                  onRestartSession={workbenchActions.restartSession} onDeleteSession={workbenchActions.deleteSession}
                  onOpenAddProjectModal={workbenchActions.openAddProjectModal}
                  onOpenNewSessionModal={workbenchActions.openNewSessionForSidebar}
                  onDragStartSession={workbenchActions.dragStartSession}
                  onDragEndWorkbench={workbenchActions.dragEnd}
                />
              </div>
              <div className="resizer" onMouseDown={startResize(leftWrapRef, wb.setLeftWidth, leftWidth, 1, 190, 420)} />
            </>
          )}
          <WorkbenchStage
            project={activeProject} sessions={activeProjectSessions} allSessions={sessions} layout={currentLayout}
            focusedSession={focusedSession} effectivePasteSessionId={ctx.effectivePasteSessionId} stageMaximized={stageMaximized}
            searchTrigger={searchTrigger} appearance={appearance} presets={presets} spawnError={spawnError} dragPayload={dragPayload}
            onDragStartTab={workbenchActions.dragStartTab}
            onDragEnd={workbenchActions.dragEnd} onDropPayloadOnPane={workbenchActions.dropPayloadOnPane}
            onFocusPane={workbenchActions.focusPane}
            onPinTab={workbenchActions.pinTab}
            onPinSessionTab={workbenchActions.pinSessionTab}
            onSplitPane={splitPaneOrLaunchShell}
            onCloseTab={workbenchActions.closeTab}
            onCloseOtherTabs={workbenchActions.closeOtherTabs}
            onUpdateSplitRatio={workbenchActions.updateSplitRatio}
            onToggleMaximizeStage={wb.toggleMaximizeStage}
            onTriggerTerminalSearch={workbenchActions.triggerTerminalSearch}
            onRenameSession={workbenchActions.renameSession} onArchiveSession={workbenchActions.archiveSession}
            onStopSession={workbenchActions.stopSession} onRestartSession={workbenchActions.restartSession}
            onDeleteSession={workbenchActions.deleteSession}
            onLaunchPresetAtLocation={workbenchActions.launchPresetAtLocation}
            onLaunchShellInSession={workbenchActions.launchShellInSession}
            onOpenNewSessionModal={workbenchActions.openNewSessionForStage} onOpenAddProjectModal={workbenchActions.openAddProjectModal}
            onOpenFileLink={workbenchActions.openFileLink}
            onToggleDiffStaged={workbenchActions.toggleDiffStaged}
            onSendToTui={workbenchActions.sendToTui}
            onSendToSession={workbenchActions.sendToSession}
          />
          {showRight && (
            <>
              <div className="resizer" onMouseDown={startResize(rightWrapRef, wb.setRightWidth, rightWidth, -1, 220, 480)} />
              <div ref={rightWrapRef} style={{ width: Math.round(rightWidth * scale), maxWidth: "30vw", flexShrink: 0, display: "flex", overflow: "hidden" }}>
                <RightSidebar
                  session={focusedSession} activeFilePath={ctx.activePreviewFilePath} requestedTab={rightRequestedTab}
                  onOpenNewSession={workbenchActions.openNewSessionFromRightSidebar}
                  onSelectFile={workbenchActions.selectFileFromSidebar}
                  onSelectDiff={workbenchActions.selectDiffFromSidebar}
                  onSelectCommitDiff={workbenchActions.selectCommitDiffFromSidebar}
                  onQuickPasteRef={workbenchActions.quickPasteRefFromSidebar} onSendToTui={workbenchActions.sendFromSidebar}
                  onDragStartFile={workbenchActions.dragStartFile}
                  onDragStartDiff={workbenchActions.dragStartDiff}
                  onDragEndWorkbench={workbenchActions.dragEnd}
                />
              </div>
            </>
          )}
        </div>
        <Statusbar focusedSession={focusedSession} waitingCount={waitingCount} readResults={readResults} />
        <AppOverlays activeProject={activeProject} focusedSession={focusedSession} waitingCount={waitingCount} readResults={readResults} />
      </div>
    </SessionStatusContext.Provider>
  );
}
