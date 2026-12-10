import { FileContextActions } from "./FileContextActions";
import { displayState, isSessionLive, isSessionStopped, sessionExitCode } from "../utils/sessionStatus";
import { ViewportContextMenu } from "./ViewportContextMenu";
import {
  Archive,
  Columns2,
  CopyX,
  Pencil,
  Pin,
  Trash2,
  Cpu,
  FolderGit2,
  GitCompareArrows,
  Maximize2,
  Minimize2,
  Plus,
  Rows2,
  Search,
  Server,
  Square,
  Terminal,
  X,
} from "lucide-react";
import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent,
  type MutableRefObject,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import type { AgentPreset, Project, SessionLocation, SessionSummary } from "../generated";
import { AgentPresetIcon } from "./icons/AgentPresetIcon";
import { FileTypeIcon } from "./icons/FileTypeIcon";
import type { AppearanceSettings } from "../utils/appearance";
import { descriptorShortLabel, previewEntryId } from "../utils/previewState";
import { computeMountedTerminalIds } from "../utils/terminalPool";
import {
  activeTabInPane,
  listPanes,
  type DropZone,
  type LayoutNode,
  type PaneNode,
  type ProjectWorkbenchLayout,
  type SplitDirection,
  type WorkbenchDragPayload,
  type WorkbenchTab,
} from "../utils/workbenchLayout";
import { usePreviewStore } from "../stores/previewStore";
import { useWorkbenchStore } from "../stores/workbenchStore";
import { PreviewPaneHost } from "./PreviewPaneHost";
import { needsAttention, useDisplayState } from "../utils/sessionStatus";
import { SessionStateGlyph, SessionStatePill, sessionStateDescription } from "./SessionStateBadge";
import { TerminalPane } from "./TerminalPane";

interface PreviewTabButtonProps {
  paneId: string;
  tab: Extract<WorkbenchTab, { kind: "preview" }>;
  isActive: boolean;
  isDraggingThis: boolean;
  hasDragPayload: boolean;
  onDragStart: (e: DragEvent<HTMLDivElement>) => void;
  onDragEnter: (e: DragEvent<HTMLDivElement>) => void;
  onDragOver: (e: DragEvent<HTMLDivElement>) => void;
  onDrop: (e: DragEvent<HTMLDivElement>) => void;
  onDragEnd: () => void;
  onFocus: () => void;
  onPin: () => void;
  onClose: () => void;
  onContextMenu: (x: number, y: number) => void;
}

const PreviewTabButton = memo(function PreviewTabButton({
  tab,
  isActive,
  isDraggingThis,
  onDragStart,
  onDragEnter,
  onDragOver,
  onDrop,
  onDragEnd,
  onFocus,
  onPin,
  onClose,
  onContextMenu,
}: PreviewTabButtonProps) {
  const fileSize = usePreviewStore((s) => {
    const t = s.entries[previewEntryId(tab.sessionId, tab.previewKey)]?.target;
    return t?.kind === "file" ? t.data.size : null;
  });
  const label = descriptorShortLabel(tab.descriptor);
  const isEphemeral = Boolean(tab.isPreview);
  const sizeText = fileSize !== null ? ` (${(fileSize / 1024).toFixed(1)} KB)` : "";
  const fullTitle =
    (tab.descriptor.kind === "file"
      ? tab.descriptor.relPath
      : `${tab.descriptor.repoRelPath}${tab.descriptor.filePath ? `/${tab.descriptor.filePath}` : ""}`) +
    sizeText +
    (isEphemeral ? " (Preview — double-click to keep open)" : "");

  return (
    <div
      tabIndex={0}
      draggable
      role="tab"
      aria-selected={isActive}
      className={`tab-btn wb-tab-preview ${isActive ? "active" : ""} ${isEphemeral ? "wb-tab-ephemeral" : ""} ${isDraggingThis ? "dragging" : ""}`}
      data-preview-tab={tab.previewKey}
      data-pane-tab={tab.id}
      data-tab-preview={isEphemeral ? "true" : "false"}
      onDragStart={onDragStart}
      onDragEnter={onDragEnter}
      onDragOver={onDragOver}
      onDrop={onDrop}
      onDragEnd={onDragEnd}
      onClick={(e) => {
        e.stopPropagation();
        onFocus();
      }}
      onDoubleClick={(e) => {
        if (!isEphemeral) return;
        e.stopPropagation();
        onPin();
      }}
      onAuxClick={(e) => {
        if (e.button === 1) {
          e.preventDefault();
          e.stopPropagation();
          onClose();
        }
      }}
      onContextMenu={(e) => {
        e.preventDefault();
        e.stopPropagation();
        onFocus();
        onContextMenu(e.clientX, e.clientY);
      }}
      onKeyDown={(e) => {
        if (e.target !== e.currentTarget) return;
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          onFocus();
        }
      }}
      title={fullTitle}
    >
      {tab.descriptor.kind === "diff" ? (
        <GitCompareArrows size={12} color="var(--status-warn)" />
      ) : (
        <FileTypeIcon path={tab.descriptor.relPath} size={13} />
      )}
      <span className="tree-name">{label}</span>
      <button
        type="button"
        className="icon-btn tab-close-btn"
        onClick={(e) => {
          e.stopPropagation();
          onClose();
        }}
        aria-label={`Close ${label}`}
        title={`Close ${label}`}
      >
        <X size={11} />
      </button>
    </div>
  );
});

interface TerminalSlotProps {
  sessionId: string;
  hostMapRef: MutableRefObject<Map<string, HTMLDivElement>>;
  parkingRef: MutableRefObject<HTMLDivElement | null>;
}

