import { Archive, Columns2, CopyX, Pencil, Pin, Rows2, Square, Trash2, X } from "lucide-react";
import type { ReactNode } from "react";
import type { SessionSummary } from "../../generated";
import { isSessionStopped } from "../../utils/sessionStatus";
import type {
  DropZone,
  PaneNode,
  SplitDirection,
  WorkbenchDragPayload,
  WorkbenchTab,
} from "../../utils/workbenchLayout";
import { activeTabInPane } from "../../utils/workbenchLayout";
import { FileContextActions } from "../FileContextActions";
import { PreviewPaneHost } from "../PreviewPaneHost";
import { ViewportContextMenu } from "../ViewportContextMenu";
import { PaneTabBar } from "./PaneTabBar";
import { computeDropZone, dropZoneLabel, type TabContextMenuState } from "./types";

interface PaneViewProps {
  pane: PaneNode;
  isFocused: boolean;
  isSinglePane: boolean;
  projectId: string | null;
  focusedSession: SessionSummary | null;
  sessionMap: Map<string, SessionSummary>;
  liveProjectSessions: SessionSummary[];
  effectivePasteSessionId: string | null;
  stageMaximized: boolean;
  dragPayload: WorkbenchDragPayload | null;
  dropZone: DropZone | null;
  bodyDroppable: boolean;
  tabBarHovered: boolean;
  editingTab: { id: string; value: string } | null;
  headerActionsHost: HTMLDivElement | null;
  previewSlotRef: (el: HTMLDivElement | null) => void;
  renderTerminalSlot: (sessionId: string) => ReactNode;
  renderEmptyStage: () => ReactNode;
  onSetTabBarHover: (hovered: boolean) => void;
  onSetDropHover: (zone: DropZone | null) => void;
  onClearDropState: () => void;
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
  onCloseTab: (paneId: string, tab: WorkbenchTab) => void;
  onOpenContextMenu: (x: number, y: number, tab: WorkbenchTab) => void;
  onSetEditingTab: (next: { id: string; value: string } | null) => void;
  onCommitTabRename: (originalTitle: string) => void;
  onStopSession: (id: string) => void;
  onTriggerTerminalSearch: (sessionId?: string) => void;
  onLaunchShellInSession: (baseSession: SessionSummary, cwdRel?: string) => void;
  onOpenNewSessionModal: (projectId: string) => void;
  onSplitPane: (paneId: string, direction: SplitDirection) => void;
  onToggleMaximizeStage: () => void;
  onToggleDiffStaged: (
    sessionId: string,
    repoRelPath: string,
    filePath: string | undefined,
    staged: boolean,
  ) => void;
  onSendToTui: (text: string) => Promise<void>;
  onSendToSession: (sessionId: string, text: string) => Promise<void>;
  onOpenFileLink: (
    session: SessionSummary,
    relPath: string,
    opts?: { startLine?: number; endLine?: number; pin?: boolean },
  ) => void;
}

