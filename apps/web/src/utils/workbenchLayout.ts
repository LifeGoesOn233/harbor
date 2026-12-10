import type { SessionSummary } from "../generated";
import type { PreviewDescriptor } from "./previewState";
import { workbenchLayoutsKey } from "./storage";

export type WorkbenchTab =
  | { id: string; kind: "terminal"; sessionId: string; isPreview?: boolean }
  | {
      id: string;
      kind: "preview";
      sessionId: string;
      previewKey: string;
      descriptor: PreviewDescriptor;
      isPreview?: boolean;
    }
  | {
      id: string;
      kind: "surface";
      surfaceId: string;
      title: string;
      isPreview?: boolean;
    };

export type SplitDirection = "horizontal" | "vertical";
export type DropZone = "center" | "left" | "right" | "top" | "bottom";

export type WorkbenchDragPayload =
  | { kind: "tab"; fromPaneId: string; tabId: string }
  | { kind: "session"; sessionId: string }
  | { kind: "file"; sessionId: string; relPath: string }
  | {
      kind: "diff";
      sessionId: string;
      repoRelPath: string;
      filePath?: string;
      staged: boolean;
      commit?: string;
    };

export interface PaneNode {
  type: "pane";
  id: string;
  tabs: WorkbenchTab[];
  activeTabId: string | null;
}

export interface SplitNode {
  type: "split";
  id: string;
  direction: SplitDirection;
  ratio: number;
  children: [LayoutNode, LayoutNode];
}

export type LayoutNode = PaneNode | SplitNode;

export interface ProjectWorkbenchLayout {
  root: LayoutNode;
  focusedPaneId: string;
  lastFocusedSessionId: string | null;
}

let idCounter = 1;
function nextNodeId(prefix: string): string {
  idCounter += 1;
  return `${prefix}-${Date.now().toString(36)}-${idCounter}`;
}

export function terminalTabId(sessionId: string): string {
  return `term:${sessionId}`;
}

export function previewTabId(sessionId: string, previewKey: string): string {
  return `prev:${sessionId}::${previewKey}`;
}

export function surfaceTabId(surfaceId: string): string {
  return `surf:${surfaceId}`;
}

export function tabSessionId(tab: WorkbenchTab | null | undefined): string | null {
  return tab && tab.kind !== "surface" ? tab.sessionId : null;
}

export function createEmptyLayout(): ProjectWorkbenchLayout {
  return {
    root: {
      type: "pane",
      id: "pane-root",
      tabs: [],
      activeTabId: null,
    },
    focusedPaneId: "pane-root",
    lastFocusedSessionId: null,
  };
}

export function listPanes(node: LayoutNode): PaneNode[] {
  if (node.type === "pane") return [node];
  return [...listPanes(node.children[0]), ...listPanes(node.children[1])];
}

export function findPane(node: LayoutNode, paneId: string): PaneNode | null {
  if (node.type === "pane") return node.id === paneId ? node : null;
  return findPane(node.children[0], paneId) ?? findPane(node.children[1], paneId);
}

export function findTabLocation(
  node: LayoutNode,
  tabId: string,
): { pane: PaneNode; tab: WorkbenchTab; index: number } | null {
  if (node.type === "pane") {
    const idx = node.tabs.findIndex((t) => t.id === tabId);
    if (idx !== -1) {
      return { pane: node, tab: node.tabs[idx], index: idx };
    }
    return null;
  }
  return (
    findTabLocation(node.children[0], tabId) ?? findTabLocation(node.children[1], tabId)
  );
}

export function activeTabInPane(pane: PaneNode | null | undefined): WorkbenchTab | null {
  if (!pane || pane.tabs.length === 0) return null;
  if (pane.activeTabId) {
    const found = pane.tabs.find((t) => t.id === pane.activeTabId);
    if (found) return found;
  }
  return pane.tabs[0];
}

function mapPanes(node: LayoutNode, fn: (pane: PaneNode) => PaneNode): LayoutNode {
  if (node.type === "pane") return fn(node);
  const left = mapPanes(node.children[0], fn);
  const right = mapPanes(node.children[1], fn);
  if (left === node.children[0] && right === node.children[1]) return node;
  return { ...node, children: [left, right] };
}

