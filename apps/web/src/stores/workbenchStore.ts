import { create } from "zustand";
import { getActiveDaemonProfile, hubScopeKey } from "../api/client";
import type { Project, SessionSummary } from "../generated";
import { previewDescriptorKey, previewEntryId, type PreviewDescriptor } from "../utils/previewState";
import {
  collapsedProjectPrefix,
  loadCollapsedProjects,
  loadReadResults,
  saveReadResults,
  setCollapsedProject as persistCollapsedProject,
} from "../utils/storage";
import {
  activeTabInPane,
  closeAllPreviewTabs,
  createEmptyLayout,
  listPanes,
  loadPersistedWorkbenchLayouts,
  openPreviewTabOptionA,
  openSurfaceTab,
  previewTabId,
  reconcileLayoutWithSessions,
  savePersistedWorkbenchLayouts,
  type ProjectWorkbenchLayout,
  type WorkbenchTab,
} from "../utils/workbenchLayout";
import { usePreviewStore } from "./previewStore";

export const GLOBAL_SURFACE_KEY = "global";

export type WorkbenchSurface = "project" | "global";

export function collectOpenPreviewEntryIds(
  layouts: Record<string, ProjectWorkbenchLayout>,
): Set<string> {
  const openIds = new Set<string>();
  for (const layout of Object.values(layouts)) {
    for (const pane of listPanes(layout.root)) {
      for (const tab of pane.tabs) {
        if (tab.kind === "preview") {
          openIds.add(previewEntryId(tab.sessionId, tab.previewKey));
        }
      }
    }
  }
  return openIds;
}

export interface RightRequestedTab {
  tab: "files" | "git" | "todo";
  seq: number;
}

export interface SearchTrigger {
  sessionId: string;
  seq: number;
}

export interface WorkbenchStoreState {
  scope: string;
  activeSurface: WorkbenchSurface;
  activeProjectId: string | null;
  layouts: Record<string, ProjectWorkbenchLayout>;
  collapsedProjects: Record<string, boolean>;
  showLeft: boolean;
  showRight: boolean;
  leftWidth: number;
  rightWidth: number;
  stageMaximized: boolean;
  preMaximizePanes: { showLeft: boolean; showRight: boolean };
  rightRequestedTab: RightRequestedTab | null;
  searchTrigger: SearchTrigger | null;
  readResults: Record<string, string>;

  hydrateForScope: (scope: string, legacyOrigin?: string) => void;
  markSessionResultRead: (sessionId: string, resultKey: string) => void;
  setActiveSurface: (surface: WorkbenchSurface) => void;
  setActiveProjectId: (id: string | null) => void;
  syncActiveProjectWithProjects: (projects: readonly Project[]) => void;
  updateLayout: (
    projectId: string,
    updater: (prev: ProjectWorkbenchLayout) => ProjectWorkbenchLayout,
    sessions: readonly SessionSummary[],
  ) => void;
  reconcileAllLayouts: (sessions: readonly SessionSummary[]) => void;
  removeProjectLayout: (projectId: string) => void;
  openPreviewInWorkbench: (
    sessionId: string,
    projectId: string,
    desc: PreviewDescriptor,
    sessions: readonly SessionSummary[],
    opts?: { resetView?: boolean; startLine?: number; endLine?: number | null; preview?: boolean },
  ) => void;
  togglePreviewStage: (
    projectId: string | null,
    focusedSession: SessionSummary | null,
    sessions: readonly SessionSummary[],
  ) => void;
  openSurfaceInWorkbench: (
    surfaceKey: string,
    tab: Extract<WorkbenchTab, { kind: "surface" }>,
    sessions: readonly SessionSummary[],
  ) => void;
  toggleLeftSidebar: () => void;
  toggleRightSidebar: () => void;
  openRightGitTab: () => void;
  toggleMaximizeStage: () => void;
  setLeftWidth: (w: number) => void;
  setRightWidth: (w: number) => void;
  requestRightTab: (tab: RightRequestedTab["tab"]) => void;
  triggerTerminalSearch: (sessionId: string) => void;
  toggleProjectCollapsed: (projectId: string) => void;
  handleStorageEvent: (event: StorageEvent) => void;
  flushPersist: () => void;
}

