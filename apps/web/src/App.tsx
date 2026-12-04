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
  canPickDirectory,
  getDesktopPlatform,
  getDesktopRuntime,
  getDesktopWindowControls,
  harborApi,
  harborWs,
  onDesktopNotificationClick,
  pickDesktopDirectory,
  sendDesktopNotification,
} from "./api/client";
import { CommandPalette } from "./components/CommandPalette";
import { LeftSidebar } from "./components/LeftSidebar";
import type { PreviewTarget } from "./components/PreviewStage";
import { QuickOpenModal, type QuickOpenMode } from "./components/QuickOpenModal";
import { RightSidebar } from "./components/RightSidebar";
import { SettingsModal } from "./components/SettingsModal";
import { SshTargetPicker } from "./components/SshTargetPicker";
import { StatusRunPopover } from "./components/StatusRunPopover";
import { WorkbenchStage } from "./components/WorkbenchStage";
import type {
  AgentPreset,
  CommandSpec,
  HealthResponse,
  NodeRef,
  Project,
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
  shortFontLabel,
  type AppearanceSettings,
} from "./utils/appearance";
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

type ProjectInitMode = "empty" | "local" | "ssh" | "remote_daemon";
type SessionNodeMode = "local" | "ssh" | "remote_daemon";

function buildNodeRef(mode: SessionNodeMode, sshHost: string, endpoint: string): NodeRef {
  if (mode === "ssh") {
    return { kind: "ssh", ssh_host: sshHost.trim() };
  }
  if (mode === "remote_daemon") {
    return { kind: "remote_daemon", endpoint: endpoint.trim() };
  }
  return { kind: "local" };
}

