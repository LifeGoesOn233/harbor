import { act, memo, useCallback, useMemo, type ComponentType } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Project, SessionSummary } from "../generated";
import { ChunkErrorBoundary } from "../components/ChunkErrorBoundary";
import { PreviewPaneHost } from "../components/PreviewPaneHost";
import type { PreviewStageProps } from "../components/preview/types";
import { AppOverlays } from "../components/shell/AppOverlays";
import { SessionStatusProvider } from "../components/shell/SessionStatusProvider";
import { useDisplayState } from "../utils/sessionStatus";
import { createRetryableLazy } from "../utils/retryableLazy";
import { workbenchActions } from "./workbenchActions";
import { deriveWorkbenchContext } from "./workbenchSelectors";
import { useHubStore } from "./hubStore";
import { useOverlayStore } from "./overlayStore";
import { usePreviewStore } from "./previewStore";
import { useWorkbenchStore } from "./workbenchStore";
import { createEmptyLayout, focusOrOpenTerminalTab } from "../utils/workbenchLayout";

vi.mock("../api/client", () => ({
  applyDesktopZoom: () => false,
  getActiveDaemonProfile: () => ({ id: "default", name: "Local Hub", url: "" }),
  hubScopeKey: () => "",
  getDesktopDaemonStatus: vi.fn(async () => null),
  retryDesktopDaemon: vi.fn(async () => null),
  sendDesktopNotification: vi.fn(),
  selectNotificationHub: vi.fn(),
  validateHubHealth: (h: unknown) => ({ ok: true as const, health: h }),
  harborApi: {
    readSessionFile: vi.fn(),
    getSessionGitDiff: vi.fn(),
    getSessionGitCommitDiff: vi.fn(),
    getSessionGitStructuredDiff: vi.fn(),
  },
  harborWs: {
    isConnected: () => false,
    waitForReady: async () => false,
    disconnect: () => {},
    flushOfflineInputs: () => {},
    discardOfflineInputForSession: () => {},
    discardStaleOfflineInput: () => {},
    discardAllOfflineInputs: () => {},
    clearSessionOffset: () => {},
    onProtocolError: () => () => {},
    onStatus: () => () => {},
    onControl: () => () => {},
  },
}));

function makeSession(id: string, projectId: string): SessionSummary {
  return {
    id,
    project_id: projectId,
    title: id,
    workload: "shell",
    node: { kind: "local" },
    root_path: "/repo",
    preset_id: null,
    command: "bash",
    args: [],
    cwd: "/repo",
    repos: [],
    commands: [],
    forwards: [],
    archived: false,
    created_at: "2026-01-01T00:00:00Z",
    facts: {
      generation: `gen-${id}`,
      seq: 1,
      process: "running",
      turn: "idle",
      source: "none",
    },
    capabilities: {
      fs_list: true,
      fs_read: true,
      fs_write: true,
      fs_raw: true,
      fs_search: true,
      paste_image: false,
      git: false,
      forwards: false,
    },
  };
}

function makeProject(id: string): Project {
  return {
    id,
    name: id,
    locations: [
      {
        id: "loc-1",
        label: "Local",
        node: { kind: "local" },
        root_path: "/repo",
        commands: [],
        forwards: [],
      },
    ],
    pinned: false,
    archived: false,
    created_at: "2026-01-01T00:00:00Z",
  };
}

