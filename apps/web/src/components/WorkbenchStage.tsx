import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type MutableRefObject,
} from "react";
import { createPortal } from "react-dom";
import { useWorkbenchStore } from "../stores/workbenchStore";
import { isSessionLive } from "../utils/sessionStatus";
import { computeMountedTerminalIds } from "../utils/terminalPool";
import {
  activeTabInPane,
  listPanes,
  type DropZone,
  type PaneNode,
  type SplitDirection,
} from "../utils/workbenchLayout";
import { TerminalPane } from "./TerminalPane";
import { EmptyWorkbench } from "./workbench/EmptyWorkbench";
import { PaneView, WorkbenchTabContextMenu } from "./workbench/PaneView";
import { SplitTree } from "./workbench/SplitTree";
import type { TabContextMenuState, WorkbenchStageProps } from "./workbench/types";

export type { WorkbenchStageProps };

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

  const sessionMap = useMemo(() => new Map(sessions.map((s) => [s.id, s])), [sessions]);
  const liveProjectSessions = useMemo(() => sessions.filter((s) => isSessionLive(s)), [sessions]);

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
      if (locPane) onFocusPane(locPane.id);
    },
    [onFocusPane],
  );

  const handleTerminalUserInput = useCallback(
    (sessionId: string) => onPinSessionTab(sessionId),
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
      curr && project.locations.some((l) => l.id === curr) ? curr : project.locations[0].id,
    );
  }, [project]);

  const activeLocation =
    project?.locations.find((l) => l.id === selectedLocationId) ?? project?.locations[0] ?? null;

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
          if (tab.kind === "terminal") ids.add(tab.sessionId);
        }
      }
    }
    return ids;
  }, [allLayouts]);

  useEffect(() => {
    const aliveActiveIds = new Set(allSessions.filter((s) => !s.archived).map((s) => s.id));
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

  const hasAnyTabs = useMemo(() => panes.some((p) => p.tabs.length > 0), [panes]);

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

  const renderEmptyStage = () => (
    <EmptyWorkbench
      project={project}
      activeLocation={activeLocation}
      presets={presets}
      onSelectLocation={setSelectedLocationId}
      onLaunchPresetAtLocation={onLaunchPresetAtLocation}
      onOpenNewSessionModal={onOpenNewSessionModal}
      onOpenAddProjectModal={onOpenAddProjectModal}
    />
  );

  const renderPane = (pane: PaneNode) => (
    <PaneView
      key={pane.id}
      pane={pane}
      isFocused={pane.id === layout.focusedPaneId}
      isSinglePane={panes.length === 1}
      projectId={project?.id ?? null}
      focusedSession={focusedSession}
      sessionMap={sessionMap}
      liveProjectSessions={liveProjectSessions}
      effectivePasteSessionId={effectivePasteSessionId}
      stageMaximized={stageMaximized}
      dragPayload={dragPayload}
      dropZone={dropHover?.paneId === pane.id ? dropHover.zone : null}
      bodyDroppable={canDropOnBody(pane)}
      tabBarHovered={tabBarHoverPaneId === pane.id}
      editingTab={editingTab}
      headerActionsHost={previewSlots[pane.id] ?? null}
      previewSlotRef={getPreviewSlotRef(pane.id)}
      renderTerminalSlot={(sessionId) => (
        <TerminalSlot sessionId={sessionId} hostMapRef={hostMapRef} parkingRef={parkingRef} />
      )}
      renderEmptyStage={renderEmptyStage}
      onSetTabBarHover={(hovered) =>
        setTabBarHoverPaneId((prev) =>
          hovered ? pane.id : prev === pane.id ? null : prev,
        )
      }
      onSetDropHover={(zone) =>
        setDropHover((prev) =>
          zone
            ? prev?.paneId === pane.id && prev.zone === zone
              ? prev
              : { paneId: pane.id, zone }
            : prev?.paneId === pane.id
              ? null
              : prev,
        )
      }
      onClearDropState={() => {
        setTabBarHoverPaneId(null);
        setDropHover(null);
      }}
      onDragStartTab={onDragStartTab}
      onDragEnd={onDragEnd}
      onDropPayloadOnPane={onDropPayloadOnPane}
      onFocusPane={onFocusPane}
      onPinTab={onPinTab}
      onCloseTab={onCloseTab}
      onOpenContextMenu={(x, y, tab) => setTabContextMenu({ x, y, paneId: pane.id, tab })}
      onSetEditingTab={setEditingTab}
      onCommitTabRename={commitTabRename}
      onStopSession={onStopSession}
      onTriggerTerminalSearch={onTriggerTerminalSearch}
      onLaunchShellInSession={onLaunchShellInSession}
      onOpenNewSessionModal={onOpenNewSessionModal}
      onSplitPane={onSplitPane}
      onToggleMaximizeStage={onToggleMaximizeStage}
      onToggleDiffStaged={onToggleDiffStaged}
      onSendToTui={onSendToTui}
      onSendToSession={onSendToSession}
      onOpenFileLink={onOpenFileLink}
    />
  );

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
            {renderEmptyStage()}
            {project && dragPayload && dropHover && (
              <div className="wb-drop-catch-layer" data-drop-pane={panes[0]?.id ?? "pane-root"}>
                <div className="wb-drop-preview wb-drop-preview-center">
                  <span className="wb-drop-badge">Open Here</span>
                </div>
              </div>
            )}
          </div>
        ) : (
          <SplitTree
            node={layout.root}
            stageMaximized={stageMaximized}
            renderPane={renderPane}
            onUpdateSplitRatio={onUpdateSplitRatio}
          />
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
        <WorkbenchTabContextMenu
          menu={tabContextMenu}
          sessionMap={sessionMap}
          onClose={() => setTabContextMenu(null)}
          onPinTab={onPinTab}
          onCloseTab={onCloseTab}
          onCloseOtherTabs={onCloseOtherTabs}
          onSplitPane={onSplitPane}
          onStartRename={(id, title) => setEditingTab({ id, value: title })}
          onStopSession={onStopSession}
          onArchiveSession={onArchiveSession}
          onDeleteSession={onDeleteSession}
        />
      )}
    </main>
  );
}