function replacePaneWithNode(
  root: LayoutNode,
  paneId: string,
  replacement: LayoutNode,
): LayoutNode {
  if (root.type === "pane") {
    return root.id === paneId ? replacement : root;
  }
  const c0 = replacePaneWithNode(root.children[0], paneId, replacement);
  const c1 = replacePaneWithNode(root.children[1], paneId, replacement);
  if (c0 === root.children[0] && c1 === root.children[1]) return root;
  return { ...root, children: [c0, c1] };
}

function isSubtreeEmpty(node: LayoutNode): boolean {
  if (node.type === "pane") return node.tabs.length === 0;
  return isSubtreeEmpty(node.children[0]) && isSubtreeEmpty(node.children[1]);
}

function pruneEmptyPanes(node: LayoutNode): LayoutNode {
  if (node.type === "pane") return node;
  const left = pruneEmptyPanes(node.children[0]);
  const right = pruneEmptyPanes(node.children[1]);
  const leftEmpty = isSubtreeEmpty(left);
  const rightEmpty = isSubtreeEmpty(right);
  if (leftEmpty && !rightEmpty) return right;
  if (rightEmpty && !leftEmpty) return left;
  if (left === node.children[0] && right === node.children[1]) return node;
  return { ...node, children: [left, right] };
}

function normalizePaneActiveTab(pane: PaneNode): PaneNode {
  if (pane.tabs.length === 0) {
    return pane.activeTabId === null ? pane : { ...pane, activeTabId: null };
  }
  if (pane.activeTabId && pane.tabs.some((t) => t.id === pane.activeTabId)) {
    return pane;
  }
  return { ...pane, activeTabId: pane.tabs[0].id };
}

function normalizeLayout(layout: ProjectWorkbenchLayout): ProjectWorkbenchLayout {
  const pruned = pruneEmptyPanes(layout.root);
  const root = mapPanes(pruned, normalizePaneActiveTab);
  const panes = listPanes(root);
  const focusedPane = panes.find((p) => p.id === layout.focusedPaneId) ?? panes[0];
  const focusedActive = activeTabInPane(focusedPane);
  const lastFocusedSessionId =
    tabSessionId(focusedActive) ??
    layout.lastFocusedSessionId ??
    panes
      .flatMap((p) => p.tabs)
      .map(tabSessionId)
      .find((id): id is string => id !== null) ??
    null;
  return {
    root,
    focusedPaneId: focusedPane?.id ?? "pane-root",
    lastFocusedSessionId,
  };
}

export function focusPaneAndTab(
  layout: ProjectWorkbenchLayout,
  paneId: string,
  tabId?: string | null,
): ProjectWorkbenchLayout {
  const targetPane = findPane(layout.root, paneId);
  if (!targetPane) return layout;
  const resolvedTabId =
    tabId && targetPane.tabs.some((t) => t.id === tabId)
      ? tabId
      : (activeTabInPane(targetPane)?.id ?? null);
  const root = mapPanes(layout.root, (p) =>
    p.id === paneId ? { ...p, activeTabId: resolvedTabId } : p,
  );
  const activeTab = resolvedTabId
    ? targetPane.tabs.find((t) => t.id === resolvedTabId)
    : activeTabInPane(targetPane);
  return {
    root,
    focusedPaneId: paneId,
    lastFocusedSessionId: tabSessionId(activeTab) ?? layout.lastFocusedSessionId,
  };
}

