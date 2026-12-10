import { beforeEach, describe, expect, it } from "vitest";
import type { SessionSummary } from "../generated";
import {
  activeTabInPane,
  closeAllPreviewTabs,
  closeOtherTabsInPane,
  closeTabInLayout,
  createEmptyLayout,
  findPane,
  findTabLocation,
  focusOrOpenTerminalTab,
  listPanes,
  loadPersistedWorkbenchLayouts,
  moveTab,
  openPreviewTabOptionA,
  openSurfaceTab,
  openTabAtZone,
  previewTabId,
  reconcileLayoutWithSessions,
  savePersistedWorkbenchLayouts,
  splitPaneWithTab,
  terminalTabId,
  updateSplitRatio,
} from "./workbenchLayout";

function makeSession(id: string): SessionSummary {
  return {
    id,
    project_id: "proj-1",
    title: id,
    workload: "shell",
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
    node: { kind: "local" },
    root_path: "/repo",
    preset_id: null,
    command: "bash",
    args: [],
    cwd: "/repo",
    facts: {
      generation: `gen-${id}`,
      seq: 1,
      process: "running",
      turn: "idle",
      source: "none",
    },
    repos: [],
    commands: [],
    forwards: [],
    archived: false,
    created_at: "2026-01-01T00:00:00Z",
  };
}

function makePreviewTab(sessionId: string, relPath: string, isPreview?: boolean) {
  const descriptor = { kind: "file" as const, relPath };
  const previewKey = `file::${relPath}`;
  return {
    id: previewTabId(sessionId, previewKey),
    kind: "preview" as const,
    sessionId,
    previewKey,
    descriptor,
    ...(isPreview ? { isPreview: true } : {}),
  };
}

