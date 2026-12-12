import { memo, useCallback, useMemo } from "react";
import { harborApi } from "../../api/client";
import { jumpToNextAttentionSession } from "../../hooks/useGlobalShortcuts";
import { useAppearanceStore } from "../../stores/appearanceStore";
import { useHubStore } from "../../stores/hubStore";
import { useOverlayStore } from "../../stores/overlayStore";
import {
  buildOfflineNodesSet,
  computeSessionStatus,
  isSessionOffline,
  useFocusedSession,
} from "../../stores/workbenchSelectors";
import { useWorkbenchStore } from "../../stores/workbenchStore";
import { isSessionLive, needsAttention } from "../../utils/sessionStatus";
import { formatShortcut } from "../../utils/shortcuts";
import { DaemonSwitcherPopover } from "../DaemonSwitcherPopover";
import { NodesStatusPopover } from "../NodesStatusPopover";
import { StatusRunPopover } from "../StatusRunPopover";

export const Statusbar = memo(function Statusbar() {
  const { focusedSession } = useFocusedSession();
  const activeProfile = useHubStore((s) => s.activeProfile);
  const health = useHubStore((s) => s.health);
  const daemonError = useHubStore((s) => s.daemonError);
  const runtimeStatus = useHubStore((s) => s.runtimeStatus);
  const wsConnected = useHubStore((s) => s.wsConnected);
  const sessions = useHubStore((s) => s.sessions);
  const forwardsRevision = useHubStore((s) => s.forwardsRevision);
  const selectProfile = useHubStore((s) => s.selectProfile);
  const handleRetryConnection = useHubStore((s) => s.handleRetryConnection);
  const runCommand = useHubStore((s) => s.runCommand);
  const tailLog = useHubStore((s) => s.tailLog);

  const readResults = useWorkbenchStore((s) => s.readResults);
  const activePopover = useOverlayStore((s) => s.activePopover);
  const togglePopover = useOverlayStore((s) => s.togglePopover);
  const closePopover = useOverlayStore((s) => s.closePopover);
  const openSettings = useOverlayStore((s) => s.openSettings);
  const uiZoom = useAppearanceStore((s) => s.appearance.uiZoom);

  const offlineNodes = useMemo(() => buildOfflineNodesSet(runtimeStatus), [runtimeStatus]);
  const waitingCount = useMemo(
    () =>
      sessions.filter(
        (s) =>
          !s.archived &&
          needsAttention(computeSessionStatus(s, wsConnected, offlineNodes, readResults)),
      ).length,
    [sessions, wsConnected, offlineNodes, readResults],
  );
  const activeCount = sessions.filter((s) => !s.archived).length;
  const liveCount = sessions.filter(
    (s) => !s.archived && !isSessionOffline(s, wsConnected, offlineNodes) && isSessionLive(s),
  ).length;

  const nodes = runtimeStatus?.nodes ?? [];
  const connectedNodes = nodes.filter((n) => n.connected).length;
  const fwdCount = runtimeStatus?.active_forward_count ?? 0;
  const dotCls =
    nodes.length === 0
      ? ""
      : connectedNodes === nodes.length
        ? "dot-ok"
        : connectedNodes === 0
          ? "dot-err"
          : "dot-warn";

  const onClosePopover = useCallback(() => closePopover(), [closePopover]);

  return (
    <footer className="statusbar">
      <div className="statusbar-group">
        <div style={{ position: "relative" }}>
          <button
            type="button"
            className={`daemon-pill daemon-pill-btn ${activePopover === "daemon" ? "active" : ""}`}
            data-testid="daemon-pill-btn"
            onClick={() => togglePopover("daemon")}
            title={`Switch or inspect Harbor Daemon (${harborApi.baseUrl || window.location.origin})`}
          >
            <span className={`dot ${health && wsConnected ? "dot-ok" : "dot-err"}`} />
            {activeProfile.id === "default"
              ? health
                ? `daemon v${health.version}`
                : "daemon offline"
              : `${activeProfile.name}${health ? ` v${health.version}` : " · offline"}`}
          </button>
          <DaemonSwitcherPopover
            open={activePopover === "daemon"}
            activeProfile={activeProfile}
            health={health}
            errorMessage={daemonError}
            wsConnected={wsConnected}
            onSelectProfile={(p) => selectProfile(p, null)}
            onReconnect={() => void handleRetryConnection()}
            onClose={onClosePopover}
          />
        </div>

        <span
          className="status-metric"
          data-testid="status-session-counts"
          title={`${liveCount} live / ${activeCount} total active sessions`}
        >
          {liveCount}/{activeCount} live
        </span>

        {focusedSession && (
          <span className="status-item" title={focusedSession.root_path}>
            {focusedSession.node.kind === "remote_daemon"
              ? `node · ${focusedSession.node.endpoint.replace(/^https?:\/\//, "")}`
              : focusedSession.node.kind === "ssh"
                ? `ssh · ${focusedSession.node.ssh_host}`
                : focusedSession.repos[0]?.branch
                  ? `git:${focusedSession.repos[0].branch}`
                  : "local"}
          </span>
        )}

        {health && (
          <div style={{ position: "relative" }}>
            <button
              type="button"
              className={`status-btn ${activePopover === "nodes" ? "active" : ""}`}
              data-testid="nodes-status-btn"
              style={{ display: "inline-flex", alignItems: "center", gap: 5 }}
              onClick={() => togglePopover("nodes")}
              title="Inspect remote Harbor Node connections & active SSH tunnels"
            >
              {dotCls && <span className={`dot ${dotCls}`} />}
              <span>
                {nodes.length > 0 ? `nodes ${connectedNodes}/${nodes.length}` : "Nodes"}
                {fwdCount > 0 ? ` · ${fwdCount} fwd` : ""}
              </span>
            </button>
            <NodesStatusPopover
              open={activePopover === "nodes"}
              runtimeStatus={runtimeStatus}
              onClose={onClosePopover}
            />
          </div>
        )}

        {waitingCount > 0 && (
          <button
            type="button"
            className="status-btn status-approval"
            onClick={() => jumpToNextAttentionSession()}
            title={`Jump to next session needing attention (${formatShortcut("nextApproval")})`}
          >
            <span className="dot dot-warn" />
            {waitingCount} need attention
          </button>
        )}
      </div>

      <div className="statusbar-group">
        {focusedSession &&
          (focusedSession.capabilities.forwards ||
            focusedSession.commands.length > 0 ||
            focusedSession.forwards.length > 0) && (
            <div style={{ position: "relative" }}>
              <button
                type="button"
                className={`status-btn ${activePopover === "run" ? "active" : ""}`}
                onClick={() => togglePopover("run")}
                title="Directory commands, SSH port forwards & log tail"
              >
                {focusedSession.capabilities.forwards ? "Forwards & Run" : "Commands"}
              </button>
              <StatusRunPopover
                open={activePopover === "run"}
                session={focusedSession}
                forwardsRevision={forwardsRevision}
                onClose={onClosePopover}
                onRunCommand={(s, cmd) => void runCommand(s, cmd)}
                onTailLog={(s, logPath) => void tailLog(s, logPath)}
              />
            </div>
          )}
        <button
          type="button"
          className="status-btn"
          onClick={() => openSettings("shortcuts")}
          title={`Review Harbor & Terminal Shortcuts (${formatShortcut("settings")})`}
        >
          Shortcuts
        </button>
        <button
          type="button"
          className="status-btn"
          onClick={() => openSettings("appearance")}
          title={`UI Zoom (${formatShortcut("zoomIn")} / ${formatShortcut("zoomOut")} / ${formatShortcut("zoomReset")})`}
        >
          {uiZoom}%
        </button>
      </div>
    </footer>
  );
});