export function openSurfaceTab(
  layout: ProjectWorkbenchLayout,
  tab: Extract<WorkbenchTab, { kind: "surface" }>,
): ProjectWorkbenchLayout {
  const existing = findTabLocation(layout.root, tab.id);
  if (existing) {
    let nextLayout = layout;
    if (!tab.isPreview && existing.tab.isPreview) {
      nextLayout = pinTabInLayout(layout, existing.pane.id, tab.id);
    }
    return focusPaneAndTab(nextLayout, existing.pane.id, tab.id);
  }
  const panes = listPanes(layout.root);
  const targetPane = panes.find((p) => p.id === layout.focusedPaneId) ?? panes[0];
  if (!targetPane) return layout;
  const cleanTab = withPinnedState(tab, tab.isPreview);
  const root = mapPanes(layout.root, (p) => {
    if (p.id !== targetPane.id) return p;
    if (cleanTab.isPreview) {
      const prevIdx = p.tabs.findIndex((t) => t.kind === "surface" && t.isPreview);
      if (prevIdx !== -1) {
        const nextTabs = [...p.tabs];
        nextTabs[prevIdx] = cleanTab;
        return { ...p, tabs: nextTabs, activeTabId: cleanTab.id };
      }
    }
    return { ...p, tabs: [...p.tabs, cleanTab], activeTabId: cleanTab.id };
  });
  return {
    ...layout,
    root,
    focusedPaneId: targetPane.id,
  };
}

function withPinnedState(tab: WorkbenchTab, isPreview?: boolean): WorkbenchTab {
  if (isPreview) {
    return tab.isPreview ? tab : { ...tab, isPreview: true };
  }
  if (!tab.isPreview) return tab;
  const { isPreview: _omitted, ...rest } = tab;
  return rest;
}

export function pinTabInLayout(
  layout: ProjectWorkbenchLayout,
  paneId: string,
  tabId: string,
): ProjectWorkbenchLayout {
  const pane = findPane(layout.root, paneId);
  const existing = pane?.tabs.find((t) => t.id === tabId);
  if (!existing || !existing.isPreview) return layout;
  const root = mapPanes(layout.root, (p) =>
    p.id === paneId
      ? {
          ...p,
          tabs: p.tabs.map((t) => (t.id === tabId ? withPinnedState(t, false) : t)),
        }
      : p,
  );
  return { ...layout, root };
}

export function pinTerminalTabBySession(
  layout: ProjectWorkbenchLayout,
  sessionId: string,
): ProjectWorkbenchLayout {
  const tabId = terminalTabId(sessionId);
  const loc = findTabLocation(layout.root, tabId);
  if (!loc || !loc.tab.isPreview) return layout;
  return pinTabInLayout(layout, loc.pane.id, tabId);
}

export function focusOrOpenTerminalTab(
  layout: ProjectWorkbenchLayout,
  sessionId: string,
  opts?: { preview?: boolean },
): ProjectWorkbenchLayout {
  const tabId = terminalTabId(sessionId);
  const existing = findTabLocation(layout.root, tabId);
  if (existing) {
    let nextLayout = layout;
    if (opts?.preview === false && existing.tab.isPreview) {
      nextLayout = pinTabInLayout(layout, existing.pane.id, tabId);
    }
    return focusPaneAndTab(nextLayout, existing.pane.id, tabId);
  }
  const panes = listPanes(layout.root);
  const focusedPane = panes.find((p) => p.id === layout.focusedPaneId);
  const terminalPane =
    (focusedPane && focusedPane.tabs.some((t) => t.kind === "terminal") ? focusedPane : null) ??
    panes.find((p) => p.tabs.some((t) => t.kind === "terminal")) ??
    focusedPane ??
    panes[0];
  if (!terminalPane) return layout;

  const isPreview = Boolean(opts?.preview);
  const newTab: WorkbenchTab = isPreview
    ? { id: tabId, kind: "terminal", sessionId, isPreview: true }
    : { id: tabId, kind: "terminal", sessionId };

  const root = mapPanes(layout.root, (p) => {
    if (p.id !== terminalPane.id) return p;
    if (isPreview) {
      const prevIdx = p.tabs.findIndex((t) => t.kind === "terminal" && t.isPreview);
      if (prevIdx !== -1) {
        const nextTabs = [...p.tabs];
        nextTabs[prevIdx] = newTab;
        return { ...p, tabs: nextTabs, activeTabId: tabId };
      }
    }
    return { ...p, tabs: [...p.tabs, newTab], activeTabId: tabId };
  });
  return {
    root,
    focusedPaneId: terminalPane.id,
    lastFocusedSessionId: sessionId,
  };
}

