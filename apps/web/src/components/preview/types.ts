import type {
  FsReadResponse,
  GitDiffResponse,
  GitStructuredDiffResponse,
  SessionHistoryResponse,
  SessionSummary,
} from "../../generated";
import type { PreviewAnnotation, PreviewViewMeta } from "../../utils/previewState";

export type PreviewTarget =
  | { kind: "file"; data: FsReadResponse }
  | { kind: "diff"; data: GitDiffResponse; structured?: GitStructuredDiffResponse | null }
  | { kind: "history"; data: SessionHistoryResponse; title: string };

export interface PreviewStageProps {
  target: PreviewTarget | null;
  loading: boolean;
  error: string | null;
  hasActiveSession: boolean;
  session?: SessionSummary | null;
  targetSessions?: SessionSummary[];
  defaultTargetSessionId?: string | null;
  viewKey: string | null;
  viewMeta: PreviewViewMeta;
  initialScrollTop: number;
  scrollToLineReq?: { line: number; seq: number } | null;
  onScrollToLineConsumed?: (seq: number) => void;
  onFileSaved?: (
    relPath: string,
    nextContent: string,
    newSize: number,
    sessionId?: string,
  ) => void;
  annotations?: PreviewAnnotation[];
  onAddAnnotation?: (annotation: PreviewAnnotation) => void;
  onRemoveAnnotation?: (id: string) => void;
  onUpdateViewMeta: (patch: Partial<PreviewViewMeta>) => void;
  onScrollChange: (scrollTop: number) => void;
  onToggleDiffStaged: (staged: boolean) => void;
  onSendToTui: (text: string) => Promise<void>;
  onSendToSession: (sessionId: string, text: string) => Promise<void>;
  onOpenFileLink?: (
    relPath: string,
    opts?: { startLine?: number; endLine?: number },
  ) => void;
  embeddedHeader?: boolean;
  headerActionsHost?: HTMLDivElement | null;
  onPinTab?: () => void;
  draftContent?: string | null;
  editing?: boolean;
  onDraftChange?: (draftContent: string | null, editing: boolean) => void;
}