function TerminalSlot({ sessionId, hostMapRef, parkingRef }: TerminalSlotProps) {
  const slotRef = useRef<HTMLDivElement | null>(null);

  useLayoutEffect(() => {
    const slot = slotRef.current;
    if (!slot) return;
    let host = hostMapRef.current.get(sessionId);
    if (!host) {
      host = document.createElement("div");
      host.className = "wb-term-portal-host";
      hostMapRef.current.set(sessionId, host);
    }
    if (host.parentElement !== slot) {
      const savedTop = host.dataset.savedScrollTop;
      host.style.width = "";
      host.style.height = "";
      slot.appendChild(host);
      if (savedTop !== undefined) {
        const vp = host.querySelector<HTMLElement>(".xterm-viewport");
        if (vp) {
          vp.scrollTop = Number(savedTop);
        }
        delete host.dataset.savedScrollTop;
      }
    }
    return () => {
      const parking = parkingRef.current;
      if (parking && host && host.parentElement === slot) {
        const rect = slot.getBoundingClientRect();
        if (rect.width > 0 && rect.height > 0) {
          host.style.width = `${rect.width}px`;
          host.style.height = `${rect.height}px`;
        }
        const vp = host.querySelector<HTMLElement>(".xterm-viewport");
        if (vp) {
          host.dataset.savedScrollTop = String(vp.scrollTop);
        }
        parking.appendChild(host);
      }
    };
  }, [sessionId, hostMapRef, parkingRef]);

  return <div ref={slotRef} className="wb-term-slot" data-term-slot={sessionId} />;
}

interface TabContextMenuState {
  x: number;
  y: number;
  paneId: string;
  tab: WorkbenchTab;
}

export interface WorkbenchStageProps {
  project: Project | null;
  sessions: SessionSummary[];
  allSessions: SessionSummary[];
  layout: ProjectWorkbenchLayout;
  focusedSession: SessionSummary | null;
  effectivePasteSessionId: string | null;
  stageMaximized: boolean;
  searchTrigger: { sessionId: string; seq: number } | null;
  appearance: AppearanceSettings;
  presets: AgentPreset[];
  spawnError: string | null;
  dragPayload: WorkbenchDragPayload | null;
  onDragStartTab: (fromPaneId: string, tabId: string) => void;
  onDragEnd: () => void;
  onDropPayloadOnPane: (
    payload: WorkbenchDragPayload,
    targetPaneId: string,
    zone: DropZone,
    insertBeforeTabId?: string,
  ) => void;
  onFocusPane: (paneId: string, tabId?: string | null) => void;
  onPinTab: (paneId: string, tabId: string) => void;
  onPinSessionTab: (sessionId: string) => void;
  onSplitPane: (paneId: string, direction: SplitDirection) => void;
  onCloseTab: (paneId: string, tab: WorkbenchTab) => void;
  onCloseOtherTabs: (paneId: string, tabId: string) => void;
  onUpdateSplitRatio: (splitId: string, ratio: number) => void;
  onToggleMaximizeStage: () => void;
  onTriggerTerminalSearch: (sessionId?: string) => void;
  onRenameSession: (sessionId: string, title: string) => void;
  onArchiveSession: (sessionId: string, archived: boolean) => void;
  onStopSession: (id: string) => void;
  onRestartSession: (session: SessionSummary, resume?: boolean) => void;
  onDeleteSession: (id: string) => void;
  onLaunchPresetAtLocation: (
    preset: AgentPreset,
    location: SessionLocation,
    cwdRel?: string,
  ) => void;
  onLaunchShellInSession: (baseSession: SessionSummary, cwdRel?: string) => void;
  onOpenNewSessionModal: (projectId: string) => void;
  onOpenAddProjectModal: () => void;
  onOpenFileLink: (
    session: SessionSummary,
    relPath: string,
    opts?: { startLine?: number; endLine?: number; pin?: boolean },
  ) => void;
  onToggleDiffStaged: (
    sessionId: string,
    repoRelPath: string,
    filePath: string | undefined,
    staged: boolean,
  ) => void;
  onSendToTui: (text: string) => Promise<void>;
  onSendToSession: (sessionId: string, text: string) => Promise<void>;
}

function computeDropZone(rect: DOMRect, clientX: number, clientY: number): DropZone {
  const rx = (clientX - rect.left) / Math.max(1, rect.width);
  const ry = (clientY - rect.top) / Math.max(1, rect.height);
  const edge = 0.24;
  if (rx < edge) return "left";
  if (rx > 1 - edge) return "right";
  if (ry < edge) return "top";
  if (ry > 1 - edge) return "bottom";
  return "center";
}

function dropZoneLabel(zone: DropZone): string {
  switch (zone) {
    case "left":
      return "Split Left";
    case "right":
      return "Split Right";
    case "top":
      return "Split Up";
    case "bottom":
      return "Split Down";
    default:
      return "Merge into Pane";
  }
}