export function PaneView({
  pane,
  isFocused,
  isSinglePane,
  projectId,
  focusedSession,
  sessionMap,
  liveProjectSessions,
  effectivePasteSessionId,
  stageMaximized,
  dragPayload,
  dropZone,
  bodyDroppable,
  tabBarHovered,
  editingTab,
  headerActionsHost,
  previewSlotRef,
  renderTerminalSlot,
  renderEmptyStage,
  onSetTabBarHover,
  onSetDropHover,
  onClearDropState,
  onDragStartTab,
  onDragEnd,
  onDropPayloadOnPane,
  onFocusPane,
  onPinTab,
  onCloseTab,
  onOpenContextMenu,
  onSetEditingTab,
  onCommitTabRename,
  onStopSession,
  onTriggerTerminalSearch,
  onLaunchShellInSession,
  onOpenNewSessionModal,
  onSplitPane,
  onToggleMaximizeStage,
  onToggleDiffStaged,
  onSendToTui,
  onSendToSession,
  onOpenFileLink,
}: PaneViewProps) {
  const activeTab = activeTabInPane(pane);

  return (
    <div
      className={`wb-pane ${isFocused ? "focused" : ""} ${!isSinglePane ? "wb-pane-split" : ""} ${activeTab?.kind === "preview" ? "pane-preview" : ""}`}
      data-pane-id={pane.id}
      data-pane-focused={isFocused ? "true" : "false"}
      onMouseDown={() => onFocusPane(pane.id)}
    >
      <PaneTabBar
        pane={pane}
        activeTab={activeTab}
        isFocused={isFocused}
        isSinglePane={isSinglePane}
        hasProject={Boolean(projectId)}
        actionTargetProjectId={projectId}
        focusedSession={focusedSession}
        sessionMap={sessionMap}
        stageMaximized={stageMaximized}
        dragPayload={dragPayload}
        tabBarHovered={tabBarHovered}
        editingTab={editingTab}
        previewSlotRef={previewSlotRef}
        onSetTabBarHover={onSetTabBarHover}
        onClearDropState={onClearDropState}
        onDragStartTab={onDragStartTab}
        onDragEnd={onDragEnd}
        onDropPayloadOnPane={onDropPayloadOnPane}
        onFocusPane={onFocusPane}
        onPinTab={onPinTab}
        onCloseTab={onCloseTab}
        onOpenContextMenu={onOpenContextMenu}
        onSetEditingTab={onSetEditingTab}
        onCommitTabRename={onCommitTabRename}
        onStopSession={onStopSession}
        onTriggerTerminalSearch={onTriggerTerminalSearch}
        onLaunchShellInSession={onLaunchShellInSession}
        onOpenNewSessionModal={onOpenNewSessionModal}
        onSplitPane={onSplitPane}
        onToggleMaximizeStage={onToggleMaximizeStage}
      />

      <div className="wb-pane-body">
        {activeTab?.kind === "terminal" && sessionMap.has(activeTab.sessionId) ? (
          renderTerminalSlot(activeTab.sessionId)
        ) : activeTab?.kind === "preview" ? (
          <PreviewPaneHost
            tab={activeTab}
            paneId={pane.id}
            headerActionsHost={headerActionsHost}
            session={sessionMap.get(activeTab.sessionId) ?? focusedSession}
            liveProjectSessions={liveProjectSessions}
            effectivePasteSessionId={effectivePasteSessionId}
            onPinTab={onPinTab}
            onToggleDiffStaged={onToggleDiffStaged}
            onSendToTui={onSendToTui}
            onSendToSession={onSendToSession}
            onOpenFileLink={onOpenFileLink}
          />
        ) : activeTab?.kind === "surface" ? (
          <div className="agent-stage-body" data-surface-id={activeTab.surfaceId}>
            <div className="empty-state">
              <div style={{ color: "var(--text-primary)", fontWeight: 500 }}>
                {activeTab.title}
              </div>
            </div>
          </div>
        ) : (
          <div className="agent-stage-body">{renderEmptyStage()}</div>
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
              onSetDropHover(
                computeDropZone(
                  e.currentTarget.getBoundingClientRect(),
                  e.clientX,
                  e.clientY,
                ),
              );
            }}
            onDragLeave={(e) => {
              if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
                onSetDropHover(null);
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
              onClearDropState();
              onDropPayloadOnPane(dragPayload, pane.id, zone);
              onDragEnd();
            }}
          >
            {dropZone && (
              <div className={`wb-drop-preview wb-drop-preview-${dropZone}`}>
                <span className="wb-drop-badge">{dropZoneLabel(dropZone)}</span>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

interface WorkbenchTabContextMenuProps {
  menu: TabContextMenuState;
  sessionMap: Map<string, SessionSummary>;
  onClose: () => void;
  onPinTab: (paneId: string, tabId: string) => void;
  onCloseTab: (paneId: string, tab: WorkbenchTab) => void;
  onCloseOtherTabs: (paneId: string, tabId: string) => void;
  onSplitPane: (paneId: string, direction: SplitDirection) => void;
  onStartRename: (id: string, title: string) => void;
  onStopSession: (id: string) => void;
  onArchiveSession: (id: string, archived: boolean) => void;
  onDeleteSession: (id: string) => void;
}

export function WorkbenchTabContextMenu({
  menu,
  sessionMap,
  onClose,
  onPinTab,
  onCloseTab,
  onCloseOtherTabs,
  onSplitPane,
  onStartRename,
  onStopSession,
  onArchiveSession,
  onDeleteSession,
}: WorkbenchTabContextMenuProps) {
  const menuFileOwner =
    menu.tab.kind !== "surface" ? sessionMap.get(menu.tab.sessionId) : undefined;

  return (
    <ViewportContextMenu x={menu.x} y={menu.y} onClose={onClose}>
      {menu.tab.kind === "terminal" ? (
        <>
          {menu.tab.isPreview && (
            <button
              type="button"
              className="term-ctx-item"
              onClick={() => {
                onClose();
                onPinTab(menu.paneId, menu.tab.id);
              }}
            >
              <Pin aria-hidden="true" /> Keep Open
            </button>
          )}
          <button
            type="button"
            className="term-ctx-item"
            onClick={() => {
              onClose();
              onCloseTab(menu.paneId, menu.tab);
            }}
          >
            <X aria-hidden="true" /> Close Tab
          </button>
          <button
            type="button"
            className="term-ctx-item"
            onClick={() => {
              onClose();
              onCloseOtherTabs(menu.paneId, menu.tab.id);
            }}
          >
            <CopyX aria-hidden="true" /> Close Other Tabs
          </button>
          <button
            type="button"
            className="term-ctx-item"
            onClick={() => {
              onClose();
              onSplitPane(menu.paneId, "horizontal");
            }}
          >
            <Columns2 aria-hidden="true" /> Split Right
          </button>
          <button
            type="button"
            className="term-ctx-item"
            onClick={() => {
              onClose();
              onSplitPane(menu.paneId, "vertical");
            }}
          >
            <Rows2 aria-hidden="true" /> Split Down
          </button>
          <div className="term-ctx-sep" />
          <button
            type="button"
            className="term-ctx-item"
            onClick={() => {
              if (menu.tab.kind !== "terminal") return;
              const s = sessionMap.get(menu.tab.sessionId);
              onClose();
              if (s) onStartRename(s.id, s.title);
            }}
          >
            <Pencil aria-hidden="true" /> Rename Session
          </button>
          {(() => {
            if (menu.tab.kind !== "terminal") return null;
            const s = sessionMap.get(menu.tab.sessionId);
            if (!s || isSessionStopped(s)) return null;
            return (
              <button
                type="button"
                className="term-ctx-item"
                onClick={() => {
                  onClose();
                  onStopSession(s.id);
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
              if (menu.tab.kind !== "terminal") return;
              const sid = menu.tab.sessionId;
              onClose();
              onArchiveSession(sid, true);
            }}
          >
            <Archive aria-hidden="true" /> Archive Session
          </button>
          <button
            type="button"
            className="term-ctx-item danger"
            onClick={() => {
              if (menu.tab.kind === "surface") return;
              const sid = menu.tab.sessionId;
              onClose();
              onDeleteSession(sid);
            }}
          >
            <Trash2 aria-hidden="true" /> Delete Session
          </button>
        </>
      ) : menu.tab.kind === "preview" ? (
        <>
          {menu.tab.descriptor.kind === "file" && menuFileOwner && (
            <>
              <FileContextActions
                session={menuFileOwner}
                relPath={menu.tab.descriptor.relPath}
                onClose={onClose}
              />
              <div className="term-ctx-sep" />
            </>
          )}
          {menu.tab.isPreview && (
            <button
              type="button"
              className="term-ctx-item"
              onClick={() => {
                onClose();
                onPinTab(menu.paneId, menu.tab.id);
              }}
            >
              <Pin aria-hidden="true" /> Keep Open
            </button>
          )}
          <button
            type="button"
            className="term-ctx-item"
            onClick={() => {
              onClose();
              onCloseTab(menu.paneId, menu.tab);
            }}
          >
            <X aria-hidden="true" /> Close Tab
          </button>
          <button
            type="button"
            className="term-ctx-item"
            onClick={() => {
              onClose();
              onCloseOtherTabs(menu.paneId, menu.tab.id);
            }}
          >
            <CopyX aria-hidden="true" /> Close Other Tabs
          </button>
          <div className="term-ctx-sep" />
          <button
            type="button"
            className="term-ctx-item"
            onClick={() => {
              onClose();
              onSplitPane(menu.paneId, "horizontal");
            }}
          >
            <Columns2 aria-hidden="true" /> Split Right
          </button>
          <button
            type="button"
            className="term-ctx-item"
            onClick={() => {
              onClose();
              onSplitPane(menu.paneId, "vertical");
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
              onClose();
              onCloseTab(menu.paneId, menu.tab);
            }}
          >
            <X aria-hidden="true" /> Close Tab
          </button>
          <button
            type="button"
            className="term-ctx-item"
            onClick={() => {
              onClose();
              onCloseOtherTabs(menu.paneId, menu.tab.id);
            }}
          >
            <CopyX aria-hidden="true" /> Close Other Tabs
          </button>
        </>
      )}
    </ViewportContextMenu>
  );
}
