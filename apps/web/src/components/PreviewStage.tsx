import {
  Check,
  Copy,
  ExternalLink,
  FileCode2,
  GitCompareArrows,
  MessageSquarePlus,
  Pencil,
  Save,
  Send,
  Trash2,
  X,
} from "lucide-react";
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { harborApi } from "../api/client";
import { canOpenOwnedPath, openOwnedPath } from "../api/desktopPaths";
import type {
  FsReadResponse,
  GitDiffResponse,
  GitFileLineChangesResponse,
  GitStructuredDiffResponse,
  SessionSummary,
} from "../generated";
import { languageFenceName } from "../utils/cmLanguages";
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
import { renderMarkdownToSafeHtml } from "../utils/markdown";
import {
  DEFAULT_PREVIEW_VISIBLE_LINES,
  type PreviewAnnotation,
  type PreviewViewMeta,
} from "../utils/previewState";
import { resolveMarkdownHref } from "../utils/terminalLinks";
import { CodeMirrorDiffView, type DiffSelectionContext } from "./CodeMirrorDiffView";
import { JsonTreeView } from "./JsonTreeView";
import {
  CodeMirrorDocumentView,
  type CodeMirrorSelectionContext,
} from "./preview/CodeMirrorDocumentView";
import { HtmlGallery } from "./preview/HtmlGallery";
import { CsvTableView } from "./preview/CsvTableView";
import { MediaPreview, type MediaPreviewKind } from "./preview/MediaPreview";
import {
  SendToSessionMenu,
  type SendToSessionContextMenuState,
} from "./preview/SendToSessionMenu";

export type PreviewTarget =
  | { kind: "file"; data: FsReadResponse }
  | { kind: "diff"; data: GitDiffResponse; structured?: GitStructuredDiffResponse | null };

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
  onFileSaved?: (relPath: string, nextContent: string, newSize: number) => void;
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

const PREVIEW_LINE_STEP = DEFAULT_PREVIEW_VISIBLE_LINES;

interface ParsedDiffRow {
  type: "meta" | "hunk" | "add" | "del" | "ctx";
  oldLine: number | null;
  newLine: number | null;
  text: string;
}

function parseUnifiedDiff(diffText: string): ParsedDiffRow[] {
  const rows: ParsedDiffRow[] = [];
  let oldLn = 0;
  let newLn = 0;

  for (const line of diffText.split("\n")) {
    if (line.startsWith("@@")) {
      const m = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
      if (m) {
        oldLn = parseInt(m[1], 10);
        newLn = parseInt(m[2], 10);
      }
      rows.push({ type: "hunk", oldLine: null, newLine: null, text: line });
    } else if (
      line.startsWith("diff --git") ||
      line.startsWith("index ") ||
      line.startsWith("--- ") ||
      line.startsWith("+++ ") ||
      line.startsWith("new file mode") ||
      line.startsWith("deleted file mode") ||
      line.startsWith("commit ") ||
      line.startsWith("Author:") ||
      line.startsWith("Date:")
    ) {
      rows.push({ type: "meta", oldLine: null, newLine: null, text: line });
    } else if (line.startsWith("+")) {
      rows.push({ type: "add", oldLine: null, newLine: newLn++, text: line });
    } else if (line.startsWith("-")) {
      rows.push({ type: "del", oldLine: oldLn++, newLine: null, text: line });
    } else if (line.length > 0) {
      rows.push({ type: "ctx", oldLine: oldLn++, newLine: newLn++, text: line });
    }
  }
  return rows;
}

type SplitDiffEntry =
  | { kind: "band"; type: "meta" | "hunk"; text: string }
  | { kind: "pair"; left: ParsedDiffRow | null; right: ParsedDiffRow | null };

