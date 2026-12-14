import { create } from "zustand";
import {
  getActiveDaemonProfile,
  getDesktopDaemonStatus,
  harborApi,
  harborWs,
  hubScopeKey,
  sendDesktopNotification,
  selectNotificationHub,
  validateHubHealth,
  type DaemonProfile,
  type NotificationTarget,
} from "../api/client";
import type {
  AgentPreset,
  CommandSpec,
  CreateSessionRequest,
  HealthResponse,
  Project,
  RuntimeStatusResponse,
  SaveSshHostRequest,
  SessionFacts,
  SessionLocation,
  SessionSummary,
  SshHostEntry,
} from "../generated";
import { SupersededGenerationTracker, mergeMonotonicFacts, mergeSessionSnapshot } from "../utils/sessionSync";
import { cleanupProjectStorage } from "../utils/storage";
import {
  findTabLocation,
  focusOrOpenTerminalTab,
  pinTerminalTabBySession,
  splitPaneWithTab,
  terminalTabId,
  type SplitDirection,
} from "../utils/workbenchLayout";
import { useDraftStore } from "./draftStore";
import { useOverlayStore } from "./overlayStore";
import { usePreviewStore } from "./previewStore";
import { GLOBAL_SURFACE_KEY, useWorkbenchStore } from "./workbenchStore";

export interface HubStoreState {
  activeProfile: DaemonProfile;
  scope: string;
  workspaceEpoch: number;
  health: HealthResponse | null;
  daemonError: string | null;
  runtimeStatus: RuntimeStatusResponse | null;
  wsConnected: boolean;
  projects: Project[];
  presets: AgentPreset[];
  sessions: SessionSummary[];
  sshHosts: SshHostEntry[];
  spawnError: string | null;
  forwardsRevision: number;
  pendingNotification: NotificationTarget | null;
  focusedTerminalId: string | null;

  selectProfile: (profile: DaemonProfile, notification?: NotificationTarget | null) => void;
  clearNotification: () => void;
  setSpawnError: (error: string | null) => void;
  setFocusedTerminalId: (sessionId: string | null) => void;
  connectSubscriptions: () => () => void;
  refreshData: (opts?: { force?: boolean }) => Promise<void>;
  handleRetryConnection: () => Promise<void>;
  refreshProjects: () => Promise<void>;
  refreshSessions: (projectId?: string, opts?: { throwOnError?: boolean }) => Promise<void>;
  refreshRuntimeStatus: () => Promise<void>;
  refreshSshHosts: () => Promise<void>;
  ensureSshHostsLoaded: () => void;

  togglePinProject: (project: Project) => Promise<void>;
  archiveProject: (projectId: string, archived: boolean) => Promise<void>;
  renameProject: (projectId: string, name: string) => Promise<void>;
  applyProjectUpdate: (updated: Project, expectedEpoch?: number) => void;
  onProjectCreated: (created: Project, expectedEpoch?: number) => void;
  reorderProjects: (
    orderedIds: string[],
    pinSync?: { id: string; pinned: boolean },
  ) => Promise<void>;
  deleteProject: (id: string) => Promise<void>;

  spawnAndActivateSession: (
    payload: CreateSessionRequest,
    splitTarget?: { paneId: string; direction: SplitDirection },
    opts?: { layoutKey?: string },
  ) => Promise<SessionSummary>;
  launchPresetAtLocation: (
    project: Project,
    preset: AgentPreset,
    loc: SessionLocation,
    cwdRel?: string,
  ) => Promise<void>;
  launchShellInSession: (
    base: SessionSummary,
    cwdRel?: string,
    splitTarget?: { paneId: string; direction: SplitDirection },
  ) => Promise<void>;
  runCommand: (base: SessionSummary, cmd: CommandSpec) => Promise<void>;
  tailLog: (base: SessionSummary, logPath: string) => Promise<void>;
  renameSession: (sessionId: string, title: string) => Promise<void>;
  stopSession: (id: string) => Promise<void>;
  restartSession: (session: SessionSummary, resume?: boolean) => Promise<void>;
  archiveSession: (id: string, archived: boolean) => Promise<void>;
  deleteSession: (id: string) => Promise<void>;
  saveSshHost: (payload: SaveSshHostRequest) => Promise<SshHostEntry>;
  sendToTui: (text: string, targetSessionId: string) => Promise<void>;
  resetForTesting: (profile?: DaemonProfile) => void;
}

// Non-reactive transport/concurrency watermarks isolated outside React subscriptions.
let workspaceEpoch = 1;
let workspaceAbortController = new AbortController();
let projectsReqSeq = 0;
let snapshotReqSeq = 0;
let fullSnapshotApplied = 0;
let scopedSnapshotApplied: Record<string, number> = {};
let runtimeStatusReqSeq = 0;
let sshHostsLoaded = false;
let hadSynced = false;
let hadDisconnect = false;
let autoOpenedDaemonPopover = false;
let fullSyncInFlight: Promise<void> | null = null;
let fullSyncPending = false;
let wsProtocolError: string | null = null;
const MAX_EARLY_SESSION_FACTS = 128;
const MAX_DELETED_SESSION_WATERMARKS = 256;
const earlySessionFacts = new Map<string, SessionFacts>();
const deletedSessionWatermarks = new Map<string, number>();
const supersededGenerations = new SupersededGenerationTracker();

