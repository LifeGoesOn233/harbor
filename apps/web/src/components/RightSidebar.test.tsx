import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RepoGitStatus, SessionSummary } from "../generated";
import { RightSidebar } from "./RightSidebar";

const apiMocks = vi.hoisted(() => ({
  listSessionFiles: vi.fn(),
  getSessionGitStatus: vi.fn(),
  getSessionGitLog: vi.fn(),
  getSessionGitBranches: vi.fn(),
  commitSessionGit: vi.fn(),
  stageSessionGit: vi.fn(),
  unstageSessionGit: vi.fn(),
  discardSessionGit: vi.fn(),
  checkoutSessionGit: vi.fn(),
  syncSessionGit: vi.fn(),
}));

const hubScopeState = vi.hoisted(() => ({ scope: "" }));

vi.mock("../api/client", () => ({
  getActiveDaemonProfile: () => ({ id: "default", name: "Local Hub", url: "" }),
  getDesktopRuntime: () => "browser",
  getDesktopLocalHubUrl: () => "",
  openDesktopPath: vi.fn(),
  hubScopeKey: () => hubScopeState.scope,
  harborApi: apiMocks,
}));

vi.mock("../stores/hubStore", () => ({
  useHubStore: (selector: (s: { scope: string }) => string) =>
    selector({ scope: hubScopeState.scope }),
}));

vi.mock("./TodoPanel", () => ({
  TodoPanel: () => <div data-testid="todo-mock" />,
}));

function makeSession(id: string): SessionSummary {
  return {
    id,
    project_id: "proj-git",
    title: `Session ${id}`,
    workload: "shell",
    node: { kind: "local" },
    root_path: `/repo/${id}`,
    preset_id: null,
    command: "bash",
    args: [],
    cwd: `/repo/${id}`,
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
      git: true,
      forwards: false,
    },
  };
}

function makeRepoStatus(): RepoGitStatus {
  return {
    name: "root",
    rel_path: ".",
    branch: "main",
    ahead: 0,
    behind: 0,
    is_worktree: false,
    common_git_dir: null,
    changes: [{ path: "src/app.ts", old_path: null, status: "modified", staged: false, unstaged: true }],
  };
}

describe("RightSidebar Git isolation across sessions and Hubs", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    vi.clearAllMocks();
    hubScopeState.scope = "";
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);

    apiMocks.listSessionFiles.mockResolvedValue({
      rel_path: "",
      entries: [],
      truncated: false,
    });
    apiMocks.getSessionGitStatus.mockResolvedValue({
      repos: [makeRepoStatus()],
    });
    apiMocks.getSessionGitLog.mockResolvedValue({
      commits: [],
      truncated: false,
    });
    apiMocks.getSessionGitBranches.mockResolvedValue({
      branches: [],
      detached: false,
      current: "main",
    });
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
  });

  function renderSidebar(session: SessionSummary, requestedTabSeq = 1) {
    return act(async () => {
      root.render(
        <RightSidebar
          session={session}
          activeFilePath={null}
          requestedTab={{ tab: "git", seq: requestedTabSeq }}
          onOpenNewSession={() => {}}
          onSelectFile={() => {}}
          onSelectDiff={() => {}}
          onSelectCommitDiff={() => {}}
          onQuickPasteRef={() => {}}
        />,
      );
      await Promise.resolve();
    });
  }

  function setInputValue(input: HTMLInputElement, value: string) {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    setter?.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new Event("change", { bubbles: true }));
  }

  it("keeps commit draft, feedback, and busy state isolated when Session A commit resolves after switching to Session B", async () => {
    const sessionA = makeSession("sess-A");
    const sessionB = makeSession("sess-B");

    let resolveCommitA!: (res: { summary: string }) => void;
    apiMocks.commitSessionGit.mockImplementationOnce(
      () => new Promise<{ summary: string }>((res) => { resolveCommitA = res; }),
    );

    await renderSidebar(sessionA, 1);

    const inputA = container.querySelector<HTMLInputElement>('input[placeholder="Commit message…"]')!;
    await act(async () => {
      setInputValue(inputA, "message-A");
    });
    const commitBtnA = Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find((b) =>
      b.textContent?.includes("Commit"),
    )!;
    await act(async () => {
      commitBtnA.click();
    });
    expect(apiMocks.commitSessionGit).toHaveBeenCalledTimes(1);

    // Switch to Session B while Session A's commit is still in flight.
    await renderSidebar(sessionB, 1);
    const inputB = container.querySelector<HTMLInputElement>('input[placeholder="Commit message…"]')!;
    const commitBtnB = Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find((b) =>
      b.textContent?.includes("Commit"),
    )!;
    await act(async () => {
      setInputValue(inputB, "message-B");
    });
    expect(inputB.value).toBe("message-B");
    expect(commitBtnB.disabled).toBe(false);

    // Resolve Session A's delayed commit while Session B is active.
    await act(async () => {
      resolveCommitA({ summary: "Committed A" });
      await Promise.resolve();
      await Promise.resolve();
    });

    // Session B's draft, feedback, and button state MUST be completely unaffected.
    const inputBAfter = container.querySelector<HTMLInputElement>(
      'input[placeholder="Commit message…"]',
    )!;
    const commitBtnBAfter = Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find(
      (b) => b.textContent?.includes("Commit"),
    )!;
    expect(inputBAfter.value).toBe("message-B");
    expect(commitBtnBAfter.disabled).toBe(false);
    expect(container.textContent).not.toContain("Committed A");

    // Switching back to Session A reveals cleared draft and its own feedback.
    await renderSidebar(sessionA, 1);
    const inputAAfter = container.querySelector<HTMLInputElement>(
      'input[placeholder="Commit message…"]',
    )!;
    expect(inputAAfter.value).toBe("");
    expect(container.textContent).toContain("Committed A");
  });

  it("aborts in-flight Git status/log fetches when switching sessions and allows reloading logs on retry", async () => {
    const sessionA = makeSession("sess-abort-A");
    const sessionB = makeSession("sess-abort-B");
    const signals: Array<AbortSignal | undefined> = [];

    apiMocks.getSessionGitLog
      .mockImplementationOnce((_sid, _repo, _limit, signal?: AbortSignal) => {
        signals.push(signal);
        return new Promise(() => {});
      })
      .mockResolvedValueOnce({
        commits: [
          {
            hash: "abc1234567",
            short_hash: "abc1234",
            subject: "fresh log commit",
            author: "dev",
            relative_date: "1m ago",
          },
        ],
        truncated: false,
      });

    await renderSidebar(sessionA, 1);
    expect(signals[0]?.aborted).toBe(false);

    await renderSidebar(sessionB, 1);
    expect(signals[0]?.aborted).toBe(true);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 10));
    });
    expect(container.textContent).toContain("fresh log commit");
  });
});
