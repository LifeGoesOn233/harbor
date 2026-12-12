import { Minus, PanelLeft, PanelRight, Search, Square, X } from "lucide-react";
import { memo, useEffect, useState } from "react";
import { getDesktopPlatform, getDesktopRuntime, getDesktopWindowControls } from "../../api/client";
import { useHubStore } from "../../stores/hubStore";
import { useOverlayStore } from "../../stores/overlayStore";
import { useActiveProject, useFocusedSession } from "../../stores/workbenchSelectors";
import { useWorkbenchStore } from "../../stores/workbenchStore";
import { formatShortcut } from "../../utils/shortcuts";

export const Topbar = memo(function Topbar() {
  const activeSurface = useWorkbenchStore((s) => s.activeSurface);
  const activeProject = useActiveProject();
  const { focusedSession } = useFocusedSession();
  const activeSessionCount = useHubStore((s) => {
    if (activeSurface === "global") {
      return s.sessions.filter((sess) => !sess.archived).length;
    }
    if (!activeProject) return 0;
    return s.sessions.filter((sess) => sess.project_id === activeProject.id && !sess.archived).length;
  });

  const showLeft = useWorkbenchStore((s) => s.showLeft);
  const showRight = useWorkbenchStore((s) => s.showRight);
  const toggleLeftSidebar = useWorkbenchStore((s) => s.toggleLeftSidebar);
  const toggleRightSidebar = useWorkbenchStore((s) => s.toggleRightSidebar);
  const openCommandPalette = useOverlayStore((s) => s.openCommandPalette);

  const [winMaximized, setWinMaximized] = useState(false);
  const windowControls = getDesktopWindowControls();
  const isElectron = getDesktopRuntime() === "electron";
  const isMacDesktop = isElectron && getDesktopPlatform() === "darwin";

  useEffect(() => {
    if (!windowControls) return;
    void windowControls.isMaximized().then(setWinMaximized).catch(() => {});
    return windowControls.onMaximizedChange(setWinMaximized);
  }, [windowControls]);

  const sessionTag = focusedSession ? (
    <span className="tag">
      {focusedSession.node.kind === "remote_daemon"
        ? `node · ${focusedSession.title}`
        : focusedSession.node.kind === "ssh"
          ? `ssh · ${focusedSession.node.ssh_host}`
          : focusedSession.repos.length > 1
            ? `multi-repo (${focusedSession.repos.length})`
            : focusedSession.repos.length === 1
              ? `git · ${focusedSession.repos[0]?.branch ?? "repo"}`
              : focusedSession.title}
    </span>
  ) : (
    <span className="tag">{activeSessionCount} sessions</span>
  );

  return (
    <header
      className={`topbar ${isMacDesktop ? "mac-inset" : ""}`}
      onDoubleClick={() => windowControls?.toggleMaximize()}
    >
      <div className="topbar-left">
        <div className="brand">
          <span className="brand-mark">H</span>
          <span>Harbor</span>
        </div>
        <span className="divider-v" />
        <div className="breadcrumb">
          {activeSurface === "global" ? (
            <>
              <span className="breadcrumb-name">Global Workspace</span>
              {sessionTag}
            </>
          ) : activeProject ? (
            <>
              <span className="breadcrumb-name">{activeProject.name}</span>
              {sessionTag}
            </>
          ) : (
            <span>No project selected</span>
          )}
        </div>
      </div>

      <button
        type="button"
        className="cmd-trigger"
        onClick={openCommandPalette}
        title={`Command Palette (${formatShortcut("commandPalette")})`}
      >
        <Search size={12} />
        <span className="tree-name">Jump to project, session, command…</span>
        <span className="kbd">{formatShortcut("commandPalette") || "Search"}</span>
      </button>

      <div className="topbar-right">
        <button
          className={`icon-btn ${showLeft ? "active" : ""}`}
          onClick={toggleLeftSidebar}
          aria-label="Toggle Left Sidebar"
          title={
            formatShortcut("toggleLeftSidebar")
              ? `Toggle Left Sidebar (${formatShortcut("toggleLeftSidebar")})`
              : "Toggle Left Sidebar"
          }
        >
          <PanelLeft size={14} />
        </button>
        <button
          className={`icon-btn ${showRight ? "active" : ""}`}
          onClick={toggleRightSidebar}
          aria-label="Toggle Right Sidebar"
          title={
            formatShortcut("toggleRightSidebar")
              ? `Toggle Right Sidebar (${formatShortcut("toggleRightSidebar")})`
              : "Toggle Right Sidebar"
          }
        >
          <PanelRight size={14} />
        </button>

        {windowControls && !isMacDesktop && (
          <>
            <span className="divider-v" />
            <div className="win-controls">
              <button
                type="button"
                className="win-btn"
                onClick={() => windowControls.minimize()}
                aria-label="Minimize window"
                title="Minimize"
              >
                <Minus size={12} />
              </button>
              <button
                type="button"
                className="win-btn"
                onClick={() => windowControls.toggleMaximize()}
                aria-label={winMaximized ? "Restore window" : "Maximize window"}
                title={winMaximized ? "Restore" : "Maximize"}
              >
                <Square size={10} />
              </button>
              <button
                type="button"
                className="win-btn close"
                onClick={() => windowControls.close()}
                aria-label="Close window"
                title="Close"
              >
                <X size={13} />
              </button>
            </div>
          </>
        )}
      </div>
    </header>
  );
});