function recordDeletedSessionWatermark(sessionId: string, reqSeq: number): void {
  if (deletedSessionWatermarks.has(sessionId)) {
    deletedSessionWatermarks.delete(sessionId);
  }
  deletedSessionWatermarks.set(sessionId, reqSeq);
  while (deletedSessionWatermarks.size > MAX_DELETED_SESSION_WATERMARKS) {
    const oldest = deletedSessionWatermarks.keys().next().value;
    if (oldest === undefined) break;
    deletedSessionWatermarks.delete(oldest);
  }
}

function bufferEarlySessionFacts(sessionId: string, incoming: SessionFacts): void {
  if (supersededGenerations.isSuperseded(sessionId, incoming.generation)) {
    return;
  }
  const prev = earlySessionFacts.get(sessionId);
  const merged = prev
    ? mergeMonotonicFacts(prev, incoming, { sessionId, superseded: supersededGenerations })
    : incoming;
  if (earlySessionFacts.has(sessionId)) {
    earlySessionFacts.delete(sessionId);
  }
  earlySessionFacts.set(sessionId, merged);
  while (earlySessionFacts.size > MAX_EARLY_SESSION_FACTS) {
    const oldest = earlySessionFacts.keys().next().value;
    if (oldest === undefined) break;
    earlySessionFacts.delete(oldest);
  }
}

function consumeMergedFacts(
  sessionId: string,
  incoming: SessionFacts,
  existing?: SessionFacts,
): SessionFacts {
  let merged = existing
    ? mergeMonotonicFacts(existing, incoming, { sessionId, superseded: supersededGenerations })
    : incoming;
  const early = earlySessionFacts.get(sessionId);
  if (early) {
    merged = mergeMonotonicFacts(merged, early, { sessionId, superseded: supersededGenerations });
    earlySessionFacts.delete(sessionId);
  }
  if (existing && merged.generation !== existing.generation) {
    harborWs.clearSessionOffset(sessionId);
  }
  return merged;
}

interface WorkspaceContext {
  epoch: number;
  profile: DaemonProfile;
  scope: string;
  signal: AbortSignal;
}

function captureWorkspace(scope: string, activeProfile: DaemonProfile): WorkspaceContext {
  return {
    epoch: workspaceEpoch,
    profile: activeProfile,
    scope,
    signal: workspaceAbortController.signal,
  };
}

function isCurrentWorkspace(ctx: WorkspaceContext, activeProfile: DaemonProfile): boolean {
  return (
    ctx.epoch === workspaceEpoch &&
    !ctx.signal.aborted &&
    activeProfile.id === ctx.profile.id &&
    activeProfile.url === ctx.profile.url
  );
}

function isAbortError(err: unknown): boolean {
  return err instanceof DOMException
    ? err.name === "AbortError"
    : typeof err === "object" && err !== null && (err as { name?: string }).name === "AbortError";
}

function resetWorkspaceLifecycle(): number {
  workspaceAbortController.abort(new DOMException("Workspace switched", "AbortError"));
  workspaceAbortController = new AbortController();
  workspaceEpoch += 1;
  projectsReqSeq = 0;
  snapshotReqSeq = 0;
  fullSnapshotApplied = 0;
  scopedSnapshotApplied = {};
  runtimeStatusReqSeq = 0;
  sshHostsLoaded = false;
  hadSynced = false;
  hadDisconnect = false;
  autoOpenedDaemonPopover = false;
  fullSyncInFlight = null;
  fullSyncPending = false;
  wsProtocolError = null;
  earlySessionFacts.clear();
  deletedSessionWatermarks.clear();
  supersededGenerations.clear();
  return workspaceEpoch;
}

function autoOpenDaemonPopoverOnInitialFailure(): void {
  if (hadSynced || autoOpenedDaemonPopover) return;
  autoOpenedDaemonPopover = true;
  const overlay = useOverlayStore.getState();
  if (!overlay.activeModal) {
    overlay.openPopover("daemon", { auto: true });
  }
}

function tryConsumeNotification(
  pending: NotificationTarget | null,
  projects: readonly Project[],
  sessions: readonly SessionSummary[],
): boolean {
  const projectId = pending?.projectId;
  if (!projectId || !projects.some((p) => p.id === projectId && !p.archived)) {
    return false;
  }
  const sessionId = pending.sessionId;
  if (
    sessionId &&
    !sessions.some((s) => s.id === sessionId && s.project_id === projectId && !s.archived)
  ) {
    return false;
  }
  const wb = useWorkbenchStore.getState();
  wb.setActiveSurface("project");
  wb.setActiveProjectId(projectId);
  if (sessionId) {
    wb.updateLayout(
      projectId,
      (prev) => focusOrOpenTerminalTab(prev, sessionId, { preview: false }),
      sessions,
    );
  }
  return true;
}

