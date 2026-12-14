import { act, createRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionSummary } from "../../generated";
import { MarkdownPreviewBody } from "./MarkdownPreviewBody";

vi.mock("../../api/client", () => ({
  getActiveDaemonProfile: () => ({ id: "remote-hub", name: "Remote Hub", url: "http://remote:4747" }),
  getDefaultDaemonProfile: () => ({ id: "default", name: "Local Hub", url: "http://127.0.0.1:4747" }),
  getDesktopRuntime: () => "electron",
  getDesktopLocalHubUrl: () => "http://127.0.0.1:4747",
  canOpenLocalPath: () => true,
  canPickDirectory: () => true,
  openDesktopPath: vi.fn(),
  pickDesktopDirectory: vi.fn(),
  harborApi: {
    sessionRawFileUrl: (sid: string, path: string) => `/raw/${sid}/${path}`,
  },
}));

function makeRemoteSession(): SessionSummary {
  return {
    id: "sess-md",
    project_id: "proj-1",
    title: "Remote",
    workload: "shell",
    node: { kind: "remote_daemon", endpoint: "http://remote:4748" },
    root_path: "/srv/repo",
    preset_id: null,
    command: "bash",
    args: [],
    cwd: "/srv/repo",
    repos: [],
    commands: [],
    forwards: [],
    archived: false,
    created_at: "2026-01-01T00:00:00Z",
    facts: {
      generation: "g-md",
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

describe("MarkdownPreviewBody macOS Option A links", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
  });

  it("annotates workspace tooltips, shows toast for out-of-workspace remote paths, and preserves Ctrl+Click context menu", async () => {
    const onOpenFileLink = vi.fn();
    const onShowToast = vi.fn();
    const onContextMenu = vi.fn();
    const viewerRef = createRef<HTMLDivElement>();

    await act(async () => {
      root.render(
        <MarkdownPreviewBody
          viewKey="md::docs/README.md"
          fileRelPath="docs/README.md"
          fileContent={"[ADR](./adr.md)\n[HostLog](/var/log/harbor.log)"}
          session={makeRemoteSession()}
          loading={false}
          editing={false}
          initialScrollTop={0}
          viewerRef={viewerRef}
          onScroll={() => {}}
          onOpenFileLink={onOpenFileLink}
          onImageLightbox={() => {}}
          onContextMenu={onContextMenu}
          onShowToast={onShowToast}
        />,
      );
    });

    const anchors = Array.from(host.querySelectorAll("a"));
    expect(anchors).toHaveLength(2);
    expect(anchors[0]!.title).toContain("Click to open docs/adr.md");
    expect(anchors[1]!.title).toContain("cannot be opened locally");

    await act(async () => {
      anchors[0]!.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    });
    expect(onOpenFileLink).toHaveBeenCalledWith("docs/adr.md", {
      startLine: undefined,
      endLine: undefined,
    });

    await act(async () => {
      anchors[1]!.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    });
    expect(onShowToast).toHaveBeenCalledTimes(1);
    expect(onShowToast.mock.calls[0]![0]).toContain("/var/log/harbor.log");

    // Ctrl+Click / secondary click contextmenu remains wired for Harbor preview context actions.
    await act(async () => {
      anchors[0]!.dispatchEvent(
        new MouseEvent("contextmenu", { bubbles: true, cancelable: true, ctrlKey: true, clientX: 25, clientY: 35 }),
      );
    });
    expect(onContextMenu).toHaveBeenCalledWith(25, 35, "");
  });
});