describe("workbenchLayout", () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  it("creates an empty layout and supports ephemeral preview replacement & pinning for terminal tabs", () => {
    let layout = createEmptyLayout();
    expect(listPanes(layout.root)).toHaveLength(1);
    expect(activeTabInPane(findPane(layout.root, "pane-root"))).toBeNull();

    layout = focusOrOpenTerminalTab(layout, "s1", { preview: true });
    expect(layout.lastFocusedSessionId).toBe("s1");
    expect(findTabLocation(layout.root, terminalTabId("s1"))?.tab.isPreview).toBe(true);

    // A second preview terminal replaces the first ephemeral preview terminal in place
    layout = focusOrOpenTerminalTab(layout, "s2", { preview: true });
    expect(findTabLocation(layout.root, terminalTabId("s1"))).toBeNull();
    expect(findTabLocation(layout.root, terminalTabId("s2"))?.tab.isPreview).toBe(true);

    // Focusing an existing preview tab with preview:false pins it
    layout = focusOrOpenTerminalTab(layout, "s2", { preview: false });
    expect(findTabLocation(layout.root, terminalTabId("s2"))?.tab.isPreview).toBeUndefined();

    // Opening a new preview tab never overwrites pinned s2
    layout = focusOrOpenTerminalTab(layout, "s3", { preview: true });
    const pane = findPane(layout.root, layout.focusedPaneId)!;
    expect(pane.tabs.map((t) => t.id)).toEqual([terminalTabId("s2"), terminalTabId("s3")]);
  });

  it("auto-splits on first preview (Option A), reuses preview pane, and replaces preview slot", () => {
    let layout = focusOrOpenTerminalTab(createEmptyLayout(), "s1");

    // Opening a preview alongside an occupied terminal pane auto-splits horizontally at 0.55
    layout = openPreviewTabOptionA(layout, makePreviewTab("s1", "a.ts", true));
    expect(layout.root.type).toBe("split");
    if (layout.root.type === "split") {
      expect(layout.root.direction).toBe("horizontal");
      expect(layout.root.ratio).toBe(0.55);
    }
    const panesAfterSplit = listPanes(layout.root);
    expect(panesAfterSplit).toHaveLength(2);
    expect(panesAfterSplit[1].tabs).toHaveLength(1);

    // Next ephemeral preview reuses that preview pane and replaces the preview tab
    layout = openPreviewTabOptionA(layout, makePreviewTab("s1", "b.ts", true));
    expect(listPanes(layout.root)).toHaveLength(2);
    expect(findTabLocation(layout.root, previewTabId("s1", "file::a.ts"))).toBeNull();
    expect(findTabLocation(layout.root, previewTabId("s1", "file::b.ts"))?.tab.isPreview).toBe(
      true,
    );

    // Explicit open pins existing tab, and another preview appends instead of overwriting pinned tab
    layout = openPreviewTabOptionA(layout, makePreviewTab("s1", "b.ts", false));
    expect(findTabLocation(layout.root, previewTabId("s1", "file::b.ts"))?.tab.isPreview).toBeUndefined();
    layout = openPreviewTabOptionA(layout, makePreviewTab("s1", "c.ts", true));
    expect(listPanes(layout.root)[1].tabs.map((t) => t.id)).toEqual([
      previewTabId("s1", "file::b.ts"),
      previewTabId("s1", "file::c.ts"),
    ]);
  });

  it("moves, reorders, splits, and prunes empty panes cleanly", () => {
    let layout = focusOrOpenTerminalTab(createEmptyLayout(), "s1");
    layout = focusOrOpenTerminalTab(layout, "s2");
    layout = focusOrOpenTerminalTab(layout, "s3", { preview: true });

    // Reorder s3 before s1 inside the same pane; moving pins the tab
    layout = moveTab(layout, "pane-root", terminalTabId("s3"), "pane-root", "center", terminalTabId("s1"));
    expect(findPane(layout.root, "pane-root")?.tabs.map((t) => t.id)).toEqual([
      terminalTabId("s3"),
      terminalTabId("s1"),
      terminalTabId("s2"),
    ]);
    expect(findTabLocation(layout.root, terminalTabId("s3"))?.tab.isPreview).toBeUndefined();

    // Split bottom with s2
    layout = moveTab(layout, "pane-root", terminalTabId("s2"), "pane-root", "bottom");
    const panes = listPanes(layout.root);
    expect(panes).toHaveLength(2);
    expect(layout.root.type).toBe("split");
    if (layout.root.type === "split") {
      expect(layout.root.direction).toBe("vertical");
      layout = updateSplitRatio(layout, layout.root.id, 0.99);
      expect((layout.root as typeof layout.root & { ratio: number }).ratio).toBe(0.85);
      layout = updateSplitRatio(layout, layout.root.id, 0.01);
      expect((layout.root as typeof layout.root & { ratio: number }).ratio).toBe(0.15);
    }

    // Closing the only tab in the split child prunes the split back down to 1 pane
    const bottomPane = panes[1];
    layout = closeTabInLayout(layout, bottomPane.id, terminalTabId("s2"));
    expect(listPanes(layout.root)).toHaveLength(1);
  });

  it("handles openTabAtZone, splitPaneWithTab, closeOtherTabsInPane, and closeAllPreviewTabs", () => {
    let layout = focusOrOpenTerminalTab(createEmptyLayout(), "s1");
    layout = openTabAtZone(layout, makePreviewTab("s1", "x.ts", true), "pane-root", "left");
    expect(listPanes(layout.root)).toHaveLength(2);
    // openTabAtZone always pins the dropped tab
    expect(findTabLocation(layout.root, previewTabId("s1", "file::x.ts"))?.tab.isPreview).toBeUndefined();

    // Single-tab pane without newTab reports needsNewShell: true
    const singleSplit = splitPaneWithTab(layout, "pane-root", "horizontal");
    expect(singleSplit.needsNewShell).toBe(true);

    // Multi-tab pane without newTab splits an inactive tab into a new pane
    layout = focusOrOpenTerminalTab(layout, "s2");
    const multiSplit = splitPaneWithTab(layout, "pane-root", "vertical");
    expect(multiSplit.needsNewShell).toBe(false);
    expect(listPanes(multiSplit.layout.root)).toHaveLength(3);

    // closeOtherTabsInPane and closeAllPreviewTabs
    layout = openPreviewTabOptionA(layout, makePreviewTab("s1", "ephemeral.ts", true));
    layout = closeAllPreviewTabs(layout);
    for (const p of listPanes(layout.root)) {
      expect(p.tabs.every((t) => t.kind !== "preview")).toBe(true);
    }
    const onlyPane = listPanes(layout.root)[0];
    layout = closeOtherTabsInPane(layout, onlyPane.id, terminalTabId("s1"));
    expect(listPanes(layout.root)[0].tabs.map((t) => t.id)).toEqual([terminalTabId("s1")]);
  });

  it("reconciles sessions by pruning deleted ones without resurrecting closed sessions", () => {
    let layout = focusOrOpenTerminalTab(createEmptyLayout(), "s1");
    layout = openPreviewTabOptionA(layout, makePreviewTab("s1", "f1.ts"));
    layout = openPreviewTabOptionA(layout, makePreviewTab("s2", "f2.ts"));
    layout = focusOrOpenTerminalTab(layout, "s2");
    layout = closeTabInLayout(layout, findTabLocation(layout.root, terminalTabId("s2"))!.pane.id, terminalTabId("s2"));

    // s1 is still active, s2 is active (closed by user), s3 is brand new: neither s2 terminal nor s3 should be injected
    const reconciled = reconcileLayoutWithSessions(layout, [makeSession("s1"), makeSession("s3")]);
    expect(findTabLocation(reconciled.root, terminalTabId("s1"))).not.toBeNull();
    expect(findTabLocation(reconciled.root, terminalTabId("s2"))).toBeNull();
    expect(findTabLocation(reconciled.root, previewTabId("s2", "file::f2.ts"))).toBeNull();
    expect(findTabLocation(reconciled.root, terminalTabId("s3"))).toBeNull();
  });

  it("persists and sanitizes layouts per scope cleanly", () => {
    const layout = openPreviewTabOptionA(
      focusOrOpenTerminalTab(createEmptyLayout(), "s1"),
      makePreviewTab("s1", "README.md"),
    );
    savePersistedWorkbenchLayouts({ "proj-1": layout }, "::hub-1");

    expect(loadPersistedWorkbenchLayouts("::hub-2")).toEqual({});
    const loaded = loadPersistedWorkbenchLayouts("::hub-1");
    expect(Object.keys(loaded)).toEqual(["proj-1"]);
    expect(listPanes(loaded["proj-1"].root)).toHaveLength(2);

    window.localStorage.setItem(
      "harbor.workbenchLayouts.v3::hub-1",
      JSON.stringify({
        broken: { root: { type: "split", id: "bad", direction: "diagonal", children: [] } },
        ok: {
          root: {
            type: "pane",
            id: "pane-root",
            tabs: [{ kind: "terminal", id: "term:s1", sessionId: "s1" }, { kind: "bogus" }],
            activeTabId: "missing",
          },
          focusedPaneId: "missing-pane",
        },
      }),
    );
    const sanitized = loadPersistedWorkbenchLayouts("::hub-1");
    expect(sanitized.broken).toBeUndefined();
    expect(sanitized.ok.focusedPaneId).toBe("pane-root");
    expect(activeTabInPane(findPane(sanitized.ok.root, "pane-root"))?.id).toBe("term:s1");
  });

  it("supports general surface tabs across reconciliation and persistence", () => {
    const surfaceTab = {
      id: "surface:inbox",
      kind: "surface" as const,
      surfaceId: "inbox",
      title: "Agent Inbox",
      isPreview: false,
    };
    let layout = focusOrOpenTerminalTab(createEmptyLayout(), "s1");
    layout = openSurfaceTab(layout, surfaceTab);
    savePersistedWorkbenchLayouts({ "proj-1": layout }, "");

    const reloaded = loadPersistedWorkbenchLayouts("");
    expect(findTabLocation(reloaded["proj-1"].root, "surface:inbox")).not.toBeNull();

    // Removing all sessions must prune session tabs while retaining surface tabs.
    const reconciled = reconcileLayoutWithSessions(reloaded["proj-1"], []);
    expect(findTabLocation(reconciled.root, terminalTabId("s1"))).toBeNull();
    expect(findTabLocation(reconciled.root, "surface:inbox")?.tab).toMatchObject({
      kind: "surface",
      surfaceId: "inbox",
      title: "Agent Inbox",
    });
  });
});
