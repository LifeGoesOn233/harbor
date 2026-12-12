import { Suspense, memo, useCallback, useEffect, useId, useMemo, useState } from "react";
import {
  jumpToNextAttentionSession,
  splitPaneOrLaunchShell,
} from "../../hooks/useGlobalShortcuts";
import { useAppearanceStore } from "../../stores/appearanceStore";
import { useHubStore } from "../../stores/hubStore";
import { useOverlayStore, type ActiveModal } from "../../stores/overlayStore";
import {
  computeSessionStatus,
  getActiveContextSnapshot,
  offlineNodesSetFromKey,
  selectOfflineNodesKey,
  useActiveProject,
  useFocusedSession,
} from "../../stores/workbenchSelectors";
import { GLOBAL_SURFACE_KEY, useWorkbenchStore } from "../../stores/workbenchStore";
import { createRetryableLazy } from "../../utils/retryableLazy";
import { needsAttention } from "../../utils/sessionStatus";
import { focusOrOpenTerminalTab } from "../../utils/workbenchLayout";
import { ChunkErrorBoundary } from "../ChunkErrorBoundary";

export const lazyCommandPalette = createRetryableLazy(() =>
  import("../CommandPalette").then((m) => ({ default: m.CommandPalette })),
);
export const lazyCreateProjectModal = createRetryableLazy(() =>
  import("../CreateProjectModal").then((m) => ({ default: m.CreateProjectModal })),
);
export const lazyNewSessionModal = createRetryableLazy(() =>
  import("../NewSessionModal").then((m) => ({ default: m.NewSessionModal })),
);
export const lazyQuickOpenModal = createRetryableLazy(() =>
  import("../QuickOpenModal").then((m) => ({ default: m.QuickOpenModal })),
);
export const lazySettingsModal = createRetryableLazy(() =>
  import("../SettingsModal").then((m) => ({ default: m.SettingsModal })),
);

function SshHostsDatalist() {
  const health = useHubStore((s) => s.health);
  const sshHosts = useHubStore((s) => s.sshHosts);
  const ensureSshHostsLoaded = useHubStore((s) => s.ensureSshHostsLoaded);

  useEffect(() => {
    if (health) ensureSshHostsLoaded();
  }, [health, ensureSshHostsLoaded]);

  return (
    <datalist id="harbor-ssh-hosts">
      {sshHosts.map((h) => (
        <option key={h.host} value={h.host}>
          {h.host_name ? `${h.user ? `${h.user}@` : ""}${h.host_name}` : h.host}
        </option>
      ))}
    </datalist>
  );
}