describe("store render isolation", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    useHubStore.getState().resetForTesting({ id: "default", name: "Local Hub", url: "" });
    usePreviewStore.getState().hydrateForScope("");
    useWorkbenchStore.getState().hydrateForScope("");
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
  });

  it("does not re-render unrelated memo sidebar when a background session changes state", async () => {
    const project = makeProject("p1");
    const focused = makeSession("s-focused", "p1");
    const background = makeSession("s-bg", "p1");

    useHubStore.setState({ projects: [project], sessions: [focused, background] });
    useWorkbenchStore.setState({
      activeProjectId: "p1",
      layouts: { p1: focusOrOpenTerminalTab(createEmptyLayout(), "s-focused") },
    });

    let sidebarRenders = 0;
    const SidebarProbe = memo(function SidebarProbe(_props: {
      session: SessionSummary | null;
      activeFilePath: string | null;
      onSelectFile: typeof workbenchActions.selectFileFromSidebar;
    }) {
      sidebarRenders += 1;
      return <div />;
    });

    function Harness() {
      const projects = useHubStore((s) => s.projects);
      const sessions = useHubStore((s) => s.sessions);
      const activeProjectId = useWorkbenchStore((s) => s.activeProjectId);
      const layouts = useWorkbenchStore((s) => s.layouts);
      const ctx = useMemo(
        () => deriveWorkbenchContext(projects, sessions, activeProjectId, layouts, "project"),
        [projects, sessions, activeProjectId, layouts],
      );
      return (
        <SidebarProbe
          session={ctx.focusedSession}
          activeFilePath={ctx.activePreviewFilePath}
          onSelectFile={workbenchActions.selectFileFromSidebar}
        />
      );
    }

    await act(async () => {
      root.render(<Harness />);
    });
    expect(sidebarRenders).toBe(1);

    // Mutate only the background session's facts -> SidebarProbe must keep render count at 1.
    await act(async () => {
      useHubStore.setState((s) => ({
        sessions: s.sessions.map((sess) =>
          sess.id === "s-bg" ? { ...sess, facts: { ...sess.facts, seq: 99, turn: "working" } } : sess,
        ),
      }));
    });
    expect(sidebarRenders).toBe(1);
  });

  it("does not re-render Pane B PreviewPaneHost when editing draft in Pane A", async () => {
    const session = makeSession("s1", "p1");
    const descA = { kind: "file" as const, relPath: "a.ts" };
    const descB = { kind: "file" as const, relPath: "b.ts" };

    usePreviewStore.setState({
      entries: {
        "s1::file::a.ts": {
          sessionId: "s1",
          previewKey: "file::a.ts",
          descriptor: descA,
          target: {
            kind: "file",
            data: { rel_path: "a.ts", size: 3, is_binary: false, truncated: false, content: "aaa" },
          },
          loading: false,
          error: null,
          view: { scrollTop: 0, visibleLines: 1000, selStart: null, selEnd: null },
          draftContent: null,
          editing: false,
        },
        "s1::file::b.ts": {
          sessionId: "s1",
          previewKey: "file::b.ts",
          descriptor: descB,
          target: {
            kind: "file",
            data: { rel_path: "b.ts", size: 3, is_binary: false, truncated: false, content: "bbb" },
          },
          loading: false,
          error: null,
          view: { scrollTop: 0, visibleLines: 1000, selStart: null, selEnd: null },
          draftContent: null,
          editing: false,
        },
      },
    });

    let rendersA = 0;
    let rendersB = 0;
    const ProbeA = memo(function ProbeA(props: PreviewStageProps) {
      rendersA += 1;
      return <div data-draft-a={props.draftContent ?? ""} />;
    });
    const ProbeB = memo(function ProbeB(props: PreviewStageProps) {
      rendersB += 1;
      return <div data-draft-b={props.draftContent ?? ""} />;
    });

    const tabA = {
      id: "preview:s1:file::a.ts",
      kind: "preview" as const,
      sessionId: "s1",
      previewKey: "file::a.ts",
      descriptor: descA,
    };
    const tabB = {
      id: "preview:s1:file::b.ts",
      kind: "preview" as const,
      sessionId: "s1",
      previewKey: "file::b.ts",
      descriptor: descB,
    };

    function TwoPanes() {
      const liveSessions = useMemo(() => [session], []);
      const noop = useCallback(() => {}, []);
      const noopAsync = useCallback(async () => {}, []);
      return (
        <>
          <PreviewPaneHost
            tab={tabA}
            paneId="pane-a"
            headerActionsHost={null}
            session={session}
            liveProjectSessions={liveSessions}
            effectivePasteSessionId="s1"
            onPinTab={noop}
            onToggleDiffStaged={noop}
            onSendToTui={noopAsync}
            onSendToSession={noopAsync}
            onOpenFileLink={noop}
            PreviewComponent={ProbeA}
          />
          <PreviewPaneHost
            tab={tabB}
            paneId="pane-b"
            headerActionsHost={null}
            session={session}
            liveProjectSessions={liveSessions}
            effectivePasteSessionId="s1"
            onPinTab={noop}
            onToggleDiffStaged={noop}
            onSendToTui={noopAsync}
            onSendToSession={noopAsync}
            onOpenFileLink={noop}
            PreviewComponent={ProbeB}
          />
        </>
      );
    }

    await act(async () => {
      root.render(<TwoPanes />);
    });
    expect(rendersA).toBe(1);
    expect(rendersB).toBe(1);

    await act(async () => {
      usePreviewStore.getState().setDraft("s1", "file::a.ts", "edited A", true);
    });
    expect(rendersA).toBe(2);
    expect(rendersB).toBe(1);
  });

  it("does not re-render SessionStatusProvider consumers on runtimeStatus polls with unchanged offline nodes", async () => {
    const sess = makeSession("s1", "p1");
    useHubStore.setState({ wsConnected: true, sessions: [sess], runtimeStatus: null });

    let consumerRenders = 0;
    const StatusConsumer = memo(function StatusConsumer() {
      consumerRenders += 1;
      const statusFor = useDisplayState();
      return <span data-status={statusFor(sess)} />;
    });

    await act(async () => {
      root.render(
        <SessionStatusProvider>
          <StatusConsumer />
        </SessionStatusProvider>,
      );
    });
    expect(consumerRenders).toBe(1);

    await act(async () => {
      useHubStore.setState({
        runtimeStatus: {
          version: "0.2.1",
          live_session_count: 1,
          total_session_count: 1,
          active_forward_count: 0,
          active_ssh_hosts: [],
          nodes: [
            {
              endpoint: "http://node-1:4747",
              connected: true,
              session_count: 1,
              live_session_count: 1,
              last_error: null,
            },
          ],
        },
      });
    });
    expect(consumerRenders).toBe(1);

    // Only when an endpoint flips disconnected should statusFor re-render consumers.
    await act(async () => {
      useHubStore.setState({
        runtimeStatus: {
          version: "0.2.1",
          live_session_count: 1,
          total_session_count: 1,
          active_forward_count: 0,
          active_ssh_hosts: [],
          nodes: [
            {
              endpoint: "http://node-1:4747",
              connected: false,
              session_count: 1,
              live_session_count: 0,
              last_error: "offline",
            },
          ],
        },
      });
    });
    expect(consumerRenders).toBe(2);
  });

  it("keeps closed AppOverlays unsubscribed from workspace stores and recovers Retry on lazy chunk failure", async () => {
    useOverlayStore.getState().resetOverlays();
    await act(async () => {
      root.render(<AppOverlays />);
    });
    expect(container.innerHTML).toBe("");

    // Workspace state mutations while activeModal === null mount nothing in AppOverlays.
    await act(async () => {
      useHubStore.setState({ projects: [makeProject("p1")], sessions: [makeSession("s1", "p1")] });
    });
    expect(container.innerHTML).toBe("");

    // Retryable lazy wrapper recovers cleanly after a transient rejection via Retry button.
    let fail = true;
    const lazySample = createRetryableLazy<ComponentType>(async () => {
      if (fail) {
        fail = false;
        throw new Error("Simulated chunk 404");
      }
      return {
        default: function RecoveredView() {
          return <div data-testid="recovered-lazy">Recovered</div>;
        },
      };
    });

    const ReactMod = await import("react");
    function LazyHarness({ attempt }: { attempt: string }) {
      const Comp = lazySample.getComponent(attempt);
      return <Comp />;
    }

    function RecoverableTest() {
      const id = ReactMod.useId();
      const [retrySeq, setRetrySeq] = ReactMod.useState(0);
      const attemptKey = `${id}::${retrySeq}`;
      return (
        <ChunkErrorBoundary
          variant="modal"
          title="settings"
          resetKey={attemptKey}
          onRetry={() => setRetrySeq((n) => n + 1)}
        >
          <ReactMod.Suspense fallback={<div>Loading…</div>}>
            <LazyHarness attempt={attemptKey} />
          </ReactMod.Suspense>
        </ChunkErrorBoundary>
      );
    }

    const consoleErr = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await act(async () => {
        root.render(<RecoverableTest />);
        await new Promise((r) => setTimeout(r, 15));
      });
      const retryBtn = Array.from(container.querySelectorAll("button")).find(
        (b) => b.textContent === "Retry",
      );
      expect(retryBtn).toBeDefined();

      await act(async () => {
        retryBtn!.click();
        await new Promise((r) => setTimeout(r, 15));
      });
      expect(container.querySelector('[data-testid="recovered-lazy"]')?.textContent).toBe(
        "Recovered",
      );
    } finally {
      consoleErr.mockRestore();
    }
  });
});