/**
 * Option A placement with VS Code-style ephemeral preview replacement:
 * - If the preview tab already exists in any pane, focus & update it (explicit non-preview pins it; preview never demotes a pinned tab).
 * - Otherwise reuse an existing pane that holds preview tabs (replacing any ephemeral preview tab in-place when `tab.isPreview` is true).
 * - Otherwise auto-split the focused pane horizontally on the right so the active terminal stays visible.
 */
export function openPreviewTabOptionA(
  layout: ProjectWorkbenchLayout,
  tab: Extract<WorkbenchTab, { kind: "preview" }>,
): ProjectWorkbenchLayout {
  const existing = findTabLocation(layout.root, tab.id);
  if (existing) {
    const nextTab = withPinnedState(tab, tab.isPreview ? existing.tab.isPreview : false);
    const root = mapPanes(layout.root, (p) =>
      p.id === existing.pane.id
        ? {
            ...p,
            tabs: p.tabs.map((t) => (t.id === tab.id ? nextTab : t)),
            activeTabId: tab.id,
          }
        : p,
    );
    return {
      root,
      focusedPaneId: existing.pane.id,
      lastFocusedSessionId: layout.lastFocusedSessionId ?? tab.sessionId,
    };
  }

  const panes = listPanes(layout.root);
  const previewPane =
    panes.find((p) => activeTabInPane(p)?.kind === "preview") ??
    panes.find((p) => p.tabs.some((t) => t.kind === "preview"));

  if (previewPane) {
    const cleanTab = withPinnedState(tab, tab.isPreview);
    const root = mapPanes(layout.root, (p) => {
      if (p.id !== previewPane.id) return p;
      if (cleanTab.isPreview) {
        const prevIdx = p.tabs.findIndex((t) => t.kind === "preview" && t.isPreview);
        if (prevIdx !== -1) {
          const nextTabs = [...p.tabs];
          nextTabs[prevIdx] = cleanTab;
          return { ...p, tabs: nextTabs, activeTabId: cleanTab.id };
        }
      }
      return { ...p, tabs: [...p.tabs, cleanTab], activeTabId: cleanTab.id };
    });
    return {
      root,
      focusedPaneId: previewPane.id,
      lastFocusedSessionId: layout.lastFocusedSessionId ?? tab.sessionId,
    };
  }

  const cleanTab = withPinnedState(tab, tab.isPreview);
  const targetPane = panes.find((p) => p.id === layout.focusedPaneId) ?? panes[0];
  if (!targetPane) return layout;
  if (targetPane.tabs.length === 0) {
    const root = mapPanes(layout.root, (p) =>
      p.id === targetPane.id ? { ...p, tabs: [cleanTab], activeTabId: cleanTab.id } : p,
    );
    return {
      root,
      focusedPaneId: targetPane.id,
      lastFocusedSessionId: layout.lastFocusedSessionId ?? tab.sessionId,
    };
  }

  const newPaneId = nextNodeId("pane");
  const splitNode: SplitNode = {
    type: "split",
    id: nextNodeId("split"),
    direction: "horizontal",
    ratio: 0.55,
    children: [
      targetPane,
      {
        type: "pane",
        id: newPaneId,
        tabs: [cleanTab],
        activeTabId: cleanTab.id,
      },
    ],
  };
  return {
    root: replacePaneWithNode(layout.root, targetPane.id, splitNode),
    focusedPaneId: newPaneId,
    lastFocusedSessionId: layout.lastFocusedSessionId ?? tab.sessionId,
  };
}

/**
 * Inserts a new or existing tab directly at a specific Pane drop zone (center / left / right / top / bottom).
 * Dragging/dropping a tab pins it (`isPreview` cleared). If a tab with the same `tab.id` already exists elsewhere, moves it cleanly.
 */
