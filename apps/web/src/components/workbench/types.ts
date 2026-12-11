import type { AgentPreset, Project, SessionLocation, SessionSummary } from "../../generated";
import type { AppearanceSettings } from "../../utils/appearance";
import type {
  DropZone,
  ProjectWorkbenchLayout,
  SplitDirection,
  WorkbenchDragPayload,
  WorkbenchTab,
} from "../../utils/workbenchLayout";

export interface TabContextMenuState {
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

export function computeDropZone(rect: DOMRect, clientX: number, clientY: number): DropZone {
  const rx = (clientX - rect.left) / Math.max(1, rect.width);
  const ry = (clientY - rect.top) / Math.max(1, rect.height);
  const edge = 0.24;
  if (rx < edge) return "left";
  if (rx > 1 - edge) return "right";
  if (ry < edge) return "top";
  if (ry > 1 - edge) return "bottom";
  return "center";
}

export function dropZoneLabel(zone: DropZone): string {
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
