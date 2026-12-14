import {
  Columns2,
  GitCompareArrows,
  History,
  Maximize2,
  Minimize2,
  Plus,
  Rows2,
  Search,
  Square,
  Terminal,
  X,
} from "lucide-react";
import { memo, type DragEvent } from "react";
import type { SessionSummary } from "../../generated";
import { usePreviewStore } from "../../stores/previewStore";
import { descriptorShortLabel, previewEntryId } from "../../utils/previewState";
import {
  displayState,
  isSessionLive,
  needsAttention,
  sessionExitCode,
  useDisplayState,
} from "../../utils/sessionStatus";
import type {
  DropZone,
  PaneNode,
  SplitDirection,
  WorkbenchDragPayload,
  WorkbenchTab,
} from "../../utils/workbenchLayout";
import { FileTypeIcon } from "../icons/FileTypeIcon";
import { SessionStateGlyph, SessionStatePill, sessionStateDescription } from "../SessionStateBadge";

interface PreviewTabButtonProps {
  tab: Extract<WorkbenchTab, { kind: "preview" }>;
  isActive: boolean;
  isDraggingThis: boolean;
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
      : tab.descriptor.kind === "history"
        ? `${tab.descriptor.title} (Full History)`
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
      ) : tab.descriptor.kind === "history" ? (
        <History size={12} />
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

interface PaneTabBarProps {
  pane: PaneNode;
  activeTab: WorkbenchTab | null;
  isFocused: boolean;
  isSinglePane: boolean;
  hasProject: boolean;
  actionTargetProjectId: string | null;
  focusedSession: SessionSummary | null;
  sessionMap: Map<string, SessionSummary>;
  stageMaximized: boolean;
  dragPayload: WorkbenchDragPayload | null;
  tabBarHovered: boolean;
  editingTab: { id: string; value: string } | null;
  previewSlotRef: (el: HTMLDivElement | null) => void;
  onSetTabBarHover: (hovered: boolean) => void;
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
}

export function PaneTabBar({
  pane,
  activeTab,
  isFocused,
  isSinglePane,
  hasProject,
  actionTargetProjectId,
  focusedSession,
  sessionMap,
  stageMaximized,
  dragPayload,
  tabBarHovered,
  editingTab,
  previewSlotRef,
  onSetTabBarHover,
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
}: PaneTabBarProps) {
  const statusFor = useDisplayState();
  const activeTerminalSession =
    activeTab?.kind === "terminal" ? (sessionMap.get(activeTab.sessionId) ?? null) : null;
  const canStopActive = Boolean(activeTerminalSession && isSessionLive(activeTerminalSession));

  return (
    <div className="wb-pane-header">
      <div
        className={`wb-pane-tabs ${dragPayload && tabBarHovered ? "drop-active" : ""}`}
        role="tablist"
        onDragEnter={(e) => {
          if (!dragPayload) return;
          e.preventDefault();
        }}
        onDragOver={(e) => {
          if (!dragPayload) return;
          e.preventDefault();
          e.dataTransfer.dropEffect = dragPayload.kind === "tab" ? "move" : "copy";
          if (!tabBarHovered) onSetTabBarHover(true);
        }}
        onDragLeave={(e) => {
          if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
            onSetTabBarHover(false);
          }
        }}
        onDrop={(e) => {
          if (!dragPayload) return;
          e.preventDefault();
          onClearDropState();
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
                  if (!tabBarHovered) onSetTabBarHover(true);
                }}
                onDrop={(e) => {
                  if (!dragPayload) return;
                  if (dragPayload.kind === "tab" && dragPayload.tabId === tab.id) return;
                  e.preventDefault();
                  e.stopPropagation();
                  onClearDropState();
                  onDropPayloadOnPane(dragPayload, pane.id, "center", tab.id);
                  onDragEnd();
                }}
                onDragEnd={() => {
                  onClearDropState();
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
                  onOpenContextMenu(e.clientX, e.clientY, tab);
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
                    onChange={(e) => onSetEditingTab({ id: s.id, value: e.target.value })}
                    onBlur={() => onCommitTabRename(s.title)}
                    onKeyDown={(e) => {
                      e.stopPropagation();
                      if (e.key === "Enter") {
                        e.preventDefault();
                        onCommitTabRename(s.title);
                      } else if (e.key === "Escape") {
                        e.preventDefault();
                        onSetEditingTab(null);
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
                      onSetEditingTab({ id: s.id, value: s.title });
                    }}
                  >
                    {s.title}
                  </span>
                )}
                {needsAttention(status) && <SessionStatePill state={status} />}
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
                  onOpenContextMenu(e.clientX, e.clientY, tab);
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
              tab={tab}
              isActive={isActive}
              isDraggingThis={isDraggingThis}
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
                if (!tabBarHovered) onSetTabBarHover(true);
              }}
              onDrop={(e) => {
                if (!dragPayload) return;
                if (dragPayload.kind === "tab" && dragPayload.tabId === tab.id) return;
                e.preventDefault();
                e.stopPropagation();
                onClearDropState();
                onDropPayloadOnPane(dragPayload, pane.id, "center", tab.id);
                onDragEnd();
              }}
              onDragEnd={() => {
                onClearDropState();
                onDragEnd();
              }}
              onFocus={() => onFocusPane(pane.id, tab.id)}
              onPin={() => onPinTab(pane.id, tab.id)}
              onClose={() => onCloseTab(pane.id, tab)}
              onContextMenu={(x, y) => onOpenContextMenu(x, y, tab)}
            />
          );
        })}
      </div>

      {(hasProject || activeTab?.kind === "surface") && (
        <div className="wb-pane-actions">
          {activeTab?.kind === "preview" ? (
            <>
              <div className="wb-preview-header-slot" ref={previewSlotRef} />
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
  );
}