export function openTabAtZone(
  layout: ProjectWorkbenchLayout,
  tab: WorkbenchTab,
  targetPaneId: string,
  zone: DropZone,
  insertBeforeTabId?: string,
): ProjectWorkbenchLayout {
  const pinnedTab = withPinnedState(tab, false);
  const existing = findTabLocation(layout.root, pinnedTab.id);
  if (existing) {
    const moved = moveTab(
      layout,
      existing.pane.id,
      pinnedTab.id,
      targetPaneId,
      zone,
      insertBeforeTabId,
    );
    if (pinnedTab.kind !== "preview") return moved;
    return {
      ...moved,
      root: mapPanes(moved.root, (p) => ({
        ...p,
        tabs: p.tabs.map((t) => (t.id === pinnedTab.id ? pinnedTab : t)),
      })),
    };
  }

  const panes = listPanes(layout.root);
  const targetPane = panes.find((p) => p.id === targetPaneId) ?? panes[0];
  if (!targetPane) return layout;

  if (targetPane.tabs.length === 0 || zone === "center") {
    const nextRoot = mapPanes(layout.root, (p) => {
      if (p.id !== targetPane.id) return p;
      const nextTabs = [...p.tabs];
      let insertIdx = insertBeforeTabId
        ? nextTabs.findIndex((t) => t.id === insertBeforeTabId)
        : nextTabs.length;
      if (insertIdx === -1) insertIdx = nextTabs.length;
      nextTabs.splice(insertIdx, 0, pinnedTab);
      return { ...p, tabs: nextTabs, activeTabId: pinnedTab.id };
    });
    return normalizeLayout({
      root: nextRoot,
      focusedPaneId: targetPane.id,
      lastFocusedSessionId:
        pinnedTab.kind === "terminal" ? pinnedTab.sessionId : layout.lastFocusedSessionId,
    });
  }

  const createdPaneId = nextNodeId("pane");
  const newPane: PaneNode = {
    type: "pane",
    id: createdPaneId,
    tabs: [pinnedTab],
    activeTabId: pinnedTab.id,
  };
  const direction: SplitDirection =
    zone === "left" || zone === "right" ? "horizontal" : "vertical";
  const children: [LayoutNode, LayoutNode] =
    zone === "left" || zone === "top" ? [newPane, targetPane] : [targetPane, newPane];

  const splitNode: SplitNode = {
    type: "split",
    id: nextNodeId("split"),
    direction,
    ratio: 0.5,
    children,
  };

  return normalizeLayout({
    root: replacePaneWithNode(layout.root, targetPane.id, splitNode),
    focusedPaneId: createdPaneId,
    lastFocusedSessionId:
      pinnedTab.kind === "terminal" ? pinnedTab.sessionId : layout.lastFocusedSessionId,
  });
}

export function splitPaneWithTab(
  layout: ProjectWorkbenchLayout,
  paneId: string,
  direction: SplitDirection,
  newTab?: WorkbenchTab,
): { layout: ProjectWorkbenchLayout; createdPaneId: string; needsNewShell: boolean } {
  const pane = findPane(layout.root, paneId);
  if (!pane) {
    return { layout, createdPaneId: paneId, needsNewShell: false };
  }

  if (newTab) {
    const pinnedNew = withPinnedState(newTab, false);
    const createdPaneId = nextNodeId("pane");
    const cleanedRoot = mapPanes(layout.root, (p) => ({
      ...p,
      tabs: p.tabs.filter((t) => t.id !== pinnedNew.id),
    }));
    const targetAfterClean = findPane(cleanedRoot, paneId) ?? pane;
    const splitNode: SplitNode = {
      type: "split",
      id: nextNodeId("split"),
      direction,
      ratio: 0.5,
      children: [
        targetAfterClean,
        {
          type: "pane",
          id: createdPaneId,
          tabs: [pinnedNew],
          activeTabId: pinnedNew.id,
        },
      ],
    };
    return {
      layout: normalizeLayout({
        root: replacePaneWithNode(cleanedRoot, targetAfterClean.id, splitNode),
        focusedPaneId: createdPaneId,
        lastFocusedSessionId:
          pinnedNew.kind === "terminal" ? pinnedNew.sessionId : layout.lastFocusedSessionId,
      }),
      createdPaneId,
      needsNewShell: false,
    };
  }

  if (pane.tabs.length >= 2) {
    const rawPick =
      pane.tabs.find((t) => t.id !== pane.activeTabId) ?? pane.tabs[pane.tabs.length - 1];
    const pick = withPinnedState(rawPick, false);
    const remaining = pane.tabs.filter((t) => t.id !== pick.id);
    const createdPaneId = nextNodeId("pane");
    const leftPane: PaneNode = normalizePaneActiveTab({ ...pane, tabs: remaining });
    const rightPane: PaneNode = {
      type: "pane",
      id: createdPaneId,
      tabs: [pick],
      activeTabId: pick.id,
    };
    const splitNode: SplitNode = {
      type: "split",
      id: nextNodeId("split"),
      direction,
      ratio: 0.5,
      children: [leftPane, rightPane],
    };
    return {
      layout: normalizeLayout({
        root: replacePaneWithNode(layout.root, pane.id, splitNode),
        focusedPaneId: createdPaneId,
        lastFocusedSessionId:
          pick.kind === "terminal" ? pick.sessionId : layout.lastFocusedSessionId,
      }),
      createdPaneId,
      needsNewShell: false,
    };
  }

  return { layout, createdPaneId: paneId, needsNewShell: true };
}