function CommandPaletteOverlay({
  attempt,
  onClose,
}: {
  attempt: string;
  onClose: () => void;
}) {
  const projects = useHubStore((s) => s.projects);
  const sessions = useHubStore((s) => s.sessions);
  const wsConnected = useHubStore((s) => s.wsConnected);
  const offlineKey = useHubStore(selectOfflineNodesKey);
  const readResults = useWorkbenchStore((s) => s.readResults);
  const activeSurface = useWorkbenchStore((s) => s.activeSurface);
  const activeProjectId = useWorkbenchStore((s) => s.activeProjectId);
  const setActiveSurface = useWorkbenchStore((s) => s.setActiveSurface);
  const setActiveProjectId = useWorkbenchStore((s) => s.setActiveProjectId);
  const toggleLeftSidebar = useWorkbenchStore((s) => s.toggleLeftSidebar);
  const toggleRightSidebar = useWorkbenchStore((s) => s.toggleRightSidebar);
  const toggleMaximizeStage = useWorkbenchStore((s) => s.toggleMaximizeStage);
  const triggerTerminalSearch = useWorkbenchStore((s) => s.triggerTerminalSearch);
  const updateLayout = useWorkbenchStore((s) => s.updateLayout);
  const togglePreviewStage = useWorkbenchStore((s) => s.togglePreviewStage);

  const openQuickOpen = useOverlayStore((s) => s.openQuickOpen);
  const openSettings = useOverlayStore((s) => s.openSettings);
  const openCreateProject = useOverlayStore((s) => s.openCreateProject);
  const openNewSession = useOverlayStore((s) => s.openNewSession);
  const zoomDelta = useAppearanceStore((s) => s.zoomDelta);
  const zoomReset = useAppearanceStore((s) => s.zoomReset);

  const activeProject = useActiveProject();
  const offlineNodes = useMemo(() => offlineNodesSetFromKey(offlineKey), [offlineKey]);
  const waitingCount = useMemo(
    () =>
      sessions.filter(
        (s) =>
          !s.archived &&
          needsAttention(computeSessionStatus(s, wsConnected, offlineNodes, readResults)),
      ).length,
    [sessions, wsConnected, offlineNodes, readResults],
  );

  const CommandPalette = lazyCommandPalette.getComponent(attempt);
  return (
    <CommandPalette
      open
      projects={projects}
      sessions={sessions}
      waitingApprovalCount={waitingCount}
      activeSurface={activeSurface}
      onClose={onClose}
      onSelectProject={(projectId) => {
        setActiveSurface("project");
        setActiveProjectId(projectId);
        useHubStore.getState().setSpawnError(null);
      }}
      onSelectSession={(projectId, sessionId) => {
        setActiveSurface("project");
        if (projectId !== activeProjectId) {
          setActiveProjectId(projectId);
        }
        updateLayout(
          projectId,
          (prev) => focusOrOpenTerminalTab(prev, sessionId, { preview: false }),
          sessions,
        );
      }}
      onJumpNextApproval={jumpToNextAttentionSession}
      onTriggerTerminalSearch={() => {
        const ctx = getActiveContextSnapshot();
        const targetId =
          ctx.focusedActiveTab?.kind === "terminal"
            ? ctx.focusedActiveTab.sessionId
            : ctx.focusedSession?.id;
        if (targetId) triggerTerminalSearch(targetId);
      }}
      onOpenQuickOpen={() => openQuickOpen("files")}
      onOpenWorkspaceSearch={() => openQuickOpen("text")}
      onToggleMaximizeStage={toggleMaximizeStage}
      onToggleSurface={() =>
        setActiveSurface(activeSurface === "global" ? "project" : "global")
      }
      onOpenAddProject={openCreateProject}
      onOpenNewSession={() => {
        if (activeProject) {
          openNewSession({ projectId: activeProject.id });
        } else {
          openCreateProject();
        }
      }}
      onOpenSettings={() => openSettings("appearance")}
      onToggleLeft={toggleLeftSidebar}
      onTogglePreview={() => {
        const ctx = getActiveContextSnapshot();
        togglePreviewStage(ctx.activeLayoutKey, ctx.focusedSession, sessions);
      }}
      onToggleRight={toggleRightSidebar}
      onToggleSplit={() => {
        const ctx = getActiveContextSnapshot();
        splitPaneOrLaunchShell(ctx.currentLayout.focusedPaneId, "horizontal");
      }}
      onZoomDelta={zoomDelta}
      onZoomReset={zoomReset}
    />
  );
}

function QuickOpenOverlay({
  attempt,
  onClose,
}: {
  attempt: string;
  onClose: () => void;
}) {
  const quickOpenMode = useOverlayStore((s) => s.quickOpenMode);
  const { focusedSession, activeLayoutKey } = useFocusedSession();
  const openPreviewInWorkbench = useWorkbenchStore((s) => s.openPreviewInWorkbench);

  const QuickOpenModal = lazyQuickOpenModal.getComponent(attempt);
  return (
    <QuickOpenModal
      open
      initialMode={quickOpenMode}
      session={focusedSession}
      onClose={onClose}
      onSelectFile={(relPath, lineNumber) => {
        if (focusedSession) {
          const sessions = useHubStore.getState().sessions;
          openPreviewInWorkbench(
            focusedSession.id,
            activeLayoutKey ?? focusedSession.project_id,
            { kind: "file", relPath },
            sessions,
            lineNumber ? { startLine: lineNumber, preview: false } : { preview: false },
          );
        }
      }}
    />
  );
}

function SettingsOverlay({
  attempt,
  onClose,
}: {
  attempt: string;
  onClose: () => void;
}) {
  const settingsInitialTab = useOverlayStore((s) => s.settingsInitialTab);
  const appearance = useAppearanceStore((s) => s.appearance);
  const setAppearance = useAppearanceStore((s) => s.setAppearance);

  const SettingsModal = lazySettingsModal.getComponent(attempt);
  return (
    <SettingsModal
      open
      appearance={appearance}
      initialTab={settingsInitialTab}
      onChange={setAppearance}
      onClose={onClose}
    />
  );
}

