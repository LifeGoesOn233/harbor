import {
  FileSearch,
  FolderTree,
  GitBranch,
  Minus,
  PanelLeft,
  PanelRight,
  Plus,
  Search,
  Settings,
  Square,
  X,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  getActiveDaemonProfile,
  getDesktopDaemonStatus,
  getDesktopPlatform,
  getDesktopRuntime,
  getDesktopWindowControls,
  harborApi,
  harborWs,
  onDesktopNotificationClick,
  retryDesktopDaemon,
  sendDesktopNotification,
  selectNotificationHub,
  validateHubHealth,
  type NotificationTarget,
  type DaemonProfile,
} from "./api/client";
import { SessionStatusContext, useReadResults, needsAttention, displayState, isSessionLive } from "./utils/sessionStatus";
import { CommandPalette } from "./components/CommandPalette";
import { CreateProjectModal } from "./components/CreateProjectModal";
import { DaemonSwitcherPopover } from "./components/DaemonSwitcherPopover";
import { LeftSidebar } from "./components/LeftSidebar";
import { NewSessionModal } from "./components/NewSessionModal";
import { NodesStatusPopover } from "./components/NodesStatusPopover";
import type { PreviewTarget } from "./components/PreviewStage";
import { QuickOpenModal, type QuickOpenMode } from "./components/QuickOpenModal";
import { RightSidebar } from "./components/RightSidebar";
import { SettingsModal } from "./components/SettingsModal";
import { StatusRunPopover } from "./components/StatusRunPopover";
import { WorkbenchStage } from "./components/WorkbenchStage";
import type {
  AgentPreset,
  CommandSpec,
  HealthResponse,
  NodeRef,
  Project,
  RuntimeStatusResponse,
  SaveSshHostRequest,
  SessionLocation,
  SessionSummary,
  SshHostEntry,
} from "./generated";
import {
  applyAppearanceToDocument,
  loadAppearanceSettings,
  normalizeAppearance,
  saveAppearanceSettings,
  type AppearanceSettings,
} from "./utils/appearance";
import { formatShortcut, matchGlobalShortcut } from "./utils/shortcuts";
import { mergeMonotonicFacts, mergeSessionSnapshot } from "./utils/sessionSync";
import {
  descriptorsEqual,
  EMPTY_PREVIEW_VIEW,
  EMPTY_SESSION_PREVIEW,
  loadPersistedPreviews,
  MAX_PREVIEW_TABS,
  type PreviewAnnotation,
  type PreviewDescriptor,
  previewDescriptorKey,
  type PreviewTabState,
  previewTargetsEqual,
  savePersistedPreviews,
  type SessionPreviewState,
} from "./utils/previewState";
import {
  activeTabInPane,
  closeAllPreviewTabs,
  closeOtherTabsInPane,
  closeTabInLayout,
  createEmptyLayout,
  findPane,
  focusOrOpenTerminalTab,
  focusPaneAndTab,
  listPanes,
  loadPersistedWorkbenchLayouts,
  moveTab,
  openPreviewTabOptionA,
  openTabAtZone,
  pinTabInLayout,
  pinTerminalTabBySession,
  type DropZone,
  type ProjectWorkbenchLayout,
  previewTabId,
  reconcileLayoutWithSessions,
  savePersistedWorkbenchLayouts,
  type SplitDirection,
  splitPaneWithTab,
  terminalTabId,
  updateSplitRatio,
  type WorkbenchDragPayload,
  type WorkbenchTab,
} from "./utils/workbenchLayout";

export function App() {
  const [activeDaemonProfile, setActiveDaemonProfile] = useState<DaemonProfile>(() =>
    getActiveDaemonProfile(),
  );
  const [notification, setNotification] = useState<NotificationTarget | null>(null);
  useEffect(() => onDesktopNotificationClick(target => {
    if (!target?.projectId) return;
    const hub = selectNotificationHub(target);
    if (!hub) return;
    setActiveDaemonProfile(hub);
    setNotification({ ...target });
  }), []);
  const selectProfile = useCallback((profile: DaemonProfile) => {
    setNotification(null);
    setActiveDaemonProfile(profile);
  }, []);
  const clearNotification = useCallback(() => setNotification(null), []);
  return (
    <HubWorkbench
      key={`${activeDaemonProfile.id}:${activeDaemonProfile.url}`}
      activeDaemonProfile={activeDaemonProfile}
      onSelectProfile={selectProfile}
      notification={notification}
      clearNotification={clearNotification}
    />
  );
}

