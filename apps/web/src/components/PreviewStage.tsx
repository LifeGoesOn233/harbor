import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { harborApi } from "../api/client";
import { canOpenOwnedPath } from "../api/desktopPaths";
import type { GitFileLineChangesResponse } from "../generated";
import { languageFenceName } from "../utils/languageMeta";
import {
  isAudioPath,
  isCsvPath,
  isImagePath,
  isJsonPath,
  isMarkdownPath,
  isPdfPath,
  isSvgPath,
  isVideoPath,
} from "../utils/fileTypes";
import { type PreviewAnnotation } from "../utils/previewState";
import type { DiffSelectionContext } from "./CodeMirrorDiffView";
import type { CodeMirrorSelectionContext } from "./preview/CodeMirrorDocumentView";
import type { MediaPreviewKind } from "./preview/MediaPreview";
import { PreviewBodyRouter } from "./preview/PreviewBodyRouter";
import { PreviewHeaderActions } from "./preview/PreviewHeaderActions";
import {
  AnnotationComposer,
  ImageLightbox,
  ReviewAnnotationsBar,
} from "./preview/ReviewAnnotationPanel";
import {
  SendToSessionMenu,
  type SendToSessionContextMenuState,
} from "./preview/SendToSessionMenu";
import type { PreviewStageProps, PreviewTarget } from "./preview/types";

export type { PreviewStageProps, PreviewTarget };