export function WorkbenchStage({
  project,
  sessions,
  allSessions,
  layout,
  focusedSession,
  effectivePasteSessionId,
  stageMaximized,
  searchTrigger,
  appearance,
  presets,
  spawnError,
  dragPayload,
  onDragStartTab,
  onDragEnd,
  onDropPayloadOnPane,
  onFocusPane,
  onPinTab,
  onPinSessionTab,
  onSplitPane,
  onCloseTab,
  onCloseOtherTabs,
  onUpdateSplitRatio,
  onToggleMaximizeStage,
  onTriggerTerminalSearch,
  onRenameSession,
  onArchiveSession,
  onStopSession,
  onRestartSession,
  onDeleteSession,
  onLaunchPresetAtLocation,
  onLaunchShellInSession,
  onOpenNewSessionModal,
  onOpenAddProjectModal,
  onOpenFileLink,
  onToggleDiffStaged,
  onSendToTui,
  onSendToSession,
}: WorkbenchStageProps) {
  const allLayouts = useWorkbenchStore((s) => s.layouts);

  const [selectedLocationId, setSelectedLocationId] = useState<string | null>(null);
  const [mountedSessionIds, setMountedSessionIds] = useState<string[]>([]);
  const [editingTab, setEditingTab] = useState<{ id: string; value: string } | null>(null);
  const [dropHover, setDropHover] = useState<{ paneId: string; zone: DropZone } | null>(null);
  const [tabBarHoverPaneId, setTabBarHoverPaneId] = useState<string | null>(null);
  const [tabContextMenu, setTabContextMenu] = useState<TabContextMenuState | null>(null);
  const [previewSlots, setPreviewSlots] = useState<Record<string, HTMLDivElement>>({});

  const hostMapRef = useRef<Map<string, HTMLDivElement>>(new Map());
  const parkingRef = useRef<HTMLDivElement | null>(null);
  const slotRefCallbacksRef = useRef<Map<string, (el: HTMLDivElement | null) => void>>(new Map());

  const getPreviewSlotRef = useCallback((paneId: string) => {
    let cb = slotRefCallbacksRef.current.get(paneId);
    if (!cb) {
      cb = (el: HTMLDivElement | null) => {
        setPreviewSlots((prev) => {
          if (!el) {
            if (!(paneId in prev)) return prev;
            const next = { ...prev };
            delete next[paneId];
            return next;
          }
          if (prev[paneId] === el) return prev;
          return { ...prev, [paneId]: el };
        });
      };
      slotRefCallbacksRef.current.set(paneId, cb);
    }
    return cb;
  }, []);

  const getOrCreateHost = useCallback((sessionId: string): HTMLDivElement => {
    let host = hostMapRef.current.get(sessionId);
    if (!host) {
      host = document.createElement("div");
      host.className = "wb-term-portal-host";
      hostMapRef.current.set(sessionId, host);
    }
    return host;
  }, []);

  const statusFor = useDisplayState();
  const sessionMap = useMemo(
    () => new Map(sessions.map((s) => [s.id, s])),
    [sessions],
  );

  const menuFileOwner =
    tabContextMenu && tabContextMenu.tab.kind !== "surface"
      ? sessionMap.get(tabContextMenu.tab.sessionId)
      : undefined;

  const liveProjectSessions = useMemo(
    () => sessions.filter((s) => isSessionLive(s)),
    [sessions],
  );

  const panes = useMemo(() => listPanes(layout.root), [layout.root]);
  const panesRef = useRef(panes);
  panesRef.current = panes;
  const focusedPaneIdRef = useRef(layout.focusedPaneId);
  focusedPaneIdRef.current = layout.focusedPaneId;

  const handleTerminalFocus = useCallback(
    (sessionId: string) => {
      const locPane = panesRef.current.find((p) => {
        const act = activeTabInPane(p);
        return act?.kind === "terminal" && act.sessionId === sessionId;
      });
      if (locPane) {
        onFocusPane(locPane.id);
      }
    },
    [onFocusPane],
  );

  const handleTerminalUserInput = useCallback(
    (sessionId: string) => {
      onPinSessionTab(sessionId);
    },
    [onPinSessionTab],
  );

  const handleTerminalSplit = useCallback(
    (sessionId: string, dir: SplitDirection) => {
      const locPane = panesRef.current.find((p) => {
        const act = activeTabInPane(p);
        return act?.kind === "terminal" && act.sessionId === sessionId;
      });
      onSplitPane(locPane?.id ?? focusedPaneIdRef.current, dir);
    },
    [onSplitPane],
  );

  const visibleSessionIds = useMemo(() => {
    const set = new Set<string>();
    for (const pane of panes) {
      if (stageMaximized && pane.id !== layout.focusedPaneId) continue;
      const act = activeTabInPane(pane);
      if (act?.kind === "terminal" && sessionMap.has(act.sessionId)) {
        set.add(act.sessionId);
      }
    }
    return set;
  }, [panes, sessionMap, stageMaximized, layout.focusedPaneId]);

  const focusedPane = useMemo(
    () => panes.find((p) => p.id === layout.focusedPaneId) ?? panes[0] ?? null,
    [panes, layout.focusedPaneId],
  );
  const focusedActiveTab = activeTabInPane(focusedPane);
  const focusedTerminalSessionId =
    focusedActiveTab?.kind === "terminal" ? focusedActiveTab.sessionId : null;

  useEffect(() => {
    if (!project || project.locations.length === 0) {
      setSelectedLocationId(null);
      return;
    }
    setSelectedLocationId((curr) =>
      curr && project.locations.some((l) => l.id === curr)
        ? curr
        : project.locations[0].id,
    );
  }, [project]);

  const activeLocation =
    project?.locations.find((l) => l.id === selectedLocationId) ??
    project?.locations[0] ??
    null;

  useEffect(() => {
    if (!dragPayload) {
      setDropHover(null);
      setTabBarHoverPaneId(null);
    }
  }, [dragPayload]);

  const openTabSessionIds = useMemo(() => {
    const ids = new Set<string>();
    for (const projLayout of Object.values(allLayouts)) {
      for (const pane of listPanes(projLayout.root)) {
        for (const tab of pane.tabs) {
          if (tab.kind === "terminal") {
            ids.add(tab.sessionId);
          }
        }
      }
    }
    return ids;
  }, [allLayouts]);

  useEffect(() => {
    const aliveActiveIds = new Set(
      allSessions.filter((s) => !s.archived).map((s) => s.id),
    );
    setMountedSessionIds((prev) => {
      const next = computeMountedTerminalIds({
        prevOrder: prev,
        visibleIds: visibleSessionIds,
        openTabSessionIds,
        aliveActiveIds,
      });
      if (next.length === prev.length && next.every((id, idx) => id === prev[idx])) {
        return prev;
      }
      return next;
    });
  }, [allSessions, visibleSessionIds, openTabSessionIds]);

  // Dispose evicted/archived/deleted terminal portal host divs after React unmounts their portals.
  useEffect(() => {
    const mountedSet = new Set(mountedSessionIds);
    for (const [sid, host] of hostMapRef.current.entries()) {
      if (!mountedSet.has(sid)) {
        host.remove();
        hostMapRef.current.delete(sid);
      }
    }
  }, [mountedSessionIds]);

  const pooledSessions = useMemo(
    () =>
      allSessions.filter(
        (s) => !s.archived && (visibleSessionIds.has(s.id) || mountedSessionIds.includes(s.id)),
      ),
    [allSessions, visibleSessionIds, mountedSessionIds],
  );

  const commitTabRename = (originalTitle: string) => {
    if (!editingTab) return;
    const trimmed = editingTab.value.trim();
    const { id } = editingTab;
    setEditingTab(null);
    if (!trimmed || trimmed === originalTitle) return;
    onRenameSession(id, trimmed);
  };

  const hasAnyTabs = useMemo(
    () => panes.some((p) => p.tabs.length > 0),
    [panes],
  );

  const canDropOnBody = useCallback(
    (pane: PaneNode): boolean => {
      if (!dragPayload) return false;
      if (dragPayload.kind === "tab" && dragPayload.fromPaneId === pane.id && pane.tabs.length <= 1) {
        return false;
      }
      return true;
    },
    [dragPayload],
  );

  const startSplitResize = (splitId: string, direction: SplitDirection) => {
    return (e: React.MouseEvent<HTMLDivElement>) => {
      e.preventDefault();
      const splitEl = e.currentTarget.parentElement;
      if (!splitEl) return;
      const rect = splitEl.getBoundingClientRect();
      const total = direction === "horizontal" ? rect.width : rect.height;
      if (total <= 20) return;

      const resizerEl = e.currentTarget;
      const firstChild = resizerEl.previousElementSibling as HTMLElement | null;
      const secondChild = resizerEl.nextElementSibling as HTMLElement | null;
      let latestRatio: number | null = null;

      resizerEl.classList.add("dragging");
      const prevSelect = document.body.style.userSelect;
      const prevCursor = document.body.style.cursor;
      document.body.style.userSelect = "none";
      document.body.style.cursor = direction === "horizontal" ? "col-resize" : "row-resize";

      const onMove = (ev: MouseEvent) => {
        const pos = direction === "horizontal" ? ev.clientX - rect.left : ev.clientY - rect.top;
        const ratio = Math.max(0.15, Math.min(0.85, pos / total));
        latestRatio = ratio;
        if (firstChild && secondChild) {
          firstChild.style.flex = `${ratio} 1 0%`;
          secondChild.style.flex = `${1 - ratio} 1 0%`;
        }
      };

      const onUp = () => {
        window.removeEventListener("mousemove", onMove);
        window.removeEventListener("mouseup", onUp);
        resizerEl.classList.remove("dragging");
        document.body.style.userSelect = prevSelect;
        document.body.style.cursor = prevCursor;
        if (latestRatio !== null) {
          onUpdateSplitRatio(splitId, latestRatio);
        }
      };

      window.addEventListener("mousemove", onMove);
      window.addEventListener("mouseup", onUp);
    };
  };

  const renderEmptyProjectStage = () => {
    if (!project) {
      return (
        <div className="empty-state">
          <Terminal size={24} />
          <div style={{ color: "var(--text-primary)", fontWeight: 500 }}>
            No project selected
          </div>
          <div style={{ fontSize: "var(--ui-text-12)", color: "var(--text-muted)" }}>
            Create a project or click/drag a session from the sidebar.
          </div>
          <button className="btn-primary" onClick={onOpenAddProjectModal}>
            <Plus size={14} />
            Create Project
          </button>
        </div>
      );
    }

    return (
      <div className="empty-state">
        <Terminal size={24} color="var(--text-muted)" />
        <div style={{ color: "var(--text-primary)", fontWeight: 500 }}>
          {project.name}
        </div>
        <div style={{ fontSize: "var(--ui-text-12)", color: "var(--text-muted)" }}>
          Click or drag any session from the sidebar, or launch a new one below.
        </div>

        {project.locations.length > 0 && (
          <div className="location-chips">
            {project.locations.map((loc) => {
              const selected = loc.id === activeLocation?.id;
              return (
                <button
                  key={loc.id}
                  type="button"
                  className={`location-chip ${selected ? "active" : ""}`}
                  onClick={() => setSelectedLocationId(loc.id)}
                  title={loc.root_path}
                >
                  {loc.node.kind === "ssh" ? (
                    <Server size={12} color="var(--status-warn)" />
                  ) : loc.node.kind === "remote_daemon" ? (
                    <Cpu size={12} color="var(--accent)" />
                  ) : (
                    <FolderGit2 size={12} color="var(--accent)" />
                  )}
                  <span>{loc.label}</span>
                  <span className="preset-cmd" style={{ maxWidth: 180 }}>
                    {loc.root_path}
                  </span>
                </button>
              );
            })}
          </div>
        )}

        <div
          style={{
            display: "flex",
            gap: 8,
            flexWrap: "wrap",
            justifyContent: "center",
            marginTop: 6,
          }}
        >
          {activeLocation &&
            presets.map((preset) => (
                <button
                  key={preset.id}
                  className="btn-ghost"
                  onClick={() => onLaunchPresetAtLocation(preset, activeLocation)}
                >
                  <AgentPresetIcon presetId={preset.id} size={13} />
                  {preset.name}
                </button>
              ))}
          <button
            className={activeLocation ? "btn-ghost" : "btn-primary"}
            onClick={() => onOpenNewSessionModal(project.id)}
          >
            <Plus size={13} />
            New Session
          </button>
        </div>
      </div>
    );
  };

  const renderPreviewTabBody = (
    tab: Extract<WorkbenchTab, { kind: "preview" }>,
    paneId: string,
  ) => (
    <PreviewPaneHost
      tab={tab}
      paneId={paneId}
      headerActionsHost={previewSlots[paneId] ?? null}
      session={sessionMap.get(tab.sessionId) ?? focusedSession}
      liveProjectSessions={liveProjectSessions}
      effectivePasteSessionId={effectivePasteSessionId}
      onPinTab={onPinTab}
      onToggleDiffStaged={onToggleDiffStaged}
      onSendToTui={onSendToTui}
      onSendToSession={onSendToSession}
      onOpenFileLink={onOpenFileLink}
    />
  );

  const renderPane = (pane: PaneNode): ReactNode => {
    const isFocused = pane.id === layout.focusedPaneId;
    const isSinglePane = panes.length === 1;
    const activeTab = activeTabInPane(pane);
    const activeTerminalSession =
      activeTab?.kind === "terminal" ? (sessionMap.get(activeTab.sessionId) ?? null) : null;
    const canStopActive = Boolean(activeTerminalSession && isSessionLive(activeTerminalSession));

    const dropState = dropHover?.paneId === pane.id ? dropHover.zone : null;
    const bodyDroppable = canDropOnBody(pane);
    const actionTargetProjectId = project?.id ?? null;

    return (
      <div
        key={pane.id}
        className={`wb-pane ${isFocused ? "focused" : ""} ${!isSinglePane ? "wb-pane-split" : ""} ${activeTab?.kind === "preview" ? "pane-preview" : ""}`}
        data-pane-id={pane.id}
        data-pane-focused={isFocused ? "true" : "false"}
        onMouseDown={() => onFocusPane(pane.id)}
      >
        <div className="wb-pane-header">
          <div
            className={`wb-pane-tabs ${dragPayload && tabBarHoverPaneId === pane.id ? "drop-active" : ""}`}
            role="tablist"
            onDragEnter={(e) => {
              if (!dragPayload) return;
              e.preventDefault();
            }}
            onDragOver={(e) => {
              if (!dragPayload) return;
              e.preventDefault();
              e.dataTransfer.dropEffect = dragPayload.kind === "tab" ? "move" : "copy";
              if (tabBarHoverPaneId !== pane.id) {
                setTabBarHoverPaneId(pane.id);
              }
            }}
            onDragLeave={(e) => {
              if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
                setTabBarHoverPaneId((prev) => (prev === pane.id ? null : prev));
              }
            }}
            onDrop={(e) => {
              if (!dragPayload) return;
              e.preventDefault();
              setTabBarHoverPaneId(null);
              setDropHover(null);
              onDropPayloadOnPane(dragPayload, pane.id, "center");
              onDragEnd();
            }}
          >
            {pane.tabs.map((tab) => {
              const isActive = activeTab?.id === tab.id;
              const isDraggingThis = dragPayload?.kind === "tab" && dragPayload.tabId === tab.id;
              if (tab.kind === "terminal") {
                const s = sessionMap.get(tab.sessionId);
                if (!s) return null;
                const status = statusFor(s);
                const isEphemeral = Boolean(tab.isPreview);
                return (
                  <div
                    key={tab.id}
                    tabIndex={0}
                    draggable={!editingTab}
                    role="tab"
                    aria-selected={isActive}
                    className={`tab-btn ${isActive ? "active" : ""} ${isEphemeral ? "wb-tab-ephemeral" : ""} ${isDraggingThis ? "dragging" : ""}`}
                    data-session-id={s.id}
                    data-session-state={displayState(s)}
                    data-session-status={status}
                    data-pane-tab={tab.id}
                    data-tab-preview={isEphemeral ? "true" : "false"}
                    onDragStart={(e) => {
                      e.dataTransfer.effectAllowed = "move";
                      e.dataTransfer.setData("text/plain", `tab:${tab.id}`);
                      onDragStartTab(pane.id, tab.id);
                    }}
                    onDragEnter={(e) => {
                      if (!dragPayload) return;
                      if (dragPayload.kind === "tab" && dragPayload.tabId === tab.id) return;
                      e.preventDefault();
                    }}
                    onDragOver={(e) => {
                      if (!dragPayload) return;
                      if (dragPayload.kind === "tab" && dragPayload.tabId === tab.id) return;
                      e.preventDefault();
                      e.stopPropagation();
                      e.dataTransfer.dropEffect = dragPayload.kind === "tab" ? "move" : "copy";
                      if (tabBarHoverPaneId !== pane.id) {
                        setTabBarHoverPaneId(pane.id);
                      }
                    }}
                    onDrop={(e) => {
                      if (!dragPayload) return;
                      if (dragPayload.kind === "tab" && dragPayload.tabId === tab.id) return;
                      e.preventDefault();
                      e.stopPropagation();
                      setTabBarHoverPaneId(null);
                      setDropHover(null);
                      onDropPayloadOnPane(dragPayload, pane.id, "center", tab.id);
                      onDragEnd();
                    }}
                    onDragEnd={() => {
                      setDropHover(null);
                      setTabBarHoverPaneId(null);
                      onDragEnd();
                    }}
                    onClick={(e) => {
                      e.stopPropagation();
                      onFocusPane(pane.id, tab.id);
                    }}
                    onDoubleClick={(e) => {
                      if (!isEphemeral) return;
                      e.stopPropagation();
                      onPinTab(pane.id, tab.id);
                    }}
                    onAuxClick={(e) => {
                      if (e.button === 1) {
                        e.preventDefault();
                        e.stopPropagation();
                        onCloseTab(pane.id, tab);
                      }
                    }}
                    onContextMenu={(e) => {
                      e.preventDefault();
                      e.stopPropagation();
                      onFocusPane(pane.id, tab.id);
                      setTabContextMenu({ x: e.clientX, y: e.clientY, paneId: pane.id, tab });
                    }}
                    onKeyDown={(e) => {
                      if (e.target !== e.currentTarget) return;
                      if (e.key === "Enter" || e.key === " ") {
                        e.preventDefault();
                        onFocusPane(pane.id, tab.id);
                      }
                    }}
                    title={`${s.title} — ${s.command} (${s.cwd})${isEphemeral ? " (Preview — double-click to keep open)" : ""}\n${sessionStateDescription(s, status)}`}
                  >
                    <SessionStateGlyph state={status} exitCode={sessionExitCode(s)} />
                    {editingTab?.id === s.id ? (
                      <input
                        className="inline-rename-input"
                        value={editingTab.value}
                        autoFocus
                        aria-label={`Rename tab ${s.title}`}
                        onClick={(e) => e.stopPropagation()}
                        onChange={(e) => setEditingTab({ id: s.id, value: e.target.value })}
                        onBlur={() => commitTabRename(s.title)}
                        onKeyDown={(e) => {
                          e.stopPropagation();
                          if (e.key === "Enter") {
                            e.preventDefault();
                            commitTabRename(s.title);
                          } else if (e.key === "Escape") {
                            e.preventDefault();
                            setEditingTab(null);
                          }
                        }}
                      />
                    ) : (
                      <span
                        className="tree-name"
                        onDoubleClick={(e) => {
                          e.stopPropagation();
                          if (isEphemeral) {
                            onPinTab(pane.id, tab.id);
                            return;
                          }
                          setEditingTab({ id: s.id, value: s.title });
                        }}
                      >
                        {s.title}
                      </span>
                    )}
                    {needsAttention(status) && (
                      <SessionStatePill state={status} />
                    )}
                    {s.node.kind === "ssh" && <span className="kbd">SSH</span>}
                    {s.node.kind === "remote_daemon" && <span className="kbd">NODE</span>}
                    <button
                      type="button"
                      className="icon-btn tab-close-btn"
                      onClick={(e) => {
                        e.stopPropagation();
                        onCloseTab(pane.id, tab);
                      }}
                      aria-label={`Close tab ${s.title}`}
                      title="Close tab (keeps session running in sidebar)"
                    >
                      <X size={11} />
                    </button>
                  </div>
                );
              }

              if (tab.kind === "surface") {
                return (
                  <div
                    key={tab.id}
                    tabIndex={0}
                    draggable
                    role="tab"
                    aria-selected={isActive}
                    className={`tab-btn ${isActive ? "active" : ""} ${tab.isPreview ? "wb-tab-ephemeral" : ""} ${isDraggingThis ? "dragging" : ""}`}
                    data-surface-tab={tab.surfaceId}
                    data-pane-tab={tab.id}
                    onClick={(e) => {
                      e.stopPropagation();
                      onFocusPane(pane.id, tab.id);
                    }}
                    onDoubleClick={(e) => {
                      if (!tab.isPreview) return;
                      e.stopPropagation();
                      onPinTab(pane.id, tab.id);
                    }}
                    onAuxClick={(e) => {
                      if (e.button === 1) {
                        e.preventDefault();
                        e.stopPropagation();
                        onCloseTab(pane.id, tab);
                      }
                    }}
                    onContextMenu={(e) => {
                      e.preventDefault();
                      e.stopPropagation();
                      onFocusPane(pane.id, tab.id);
                      setTabContextMenu({ x: e.clientX, y: e.clientY, paneId: pane.id, tab });
                    }}
                  >
                    <span className="tree-name">{tab.title}</span>
                    <button
                      type="button"
                      className="icon-btn tab-close-btn"
                      onClick={(e) => {
                        e.stopPropagation();
                        onCloseTab(pane.id, tab);
                      }}
                      aria-label={`Close ${tab.title}`}
                    >
                      <X size={11} />
                    </button>
                  </div>
                );
              }

              return (
                <PreviewTabButton
                  key={tab.id}
                  paneId={pane.id}
                  tab={tab}
                  isActive={isActive}
                  isDraggingThis={isDraggingThis}
                  hasDragPayload={Boolean(dragPayload)}
                  onDragStart={(e) => {
                    e.dataTransfer.effectAllowed = "move";
                    e.dataTransfer.setData("text/plain", `tab:${tab.id}`);
                    onDragStartTab(pane.id, tab.id);
                  }}
                  onDragEnter={(e) => {
                    if (!dragPayload) return;
                    if (dragPayload.kind === "tab" && dragPayload.tabId === tab.id) return;
                    e.preventDefault();
                  }}
                  onDragOver={(e) => {
                    if (!dragPayload) return;
                    if (dragPayload.kind === "tab" && dragPayload.tabId === tab.id) return;
                    e.preventDefault();
                    e.stopPropagation();
                    e.dataTransfer.dropEffect = dragPayload.kind === "tab" ? "move" : "copy";
                    if (tabBarHoverPaneId !== pane.id) {
                      setTabBarHoverPaneId(pane.id);
                    }
                  }}
                  onDrop={(e) => {
                    if (!dragPayload) return;
                    if (dragPayload.kind === "tab" && dragPayload.tabId === tab.id) return;
                    e.preventDefault();
                    e.stopPropagation();
                    setTabBarHoverPaneId(null);
                    setDropHover(null);
                    onDropPayloadOnPane(dragPayload, pane.id, "center", tab.id);
                    onDragEnd();
                  }}
                  onDragEnd={() => {
                    setDropHover(null);
                    setTabBarHoverPaneId(null);
                    onDragEnd();
                  }}
                  onFocus={() => onFocusPane(pane.id, tab.id)}
                  onPin={() => onPinTab(pane.id, tab.id)}
                  onClose={() => onCloseTab(pane.id, tab)}
                  onContextMenu={(x, y) => setTabContextMenu({ x, y, paneId: pane.id, tab })}
                />
              );
            })}
          </div>

          {(project || activeTab?.kind === "surface") && (
            <div className="wb-pane-actions">
              {activeTab?.kind === "preview" ? (
                <>
                  <div
                    className="wb-preview-header-slot"
                    ref={getPreviewSlotRef(pane.id)}
                  />
                  <span className="wb-actions-sep" aria-hidden="true" />
                </>
              ) : (
                <>
                  {canStopActive && activeTerminalSession && (
                    <button
                      type="button"
                      className="icon-btn"
                      onClick={(e) => {
                        e.stopPropagation();
                        onStopSession(activeTerminalSession.id);
                      }}
                      aria-label={`Stop ${activeTerminalSession.title}`}
                      title="Stop process (keep session)"
                    >
                      <Square size={9} fill="currentColor" />
                      <span className="tab-action-label">Stop</span>
                    </button>
                  )}

                  {activeTerminalSession && (
                    <button
                      type="button"
                      className="icon-btn tab-action-secondary"
                      onClick={(e) => {
                        e.stopPropagation();
                        onFocusPane(pane.id, activeTab?.id);
                        onTriggerTerminalSearch(activeTerminalSession.id);
                      }}
                      aria-label="Find in terminal"
                      title="Find in terminal (Ctrl+Shift+F)"
                    >
                      <Search size={12} />
                    </button>
                  )}

                  {activeTerminalSession &&
                    (isFocused || isSinglePane || activeTerminalSession.id === focusedSession?.id) && (
                      <button
                        type="button"
                        className="icon-btn"
                        onClick={(e) => {
                          e.stopPropagation();
                          onLaunchShellInSession(activeTerminalSession);
                        }}
                        aria-label="New Shell in current directory"
                        title="New Shell in current directory"
                      >
                        <Plus size={13} />
                        <span className="tab-action-label">Shell</span>
                      </button>
                    )}

                  {activeTerminalSession &&
                    (isFocused || isSinglePane || activeTerminalSession.id === focusedSession?.id) &&
                    actionTargetProjectId && (
                      <button
                        type="button"
                        className="icon-btn"
                        onClick={(e) => {
                          e.stopPropagation();
                          onOpenNewSessionModal(actionTargetProjectId);
                        }}
                        aria-label="New Session"
                        title="Launch new Session in this Project"
                      >
                        <Terminal size={12} />
                        <span className="tab-action-label">Session</span>
                      </button>
                    )}
                </>
              )}

              <button
                type="button"
                className="icon-btn"
                onClick={(e) => {
                  e.stopPropagation();
                  onSplitPane(pane.id, "horizontal");
                }}
                aria-label="Split Right"
                title="Split Right (Side by Side)"
              >
                <Columns2 size={13} />
              </button>

              <button
                type="button"
                className="icon-btn"
                onClick={(e) => {
                  e.stopPropagation();
                  onSplitPane(pane.id, "vertical");
                }}
                aria-label="Split Down"
                title="Split Down (Top / Bottom)"
              >
                <Rows2 size={13} />
              </button>

              <button
                type="button"
                className={`icon-btn tab-action-secondary ${stageMaximized ? "active" : ""}`}
                onClick={(e) => {
                  e.stopPropagation();
                  onFocusPane(pane.id);
                  onToggleMaximizeStage();
                }}
                aria-label={stageMaximized ? "Restore layout" : "Maximize current tab"}
                title={
                  stageMaximized
                    ? "Restore layout (Ctrl+Shift+M)"
                    : "Maximize current tab (Ctrl+Shift+M)"
                }
              >
                {stageMaximized ? <Minimize2 size={12} /> : <Maximize2 size={12} />}
              </button>
            </div>
          )}
        </div>

        <div className="wb-pane-body">
          {activeTab?.kind === "terminal" && sessionMap.has(activeTab.sessionId) ? (
            <TerminalSlot
              sessionId={activeTab.sessionId}
              hostMapRef={hostMapRef}
              parkingRef={parkingRef}
            />
          ) : activeTab?.kind === "preview" ? (
            renderPreviewTabBody(activeTab, pane.id)
          ) : activeTab?.kind === "surface" ? (
            <div className="agent-stage-body" data-surface-id={activeTab.surfaceId}>
              <div className="empty-state">
                <div style={{ color: "var(--text-primary)", fontWeight: 500 }}>
                  {activeTab.title}
                </div>
              </div>
            </div>
          ) : (
            <div className="agent-stage-body">{renderEmptyProjectStage()}</div>
          )}

          {/* Interactive overlay rendered inside React tree above Portals so drags never bypass it */}
          {bodyDroppable && dragPayload && (
            <div
              className="wb-drop-catch-layer"
              data-drop-pane={pane.id}
              onDragEnter={(e) => {
                e.preventDefault();
                e.stopPropagation();
              }}
              onDragOver={(e) => {
                e.preventDefault();
                e.stopPropagation();
                e.dataTransfer.dropEffect = dragPayload.kind === "tab" ? "move" : "copy";
                const zone = computeDropZone(
                  e.currentTarget.getBoundingClientRect(),
                  e.clientX,
                  e.clientY,
                );
                setDropHover((prev) =>
                  prev?.paneId === pane.id && prev.zone === zone ? prev : { paneId: pane.id, zone },
                );
              }}
              onDragLeave={(e) => {
                if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
                  setDropHover((prev) => (prev?.paneId === pane.id ? null : prev));
                }
              }}
              onDrop={(e) => {
                e.preventDefault();
                e.stopPropagation();
                const zone = computeDropZone(
                  e.currentTarget.getBoundingClientRect(),
                  e.clientX,
                  e.clientY,
                );
                setDropHover(null);
                setTabBarHoverPaneId(null);
                onDropPayloadOnPane(dragPayload, pane.id, zone);
                onDragEnd();
              }}
            >
              {dropState && (
                <div className={`wb-drop-preview wb-drop-preview-${dropState}`}>
                  <span className="wb-drop-badge">{dropZoneLabel(dropState)}</span>
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    );
  };

  const renderNode = (node: LayoutNode): ReactNode => {
    if (node.type === "pane") {
      return renderPane(node);
    }
    const [first, second] = node.children;
    return (
      <div
        key={node.id}
        className={`wb-split wb-split-${node.direction}`}
        data-split-id={node.id}
        data-split-direction={node.direction}
      >
        <div className="wb-split-child" style={{ flex: stageMaximized ? 1 : `${node.ratio} 1 0%` }}>
          {renderNode(first)}
        </div>
        <div
          className={`wb-resizer wb-resizer-${node.direction}`}
          onMouseDown={startSplitResize(node.id, node.direction)}
        />
        <div className="wb-split-child" style={{ flex: stageMaximized ? 1 : `${1 - node.ratio} 1 0%` }}>
          {renderNode(second)}
        </div>
      </div>
    );
  };

  return (
    <main data-tab-maximized={stageMaximized} className="pane pane-agent" aria-label="Agent TUI Stage">
      {spawnError && (
        <div style={{ padding: "8px 12px" }}>
          <div className="error-banner">{spawnError}</div>
        </div>
      )}

      <div
        className="wb-root"
        onDragEnter={(e) => {
          if (hasAnyTabs || !dragPayload) return;
          e.preventDefault();
        }}
        onDragOver={(e) => {
          if (hasAnyTabs || !dragPayload) return;
          e.preventDefault();
          e.dataTransfer.dropEffect = dragPayload.kind === "tab" ? "move" : "copy";
          const rootPaneId = panes[0]?.id ?? "pane-root";
          setDropHover({ paneId: rootPaneId, zone: "center" });
        }}
        onDragLeave={(e) => {
          if (hasAnyTabs) return;
          if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
            setDropHover(null);
          }
        }}
        onDrop={(e) => {
          if (hasAnyTabs || !dragPayload) return;
          e.preventDefault();
          const rootPaneId = panes[0]?.id ?? "pane-root";
          setDropHover(null);
          onDropPayloadOnPane(dragPayload, rootPaneId, "center");
          onDragEnd();
        }}
      >
        {!hasAnyTabs ? (
          <div className="agent-stage-body" style={{ position: "relative" }}>
            {renderEmptyProjectStage()}
            {project && dragPayload && dropHover && (
              <div className="wb-drop-catch-layer" data-drop-pane={panes[0]?.id ?? "pane-root"}>
                <div className="wb-drop-preview wb-drop-preview-center">
                  <span className="wb-drop-badge">Open Here</span>
                </div>
              </div>
            )}
          </div>
        ) : (
          renderNode(layout.root)
        )}
      </div>

      {/* Offscreen layout-preserving parking container & stable portals so switching/splitting never resets xterm */}
      <div ref={parkingRef} className="wb-term-parking" aria-hidden="true" />
      {pooledSessions.map((s) =>
        createPortal(
          <TerminalPane
            session={s}
            visible={visibleSessionIds.has(s.id)}
            focused={focusedTerminalSessionId === s.id}
            appearance={appearance}
            searchTriggerSeq={searchTrigger?.sessionId === s.id ? searchTrigger.seq : 0}
            onFocus={handleTerminalFocus}
            onUserInput={handleTerminalUserInput}
            onRestart={onRestartSession}
            onDelete={onDeleteSession}
            onSplitWithDirection={handleTerminalSplit}
            onOpenFileLink={onOpenFileLink}
          />,
          getOrCreateHost(s.id),
          s.id,
        ),
      )}

      {tabContextMenu && (
        <ViewportContextMenu x={tabContextMenu.x} y={tabContextMenu.y} onClose={() => setTabContextMenu(null)}>
          {tabContextMenu.tab.kind === "terminal" ? (
            <>
              {tabContextMenu.tab.isPreview && (
                <button
                  type="button"
                  className="term-ctx-item"
                  onClick={() => {
                    const { paneId, tab } = tabContextMenu;
                    setTabContextMenu(null);
                    onPinTab(paneId, tab.id);
                  }}
                >
                  <Pin aria-hidden="true" /> Keep Open
                </button>
              )}
              <button
                type="button"
                className="term-ctx-item"
                onClick={() => {
                  const { paneId, tab } = tabContextMenu;
                  setTabContextMenu(null);
                  onCloseTab(paneId, tab);
                }}
              >
                <X aria-hidden="true" /> Close Tab
              </button>
              <button
                type="button"
                className="term-ctx-item"
                onClick={() => {
                  const { paneId, tab } = tabContextMenu;
                  setTabContextMenu(null);
                  onCloseOtherTabs(paneId, tab.id);
                }}
              >
                <CopyX aria-hidden="true" /> Close Other Tabs
              </button>
              <button
                type="button"
                className="term-ctx-item"
                onClick={() => {
                  const pid = tabContextMenu.paneId;
                  setTabContextMenu(null);
                  onSplitPane(pid, "horizontal");
                }}
              >
                <Columns2 aria-hidden="true" /> Split Right
              </button>
              <button
                type="button"
                className="term-ctx-item"
                onClick={() => {
                  const pid = tabContextMenu.paneId;
                  setTabContextMenu(null);
                  onSplitPane(pid, "vertical");
                }}
              >
                <Rows2 aria-hidden="true" /> Split Down
              </button>
              <div className="term-ctx-sep" />
              <button
                type="button"
                className="term-ctx-item"
                onClick={() => {
                  if (tabContextMenu.tab.kind !== "terminal") return;
                  const s = sessionMap.get(tabContextMenu.tab.sessionId);
                  setTabContextMenu(null);
                  if (s) setEditingTab({ id: s.id, value: s.title });
                }}
              >
                <Pencil aria-hidden="true" /> Rename Session
              </button>
              {(() => {
                if (tabContextMenu.tab.kind !== "terminal") return null;
                const s = sessionMap.get(tabContextMenu.tab.sessionId);
                if (!s || isSessionStopped(s)) return null;
                return (
                  <button
                    type="button"
                    className="term-ctx-item"
                    onClick={() => {
                      const sid = s.id;
                      setTabContextMenu(null);
                      onStopSession(sid);
                    }}
                  >
                    <Square aria-hidden="true" /> Stop Process
                  </button>
                );
              })()}
              <button
                type="button"
                className="term-ctx-item"
                onClick={() => {
                  if (tabContextMenu.tab.kind !== "terminal") return;
                  const sid = tabContextMenu.tab.sessionId;
                  setTabContextMenu(null);
                  onArchiveSession(sid, true);
                }}
              >
                <Archive aria-hidden="true" /> Archive Session
              </button>
              <button
                type="button"
                className="term-ctx-item danger"
                onClick={() => {
                  if (tabContextMenu.tab.kind === "surface") return;
                  const sid = tabContextMenu.tab.sessionId;
                  setTabContextMenu(null);
                  onDeleteSession(sid);
                }}
              >
                <Trash2 aria-hidden="true" /> Delete Session
              </button>
            </>
          ) : tabContextMenu.tab.kind === "preview" ? (
            <>
              {tabContextMenu.tab.descriptor.kind === "file" && menuFileOwner && <>
                <FileContextActions session={menuFileOwner}
                  relPath={tabContextMenu.tab.descriptor.relPath} onClose={() => setTabContextMenu(null)} />
                <div className="term-ctx-sep" />
              </>}
              {tabContextMenu.tab.isPreview && (
                <button
                  type="button"
                  className="term-ctx-item"
                  onClick={() => {
                    const { paneId, tab } = tabContextMenu;
                    setTabContextMenu(null);
                    onPinTab(paneId, tab.id);
                  }}
                >
                  <Pin aria-hidden="true" /> Keep Open
                </button>
              )}
              <button
                type="button"
                className="term-ctx-item"
                onClick={() => {
                  const { paneId, tab } = tabContextMenu;
                  setTabContextMenu(null);
                  onCloseTab(paneId, tab);
                }}
              >
                <X aria-hidden="true" /> Close Tab
              </button>
              <button
                type="button"
                className="term-ctx-item"
                onClick={() => {
                  const { paneId, tab } = tabContextMenu;
                  setTabContextMenu(null);
                  onCloseOtherTabs(paneId, tab.id);
                }}
              >
                <CopyX aria-hidden="true" /> Close Other Tabs
              </button>
              <div className="term-ctx-sep" />
              <button
                type="button"
                className="term-ctx-item"
                onClick={() => {
                  const pid = tabContextMenu.paneId;
                  setTabContextMenu(null);
                  onSplitPane(pid, "horizontal");
                }}
              >
                <Columns2 aria-hidden="true" /> Split Right
              </button>
              <button
                type="button"
                className="term-ctx-item"
                onClick={() => {
                  const pid = tabContextMenu.paneId;
                  setTabContextMenu(null);
                  onSplitPane(pid, "vertical");
                }}
              >
                <Rows2 aria-hidden="true" /> Split Down
              </button>
            </>
          ) : (
            <>
              <button
                type="button"
                className="term-ctx-item"
                onClick={() => {
                  const { paneId, tab } = tabContextMenu;
                  setTabContextMenu(null);
                  onCloseTab(paneId, tab);
                }}
              >
                <X aria-hidden="true" /> Close Tab
              </button>
              <button
                type="button"
                className="term-ctx-item"
                onClick={() => {
                  const { paneId, tab } = tabContextMenu;
                  setTabContextMenu(null);
                  onCloseOtherTabs(paneId, tab.id);
                }}
              >
                <CopyX aria-hidden="true" /> Close Other Tabs
              </button>
            </>
          )}
        </ViewportContextMenu>
      )}
    </main>
  );
}
