import { beforeEach, describe, expect, it, vi } from "vitest";
import type {
  AgentPreset,
  HealthResponse,
  Project,
  RuntimeStatusResponse,
  SessionFacts,
  SessionSummary,
  WsServerEvent,
} from "../generated";

type ControlCb = (evt: WsServerEvent) => void;
type StatusCb = (connected: boolean) => void;

const mocks = vi.hoisted(() => {
  let controlListeners: ControlCb[] = [];
  let statusListeners: StatusCb[] = [];
  let wsConnected = false;

  const harborApi = {
    health: vi.fn<() => Promise<HealthResponse>>(),
    listProjects: vi.fn<(signal?: AbortSignal) => Promise<Project[]>>(),
    listPresets: vi.fn<(signal?: AbortSignal) => Promise<AgentPreset[]>>(),
    listSessions: vi.fn<(projectId?: string, signal?: AbortSignal) => Promise<SessionSummary[]>>(),
    runtimeStatus: vi.fn<(signal?: AbortSignal) => Promise<RuntimeStatusResponse>>(),
    listSshHosts: vi.fn<(signal?: AbortSignal) => Promise<[]>>(),
    updateProject: vi.fn<
      (id: string, payload: unknown, signal?: AbortSignal) => Promise<Project>
    >(),
    deleteProject: vi.fn<(id: string, signal?: AbortSignal) => Promise<void>>(async () => {}),
    createSession: vi.fn<(payload: unknown, signal?: AbortSignal) => Promise<SessionSummary>>(),
    restartSession: vi.fn<(id: string, resume?: boolean, signal?: AbortSignal) => Promise<SessionSummary>>(),
    deleteSession: vi.fn<(id: string, signal?: AbortSignal) => Promise<void>>(async () => {}),
  };

  const harborWs = {
    isConnected: vi.fn(() => wsConnected),
    waitForReady: vi.fn(async () => true),
    disconnect: vi.fn(),
    flushOfflineInputs: vi.fn(),
    discardOfflineInputForSession: vi.fn(),
    discardStaleOfflineInput: vi.fn(),
    discardAllOfflineInputs: vi.fn(),
    clearSessionOffset: vi.fn(),
    onProtocolError: vi.fn(() => () => {}),
    onStatus: vi.fn((cb: StatusCb) => {
      statusListeners.push(cb);
      cb(wsConnected);
      return () => {
        statusListeners = statusListeners.filter((item) => item !== cb);
      };
    }),
    onControl: vi.fn((cb: ControlCb) => {
      controlListeners.push(cb);
      return () => {
        controlListeners = controlListeners.filter((item) => item !== cb);
      };
    }),
    emitControl: (evt: WsServerEvent) => {
      for (const cb of controlListeners) cb(evt);
    },
    emitStatus: (connected: boolean) => {
      wsConnected = connected;
      for (const cb of statusListeners) cb(connected);
    },
    reset: () => {
      controlListeners = [];
      statusListeners = [];
      wsConnected = false;
    },
  };

  let activeProfile = { id: "default", name: "Local Hub", url: "" };

  return {
    harborApi,
    harborWs,
    getActiveProfile: () => activeProfile,
    setActiveProfileObj: (p: { id: string; name: string; url: string }) => {
      activeProfile = p;
    },
  };
});

vi.mock("../api/client", () => ({
  getActiveDaemonProfile: () => mocks.getActiveProfile(),
  setActiveDaemonProfile: vi.fn((id: string) => {
    const next =
      id === "remote-1"
        ? { id: "remote-1", name: "Remote", url: "http://remote:4321" }
        : { id: "default", name: "Local Hub", url: "" };
    mocks.setActiveProfileObj(next);
    return next;
  }),
  hubScopeKey: (p: { id: string; url: string }) => (p.id === "default" ? "" : `:${p.url}`),
  getDesktopDaemonStatus: vi.fn(async () => null),
  retryDesktopDaemon: vi.fn(async () => null),
  sendDesktopNotification: vi.fn(),
  selectNotificationHub: vi.fn(),
  validateHubHealth: (h: HealthResponse) => ({ ok: true as const, health: h }),
  harborApi: mocks.harborApi,
  harborWs: mocks.harborWs,
}));

function makeFacts(overrides: Partial<SessionFacts> = {}): SessionFacts {
  return {
    process: "running",
    turn: "idle",
    source: "none",
    generation: "1",
    seq: 1,
    ...overrides,
  };
}