function HubWorkbench({ activeDaemonProfile, onSelectProfile, notification, clearNotification }: {
  notification: NotificationTarget | null;
  clearNotification: () => void;
  activeDaemonProfile: DaemonProfile;
  onSelectProfile: (profile: DaemonProfile) => void;
}) {
  const storageScope = activeDaemonProfile.id === "default" ? "" : `:${activeDaemonProfile.url}`;
  const [health, setHealth] = useState<HealthResponse | null>(null);
  const [daemonError, setDaemonError] = useState<string | null>(null);
  const [runtimeStatus, setRuntimeStatus] = useState<RuntimeStatusResponse | null>(null);
  const [wsConnected, setWsConnected] = useState(false);
  const [projects, setProjects] = useState<Project[]>([]);
  const [presets, setPresets] = useState<AgentPreset[]>([]);
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [sshHosts, setSshHosts] = useState<SshHostEntry[]>([]);
  const [activeProjectId, setActiveProjectId] = useState<string | null>(null);

  // Three-pane visibility & widths (left, unified workbench center, right)
  const [showLeft, setShowLeft] = useState(true);
  const [showRight, setShowRight] = useState(true);
  const [leftWidth, setLeftWidth] = useState(255);
  const [rightWidth, setRightWidth] = useState(280);
  const [viewportWidth, setViewportWidth] = useState(() =>
    typeof window !== "undefined" ? window.innerWidth : 1440,
  );

  const leftWrapRef = useRef<HTMLDivElement | null>(null);
  const rightWrapRef = useRef<HTMLDivElement | null>(null);

  // Per-project unified workbench split/tab layouts (decoupled from sidebar session list)
  const [workbenchLayouts, setWorkbenchLayouts] = useState<
    Record<string, ProjectWorkbenchLayout>
  >(() => loadPersistedWorkbenchLayouts(storageScope));
  const workbenchLayoutsRef = useRef(workbenchLayouts);
  workbenchLayoutsRef.current = workbenchLayouts;
  const layoutPersistTimerRef = useRef<number | null>(null);
  const lastClosedPreviewRef = useRef<{
    projectId: string;
    sessionId: string;
    descriptor: PreviewDescriptor;
  } | null>(null);
  const [dragPayload, setDragPayload] = useState<WorkbenchDragPayload | null>(null);

  const [spawnError, setSpawnError] = useState<string | null>(null);
  const [forwardsRevision, setForwardsRevision] = useState(0);
  const focusedTerminalIdRef = useRef<string | null>(null);

  // Per-session preview state (file/diff target, open state, scrollTop, selection)
  const [sessionPreviews, setSessionPreviews] = useState<Record<string, SessionPreviewState>>(() =>
    loadPersistedPreviews(storageScope),
  );
  const sessionPreviewsRef = useRef(sessionPreviews);
  sessionPreviewsRef.current = sessionPreviews;
  const previewScrollRef = useRef<Record<string, number>>((() => {
    const initial: Record<string, number> = {};
    for (const [sid, st] of Object.entries(sessionPreviews)) {
      initial[sid] = st.view.scrollTop;
      const activeKey = st.activeTabKey ?? previewDescriptorKey(st.descriptor);
      if (activeKey) {
        initial[`${sid}::${activeKey}`] = st.view.scrollTop;
      }
      for (const tab of st.tabs ?? []) {
        initial[`${sid}::${tab.key}`] = tab.view.scrollTop;
      }
    }
    return initial;
  })());
  const previewReqSeqRef = useRef<Record<string, number>>({});
  const previewPersistTimerRef = useRef<number | null>(null);
  const [scrollToLineReq, setScrollToLineReq] = useState<{ line: number; seq: number } | null>(
    null,
  );
  const scrollToLineSeqRef = useRef(0);
  const [annotationsBySession, setAnnotationsBySession] = useState<
    Record<string, PreviewAnnotation[]>
  >({});

  // Appearance, Command Palette & Desktop Window State
  const [appearance, setAppearance] = useState<AppearanceSettings>(() => loadAppearanceSettings());
  const [showSettings, setShowSettings] = useState(false);
  const [settingsInitialTab, setSettingsInitialTab] = useState<"appearance" | "shortcuts">(
    "appearance",
  );
  const [showCmdPalette, setShowCmdPalette] = useState(false);
  const [showQuickOpen, setShowQuickOpen] = useState(false);
  const [quickOpenMode, setQuickOpenMode] = useState<QuickOpenMode>("files");
  const [rightRequestedTab, setRightRequestedTab] = useState<{
    tab: "files" | "git" | "todo";
    seq: number;
  } | null>(null);
  const [showDaemonPopover, setShowDaemonPopover] = useState(false);
  const closeDaemonPopover = useCallback(() => setShowDaemonPopover(false), []);
  const [showNodesPopover, setShowNodesPopover] = useState(false);
  const [showRunPopover, setShowRunPopover] = useState(false);
  const [winMaximized, setWinMaximized] = useState(false);
  const [stageMaximized, setStageMaximized] = useState(false);
  const preMaximizePanesRef = useRef({ showLeft: true, showRight: true });
  const [searchTrigger, setSearchTrigger] = useState<{ sessionId: string; seq: number } | null>(
    null,
  );

  const [showAddModal, setShowAddModal] = useState(false);
  const [showSessionModal, setShowSessionModal] = useState(false);
  const [sessionModalTarget, setSessionModalTarget] = useState<{
    projectId: string;
    node?: NodeRef;
    path?: string;
  } | null>(null);

  const sessionsRef = useRef(sessions);
  sessionsRef.current = sessions;

  const schedulePersistLayouts = useCallback(() => {
    if (layoutPersistTimerRef.current !== null) {
      window.clearTimeout(layoutPersistTimerRef.current);
    }
    layoutPersistTimerRef.current = window.setTimeout(() => {
      layoutPersistTimerRef.current = null;
      savePersistedWorkbenchLayouts(workbenchLayoutsRef.current, storageScope);
    }, 250);
  }, [storageScope]);

  useEffect(() => {
    const flushOnUnload = () => {
      savePersistedPreviews(sessionPreviewsRef.current, previewScrollRef.current, storageScope);
      savePersistedWorkbenchLayouts(workbenchLayoutsRef.current, storageScope);
    };
    const clearDrag = () => setDragPayload(null);
    window.addEventListener("beforeunload", flushOnUnload);
    window.addEventListener("dragend", clearDrag);
    window.addEventListener("drop", clearDrag);
    return () => {
      window.removeEventListener("beforeunload", flushOnUnload);
      window.removeEventListener("dragend", clearDrag);
      window.removeEventListener("drop", clearDrag);
      flushOnUnload();
    };
  }, [storageScope]);

  const updateProjectLayout = useCallback(
    (projectId: string, updater: (prev: ProjectWorkbenchLayout) => ProjectWorkbenchLayout) => {
      setWorkbenchLayouts((prev) => {
        const base = prev[projectId] ?? createEmptyLayout();
        const activeProjSessions = sessionsRef.current.filter(
          (s) => s.project_id === projectId && !s.archived,
        );
        const reconciled = reconcileLayoutWithSessions(base, activeProjSessions);
        const updated = updater(reconciled);
        const next = { ...prev, [projectId]: updated };
        workbenchLayoutsRef.current = next;
        return next;
      });
      schedulePersistLayouts();
    },
    [schedulePersistLayouts],
  );

  const projectsReqRef = useRef(0);
  const refreshProjects = useCallback(async () => {
    const hub = getActiveDaemonProfile();
    const reqId = ++projectsReqRef.current;
    const ps = await harborApi.listProjects();
    if (hub !== getActiveDaemonProfile() || reqId < projectsReqRef.current) return;
    setProjects(ps);
    setActiveProjectId((curr) => {
      if (curr && ps.some((p) => p.id === curr && !p.archived)) return curr;
      return ps.find((p) => !p.archived)?.id ?? null;
    });
  }, []);

  const snapshotRequest = useRef(0);
  const fullSnapshotApplied = useRef(0);
  const scopedSnapshotApplied = useRef<Record<string, number>>({});
  const refreshSessionList = useCallback(async (projectId?: string) => {
    const hub = getActiveDaemonProfile();
    const scope = projectId?.trim() || undefined;
    const request = ++snapshotRequest.current;
    const initial = new Map(sessionsRef.current.map((s) => [s.id, s.facts.generation]));
    const snapshot = await harborApi.listSessions(scope);
    if (hub !== getActiveDaemonProfile()) return;
    if (scope) {
      if (request < fullSnapshotApplied.current || request < (scopedSnapshotApplied.current[scope] ?? 0)) {
        return;
      }
      scopedSnapshotApplied.current[scope] = request;
    } else {
      if (request < fullSnapshotApplied.current) return;
      fullSnapshotApplied.current = request;
    }
    setSessions((current) =>
      mergeSessionSnapshot({
        current,
        snapshot,
        scope,
        request,
        initialGenerations: initial,
        scopedWatermarks: scopedSnapshotApplied.current,
      }),
    );
  }, []);

  const sshHostsLoadedRef = useRef(false);
  const refreshSshHosts = useCallback(async () => {
    const hub = getActiveDaemonProfile();
    try {
      const hosts = await harborApi.listSshHosts();
      if (hub === getActiveDaemonProfile()) {
        sshHostsLoadedRef.current = true;
        setSshHosts(hosts);
      }
    } catch {
      // ignore transient errors
    }
  }, []);

  const hadSyncedRef = useRef(false);
  const hadDisconnectRef = useRef(false);
  const fullSyncInFlightRef = useRef<Promise<void> | null>(null);
  const fullSyncPendingRef = useRef(false);
  const runtimeStatusReqRef = useRef(0);
  const wsProtocolErrorRef = useRef<string | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const refreshData = useCallback(async (opts?: { force?: boolean }) => {
    if (fullSyncInFlightRef.current) {
      if (opts?.force) {
        fullSyncPendingRef.current = true;
      }
      return fullSyncInFlightRef.current;
    }
    const hub = getActiveDaemonProfile();
    const endpointLabel = hub.url || (typeof window !== "undefined" ? window.location.origin : "default Hub");
    const runPass = async () => {
      try {
        const h = await harborApi.health();
        if (!mountedRef.current || hub !== getActiveDaemonProfile()) return;
        const checked = validateHubHealth(h, endpointLabel);
        if (!checked.ok) {
          setHealth(null);
          setRuntimeStatus(null);
          setDaemonError(checked.message);
          harborWs.disconnect(true);
          return;
        }
        wsProtocolErrorRef.current = null;
        setHealth(checked.health);
        setDaemonError(null);
        // Mark synced before waiting on Hello so initial WS ready does not trigger a duplicate pass.
        hadSyncedRef.current = true;
        const wsReady = await harborWs.waitForReady(2000);
        if (!mountedRef.current || hub !== getActiveDaemonProfile()) return;
        if (wsProtocolErrorRef.current) {
          return;
        }
        // If HTTP snapshots are about to run before WS finished subscribing, queue a catch-up resync once Hello arrives.
        if (!wsReady && !harborWs.isConnected()) {
          hadDisconnectRef.current = true;
        }

        const projectsReqId = ++projectsReqRef.current;
        const rtReqId = ++runtimeStatusReqRef.current;
        const [ps, prs, , rt] = await Promise.all([
          harborApi.listProjects(),
          harborApi.listPresets(),
          refreshSessionList(),
          harborApi.runtimeStatus().catch(() => null),
        ]);
        if (!mountedRef.current || hub !== getActiveDaemonProfile()) return;
        if (projectsReqId >= projectsReqRef.current) {
          setProjects(ps);
          setActiveProjectId((curr) => {
            if (curr && ps.some((p) => p.id === curr && !p.archived)) return curr;
            return ps.find((p) => !p.archived)?.id ?? null;
          });
        }
        setPresets(prs);
        if (rtReqId >= runtimeStatusReqRef.current) {
          setRuntimeStatus(rt);
        }
        setForwardsRevision((r) => r + 1);
      } catch (err) {
        if (!mountedRef.current || hub !== getActiveDaemonProfile()) return;
        setHealth(null);
        setRuntimeStatus(null);
        harborWs.disconnect();
        let message = err instanceof Error && err.message ? err.message : `Unable to reach Harbor Hub at ${endpointLabel}`;
        if (hub.id === "default") {
          const desktopStatus = await getDesktopDaemonStatus();
          if (!mountedRef.current || hub !== getActiveDaemonProfile()) return;
          if (desktopStatus && !desktopStatus.ok && desktopStatus.message) {
            message = desktopStatus.message;
          }
        }
        setDaemonError(message);
      }
    };

    const task = (async () => {
      do {
        fullSyncPendingRef.current = false;
        await runPass();
      } while (
        fullSyncPendingRef.current &&
        mountedRef.current &&
        hub === getActiveDaemonProfile()
      );
    })();
    fullSyncInFlightRef.current = task;
    try {
      await task;
    } finally {
      if (fullSyncInFlightRef.current === task) {
        fullSyncInFlightRef.current = null;
      }
    }
  }, [refreshSessionList]);

  const handleRetryConnection = useCallback(async () => {
    const hub = getActiveDaemonProfile();
    if (hub.id === "default") {
      const restarted = await retryDesktopDaemon();
      if (restarted && !restarted.ok && restarted.message) {
        setDaemonError(restarted.message);
        return;
      }
    }
    await refreshData({ force: true });
  }, [refreshData]);

  const refreshSessions = useCallback(async (projectId?: string) => {
    try {
      await refreshSessionList(projectId);
    } catch {
      // ignore transient errors
    }
  }, [refreshSessionList]);

  const refreshRuntimeStatus = useCallback(async () => {
    const hub = getActiveDaemonProfile();
    const rtReqId = ++runtimeStatusReqRef.current;
    try {
      const rt = await harborApi.runtimeStatus();
      if (mountedRef.current && hub === getActiveDaemonProfile() && rtReqId >= runtimeStatusReqRef.current) {
        setRuntimeStatus(rt);
      }
    } catch {
      // ignore transient errors
    }
  }, []);

  useEffect(() => {
    void refreshData();
    const unsubProtoErr = harborWs.onProtocolError((message) => {
      wsProtocolErrorRef.current = message;
      setHealth(null);
      setRuntimeStatus(null);
      setDaemonError(message);
    });
    const unsubStatus = harborWs.onStatus((connected) => {
      setWsConnected(connected);
      if (!connected) {
        if (hadSyncedRef.current) hadDisconnectRef.current = true;
      } else if (hadDisconnectRef.current) {
        hadDisconnectRef.current = false;
        void refreshData({ force: true });
      }
    });
    const unsubControl = harborWs.onControl((evt) => {
      if (evt.type === "hello") {
        return;
      } else if (evt.type === "resync_required") {
        void refreshData({ force: true });
      } else if (evt.type === "projects_changed") {
        void refreshProjects().catch(() => {});
      } else if (evt.type === "sessions_changed") {
        void refreshSessions(evt.project_id || undefined);
        void refreshRuntimeStatus();
      } else if (evt.type === "nodes_changed") {
        void refreshRuntimeStatus();
      } else if (evt.type === "session_state_changed") {
        if (evt.facts.process !== "running") void refreshRuntimeStatus();
        setSessions((prev) =>
          prev.map((s) =>
            s.id === evt.session_id
              ? (evt.facts.generation === s.facts.generation && evt.facts.seq < s.facts.seq
                ? s : { ...s, facts: evt.facts })
              : s,
          ),
        );
      } else if (evt.type === "session_title_changed") {
        setSessions((prev) =>
          prev.map((s) => (s.id === evt.session_id ? { ...s, title: evt.title } : s)),
        );
      } else if (evt.type === "port_forwards_changed") {
        setForwardsRevision((r) => r + 1);
        void refreshRuntimeStatus();
      } else if (evt.type === "session_notification") {
        if (!document.hasFocus() || evt.session_id !== focusedTerminalIdRef.current) {
          const source = getActiveDaemonProfile();
          sendDesktopNotification({
            hubId: source.id,
            hubUrl: source.url,
            title: evt.title,
            body: evt.body,
            projectId: evt.project_id,
            sessionId: evt.session_id,
          });
        }
      }
    });
    return () => {
      unsubProtoErr();
      unsubStatus();
      unsubControl();
    };
  }, [refreshData, refreshProjects, refreshRuntimeStatus, refreshSessions]);

  useEffect(() => {
    if ((showAddModal || showSessionModal) && health && !sshHostsLoadedRef.current) {
      void refreshSshHosts();
    }
  }, [showAddModal, showSessionModal, health, refreshSshHosts]);

  useEffect(() => {
    const projectId = notification?.projectId;
    if (!projectId || !projects.some(p => p.id === projectId && !p.archived)) return;
    const sessionId = notification.sessionId;
    if (sessionId && !sessions.some(s => s.id === sessionId && s.project_id === projectId && !s.archived)) return;
    setActiveProjectId(projectId);
    if (sessionId) {
      updateProjectLayout(projectId, prev => focusOrOpenTerminalTab(prev, sessionId, { preview: false }));
    }
    clearNotification();
  }, [notification, projects, sessions, updateProjectLayout, clearNotification]);

  useEffect(() => {
    const onWindowResize = () => setViewportWidth(window.innerWidth);
    window.addEventListener("resize", onWindowResize);
    return () => window.removeEventListener("resize", onWindowResize);
  }, []);

  useEffect(() => {
    saveAppearanceSettings(appearance);
    applyAppearanceToDocument(appearance);
  }, [appearance]);

  useEffect(() => {
    const wc = getDesktopWindowControls();
    if (!wc) return;
    void wc.isMaximized().then(setWinMaximized).catch(() => {});
    return wc.onMaximizedChange(setWinMaximized);
  }, []);

  const activeProject =
    projects.find((p) => p.id === activeProjectId && !p.archived) ??
    projects.find((p) => !p.archived) ??
    null;

  const activeProjectSessions = useMemo(
    () =>
      activeProject
        ? sessions.filter((s) => s.project_id === activeProject.id && !s.archived)
        : [],
    [activeProject, sessions],
  );

  const currentLayout = useMemo(() => {
    if (!activeProject) return createEmptyLayout();
    const base = workbenchLayouts[activeProject.id] ?? createEmptyLayout();
    return reconcileLayoutWithSessions(base, activeProjectSessions);
  }, [activeProject, workbenchLayouts, activeProjectSessions]);

  const layoutPanes = useMemo(() => listPanes(currentLayout.root), [currentLayout.root]);
  const focusedPane =
    layoutPanes.find((p) => p.id === currentLayout.focusedPaneId) ?? layoutPanes[0] ?? null;
  const focusedActiveTab = activeTabInPane(focusedPane);

  const focusedTerminalTabSession =
    focusedActiveTab?.kind === "terminal"
      ? (activeProjectSessions.find((s) => s.id === focusedActiveTab.sessionId) ?? null)
      : null;
  // The paste target may outlive its tab; suppress notifications only for the terminal being viewed.
  focusedTerminalIdRef.current = focusedTerminalTabSession?.id ?? null;
  const offlineNodes = useMemo(() => new Set(runtimeStatus?.nodes?.filter(n => !n.connected).map(n => n.endpoint)), [runtimeStatus]);
  const isOffline = useCallback((s: SessionSummary) => {
    if (!wsConnected) return true;
    if (s.node.kind !== "remote_daemon") return false;
    const endpoint = s.node.endpoint.replace(/\/+$/, "");
    return offlineNodes.has(endpoint.includes("://") ? endpoint : `http://${endpoint}`);
  }, [wsConnected, offlineNodes]);
  const readResults = useReadResults(activeDaemonProfile.url, focusedTerminalTabSession && !isOffline(focusedTerminalTabSession) ? focusedTerminalTabSession : null);
  const statusFor = useCallback((s: SessionSummary) => isOffline(s) ? "offline" : displayState(s, readResults), [isOffline, readResults]);
  const lastFocusedTerminal = currentLayout.lastFocusedSessionId
    ? (activeProjectSessions.find((s) => s.id === currentLayout.lastFocusedSessionId) ?? null)
    : null;

  const focusedSession =
    focusedTerminalTabSession ??
    (focusedActiveTab?.sessionId
      ? (activeProjectSessions.find((s) => s.id === focusedActiveTab.sessionId) ?? null)
      : null) ??
    lastFocusedTerminal ??
    activeProjectSessions[0] ??
    null;

  const pasteTargetSession =
    (focusedTerminalTabSession && isSessionLive(focusedTerminalTabSession)
      ? focusedTerminalTabSession
      : null) ??
    (lastFocusedTerminal && isSessionLive(lastFocusedTerminal)
      ? lastFocusedTerminal
      : null) ??
    (focusedSession && isSessionLive(focusedSession)
      ? focusedSession
      : null) ??
    activeProjectSessions.find((s) => isSessionLive(s)) ??
    null;

  const effectivePasteSessionId = pasteTargetSession?.id ?? null;

  const activePreviewFilePath = useMemo(() => {
    if (focusedActiveTab?.kind === "preview" && focusedActiveTab.descriptor.kind === "file") {
      return focusedActiveTab.descriptor.relPath;
    }
    for (const p of layoutPanes) {
      const act = activeTabInPane(p);
      if (act?.kind === "preview" && act.descriptor.kind === "file") {
        return act.descriptor.relPath;
      }
    }
    return null;
  }, [focusedActiveTab, layoutPanes]);

  const schedulePersistPreviews = useCallback(() => {
    if (previewPersistTimerRef.current !== null) {
      window.clearTimeout(previewPersistTimerRef.current);
    }
    previewPersistTimerRef.current = window.setTimeout(() => {
      previewPersistTimerRef.current = null;
      savePersistedPreviews(sessionPreviewsRef.current, previewScrollRef.current, storageScope);
    }, 250);
  }, [storageScope]);

  useEffect(() => {
    return () => {
      if (previewPersistTimerRef.current !== null) {
        window.clearTimeout(previewPersistTimerRef.current);
      }
      if (layoutPersistTimerRef.current !== null) {
        window.clearTimeout(layoutPersistTimerRef.current);
      }
    };
  }, []);

  const updateSessionPreview = useCallback(
    (key: string, updater: (prev: SessionPreviewState) => SessionPreviewState) => {
      setSessionPreviews((prev) => {
        const current = prev[key] ?? EMPTY_SESSION_PREVIEW;
        const nextEntry = updater(current);
        const next = { ...prev, [key]: nextEntry };
        sessionPreviewsRef.current = next;
        return next;
      });
      schedulePersistPreviews();
    },
    [schedulePersistPreviews],
  );

  const loadPreviewForSession = useCallback(
    async (
      sessionId: string,
      descriptor: PreviewDescriptor,
      opts?: { open?: boolean; silent?: boolean; resetView?: boolean },
    ) => {
      const reqSeq = (previewReqSeqRef.current[sessionId] ?? 0) + 1;
      previewReqSeqRef.current[sessionId] = reqSeq;
      const tabKey = previewDescriptorKey(descriptor);

      if (opts?.resetView) {
        previewScrollRef.current[sessionId] = 0;
        if (tabKey) {
          previewScrollRef.current[`${sessionId}::${tabKey}`] = 0;
        }
      }

      if (opts?.open || opts?.resetView || !opts?.silent) {
        updateSessionPreview(sessionId, (prev) => {
          const prevTabs = prev.tabs ?? [];
          const existingTab = tabKey ? prevTabs.find((t) => t.key === tabKey) : undefined;
          const matchesTop = descriptorsEqual(prev.descriptor, descriptor);
          const nextView = opts?.resetView
            ? { ...EMPTY_PREVIEW_VIEW }
            : (existingTab?.view ?? (matchesTop ? prev.view : { ...EMPTY_PREVIEW_VIEW }));
          const nextTarget =
            existingTab?.target ?? (matchesTop ? prev.target : null);
          const nextLoading = opts?.silent
            ? (existingTab?.loading ?? (matchesTop ? prev.loading : false))
            : !nextTarget || !opts?.silent;
          const nextError = opts?.silent
            ? (existingTab?.error ?? (matchesTop ? prev.error : null))
            : null;
          const nextTab: PreviewTabState | null = tabKey
            ? {
                key: tabKey,
                descriptor,
                target: nextTarget,
                loading: opts?.silent ? (existingTab?.loading ?? false) : !nextTarget,
                error: nextError,
                view: nextView,
              }
            : null;
          const mergedTabs = nextTab
            ? existingTab
              ? prevTabs.map((t) => (t.key === tabKey ? nextTab : t))
              : [...prevTabs, nextTab].slice(-MAX_PREVIEW_TABS)
            : prevTabs;
          return {
            ...prev,
            open: opts?.open ? true : prev.open,
            descriptor,
            target: nextTarget,
            loading: nextTarget ? Boolean(!opts?.silent && !existingTab) : nextLoading,
            error: nextError,
            view: nextView,
            tabs: mergedTabs,
            activeTabKey: tabKey,
          };
        });
      }

      try {
        let nextTarget: PreviewTarget;
        if (descriptor.kind === "file") {
          nextTarget = {
            kind: "file",
            data: await harborApi.readSessionFile(sessionId, descriptor.relPath),
          };
        } else {
          try {
            const structured = await harborApi.getSessionGitStructuredDiff(
              sessionId,
              descriptor.repoRelPath,
              {
                file: descriptor.filePath,
                staged: descriptor.staged,
                commit: descriptor.commit,
              },
            );
            nextTarget = {
              kind: "diff",
              data: {
                repo_rel_path: descriptor.repoRelPath,
                file_path: descriptor.filePath ?? null,
                staged: descriptor.staged,
                commit: descriptor.commit ?? null,
                diff: "",
              },
              structured,
            };
          } catch {
            nextTarget = descriptor.commit
              ? {
                  kind: "diff",
                  data: await harborApi.getSessionGitCommitDiff(
                    sessionId,
                    descriptor.repoRelPath,
                    descriptor.commit,
                  ),
                }
              : {
                  kind: "diff",
                  data: await harborApi.getSessionGitDiff(
                    sessionId,
                    descriptor.repoRelPath,
                    descriptor.filePath,
                    descriptor.staged,
                  ),
                };
          }
        }

        if (previewReqSeqRef.current[sessionId] !== reqSeq) return;

        updateSessionPreview(sessionId, (prev) => {
          const prevTabs = prev.tabs ?? [];
          const isCurrent =
            (tabKey && prev.activeTabKey === tabKey) ||
            descriptorsEqual(prev.descriptor, descriptor);
          const updatedTabs = tabKey
            ? prevTabs.some((t) => t.key === tabKey)
              ? prevTabs.map((t) => {
                  if (t.key !== tabKey) return t;
                  if (opts?.silent && previewTargetsEqual(t.target, nextTarget)) {
                    return { ...t, loading: false, error: null };
                  }
                  return { ...t, target: nextTarget, loading: false, error: null };
                })
              : [
                  ...prevTabs,
                  {
                    key: tabKey,
                    descriptor,
                    target: nextTarget,
                    loading: false,
                    error: null,
                    view: isCurrent ? prev.view : { ...EMPTY_PREVIEW_VIEW },
                  },
                ].slice(-MAX_PREVIEW_TABS)
            : prevTabs;

          if (!isCurrent) {
            return { ...prev, tabs: updatedTabs };
          }
          if (opts?.silent && previewTargetsEqual(prev.target, nextTarget)) {
            return {
              ...prev,
              open: opts.open ? true : prev.open,
              descriptor,
              loading: false,
              error: null,
              tabs: updatedTabs,
              activeTabKey: tabKey ?? prev.activeTabKey,
            };
          }
          return {
            ...prev,
            open: opts?.open ? true : prev.open,
            target: nextTarget,
            descriptor,
            loading: false,
            error: null,
            tabs: updatedTabs,
            activeTabKey: tabKey ?? prev.activeTabKey,
          };
        });
      } catch (err) {
        if (previewReqSeqRef.current[sessionId] !== reqSeq) return;
        const message = err instanceof Error ? err.message : String(err);
        updateSessionPreview(sessionId, (prev) => {
          const prevTabs = prev.tabs ?? [];
          const existingTab = tabKey ? prevTabs.find((t) => t.key === tabKey) : undefined;
          const isCurrent =
            (tabKey && prev.activeTabKey === tabKey) ||
            descriptorsEqual(prev.descriptor, descriptor);
          if (opts?.silent && (existingTab?.target || prev.target)) {
            return prev;
          }
          const updatedTabs = tabKey
            ? prevTabs.map((t) =>
                t.key === tabKey ? { ...t, target: null, loading: false, error: message } : t,
              )
            : prevTabs;
          if (!isCurrent) {
            return { ...prev, tabs: updatedTabs };
          }
          return {
            ...prev,
            open: opts?.open ? true : prev.open,
            target: null,
            loading: false,
            error: message,
            tabs: updatedTabs,
          };
        });
      }
    },
    [updateSessionPreview],
  );

  const handlePreviewFileSaved = useCallback(
    (sessionId: string, relPath: string, nextContent: string, newSize: number) => {
      const tabKey = previewDescriptorKey({ kind: "file", relPath });
      const nextTarget: PreviewTarget = {
        kind: "file",
        data: {
          rel_path: relPath,
          size: newSize,
          is_binary: false,
          truncated: false,
          content: nextContent,
        },
      };
      updateSessionPreview(sessionId, (prev) => {
        const prevTabs = prev.tabs ?? [];
        const nextTabs = prevTabs.map((t) =>
          t.key === tabKey ? { ...t, target: nextTarget, error: null } : t,
        );
        const matchesTop =
          prev.descriptor?.kind === "file" && prev.descriptor.relPath === relPath;
        return {
          ...prev,
          target: matchesTop ? nextTarget : prev.target,
          tabs: nextTabs,
        };
      });
    },
    [updateSessionPreview],
  );

  useEffect(() => {
    for (const pane of layoutPanes) {
      const act = activeTabInPane(pane);
      if (act?.kind !== "preview") continue;
      const entry = sessionPreviewsRef.current[act.sessionId];
      const tabState = entry?.tabs?.find((t) => t.key === act.previewKey);
      if (!tabState?.target && !tabState?.loading && !tabState?.error) {
        void loadPreviewForSession(act.sessionId, act.descriptor, {
          open: true,
          silent: false,
          resetView: false,
        });
      }
    }
  }, [layoutPanes, loadPreviewForSession]);

  const handleSelectProject = (id: string) => {
    setActiveProjectId(id);
    setSpawnError(null);
  };

  const handleTogglePinProject = async (project: Project) => {
    try {
      await harborApi.updateProject(project.id, { name: null, pinned: !project.pinned });
      await refreshProjects();
    } catch {
      // handled on next refresh
    }
  };

  const handleArchiveProject = async (projectId: string, archived: boolean) => {
    try {
      await harborApi.updateProject(projectId, { archived });
      if (archived && activeProjectId === projectId) {
        const nextProj = projects.find((p) => p.id !== projectId && !p.archived) ?? null;
        setActiveProjectId(nextProj?.id ?? null);
      } else if (!archived) {
        setActiveProjectId(projectId);
      }
      await refreshProjects();
    } catch {
      // handled on next refresh
    }
  };

  const handleRenameProject = async (projectId: string, name: string) => {
    try {
      const updated = await harborApi.updateProject(projectId, { name, pinned: null });
      setProjects((prev) => prev.map((p) => (p.id === updated.id ? { ...p, name: updated.name } : p)));
    } catch {
      // handled on next refresh
    }
  };

  const handleReorderProjects = async (
    orderedIds: string[],
    pinSync?: { id: string; pinned: boolean },
  ) => {
    setProjects((prev) => {
      const byId = new Map(prev.map((p) => [p.id, p]));
      const next: Project[] = [];
      for (const id of orderedIds) {
        const proj = byId.get(id);
        if (proj) {
          next.push(pinSync && proj.id === pinSync.id ? { ...proj, pinned: pinSync.pinned } : proj);
          byId.delete(id);
        }
      }
      for (const rem of byId.values()) {
        next.push(rem);
      }
      return next;
    });
    try {
      if (pinSync) {
        await harborApi.updateProject(pinSync.id, { name: null, pinned: pinSync.pinned });
      }
      await harborApi.reorderProjects(orderedIds);
    } catch {
      await refreshProjects().catch(() => {});
    }
  };

  const handleRenameSession = async (sessionId: string, title: string) => {
    try {
      const updated = await harborApi.updateSession(sessionId, { title });
      setSessions((prev) => prev.map((s) => (s.id === updated.id ? { ...s, title: updated.title } : s)));
    } catch {
      // handled on next refresh
    }
  };

  const handleDeleteProject = async (id: string) => {
    try {
      const orphanedSessionIds = sessions
        .filter((s) => s.project_id === id)
        .map((s) => s.id);
      await harborApi.deleteProject(id);
      if (orphanedSessionIds.length > 0) {
        setSessionPreviews((prev) => {
          const next = { ...prev };
          for (const sid of orphanedSessionIds) {
            delete next[sid];
            delete previewScrollRef.current[sid];
            delete previewReqSeqRef.current[sid];
          }
          sessionPreviewsRef.current = next;
          return next;
        });
        schedulePersistPreviews();
      }
      setProjects((prev) => prev.filter((p) => p.id !== id));
      setSessions((prev) => prev.filter((s) => s.project_id !== id));
    } catch {
      // handled on next refresh
    }
  };

  const openNewSessionModal = (projectId: string, presetNode?: NodeRef, presetPath?: string) => {
    const proj = projects.find((p) => p.id === projectId) ?? activeProject;
    if (!proj) return;
    if (proj.id !== activeProjectId) {
      setActiveProjectId(proj.id);
    }
    setSessionModalTarget({ projectId: proj.id, node: presetNode, path: presetPath });
    setShowSessionModal(true);
  };

  const spawnAndActivateSession = async (
    payload: Parameters<typeof harborApi.createSession>[0],
    splitTarget?: { paneId: string; direction: SplitDirection },
  ) => {
    setSpawnError(null);
    const created = await harborApi.createSession(payload);
    scopedSnapshotApplied.current[created.project_id] = ++snapshotRequest.current;
    const nextSessions = [...sessionsRef.current.filter((s) => s.id !== created.id), created];
    sessionsRef.current = nextSessions;
    setSessions(nextSessions);
    setActiveProjectId(created.project_id);
    updateProjectLayout(created.project_id, (prev) => {
      if (splitTarget) {
        return splitPaneWithTab(prev, splitTarget.paneId, splitTarget.direction, {
          id: terminalTabId(created.id),
          kind: "terminal",
          sessionId: created.id,
        }).layout;
      }
      return focusOrOpenTerminalTab(prev, created.id, { preview: false });
    });
    void refreshRuntimeStatus();
    return created;
  };

  const handleLaunchPresetAtLocation = async (
    preset: AgentPreset,
    loc: SessionLocation,
    cwdRel?: string,
  ) => {
    if (!activeProject) return;
    try {
      await spawnAndActivateSession({
        project_id: activeProject.id,
        node: loc.node,
        forward_ssh_host: loc.node.kind === "remote_daemon" ? (loc.forward_ssh_host ?? "") : "",
        root_path: loc.root_path,
        preset_id: preset.id,
        command: null,
        args: null,
        cwd_rel: cwdRel && cwdRel !== "." ? cwdRel : null,
        title: null,
        commands: loc.commands,
        forwards: loc.forwards,
        cols: 120,
        rows: 36,
      });
    } catch (err) {
      setSpawnError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleLaunchShellInSession = async (
    base: SessionSummary,
    cwdRel?: string,
    splitTarget?: { paneId: string; direction: SplitDirection },
  ) => {
    try {
      await spawnAndActivateSession(
        {
          project_id: base.project_id,
          node: base.node,
          forward_ssh_host:
            base.node.kind === "remote_daemon" ? (base.forward_ssh_host ?? "") : "",
          root_path: base.root_path,
          preset_id: "shell",
          command: null,
          args: null,
          cwd_rel: cwdRel && cwdRel !== "." ? cwdRel : null,
          title:
            base.node.kind === "ssh"
              ? `SSH · ${base.node.ssh_host}`
              : base.node.kind === "remote_daemon"
                ? `Node Shell`
                : null,
          commands: base.commands,
          forwards: base.forwards,
          cols: 120,
          rows: 36,
        },
        splitTarget,
      );
    } catch (err) {
      setSpawnError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleRunCommand = async (base: SessionSummary, cmd: CommandSpec) => {
    try {
      const shellCmd = processShellWrapper(cmd.cmd);
      await spawnAndActivateSession({
        project_id: base.project_id,
        node: base.node,
        forward_ssh_host:
          base.node.kind === "remote_daemon" ? (base.forward_ssh_host ?? "") : "",
        root_path: base.root_path,
        preset_id: null,
        command: shellCmd.command,
        args: shellCmd.args,
        cwd_rel: null,
        title: cmd.name,
        commands: base.commands,
        forwards: base.forwards,
        cols: 120,
        rows: 36,
      });
    } catch (err) {
      setSpawnError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleTailLog = async (base: SessionSummary, logPath: string) => {
    const clean = logPath.trim();
    if (!clean) return;
    const quoted = `'${clean.replaceAll("'", "'\\''")}'`;
    await handleRunCommand(base, {
      name: `tail: ${clean.split("/").pop() || clean}`,
      cmd: `tail -n 100 -f ${quoted}`,
    });
  };

  const handleSaveSshHost = async (payload: SaveSshHostRequest): Promise<SshHostEntry> => {
    const saved = await harborApi.saveSshHost(payload);
    const hosts = await harborApi.listSshHosts();
    setSshHosts(hosts);
    return saved;
  };

  const handleStopSession = async (id: string) => {
    try {
      const stopped = await harborApi.stopSession(id);
      setSessions((prev) =>
        prev.map((s) =>
          s.id === id ? { ...stopped, facts: mergeMonotonicFacts(s.facts, stopped.facts) } : s,
        ),
      );
    } catch (err) {
      setSpawnError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleRestartSession = async (session: SessionSummary, resume = false) => {
    try {
      const restarted = await harborApi.restartSession(session.id, resume);
      setSessions((prev) =>
        prev.map((s) =>
          s.id === restarted.id
            ? { ...restarted, facts: mergeMonotonicFacts(s.facts, restarted.facts) }
            : s,
        ),
      );
      setActiveProjectId(restarted.project_id);
      updateProjectLayout(restarted.project_id, (prev) =>
        focusOrOpenTerminalTab(prev, restarted.id, { preview: false }),
      );
    } catch (err) {
      setSpawnError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleDeleteSession = async (id: string) => {
    try {
      const deletedProjectId = sessionsRef.current.find((s) => s.id === id)?.project_id;
      await harborApi.deleteSession(id);
      if (deletedProjectId) {
        scopedSnapshotApplied.current[deletedProjectId] = ++snapshotRequest.current;
      }
      const nextSessions = sessionsRef.current.filter((s) => s.id !== id);
      sessionsRef.current = nextSessions;
      setSessions(nextSessions);
      setSessionPreviews((prev) => {
        if (!(id in prev)) return prev;
        const next = { ...prev };
        delete next[id];
        sessionPreviewsRef.current = next;
        return next;
      });
      delete previewScrollRef.current[id];
      delete previewReqSeqRef.current[id];
      schedulePersistPreviews();
      setWorkbenchLayouts((prev) => {
        const next: Record<string, ProjectWorkbenchLayout> = {};
        for (const [pid, layout] of Object.entries(prev)) {
          const projSess = nextSessions.filter((s) => s.project_id === pid && !s.archived);
          next[pid] = reconcileLayoutWithSessions(layout, projSess);
        }
        workbenchLayoutsRef.current = next;
        return next;
      });
      schedulePersistLayouts();
    } catch {
      // ignore
    }
  };

  const handleArchiveSession = async (id: string, archived: boolean) => {
    try {
      const updated = await harborApi.updateSession(id, { archived });
      const nextSessions = sessionsRef.current.map((s) =>
        s.id === id ? { ...updated, facts: mergeMonotonicFacts(s.facts, updated.facts) } : s,
      );
      sessionsRef.current = nextSessions;
      setSessions(nextSessions);
      if (archived) {
        setWorkbenchLayouts((prev) => {
          const next: Record<string, ProjectWorkbenchLayout> = {};
          for (const [pid, layout] of Object.entries(prev)) {
            const projSess = nextSessions.filter((s) => s.project_id === pid && !s.archived);
            next[pid] = reconcileLayoutWithSessions(layout, projSess);
          }
          workbenchLayoutsRef.current = next;
          return next;
        });
        schedulePersistLayouts();
      }
    } catch (err) {
      setSpawnError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleSplitPane = useCallback(
    (paneId: string, direction: SplitDirection) => {
      if (!activeProject) return;
      const base = currentLayout;
      const res = splitPaneWithTab(base, paneId, direction);
      if (!res.needsNewShell) {
        updateProjectLayout(activeProject.id, (prev) =>
          splitPaneWithTab(prev, paneId, direction).layout,
        );
        return;
      }
      const pane = findPane(base.root, paneId);
      const paneAct = activeTabInPane(pane);
      const baseSession =
        (paneAct?.sessionId && activeProjectSessions.find((s) => s.id === paneAct.sessionId)) ||
        focusedSession;
      if (baseSession) {
        void handleLaunchShellInSession(baseSession, undefined, { paneId, direction });
      } else {
        openNewSessionModal(activeProject.id);
      }
    },
    [activeProject, activeProjectSessions, currentLayout, focusedSession, updateProjectLayout],
  );

  const handleToggleSplit = useCallback(() => {
    handleSplitPane(currentLayout.focusedPaneId, "horizontal");
  }, [currentLayout.focusedPaneId, handleSplitPane]);

  const handleToggleMaximizeStage = useCallback(() => {
    setStageMaximized((curr) => {
      if (!curr) {
        preMaximizePanesRef.current = { showLeft, showRight };
        setShowLeft(false);
        setShowRight(false);
        return true;
      }
      const prev = preMaximizePanesRef.current;
      setShowLeft(prev.showLeft);
      setShowRight(prev.showRight);
      return false;
    });
  }, [showLeft, showRight]);

  const handleTriggerTerminalSearch = useCallback(
    (explicitSessionId?: string) => {
      const targetId =
        explicitSessionId ??
        (focusedActiveTab?.kind === "terminal" ? focusedActiveTab.sessionId : focusedSession?.id);
      if (!targetId) return;
      setSearchTrigger((prev) => ({
        sessionId: targetId,
        seq: (prev?.seq ?? 0) + 1,
      }));
    },
    [focusedActiveTab, focusedSession?.id],
  );

  const waitingSessions = sessions.filter((s) => needsAttention(statusFor(s)) && !s.archived);

  const handleJumpNextApproval = useCallback(() => {
    const waiting = sessions.filter((s) => needsAttention(statusFor(s)) && !s.archived);
    if (waiting.length === 0) return;
    const currIdx = waiting.findIndex((s) => s.id === focusedSession?.id);
    const target = waiting[(currIdx + 1) % waiting.length];
    setActiveProjectId(target.project_id);
    updateProjectLayout(target.project_id, (prev) =>
      focusOrOpenTerminalTab(prev, target.id, { preview: false }),
    );
  }, [sessions, statusFor, focusedSession?.id, updateProjectLayout]);

  const toggleLeftSidebar = useCallback(() => {
    setStageMaximized(false);
    setShowLeft((v) => !v);
  }, []);

  const openPreviewInWorkbench = useCallback(
    (
      sessionId: string,
      projectId: string,
      desc: PreviewDescriptor,
      opts?: { resetView?: boolean; startLine?: number; endLine?: number | null; preview?: boolean },
    ) => {
      const tabKey = previewDescriptorKey(desc);
      if (!tabKey) return;
      setStageMaximized(false);
      const tab: Extract<WorkbenchTab, { kind: "preview" }> = {
        id: previewTabId(sessionId, tabKey),
        kind: "preview",
        sessionId,
        previewKey: tabKey,
        descriptor: desc,
        ...(opts?.preview ? { isPreview: true } : {}),
      };
      updateProjectLayout(projectId, (prev) => openPreviewTabOptionA(prev, tab));

      const existing = sessionPreviewsRef.current[sessionId];
      const existingTab = existing?.tabs?.find((t) => t.key === tabKey);
      const isSame = Boolean(existingTab) || descriptorsEqual(existing?.descriptor ?? null, desc);
      const hasTarget = Boolean(
        existingTab?.target || (descriptorsEqual(existing?.descriptor ?? null, desc) && existing?.target),
      );
      const startLine = opts?.startLine;
      const endLine = opts?.endLine ?? null;

      void loadPreviewForSession(sessionId, desc, {
        open: true,
        silent: isSame && hasTarget,
        resetView: opts?.resetView ?? !isSame,
      }).then(() => {
        if (startLine) {
          updateSessionPreview(sessionId, (prev) => {
            const nextView = {
              ...prev.view,
              selStart: startLine,
              selEnd: endLine,
              visibleLines: Math.max(prev.view.visibleLines, startLine + 200),
              markdownView: "source" as const,
              htmlView: "source" as const,
              jsonView: "source" as const,
              svgView: "source" as const,
            };
            const prevTabs = prev.tabs ?? [];
            return {
              ...prev,
              open: true,
              view: nextView,
              tabs: prevTabs.map((t) => (t.key === tabKey ? { ...t, view: nextView } : t)),
            };
          });
          scrollToLineSeqRef.current += 1;
          setScrollToLineReq({ line: startLine, seq: scrollToLineSeqRef.current });
        }
      });
    },
    [loadPreviewForSession, updateProjectLayout, updateSessionPreview],
  );

  const handleDropPayloadOnPane = useCallback(
    (
      payload: WorkbenchDragPayload,
      targetPaneId: string,
      zone: DropZone,
      insertBeforeTabId?: string,
    ) => {
      if (!activeProject) return;
      if (payload.kind === "tab") {
        updateProjectLayout(activeProject.id, (prev) =>
          moveTab(prev, payload.fromPaneId, payload.tabId, targetPaneId, zone, insertBeforeTabId),
        );
        return;
      }
      if (payload.kind === "session") {
        const sess = sessionsRef.current.find((s) => s.id === payload.sessionId);
        if (!sess || sess.project_id !== activeProject.id) return;
        const tab: WorkbenchTab = {
          id: terminalTabId(payload.sessionId),
          kind: "terminal",
          sessionId: payload.sessionId,
        };
        updateProjectLayout(activeProject.id, (prev) =>
          openTabAtZone(prev, tab, targetPaneId, zone, insertBeforeTabId),
        );
        return;
      }
      if (payload.kind === "file") {
        const sess = sessionsRef.current.find((s) => s.id === payload.sessionId);
        if (!sess || sess.project_id !== activeProject.id) return;
        const desc: PreviewDescriptor = { kind: "file", relPath: payload.relPath };
        const tabKey = previewDescriptorKey(desc);
        if (!tabKey) return;
        const tab: WorkbenchTab = {
          id: previewTabId(payload.sessionId, tabKey),
          kind: "preview",
          sessionId: payload.sessionId,
          previewKey: tabKey,
          descriptor: desc,
        };
        updateProjectLayout(activeProject.id, (prev) =>
          openTabAtZone(prev, tab, targetPaneId, zone, insertBeforeTabId),
        );
        void loadPreviewForSession(payload.sessionId, desc, {
          open: true,
          silent: false,
          resetView: false,
        });
        return;
      }
      if (payload.kind === "diff") {
        const sess = sessionsRef.current.find((s) => s.id === payload.sessionId);
        if (!sess || sess.project_id !== activeProject.id) return;
        const desc: PreviewDescriptor = {
          kind: "diff",
          repoRelPath: payload.repoRelPath,
          filePath: payload.filePath,
          staged: payload.staged,
          commit: payload.commit,
        };
        const tabKey = previewDescriptorKey(desc);
        if (!tabKey) return;
        const tab: WorkbenchTab = {
          id: previewTabId(payload.sessionId, tabKey),
          kind: "preview",
          sessionId: payload.sessionId,
          previewKey: tabKey,
          descriptor: desc,
        };
        updateProjectLayout(activeProject.id, (prev) =>
          openTabAtZone(prev, tab, targetPaneId, zone, insertBeforeTabId),
        );
        void loadPreviewForSession(payload.sessionId, desc, {
          open: true,
          silent: false,
          resetView: false,
        });
      }
    },
    [activeProject, loadPreviewForSession, updateProjectLayout],
  );

  const togglePreviewStage = useCallback(() => {
    if (!activeProject) return;
    const openPreviewTabs = layoutPanes.flatMap((p) =>
      p.tabs.filter((t): t is Extract<WorkbenchTab, { kind: "preview" }> => t.kind === "preview"),
    );
    if (openPreviewTabs.length > 0) {
      const preferred =
        (focusedActiveTab?.kind === "preview" ? focusedActiveTab : null) ?? openPreviewTabs[0];
      lastClosedPreviewRef.current = {
        projectId: activeProject.id,
        sessionId: preferred.sessionId,
        descriptor: preferred.descriptor,
      };
      updateProjectLayout(activeProject.id, closeAllPreviewTabs);
      return;
    }
    const remembered =
      lastClosedPreviewRef.current && lastClosedPreviewRef.current.projectId === activeProject.id
        ? lastClosedPreviewRef.current
        : null;
    if (remembered) {
      openPreviewInWorkbench(remembered.sessionId, activeProject.id, remembered.descriptor, {
        resetView: false,
        preview: false,
      });
      return;
    }
    if (focusedSession) {
      const sp = sessionPreviewsRef.current[focusedSession.id];
      const desc = sp?.tabs?.[sp.tabs.length - 1]?.descriptor ?? sp?.descriptor ?? null;
      if (desc) {
        openPreviewInWorkbench(focusedSession.id, activeProject.id, desc, {
          resetView: false,
          preview: false,
        });
      }
    }
  }, [
    activeProject,
    layoutPanes,
    focusedActiveTab,
    focusedSession,
    updateProjectLayout,
    openPreviewInWorkbench,
  ]);

  const toggleRightSidebar = useCallback(() => {
    setStageMaximized(false);
    setShowRight((v) => !v);
  }, []);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const shortcut = matchGlobalShortcut(e);
      if (!shortcut) return;

      switch (shortcut) {
        case "commandPalette":
          e.preventDefault();
          setShowQuickOpen(false);
          setShowCmdPalette((v) => !v);
          break;
        case "quickOpen":
          e.preventDefault();
          setShowCmdPalette(false);
          setQuickOpenMode("files");
          setShowQuickOpen(true);
          break;
        case "workspaceSearch":
          e.preventDefault();
          setShowCmdPalette(false);
          setQuickOpenMode("text");
          setShowQuickOpen(true);
          break;
        case "terminalSearch":
          if (
            !showCmdPalette &&
            !showQuickOpen &&
            !showSettings &&
            !showAddModal &&
            !showSessionModal &&
            focusedSession
          ) {
            e.preventDefault();
            handleTriggerTerminalSearch();
          }
          break;
        case "maximizeStage":
          e.preventDefault();
          handleToggleMaximizeStage();
          break;
        case "nextApproval":
          e.preventDefault();
          handleJumpNextApproval();
          break;
        case "settings":
          e.preventDefault();
          setSettingsInitialTab("appearance");
          setShowSettings((v) => !v);
          break;
        case "zoomIn":
          e.preventDefault();
          setAppearance((prev) =>
            normalizeAppearance({ ...prev, uiZoom: Math.min(150, prev.uiZoom + 10) }),
          );
          break;
        case "zoomOut":
          e.preventDefault();
          setAppearance((prev) =>
            normalizeAppearance({ ...prev, uiZoom: Math.max(80, prev.uiZoom - 10) }),
          );
          break;
        case "zoomReset":
          e.preventDefault();
          setAppearance((prev) => normalizeAppearance({ ...prev, uiZoom: 100 }));
          break;
        case "toggleLeftSidebar":
          e.preventDefault();
          toggleLeftSidebar();
          break;
        case "toggleRightSidebar":
          e.preventDefault();
          toggleRightSidebar();
          break;
        case "togglePreviewStage":
          e.preventDefault();
          togglePreviewStage();
          break;
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    handleJumpNextApproval,
    handleToggleMaximizeStage,
    handleTriggerTerminalSearch,
    toggleLeftSidebar,
    togglePreviewStage,
    toggleRightSidebar,
    showCmdPalette,
    showQuickOpen,
    showSettings,
    showAddModal,
    showSessionModal,
    focusedSession,
  ]);

  const handleSelectFile = (relPath: string, opts?: { pin?: boolean }) => {
    if (!focusedSession) return;
    openPreviewInWorkbench(
      focusedSession.id,
      focusedSession.project_id,
      { kind: "file", relPath },
      { preview: !opts?.pin },
    );
  };

  const handleSelectDiff = (
    repoRelPath: string,
    filePath?: string,
    staged = false,
    opts?: { pin?: boolean },
  ) => {
    if (!focusedSession) return;
    openPreviewInWorkbench(
      focusedSession.id,
      focusedSession.project_id,
      { kind: "diff", repoRelPath, filePath, staged },
      { preview: !opts?.pin },
    );
  };

  const handleSelectCommitDiff = (
    repoRelPath: string,
    commitHash: string,
    opts?: { pin?: boolean },
  ) => {
    if (!focusedSession) return;
    openPreviewInWorkbench(
      focusedSession.id,
      focusedSession.project_id,
      { kind: "diff", repoRelPath, staged: false, commit: commitHash },
      { preview: !opts?.pin },
    );
  };

  const handleOpenFileFromLink = useCallback(
    (
      sessionId: string,
      relPath: string,
      opts?: { startLine?: number; endLine?: number; pin?: boolean },
    ) => {
      const targetSess =
        sessionsRef.current.find((s) => s.id === sessionId) ?? focusedSession;
      if (!targetSess) return;
      openPreviewInWorkbench(
        sessionId,
        targetSess.project_id,
        { kind: "file", relPath },
        {
          startLine: opts?.startLine,
          endLine: opts?.endLine ?? null,
          preview: !opts?.pin,
        },
      );
    },
    [focusedSession, openPreviewInWorkbench],
  );

  const handleSendToTui = async (text: string, targetSessionId?: string) => {
    const sid = targetSessionId ?? effectivePasteSessionId;
    if (!sid) throw new Error("No running session selected");
    await harborApi.pasteSession(sid, { text, submit: false });
    if (activeProject) {
      updateProjectLayout(activeProject.id, (prev) => pinTerminalTabBySession(prev, sid));
    }
  };

  const sendFromSidebar = (text: string) => {
    void handleSendToTui(text).catch((err) => setSpawnError(`Paste failed: ${String(err)}`));
  };

  const startResize = (
    wrapRef: React.RefObject<HTMLDivElement | null>,
    setter: React.Dispatch<React.SetStateAction<number>>,
    initial: number,
    sign: 1 | -1,
    min: number,
    max: number,
  ) => {
    return (e: React.MouseEvent<HTMLDivElement>) => {
      e.preventDefault();
      const resizerEl = e.currentTarget;
      const startX = e.clientX;
      const startWidth = wrapRef.current?.offsetWidth ?? initial;
      let latestWidth = startWidth;

      const otherSideWidths =
        (wrapRef !== leftWrapRef && showLeft
          ? (leftWrapRef.current?.offsetWidth ?? leftWidth)
          : 0) +
        (wrapRef !== rightWrapRef && showRight
          ? (rightWrapRef.current?.offsetWidth ?? rightWidth)
          : 0);
      const resizerCount = (showLeft ? 1 : 0) + (showRight ? 1 : 0);
      const viewportLimit = Math.max(
        min,
        window.innerWidth - 320 - 46 - 12 - otherSideWidths - resizerCount * 6,
      );
      const effectiveMax = Math.min(max, viewportLimit);

      resizerEl.classList.add("dragging");
      const prevSelect = document.body.style.userSelect;
      const prevCursor = document.body.style.cursor;
      document.body.style.userSelect = "none";
      document.body.style.cursor = "col-resize";

      const onMove = (ev: MouseEvent) => {
        const delta = (ev.clientX - startX) * sign;
        latestWidth = Math.max(min, Math.min(effectiveMax, startWidth + delta));
        if (wrapRef.current) {
          wrapRef.current.style.width = `${latestWidth}px`;
        }
      };

      const onUp = () => {
        window.removeEventListener("mousemove", onMove);
        window.removeEventListener("mouseup", onUp);
        resizerEl.classList.remove("dragging");
        document.body.style.userSelect = prevSelect;
        document.body.style.cursor = prevCursor;
        setter(latestWidth);
      };

      window.addEventListener("mousemove", onMove);
      window.addEventListener("mouseup", onUp);
    };
  };

  const rawLeft = showLeft ? leftWidth : 0;
  const rawRight = showRight ? rightWidth : 0;
  const resizerAllowance = ((showLeft ? 1 : 0) + (showRight ? 1 : 0)) * 6;
  const railAndGutterAllowance = 46 + 12; // 40px activity rail + 6px gap + 12px outer padding
  const maxSideBudget = Math.max(
    240,
    viewportWidth - 320 - railAndGutterAllowance - resizerAllowance,
  );
  const totalSide = rawLeft + rawRight;
  const scale = totalSide > maxSideBudget ? maxSideBudget / totalSide : 1;

  const displayLeftWidth = Math.round(rawLeft * scale);
  const displayRightWidth = Math.round(rawRight * scale);

  const windowControls = getDesktopWindowControls();
  const isElectron = getDesktopRuntime() === "electron";
  const isMacDesktop = isElectron && getDesktopPlatform() === "darwin";

  const modalProject =
    projects.find((p) => p.id === (sessionModalTarget?.projectId ?? activeProjectId)) ??
    activeProject;

  return (
    <SessionStatusContext.Provider value={statusFor}>
    <div className="harbor-shell">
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
            {activeProject ? (
              <>
                <span className="breadcrumb-name">{activeProject.name}</span>
                {focusedSession ? (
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
                  <span className="tag">{activeProjectSessions.length} sessions</span>
                )}
              </>
            ) : (
              <span>No project selected</span>
            )}
          </div>
        </div>

        <button
          type="button"
          className="cmd-trigger"
          onClick={() => setShowCmdPalette(true)}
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

      {daemonError && (
        <div className="hub-error-banner" role="alert" data-testid="hub-connection-error">
          <span className="dot dot-err" />
          <span className="hub-error-message">{daemonError}</span>
          <div className="hub-error-actions">
            <button
              type="button"
              className="mini-btn primary"
              onClick={() => void handleRetryConnection()}
            >
              Retry
            </button>
            <button
              type="button"
              className="mini-btn"
              onClick={() => setShowDaemonPopover(true)}
            >
              Switch Hub
            </button>
          </div>
        </div>
      )}

      <div className="panes">
        <nav className="activity-rail" aria-label="Workspace Rail">
          <button
            type="button"
            className={`rail-btn ${showLeft ? "active" : ""}`}
            onClick={toggleLeftSidebar}
            aria-label="Toggle Projects and Sessions sidebar"
            title={
              formatShortcut("toggleLeftSidebar")
                ? `Projects & Sessions (${formatShortcut("toggleLeftSidebar")})`
                : "Projects & Sessions"
            }
          >
            <FolderTree size={16} />
          </button>
          <button
            type="button"
            className={`rail-btn ${showCmdPalette ? "active" : ""}`}
            onClick={() => setShowCmdPalette(true)}
            aria-label="Open Command Palette"
            title={`Command Palette (${formatShortcut("commandPalette")})`}
          >
            <Search size={16} />
          </button>
          <button
            type="button"
            className={`rail-btn ${showQuickOpen ? "active" : ""}`}
            onClick={() => {
              setQuickOpenMode("files");
              setShowQuickOpen(true);
            }}
            aria-label="Quick Open Files and Search"
            title={`Quick Open & Search (${formatShortcut("quickOpen")})`}
          >
            <FileSearch size={16} />
          </button>
          <button
            type="button"
            className={`rail-btn ${showRight && rightRequestedTab?.tab === "git" ? "active" : ""}`}
            onClick={() => {
              setStageMaximized(false);
              setShowRight(true);
              setRightRequestedTab({ tab: "git", seq: Date.now() });
            }}
            aria-label="Inspect Git Changes"
            title="Inspect Git Changes"
          >
            <GitBranch size={16} />
          </button>
          <button
            type="button"
            className="rail-btn"
            onClick={() => {
              if (activeProject) {
                openNewSessionModal(activeProject.id);
              } else {
                setShowAddModal(true);
              }
            }}
            aria-label={activeProject ? `Quick New Session in ${activeProject.name}` : "Quick Create Project"}
            title={activeProject ? `Quick New Session in ${activeProject.name}` : "Quick Create Project"}
          >
            <Plus size={16} />
          </button>
          <div className="rail-spacer" />
          <button
            type="button"
            className={`rail-btn ${showSettings ? "active" : ""}`}
            onClick={() => {
              setSettingsInitialTab("appearance");
              setShowSettings(true);
            }}
            aria-label="Appearance, Font and Shortcuts Settings"
            title={`Appearance, Font & Shortcuts (${formatShortcut("settings")})`}
          >
            <Settings size={16} />
          </button>
        </nav>
        {showLeft && (
          <>
            <div
              ref={leftWrapRef}
              style={{
                width: displayLeftWidth,
                maxWidth: "30vw",
                flexShrink: 0,
                display: "flex",
                overflow: "hidden",
              }}
            >
              <LeftSidebar
                hubUrl={activeDaemonProfile.url || window.location.origin}
                projects={projects}
                sessions={sessions}
                activeProjectId={activeProjectId}
                activeSessionId={focusedSession?.id ?? null}
                onSelectProject={handleSelectProject}
                onTogglePinProject={(p) => void handleTogglePinProject(p)}
                onIconSaved={updated => setProjects(prev => prev.map(p => p.id === updated.id ? { ...p, icon_revision: updated.icon_revision } : p))}
                onRenameProject={(pid, name) => void handleRenameProject(pid, name)}
                onArchiveProject={(pid, archived) => void handleArchiveProject(pid, archived)}
                onReorderProjects={(orderedIds, pinSync) =>
                  void handleReorderProjects(orderedIds, pinSync)
                }
                onDeleteProject={(id) => void handleDeleteProject(id)}
                onSelectSession={(projectId, sessionId) => {
                  if (projectId !== activeProjectId) {
                    setActiveProjectId(projectId);
                  }
                  updateProjectLayout(projectId, (prev) =>
                    focusOrOpenTerminalTab(prev, sessionId, { preview: true }),
                  );
                }}
                onPinSession={(projectId, sessionId) => {
                  if (projectId !== activeProjectId) {
                    setActiveProjectId(projectId);
                  }
                  updateProjectLayout(projectId, (prev) =>
                    focusOrOpenTerminalTab(prev, sessionId, { preview: false }),
                  );
                }}
                onRenameSession={(sid, title) => void handleRenameSession(sid, title)}
                onArchiveSession={(sid, archived) => void handleArchiveSession(sid, archived)}
                onRestartSession={(s) => void handleRestartSession(s, false)}
                onDeleteSession={(id) => void handleDeleteSession(id)}
                onOpenAddProjectModal={() => setShowAddModal(true)}
                onOpenNewSessionModal={openNewSessionModal}
                onDragStartSession={(sid) => setDragPayload({ kind: "session", sessionId: sid })}
                onDragEndWorkbench={() => setDragPayload(null)}
              />
            </div>
            <div
              className="resizer"
              onMouseDown={startResize(leftWrapRef, setLeftWidth, leftWidth, 1, 190, 420)}
            />
          </>
        )}

        <WorkbenchStage
          project={activeProject}
          sessions={activeProjectSessions}
          allSessions={sessions}
          layout={currentLayout}
          focusedSession={focusedSession}
          effectivePasteSessionId={effectivePasteSessionId}
          stageMaximized={stageMaximized}
          searchTrigger={searchTrigger}
          appearance={appearance}
          presets={presets}
          spawnError={spawnError}
          sessionPreviews={sessionPreviews}
          previewScrollMap={previewScrollRef.current}
          scrollToLineReq={scrollToLineReq}
          annotationsBySession={annotationsBySession}
          dragPayload={dragPayload}
          onDragStartTab={(fromPaneId, tabId) =>
            setDragPayload({ kind: "tab", fromPaneId, tabId })
          }
          onDragEnd={() => setDragPayload(null)}
          onDropPayloadOnPane={handleDropPayloadOnPane}
          onFocusPane={(paneId, tabId) => {
            if (!activeProject) return;
            updateProjectLayout(activeProject.id, (prev) =>
              focusPaneAndTab(prev, paneId, tabId),
            );
          }}
          onPinTab={(paneId, tabId) => {
            if (!activeProject) return;
            updateProjectLayout(activeProject.id, (prev) => pinTabInLayout(prev, paneId, tabId));
          }}
          onPinSessionTab={(sessionId) => {
            if (!activeProject) return;
            updateProjectLayout(activeProject.id, (prev) =>
              pinTerminalTabBySession(prev, sessionId),
            );
          }}
          onSplitPane={handleSplitPane}
          onCloseTab={(paneId, tab) => {
            if (!activeProject) return;
            if (tab.kind === "preview") {
              lastClosedPreviewRef.current = {
                projectId: activeProject.id,
                sessionId: tab.sessionId,
                descriptor: tab.descriptor,
              };
            }
            updateProjectLayout(activeProject.id, (prev) =>
              closeTabInLayout(prev, paneId, tab.id),
            );
          }}
          onCloseOtherTabs={(paneId, tabId) => {
            if (!activeProject) return;
            updateProjectLayout(activeProject.id, (prev) =>
              closeOtherTabsInPane(prev, paneId, tabId),
            );
          }}
          onUpdateSplitRatio={(splitId, ratio) => {
            if (!activeProject) return;
            updateProjectLayout(activeProject.id, (prev) =>
              updateSplitRatio(prev, splitId, ratio),
            );
          }}
          onToggleMaximizeStage={handleToggleMaximizeStage}
          onTriggerTerminalSearch={handleTriggerTerminalSearch}
          onRenameSession={(sid, title) => void handleRenameSession(sid, title)}
          onArchiveSession={(sid, archived) => void handleArchiveSession(sid, archived)}
          onStopSession={(id) => void handleStopSession(id)}
          onRestartSession={(s, resume) => void handleRestartSession(s, Boolean(resume))}
          onDeleteSession={(id) => void handleDeleteSession(id)}
          onLaunchPresetAtLocation={(preset, loc, cwdRel) =>
            void handleLaunchPresetAtLocation(preset, loc, cwdRel)
          }
          onLaunchShellInSession={(s, cwdRel) => void handleLaunchShellInSession(s, cwdRel)}
          onOpenNewSessionModal={(pid) => openNewSessionModal(pid)}
          onOpenAddProjectModal={() => setShowAddModal(true)}
          onOpenFileLink={(s, relPath, opts) => handleOpenFileFromLink(s.id, relPath, opts)}
          onPreviewFileSaved={(sid, relPath, nextContent, newSize) =>
            handlePreviewFileSaved(sid, relPath, nextContent, newSize)
          }
          onAddAnnotation={(sessionKey, ann) =>
            setAnnotationsBySession((prev) => ({
              ...prev,
              [sessionKey]: [...(prev[sessionKey] ?? []), ann],
            }))
          }
          onRemoveAnnotation={(sessionKey, id) =>
            setAnnotationsBySession((prev) => ({
              ...prev,
              [sessionKey]: (prev[sessionKey] ?? []).filter((a) => a.id !== id),
            }))
          }
          onUpdatePreviewViewMeta={(sid, previewKey, patch) =>
            updateSessionPreview(sid, (prev) => {
              const nextTabs = (prev.tabs ?? []).map((t) =>
                t.key === previewKey ? { ...t, view: { ...t.view, ...patch } } : t,
              );
              const activeKey = prev.activeTabKey ?? previewDescriptorKey(prev.descriptor);
              return {
                ...prev,
                view: activeKey === previewKey ? { ...prev.view, ...patch } : prev.view,
                tabs: nextTabs,
              };
            })
          }
          onPreviewScrollChange={(sid, previewKey, scrollTop) => {
            const scrollKey = `${sid}::${previewKey}`;
            previewScrollRef.current[scrollKey] = scrollTop;
            previewScrollRef.current[sid] = scrollTop;
            schedulePersistPreviews();
          }}
          onToggleDiffStaged={(sid, repoRelPath, filePath, staged) => {
            const targetSess = sessionsRef.current.find((s) => s.id === sid) ?? focusedSession;
            if (!targetSess) return;
            openPreviewInWorkbench(
              targetSess.id,
              targetSess.project_id,
              {
                kind: "diff",
                repoRelPath,
                filePath,
                staged,
              },
              { preview: true },
            );
          }}
          onSendToTui={handleSendToTui}
          onSendToSession={(sessionId, text) => handleSendToTui(text, sessionId)}
        />

        {showRight && (
          <>
            <div
              className="resizer"
              onMouseDown={startResize(rightWrapRef, setRightWidth, rightWidth, -1, 220, 480)}
            />
            <div
              ref={rightWrapRef}
              style={{
                width: displayRightWidth,
                maxWidth: "30vw",
                flexShrink: 0,
                display: "flex",
                overflow: "hidden",
              }}
            >
              <RightSidebar
                session={focusedSession}
                activeFilePath={activePreviewFilePath}
                requestedTab={rightRequestedTab}
                onOpenNewSession={() => {
                  if (activeProject) {
                    openNewSessionModal(activeProject.id);
                  } else {
                    setShowAddModal(true);
                  }
                }}
                onSelectFile={(relPath, opts) => {
                  if (opts?.startLine && focusedSession) {
                    handleOpenFileFromLink(focusedSession.id, relPath, opts);
                  } else {
                    handleSelectFile(relPath, { pin: opts?.pin });
                  }
                }}
                onSelectDiff={(repo, file, staged, opts) =>
                  void handleSelectDiff(repo, file, staged, opts)
                }
                onSelectCommitDiff={(repo, commit, opts) =>
                  void handleSelectCommitDiff(repo, commit, opts)
                }
                onQuickPasteRef={(relPath) => sendFromSidebar(`@${relPath} `)}
                onSendToTui={sendFromSidebar}
                onDragStartFile={(sid, relPath) =>
                  setDragPayload({ kind: "file", sessionId: sid, relPath })
                }
                onDragStartDiff={(sid, repoRelPath, filePath, staged = false) =>
                  setDragPayload({ kind: "diff", sessionId: sid, repoRelPath, filePath, staged })
                }
                onDragEndWorkbench={() => setDragPayload(null)}
              />
            </div>
          </>
        )}
      </div>

      <footer className="statusbar">
        <div className="statusbar-group">
          <div style={{ position: "relative" }}>
            <button
              type="button"
              className={`daemon-pill daemon-pill-btn ${showDaemonPopover ? "active" : ""}`}
              data-testid="daemon-pill-btn"
              onClick={() => {
                setShowNodesPopover(false);
                setShowRunPopover(false);
                setShowDaemonPopover((v) => !v);
              }}
              title={`Switch or inspect Harbor Daemon (${harborApi.baseUrl || window.location.origin})`}
            >
              <span className={`dot ${health && wsConnected ? "dot-ok" : "dot-err"}`} />
              {activeDaemonProfile.id === "default"
                ? health
                  ? `daemon v${health.version}`
                  : "daemon offline"
                : `${activeDaemonProfile.name}${health ? ` v${health.version}` : " · offline"}`}
            </button>
            <DaemonSwitcherPopover
              open={showDaemonPopover}
              activeProfile={activeDaemonProfile}
              health={health}
              errorMessage={daemonError}
              wsConnected={wsConnected}
              onSelectProfile={onSelectProfile}
              onReconnect={() => void handleRetryConnection()}
              onClose={closeDaemonPopover}
            />
          </div>

          {(() => {
            const activeCount = sessions.filter((s) => !s.archived).length;
            const liveCount = sessions.filter(
              (s) => !s.archived && !isOffline(s) && isSessionLive(s),
            ).length;
            return (
              <span
                className="status-metric"
                data-testid="status-session-counts"
                title={`${liveCount} live / ${activeCount} total active sessions`}
              >
                {liveCount}/{activeCount} live
              </span>
            );
          })()}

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
              {(() => {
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
                return (
                  <button
                    type="button"
                    className={`status-btn ${showNodesPopover ? "active" : ""}`}
                    data-testid="nodes-status-btn"
                    style={{ display: "inline-flex", alignItems: "center", gap: 5 }}
                    onClick={() => {
                      setShowDaemonPopover(false);
                      setShowRunPopover(false);
                      setShowNodesPopover((v) => !v);
                    }}
                    title="Inspect remote Harbor Node connections & active SSH tunnels"
                  >
                    {dotCls && <span className={`dot ${dotCls}`} />}
                    <span>
                      {nodes.length > 0 ? `nodes ${connectedNodes}/${nodes.length}` : "Nodes"}
                      {fwdCount > 0 ? ` · ${fwdCount} fwd` : ""}
                    </span>
                  </button>
                );
              })()}
              <NodesStatusPopover
                open={showNodesPopover}
                runtimeStatus={runtimeStatus}
                onClose={() => setShowNodesPopover(false)}
              />
            </div>
          )}

          {waitingSessions.length > 0 && (
            <button
              type="button"
              className="status-btn status-approval"
              onClick={handleJumpNextApproval}
              title={`Jump to next session needing attention (${formatShortcut("nextApproval")})`}
            >
              <span className="dot dot-warn" />
              {waitingSessions.length} need attention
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
                  className={`status-btn ${showRunPopover ? "active" : ""}`}
                  onClick={() => {
                    setShowDaemonPopover(false);
                    setShowNodesPopover(false);
                    setShowRunPopover((v) => !v);
                  }}
                  title="Directory commands, SSH port forwards & log tail"
                >
                  {focusedSession.capabilities.forwards ? "Forwards & Run" : "Commands"}
                </button>
                <StatusRunPopover
                  open={showRunPopover}
                  session={focusedSession}
                  forwardsRevision={forwardsRevision}
                  onClose={() => setShowRunPopover(false)}
                  onRunCommand={(s, cmd) => void handleRunCommand(s, cmd)}
                  onTailLog={(s, logPath) => void handleTailLog(s, logPath)}
                />
              </div>
            )}
          <button
            type="button"
            className="status-btn"
            onClick={() => {
              setSettingsInitialTab("shortcuts");
              setShowSettings(true);
            }}
            title={`Review Harbor & Terminal Shortcuts (${formatShortcut("settings")})`}
          >
            Shortcuts
          </button>
          <button
            type="button"
            className="status-btn"
            onClick={() => {
              setSettingsInitialTab("appearance");
              setShowSettings(true);
            }}
            title={`UI Zoom (${formatShortcut("zoomIn")} / ${formatShortcut("zoomOut")} / ${formatShortcut("zoomReset")})`}
          >
            {appearance.uiZoom}%
          </button>
        </div>
      </footer>

      <CommandPalette
        open={showCmdPalette}
        projects={projects}
        sessions={sessions}
        waitingApprovalCount={waitingSessions.length}
        onClose={() => setShowCmdPalette(false)}
        onSelectProject={(projectId) => handleSelectProject(projectId)}
        onSelectSession={(projectId, sessionId) => {
          if (projectId !== activeProjectId) {
            setActiveProjectId(projectId);
          }
          updateProjectLayout(projectId, (prev) =>
            focusOrOpenTerminalTab(prev, sessionId, { preview: false }),
          );
        }}
        onJumpNextApproval={handleJumpNextApproval}
        onTriggerTerminalSearch={handleTriggerTerminalSearch}
        onOpenQuickOpen={() => {
          setQuickOpenMode("files");
          setShowQuickOpen(true);
        }}
        onOpenWorkspaceSearch={() => {
          setQuickOpenMode("text");
          setShowQuickOpen(true);
        }}
        onToggleMaximizeStage={handleToggleMaximizeStage}
        onOpenAddProject={() => setShowAddModal(true)}
        onOpenNewSession={() => {
          if (activeProject) {
            openNewSessionModal(activeProject.id);
          } else {
            setShowAddModal(true);
          }
        }}
        onOpenSettings={() => {
          setSettingsInitialTab("appearance");
          setShowSettings(true);
        }}
        onToggleLeft={toggleLeftSidebar}
        onTogglePreview={togglePreviewStage}
        onToggleRight={toggleRightSidebar}
        onToggleSplit={handleToggleSplit}
        onZoomDelta={(delta) =>
          setAppearance((prev) => normalizeAppearance({ ...prev, uiZoom: prev.uiZoom + delta }))
        }
        onZoomReset={() => setAppearance((prev) => normalizeAppearance({ ...prev, uiZoom: 100 }))}
      />

      <QuickOpenModal
        open={showQuickOpen}
        initialMode={quickOpenMode}
        session={focusedSession}
        onClose={() => setShowQuickOpen(false)}
        onSelectFile={(relPath, lineNumber) => {
          if (focusedSession) {
            handleOpenFileFromLink(
              focusedSession.id,
              relPath,
              lineNumber ? { startLine: lineNumber, pin: true } : { pin: true },
            );
          }
        }}
      />

      <SettingsModal
        open={showSettings}
        appearance={appearance}
        initialTab={settingsInitialTab}
        onChange={(next) => setAppearance(normalizeAppearance(next))}
        onClose={() => setShowSettings(false)}
      />

      <datalist id="harbor-ssh-hosts">
        {sshHosts.map((h) => (
          <option key={h.host} value={h.host}>
            {h.host_name ? `${h.user ? `${h.user}@` : ""}${h.host_name}` : h.host}
          </option>
        ))}
      </datalist>

      <CreateProjectModal
        open={showAddModal}
        sshHosts={sshHosts}
        onSaveSshHost={handleSaveSshHost}
        onCreated={async (created) => {
          setProjects((prev) => [created, ...prev.filter((p) => p.id !== created.id)]);
          setActiveProjectId(created.id);
        }}
        onClose={() => setShowAddModal(false)}
      />

      <NewSessionModal
        open={showSessionModal}
        project={modalProject}
        presets={presets}
        sshHosts={sshHosts}
        focusedSession={focusedSession}
        initialNode={sessionModalTarget?.node}
        initialPath={sessionModalTarget?.path}
        onSaveSshHost={handleSaveSshHost}
        onLaunch={async (payload) => {
          await spawnAndActivateSession(payload);
        }}
        onClose={() => setShowSessionModal(false)}
      />
    </div>
    </SessionStatusContext.Provider>
  );
}

function processShellWrapper(rawCmd: string): { command: string; args: string[] } {
  return { command: "/bin/sh", args: ["-c", rawCmd] };
}
