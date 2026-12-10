import { memo, useCallback, useEffect } from "react";
import type { Project, SessionSummary } from "../../generated";
import {
  jumpToNextAttentionSession,
  splitPaneOrLaunchShell,
} from "../../hooks/useGlobalShortcuts";
import { useAppearanceStore } from "../../stores/appearanceStore";
import { useHubStore } from "../../stores/hubStore";
import { useOverlayStore } from "../../stores/overlayStore";
import { useWorkbenchStore } from "../../stores/workbenchStore";
import { getActiveContextSnapshot } from "../../stores/workbenchSelectors";
import { focusOrOpenTerminalTab } from "../../utils/workbenchLayout";
import { CommandPalette } from "../CommandPalette";
import { CreateProjectModal } from "../CreateProjectModal";
import { NewSessionModal } from "../NewSessionModal";
import { QuickOpenModal } from "../QuickOpenModal";
import { SettingsModal } from "../SettingsModal";

interface AppOverlaysProps {
  activeProject: Project | null;
  focusedSession: SessionSummary | null;
  waitingCount: number;
  readResults: Record<string, string>;
}

export const AppOverlays = memo(function AppOverlays({
  activeProject,
  focusedSession,
  waitingCount,
  readResults,
}: AppOverlaysProps) {
  const activeModal = useOverlayStore((s) => s.activeModal);
  const settingsInitialTab = useOverlayStore((s) => s.settingsInitialTab);
  const quickOpenMode = useOverlayStore((s) => s.quickOpenMode);
  const sessionModalTarget = useOverlayStore((s) => s.sessionModalTarget);
  const closeModal = useOverlayStore((s) => s.closeModal);
  const closeCmdPalette = useCallback(() => closeModal("cmdPalette"), [closeModal]);
  const closeQuickOpen = useCallback(() => closeModal("quickOpen"), [closeModal]);
  const closeSettings = useCallback(() => closeModal("settings"), [closeModal]);
  const closeCreateProject = useCallback(() => closeModal("createProject"), [closeModal]);
  const closeNewSession = useCallback(() => closeModal("newSession"), [closeModal]);
  const openQuickOpen = useOverlayStore((s) => s.openQuickOpen);
  const openSettings = useOverlayStore((s) => s.openSettings);
  const openCreateProject = useOverlayStore((s) => s.openCreateProject);
  const openNewSession = useOverlayStore((s) => s.openNewSession);

  const health = useHubStore((s) => s.health);
  const projects = useHubStore((s) => s.projects);
  const presets = useHubStore((s) => s.presets);
  const sessions = useHubStore((s) => s.sessions);
  const sshHosts = useHubStore((s) => s.sshHosts);
  const ensureSshHostsLoaded = useHubStore((s) => s.ensureSshHostsLoaded);
  const saveSshHost = useHubStore((s) => s.saveSshHost);
  const onProjectCreated = useHubStore((s) => s.onProjectCreated);
  const spawnAndActivateSession = useHubStore((s) => s.spawnAndActivateSession);

  const appearance = useAppearanceStore((s) => s.appearance);
  const setAppearance = useAppearanceStore((s) => s.setAppearance);
  const zoomDelta = useAppearanceStore((s) => s.zoomDelta);
  const zoomReset = useAppearanceStore((s) => s.zoomReset);

  const activeProjectId = useWorkbenchStore((s) => s.activeProjectId);
  const setActiveProjectId = useWorkbenchStore((s) => s.setActiveProjectId);
  const toggleLeftSidebar = useWorkbenchStore((s) => s.toggleLeftSidebar);
  const toggleRightSidebar = useWorkbenchStore((s) => s.toggleRightSidebar);
  const toggleMaximizeStage = useWorkbenchStore((s) => s.toggleMaximizeStage);
  const triggerTerminalSearch = useWorkbenchStore((s) => s.triggerTerminalSearch);
  const updateLayout = useWorkbenchStore((s) => s.updateLayout);
  const openPreviewInWorkbench = useWorkbenchStore((s) => s.openPreviewInWorkbench);
  const togglePreviewStage = useWorkbenchStore((s) => s.togglePreviewStage);

  useEffect(() => {
    if ((activeModal === "createProject" || activeModal === "newSession") && health) {
      ensureSshHostsLoaded();
    }
  }, [activeModal, health, ensureSshHostsLoaded]);

  const modalProject =
    projects.find((p) => p.id === (sessionModalTarget?.projectId ?? activeProjectId)) ??
    activeProject;

  return (
    <>
      <datalist id="harbor-ssh-hosts">
        {sshHosts.map((h) => (
          <option key={h.host} value={h.host}>
            {h.host_name ? `${h.user ? `${h.user}@` : ""}${h.host_name}` : h.host}
          </option>
        ))}
      </datalist>

      <CommandPalette
        open={activeModal === "cmdPalette"}
        projects={projects}
        sessions={sessions}
        waitingApprovalCount={waitingCount}
        onClose={closeCmdPalette}
        onSelectProject={(projectId) => {
          setActiveProjectId(projectId);
          useHubStore.getState().setSpawnError(null);
        }}
        onSelectSession={(projectId, sessionId) => {
          if (projectId !== activeProjectId) {
            setActiveProjectId(projectId);
          }
          updateLayout(
            projectId,
            (prev) => focusOrOpenTerminalTab(prev, sessionId, { preview: false }),
            sessions,
          );
        }}
        onJumpNextApproval={() => jumpToNextAttentionSession(readResults)}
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
          togglePreviewStage(ctx.activeProject?.id ?? null, ctx.focusedSession, sessions);
        }}
        onToggleRight={toggleRightSidebar}
        onToggleSplit={() => {
          const ctx = getActiveContextSnapshot();
          splitPaneOrLaunchShell(ctx.currentLayout.focusedPaneId, "horizontal");
        }}
        onZoomDelta={zoomDelta}
        onZoomReset={zoomReset}
      />

      <QuickOpenModal
        open={activeModal === "quickOpen"}
        initialMode={quickOpenMode}
        session={focusedSession}
        onClose={closeQuickOpen}
        onSelectFile={(relPath, lineNumber) => {
          if (focusedSession) {
            openPreviewInWorkbench(
              focusedSession.id,
              focusedSession.project_id,
              { kind: "file", relPath },
              sessions,
              lineNumber ? { startLine: lineNumber, preview: false } : { preview: false },
            );
          }
        }}
      />

      <SettingsModal
        open={activeModal === "settings"}
        appearance={appearance}
        initialTab={settingsInitialTab}
        onChange={setAppearance}
        onClose={closeSettings}
      />

      <CreateProjectModal
        open={activeModal === "createProject"}
        sshHosts={sshHosts}
        onSaveSshHost={saveSshHost}
        onCreated={async (created) => {
          onProjectCreated(created);
        }}
        onClose={closeCreateProject}
      />

      <NewSessionModal
        open={activeModal === "newSession"}
        project={modalProject}
        presets={presets}
        sshHosts={sshHosts}
        focusedSession={focusedSession}
        initialNode={sessionModalTarget?.node}
        initialPath={sessionModalTarget?.path}
        onSaveSshHost={saveSshHost}
        onLaunch={async (payload) => {
          await spawnAndActivateSession(payload);
        }}
        onClose={closeNewSession}
      />
    </>
  );
});
