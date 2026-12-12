import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionSummary } from "../generated";
import { TodoPanel } from "./TodoPanel";

const todoApiMocks = vi.hoisted(() => ({
  listSessionFiles: vi.fn(),
  quickOpenSessionFiles: vi.fn(),
  readSessionFile: vi.fn(),
  writeSessionFile: vi.fn(),
}));

vi.mock("../api/client", () => ({
  getActiveDaemonProfile: () => ({ id: "default", name: "Local Hub", url: "" }),
  hubScopeKey: () => "",
  getDesktopDaemonStatus: vi.fn(async () => null),
  retryDesktopDaemon: vi.fn(async () => null),
  sendDesktopNotification: vi.fn(),
  selectNotificationHub: vi.fn(),
  validateHubHealth: (h: unknown) => ({ ok: true as const, health: h }),
  harborApi: todoApiMocks,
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

function makeTodoSession(): SessionSummary {
  return {
    id: "sess-todo",
    project_id: "proj-1",
    title: "Todo Session",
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
      generation: "gen-1",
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

describe("TodoPanel file isolation", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    vi.clearAllMocks();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
  });

  it("never lets a delayed save from TODO-A overwrite TODO-B on subsequent toggle", async () => {
    const fileA = "# A\n- [ ] A task one\n- [ ] A task two\n";
    const fileB = "# B\n- [ ] B task one\n";

    todoApiMocks.quickOpenSessionFiles.mockResolvedValue({
      files: ["TODO.md", "docs/TODO-B.md"],
    });
    todoApiMocks.readSessionFile.mockImplementation(async (_sid: string, relPath: string) => ({
      rel_path: relPath,
      size: relPath === "TODO.md" ? fileA.length : fileB.length,
      is_binary: false,
      truncated: false,
      content: relPath === "TODO.md" ? fileA : fileB,
    }));

    let resolveWriteA!: () => void;
    todoApiMocks.writeSessionFile
      .mockImplementationOnce(
        () =>
          new Promise<void>((res) => {
            resolveWriteA = res;
          }),
      )
      .mockResolvedValueOnce(undefined);

    await act(async () => {
      root.render(
        <TodoPanel
          session={makeTodoSession()}
          onOpenFile={() => {}}
          onSendToTui={() => {}}
        />,
      );
      await new Promise((r) => setTimeout(r, 15));
    });

    // Toggle first task in TODO.md (save A stays in-flight).
    const btnA = container.querySelector(
      'button[aria-label*="A task one"]',
    ) as HTMLButtonElement | null;
    expect(btnA).not.toBeNull();
    await act(async () => {
      btnA!.click();
    });

    // Switch dropdown to docs/TODO-B.md and wait for B to load.
    const select = container.querySelector("select.todo-file-select") as HTMLSelectElement | null;
    expect(select).not.toBeNull();
    await act(async () => {
      select!.value = "docs/TODO-B.md";
      select!.dispatchEvent(new Event("change", { bubbles: true }));
      await new Promise((r) => setTimeout(r, 15));
    });
    expect(container.textContent).toContain("B task one");

    // Resolve delayed write A -> UI stays on TODO-B content.
    await act(async () => {
      resolveWriteA();
      await new Promise((r) => setTimeout(r, 10));
    });

    // Toggle B's task -> second write must target docs/TODO-B.md with B's complete body only.
    const btnB = container.querySelector(
      'button[aria-label*="B task one"]',
    ) as HTMLButtonElement | null;
    expect(btnB).not.toBeNull();
    await act(async () => {
      btnB!.click();
      await new Promise((r) => setTimeout(r, 10));
    });

    expect(todoApiMocks.writeSessionFile).toHaveBeenCalledTimes(2);
    expect(todoApiMocks.writeSessionFile.mock.calls[1]).toEqual([
      "sess-todo",
      {
        path: "docs/TODO-B.md",
        content: "# B\n- [x] B task one\n",
      },
    ]);
  });

  it("hides old session tasks and emits zero writes to session B while B is loading", async () => {
    const sessA = makeTodoSession();
    const sessB: SessionSummary = { ...makeTodoSession(), id: "sess-b", title: "Session B" };

    let resolveScanB!: (v: { files: string[] }) => void;
    todoApiMocks.quickOpenSessionFiles
      .mockResolvedValueOnce({ files: ["TODO.md"] })
      .mockImplementationOnce(
        () =>
          new Promise<{ files: string[] }>((res) => {
            resolveScanB = res;
          }),
      );
    todoApiMocks.readSessionFile.mockImplementation(async (sid: string) => ({
      rel_path: "TODO.md",
      size: 20,
      is_binary: false,
      truncated: false,
      content: sid === "sess-todo" ? "- [ ] Session A task\n" : "- [ ] Session B task\n",
    }));

    await act(async () => {
      root.render(<TodoPanel session={sessA} onOpenFile={() => {}} onSendToTui={() => {}} />);
      await new Promise((r) => setTimeout(r, 15));
    });
    expect(container.textContent).toContain("Session A task");

    // Switch to slow Session B -> Session A content disappears immediately while scanning B.
    await act(async () => {
      root.render(<TodoPanel session={sessB} onOpenFile={() => {}} onSendToTui={() => {}} />);
    });
    expect(container.textContent).not.toContain("Session A task");
    expect(container.querySelector(".todo-check-btn")).toBeNull();
    expect(todoApiMocks.writeSessionFile).not.toHaveBeenCalled();

    await act(async () => {
      resolveScanB({ files: ["TODO.md"] });
      await new Promise((r) => setTimeout(r, 15));
    });
    expect(container.textContent).toContain("Session B task");
    expect(todoApiMocks.writeSessionFile).not.toHaveBeenCalled();
  });

  it("renders truncated TODO files as read-only and never overwrites file tail", async () => {
    todoApiMocks.quickOpenSessionFiles.mockResolvedValue({ files: ["TODO.md"] });
    todoApiMocks.readSessionFile.mockResolvedValue({
      rel_path: "TODO.md",
      size: 2_000_000,
      is_binary: false,
      truncated: true,
      content: "# Large\n- [ ] Truncated prefix item\n",
    });

    await act(async () => {
      root.render(
        <TodoPanel session={makeTodoSession()} onOpenFile={() => {}} onSendToTui={() => {}} />,
      );
      await new Promise((r) => setTimeout(r, 15));
    });

    expect(container.querySelector('[data-testid="todo-truncated-notice"]')).not.toBeNull();
    const checkBtn = container.querySelector(".todo-check-btn") as HTMLButtonElement | null;
    expect(checkBtn).not.toBeNull();
    expect(checkBtn!.disabled).toBe(true);
    await act(async () => {
      checkBtn!.click();
    });
    expect(todoApiMocks.writeSessionFile).not.toHaveBeenCalled();
  });

  it("preserves both toggles when refreshing mid-save before second checkbox click", async () => {
    let diskContent = "# Tasks\n- [ ] Task A\n- [ ] Task B\n";
    let resolveFirstWrite!: () => void;
    let writeCount = 0;

    todoApiMocks.quickOpenSessionFiles.mockResolvedValue({ files: ["TODO.md"] });
    todoApiMocks.readSessionFile.mockImplementation(async () => ({
      rel_path: "TODO.md",
      size: diskContent.length,
      is_binary: false,
      truncated: false,
      content: diskContent,
    }));
    todoApiMocks.writeSessionFile.mockImplementation(
      async (_sid: string, body: { path: string; content: string }) => {
        writeCount += 1;
        if (writeCount === 1) {
          await new Promise<void>((res) => {
            resolveFirstWrite = () => {
              diskContent = body.content;
              res();
            };
          });
        } else {
          diskContent = body.content;
        }
      },
    );

    await act(async () => {
      root.render(
        <TodoPanel session={makeTodoSession()} onOpenFile={() => {}} onSendToTui={() => {}} />,
      );
      await new Promise((r) => setTimeout(r, 15));
    });

    // Click Task A (first write stays deferred).
    const btnA = container.querySelector('button[aria-label*="Task A"]') as HTMLButtonElement;
    await act(async () => {
      btnA.click();
    });

    // Click Refresh while first write is still in flight.
    const reloadBtn = container.querySelector('button[aria-label="Reload TODO"]') as HTMLButtonElement;
    await act(async () => {
      reloadBtn.click();
    });

    // Click Task B -> queues cleanly behind Write A and reads latestContent once A commits.
    const btnB = container.querySelector('button[aria-label*="Task B"]') as HTMLButtonElement;
    await act(async () => {
      btnB.click();
    });

    await act(async () => {
      resolveFirstWrite();
      await new Promise((r) => setTimeout(r, 25));
    });

    expect(todoApiMocks.writeSessionFile).toHaveBeenCalledTimes(2);
    expect(diskContent).toBe("# Tasks\n- [x] Task A\n- [x] Task B\n");
  });

  it("aborts queued toggle before calling writeSessionFile if workspaceEpoch changes mid-queue", async () => {
    todoApiMocks.quickOpenSessionFiles.mockResolvedValue({ files: ["TODO.md"] });
    todoApiMocks.readSessionFile.mockResolvedValue({
      rel_path: "TODO.md",
      size: 32,
      is_binary: false,
      truncated: false,
      content: "# Tasks\n- [ ] Task A\n- [ ] Task B\n",
    });

    let resolveWriteA!: () => void;
    todoApiMocks.writeSessionFile.mockImplementationOnce(
      () => new Promise<void>((res) => { resolveWriteA = res; }),
    );

    await act(async () => {
      root.render(
        <TodoPanel session={makeTodoSession()} onOpenFile={() => {}} onSendToTui={() => {}} />,
      );
      await new Promise((r) => setTimeout(r, 15));
    });

    const btnA = container.querySelector('button[aria-label*="Task A"]') as HTMLButtonElement;
    const btnB = container.querySelector('button[aria-label*="Task B"]') as HTMLButtonElement;
    await act(async () => {
      btnA.click();
      btnB.click();
    });
    expect(todoApiMocks.writeSessionFile).toHaveBeenCalledTimes(1);

    const { useHubStore } = await import("../stores/hubStore");
    await act(async () => {
      useHubStore.getState().selectProfile({
        id: "hub-b",
        name: "Hub B",
        url: "http://127.0.0.1:4999",
      });
    });

    await act(async () => {
      resolveWriteA();
      await new Promise((r) => setTimeout(r, 15));
    });
    // Second queued toggle must bail BEFORE invoking writeSessionFile against Hub B.
    expect(todoApiMocks.writeSessionFile).toHaveBeenCalledTimes(1);
    await act(async () => {
      useHubStore.getState().resetForTesting({ id: "default", name: "Local Hub", url: "" });
    });
  });
});