function makeProject(id: string): Project {
  return {
    id,
    name: `Project ${id}`,
    locations: [
      {
        id: "loc-1",
        label: "Local",
        node: { kind: "local" },
        root_path: `/tmp/${id}`,
        commands: [],
        forwards: [],
      },
    ],
    pinned: false,
    archived: false,
    created_at: "2026-01-01T00:00:00Z",
  };
}

function makeSession(id: string, projectId: string, facts: Partial<SessionFacts> = {}): SessionSummary {
  return {
    id,
    project_id: projectId,
    title: `Session ${id}`,
    workload: "shell",
    node: { kind: "local" },
    root_path: `/tmp/${projectId}`,
    preset_id: null,
    command: "bash",
    args: [],
    cwd: `/tmp/${projectId}`,
    repos: [],
    commands: [],
    forwards: [],
    archived: false,
    created_at: "2026-01-01T00:00:00Z",
    facts: makeFacts(facts),
    capabilities: {
      fs_list: true,
      fs_read: true,
      fs_write: true,
      fs_raw: true,
      fs_search: true,
      paste_image: true,
      git: true,
      forwards: false,
    },
  };
}

function makeHealth(): HealthResponse {
  return {
    status: "ok",
    mode: "hub",
    version: "0.2.1",
    protocol_version: 5,
    pid: 1234,
    uptime_secs: 10,
    data_dir: "/tmp/harbor",
  };
}