function CreateProjectOverlay({
  attempt,
  onClose,
}: {
  attempt: string;
  onClose: () => void;
}) {
  const sshHosts = useHubStore((s) => s.sshHosts);
  const saveSshHost = useHubStore((s) => s.saveSshHost);
  const onProjectCreated = useHubStore((s) => s.onProjectCreated);

  const CreateProjectModal = lazyCreateProjectModal.getComponent(attempt);
  return (
    <>
      <SshHostsDatalist />
      <CreateProjectModal
        open
        sshHosts={sshHosts}
        onSaveSshHost={saveSshHost}
        onCreated={async (created) => {
          onProjectCreated(created);
        }}
        onClose={onClose}
      />
    </>
  );
}

function NewSessionOverlay({
  attempt,
  onClose,
}: {
  attempt: string;
  onClose: () => void;
}) {
  const sessionModalTarget = useOverlayStore((s) => s.sessionModalTarget);
  const projects = useHubStore((s) => s.projects);
  const presets = useHubStore((s) => s.presets);
  const sshHosts = useHubStore((s) => s.sshHosts);
  const saveSshHost = useHubStore((s) => s.saveSshHost);
  const spawnAndActivateSession = useHubStore((s) => s.spawnAndActivateSession);
  const activeProjectId = useWorkbenchStore((s) => s.activeProjectId);
  const activeSurface = useWorkbenchStore((s) => s.activeSurface);
  const activeProject = useActiveProject();
  const { focusedSession } = useFocusedSession();

  const modalProject =
    projects.find((p) => p.id === (sessionModalTarget?.projectId ?? activeProjectId)) ??
    activeProject;

  const NewSessionModal = lazyNewSessionModal.getComponent(attempt);
  return (
    <>
      <SshHostsDatalist />
      <NewSessionModal
        open
        project={modalProject}
        presets={presets}
        sshHosts={sshHosts}
        focusedSession={focusedSession}
        initialNode={sessionModalTarget?.node}
        initialPath={sessionModalTarget?.path}
        onSaveSshHost={saveSshHost}
        onLaunch={async (payload) => {
          await spawnAndActivateSession(
            payload,
            undefined,
            activeSurface === "global" ? { layoutKey: GLOBAL_SURFACE_KEY } : undefined,
          );
        }}
        onClose={onClose}
      />
    </>
  );
}

function ActiveModalHost({ activeModal }: { activeModal: Exclude<ActiveModal, null> }) {
  const instanceId = useId();
  const closeModal = useOverlayStore((s) => s.closeModal);
  const [retrySeq, setRetrySeq] = useState(0);

  const closeActive = useCallback(() => closeModal(activeModal), [closeModal, activeModal]);
  const attemptKey = `${instanceId}::${activeModal}::${retrySeq}`;

  return (
    <ChunkErrorBoundary
      variant="modal"
      title={activeModal}
      resetKey={attemptKey}
      onRetry={() => setRetrySeq((n) => n + 1)}
      onDismiss={() => closeModal()}
    >
      <Suspense fallback={null}>
        {activeModal === "cmdPalette" && (
          <CommandPaletteOverlay attempt={attemptKey} onClose={closeActive} />
        )}
        {activeModal === "quickOpen" && (
          <QuickOpenOverlay attempt={attemptKey} onClose={closeActive} />
        )}
        {activeModal === "settings" && (
          <SettingsOverlay attempt={attemptKey} onClose={closeActive} />
        )}
        {activeModal === "createProject" && (
          <CreateProjectOverlay attempt={attemptKey} onClose={closeActive} />
        )}
        {activeModal === "newSession" && (
          <NewSessionOverlay attempt={attemptKey} onClose={closeActive} />
        )}
      </Suspense>
    </ChunkErrorBoundary>
  );
}

export const AppOverlays = memo(function AppOverlays() {
  const activeModal = useOverlayStore((s) => s.activeModal);
  if (!activeModal) return null;
  return <ActiveModalHost activeModal={activeModal} />;
});