export function moveTab(
  layout: ProjectWorkbenchLayout,
  fromPaneId: string,
  tabId: string,
  targetPaneId: string,
  zone: DropZone,
  insertBeforeTabId?: string,
): ProjectWorkbenchLayout {
  const fromPane = findPane(layout.root, fromPaneId);
  const targetPane = findPane(layout.root, targetPaneId);
  if (!fromPane || !targetPane) return layout;

  const rawMovingTab = fromPane.tabs.find((t) => t.id === tabId);
  if (!rawMovingTab) return layout;
  const movingTab = withPinnedState(rawMovingTab, false);

  if (fromPaneId === targetPaneId && fromPane.tabs.length <= 1 && zone !== "center") {
    return layout;
  }
  if (fromPaneId === targetPaneId && zone === "center" && insertBeforeTabId === tabId) {
    return layout;
  }

  if (zone === "center" && fromPaneId === targetPaneId) {
    const without = fromPane.tabs.filter((t) => t.id !== tabId);
    let insertIdx = insertBeforeTabId
      ? without.findIndex((t) => t.id === insertBeforeTabId)
      : without.length;
    if (insertIdx === -1) insertIdx = without.length;
    without.splice(insertIdx, 0, movingTab);
    const root = mapPanes(layout.root, (p) =>
      p.id === fromPaneId ? { ...p, tabs: without, activeTabId: tabId } : p,
    );
    return {
      ...layout,
      root,
      focusedPaneId: fromPaneId,
      lastFocusedSessionId:
        movingTab.kind === "terminal" ? movingTab.sessionId : layout.lastFocusedSessionId,
    };
  }

  let nextRoot = mapPanes(layout.root, (p) => {
    if (p.id !== fromPaneId) return p;
    const idx = p.tabs.findIndex((t) => t.id === tabId);
    const remaining = p.tabs.filter((t) => t.id !== tabId);
    const nextActive =
      p.activeTabId === tabId
        ? (remaining[Math.min(idx, remaining.length - 1)]?.id ?? null)
        : p.activeTabId;
    return { ...p, tabs: remaining, activeTabId: nextActive };
  });

  if (zone === "center") {
    nextRoot = mapPanes(nextRoot, (p) => {
      if (p.id !== targetPaneId) return p;
      const filtered = p.tabs.filter((t) => t.id !== tabId);
      let insertIdx = insertBeforeTabId
        ? filtered.findIndex((t) => t.id === insertBeforeTabId)
        : filtered.length;
      if (insertIdx === -1) insertIdx = filtered.length;
      filtered.splice(insertIdx, 0, movingTab);
      return { ...p, tabs: filtered, activeTabId: tabId };
    });
    return normalizeLayout({
      root: nextRoot,
      focusedPaneId: targetPaneId,
      lastFocusedSessionId:
        movingTab.kind === "terminal" ? movingTab.sessionId : layout.lastFocusedSessionId,
    });
  }

  const latestTarget = findPane(nextRoot, targetPaneId);
  if (!latestTarget) return layout;

  const createdPaneId = nextNodeId("pane");
  const newPane: PaneNode = {
    type: "pane",
    id: createdPaneId,
    tabs: [movingTab],
    activeTabId: tabId,
  };
  const direction: SplitDirection =
    zone === "left" || zone === "right" ? "horizontal" : "vertical";
  const children: [LayoutNode, LayoutNode] =
    zone === "left" || zone === "top" ? [newPane, latestTarget] : [latestTarget, newPane];

  const splitNode: SplitNode = {
    type: "split",
    id: nextNodeId("split"),
    direction,
    ratio: 0.5,
    children,
  };

  nextRoot = replacePaneWithNode(nextRoot, targetPaneId, splitNode);
  return normalizeLayout({
    root: nextRoot,
    focusedPaneId: createdPaneId,
    lastFocusedSessionId:
      movingTab.kind === "terminal" ? movingTab.sessionId : layout.lastFocusedSessionId,
  });
}