describe("hubStore", () => {
  beforeEach(async () => {
    window.localStorage.clear();
    mocks.harborWs.reset();
    vi.clearAllMocks();
    mocks.setActiveProfileObj({ id: "default", name: "Local Hub", url: "" });

    mocks.harborApi.health.mockResolvedValue(makeHealth());
    mocks.harborApi.listProjects.mockResolvedValue([makeProject("p1")]);
    mocks.harborApi.listPresets.mockResolvedValue([]);
    mocks.harborApi.listSessions.mockResolvedValue([makeSession("s1", "p1", { seq: 5 })]);
    mocks.harborApi.runtimeStatus.mockResolvedValue({
      version: "0.2.1",
      live_session_count: 1,
      total_session_count: 1,
      active_forward_count: 0,
      active_ssh_hosts: [],
      nodes: [],
    });

    const { useHubStore } = await import("./hubStore");
    const { useOverlayStore } = await import("./overlayStore");
    const { useWorkbenchStore } = await import("./workbenchStore");
    const { usePreviewStore } = await import("./previewStore");
    useOverlayStore.getState().resetOverlays();
    useWorkbenchStore.getState().hydrateForScope("");
    usePreviewStore.getState().hydrateForScope("");
    useHubStore.getState().resetForTesting({ id: "default", name: "Local Hub", url: "" });
  });

  it("handles targeted projects_changed vs sessions_changed events without redundant fetches", async () => {
    const { useHubStore } = await import("./hubStore");
    const disconnect = useHubStore.getState().connectSubscriptions();
    await new Promise((r) => setTimeout(r, 0));

    vi.clearAllMocks();

    mocks.harborWs.emitControl({ type: "projects_changed" });
    await new Promise((r) => setTimeout(r, 0));
    expect(mocks.harborApi.listProjects).toHaveBeenCalledTimes(1);
    expect(mocks.harborApi.listSessions).not.toHaveBeenCalled();

    mocks.harborWs.emitControl({ type: "sessions_changed", project_id: "p1" });
    await new Promise((r) => setTimeout(r, 0));
    expect(mocks.harborApi.listSessions).toHaveBeenCalledWith("p1", expect.any(AbortSignal));
    expect(mocks.harborApi.runtimeStatus).toHaveBeenCalledTimes(1);

    disconnect();
  });

  it("keeps refreshData single-flight and queues exactly one follow-up pass on resync_required", async () => {
    const { useHubStore } = await import("./hubStore");
    let resolveHealth!: (h: HealthResponse) => void;
    mocks.harborApi.health
      .mockImplementationOnce(
        () =>
          new Promise<HealthResponse>((res) => {
            resolveHealth = res;
          }),
      )
      .mockResolvedValue(makeHealth());

    const disconnect = useHubStore.getState().connectSubscriptions();
    expect(mocks.harborApi.health).toHaveBeenCalledTimes(1);

    // Emit multiple resync_required while first sync is still awaiting health.
    mocks.harborWs.emitControl({ type: "resync_required" });
    mocks.harborWs.emitControl({ type: "resync_required" });
    expect(mocks.harborApi.health).toHaveBeenCalledTimes(1);

    resolveHealth(makeHealth());
    await new Promise((r) => setTimeout(r, 20));
    expect(mocks.harborApi.health).toHaveBeenCalledTimes(2);

    disconnect();
  });

  it("ignores stale session_state_changed facts by monotonic generation/seq", async () => {
    const { useHubStore } = await import("./hubStore");
    const disconnect = useHubStore.getState().connectSubscriptions();
    await new Promise((r) => setTimeout(r, 0));

    expect(useHubStore.getState().sessions[0]?.facts.seq).toBe(5);
    mocks.harborWs.emitControl({
      type: "session_state_changed",
      session_id: "s1",
      facts: makeFacts({ generation: "1", seq: 3, process: "stopped" }),
    });
    expect(useHubStore.getState().sessions[0]?.facts.process).toBe("running");

    mocks.harborWs.emitControl({
      type: "session_state_changed",
      session_id: "s1",
      facts: makeFacts({ generation: "1", seq: 6, process: "exited", exit_code: 0 }),
    });
    expect(useHubStore.getState().sessions[0]?.facts.process).toBe("exited");
    expect(useHubStore.getState().sessions[0]?.facts.seq).toBe(6);

    disconnect();
  });

  it("clears state and hydrates workbench/preview stores when switching hub profiles", async () => {
    const { useHubStore } = await import("./hubStore");
    const { useWorkbenchStore } = await import("./workbenchStore");
    await useHubStore.getState().refreshData();
    expect(useHubStore.getState().projects).toHaveLength(1);

    // Selecting the same hub with a notification preserves cached state and focuses the target.
    useHubStore.getState().selectProfile(
      { id: "default", name: "Local Hub", url: "" },
      { projectId: "p1", sessionId: "s1" },
    );
    expect(useHubStore.getState().projects).toHaveLength(1);
    expect(useHubStore.getState().sessions).toHaveLength(1);
    expect(useWorkbenchStore.getState().activeProjectId).toBe("p1");

    useHubStore.getState().selectProfile({
      id: "remote-1",
      name: "Remote",
      url: "http://remote:4321",
    });

    expect(useHubStore.getState().scope).toBe(":http://remote:4321");
    expect(useHubStore.getState().projects).toEqual([]);
    expect(useHubStore.getState().sessions).toEqual([]);
    expect(useWorkbenchStore.getState().scope).toBe(":http://remote:4321");
  });

  it("isolates Hub B state and persisted storage when Hub A mutations resolve late", async () => {
    const { useHubStore } = await import("./hubStore");
    const { useWorkbenchStore } = await import("./workbenchStore");
    const { savePersistedWorkbenchLayouts, createEmptyLayout, focusOrOpenTerminalTab } =
      await import("../utils/workbenchLayout");
    const { collapsedProjectPrefix, sessionPreviewsKey, workbenchLayoutsKey } = await import(
      "../utils/storage"
    );

    const sharedProj = makeProject("shared-proj");
    const sharedSessA = makeSession("shared-sess", "shared-proj");
    const sharedSessB = makeSession("shared-sess-B", "shared-proj");
    const bScope = ":http://remote:4321";

    // Pre-populate Hub B's persisted layout, preview, and collapse keys with the same project/session ID.
    savePersistedWorkbenchLayouts(
      { "shared-proj": focusOrOpenTerminalTab(createEmptyLayout(), "shared-sess-B") },
      bScope,
    );
    window.localStorage.setItem(
      sessionPreviewsKey(bScope),
      JSON.stringify({
        "shared-sess": {
          tabs: [{ key: "file::B.md", descriptor: { kind: "file", relPath: "B.md" }, view: {} }],
        },
      }),
    );
    window.localStorage.setItem(`${collapsedProjectPrefix(bScope)}shared-proj`, "1");

    // Hub A starts with sharedProj & sharedSessA.
    mocks.harborApi.listProjects.mockResolvedValue([sharedProj]);
    mocks.harborApi.listSessions.mockResolvedValue([sharedSessA]);
    await useHubStore.getState().refreshData();

    let resolveDeleteA!: () => void;
    let resolveCreateA!: (s: SessionSummary) => void;
    let resolveRestartA!: (s: SessionSummary) => void;
    mocks.harborApi.deleteProject.mockImplementationOnce(
      () => new Promise<void>((res) => { resolveDeleteA = res; }),
    );
    mocks.harborApi.createSession.mockImplementationOnce(
      () => new Promise<SessionSummary>((res) => { resolveCreateA = res; }),
    );
    mocks.harborApi.restartSession.mockImplementationOnce(
      () => new Promise<SessionSummary>((res) => { resolveRestartA = res; }),
    );

    const deletePromise = useHubStore.getState().deleteProject("shared-proj");
    const createPromise = useHubStore.getState().spawnAndActivateSession({
      project_id: "shared-proj",
      node: { kind: "local" },
      forward_ssh_host: "",
      root_path: "/tmp/shared-proj",
      preset_id: "shell",
      command: null,
      args: null,
      cwd_rel: null,
      title: null,
      commands: [],
      forwards: [],
      cols: 80,
      rows: 24,
    });
    const restartPromise = useHubStore.getState().restartSession(sharedSessA, false);

    // Switch to Hub B while all three Hub A mutations are still in flight.
    mocks.harborApi.listProjects.mockResolvedValue([sharedProj]);
    mocks.harborApi.listSessions.mockResolvedValue([sharedSessB]);
    useHubStore.getState().selectProfile({
      id: "remote-1",
      name: "Remote",
      url: "http://remote:4321",
    });
    await new Promise((r) => setTimeout(r, 15));
    expect(useHubStore.getState().sessions.map((s) => s.id)).toEqual(["shared-sess-B"]);

    // Resolve all delayed Hub A mutations -> Hub B store AND localStorage must remain untouched.
    resolveDeleteA();
    resolveCreateA(makeSession("late-sess-A", "shared-proj"));
    resolveRestartA(makeSession("shared-sess", "shared-proj", { generation: "99" }));
    await Promise.all([deletePromise, createPromise, restartPromise]);

    expect(useHubStore.getState().scope).toBe(bScope);
    expect(useHubStore.getState().projects.map((p) => p.id)).toEqual(["shared-proj"]);
    expect(useHubStore.getState().sessions.map((s) => s.id)).toEqual(["shared-sess-B"]);
    expect(useWorkbenchStore.getState().layouts["shared-proj"]).toBeDefined();
    expect(window.localStorage.getItem(`${collapsedProjectPrefix(bScope)}shared-proj`)).toBe("1");
    expect(window.localStorage.getItem(sessionPreviewsKey(bScope))).toContain("B.md");
    expect(window.localStorage.getItem(workbenchLayoutsKey(bScope))).toContain("shared-sess-B");
  });

  it("surfaces initial /api/sessions failure as a retryable error and recovers on retry", async () => {
    const { useHubStore } = await import("./hubStore");
    mocks.harborApi.listSessions
      .mockRejectedValueOnce(new Error("sessions 500"))
      .mockResolvedValueOnce([makeSession("s-recovered", "p1")]);

    await useHubStore.getState().refreshData();
    expect(useHubStore.getState().daemonError).toContain("sessions 500");
    expect(useHubStore.getState().health).toBeNull();

    await useHubStore.getState().handleRetryConnection();
    expect(useHubStore.getState().daemonError).toBeNull();
    expect(useHubStore.getState().sessions.map((s) => s.id)).toEqual(["s-recovered"]);
  });

  it("preserves fast-exit facts across createSession, early WS state, and concurrent refreshSessions", async () => {
    const { useHubStore } = await import("./hubStore");
    const spawnPayload = {
      project_id: "p1",
      node: { kind: "local" as const },
      forward_ssh_host: "",
      root_path: "/tmp/p1",
      preset_id: null,
      command: "/bin/sh",
      args: ["-c", "echo done"],
      cwd_rel: null,
      title: "Echo Marker",
      commands: [],
      forwards: [],
      cols: 80,
      rows: 24,
    };

    const disconnect = useHubStore.getState().connectSubscriptions();
    await new Promise((r) => setTimeout(r, 0));

    // Case 1: session_state_changed(exited) arrives BEFORE createSession HTTP response resolves.
    let resolveSpawn1!: (s: SessionSummary) => void;
    mocks.harborApi.createSession.mockImplementationOnce(
      () => new Promise<SessionSummary>((res) => { resolveSpawn1 = res; }),
    );
    const pSpawn1 = useHubStore.getState().spawnAndActivateSession(spawnPayload);
    mocks.harborWs.emitControl({
      type: "session_state_changed",
      session_id: "fast-1",
      facts: makeFacts({ generation: "g1", seq: 2, process: "exited", turn: "ended", exit_code: 0 }),
    });
    resolveSpawn1(makeSession("fast-1", "p1", { generation: "g1", seq: 0, process: "running" }));
    await pSpawn1;
    expect(useHubStore.getState().sessions.find((s) => s.id === "fast-1")?.facts.process).toBe("exited");

    // Case 2: sessions_changed triggers refreshSessions while createSession is in flight and resolves AFTER createSession.
    let resolveSpawn2!: (s: SessionSummary) => void;
    let resolveList2!: (s: SessionSummary[]) => void;
    mocks.harborApi.createSession.mockImplementationOnce(
      () => new Promise<SessionSummary>((res) => { resolveSpawn2 = res; }),
    );
    mocks.harborApi.listSessions.mockImplementationOnce(
      () => new Promise<SessionSummary[]>((res) => { resolveList2 = res; }),
    );
    const pSpawn2 = useHubStore.getState().spawnAndActivateSession(spawnPayload);
    mocks.harborWs.emitControl({ type: "sessions_changed", project_id: "p1" });
    resolveSpawn2(makeSession("fast-2", "p1", { generation: "g2", seq: 0, process: "running" }));
    await pSpawn2;
    resolveList2([
      makeSession("fast-2", "p1", { generation: "g2", seq: 2, process: "exited", turn: "ended", exit_code: 0 }),
    ]);
    await new Promise((r) => setTimeout(r, 0));
    expect(useHubStore.getState().sessions.find((s) => s.id === "fast-2")?.facts.process).toBe("exited");

    // Case 3: refreshSessions applies exited snapshot BEFORE createSession resolves with stale running facts.
    let resolveSpawn3!: (s: SessionSummary) => void;
    mocks.harborApi.createSession.mockImplementationOnce(
      () => new Promise<SessionSummary>((res) => { resolveSpawn3 = res; }),
    );
    mocks.harborApi.listSessions.mockResolvedValueOnce([
      makeSession("fast-3", "p1", { generation: "g3", seq: 2, process: "exited", turn: "ended", exit_code: 0 }),
    ]);
    const pSpawn3 = useHubStore.getState().spawnAndActivateSession(spawnPayload);
    mocks.harborWs.emitControl({ type: "sessions_changed", project_id: "p1" });
    await new Promise((r) => setTimeout(r, 0));
    resolveSpawn3(makeSession("fast-3", "p1", { generation: "g3", seq: 0, process: "running" }));
    await pSpawn3;
    expect(useHubStore.getState().sessions.find((s) => s.id === "fast-3")?.facts.process).toBe("exited");

    disconnect();
  });

  it("aborts in-flight workspace signals on profile switch and protects project/session mutations from stale refreshes", async () => {
    const { useHubStore } = await import("./hubStore");
    const proj = makeProject("p1");
    const sess = makeSession("s1", "p1", { generation: "gen-1", seq: 2 });
    mocks.harborApi.listProjects.mockResolvedValue([proj]);
    mocks.harborApi.listSessions.mockResolvedValue([sess]);
    await useHubStore.getState().refreshData();

    // 1. In-flight refresh signal is aborted when switching Hub profiles.
    const signals: Array<AbortSignal | undefined> = [];
    mocks.harborApi.listProjects.mockImplementationOnce(
      (signal?: AbortSignal) =>
        new Promise<Project[]>(() => {
          signals.push(signal);
        }),
    );
    void useHubStore.getState().refreshProjects();
    expect(signals[0]?.aborted).toBe(false);
    useHubStore.getState().selectProfile({
      id: "remote-1",
      name: "Remote",
      url: "http://remote:4321",
    });
    expect(signals[0]?.aborted).toBe(true);

    // 2. Stale refreshProjects must not overwrite renameProject or resurrect deleteProject.
    useHubStore.getState().resetForTesting({ id: "default", name: "Local Hub", url: "" });
    mocks.harborApi.listProjects.mockResolvedValue([proj]);
    mocks.harborApi.listSessions.mockResolvedValue([sess]);
    await useHubStore.getState().refreshData();

    let resolveSlowProjects!: (ps: Project[]) => void;
    mocks.harborApi.listProjects.mockImplementationOnce(
      () => new Promise<Project[]>((res) => { resolveSlowProjects = res; }),
    );
    mocks.harborApi.updateProject.mockResolvedValueOnce({ ...proj, name: "Renamed p1" });
    const slowRefresh = useHubStore.getState().refreshProjects();
    await useHubStore.getState().renameProject("p1", "Renamed p1");
    resolveSlowProjects([proj]);
    await slowRefresh;
    expect(useHubStore.getState().projects[0]?.name).toBe("Renamed p1");

    mocks.harborApi.listProjects.mockImplementationOnce(
      () => new Promise<Project[]>((res) => { resolveSlowProjects = res; }),
    );
    const slowRefresh2 = useHubStore.getState().refreshProjects();
    await useHubStore.getState().deleteProject("p1");
    resolveSlowProjects([proj]);
    await slowRefresh2;
    expect(useHubStore.getState().projects).toEqual([]);

    // 3. Restart marks old generation superseded and clears PTY offset; deleteSession watermark blocks stale full snapshot.
    mocks.harborApi.listProjects.mockResolvedValue([proj]);
    mocks.harborApi.listSessions.mockResolvedValue([sess]);
    await useHubStore.getState().refreshData();
    const disconnect = useHubStore.getState().connectSubscriptions();
    mocks.harborApi.restartSession.mockResolvedValueOnce(
      makeSession("s1", "p1", { generation: "gen-2", seq: 0, process: "running" }),
    );
    await useHubStore.getState().restartSession(sess, false);
    expect(mocks.harborWs.clearSessionOffset).toHaveBeenCalledWith("s1");

    mocks.harborWs.emitControl({
      type: "session_state_changed",
      session_id: "s1",
      facts: makeFacts({ generation: "gen-1", seq: 99, process: "stopped" }),
    });
    expect(useHubStore.getState().sessions[0]?.facts.generation).toBe("gen-2");
    expect(useHubStore.getState().sessions[0]?.facts.process).toBe("running");

    let resolveStaleSnap!: (list: SessionSummary[]) => void;
    mocks.harborApi.listSessions.mockImplementationOnce(
      () => new Promise<SessionSummary[]>((res) => { resolveStaleSnap = res; }),
    );
    const staleFull = useHubStore.getState().refreshSessions();
    await useHubStore.getState().deleteSession("s1");
    resolveStaleSnap([sess]);
    await staleFull;
    expect(useHubStore.getState().sessions).toEqual([]);
    disconnect();
  });

  it("auto-opens daemon popover on initial failure, stays closed if dismissed, and auto-closes on recovery", async () => {
    const { useHubStore } = await import("./hubStore");
    const { useOverlayStore } = await import("./overlayStore");

    mocks.harborApi.health.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    await useHubStore.getState().refreshData();
    expect(useHubStore.getState().daemonError).toContain("Unable to reach Harbor Hub");
    expect(useOverlayStore.getState().activePopover).toBe("daemon");

    // Dismissing manually must not re-open on repeated connection failure.
    useOverlayStore.getState().closePopover();
    mocks.harborApi.health.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    await useHubStore.getState().handleRetryConnection();
    expect(useOverlayStore.getState().activePopover).toBeNull();

    // Manually re-opening the popover is preserved after connection succeeds.
    useOverlayStore.getState().openPopover("daemon");
    mocks.harborApi.health.mockResolvedValueOnce(makeHealth());
    await useHubStore.getState().refreshData();
    expect(useHubStore.getState().daemonError).toBeNull();
    expect(useOverlayStore.getState().activePopover).toBe("daemon");

    // Fresh workspace epoch: auto-opened popover auto-closes once connection succeeds.
    useOverlayStore.getState().resetOverlays();
    useHubStore.getState().resetForTesting({ id: "default", name: "Local Hub", url: "" });
    mocks.harborApi.health.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    await useHubStore.getState().refreshData();
    expect(useOverlayStore.getState().activePopover).toBe("daemon");

    mocks.harborApi.health.mockResolvedValueOnce(makeHealth());
    await useHubStore.getState().handleRetryConnection();
    expect(useHubStore.getState().daemonError).toBeNull();
    expect(useOverlayStore.getState().activePopover).toBeNull();
  });
});