export const PreviewStage = memo(function PreviewStage({
  target,
  loading,
  error,
  hasActiveSession,
  session,
  targetSessions,
  defaultTargetSessionId,
  viewKey,
  viewMeta,
  initialScrollTop,
  scrollToLineReq,
  onScrollToLineConsumed,
  onFileSaved,
  annotations: propAnnotations,
  onAddAnnotation,
  onRemoveAnnotation,
  onUpdateViewMeta,
  onScrollChange,
  onToggleDiffStaged,
  onSendToTui,
  onSendToSession,
  onOpenFileLink,
  embeddedHeader = false,
  headerActionsHost = null,
  onPinTab,
  draftContent: propDraftContent,
  editing: propEditing,
  onDraftChange,
}: PreviewStageProps) {
  const [copied, setCopied] = useState(false);
  const [sent, setSent] = useState(false);
  const [sendingReview, setSendingReview] = useState(false);
  const [deliveryError, setDeliveryError] = useState<string | null>(null);
  const [noticeToast, setNoticeToast] = useState<string | null>(null);
  const noticeTimerRef = useRef<number | null>(null);
  const showNoticeToast = useCallback((msg: string) => {
    setNoticeToast(msg);
    if (noticeTimerRef.current !== null) {
      window.clearTimeout(noticeTimerRef.current);
    }
    noticeTimerRef.current = window.setTimeout(() => {
      noticeTimerRef.current = null;
      setNoticeToast(null);
    }, 3500);
  }, []);
  useEffect(
    () => () => {
      if (noticeTimerRef.current !== null) {
        window.clearTimeout(noticeTimerRef.current);
      }
    },
    [],
  );
  const [reviewSent, setReviewSent] = useState(false);
  const [lightbox, setLightbox] = useState<{ src: string; alt: string } | null>(null);
  const [mediaLoadErr, setMediaLoadErr] = useState(false);
  const [localEditing, setLocalEditing] = useState(false);
  const [localDraftContent, setLocalDraftContent] = useState("");
  const isControlledDraft = Boolean(onDraftChange);
  const editing = isControlledDraft ? Boolean(propEditing) : localEditing;
  const draftContent = isControlledDraft ? (propDraftContent ?? "") : localDraftContent;

  const setEditingState = useCallback(
    (nextEditing: boolean, nextDraft?: string | null) => {
      if (onDraftChange) {
        onDraftChange(nextDraft === undefined ? (propDraftContent ?? null) : nextDraft, nextEditing);
      } else {
        setLocalEditing(nextEditing);
        if (nextDraft !== undefined) {
          setLocalDraftContent(nextDraft ?? "");
        }
      }
    },
    [onDraftChange, propDraftContent],
  );

  const setDraftText = useCallback(
    (nextText: string) => {
      if (onDraftChange) {
        onDraftChange(nextText, true);
      } else {
        setLocalDraftContent(nextText);
      }
    },
    [onDraftChange],
  );

  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [lineChanges, setLineChanges] = useState<GitFileLineChangesResponse | null>(null);
  const [lineChangesRev, setLineChangesRev] = useState(0);
  const [annotatingRef, setAnnotatingRef] = useState<string | null>(null);
  const [annotationDraft, setAnnotationDraft] = useState("");
  const [contextMenu, setContextMenu] = useState<SendToSessionContextMenuState | null>(null);

  const viewerRef = useRef<HTMLDivElement | null>(null);
  const restoringScrollRef = useRef(false);
  const lastScrolledSeqRef = useRef(0);
  const viewKeyRef = useRef(viewKey);
  viewKeyRef.current = viewKey;
  const sessionIdRef = useRef(session?.id ?? null);
  sessionIdRef.current = session?.id ?? null;

  const annotations = propAnnotations ?? [];
  const { selStart, selEnd } = viewMeta;
  const fileContent = target?.kind === "file" ? target.data.content : "";
  const fileRelPath = target?.kind === "file" ? target.data.rel_path : "";
  const fileIsBinary = target?.kind === "file" ? target.data.is_binary : true;
  const fileTruncated = target?.kind === "file" ? target.data.truncated : false;
  const fileSize = target?.kind === "file" ? target.data.size : 0;
  const structuredDiff = target?.kind === "diff" ? (target.structured ?? null) : null;
  const diffText = target?.kind === "diff" ? target.data.diff : "";

  const isMarkdown = Boolean(
    target?.kind === "file" && !fileIsBinary && isMarkdownPath(fileRelPath),
  );
  const isSvg = Boolean(target?.kind === "file" && !fileIsBinary && isSvgPath(fileRelPath));
  const isJson = Boolean(target?.kind === "file" && !fileIsBinary && isJsonPath(fileRelPath));
  const isCsv = Boolean(
    target?.kind === "file" && !fileIsBinary && !fileTruncated && isCsvPath(fileRelPath),
  );

  const canStreamRaw = Boolean(target?.kind === "file" && session?.capabilities.fs_raw);
  const isPdf = Boolean(canStreamRaw && isPdfPath(fileRelPath));
  const isVideo = Boolean(canStreamRaw && isVideoPath(fileRelPath));
  const isAudio = Boolean(canStreamRaw && isAudioPath(fileRelPath));
  const isImage = Boolean(canStreamRaw && isImagePath(fileRelPath));

  const rawFileUrl =
    canStreamRaw && session && (isImage || isPdf || isVideo || isAudio)
      ? harborApi.sessionRawFileUrl(session.id, fileRelPath)
      : null;

  const isHtml = canStreamRaw && !fileIsBinary && !fileTruncated && /\.html?$/i.test(fileRelPath);
  const htmlMode = viewMeta.htmlView ?? "rendered";
  const markdownMode: "rendered" | "source" = isMarkdown
    ? (viewMeta.markdownView ?? "rendered")
    : "source";
  const jsonMode: "tree" | "source" = isJson
    ? (viewMeta.jsonView ?? (fileTruncated ? "source" : "tree"))
    : "source";
  const svgMode: "rendered" | "source" = isSvg
    ? (viewMeta.svgView ?? (rawFileUrl && !mediaLoadErr ? "rendered" : "source"))
    : "rendered";
  const csvMode: "table" | "source" = isCsv ? (viewMeta.csvView ?? "table") : "source";
  const diffMode: "unified" | "split" = viewMeta.diffMode ?? "unified";

  const canEditFile = Boolean(
    target?.kind === "file" &&
      !fileIsBinary &&
      !fileTruncated &&
      !isPdf &&
      !isVideo &&
      !isAudio &&
      session?.capabilities.fs_write,
  );

  const liveSessionsList = useMemo(() => {
    if (targetSessions) return targetSessions;
    if (session && session.facts.process === "running") {
      return [session];
    }
    return [];
  }, [targetSessions, session]);

  useEffect(() => {
    setMediaLoadErr(false);
    if (!isControlledDraft) {
      setLocalEditing(false);
    }
    setSaving(false);
    setSaveError(null);
    setAnnotatingRef(null);
    setAnnotationDraft("");
    setDeliveryError(null);
    setNoticeToast(null);
    setContextMenu(null);
  }, [viewKey, rawFileUrl, isControlledDraft]);

  useEffect(() => {
    if (
      target?.kind !== "file" ||
      fileIsBinary ||
      !fileRelPath ||
      !session?.id ||
      !session.capabilities.git
    ) {
      setLineChanges(null);
      return;
    }
    let cancelled = false;
    void harborApi
      .getSessionFileLineChanges(session.id, fileRelPath)
      .then((res) => {
        if (!cancelled) setLineChanges(res);
      })
      .catch(() => {
        if (!cancelled) setLineChanges(null);
      });
    return () => {
      cancelled = true;
    };
  }, [target?.kind, fileIsBinary, fileRelPath, session?.id, session?.capabilities.git, lineChangesRev]);

  useEffect(() => {
    if (!lightbox) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        setLightbox(null);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [lightbox]);

  useLayoutEffect(() => {
    if (loading || !viewerRef.current) return;
    if (scrollToLineReq && scrollToLineReq.seq > lastScrolledSeqRef.current) return;
    restoringScrollRef.current = true;
    viewerRef.current.scrollTop = initialScrollTop;
    const rafId = window.requestAnimationFrame(() => {
      restoringScrollRef.current = false;
    });
    return () => {
      window.cancelAnimationFrame(rafId);
      restoringScrollRef.current = false;
    };
  }, [viewKey, target?.kind, loading, markdownMode, htmlMode, jsonMode, svgMode, csvMode, diffMode]);

  const handleSaveFile = useCallback(async () => {
    if (!session || target?.kind !== "file" || saving) return;
    const initiatedViewKey = viewKey;
    const initiatedSessionId = session.id;
    const initiatedPath = target.data.rel_path;
    const initiatedDraft = draftContent;
    setSaving(true);
    setSaveError(null);
    try {
      const res = await harborApi.writeSessionFile(initiatedSessionId, {
        path: initiatedPath,
        content: initiatedDraft,
      });
      onFileSaved?.(res.rel_path, initiatedDraft, res.size, initiatedSessionId);
      if (viewKeyRef.current === initiatedViewKey && sessionIdRef.current === initiatedSessionId) {
        setEditingState(false, null);
        setLineChangesRev((r) => r + 1);
        onPinTab?.();
      }
    } catch (err) {
      if (viewKeyRef.current === initiatedViewKey && sessionIdRef.current === initiatedSessionId) {
        setSaveError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (viewKeyRef.current === initiatedViewKey && sessionIdRef.current === initiatedSessionId) {
        setSaving(false);
      }
    }
  }, [session, target, saving, draftContent, viewKey, onPinTab, onFileSaved, setEditingState]);

  const handleViewerScroll = useCallback(() => {
    if (restoringScrollRef.current || !viewerRef.current) return;
    onScrollChange(viewerRef.current.scrollTop);
  }, [onScrollChange]);

  const refString = useMemo(() => {
    if (!target) return "";
    if (target.kind === "file") {
      if (selStart !== null) {
        const a = Math.min(selStart, selEnd ?? selStart);
        const b = Math.max(selStart, selEnd ?? selStart);
        return a === b
          ? `@${target.data.rel_path}#L${a}`
          : `@${target.data.rel_path}#L${a}-L${b}`;
      }
      return `@${target.data.rel_path}`;
    }
    if (target.kind === "history") {
      if (selStart !== null) {
        const a = Math.min(selStart, selEnd ?? selStart);
        const b = Math.max(selStart, selEnd ?? selStart);
        return a === b ? `session-history#L${a}` : `session-history#L${a}-L${b}`;
      }
      return `session-history (${target.title})`;
    }
    const repoPrefix =
      target.data.repo_rel_path === "." ? "" : `${target.data.repo_rel_path}/`;
    if (target.data.commit) {
      return `${target.data.repo_rel_path}@${target.data.commit.slice(0, 7)}`;
    }
    return target.data.file_path
      ? `@${repoPrefix}${target.data.file_path}`
      : `@${target.data.repo_rel_path}`;
  }, [target, selStart, selEnd]);

  const handleCopyRef = async () => {
    if (!refString) return;
    try {
      await navigator.clipboard.writeText(refString);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1400);
    } catch {
      // ignore
    }
  };

  const deliver = useCallback(
    async (text: string, sessionId?: string) => {
      const initiatedViewKey = viewKey;
      setDeliveryError(null);
      try {
        if (sessionId) await onSendToSession(sessionId, text);
        else await onSendToTui(text);
        return true;
      } catch (err) {
        if (viewKeyRef.current === initiatedViewKey) {
          setDeliveryError(`Paste failed: ${err instanceof Error ? err.message : String(err)}`);
        }
        return false;
      }
    },
    [viewKey, onSendToTui, onSendToSession],
  );

  const sendRef = async (text: string, sessionId?: string) => {
    const initiatedViewKey = viewKey;
    setSent(false);
    if (!(await deliver(text, sessionId))) return;
    if (viewKeyRef.current === initiatedViewKey) {
      setSent(true);
      window.setTimeout(() => {
        if (viewKeyRef.current === initiatedViewKey) setSent(false);
      }, 1200);
    }
  };

  const handleLineClick = useCallback(
    (lineNum: number, shiftKey: boolean) => {
      if (shiftKey && selStart !== null) {
        onUpdateViewMeta({ selEnd: lineNum });
      } else if (selStart === lineNum && selEnd === null) {
        onUpdateViewMeta({ selStart: null, selEnd: null });
      } else {
        onUpdateViewMeta({ selStart: lineNum, selEnd: null });
      }
    },
    [selStart, selEnd, onUpdateViewMeta],
  );

  const pushAnnotation = (nextRef: string, rawComment: string) => {
    const comment = rawComment.trim();
    if (!comment) return;
    const item: PreviewAnnotation = {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      refString: nextRef,
      comment,
    };
    onAddAnnotation?.(item);
    setAnnotatingRef(null);
    setAnnotationDraft("");
  };

  const removeAnnotation = (id: string) => onRemoveAnnotation?.(id);

  const handleSendAllReview = async () => {
    if (!hasActiveSession || !annotations.length || sendingReview) return;
    setSendingReview(true);
    setReviewSent(false);
    try {
      const lines = annotations.map((a) => `- ${a.refString}: ${a.comment}`);
      if (!(await deliver(`Review comments:\n${lines.join("\n")}\n`))) return;
      for (const a of annotations) removeAnnotation(a.id);
      setReviewSent(true);
      window.setTimeout(() => setReviewSent(false), 1400);
    } finally {
      setSendingReview(false);
    }
  };

  const handleDocumentContextMenu = useCallback(
    (ctx: CodeMirrorSelectionContext) => {
      if (!fileRelPath) {
        if (target?.kind === "history") {
          const lineRef =
            ctx.startLine === ctx.endLine
              ? `session-history#L${ctx.startLine}`
              : `session-history#L${ctx.startLine}-L${ctx.endLine}`;
          setContextMenu({
            x: ctx.x,
            y: ctx.y,
            refString: lineRef,
            selectedText: ctx.selectedText,
            langHint: "text",
          });
        }
        return;
      }
      const lineRef =
        ctx.startLine === ctx.endLine
          ? `@${fileRelPath}#L${ctx.startLine}`
          : `@${fileRelPath}#L${ctx.startLine}-L${ctx.endLine}`;
      setContextMenu({
        x: ctx.x,
        y: ctx.y,
        refString: lineRef,
        selectedText: ctx.selectedText,
        langHint: languageFenceName(fileRelPath),
      });
    },
    [fileRelPath, target?.kind],
  );

  const handleDiffContextMenu = useCallback((ctx: DiffSelectionContext) => {
    const lineRef =
      ctx.startLine === null
        ? `@${ctx.workspacePath}`
        : ctx.endLine === null || ctx.startLine === ctx.endLine
          ? `@${ctx.workspacePath}#L${ctx.startLine}`
          : `@${ctx.workspacePath}#L${ctx.startLine}-L${ctx.endLine}`;
    setContextMenu({
      x: ctx.x,
      y: ctx.y,
      refString: lineRef,
      selectedText: ctx.selectedText,
      langHint: ctx.langHint,
    });
  }, []);

  const handleMarkdownContextMenu = useCallback(
    (x: number, y: number, selectedText: string) => {
      if (!fileRelPath) return;
      setContextMenu({
        x,
        y,
        refString: `@${fileRelPath}`,
        selectedText,
        langHint: "markdown",
      });
    },
    [fileRelPath],
  );

  const absLocalPath =
    session && canOpenOwnedPath(session.node.kind) && fileRelPath
      ? `${session.root_path.replace(/\/$/, "")}/${fileRelPath}`
      : null;

  const mediaKind: MediaPreviewKind | null = isPdf
    ? "pdf"
    : isVideo
      ? "video"
      : isAudio
        ? "audio"
        : isImage && (!isSvg || svgMode === "rendered")
          ? "image"
          : null;

  const hasStructuredDiff = (structuredDiff?.files.length ?? 0) > 0;
  const isTextFallbackDiff = Boolean(
    target?.kind === "diff" && !hasStructuredDiff && diffText.trim().length > 0,
  );
  const canAnnotate = Boolean(
    target && (target.kind === "diff" || (target.kind === "file" && selStart !== null)),
  );

  return (
    <section
      className={embeddedHeader ? "wb-preview-content" : "pane pane-preview"}
      aria-label="Preview Stage"
    >
      {headerActionsHost
        ? createPortal(
            <PreviewHeaderActions
              target={target}
              hasMediaPreview={Boolean(mediaKind)}
              isMarkdown={isMarkdown}
              isHtml={isHtml}
              isJson={isJson}
              isCsv={isCsv}
              isSvg={isSvg}
              canToggleSvgSource={Boolean(rawFileUrl && !mediaLoadErr)}
              canEditFile={canEditFile}
              canAnnotate={canAnnotate}
              hasActiveSession={hasActiveSession}
              editing={editing}
              saving={saving}
              fileContent={fileContent}
              draftContent={draftContent}
              markdownMode={markdownMode}
              htmlMode={htmlMode}
              jsonMode={jsonMode}
              csvMode={csvMode}
              svgMode={svgMode}
              diffMode={diffMode}
              hasStructuredDiff={hasStructuredDiff}
              isTextFallbackDiff={isTextFallbackDiff}
              annotating={Boolean(annotatingRef)}
              sent={sent}
              copied={copied}
              refString={refString}
              onUpdateViewMeta={onUpdateViewMeta}
              onToggleDiffStaged={onToggleDiffStaged}
              onStartEdit={() => {
                onPinTab?.();
                setSaveError(null);
                setEditingState(true, fileContent);
              }}
              onSaveEdit={() => void handleSaveFile()}
              onCancelEdit={() => {
                setEditingState(false, null);
                setSaveError(null);
              }}
              onToggleAnnotate={() => {
                onPinTab?.();
                setAnnotatingRef((curr) => (curr ? null : refString));
                setAnnotationDraft("");
              }}
              onSendRef={() => {
                if (refString && hasActiveSession) void sendRef(`${refString} `);
              }}
              onCopyRef={handleCopyRef}
            />,
            headerActionsHost,
          )
        : null}

      {deliveryError && <div role="alert" className="error-banner">{deliveryError}</div>}
      {noticeToast && (
        <div role="status" className="error-banner" style={{ margin: "6px 10px 0" }}>
          {noticeToast}
        </div>
      )}
      {saveError && (
        <div className="error-banner" style={{ margin: "6px 10px 0" }}>
          {saveError}
        </div>
      )}

      {annotatingRef && (
        <AnnotationComposer
          annotatingRef={annotatingRef}
          draft={annotationDraft}
          onDraftChange={setAnnotationDraft}
          onSubmit={() => pushAnnotation(annotatingRef, annotationDraft)}
          onCancel={() => setAnnotatingRef(null)}
        />
      )}

      <PreviewBodyRouter
        loading={loading}
        error={error}
        target={target}
        session={session}
        viewKey={viewKey}
        viewerRef={viewerRef}
        initialScrollTop={initialScrollTop}
        scrollToLineReq={scrollToLineReq}
        onScrollToLineConsumed={(seq) => {
          lastScrolledSeqRef.current = Math.max(lastScrolledSeqRef.current, seq);
          onScrollToLineConsumed?.(seq);
        }}
        editing={editing}
        draftContent={draftContent}
        fileContent={fileContent}
        fileRelPath={fileRelPath}
        fileSize={fileSize}
        absLocalPath={absLocalPath}
        mediaKind={mediaKind}
        rawFileUrl={rawFileUrl}
        mediaLoadErr={mediaLoadErr}
        isHtml={isHtml}
        isMarkdown={isMarkdown}
        isJson={isJson}
        isCsv={isCsv}
        htmlMode={htmlMode}
        markdownMode={markdownMode}
        jsonMode={jsonMode}
        csvMode={csvMode}
        diffMode={diffMode}
        lineChanges={lineChanges}
        selStart={selStart}
        selEnd={selEnd}
        onMediaError={() => setMediaLoadErr(true)}
        onImageLightbox={(src, alt) => setLightbox({ src, alt })}
        onViewerScroll={handleViewerScroll}
        onScrollChange={onScrollChange}
        onDraftTextChange={setDraftText}
        onSaveFile={() => void handleSaveFile()}
        onTextSelection={(start, end) => onUpdateViewMeta({ selStart: start, selEnd: end })}
        onLineClick={handleLineClick}
        onDocumentContextMenu={handleDocumentContextMenu}
        onDiffContextMenu={handleDiffContextMenu}
        onMarkdownContextMenu={handleMarkdownContextMenu}
        onOpenFileLink={onOpenFileLink}
        onShowToast={showNoticeToast}
      />

      <SendToSessionMenu
        menu={contextMenu}
        liveSessions={liveSessionsList}
        defaultSessionId={defaultTargetSessionId ?? session?.id ?? null}
        onSendToSession={(sessionId, text) => void sendRef(text, sessionId)}
        onAnnotate={(nextRef) => {
          onPinTab?.();
          setAnnotatingRef(nextRef);
          setAnnotationDraft("");
        }}
        onClose={() => setContextMenu(null)}
      />

      <ReviewAnnotationsBar
        annotations={annotations}
        hasActiveSession={hasActiveSession}
        sendingReview={sendingReview}
        reviewSent={reviewSent}
        onSendAll={handleSendAllReview}
        onRemove={removeAnnotation}
      />

      <ImageLightbox lightbox={lightbox} onClose={() => setLightbox(null)} />
    </section>
  );
});
