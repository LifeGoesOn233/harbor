import { useEffect } from "react";
import { useAppearanceStore } from "../stores/appearanceStore";
import { useHubStore } from "../stores/hubStore";
import { useOverlayStore } from "../stores/overlayStore";
import { useWorkbenchStore } from "../stores/workbenchStore";
import {
  buildOfflineNodesSet,
  computeSessionStatus,
  getActiveContextSnapshot,
} from "../stores/workbenchSelectors";
import { needsAttention } from "../utils/sessionStatus";
import { matchGlobalShortcut } from "../utils/shortcuts";
import { focusOrOpenTerminalTab, splitPaneWithTab, type SplitDirection } from "../utils/workbenchLayout";

export function splitPaneOrLaunchShell(paneId: string, direction: SplitDirection): void {
  const { sessions, launchShellInSession } = useHubStore.getState();
  const wb = useWorkbenchStore.getState();
  const overlay = useOverlayStore.getState();
  const ctx = getActiveContextSnapshot();
  if (!ctx.activeLayoutKey) return;

  const res = splitPaneWithTab(ctx.currentLayout, paneId, direction);
  if (!res.needsNewShell) {
    wb.updateLayout(
      ctx.activeLayoutKey,
      (prev) => splitPaneWithTab(prev, paneId, direction).layout,
      sessions,
    );
    return;
  }
  const pane = ctx.layoutPanes.find((p) => p.id === paneId);
  const act = pane?.tabs.find((t) => t.id === pane.activeTabId) ?? pane?.tabs[0] ?? null;
  const actSid = act && act.kind !== "surface" ? act.sessionId : null;
  const baseSession =
    (actSid && ctx.activeProjectSessions.find((s) => s.id === actSid)) || ctx.focusedSession;
  if (baseSession) {
    void launchShellInSession(baseSession, undefined, { paneId, direction });
  } else if (ctx.activeProject) {
    overlay.openNewSession({ projectId: ctx.activeProject.id });
  }
}

export function jumpToNextAttentionSession(readResults: Record<string, string>): void {
  const { sessions, wsConnected, runtimeStatus } = useHubStore.getState();
  const offlineNodes = buildOfflineNodesSet(runtimeStatus);
  const waiting = sessions.filter(
    (s) => !s.archived && needsAttention(computeSessionStatus(s, wsConnected, offlineNodes, readResults)),
  );
  if (waiting.length === 0) return;
  const ctx = getActiveContextSnapshot();
  const currIdx = waiting.findIndex((s) => s.id === ctx.focusedSession?.id);
  const target = waiting[(currIdx + 1) % waiting.length];
  const wb = useWorkbenchStore.getState();
  wb.setActiveProjectId(target.project_id);
  wb.updateLayout(
    target.project_id,
    (prev) => focusOrOpenTerminalTab(prev, target.id, { preview: false }),
    sessions,
  );
}

export function useGlobalShortcuts(readResults: Record<string, string>): void {
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const shortcut = matchGlobalShortcut(e);
      if (!shortcut) return;

      const overlay = useOverlayStore.getState();
      const wb = useWorkbenchStore.getState();
      const appearance = useAppearanceStore.getState();

      switch (shortcut) {
        case "commandPalette":
          e.preventDefault();
          overlay.toggleCommandPalette();
          break;
        case "quickOpen":
          e.preventDefault();
          overlay.openQuickOpen("files");
          break;
        case "workspaceSearch":
          e.preventDefault();
          overlay.openQuickOpen("text");
          break;
        case "terminalSearch": {
          if (overlay.activeModal) break;
          const ctx = getActiveContextSnapshot();
          const targetId =
            ctx.focusedActiveTab?.kind === "terminal"
              ? ctx.focusedActiveTab.sessionId
              : ctx.focusedSession?.id;
          if (targetId) {
            e.preventDefault();
            wb.triggerTerminalSearch(targetId);
          }
          break;
        }
        case "maximizeStage":
          e.preventDefault();
          wb.toggleMaximizeStage();
          break;
        case "nextApproval":
          e.preventDefault();
          jumpToNextAttentionSession(readResults);
          break;
        case "settings":
          e.preventDefault();
          overlay.toggleSettings();
          break;
        case "zoomIn":
          e.preventDefault();
          appearance.zoomDelta(10);
          break;
        case "zoomOut":
          e.preventDefault();
          appearance.zoomDelta(-10);
          break;
        case "zoomReset":
          e.preventDefault();
          appearance.zoomReset();
          break;
        case "toggleLeftSidebar":
          e.preventDefault();
          wb.toggleLeftSidebar();
          break;
        case "toggleRightSidebar":
          e.preventDefault();
          wb.toggleRightSidebar();
          break;
        case "togglePreviewStage": {
          e.preventDefault();
          const { sessions } = useHubStore.getState();
          const ctx = getActiveContextSnapshot();
          wb.togglePreviewStage(ctx.activeProject?.id ?? null, ctx.focusedSession, sessions);
          break;
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [readResults]);
}