export function closeTabInLayout(
  layout: ProjectWorkbenchLayout,
  paneId: string,
  tabId: string,
): ProjectWorkbenchLayout {
  const pane = findPane(layout.root, paneId);
  if (!pane) return layout;
  const idx = pane.tabs.findIndex((t) => t.id === tabId);
  if (idx === -1) return layout;
  const nextRoot = mapPanes(layout.root, (p) => {
    if (p.id !== paneId) return p;
    const remaining = p.tabs.filter((t) => t.id !== tabId);
    const nextActive =
      p.activeTabId === tabId
        ? (remaining[Math.min(idx, remaining.length - 1)]?.id ?? null)
        : p.activeTabId;
    return { ...p, tabs: remaining, activeTabId: nextActive };
  });
  return normalizeLayout({
    ...layout,
    root: nextRoot,
  });
}

export function closeOtherTabsInPane(
  layout: ProjectWorkbenchLayout,
  paneId: string,
  keepTabId: string,
): ProjectWorkbenchLayout {
  const nextRoot = mapPanes(layout.root, (p) => {
    if (p.id !== paneId) return p;
    const keep = p.tabs.filter((t) => t.id === keepTabId);
    return normalizePaneActiveTab({ ...p, tabs: keep, activeTabId: keepTabId });
  });
  return normalizeLayout({ ...layout, root: nextRoot });
}

export function closeAllPreviewTabs(layout: ProjectWorkbenchLayout): ProjectWorkbenchLayout {
  const nextRoot = mapPanes(layout.root, (p) => {
    const remaining = p.tabs.filter((t) => t.kind !== "preview");
    return normalizePaneActiveTab({ ...p, tabs: remaining });
  });
  return normalizeLayout({
    ...layout,
    root: nextRoot,
  });
}

export function updateSplitRatio(
  layout: ProjectWorkbenchLayout,
  splitId: string,
  nextRatio: number,
): ProjectWorkbenchLayout {
  const clamped = Math.max(0.15, Math.min(0.85, nextRatio));
  const update = (node: LayoutNode): LayoutNode => {
    if (node.type === "pane") return node;
    const c0 = update(node.children[0]);
    const c1 = update(node.children[1]);
    if (node.id === splitId) {
      return { ...node, ratio: clamped, children: [c0, c1] };
    }
    if (c0 === node.children[0] && c1 === node.children[1]) return node;
    return { ...node, children: [c0, c1] };
  };
  return { ...layout, root: update(layout.root) };
}

/**
 * Prunes ONLY tabs belonging to sessions that were permanently deleted or archived.
 * Never force-injects un-opened or user-closed sessions into workbench tabs.
 */
