import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionSummary } from "../generated";
import { EMPTY_PREVIEW_VIEW } from "../utils/previewState";
import { PreviewStage, type PreviewTarget } from "./PreviewStage";

vi.mock("../api/client", () => ({
  getActiveDaemonProfile: () => ({ id: "default", name: "Local Hub", url: "" }),
  getDesktopRuntime: () => "browser",
  getDesktopLocalHubUrl: () => "",
  openDesktopPath: vi.fn(),
  harborApi: {
    sessionRawFileUrl: (sid: string, path: string) => `/raw/${sid}/${path}`,
    getSessionFileLineChanges: vi.fn(async () => ({ added: [], modified: [], deleted_after: [] })),
    writeSessionFile: vi.fn(),
  },
}));

vi.mock("./CodeMirrorDiffView", () => ({
  CodeMirrorDiffView: () => <div data-testid="cm-diff-mock" />,
}));

vi.mock("./preview/CodeMirrorDocumentView", () => ({
  CodeMirrorDocumentView: () => <div data-testid="cm-doc-mock" />,
}));

function makeSession(): SessionSummary {
  return {
    id: "sess-prev",
    project_id: "proj-1",
    title: "Shell",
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
      git: true,
      forwards: false,
    },
  };
}

describe("PreviewStage diff fallback controls", () => {
  let rootContainer: HTMLDivElement;
  let headerHost: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    rootContainer = document.createElement("div");
    headerHost = document.createElement("div");
    document.body.appendChild(rootContainer);
    document.body.appendChild(headerHost);
    root = createRoot(rootContainer);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    rootContainer.remove();
    headerHost.remove();
  });

  function renderDiff(target: PreviewTarget) {
    return act(async () => {
      root.render(
        <PreviewStage
          embeddedHeader
          headerActionsHost={headerHost}
          target={target}
          loading={false}
          error={null}
          hasActiveSession
          session={makeSession()}
          viewKey="diff::."
          viewMeta={{ ...EMPTY_PREVIEW_VIEW, diffMode: "unified" }}
          initialScrollTop={0}
          onScrollChange={() => {}}
          onUpdateViewMeta={() => {}}
          onToggleDiffStaged={() => {}}
          onSendToTui={async () => {}}
          onSendToSession={async () => {}}
        />,
      );
      await Promise.resolve();
    });
  }

  it("hides Split toggle and marks fallback reason when only plain-text diff is available", async () => {
    await renderDiff({
      kind: "diff",
      data: {
        repo_rel_path: ".",
        file_path: "a.txt",
        staged: false,
        commit: null,
        diff: "diff --git a/a.txt b/a.txt\n@@ -1 +1 @@\n-old\n+new\n",
      },
      structured: undefined,
    });

    const buttons = Array.from(headerHost.querySelectorAll("button")).map((b) =>
      b.textContent?.trim(),
    );
    expect(buttons).not.toContain("Split");
    expect(headerHost.querySelector('[data-testid="diff-text-fallback-badge"]')?.textContent).toContain(
      "Unified",
    );
    expect(
      rootContainer.querySelector('[data-testid="diff-text-fallback-notice"]')?.textContent,
    ).toContain("Structured diff unavailable");
    expect(rootContainer.querySelector("pre.diff-viewer")?.textContent).toContain("+new");
  });

  it("shows Unified and Split toggles when structured diff files are available", async () => {
    await renderDiff({
      kind: "diff",
      data: {
        repo_rel_path: ".",
        file_path: "a.txt",
        staged: false,
        commit: null,
        diff: "",
      },
      structured: {
        repo_rel_path: ".",
        file_path: "a.txt",
        staged: false,
        commit: null,
        commit_subject: null,
        commit_author: null,
        commit_date: null,
        truncated_files: false,
        files: [
          {
            path: "a.txt",
            old_path: null,
            status: "modified",
            is_binary: false,
            old_content: "old\n",
            new_content: "new\n",
            truncated: false,
            additions: 1,
            deletions: 1,
          },
        ],
      },
    });

    const buttons = Array.from(headerHost.querySelectorAll("button")).map((b) =>
      b.textContent?.trim(),
    );
    expect(buttons).toContain("Unified");
    expect(buttons).toContain("Split");
    expect(headerHost.querySelector('[data-testid="diff-text-fallback-badge"]')).toBeNull();
  });

  it("clears draftContent to null on Cancel edit so clean closed tabs stay LRU-evictable", async () => {
    const onDraftChange = vi.fn();
    await act(async () => {
      root.render(
        <PreviewStage
          embeddedHeader
          headerActionsHost={headerHost}
          target={{
            kind: "file",
            data: {
              rel_path: "notes.txt",
              size: 8,
              is_binary: false,
              truncated: false,
              content: "original",
            },
          }}
          loading={false}
          error={null}
          hasActiveSession
          session={makeSession()}
          viewKey="sess-prev::file::notes.txt"
          viewMeta={EMPTY_PREVIEW_VIEW}
          initialScrollTop={0}
          draftContent="dirty unsaved text"
          editing
          onDraftChange={onDraftChange}
          onScrollChange={() => {}}
          onUpdateViewMeta={() => {}}
          onToggleDiffStaged={() => {}}
          onSendToTui={async () => {}}
          onSendToSession={async () => {}}
        />,
      );
      await Promise.resolve();
    });

    const cancelBtn = Array.from(headerHost.querySelectorAll("button")).find(
      (b) => b.textContent?.trim() === "Cancel",
    );
    expect(cancelBtn).toBeDefined();
    await act(async () => {
      cancelBtn!.click();
    });
    expect(onDraftChange).toHaveBeenCalledWith(null, false);
  });
});