let layoutPersistTimer: number | null = null;
let searchSeq = 0;
let rightTabSeq = 0;

function schedulePersistLayouts(get: () => WorkbenchStoreState) {
  if (typeof window === "undefined") return;
  if (layoutPersistTimer !== null) {
    window.clearTimeout(layoutPersistTimer);
  }
  layoutPersistTimer = window.setTimeout(() => {
    layoutPersistTimer = null;
    const { layouts, scope } = get();
    savePersistedWorkbenchLayouts(layouts, scope);
  }, 250);
}

const initialOrigin = typeof window !== "undefined" ? window.location.origin : undefined;
const initialScope = hubScopeKey(getActiveDaemonProfile());

export const useWorkbenchStore = create<WorkbenchStoreState>((set, get) => ({
  scope: initialScope,
  activeSurface: "project",
  activeProjectId: null,
  layouts: loadPersistedWorkbenchLayouts(initialScope),
  collapsedProjects: loadCollapsedProjects(initialScope, initialOrigin),
  showLeft: true,
  showRight: true,
  leftWidth: 255,
  rightWidth: 280,
  stageMaximized: false,
  preMaximizePanes: { showLeft: true, showRight: true },
  rightRequestedTab: null,
  searchTrigger: null,
  readResults: loadReadResults(initialScope),

  hydrateForScope: (scope, legacyOrigin) => {
    if (layoutPersistTimer !== null) {
      window.clearTimeout(layoutPersistTimer);
      layoutPersistTimer = null;
    }
    set((s) => ({
      scope,
      activeSurface: "project",
      activeProjectId: null,
      layouts: loadPersistedWorkbenchLayouts(scope),
      collapsedProjects: loadCollapsedProjects(scope, legacyOrigin),
      ...(s.stageMaximized
        ? {
            stageMaximized: false,
            showLeft: s.preMaximizePanes.showLeft,
            showRight: s.preMaximizePanes.showRight,
          }
        : { stageMaximized: false }),
      rightRequestedTab: null,
      searchTrigger: null,
      readResults: loadReadResults(scope),
    }));
  },

  markSessionResultRead: (sessionId, resultKey) => {
    const scope = get().scope;
    const prev = get().readResults;
    if (prev[sessionId] === resultKey) return;
    const next = { ...prev, [sessionId]: resultKey };
    set({ readResults: next });
    saveReadResults(scope, next);
  },

  setActiveSurface: (activeSurface) => set({ activeSurface }),

  setActiveProjectId: (activeProjectId) => set({ activeProjectId }),

  syncActiveProjectWithProjects: (projects) =>
    set((s) => {
      const curr = s.activeProjectId;
      if (curr && projects.some((p) => p.id === curr && !p.archived)) {
        return s;
      }
      return {
        activeProjectId: projects.find((p) => !p.archived)?.id ?? null,
      };
    }),

  updateLayout: (projectId, updater, sessions) => {
    set((s) => {
      const base = s.layouts[projectId] ?? createEmptyLayout();
      const activeProjSessions =
        projectId === GLOBAL_SURFACE_KEY
          ? sessions.filter((sess) => !sess.archived)
          : sessions.filter((sess) => sess.project_id === projectId && !sess.archived);
      const reconciled = reconcileLayoutWithSessions(base, activeProjSessions);
      const updated = updater(reconciled);
      return {
        layouts: { ...s.layouts, [projectId]: updated },
      };
    });
    usePreviewStore.getState().pruneClosedEntries(collectOpenPreviewEntryIds(get().layouts));
    schedulePersistLayouts(get);
  },

  reconcileAllLayouts: (sessions) => {
    set((s) => {
      const next: Record<string, ProjectWorkbenchLayout> = {};
      for (const [pid, layout] of Object.entries(s.layouts)) {
        const projSess =
          pid === GLOBAL_SURFACE_KEY
            ? sessions.filter((sess) => !sess.archived)
            : sessions.filter((sess) => sess.project_id === pid && !sess.archived);
        next[pid] = reconcileLayoutWithSessions(layout, projSess);
      }
      return { layouts: next };
    });
    usePreviewStore.getState().pruneClosedEntries(collectOpenPreviewEntryIds(get().layouts));
    schedulePersistLayouts(get);
  },

  removeProjectLayout: (projectId) => {
    set((s) => {
      const nextCollapsed = { ...s.collapsedProjects };
      delete nextCollapsed[projectId];
      if (!(projectId in s.layouts)) {
        return { collapsedProjects: nextCollapsed };
      }
      const nextLayouts = { ...s.layouts };
      delete nextLayouts[projectId];
      return { layouts: nextLayouts, collapsedProjects: nextCollapsed };
    });
    usePreviewStore.getState().pruneClosedEntries(collectOpenPreviewEntryIds(get().layouts));
    schedulePersistLayouts(get);
  },

  openPreviewInWorkbench: (sessionId, projectId, desc, sessions, opts) => {
    const tabKey = previewDescriptorKey(desc);
    if (!tabKey) return;

    const expectedScope = get().scope;
    set({ stageMaximized: false });
    const tab: Extract<WorkbenchTab, { kind: "preview" }> = {
      id: previewTabId(sessionId, tabKey),
      kind: "preview",
      sessionId,
      previewKey: tabKey,
      descriptor: desc,
      ...(opts?.preview ? { isPreview: true } : {}),
    };
    get().updateLayout(projectId, (prev) => openPreviewTabOptionA(prev, tab), sessions);

    const previewStore = usePreviewStore.getState();
    const entry = previewStore.entries[previewEntryId(sessionId, tabKey)];
    const hasTarget = Boolean(entry?.target);
    const isSame = Boolean(entry);
    const startLine = opts?.startLine;
    const endLine = opts?.endLine ?? null;

    void previewStore
      .loadPreview(sessionId, desc, {
        silent: isSame && hasTarget,
        resetView: opts?.resetView ?? !isSame,
      })
      .then((loaded) => {
        if (!loaded) return;
        if (
          useWorkbenchStore.getState().scope !== expectedScope ||
          usePreviewStore.getState().scope !== expectedScope
        ) {
          return;
        }
        usePreviewStore
          .getState()
          .pruneClosedEntries(collectOpenPreviewEntryIds(useWorkbenchStore.getState().layouts));
        if (!startLine) return;
        const latest = usePreviewStore.getState();
        const currEntry = latest.entries[previewEntryId(sessionId, tabKey)];
        if (!currEntry) return;
        latest.updateViewMeta(sessionId, tabKey, {
          selStart: startLine,
          selEnd: endLine,
          visibleLines: Math.max(currEntry.view.visibleLines, startLine + 200),
          markdownView: "source",
          htmlView: "source",
          jsonView: "source",
          svgView: "source",
        });
        latest.requestScrollToLine(sessionId, tabKey, startLine);
      });
  },

  togglePreviewStage: (projectId, focusedSession, sessions) => {
    if (!projectId) return;
    const base = get().layouts[projectId] ?? createEmptyLayout();
    const activeProjSessions =
      projectId === GLOBAL_SURFACE_KEY
        ? sessions.filter((sess) => !sess.archived)
        : sessions.filter((sess) => sess.project_id === projectId && !sess.archived);
    const currentLayout = reconcileLayoutWithSessions(base, activeProjSessions);
    const panes = listPanes(currentLayout.root);
    const focusedPane =
      panes.find((p) => p.id === currentLayout.focusedPaneId) ?? panes[0] ?? null;
    const focusedActiveTab = activeTabInPane(focusedPane);
    const openPreviewTabs = panes.flatMap((p) =>
      p.tabs.filter((t): t is Extract<WorkbenchTab, { kind: "preview" }> => t.kind === "preview"),
    );

    const previewStore = usePreviewStore.getState();
    if (openPreviewTabs.length > 0) {
      const preferred =
        (focusedActiveTab?.kind === "preview" ? focusedActiveTab : null) ?? openPreviewTabs[0];
      previewStore.setLastClosedPreview({
        projectId,
        sessionId: preferred.sessionId,
        descriptor: preferred.descriptor,
      });
      get().updateLayout(projectId, closeAllPreviewTabs, sessions);
      return;
    }

    const remembered =
      previewStore.lastClosedPreview && previewStore.lastClosedPreview.projectId === projectId
        ? previewStore.lastClosedPreview
        : null;
    if (remembered) {
      get().openPreviewInWorkbench(
        remembered.sessionId,
        projectId,
        remembered.descriptor,
        sessions,
        { resetView: false, preview: false },
      );
      return;
    }
    if (focusedSession) {
      const sessionEntries = Object.values(previewStore.entries).filter(
        (e) => e.sessionId === focusedSession.id,
      );
      const lastEntry = sessionEntries[sessionEntries.length - 1];
      if (lastEntry) {
        get().openPreviewInWorkbench(
          focusedSession.id,
          projectId,
          lastEntry.descriptor,
          sessions,
          { resetView: false, preview: false },
        );
      }
    }
  },

  openSurfaceInWorkbench: (surfaceKey, tab, sessions) => {
    get().updateLayout(surfaceKey, (prev) => openSurfaceTab(prev, tab), sessions);
  },

  toggleLeftSidebar: () =>
    set((s) => ({
      stageMaximized: false,
      showLeft: !s.showLeft,
    })),

  toggleRightSidebar: () =>
    set((s) => ({
      stageMaximized: false,
      showRight: !s.showRight,
    })),

  openRightGitTab: () => {
    rightTabSeq += 1;
    set({
      stageMaximized: false,
      showRight: true,
      rightRequestedTab: { tab: "git", seq: rightTabSeq },
    });
  },

  toggleMaximizeStage: () =>
    set((s) => {
      if (!s.stageMaximized) {
        return {
          stageMaximized: true,
          preMaximizePanes: { showLeft: s.showLeft, showRight: s.showRight },
          showLeft: false,
          showRight: false,
        };
      }
      return {
        stageMaximized: false,
        showLeft: s.preMaximizePanes.showLeft,
        showRight: s.preMaximizePanes.showRight,
      };
    }),

  setLeftWidth: (leftWidth) => set({ leftWidth }),

  setRightWidth: (rightWidth) => set({ rightWidth }),

  requestRightTab: (tab) => {
    rightTabSeq += 1;
    set({ rightRequestedTab: { tab, seq: rightTabSeq } });
  },

  triggerTerminalSearch: (sessionId) => {
    searchSeq += 1;
    set({ searchTrigger: { sessionId, seq: searchSeq } });
  },

  toggleProjectCollapsed: (projectId) => {
    const scope = get().scope;
    const nextCollapsed = !get().collapsedProjects[projectId];
    set((s) => {
      const next = { ...s.collapsedProjects };
      if (nextCollapsed) {
        next[projectId] = true;
      } else {
        delete next[projectId];
      }
      return { collapsedProjects: next };
    });
    persistCollapsedProject(scope, projectId, nextCollapsed);
  },

  handleStorageEvent: (event) => {
    if (typeof window === "undefined" || event.storageArea !== window.localStorage) return;
    const prefix = collapsedProjectPrefix(get().scope);
    if (event.key === null) {
      set({ collapsedProjects: {} });
      return;
    }
    if (event.key.startsWith(prefix)) {
      const id = event.key.slice(prefix.length);
      if (!id) return;
      set((s) => {
        const next = { ...s.collapsedProjects };
        if (event.newValue === null) {
          delete next[id];
        } else {
          next[id] = true;
        }
        return { collapsedProjects: next };
      });
    }
  },

  flushPersist: () => {
    if (layoutPersistTimer !== null) {
      window.clearTimeout(layoutPersistTimer);
      layoutPersistTimer = null;
    }
    const { layouts, scope } = get();
    savePersistedWorkbenchLayouts(layouts, scope);
  },
}));
