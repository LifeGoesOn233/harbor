import { useEffect, useRef, useState } from "react";
import { onDesktopNotificationClick } from "./api/client";
import { LeftSidebar } from "./components/LeftSidebar";
import { RightSidebar } from "./components/RightSidebar";
import { WorkbenchStage } from "./components/WorkbenchStage";
import { ActivityRail } from "./components/shell/ActivityRail";
import { AppOverlays } from "./components/shell/AppOverlays";
import { SessionStatusProvider } from "./components/shell/SessionStatusProvider";
import { Statusbar } from "./components/shell/Statusbar";
import { Topbar } from "./components/shell/Topbar";
import { useGlobalShortcuts } from "./hooks/useGlobalShortcuts";
import { usePaneResize } from "./hooks/usePaneResize";
import { handleDesktopNotificationTarget, useHubStore } from "./stores/hubStore";
import { useOverlayStore } from "./stores/overlayStore";
import { usePreviewStore } from "./stores/previewStore";
import { workbenchActions } from "./stores/workbenchActions";
import { useFocusedSession } from "./stores/workbenchSelectors";
import { useWorkbenchStore } from "./stores/workbenchStore";
import { bindDesktopWindowResizeDrag } from "./utils/resizeDragState";

export function App() {
  const activeProfile = useHubStore((s) => s.activeProfile);
  useEffect(() => onDesktopNotificationClick(handleDesktopNotificationTarget), []);
  useEffect(() => useHubStore.getState().connectSubscriptions(), []);
  useEffect(() => bindDesktopWindowResizeDrag(), []);
  return <HubWorkbench key={`${activeProfile.id}:${activeProfile.url}`} />;
}

function HubErrorBanner() {
  const daemonError = useHubStore((s) => s.daemonError);
  if (!daemonError) return null;
  return (
    <div className="hub-error-banner" role="alert" data-testid="hub-connection-error">
      <span className="dot dot-err" />
      <span className="hub-error-message">{daemonError}</span>
      <div className="hub-error-actions">
        <button
          type="button"
          className="mini-btn primary"
          onClick={() => void useHubStore.getState().handleRetryConnection()}
        >
          Retry
        </button>
        <button
          type="button"
          className="mini-btn"
          onClick={() => useOverlayStore.getState().togglePopover("daemon")}
        >
          Switch Hub
        </button>
      </div>
    </div>
  );
}

function RightSidebarHost() {
  const { focusedSession, activePreviewFilePath } = useFocusedSession();
  const rightRequestedTab = useWorkbenchStore((s) => s.rightRequestedTab);
  return (
    <RightSidebar
      session={focusedSession}
      activeFilePath={activePreviewFilePath}
      requestedTab={rightRequestedTab}
      onOpenNewSession={workbenchActions.openNewSessionFromRightSidebar}
      onSelectFile={workbenchActions.selectFileFromSidebar}
      onSelectDiff={workbenchActions.selectDiffFromSidebar}
      onSelectCommitDiff={workbenchActions.selectCommitDiffFromSidebar}
      onQuickPasteRef={workbenchActions.quickPasteRefFromSidebar}
      onSendToTui={workbenchActions.sendFromSidebar}
      onDragStartFile={workbenchActions.dragStartFile}
      onDragStartDiff={workbenchActions.dragStartDiff}
      onDragEndWorkbench={workbenchActions.dragEnd}
    />
  );
}

function HubWorkbench() {
  const showLeft = useWorkbenchStore((s) => s.showLeft);
  const showRight = useWorkbenchStore((s) => s.showRight);
  const leftWidth = useWorkbenchStore((s) => s.leftWidth);
  const rightWidth = useWorkbenchStore((s) => s.rightWidth);
  const setLeftWidth = useWorkbenchStore((s) => s.setLeftWidth);
  const setRightWidth = useWorkbenchStore((s) => s.setRightWidth);

  const [viewportWidth, setViewportWidth] = useState(() =>
    typeof window !== "undefined" ? window.innerWidth : 1440,
  );
  const leftWrapRef = useRef<HTMLDivElement | null>(null);
  const rightWrapRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const flushAll = () => {
      usePreviewStore.getState().flushPersist();
      useWorkbenchStore.getState().flushPersist();
    };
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

  useGlobalShortcuts();
  const startResize = usePaneResize(leftWrapRef, rightWrapRef, showLeft, showRight, leftWidth, rightWidth);

  const scale = Math.min(
    1,
    Math.max(240, viewportWidth - 320 - 58 - ((showLeft ? 1 : 0) + (showRight ? 1 : 0)) * 6) /
      Math.max(1, (showLeft ? leftWidth : 0) + (showRight ? rightWidth : 0)),
  );

  return (
    <SessionStatusProvider>
      <div className="harbor-shell">
        <Topbar />
        <HubErrorBanner />
        <div className="panes">
          <ActivityRail />
          {showLeft && (
            <>
              <div
                ref={leftWrapRef}
                style={{
                  width: Math.round(leftWidth * scale),
                  maxWidth: "30vw",
                  flexShrink: 0,
                  display: "flex",
                  overflow: "hidden",
                }}
              >
                <LeftSidebar />
              </div>
              <div
                className="resizer"
                onMouseDown={startResize(leftWrapRef, setLeftWidth, leftWidth, 1, 190, 420)}
              />
            </>
          )}
          <WorkbenchStage />
          {showRight && (
            <>
              <div
                className="resizer"
                onMouseDown={startResize(rightWrapRef, setRightWidth, rightWidth, -1, 220, 480)}
              />
              <div
                ref={rightWrapRef}
                style={{
                  width: Math.round(rightWidth * scale),
                  maxWidth: "30vw",
                  flexShrink: 0,
                  display: "flex",
                  overflow: "hidden",
                }}
              >
                <RightSidebarHost />
              </div>
            </>
          )}
        </div>
        <Statusbar />
        <AppOverlays />
      </div>
    </SessionStatusProvider>
  );
}