export function reconcileLayoutWithSessions(
  layout: ProjectWorkbenchLayout,
  activeSessions: SessionSummary[],
): ProjectWorkbenchLayout {
  const validIds = new Set(activeSessions.map((s) => s.id));
  const seenTerminalIds = new Set<string>();

  const nextRoot = mapPanes(layout.root, (p) => {
    const filtered = p.tabs.filter((t) => {
      if (t.kind === "surface") return true;
      if (!validIds.has(t.sessionId)) return false;
      if (t.kind === "terminal") {
        if (seenTerminalIds.has(t.sessionId)) return false;
        seenTerminalIds.add(t.sessionId);
      }
      return true;
    });
    if (filtered.length === p.tabs.length) return p;
    return normalizePaneActiveTab({ ...p, tabs: filtered });
  });

  const normalized = normalizeLayout({
    ...layout,
    root: nextRoot,
    lastFocusedSessionId:
      layout.lastFocusedSessionId && validIds.has(layout.lastFocusedSessionId)
        ? layout.lastFocusedSessionId
        : null,
  });

  if (
    !normalized.lastFocusedSessionId &&
    layout.lastFocusedSessionId &&
    !validIds.has(layout.lastFocusedSessionId)
  ) {
    const panes = listPanes(normalized.root);
    const anyTabSession =
      panes
        .flatMap((p) => p.tabs)
        .map(tabSessionId)
        .find((id): id is string => id !== null) ?? null;
    return { ...normalized, lastFocusedSessionId: anyTabSession };
  }
  return normalized;
}

function isValidTab(raw: unknown): raw is WorkbenchTab {
  if (!raw || typeof raw !== "object") return false;
  const r = raw as Record<string, unknown>;
  if (r.kind === "terminal") {
    return typeof r.id === "string" && typeof r.sessionId === "string";
  }
  if (r.kind === "preview") {
    return (
      typeof r.id === "string" &&
      typeof r.sessionId === "string" &&
      typeof r.previewKey === "string" &&
      Boolean(r.descriptor && typeof r.descriptor === "object")
    );
  }
  if (r.kind === "surface") {
    return (
      typeof r.id === "string" &&
      typeof r.surfaceId === "string" &&
      typeof r.title === "string"
    );
  }
  return false;
}

function sanitizeTab(raw: WorkbenchTab): WorkbenchTab {
  return raw.isPreview === true ? { ...raw, isPreview: true } : withPinnedState(raw, false);
}

function sanitizeNode(raw: unknown): LayoutNode | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  if (r.type === "pane" && typeof r.id === "string") {
    const tabs = Array.isArray(r.tabs) ? r.tabs.filter(isValidTab).map(sanitizeTab) : [];
    const activeTabId =
      typeof r.activeTabId === "string" && tabs.some((t) => t.id === r.activeTabId)
        ? r.activeTabId
        : (tabs[0]?.id ?? null);
    return { type: "pane", id: r.id, tabs, activeTabId };
  }
  if (
    r.type === "split" &&
    typeof r.id === "string" &&
    (r.direction === "horizontal" || r.direction === "vertical") &&
    Array.isArray(r.children) &&
    r.children.length === 2
  ) {
    const left = sanitizeNode(r.children[0]);
    const right = sanitizeNode(r.children[1]);
    if (!left && !right) return null;
    if (!left) return right;
    if (!right) return left;
    const ratio =
      typeof r.ratio === "number" && Number.isFinite(r.ratio)
        ? Math.max(0.15, Math.min(0.85, r.ratio))
        : 0.5;
    return {
      type: "split",
      id: r.id,
      direction: r.direction,
      ratio,
      children: [left, right],
    };
  }
  return null;
}

export function loadPersistedWorkbenchLayouts(scope = ""): Record<string, ProjectWorkbenchLayout> {
  if (typeof window === "undefined") return {};
  try {
    const raw = window.localStorage.getItem(workbenchLayoutsKey(scope));
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return {};
    }
    const result: Record<string, ProjectWorkbenchLayout> = {};
    for (const [pid, val] of Object.entries(parsed as Record<string, unknown>)) {
      if (!val || typeof val !== "object" || Array.isArray(val)) continue;
      const e = val as Record<string, unknown>;
      const root = sanitizeNode(e.root);
      if (!root) continue;
      result[pid] = normalizeLayout({
        root,
        focusedPaneId: typeof e.focusedPaneId === "string" ? e.focusedPaneId : "pane-root",
        lastFocusedSessionId:
          typeof e.lastFocusedSessionId === "string" ? e.lastFocusedSessionId : null,
      });
    }
    return result;
  } catch {
    return {};
  }
}

export function savePersistedWorkbenchLayouts(layouts: Record<string, ProjectWorkbenchLayout>, scope = ""): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(workbenchLayoutsKey(scope), JSON.stringify(layouts));
  } catch {
    // ignore storage quota errors
  }
}
