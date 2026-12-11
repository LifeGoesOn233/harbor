import { Suspense, lazy, memo, useCallback, useEffect, useState, type ComponentType } from "react";
import type { SessionSummary } from "../generated";
import { selectSessionDraftItems, useDraftStore } from "../stores/draftStore";
import { usePreviewStore } from "../stores/previewStore";
import { EMPTY_PREVIEW_VIEW, previewEntryId } from "../utils/previewState";
import type { WorkbenchTab } from "../utils/workbenchLayout";
import { ChunkErrorBoundary } from "./ChunkErrorBoundary";
import type { PreviewStageProps } from "./preview/types";

const LazyPreviewStage = lazy(() =>
  import("./PreviewStage").then((m) => ({ default: m.PreviewStage })),
);

export interface PreviewPaneHostProps {
  tab: Extract<WorkbenchTab, { kind: "preview" }>;
  paneId: string;
  headerActionsHost: HTMLDivElement | null;
  session: SessionSummary | null;
  liveProjectSessions: SessionSummary[];
  effectivePasteSessionId: string | null;
  onPinTab: (paneId: string, tabId: string) => void;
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
  PreviewComponent?: ComponentType<PreviewStageProps>;
}

/**
 * Leaf preview container subscribed only to its own `sessionId::previewKey` entry,
 * scroll target, and owner session's draft annotations.
 */
export const PreviewPaneHost = memo(function PreviewPaneHost({
  tab,
  paneId,
  headerActionsHost,
  session,
  liveProjectSessions,
  effectivePasteSessionId,
  onPinTab,
  onToggleDiffStaged,
  onSendToTui,
  onSendToSession,
  onOpenFileLink,
  PreviewComponent = LazyPreviewStage,
}: PreviewPaneHostProps) {
  const entryId = previewEntryId(tab.sessionId, tab.previewKey);
  const entry = usePreviewStore((s) => s.entries[entryId]);
  const scrollTarget = usePreviewStore((s) =>
    s.scrollToLineTarget &&
    s.scrollToLineTarget.sessionId === tab.sessionId &&
    s.scrollToLineTarget.previewKey === tab.previewKey
      ? s.scrollToLineTarget
      : null,
  );
  const annotations = useDraftStore((s) => selectSessionDraftItems(s, tab.sessionId));

  useEffect(() => {
    if (!session) return;
    if (!entry || (!entry.target && !entry.loading && !entry.error)) {
      void usePreviewStore
        .getState()
        .loadPreview(tab.sessionId, tab.descriptor, { silent: false, resetView: false });
    }
  }, [session, entry, tab.sessionId, tab.descriptor]);

  const handlePinTab = useCallback(
    () => onPinTab(paneId, tab.id),
    [onPinTab, paneId, tab.id],
  );

  const handleDraftChange = useCallback(
    (draft: string | null, editing: boolean) =>
      usePreviewStore.getState().setDraft(tab.sessionId, tab.previewKey, draft, editing),
    [tab.sessionId, tab.previewKey],
  );

  const handleAddAnnotation = useCallback(
    (ann: Parameters<NonNullable<PreviewStageProps["onAddAnnotation"]>>[0]) => {
      const currentTarget = usePreviewStore.getState().entries[entryId]?.target;
      useDraftStore
        .getState()
        .addAnnotation(tab.sessionId, ann, currentTarget?.kind === "diff" ? "diff" : "file");
    },
    [entryId, tab.sessionId],
  );

  const handleRemoveAnnotation = useCallback(
    (id: string) => useDraftStore.getState().removeAnnotation(tab.sessionId, id),
    [tab.sessionId],
  );

  const handleUpdateViewMeta = useCallback(
    (patch: Parameters<PreviewStageProps["onUpdateViewMeta"]>[0]) =>
      usePreviewStore.getState().updateViewMeta(tab.sessionId, tab.previewKey, patch),
    [tab.sessionId, tab.previewKey],
  );

  const handleScrollChange = useCallback(
    (scrollTop: number) =>
      usePreviewStore.getState().setScrollTop(tab.sessionId, tab.previewKey, scrollTop),
    [tab.sessionId, tab.previewKey],
  );

  const handleToggleDiffStaged = useCallback(
    (staged: boolean) => {
      const currentTarget = usePreviewStore.getState().entries[entryId]?.target;
      if (currentTarget?.kind === "diff") {
        onToggleDiffStaged(
          tab.sessionId,
          currentTarget.data.repo_rel_path,
          currentTarget.data.file_path ?? undefined,
          staged,
        );
      }
    },
    [entryId, onToggleDiffStaged, tab.sessionId],
  );

  const handleFileSaved = useCallback(
    (relPath: string, nextContent: string, newSize: number) =>
      usePreviewStore.getState().markFileSaved(tab.sessionId, relPath, nextContent, newSize),
    [tab.sessionId],
  );

  const handleOpenFileLink = useCallback(
    (relPath: string, opts?: { startLine?: number; endLine?: number }) => {
      if (session) {
        onOpenFileLink(session, relPath, opts);
      }
    },
    [session, onOpenFileLink],
  );

  const [retrySeq, setRetrySeq] = useState(0);

  const initialScrollTop = entry
    ? usePreviewStore.getState().getScrollTop(tab.sessionId, tab.previewKey)
    : 0;

  return (
    <ChunkErrorBoundary
      variant="pane"
      title="preview"
      resetKey={`${entryId}::${retrySeq}`}
      onRetry={() => setRetrySeq((n) => n + 1)}
    >
      <Suspense fallback={<div className="empty-state">Loading preview…</div>}>
        <PreviewComponent
          embeddedHeader
          headerActionsHost={headerActionsHost}
          onPinTab={handlePinTab}
          target={entry?.target ?? null}
          loading={entry ? entry.loading : true}
          error={entry?.error ?? null}
          hasActiveSession={effectivePasteSessionId !== null}
          session={session}
          viewKey={entryId}
          viewMeta={entry?.view ?? EMPTY_PREVIEW_VIEW}
          initialScrollTop={initialScrollTop}
          scrollToLineReq={
            scrollTarget ? { line: scrollTarget.line, seq: scrollTarget.seq } : null
          }
          annotations={annotations}
          draftContent={entry?.draftContent ?? null}
          editing={entry?.editing ?? false}
          onDraftChange={handleDraftChange}
          onAddAnnotation={handleAddAnnotation}
          onRemoveAnnotation={handleRemoveAnnotation}
          onUpdateViewMeta={handleUpdateViewMeta}
          onScrollChange={handleScrollChange}
          onToggleDiffStaged={handleToggleDiffStaged}
          onFileSaved={handleFileSaved}
          onSendToTui={onSendToTui}
          targetSessions={liveProjectSessions}
          defaultTargetSessionId={effectivePasteSessionId}
          onSendToSession={onSendToSession}
          onOpenFileLink={handleOpenFileLink}
        />
      </Suspense>
    </ChunkErrorBoundary>
  );
});