function buildSplitDiffEntries(rows: ParsedDiffRow[]): SplitDiffEntry[] {
  const out: SplitDiffEntry[] = [];
  let i = 0;
  while (i < rows.length) {
    const r = rows[i];
    if (r.type === "meta" || r.type === "hunk") {
      out.push({ kind: "band", type: r.type, text: r.text });
      i += 1;
      continue;
    }
    if (r.type === "ctx") {
      out.push({ kind: "pair", left: r, right: r });
      i += 1;
      continue;
    }
    const dels: ParsedDiffRow[] = [];
    while (i < rows.length && rows[i].type === "del") {
      dels.push(rows[i]);
      i += 1;
    }
    const adds: ParsedDiffRow[] = [];
    while (i < rows.length && rows[i].type === "add") {
      adds.push(rows[i]);
      i += 1;
    }
    const maxLen = Math.max(dels.length, adds.length);
    for (let k = 0; k < maxLen; k++) {
      out.push({
        kind: "pair",
        left: dels[k] ?? null,
        right: adds[k] ?? null,
      });
    }
  }
  return out;
}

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
  const [reviewSent, setReviewSent] = useState(false);
  const [lightbox, setLightbox] = useState<{ src: string; alt: string } | null>(null);
  const [mediaLoadErr, setMediaLoadErr] = useState(false);
  const [localEditing, setLocalEditing] = useState(false);
  const [localDraftContent, setLocalDraftContent] = useState("");
  const isControlledDraft = Boolean(onDraftChange);
  const editing = isControlledDraft ? Boolean(propEditing) : localEditing;
  const draftContent = isControlledDraft ? (propDraftContent ?? "") : localDraftContent;
  const setEditingState = useCallback(
    (nextEditing: boolean, nextDraft?: string) => {
      if (onDraftChange) {
        onDraftChange(nextDraft ?? propDraftContent ?? null, nextEditing);
      } else {
        setLocalEditing(nextEditing);
        if (nextDraft !== undefined) {
          setLocalDraftContent(nextDraft);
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

  const annotations = propAnnotations ?? [];

  const { selStart, selEnd, visibleLines } = viewMeta;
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
  const renderedModeKey = isHtml ? "htmlView" : "markdownView";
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
    setSaveError(null);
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

  const renderedMarkdownHtml = useMemo(() => {
    if (!isMarkdown || markdownMode !== "rendered") return { __html: "", diagrams: [] };
    const diagrams: string[] = [];
    const __html = renderMarkdownToSafeHtml(fileContent, {
      registerSequence: () => {
        if (diagrams.length >= 16) return undefined;
        const marker = Array.from(crypto.getRandomValues(new Uint32Array(4)), n => n.toString(16)).join("-");
        diagrams.push(marker);
        return marker;
      },
      resolveImageSrc: (rawSrc) => {
        const trimmed = rawSrc.trim();
        if (!trimmed) return null;
        if (
          /^https?:\/\//i.test(trimmed) ||
          /^data:image\/(?:png|jpe?g|gif|webp|avif);base64,/i.test(trimmed)
        ) {
          return trimmed;
        }
        if (!session) return null;
        const resolved = resolveMarkdownHref(trimmed, fileRelPath, session);
        if (resolved?.kind === "workspace" && session.capabilities.fs_raw) {
          return harborApi.sessionRawFileUrl(session.id, resolved.relPath);
        }
        return null;
      },
    });
    return { __html, diagrams };
  }, [isMarkdown, markdownMode, fileContent, fileRelPath, session?.id, session?.root_path, session?.cwd, session?.capabilities.fs_raw]);

  useEffect(() => {
    const root = viewerRef.current;
    if (editing || loading || !root || !renderedMarkdownHtml.diagrams.length) return;
    const controller = new AbortController();
    const initialTop = root.scrollTop;
    void import("../utils/sequencePreview").then(({ renderSequences }) => {
      if (!controller.signal.aborted) {
        renderSequences(root, renderedMarkdownHtml.diagrams, controller.signal, root.scrollTop === initialTop ? initialScrollTop : 0);
      }
    }).catch(() => { /* Keep the original code if the renderer cannot be loaded. */ });
    return () => controller.abort();
  }, [editing, loading, viewKey, renderedMarkdownHtml]);

  const diffRows = useMemo(() => {
    if (!diffText) return [];
    return parseUnifiedDiff(diffText);
  }, [diffText]);

  const splitDiffEntries = useMemo(() => {
    if (diffMode !== "split" || diffRows.length === 0) return [];
    return buildSplitDiffEntries(diffRows);
  }, [diffMode, diffRows]);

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
    setSaving(true);
    setSaveError(null);
    try {
      const res = await harborApi.writeSessionFile(session.id, {
        path: target.data.rel_path,
        content: draftContent,
      });
      setEditingState(false, "");
      setLineChangesRev((r) => r + 1);
      onPinTab?.();
      onFileSaved?.(res.rel_path, draftContent, res.size);
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  }, [session, target, saving, draftContent, onPinTab, onFileSaved, setEditingState]);

  const handleViewerScroll = () => {
    if (restoringScrollRef.current || !viewerRef.current) return;
    onScrollChange(viewerRef.current.scrollTop);
  };

  const handleMarkdownClick = (e: React.MouseEvent<HTMLDivElement>) => {
    const imgEl = (e.target as HTMLElement | null)?.closest("img");
    if (imgEl && imgEl.getAttribute("src") && !imgEl.dataset.broken) {
      e.preventDefault();
      e.stopPropagation();
      setLightbox({
        src: imgEl.currentSrc || imgEl.src,
        alt: imgEl.alt || imgEl.getAttribute("data-raw-src") || fileRelPath || "Image",
      });
      return;
    }

    const anchor = (e.target as HTMLElement | null)?.closest("a");
    if (!anchor) return;
    const href = anchor.getAttribute("href");
    if (!href) return;
    e.preventDefault();
    if (/^https?:\/\//i.test(href)) {
      window.open(href, "_blank", "noopener,noreferrer");
      return;
    }
    if (!session || target?.kind !== "file") return;
    const resolved = resolveMarkdownHref(href, target.data.rel_path, session);
    if (!resolved) return;
    if (resolved.kind === "workspace") {
      onOpenFileLink?.(resolved.relPath, {
        startLine: resolved.startLine,
        endLine: resolved.endLine,
      });
    } else {
      openOwnedPath(session.node.kind, resolved.absPath);
    }
  };

  const handleMarkdownErrorCapture = (e: React.SyntheticEvent<HTMLDivElement>) => {
    const targetEl = e.target as HTMLElement | null;
    if (!(targetEl instanceof HTMLImageElement)) return;
    if (targetEl.dataset.broken) return;
    targetEl.dataset.broken = "true";
    targetEl.style.display = "none";
    const fallback = document.createElement("span");
    fallback.className = "md-img-missing";
    const rawSrc = targetEl.getAttribute("data-raw-src") || targetEl.alt || "image";
    fallback.textContent = `[Image failed to load: ${rawSrc}]`;
    fallback.title = rawSrc;
    targetEl.insertAdjacentElement("afterend", fallback);
  };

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

  const deliver = useCallback(async (text: string, sessionId?: string) => {
    setDeliveryError(null);
    try {
      if (sessionId) await onSendToSession(sessionId, text);
      else await onSendToTui(text);
      return true;
    } catch (err) {
      setDeliveryError(`Paste failed: ${err instanceof Error ? err.message : String(err)}`);
      return false;
    }
  }, [onSendToTui, onSendToSession]);

  const sendRef = async (text: string, sessionId?: string) => {
    setSent(false);
    if (!await deliver(text, sessionId)) return;
    setSent(true);
    window.setTimeout(() => setSent(false), 1200);
  };
  const handleSendRef = () => {
    if (refString && hasActiveSession) void sendRef(`${refString} `);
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

  const removeAnnotation = (id: string) => {
    onRemoveAnnotation?.(id);
  };

  const handleSendAllReview = async () => {
    if (!hasActiveSession || !annotations.length || sendingReview) return;
    setSendingReview(true);
    setReviewSent(false);
    try {
      const lines = annotations.map(a => `- ${a.refString}: ${a.comment}`);
      if (!await deliver(`Review comments:\n${lines.join("\n")}\n`)) return;
      // Only acknowledge the snapshot sent; comments added in flight are still drafts.
      for (const a of annotations) removeAnnotation(a.id);
      setReviewSent(true);
      window.setTimeout(() => setReviewSent(false), 1400);
    } finally {
      setSendingReview(false);
    }
  };

  const handleDocumentContextMenu = useCallback(
    (ctx: CodeMirrorSelectionContext) => {
      if (!fileRelPath) return;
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
    [fileRelPath],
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

  const handleMarkdownContextMenu = (e: React.MouseEvent<HTMLDivElement>) => {
    if (!fileRelPath) return;
    const selectionText = window.getSelection()?.toString() ?? "";
    e.preventDefault();
    e.stopPropagation();
    setContextMenu({
      x: e.clientX,
      y: e.clientY,
      refString: `@${fileRelPath}`,
      selectedText: selectionText,
      langHint: "markdown",
    });
  };

  const handleSendToSpecificSession = (sessionId: string, text: string) => void sendRef(text, sessionId);

  const visibleDiffRows = diffRows.slice(0, visibleLines);
  const hasMoreDiffRows = diffRows.length > visibleLines;
  const visibleSplitEntries = splitDiffEntries.slice(0, visibleLines);
  const hasMoreSplitEntries = splitDiffEntries.length > visibleLines;
  const canAnnotate = Boolean(
    target && (target.kind === "diff" || (target.kind === "file" && selStart !== null)),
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

  const actionControls = (
    <>
      {target?.kind === "file" && target.data.truncated && !mediaKind && (
        <span className="tag tag-accent" style={{ flexShrink: 0 }}>
          truncated
        </span>
      )}
      {target?.kind === "diff" && target.data.commit && (
        <span className="tag tag-accent" style={{ flexShrink: 0 }}>
          {target.data.commit.slice(0, 7)}
        </span>
      )}

      {(isMarkdown || isHtml) && !editing && (
        <div className="mini-toggle">
          {(["rendered", "source"] as const).map((mode) => (
            <button
              key={mode}
              type="button"
              aria-pressed={(isHtml ? htmlMode : markdownMode) === mode}
              className={`mini-toggle-btn ${(isHtml ? htmlMode : markdownMode) === mode ? "active" : ""}`}
              onClick={() => onUpdateViewMeta({ [renderedModeKey]: mode })}
            >
              {mode === "rendered" ? "Preview" : "Source"}
            </button>
          ))}
        </div>
      )}

      {isJson && !editing && (
        <div className="mini-toggle">
          <button
            type="button"
            className={`mini-toggle-btn ${jsonMode === "tree" ? "active" : ""}`}
            onClick={() => onUpdateViewMeta({ jsonView: "tree" })}
          >
            Tree
          </button>
          <button
            type="button"
            className={`mini-toggle-btn ${jsonMode === "source" ? "active" : ""}`}
            onClick={() => onUpdateViewMeta({ jsonView: "source" })}
          >
            Source
          </button>
        </div>
      )}

      {isCsv && !editing && (
        <div className="mini-toggle">
          <button
            type="button"
            className={`mini-toggle-btn ${csvMode === "table" ? "active" : ""}`}
            onClick={() => onUpdateViewMeta({ csvView: "table" })}
          >
            Table
          </button>
          <button
            type="button"
            className={`mini-toggle-btn ${csvMode === "source" ? "active" : ""}`}
            onClick={() => onUpdateViewMeta({ csvView: "source" })}
          >
            Source
          </button>
        </div>
      )}

      {isSvg && !editing && rawFileUrl && !mediaLoadErr && (
        <div className="mini-toggle">
          <button
            type="button"
            className={`mini-toggle-btn ${svgMode === "rendered" ? "active" : ""}`}
            onClick={() => onUpdateViewMeta({ svgView: "rendered" })}
          >
            Preview
          </button>
          <button
            type="button"
            className={`mini-toggle-btn ${svgMode === "source" ? "active" : ""}`}
            onClick={() => onUpdateViewMeta({ svgView: "source" })}
          >
            Source
          </button>
        </div>
      )}

      {target?.kind === "diff" && !target.data.commit && (
        <div className="seg-tabs diff-controls" role="group" aria-label="Changes">
          <button
            type="button"
            aria-pressed={!target.data.staged}
            className={`seg-tab ${!target.data.staged ? "active" : ""}`}
            onClick={() => onToggleDiffStaged(false)}
          >
            Unstaged
          </button>
          <button
            type="button"
            aria-pressed={target.data.staged}
            className={`seg-tab ${target.data.staged ? "active" : ""}`}
            onClick={() => onToggleDiffStaged(true)}
          >
            Staged
          </button>
        </div>
      )}

      {target?.kind === "diff" &&
        ((structuredDiff?.files.length ?? 0) > 0 || diffRows.length > 0) && (
          <div className="seg-tabs diff-controls" role="group" aria-label="Diff layout">
            <button
              type="button"
              aria-pressed={diffMode === "unified"}
              className={`seg-tab ${diffMode === "unified" ? "active" : ""}`}
              onClick={() => onUpdateViewMeta({ diffMode: "unified" })}
            >
              Unified
            </button>
            <button
              type="button"
              aria-pressed={diffMode === "split"}
              className={`seg-tab ${diffMode === "split" ? "active" : ""}`}
              onClick={() => onUpdateViewMeta({ diffMode: "split" })}
            >
              Split
            </button>
          </div>
        )}

      {canEditFile && !editing && (
        <button
          type="button"
          className="icon-btn"
          onClick={() => {
            onPinTab?.();
            setSaveError(null);
            setEditingState(true, fileContent);
          }}
          aria-label="Edit"
          title="Edit file in CodeMirror"
        >
          <Pencil size={12} />
          <span className="wb-act-label">Edit</span>
        </button>
      )}

      {editing && (
        <>
          <button
            type="button"
            className="icon-btn accent-action"
            disabled={saving || draftContent === fileContent}
            onClick={() => void handleSaveFile()}
            title="Save file changes (Ctrl/Cmd+S)"
          >
            <Save size={12} />
            {saving ? "Saving…" : "Save"}
          </button>
          <button
            type="button"
            className="icon-btn"
            disabled={saving}
            onClick={() => {
              setEditingState(false);
              setSaveError(null);
            }}
            title="Discard changes and exit editor"
          >
            Cancel
          </button>
        </>
      )}

      {canAnnotate && !editing && (
        <button
          type="button"
          className={`icon-btn ${annotatingRef ? "active" : ""}`}
          onClick={() => {
            onPinTab?.();
            setAnnotatingRef((curr) => (curr ? null : refString));
            setAnnotationDraft("");
          }}
          aria-pressed={Boolean(annotatingRef)}
          aria-label="Annotate"
          title={`Annotate ${refString} for agent review`}
        >
          <MessageSquarePlus size={12} />
          <span className="wb-act-label">Annotate</span>
        </button>
      )}

      {target && hasActiveSession && (
        <button
          type="button"
          className="icon-btn accent-action"
          onClick={handleSendRef}
          aria-label={sent ? "Sent" : "To TUI"}
          title={`Paste ${refString} directly into active TUI session`}
        >
          {sent ? <Check size={12} /> : <Send size={12} />}
          <span className="wb-act-label">{sent ? "Sent" : "To TUI"}</span>
        </button>
      )}

      {target && (
        <button
          type="button"
          className="icon-btn"
          onClick={handleCopyRef}
          aria-label={`Copy ${refString}`}
          title={`Copy ${refString}`}
        >
          {copied ? <Check size={12} color="var(--status-ok)" /> : <Copy size={12} />}
        </button>
      )}
    </>
  );

  return (
    <section
      className={embeddedHeader ? "wb-preview-content" : "pane pane-preview"}
      aria-label="Preview Stage"
    >
      {headerActionsHost ? createPortal(actionControls, headerActionsHost) : null}

      {deliveryError && <div role="alert" className="error-banner">{deliveryError}</div>}
      {saveError && (
        <div className="error-banner" style={{ margin: "6px 10px 0" }}>
          {saveError}
        </div>
      )}

      {annotatingRef && (
        <form
          className="annotation-composer"
          onSubmit={(e) => {
            e.preventDefault();
            pushAnnotation(annotatingRef, annotationDraft);
          }}
        >
          <span className="tag tag-accent" title={annotatingRef}>
            {annotatingRef}
          </span>
          <input
            type="text"
            className="input"
            aria-label="Review comment"
            placeholder="Write a review comment for this reference..."
            value={annotationDraft}
            autoFocus
            onChange={(e) => setAnnotationDraft(e.target.value)}
          />
          <button
            type="submit"
            className="icon-btn accent-action"
            disabled={!annotationDraft.trim()}
          >
            Add
          </button>
          <button
            type="button"
            className="icon-btn"
            onClick={() => setAnnotatingRef(null)}
          >
            Cancel
          </button>
        </form>
      )}

      {loading ? (
        <div className="empty-state">Loading preview…</div>
      ) : error ? (
        <div className="empty-state">
          <div className="error-banner">{error}</div>
        </div>
      ) : !target ? (
        <div className="empty-state">
          <FileCode2 size={22} />
          <div>No file open</div>
        </div>
      ) : target.kind === "file" ? (
        !editing && mediaKind && rawFileUrl && !mediaLoadErr ? (
          <MediaPreview
            kind={mediaKind}
            rawUrl={rawFileUrl}
            relPath={fileRelPath}
            fileSize={fileSize}
            onOpenExternally={absLocalPath ? () => openOwnedPath(session?.node.kind, absLocalPath) : undefined}
            onImageLightbox={(src, alt) => setLightbox({ src, alt })}
            onImageError={() => setMediaLoadErr(true)}
          />
        ) : !editing && target.data.is_binary ? (
          <div className="empty-state">
            <div>Binary file ({target.data.size} bytes)</div>
            {absLocalPath && (
              <button
                type="button"
                className="btn-ghost"
                onClick={() => openOwnedPath(session?.node.kind, absLocalPath)}
              >
                <ExternalLink size={13} />
                Open Externally
              </button>
            )}
          </div>
        ) : !editing && isHtml && session && htmlMode === "rendered" ? (
          <HtmlGallery key={`${session.id}:${fileRelPath}`} sessionId={session.id} path={fileRelPath} content={fileContent} />
        ) : !editing && isMarkdown && markdownMode === "rendered" ? (
          <div
            key={`${viewKey ?? "empty"}::md`}
            ref={viewerRef}
            className="markdown-preview"
            onScroll={handleViewerScroll}
            onClick={handleMarkdownClick}
            onContextMenu={handleMarkdownContextMenu}
            onErrorCapture={handleMarkdownErrorCapture}
            dangerouslySetInnerHTML={renderedMarkdownHtml}
          />
        ) : !editing && isJson && jsonMode === "tree" ? (
          <div
            key={`${viewKey ?? "empty"}::json`}
            ref={viewerRef}
            className="code-viewer json-tree-scroll"
            onScroll={handleViewerScroll}
          >
            <JsonTreeView content={fileContent} />
          </div>
        ) : !editing && isCsv && csvMode === "table" ? (
          <div
            key={`${viewKey ?? "empty"}::csv`}
            ref={viewerRef}
            className="code-viewer csv-viewer-scroll"
            onScroll={handleViewerScroll}
          >
            <CsvTableView
              content={fileContent}
              delimiter={fileRelPath.toLowerCase().endsWith(".tsv") ? "\t" : ","}
            />
          </div>
        ) : (
          <CodeMirrorDocumentView
            relPath={fileRelPath}
            value={editing ? draftContent : fileContent}
            editable={editing}
            lineChanges={lineChanges}
            selStart={selStart}
            selEnd={selEnd}
            scrollToLineReq={scrollToLineReq}
            initialScrollTop={initialScrollTop}
            onChange={setDraftText}
            onSave={() => void handleSaveFile()}
            onTextSelection={(start, end) => onUpdateViewMeta({ selStart: start, selEnd: end })}
            onLineClick={handleLineClick}
            onScrollChange={onScrollChange}
            onContextMenuSelection={handleDocumentContextMenu}
          />
        )
      ) : structuredDiff && structuredDiff.files.length > 0 ? (
        <div
          key={`${viewKey ?? "empty-diff"}::cm::${diffMode}`}
          ref={viewerRef}
          className="code-viewer cm-diff-scroll"
          onScroll={handleViewerScroll}
        >
          <CodeMirrorDiffView
            structured={structuredDiff}
            mode={diffMode}
            onOpenFile={(relPath) => onOpenFileLink?.(relPath)}
            onContextMenuSelection={handleDiffContextMenu}
          />
        </div>
      ) : diffRows.length === 0 ? (
        <div className="empty-state">
          <GitCompareArrows size={24} />
          <div>No {target.data.staged ? "staged" : "unstaged"} diff for this selection.</div>
        </div>
      ) : diffMode === "split" ? (
        <div
          key={`${viewKey ?? "empty-diff"}::split`}
          ref={viewerRef}
          className="code-viewer diff-split-viewer"
          onScroll={handleViewerScroll}
        >
          {visibleSplitEntries.map((entry, idx) =>
            entry.kind === "band" ? (
              <div key={idx} className={`diff-split-band diff-${entry.type}`}>
                {entry.text}
              </div>
            ) : (
              <div key={idx} className="diff-split-row">
                <div
                  className={`diff-split-cell ${
                    entry.left ? `diff-${entry.left.type}` : "diff-empty"
                  }`}
                >
                  <span className="diff-ln">{entry.left?.oldLine ?? ""}</span>
                  <span className="code-text">{entry.left?.text ?? ""}</span>
                </div>
                <div
                  className={`diff-split-cell ${
                    entry.right ? `diff-${entry.right.type}` : "diff-empty"
                  }`}
                >
                  <span className="diff-ln">{entry.right?.newLine ?? ""}</span>
                  <span className="code-text">{entry.right?.text ?? ""}</span>
                </div>
              </div>
            ),
          )}
          {hasMoreSplitEntries && (
            <div className="code-more-bar">
              <span>
                Showing {visibleSplitEntries.length.toLocaleString()} of{" "}
                {splitDiffEntries.length.toLocaleString()} rows
              </span>
              <div style={{ display: "inline-flex", gap: 6 }}>
                <button
                  className="btn-ghost"
                  style={{ padding: "3px 8px", fontSize: "var(--ui-text-11-5)" }}
                  onClick={() =>
                    onUpdateViewMeta({ visibleLines: visibleLines + PREVIEW_LINE_STEP })
                  }
                >
                  Show +{PREVIEW_LINE_STEP.toLocaleString()}
                </button>
                <button
                  className="btn-ghost"
                  style={{ padding: "3px 8px", fontSize: "var(--ui-text-11-5)" }}
                  onClick={() => onUpdateViewMeta({ visibleLines: splitDiffEntries.length })}
                >
                  Show all
                </button>
              </div>
            </div>
          )}
        </div>
      ) : (
        <div
          key={viewKey ?? "empty-diff"}
          ref={viewerRef}
          className="code-viewer diff-viewer"
          onScroll={handleViewerScroll}
        >
          {visibleDiffRows.map((row, idx) => (
            <div key={idx} className={`diff-line diff-${row.type}`}>
              <span className="diff-ln">{row.oldLine ?? ""}</span>
              <span className="diff-ln">{row.newLine ?? ""}</span>
              <span className="code-text">{row.text}</span>
            </div>
          ))}
          {hasMoreDiffRows && (
            <div className="code-more-bar">
              <span>
                Showing {visibleDiffRows.length.toLocaleString()} of{" "}
                {diffRows.length.toLocaleString()} lines
              </span>
              <div style={{ display: "inline-flex", gap: 6 }}>
                <button
                  className="btn-ghost"
                  style={{ padding: "3px 8px", fontSize: "var(--ui-text-11-5)" }}
                  onClick={() =>
                    onUpdateViewMeta({ visibleLines: visibleLines + PREVIEW_LINE_STEP })
                  }
                >
                  Show +{PREVIEW_LINE_STEP.toLocaleString()}
                </button>
                <button
                  className="btn-ghost"
                  style={{ padding: "3px 8px", fontSize: "var(--ui-text-11-5)" }}
                  onClick={() => onUpdateViewMeta({ visibleLines: diffRows.length })}
                >
                  Show all
                </button>
              </div>
            </div>
          )}
        </div>
      )}

      <SendToSessionMenu
        menu={contextMenu}
        liveSessions={liveSessionsList}
        defaultSessionId={defaultTargetSessionId ?? session?.id ?? null}
        onSendToSession={handleSendToSpecificSession}
        onAnnotate={(nextRef) => {
          onPinTab?.();
          setAnnotatingRef(nextRef);
          setAnnotationDraft("");
        }}
        onClose={() => setContextMenu(null)}
      />

      {(annotations.length > 0 || reviewSent) && (
        <div className="preview-annotations-bar" aria-label="Review Annotations">
          <div className="preview-annotations-head">
            <span style={{ fontWeight: 600, fontSize: "var(--ui-text-11-5)" }}>
              Review Queue ({annotations.length})
            </span>
            <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
              {hasActiveSession && annotations.length > 0 && (
                <button
                  type="button"
                  className="icon-btn accent-action"
                  disabled={sendingReview}
                  onClick={handleSendAllReview}
                >
                  <Send size={11} />
                  Send Review ({annotations.length}) to TUI
                </button>
              )}
              {reviewSent && annotations.length === 0 && (
                <span className="tag" style={{ color: "var(--status-ok)" }}>
                  Review Sent
                </span>
              )}
            </div>
          </div>
          {annotations.length > 0 && (
            <div className="preview-annotations-list">
              {annotations.map((ann) => (
                <div key={ann.id} className="preview-annotation-item">
                  <span className="tag tag-accent">{ann.refString}</span>
                  <span className="preview-annotation-text">{ann.comment}</span>
                  <button
                    type="button"
                    className="icon-btn"
                    onClick={() => removeAnnotation(ann.id)}
                    aria-label={`Remove annotation ${ann.refString}`}
                    title="Remove annotation"
                  >
                    <Trash2 size={11} />
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {lightbox && (
        <div
          className="image-lightbox-backdrop"
          onClick={() => setLightbox(null)}
          role="dialog"
          aria-modal="true"
          aria-label="Image Preview Lightbox"
        >
          <div className="image-lightbox-content" onClick={(e) => e.stopPropagation()}>
            <button
              type="button"
              className="image-lightbox-close"
              onClick={() => setLightbox(null)}
              aria-label="Close Lightbox"
              title="Close (Esc)"
            >
              <X size={16} />
            </button>
            <img src={lightbox.src} alt={lightbox.alt} />
            {lightbox.alt && <div className="image-lightbox-caption">{lightbox.alt}</div>}
          </div>
        </div>
      )}
    </section>
  );
});