const initialProfile = getActiveDaemonProfile();

export const useHubStore = create<HubStoreState>((set, get) => ({
  activeProfile: initialProfile,
  scope: hubScopeKey(initialProfile),
  workspaceEpoch,
  health: null,
  daemonError: null,
  runtimeStatus: null,
  wsConnected: false,
  projects: [],
  presets: [],
  sessions: [],
  sshHosts: [],
  spawnError: null,
  forwardsRevision: 0,
  pendingNotification: null,
  focusedTerminalId: null,

  selectProfile: (profile, notification = null) => {
    const curr = get().activeProfile;
    if (profile.id === curr.id && profile.url === curr.url) {
      if (notification) {
        const consumed = tryConsumeNotification(notification, get().projects, get().sessions);
        set({ pendingNotification: consumed ? null : { ...notification } });
      }
      return;
    }
    const nextScope = hubScopeKey(profile);
    const wb = useWorkbenchStore.getState();
    const preview = usePreviewStore.getState();
    wb.flushPersist();
    preview.flushPersist();
    const nextEpoch = resetWorkspaceLifecycle();
    set({
      activeProfile: profile,
      scope: nextScope,
      workspaceEpoch: nextEpoch,
      health: null,
      daemonError: null,
      runtimeStatus: null,
      wsConnected: false,
      projects: [],
      presets: [],
      sessions: [],
      sshHosts: [],
      spawnError: null,
      forwardsRevision: 0,
      pendingNotification: notification ? { ...notification } : null,
      focusedTerminalId: null,
    });
    const legacyOrigin =
      typeof window !== "undefined" ? profile.url || window.location.origin : undefined;
    wb.hydrateForScope(nextScope, legacyOrigin);
    preview.hydrateForScope(nextScope);
    useDraftStore.getState().reset();
    useOverlayStore.getState().resetOverlays();
    void get().refreshData({ force: true });
  },

  clearNotification: () => set({ pendingNotification: null }),

  setSpawnError: (spawnError) => set({ spawnError }),

  setFocusedTerminalId: (focusedTerminalId) => {
    if (get().focusedTerminalId !== focusedTerminalId) {
      set({ focusedTerminalId });
    }
  },

  connectSubscriptions: () => {
    let active = true;
    void get().refreshData();

    const unsubProtoErr = harborWs.onProtocolError((message) => {
      if (!active) return;
      wsProtocolError = message;
      set({
        health: null,
        runtimeStatus: null,
        daemonError: message,
      });
    });

    const unsubStatus = harborWs.onStatus((connected) => {
      if (!active) return;
      set({ wsConnected: connected });
      if (!connected) {
        if (hadSynced) hadDisconnect = true;
      } else if (hadDisconnect) {
        hadDisconnect = false;
        void get().refreshData({ force: true });
      }
    });

    const unsubControl = harborWs.onControl((evt) => {
      if (!active) return;
      if (evt.type === "hello") {
        return;
      }
      if (evt.type === "resync_required") {
        void get().refreshData({ force: true });
      } else if (evt.type === "projects_changed") {
        void get().refreshProjects().catch(() => {});
      } else if (evt.type === "sessions_changed") {
        void get().refreshSessions(evt.project_id || undefined);
        void get().refreshRuntimeStatus();
      } else if (evt.type === "nodes_changed") {
        void get().refreshRuntimeStatus();
      } else if (evt.type === "session_state_changed") {
        if (supersededGenerations.isSuperseded(evt.session_id, evt.facts.generation)) {
          return;
        }
        if (evt.facts.process !== "running") {
          harborWs.discardOfflineInputForSession(
            evt.session_id,
            "Discarded buffered offline input: terminal process stopped",
          );
          void get().refreshRuntimeStatus();
        } else {
          harborWs.discardStaleOfflineInput(evt.session_id, evt.facts.generation);
        }
        let genChanged = false;
        set((s) => {
          const found = s.sessions.some((sess) => sess.id === evt.session_id);
          if (!found) {
            bufferEarlySessionFacts(evt.session_id, evt.facts);
            return s;
          }
          earlySessionFacts.delete(evt.session_id);
          return {
            sessions: s.sessions.map((sess) => {
              if (sess.id !== evt.session_id) return sess;
              const nextFacts = mergeMonotonicFacts(sess.facts, evt.facts, {
                sessionId: evt.session_id,
                superseded: supersededGenerations,
              });
              if (nextFacts.generation !== sess.facts.generation) {
                genChanged = true;
              }
              return { ...sess, facts: nextFacts };
            }),
          };
        });
        if (genChanged) {
          harborWs.clearSessionOffset(evt.session_id);
        }
      } else if (evt.type === "session_title_changed") {
        set((s) => ({
          sessions: s.sessions.map((sess) =>
            sess.id === evt.session_id ? { ...sess, title: evt.title } : sess,
          ),
        }));
      } else if (evt.type === "port_forwards_changed") {
        set((s) => ({ forwardsRevision: s.forwardsRevision + 1 }));
        void get().refreshRuntimeStatus();
      } else if (evt.type === "session_notification") {
        if (!document.hasFocus() || evt.session_id !== get().focusedTerminalId) {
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
      active = false;
      unsubProtoErr();
      unsubStatus();
      unsubControl();
    };
  },

  refreshProjects: async () => {
    const ctx = captureWorkspace(get().scope, get().activeProfile);
    const reqId = ++projectsReqSeq;
    const ps = await harborApi.listProjects(ctx.signal);
    if (!isCurrentWorkspace(ctx, get().activeProfile) || reqId < projectsReqSeq) return;
    useWorkbenchStore.getState().syncActiveProjectWithProjects(ps);
    const pending = get().pendingNotification;
    const consumed = tryConsumeNotification(pending, ps, get().sessions);
    set({
      projects: ps,
      ...(consumed ? { pendingNotification: null } : {}),
    });
  },

  refreshSessions: async (projectId, opts) => {
    const ctx = captureWorkspace(get().scope, get().activeProfile);
    const projectScope = projectId?.trim() || undefined;
    const request = ++snapshotReqSeq;
    const initial = new Map(get().sessions.map((s) => [s.id, s.facts.generation]));
    try {
      const snapshot = await harborApi.listSessions(projectScope, ctx.signal);
      if (!isCurrentWorkspace(ctx, get().activeProfile)) return;
      if (projectScope) {
        if (request < fullSnapshotApplied || request < (scopedSnapshotApplied[projectScope] ?? 0)) {
          return;
        }
        scopedSnapshotApplied[projectScope] = request;
      } else {
        if (request < fullSnapshotApplied) return;
        fullSnapshotApplied = request;
      }
      const prevById = new Map(get().sessions.map((s) => [s.id, s]));
      const mergedSnapshot = mergeSessionSnapshot({
        current: get().sessions,
        snapshot,
        scope: projectScope,
        request,
        initialGenerations: initial,
        scopedWatermarks: scopedSnapshotApplied,
        deletedSessionWatermarks,
        superseded: supersededGenerations,
      });
      const nextSessions = mergedSnapshot.map((sess) => ({
        ...sess,
        facts: consumeMergedFacts(sess.id, sess.facts, prevById.get(sess.id)?.facts),
      }));
      const consumed = tryConsumeNotification(get().pendingNotification, get().projects, nextSessions);
      set({
        sessions: nextSessions,
        ...(consumed ? { pendingNotification: null } : {}),
      });
      if (!projectScope && harborWs.isConnected()) {
        const liveGenerations = new Map<string, string>();
        for (const sess of nextSessions) {
          if (sess.facts.process === "running") {
            liveGenerations.set(sess.id, sess.facts.generation);
          }
        }
        harborWs.flushOfflineInputs(liveGenerations);
      }
    } catch (err) {
      if (opts?.throwOnError && isCurrentWorkspace(ctx, get().activeProfile) && !isAbortError(err)) {
        throw err;
      }
    }
  },

  refreshRuntimeStatus: async () => {
    const ctx = captureWorkspace(get().scope, get().activeProfile);
    const rtReqId = ++runtimeStatusReqSeq;
    try {
      const rt = await harborApi.runtimeStatus(ctx.signal);
      if (isCurrentWorkspace(ctx, get().activeProfile) && rtReqId >= runtimeStatusReqSeq) {
        set({ runtimeStatus: rt });
      }
    } catch {
      // ignore transient errors
    }
  },

  refreshSshHosts: async () => {
    const ctx = captureWorkspace(get().scope, get().activeProfile);
    try {
      const hosts = await harborApi.listSshHosts(ctx.signal);
      if (isCurrentWorkspace(ctx, get().activeProfile)) {
        sshHostsLoaded = true;
        set({ sshHosts: hosts });
      }
    } catch {
      // ignore transient errors
    }
  },

  ensureSshHostsLoaded: () => {
    if (get().health && !sshHostsLoaded) {
      void get().refreshSshHosts();
    }
  },

  refreshData: async (opts) => {
    if (fullSyncInFlight) {
      if (opts?.force) {
        fullSyncPending = true;
      }
      return fullSyncInFlight;
    }

    const ctx = captureWorkspace(get().scope, get().activeProfile);
    const endpointLabel =
      ctx.profile.url || (typeof window !== "undefined" ? window.location.origin : "default Hub");

    const runPass = async () => {
      if (!isCurrentWorkspace(ctx, get().activeProfile)) return;
      try {
        const h = await harborApi.health(undefined, ctx.signal);
        if (!isCurrentWorkspace(ctx, get().activeProfile)) return;
        const checked = validateHubHealth(h, endpointLabel);
        if (!checked.ok) {
          harborWs.discardAllOfflineInputs(checked.message);
          set({
            health: null,
            runtimeStatus: null,
            daemonError: checked.message,
          });
          harborWs.disconnect(true);
          autoOpenDaemonPopoverOnInitialFailure();
          return;
        }
        wsProtocolError = null;
        autoOpenedDaemonPopover = false;
        const overlay = useOverlayStore.getState();
        if (overlay.daemonPopoverAutoOpened && overlay.activePopover === "daemon") {
          overlay.closePopover();
        }
        set({
          health: checked.health,
          daemonError: null,
        });
        // Mark synced before waiting on Hello so initial WS ready does not trigger a duplicate pass.
        hadSynced = true;
        const wsReady = await harborWs.waitForReady(2000);
        if (!isCurrentWorkspace(ctx, get().activeProfile)) return;
        if (wsProtocolError) {
          return;
        }
        if (!wsReady && !harborWs.isConnected()) {
          hadDisconnect = true;
        }

        const projectsReqId = ++projectsReqSeq;
        const rtReqId = ++runtimeStatusReqSeq;
        const [ps, prs, , rt] = await Promise.all([
          harborApi.listProjects(ctx.signal),
          harborApi.listPresets(ctx.signal),
          get().refreshSessions(undefined, { throwOnError: true }),
          harborApi.runtimeStatus(ctx.signal).catch(() => null),
        ]);
        if (!isCurrentWorkspace(ctx, get().activeProfile)) return;

        const nextProjects = projectsReqId >= projectsReqSeq ? ps : get().projects;
        if (projectsReqId >= projectsReqSeq) {
          useWorkbenchStore.getState().syncActiveProjectWithProjects(ps);
        }
        const consumed = tryConsumeNotification(
          get().pendingNotification,
          nextProjects,
          get().sessions,
        );

        set((s) => ({
          projects: nextProjects,
          presets: prs,
          runtimeStatus: rtReqId >= runtimeStatusReqSeq ? rt : s.runtimeStatus,
          forwardsRevision: s.forwardsRevision + 1,
          ...(consumed ? { pendingNotification: null } : {}),
        }));
      } catch (err) {
        if (!isCurrentWorkspace(ctx, get().activeProfile)) return;
        if (isAbortError(err)) return;
        harborWs.discardAllOfflineInputs("Unable to verify terminal process after reconnect");
        harborWs.disconnect();
        let message =
          err instanceof Error && err.message && err.message !== "Failed to fetch"
            ? err.message
            : `Unable to reach Harbor Hub at ${endpointLabel}`;
        if (ctx.profile.id === "default") {
          const desktopStatus = await getDesktopDaemonStatus();
          if (!isCurrentWorkspace(ctx, get().activeProfile)) return;
          if (desktopStatus && !desktopStatus.ok && desktopStatus.message) {
            message = desktopStatus.message;
          }
        }
        set({
          health: null,
          runtimeStatus: null,
          daemonError: message,
        });
        autoOpenDaemonPopoverOnInitialFailure();
      }
    };

    const task = (async () => {
      do {
        fullSyncPending = false;
        await runPass();
      } while (fullSyncPending && isCurrentWorkspace(ctx, get().activeProfile));
    })();
    fullSyncInFlight = task;
    try {
      await task;
    } finally {
      if (fullSyncInFlight === task) {
        fullSyncInFlight = null;
      }
    }
  },

  handleRetryConnection: async () => {
    await get().refreshData({ force: true });
  },

  togglePinProject: async (project) => {
    const ctx = captureWorkspace(get().scope, get().activeProfile);
    try {
      await harborApi.updateProject(project.id, { name: null, pinned: !project.pinned }, ctx.signal);
      if (!isCurrentWorkspace(ctx, get().activeProfile)) return;
      projectsReqSeq += 1;
      await get().refreshProjects();
    } catch {
      // handled on next refresh
    }
  },

  archiveProject: async (projectId, archived) => {
    const ctx = captureWorkspace(get().scope, get().activeProfile);
    try {
      await harborApi.updateProject(projectId, { archived }, ctx.signal);
      if (!isCurrentWorkspace(ctx, get().activeProfile)) return;
      projectsReqSeq += 1;
      const wb = useWorkbenchStore.getState();
      if (archived && wb.activeProjectId === projectId) {
        const nextProj = get().projects.find((p) => p.id !== projectId && !p.archived) ?? null;
        wb.setActiveProjectId(nextProj?.id ?? null);
      } else if (!archived) {
        wb.setActiveSurface("project");
        wb.setActiveProjectId(projectId);
      }
      await get().refreshProjects();
    } catch {
      // handled on next refresh
    }
  },

  renameProject: async (projectId, name) => {
    const ctx = captureWorkspace(get().scope, get().activeProfile);
    try {
      const updated = await harborApi.updateProject(projectId, { name, pinned: null }, ctx.signal);
      if (!isCurrentWorkspace(ctx, get().activeProfile)) return;
      projectsReqSeq += 1;
      set((s) => ({
        projects: s.projects.map((p) => (p.id === updated.id ? { ...p, name: updated.name } : p)),
      }));
    } catch {
      // handled on next refresh
    }
  },

  applyProjectUpdate: (updated, expectedEpoch) => {
    if (expectedEpoch !== undefined && expectedEpoch !== workspaceEpoch) return;
    projectsReqSeq += 1;
    set((s) => ({
      projects: s.projects.map((p) =>
        p.id === updated.id ? { ...p, icon_revision: updated.icon_revision } : p,
      ),
    }));
  },

  onProjectCreated: (created, expectedEpoch) => {
    if (expectedEpoch !== undefined && expectedEpoch !== workspaceEpoch) return;
    projectsReqSeq += 1;
    set((s) => ({
      projects: [created, ...s.projects.filter((p) => p.id !== created.id)],
    }));
    const wb = useWorkbenchStore.getState();
    wb.setActiveSurface("project");
    wb.setActiveProjectId(created.id);
  },

  reorderProjects: async (orderedIds, pinSync) => {
    const ctx = captureWorkspace(get().scope, get().activeProfile);
    set((s) => {
      const byId = new Map(s.projects.map((p) => [p.id, p]));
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
      return { projects: next };
    });
    try {
      if (pinSync) {
        await harborApi.updateProject(
          pinSync.id,
          { name: null, pinned: pinSync.pinned },
          ctx.signal,
        );
        if (!isCurrentWorkspace(ctx, get().activeProfile)) return;
      }
      await harborApi.reorderProjects(orderedIds, ctx.signal);
      if (!isCurrentWorkspace(ctx, get().activeProfile)) return;
      projectsReqSeq += 1;
    } catch {
      if (!isCurrentWorkspace(ctx, get().activeProfile)) return;
      await get().refreshProjects().catch(() => {});
    }
  },

  deleteProject: async (id) => {
    const ctx = captureWorkspace(get().scope, get().activeProfile);
    const orphanedSessionIds = get()
      .sessions.filter((s) => s.project_id === id)
      .map((s) => s.id);
    try {
      await harborApi.deleteProject(id, ctx.signal);
      if (!isCurrentWorkspace(ctx, get().activeProfile)) return;
      projectsReqSeq += 1;
      const delSeq = ++snapshotReqSeq;
      scopedSnapshotApplied[id] = Math.max(scopedSnapshotApplied[id] ?? 0, delSeq);
      for (const sid of orphanedSessionIds) {
        recordDeletedSessionWatermark(sid, delSeq);
        harborWs.clearSessionOffset(sid);
      }
      usePreviewStore.getState().removeSessions(orphanedSessionIds);
      const draft = useDraftStore.getState();
      for (const sid of orphanedSessionIds) {
        draft.clearSession(sid);
      }
      useWorkbenchStore.getState().removeProjectLayout(id);
      cleanupProjectStorage(ctx.scope, id, orphanedSessionIds);
      set((s) => {
        const nextProjects = s.projects.filter((p) => p.id !== id);
        useWorkbenchStore.getState().syncActiveProjectWithProjects(nextProjects);
        return {
          projects: nextProjects,
          sessions: s.sessions.filter((sess) => sess.project_id !== id),
        };
      });
    } catch {
      // handled on next refresh
    }
  },

  spawnAndActivateSession: async (payload, splitTarget, opts) => {
    const ctx = captureWorkspace(get().scope, get().activeProfile);
    set({ spawnError: null });
    const spawnReqSeq = ++snapshotReqSeq;
    const created = await harborApi.createSession(payload, ctx.signal);
    if (!isCurrentWorkspace(ctx, get().activeProfile)) return created;
    scopedSnapshotApplied[created.project_id] = Math.max(
      scopedSnapshotApplied[created.project_id] ?? 0,
      spawnReqSeq,
    );
    const existing = get().sessions.find((s) => s.id === created.id);
    const mergedCreated: SessionSummary = {
      ...created,
      facts: consumeMergedFacts(created.id, created.facts, existing?.facts),
    };
    const nextSessions = [...get().sessions.filter((s) => s.id !== created.id), mergedCreated];
    set({ sessions: nextSessions });

    const wb = useWorkbenchStore.getState();
    const targetSurfaceKey =
      opts?.layoutKey ??
      (splitTarget && wb.activeSurface === "global" ? GLOBAL_SURFACE_KEY : null);
    const targetLayoutKey =
      targetSurfaceKey === GLOBAL_SURFACE_KEY ? GLOBAL_SURFACE_KEY : mergedCreated.project_id;
    if (targetLayoutKey !== GLOBAL_SURFACE_KEY) {
      wb.setActiveSurface("project");
      wb.setActiveProjectId(mergedCreated.project_id);
    }
    wb.updateLayout(
      targetLayoutKey,
      (prev) => {
        if (splitTarget) {
          return splitPaneWithTab(prev, splitTarget.paneId, splitTarget.direction, {
            id: terminalTabId(mergedCreated.id),
            kind: "terminal",
            sessionId: mergedCreated.id,
          }).layout;
        }
        return focusOrOpenTerminalTab(prev, mergedCreated.id, { preview: false });
      },
      nextSessions,
    );
    void get().refreshRuntimeStatus();
    return mergedCreated;
  },

  launchPresetAtLocation: async (project, preset, loc, cwdRel) => {
    const ctx = captureWorkspace(get().scope, get().activeProfile);
    try {
      await get().spawnAndActivateSession({
        project_id: project.id,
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
      if (!isCurrentWorkspace(ctx, get().activeProfile) || isAbortError(err)) return;
      set({ spawnError: err instanceof Error ? err.message : String(err) });
    }
  },

  launchShellInSession: async (base, cwdRel, splitTarget) => {
    const ctx = captureWorkspace(get().scope, get().activeProfile);
    try {
      await get().spawnAndActivateSession(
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
                ? "Node Shell"
                : null,
          commands: base.commands,
          forwards: base.forwards,
          cols: 120,
          rows: 36,
        },
        splitTarget,
      );
    } catch (err) {
      if (!isCurrentWorkspace(ctx, get().activeProfile) || isAbortError(err)) return;
      set({ spawnError: err instanceof Error ? err.message : String(err) });
    }
  },

  runCommand: async (base, cmd) => {
    const ctx = captureWorkspace(get().scope, get().activeProfile);
    try {
      await get().spawnAndActivateSession({
        project_id: base.project_id,
        node: base.node,
        forward_ssh_host:
          base.node.kind === "remote_daemon" ? (base.forward_ssh_host ?? "") : "",
        root_path: base.root_path,
        preset_id: null,
        command: "/bin/sh",
        args: ["-c", cmd.cmd],
        cwd_rel: null,
        title: cmd.name,
        commands: base.commands,
        forwards: base.forwards,
        cols: 120,
        rows: 36,
      });
    } catch (err) {
      if (!isCurrentWorkspace(ctx, get().activeProfile) || isAbortError(err)) return;
      set({ spawnError: err instanceof Error ? err.message : String(err) });
    }
  },

  tailLog: async (base, logPath) => {
    const clean = logPath.trim();
    if (!clean) return;
    const quoted = `'${clean.replaceAll("'", "'\\''")}'`;
    await get().runCommand(base, {
      name: `tail: ${clean.split("/").pop() || clean}`,
      cmd: `tail -n 100 -f ${quoted}`,
    });
  },

  renameSession: async (sessionId, title) => {
    const ctx = captureWorkspace(get().scope, get().activeProfile);
    try {
      const updated = await harborApi.updateSession(sessionId, { title }, ctx.signal);
      if (!isCurrentWorkspace(ctx, get().activeProfile)) return;
      set((s) => ({
        sessions: s.sessions.map((sess) =>
          sess.id === updated.id ? { ...sess, title: updated.title } : sess,
        ),
      }));
    } catch {
      // handled on next refresh
    }
  },

  stopSession: async (id) => {
    const ctx = captureWorkspace(get().scope, get().activeProfile);
    try {
      const stopped = await harborApi.stopSession(id, ctx.signal);
      if (!isCurrentWorkspace(ctx, get().activeProfile)) return;
      set((s) => ({
        sessions: s.sessions.map((sess) =>
          sess.id === id
            ? {
                ...stopped,
                facts: mergeMonotonicFacts(sess.facts, stopped.facts, {
                  sessionId: id,
                  superseded: supersededGenerations,
                }),
              }
            : sess,
        ),
      }));
    } catch (err) {
      if (!isCurrentWorkspace(ctx, get().activeProfile) || isAbortError(err)) return;
      set({ spawnError: err instanceof Error ? err.message : String(err) });
    }
  },

  restartSession: async (session, resume = false) => {
    const ctx = captureWorkspace(get().scope, get().activeProfile);
    try {
      const restarted = await harborApi.restartSession(session.id, resume, ctx.signal);
      if (!isCurrentWorkspace(ctx, get().activeProfile)) return;
      if (restarted.facts.generation !== session.facts.generation) {
        supersededGenerations.markSuperseded(session.id, session.facts.generation);
        harborWs.clearSessionOffset(session.id);
      }
      const nextSessions = get().sessions.map((s) =>
        s.id === restarted.id
          ? { ...restarted, facts: consumeMergedFacts(restarted.id, restarted.facts, s.facts) }
          : s,
      );
      set({ sessions: nextSessions });
      const wb = useWorkbenchStore.getState();
      const onGlobal =
        wb.activeSurface === "global" &&
        Boolean(findTabLocation(wb.layouts[GLOBAL_SURFACE_KEY]?.root, terminalTabId(restarted.id)));
      const targetLayoutKey = onGlobal ? GLOBAL_SURFACE_KEY : restarted.project_id;
      if (!onGlobal) {
        wb.setActiveSurface("project");
        wb.setActiveProjectId(restarted.project_id);
      }
      wb.updateLayout(
        targetLayoutKey,
        (prev) => focusOrOpenTerminalTab(prev, restarted.id, { preview: false }),
        nextSessions,
      );
    } catch (err) {
      if (!isCurrentWorkspace(ctx, get().activeProfile) || isAbortError(err)) return;
      set({ spawnError: err instanceof Error ? err.message : String(err) });
    }
  },

  archiveSession: async (id, archived) => {
    const ctx = captureWorkspace(get().scope, get().activeProfile);
    try {
      const updated = await harborApi.updateSession(id, { archived }, ctx.signal);
      if (!isCurrentWorkspace(ctx, get().activeProfile)) return;
      const nextSessions = get().sessions.map((s) =>
        s.id === id
          ? {
              ...updated,
              facts: mergeMonotonicFacts(s.facts, updated.facts, {
                sessionId: id,
                superseded: supersededGenerations,
              }),
            }
          : s,
      );
      set({ sessions: nextSessions });
      if (archived) {
        useWorkbenchStore.getState().reconcileAllLayouts(nextSessions);
      }
    } catch (err) {
      if (!isCurrentWorkspace(ctx, get().activeProfile) || isAbortError(err)) return;
      set({ spawnError: err instanceof Error ? err.message : String(err) });
    }
  },

  deleteSession: async (id) => {
    const ctx = captureWorkspace(get().scope, get().activeProfile);
    let deletedProjectId = get().sessions.find((s) => s.id === id)?.project_id;
    try {
      await harborApi.deleteSession(id, ctx.signal);
      if (!isCurrentWorkspace(ctx, get().activeProfile)) return;
      deletedProjectId ??= get().sessions.find((s) => s.id === id)?.project_id;
      const delSeq = ++snapshotReqSeq;
      recordDeletedSessionWatermark(id, delSeq);
      harborWs.clearSessionOffset(id);
      if (deletedProjectId) {
        scopedSnapshotApplied[deletedProjectId] = Math.max(
          scopedSnapshotApplied[deletedProjectId] ?? 0,
          delSeq,
        );
      } else {
        fullSnapshotApplied = Math.max(fullSnapshotApplied, delSeq);
      }
      const nextSessions = get().sessions.filter((s) => s.id !== id);
      set({ sessions: nextSessions });
      usePreviewStore.getState().removeSessions([id]);
      useDraftStore.getState().clearSession(id);
      useWorkbenchStore.getState().reconcileAllLayouts(nextSessions);
    } catch {
      // ignore
    }
  },

  saveSshHost: async (payload) => {
    const ctx = captureWorkspace(get().scope, get().activeProfile);
    const saved = await harborApi.saveSshHost(payload, ctx.signal);
    if (!isCurrentWorkspace(ctx, get().activeProfile)) return saved;
    const hosts = await harborApi.listSshHosts(ctx.signal);
    if (!isCurrentWorkspace(ctx, get().activeProfile)) return saved;
    set({ sshHosts: hosts });
    return saved;
  },

  sendToTui: async (text, targetSessionId) => {
    const ctx = captureWorkspace(get().scope, get().activeProfile);
    await harborApi.pasteSession(targetSessionId, { text, submit: false }, ctx.signal);
    if (!isCurrentWorkspace(ctx, get().activeProfile)) return;
    const layoutKey =
      useWorkbenchStore.getState().activeSurface === "global"
        ? "global"
        : useWorkbenchStore.getState().activeProjectId;
    if (layoutKey) {
      useWorkbenchStore
        .getState()
        .updateLayout(
          layoutKey,
          (prev) => pinTerminalTabBySession(prev, targetSessionId),
          get().sessions,
        );
    }
  },

  resetForTesting: (profile) => {
    const target = profile ?? getActiveDaemonProfile();
    const nextScope = hubScopeKey(target);
    const nextEpoch = resetWorkspaceLifecycle();
    set({
      activeProfile: target,
      scope: nextScope,
      workspaceEpoch: nextEpoch,
      health: null,
      daemonError: null,
      runtimeStatus: null,
      wsConnected: false,
      projects: [],
      presets: [],
      sessions: [],
      sshHosts: [],
      spawnError: null,
      forwardsRevision: 0,
      pendingNotification: null,
      focusedTerminalId: null,
    });
  },
}));

/** Helper exposed cleanly for notification clicks so hubProfiles + hubStore stay synchronized. */
export function handleDesktopNotificationTarget(target: NotificationTarget): void {
  if (!target?.projectId) return;
  const hub = selectNotificationHub(target);
  if (!hub) return;
  useHubStore.getState().selectProfile(hub, target);
}