export function App() {
  const [health, setHealth] = useState<HealthResponse | null>(null);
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
  >(() => loadPersistedWorkbenchLayouts());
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
  const effectivePasteRef = useRef<string | null>(null);

  // Per-session preview state (file/diff target, open state, scrollTop, selection)
  const [sessionPreviews, setSessionPreviews] = useState<Record<string, SessionPreviewState>>(() =>
    loadPersistedPreviews(),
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

  // Appearance, Fonts, Command Palette & Desktop Window State
  const [appearance, setAppearance] = useState<AppearanceSettings>(() => loadAppearanceSettings());
  const [systemFonts, setSystemFonts] = useState<string[]>([]);
  const [showSettings, setShowSettings] = useState(false);
  const [showCmdPalette, setShowCmdPalette] = useState(false);
  const [showQuickOpen, setShowQuickOpen] = useState(false);
  const [quickOpenMode, setQuickOpenMode] = useState<QuickOpenMode>("files");
  const [rightRequestedTab, setRightRequestedTab] = useState<{
    tab: "files" | "git" | "todo";
    seq: number;
  } | null>(null);
  const [showRunPopover, setShowRunPopover] = useState(false);
  const [winMaximized, setWinMaximized] = useState(false);
  const [stageMaximized, setStageMaximized] = useState(false);
  const preMaximizePanesRef = useRef({ showLeft: true, showRight: true });
  const [searchTrigger, setSearchTrigger] = useState<{ sessionId: string; seq: number } | null>(
    null,
  );

  // Create Project modal
  const [showAddModal, setShowAddModal] = useState(false);
  const [newProjMode, setNewProjMode] = useState<ProjectInitMode>("local");
  const [newName, setNewName] = useState("");
  const [newPath, setNewPath] = useState("");
  const [newSshHost, setNewSshHost] = useState("");
  const [newNodeEndpoint, setNewNodeEndpoint] = useState("");
  const [addError, setAddError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  // New Session modal
  const [showSessionModal, setShowSessionModal] = useState(false);
  const [sessionModalProjectId, setSessionModalProjectId] = useState<string | null>(null);
  const [sessionMode, setSessionMode] = useState<SessionNodeMode>("local");
  const [sessionPresetId, setSessionPresetId] = useState<string>("shell");
  const [sessionPath, setSessionPath] = useState("");
  const [sessionSshHost, setSessionSshHost] = useState("");
  const [sessionEndpoint, setSessionEndpoint] = useState("");
  const [sessionTitle, setSessionTitle] = useState("");
  const [sessionCommands, setSessionCommands] = useState<CommandSpec[]>([]);
  const [sessionForwards, setSessionForwards] = useState<SessionLocation["forwards"]>([]);
  const [sessionError, setSessionError] = useState<string | null>(null);
  const [sessionSubmitting, setSessionSubmitting] = useState(false);

  const sessionsRef = useRef(sessions);
  sessionsRef.current = sessions;

  const schedulePersistLayouts = useCallback(() => {
    if (layoutPersistTimerRef.current !== null) {
      window.clearTimeout(layoutPersistTimerRef.current);
      layoutPersistTimerRef.current = null;
    }
    savePersistedWorkbenchLayouts(workbenchLayoutsRef.current);
  }, []);

  useEffect(() => {
    workbenchLayoutsRef.current = workbenchLayouts;
    savePersistedWorkbenchLayouts(workbenchLayouts);
  }, [workbenchLayouts]);

  useEffect(() => {
    const flushOnUnload = () => {
      savePersistedPreviews(sessionPreviewsRef.current, previewScrollRef.current);
      savePersistedWorkbenchLayouts(workbenchLayoutsRef.current);
    };
    const clearDrag = () => setDragPayload(null);
    window.addEventListener("beforeunload", flushOnUnload);
    window.addEventListener("dragend", clearDrag);
    window.addEventListener("drop", clearDrag);
    return () => {
      window.removeEventListener("beforeunload", flushOnUnload);
      window.removeEventListener("dragend", clearDrag);
      window.removeEventListener("drop", clearDrag);
    };
  }, []);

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

  const refreshData = useCallback(async () => {
    try {
      const [h, ps, prs, ss, hosts, fonts] = await Promise.all([
        harborApi.health(),
        harborApi.listProjects(),
        harborApi.listPresets(),
        harborApi.listSessions(),
        harborApi.listSshHosts().catch(() => [] as SshHostEntry[]),
        harborApi.listFonts().catch(() => [] as string[]),
      ]);
      setHealth(h);
      setProjects(ps);
      setPresets(prs);
      setSessions(ss);
      setSshHosts(hosts);
      setSystemFonts(fonts);
      setActiveProjectId((curr) => {
        if (curr && ps.some((p) => p.id === curr && !p.archived)) return curr;
        return ps.find((p) => !p.archived)?.id ?? null;
      });
    } catch {
      setHealth(null);
    }
  }, []);

  const refreshSessions = useCallback(async () => {
    try {
      const ss = await harborApi.listSessions();
      setSessions(ss);
    } catch {
      // ignore transient errors
    }
  }, []);

  useEffect(() => {
    void refreshData();
    const unsubStatus = harborWs.onStatus((connected) => {
      setWsConnected(connected);
      if (connected) void refreshData();
    });
    const unsubControl = harborWs.onControl((evt) => {
      if (evt.type === "projects_changed" || evt.type === "hello") {
        void refreshData();
      } else if (evt.type === "sessions_changed") {
        void refreshSessions();
      } else if (evt.type === "session_state_changed") {
        setSessions((prev) =>
          prev.map((s) =>
            s.id === evt.session_id
              ? { ...s, state: evt.state, exit_code: evt.exit_code }
              : s,
          ),
        );
      } else if (evt.type === "session_title_changed") {
        setSessions((prev) =>
          prev.map((s) => (s.id === evt.session_id ? { ...s, title: evt.title } : s)),
        );
      } else if (evt.type === "port_forwards_changed") {
        setForwardsRevision((r) => r + 1);
      } else if (evt.type === "session_notification") {
        if (!document.hasFocus() || evt.session_id !== effectivePasteRef.current) {
          sendDesktopNotification({
            title: evt.title,
            body: evt.body,
            projectId: evt.project_id,
            sessionId: evt.session_id,
          });
        }
      }
    });
    const unsubNotifyClick = onDesktopNotificationClick(({ projectId, sessionId }) => {
      if (projectId) {
        setActiveProjectId(projectId);
        if (sessionId) {
          updateProjectLayout(projectId, (prev) =>
            focusOrOpenTerminalTab(prev, sessionId, { preview: false }),
          );
        }
      }
    });
    return () => {
      unsubStatus();
      unsubControl();
      unsubNotifyClick();
    };
  }, [refreshData, refreshSessions, updateProjectLayout]);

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
    (focusedTerminalTabSession &&
      focusedTerminalTabSession.state !== "stopped" &&
      focusedTerminalTabSession.state !== "exited"
      ? focusedTerminalTabSession
      : null) ??
    (lastFocusedTerminal &&
      lastFocusedTerminal.state !== "stopped" &&
      lastFocusedTerminal.state !== "exited"
      ? lastFocusedTerminal
      : null) ??
    (focusedSession &&
      focusedSession.state !== "stopped" &&
      focusedSession.state !== "exited"
      ? focusedSession
      : null) ??
    activeProjectSessions.find((s) => s.state !== "stopped" && s.state !== "exited") ??
    null;

  const effectivePasteSessionId = pasteTargetSession?.id ?? null;
  effectivePasteRef.current = effectivePasteSessionId;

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
      savePersistedPreviews(sessionPreviewsRef.current, previewScrollRef.current);
    }, 250);
  }, []);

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
      await refreshData();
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
      await refreshData();
    } catch {
      // handled on next refresh
    }
  };

  const handleRenameProject = async (projectId: string, name: string) => {
    try {
      await harborApi.updateProject(projectId, { name, pinned: null });
      await refreshData();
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
      await refreshData();
    } catch {
      await refreshData();
    }
  };

  const handleRenameSession = async (sessionId: string, title: string) => {
    try {
      await harborApi.updateSession(sessionId, { title });
      await refreshSessions();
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
      await refreshData();
    } catch {
      // handled on next refresh
    }
  };

  const handleCreateProject = async (e: React.FormEvent) => {
    e.preventDefault();
    if (newProjMode !== "empty" && !newPath.trim()) return;
    if (newProjMode === "empty" && !newName.trim()) return;
    setSubmitting(true);
    setAddError(null);
    try {
      const payload =
        newProjMode === "empty"
          ? { name: newName.trim(), root_path: null, node: null }
          : {
              name: newName.trim() ? newName.trim() : null,
              root_path: newPath.trim(),
              node: buildNodeRef(newProjMode, newSshHost, newNodeEndpoint),
            };
      const created = await harborApi.registerProject(payload);
      setShowAddModal(false);
      setNewPath("");
      setNewName("");
      setNewSshHost("");
      setNewNodeEndpoint("");
      setNewProjMode("local");
      await refreshData();
      setActiveProjectId(created.id);
    } catch (err) {
      setAddError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  const applyLocationToSessionModal = (loc: SessionLocation) => {
    setSessionPath(loc.root_path);
    setSessionCommands(loc.commands);
    setSessionForwards(loc.forwards);
    if (loc.node.kind === "ssh") {
      setSessionMode("ssh");
      setSessionSshHost(loc.node.ssh_host);
      setSessionEndpoint("");
      setSessionPresetId("shell");
    } else if (loc.node.kind === "remote_daemon") {
      setSessionMode("remote_daemon");
      setSessionEndpoint(loc.node.endpoint);
      setSessionSshHost("");
    } else {
      setSessionMode("local");
      setSessionSshHost("");
      setSessionEndpoint("");
    }
  };

  const openNewSessionModal = (projectId: string, presetNode?: NodeRef, presetPath?: string) => {
    const proj = projects.find((p) => p.id === projectId) ?? activeProject;
    if (!proj) return;
    if (proj.id !== activeProjectId) {
      setActiveProjectId(proj.id);
    }
    setSessionModalProjectId(proj.id);
    setSessionError(null);
    setSessionTitle("");

    const defaultPreset = presets.some((p) => p.id === "claude-code")
      ? "claude-code"
      : (presets[0]?.id ?? "shell");

    if (presetNode && presetPath) {
      const matchedLoc = proj.locations.find(
        (l) => l.root_path === presetPath && l.node.kind === presetNode.kind,
      );
      setSessionCommands(matchedLoc?.commands ?? []);
      setSessionForwards(matchedLoc?.forwards ?? []);
      setSessionPath(presetPath);
      if (presetNode.kind === "ssh") {
        setSessionMode("ssh");
        setSessionSshHost(presetNode.ssh_host);
        setSessionEndpoint("");
        setSessionPresetId("shell");
      } else if (presetNode.kind === "remote_daemon") {
        setSessionMode("remote_daemon");
        setSessionEndpoint(presetNode.endpoint);
        setSessionSshHost("");
        setSessionPresetId(defaultPreset);
      } else {
        setSessionMode("local");
        setSessionSshHost("");
        setSessionEndpoint("");
        setSessionPresetId(defaultPreset);
      }
    } else if (focusedSession && focusedSession.project_id === proj.id) {
      setSessionPath(focusedSession.root_path);
      setSessionCommands(focusedSession.commands);
      setSessionForwards(focusedSession.forwards);
      if (focusedSession.node.kind === "ssh") {
        setSessionMode("ssh");
        setSessionSshHost(focusedSession.node.ssh_host);
        setSessionEndpoint("");
        setSessionPresetId("shell");
      } else if (focusedSession.node.kind === "remote_daemon") {
        setSessionMode("remote_daemon");
        setSessionEndpoint(focusedSession.node.endpoint);
        setSessionSshHost("");
        setSessionPresetId(defaultPreset);
      } else {
        setSessionMode("local");
        setSessionSshHost("");
        setSessionEndpoint("");
        setSessionPresetId(defaultPreset);
      }
    } else if (proj.locations[0]) {
      setSessionPresetId(proj.locations[0].node.kind === "ssh" ? "shell" : defaultPreset);
      applyLocationToSessionModal(proj.locations[0]);
    } else {
      setSessionMode("local");
      setSessionPath("");
      setSessionSshHost("");
      setSessionEndpoint("");
      setSessionCommands([]);
      setSessionForwards([]);
      setSessionPresetId(defaultPreset);
    }
    setShowSessionModal(true);
  };

  const spawnAndActivateSession = async (
    payload: Parameters<typeof harborApi.createSession>[0],
    splitTarget?: { paneId: string; direction: SplitDirection },
  ) => {
    setSpawnError(null);
    const created = await harborApi.createSession(payload);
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
    await refreshData();
    return created;
  };

  const handleLaunchNewSessionModal = async (e: React.FormEvent) => {
    e.preventDefault();
    const targetProjectId = sessionModalProjectId ?? activeProjectId;
    if (!targetProjectId || !sessionPath.trim()) return;
    setSessionSubmitting(true);
    setSessionError(null);
    try {
      const node = buildNodeRef(sessionMode, sessionSshHost, sessionEndpoint);
      await spawnAndActivateSession({
        project_id: targetProjectId,
        node,
        root_path: sessionPath.trim(),
        preset_id: sessionMode === "ssh" ? "shell" : sessionPresetId,
        command: null,
        args: null,
        cwd_rel: null,
        title: sessionTitle.trim() ? sessionTitle.trim() : null,
        commands: sessionCommands,
        forwards: sessionForwards,
        cols: 120,
        rows: 36,
      });
      setShowSessionModal(false);
    } catch (err) {
      setSessionError(err instanceof Error ? err.message : String(err));
    } finally {
      setSessionSubmitting(false);
    }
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
        root_path: loc.root_path,
        preset_id: loc.node.kind === "ssh" ? "shell" : preset.id,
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
      const shellCmd =
        base.node.kind === "ssh"
          ? { command: cmd.cmd, args: [] as string[] }
          : processShellWrapper(cmd.cmd);
      await spawnAndActivateSession({
        project_id: base.project_id,
        node: base.node,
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
      setSessions((prev) => prev.map((s) => (s.id === id ? stopped : s)));
    } catch (err) {
      setSpawnError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleRestartSession = async (session: SessionSummary, resume = false) => {
    try {
      const restarted = await harborApi.restartSession(session.id, resume);
      setSessions((prev) => prev.map((s) => (s.id === restarted.id ? restarted : s)));
      harborWs.resubscribeSession(restarted.id);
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
      await harborApi.deleteSession(id);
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
      const nextSessions = sessionsRef.current.map((s) => (s.id === id ? updated : s));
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

  const waitingSessions = sessions.filter((s) => s.state === "waiting_approval" && !s.archived);

  const handleJumpNextApproval = useCallback(() => {
    const waiting = sessions.filter((s) => s.state === "waiting_approval" && !s.archived);
    if (waiting.length === 0) return;
    const currIdx = waiting.findIndex((s) => s.id === focusedSession?.id);
    const target = waiting[(currIdx + 1) % waiting.length];
    setActiveProjectId(target.project_id);
    updateProjectLayout(target.project_id, (prev) =>
      focusOrOpenTerminalTab(prev, target.id, { preview: false }),
    );
  }, [sessions, focusedSession?.id, updateProjectLayout]);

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
      const key = e.key.toLowerCase();
      if (e.altKey && !e.ctrlKey && !e.metaKey && key === "a") {
        e.preventDefault();
        handleJumpNextApproval();
        return;
      }
      if (!(e.metaKey || e.ctrlKey)) return;
      if (key === "b") {
        e.preventDefault();
        toggleLeftSidebar();
      } else if (key === "e") {
        e.preventDefault();
        togglePreviewStage();
      } else if (key === "j") {
        e.preventDefault();
        toggleRightSidebar();
      } else if (key === "k") {
        e.preventDefault();
        setShowQuickOpen(false);
        setShowCmdPalette((v) => !v);
      } else if (e.shiftKey && key === "p") {
        e.preventDefault();
        setShowCmdPalette(false);
        setQuickOpenMode("text");
        setShowQuickOpen(true);
      } else if (key === "p") {
        e.preventDefault();
        setShowCmdPalette(false);
        setQuickOpenMode("files");
        setShowQuickOpen(true);
      } else if (key === ",") {
        e.preventDefault();
        setShowSettings((v) => !v);
      } else if (e.shiftKey && key === "m") {
        e.preventDefault();
        handleToggleMaximizeStage();
      } else if (e.shiftKey && key === "a") {
        e.preventDefault();
        handleJumpNextApproval();
      } else if ((e.shiftKey && key === "f") || (e.metaKey && !e.ctrlKey && key === "f")) {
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
      } else if (key === "=" || key === "+") {
        e.preventDefault();
        setAppearance((prev) =>
          normalizeAppearance({ ...prev, uiZoom: Math.min(150, prev.uiZoom + 10) }),
        );
      } else if (key === "-") {
        e.preventDefault();
        setAppearance((prev) =>
          normalizeAppearance({ ...prev, uiZoom: Math.max(80, prev.uiZoom - 10) }),
        );
      } else if (key === "0") {
        e.preventDefault();
        setAppearance((prev) => normalizeAppearance({ ...prev, uiZoom: 100 }));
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

  const handleSendToTui = async (text: string) => {
    if (!effectivePasteSessionId) return;
    if (activeProject) {
      updateProjectLayout(activeProject.id, (prev) =>
        pinTerminalTabBySession(prev, effectivePasteSessionId),
      );
    }
    try {
      await harborApi.pasteSession(effectivePasteSessionId, { text, submit: false });
    } catch {
      // ignore
    }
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
    projects.find((p) => p.id === (sessionModalProjectId ?? activeProjectId)) ?? activeProject;

  return (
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
          title="Command Palette (Cmd/Ctrl+K)"
        >
          <Search size={12} />
          <span className="tree-name">Jump to project, session, command…</span>
          <span className="kbd">Ctrl K</span>
        </button>

        <div className="topbar-right">
          <button
            className={`icon-btn ${showLeft ? "active" : ""}`}
            onClick={toggleLeftSidebar}
            aria-label="Toggle Left Sidebar"
            title="Toggle Left Sidebar (Cmd/Ctrl+B)"
          >
            <PanelLeft size={14} />
          </button>
          <button
            className={`icon-btn ${showRight ? "active" : ""}`}
            onClick={toggleRightSidebar}
            aria-label="Toggle Right Sidebar"
            title="Toggle Right Sidebar (Cmd/Ctrl+J)"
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

      <div className="panes">
        <nav className="activity-rail" aria-label="Workspace Rail">
          <button
            type="button"
            className={`rail-btn ${showLeft ? "active" : ""}`}
            onClick={toggleLeftSidebar}
            aria-label="Toggle Projects and Sessions sidebar"
            title="Projects & Sessions (Cmd/Ctrl+B)"
          >
            <FolderTree size={16} />
          </button>
          <button
            type="button"
            className={`rail-btn ${showCmdPalette ? "active" : ""}`}
            onClick={() => setShowCmdPalette(true)}
            aria-label="Open Command Palette"
            title="Command Palette (Cmd/Ctrl+K)"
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
            title="Quick Open & Search (Ctrl/Cmd+P)"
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
                setAddError(null);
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
            onClick={() => setShowSettings(true)}
            aria-label="Appearance, Nerd Fonts and Zoom Settings"
            title="Appearance, Nerd Fonts & Zoom (Cmd/Ctrl+,)"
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
                projects={projects}
                sessions={sessions}
                activeProjectId={activeProjectId}
                activeSessionId={focusedSession?.id ?? null}
                onSelectProject={handleSelectProject}
                onTogglePinProject={(p) => void handleTogglePinProject(p)}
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
                onOpenAddProjectModal={() => {
                  setAddError(null);
                  setShowAddModal(true);
                }}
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
          onOpenAddProjectModal={() => {
            setAddError(null);
            setShowAddModal(true);
          }}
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
          onClearAnnotations={(sessionKey) =>
            setAnnotationsBySession((prev) => ({ ...prev, [sessionKey]: [] }))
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
          onSendToTui={(text) => void handleSendToTui(text)}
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
                    setAddError(null);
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
                onQuickPasteRef={(relPath) => void handleSendToTui(`@${relPath} `)}
                onSendToTui={(text) => void handleSendToTui(text)}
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
          <div
            className="daemon-pill"
            title={`Daemon endpoint: ${harborApi.baseUrl || window.location.origin}`}
          >
            <span className={`dot ${health && wsConnected ? "dot-ok" : "dot-err"}`} />
            {health
              ? `daemon v${health.version} · ${sessions.length} ${sessions.length === 1 ? "session" : "sessions"}`
              : "daemon offline"}
          </div>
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
          {waitingSessions.length > 0 && (
            <button
              type="button"
              className="status-btn status-approval"
              onClick={handleJumpNextApproval}
              title="Jump to next session awaiting approval (Alt+A)"
            >
              <span className="dot dot-warn dot-pulse" />
              {waitingSessions.length} waiting approval
            </button>
          )}
        </div>

        <div className="statusbar-group">
          {focusedSession &&
            (focusedSession.node.kind === "ssh" ||
              focusedSession.commands.length > 0 ||
              focusedSession.forwards.length > 0) && (
              <div style={{ position: "relative" }}>
                <button
                  type="button"
                  className={`status-btn ${showRunPopover ? "active" : ""}`}
                  onClick={() => setShowRunPopover((v) => !v)}
                  title="Directory commands, SSH port forwards & log tail"
                >
                  {focusedSession.node.kind === "ssh" ? "Forwards & Run" : "Commands"}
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
            onClick={() => setShowSettings(true)}
            title="Configure terminal Nerd Font & size"
          >
            {shortFontLabel(appearance.terminalFontFamily)} · {appearance.terminalFontSize}px
          </button>
          <button
            type="button"
            className="status-btn"
            onClick={() => setShowSettings(true)}
            title="UI Zoom (Ctrl/Cmd +/-/0)"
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
        onOpenAddProject={() => {
          setAddError(null);
          setShowAddModal(true);
        }}
        onOpenNewSession={() => {
          if (activeProject) {
            openNewSessionModal(activeProject.id);
          } else {
            setAddError(null);
            setShowAddModal(true);
          }
        }}
        onOpenSettings={() => setShowSettings(true)}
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
        systemFonts={systemFonts}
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

      {showAddModal && (
        <div className="modal-backdrop" onClick={() => setShowAddModal(false)}>
          <form
            className="modal"
            onClick={(e) => e.stopPropagation()}
            onSubmit={handleCreateProject}
          >
            <h2>Create Project</h2>
            <div className="seg-tabs" style={{ margin: "2px 0" }}>
              <button
                type="button"
                className={`seg-tab ${newProjMode === "local" ? "active" : ""}`}
                onClick={() => setNewProjMode("local")}
              >
                Local Folder
              </button>
              <button
                type="button"
                className={`seg-tab ${newProjMode === "ssh" ? "active" : ""}`}
                onClick={() => setNewProjMode("ssh")}
              >
                Remote SSH
              </button>
              <button
                type="button"
                className={`seg-tab ${newProjMode === "remote_daemon" ? "active" : ""}`}
                onClick={() => setNewProjMode("remote_daemon")}
              >
                Harbor Node
              </button>
              <button
                type="button"
                className={`seg-tab ${newProjMode === "empty" ? "active" : ""}`}
                onClick={() => setNewProjMode("empty")}
              >
                Empty
              </button>
            </div>

            {newProjMode === "ssh" && (
              <SshTargetPicker
                inputId="project-ssh-host"
                value={newSshHost}
                sshHosts={sshHosts}
                onChange={setNewSshHost}
                onSaveHost={handleSaveSshHost}
              />
            )}

            {newProjMode === "remote_daemon" && (
              <div className="field">
                <label htmlFor="project-node-endpoint">Harbor Node Endpoint</label>
                <input
                  id="project-node-endpoint"
                  value={newNodeEndpoint}
                  onChange={(e) => setNewNodeEndpoint(e.target.value)}
                  placeholder="http://127.0.0.1:4748"
                  required
                />
              </div>
            )}

            {newProjMode !== "empty" && (
              <div className="field">
                <label htmlFor="project-path">
                  {newProjMode === "local" ? "Initial Directory Path" : "Remote Directory Path"}
                </label>
                <div className="input-with-btn">
                  <input
                    id="project-path"
                    value={newPath}
                    onChange={(e) => setNewPath(e.target.value)}
                    placeholder={
                      newProjMode === "local"
                        ? "/home/user/ws/my-project"
                        : "/workspace/remote-proj"
                    }
                    autoFocus
                    required
                  />
                  {newProjMode === "local" && canPickDirectory() && (
                    <button
                      type="button"
                      className="btn-ghost"
                      onClick={() => {
                        void pickDesktopDirectory(newPath).then((picked) => {
                          if (picked) setNewPath(picked);
                        });
                      }}
                    >
                      Browse
                    </button>
                  )}
                </div>
              </div>
            )}

            <div className="field">
              <label htmlFor="project-name">
                Project Name{newProjMode === "empty" ? "" : " (optional)"}
              </label>
              <input
                id="project-name"
                value={newName}
                onChange={(e) => setNewName(e.target.value)}
                placeholder={newProjMode === "empty" ? "My Cross-Machine Project" : "Auto-derived from folder"}
                autoFocus={newProjMode === "empty"}
                required={newProjMode === "empty"}
              />
            </div>

            {addError && <div className="error-banner">{addError}</div>}

            <div className="modal-actions">
              <button type="button" className="btn-ghost" onClick={() => setShowAddModal(false)}>
                Cancel
              </button>
              <button
                type="submit"
                className="btn-primary"
                disabled={
                  submitting ||
                  (newProjMode === "empty" ? !newName.trim() : !newPath.trim())
                }
              >
                {submitting ? "Creating…" : "Create Project"}
              </button>
            </div>
          </form>
        </div>
      )}

      {showSessionModal && modalProject && (
        <div className="modal-backdrop" onClick={() => setShowSessionModal(false)}>
          <form
            className="modal"
            onClick={(e) => e.stopPropagation()}
            onSubmit={handleLaunchNewSessionModal}
          >
            <h2>New Session in {modalProject.name}</h2>

            {modalProject.locations.length > 0 && (
              <div className="field">
                <label>Remembered Locations</label>
                <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                  {modalProject.locations.map((loc) => (
                    <button
                      key={loc.id}
                      type="button"
                      className="location-chip"
                      onClick={() => applyLocationToSessionModal(loc)}
                      title={loc.root_path}
                    >
                      <span>{loc.label}</span>
                      {(loc.node.kind === "ssh" || loc.node.kind === "remote_daemon") && (
                        <span className="tag">
                          {loc.node.kind === "ssh" ? `ssh:${loc.node.ssh_host}` : "node"}
                        </span>
                      )}
                    </button>
                  ))}
                </div>
              </div>
            )}

            <div className="seg-tabs" style={{ margin: "2px 0" }}>
              <button
                type="button"
                className={`seg-tab ${sessionMode === "local" ? "active" : ""}`}
                onClick={() => setSessionMode("local")}
              >
                Local
              </button>
              <button
                type="button"
                className={`seg-tab ${sessionMode === "ssh" ? "active" : ""}`}
                onClick={() => {
                  setSessionMode("ssh");
                  setSessionPresetId("shell");
                }}
              >
                SSH Host
              </button>
              <button
                type="button"
                className={`seg-tab ${sessionMode === "remote_daemon" ? "active" : ""}`}
                onClick={() => setSessionMode("remote_daemon")}
              >
                Harbor Node
              </button>
            </div>

            {sessionMode !== "ssh" && (
              <div className="field">
                <label>Agent / Shell</label>
                <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                  {presets.map((p) => (
                    <button
                      key={p.id}
                      type="button"
                      className={`location-chip ${sessionPresetId === p.id ? "active" : ""}`}
                      onClick={() => setSessionPresetId(p.id)}
                    >
                      {p.name}
                    </button>
                  ))}
                </div>
              </div>
            )}

            {sessionMode === "ssh" && (
              <SshTargetPicker
                inputId="session-ssh-host"
                value={sessionSshHost}
                sshHosts={sshHosts}
                onChange={setSessionSshHost}
                onSaveHost={handleSaveSshHost}
              />
            )}

            {sessionMode === "remote_daemon" && (
              <div className="field">
                <label htmlFor="session-node-endpoint">Harbor Node Endpoint</label>
                <input
                  id="session-node-endpoint"
                  value={sessionEndpoint}
                  onChange={(e) => setSessionEndpoint(e.target.value)}
                  placeholder="http://127.0.0.1:4748"
                  required
                />
              </div>
            )}

            <div className="field">
              <label htmlFor="session-path">Directory Path</label>
              <div className="input-with-btn">
                <input
                  id="session-path"
                  value={sessionPath}
                  onChange={(e) => setSessionPath(e.target.value)}
                  placeholder={
                    sessionMode === "local" ? "/home/user/ws/proj" : "/workspace/remote-proj"
                  }
                  autoFocus
                  required
                />
                {sessionMode === "local" && canPickDirectory() && (
                  <button
                    type="button"
                    className="btn-ghost"
                    onClick={() => {
                      void pickDesktopDirectory(sessionPath).then((picked) => {
                        if (picked) setSessionPath(picked);
                      });
                    }}
                  >
                    Browse
                  </button>
                )}
              </div>
            </div>

            <div className="field">
              <label htmlFor="session-title">Session Title (optional)</label>
              <input
                id="session-title"
                value={sessionTitle}
                onChange={(e) => setSessionTitle(e.target.value)}
                placeholder="Auto-derived from preset"
              />
            </div>

            {sessionError && <div className="error-banner">{sessionError}</div>}

            <div className="modal-actions">
              <button
                type="button"
                className="btn-ghost"
                onClick={() => setShowSessionModal(false)}
              >
                Cancel
              </button>
              <button
                type="submit"
                className="btn-primary"
                disabled={sessionSubmitting || !sessionPath.trim()}
              >
                {sessionSubmitting ? "Launching…" : "Launch Session"}
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}

function processShellWrapper(rawCmd: string): { command: string; args: string[] } {
  return { command: "/bin/sh", args: ["-c", rawCmd] };
}
