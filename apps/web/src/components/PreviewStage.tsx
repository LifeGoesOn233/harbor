import hljs from "highlight.js";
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
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { canOpenLocalPath, harborApi, openDesktopPath } from "../api/client";
import type {
  FsReadResponse,
  GitDiffResponse,
  GitFileLineChangesResponse,
  GitStructuredDiffResponse,
  SessionSummary,
} from "../generated";
import { isImagePath, isMarkdownPath, renderMarkdownToSafeHtml } from "../utils/markdown";
import {
  DEFAULT_PREVIEW_VISIBLE_LINES,
  type PreviewAnnotation,
  type PreviewViewMeta,
} from "../utils/previewState";
import { resolveMarkdownHref } from "../utils/terminalLinks";
import { CodeMirrorDiffView } from "./CodeMirrorDiffView";
import { CodeMirrorEditor } from "./CodeMirrorEditor";
import { JsonTreeView } from "./JsonTreeView";

export type PreviewTarget =
  | { kind: "file"; data: FsReadResponse }
  | { kind: "diff"; data: GitDiffResponse; structured?: GitStructuredDiffResponse | null };

export interface PreviewTabItem {
  key: string;
  label: string;
  kind: "file" | "diff";
  title?: string;
}

interface PreviewStageProps {
  target: PreviewTarget | null;
  loading: boolean;
  error: string | null;
  hasActiveSession: boolean;
  session?: SessionSummary | null;
  viewKey: string | null;
  viewMeta: PreviewViewMeta;
  initialScrollTop: number;
  scrollToLineReq?: { line: number; seq: number } | null;
  tabs?: PreviewTabItem[];
  activeTabKey?: string | null;
  onSelectTab?: (tabKey: string) => void;
  onCloseTab?: (tabKey: string) => void;
  onFileSaved?: (relPath: string, nextContent: string, newSize: number) => void;
  annotations?: PreviewAnnotation[];
  onAddAnnotation?: (annotation: PreviewAnnotation) => void;
  onRemoveAnnotation?: (id: string) => void;
  onClearAnnotations?: () => void;
  onUpdateViewMeta: (patch: Partial<PreviewViewMeta>) => void;
  onScrollChange: (scrollTop: number) => void;
  onToggleDiffStaged: (staged: boolean) => void;
  onSendToTui: (text: string) => void;
  onOpenFileLink?: (
    relPath: string,
    opts?: { startLine?: number; endLine?: number },
  ) => void;
  hideTabBar?: boolean;
  embeddedHeader?: boolean;
  headerActionsHost?: HTMLDivElement | null;
  onPinTab?: () => void;
  onClose: () => void;
}

const PREVIEW_LINE_STEP = DEFAULT_PREVIEW_VISIBLE_LINES;

const EXT_LANG_MAP: Record<string, string> = {
  rs: "rust",
  ts: "typescript",
  tsx: "typescript",
  js: "javascript",
  jsx: "javascript",
  py: "python",
  go: "go",
  json: "json",
  toml: "ini",
  yaml: "yaml",
  yml: "yaml",
  md: "markdown",
  sh: "bash",
  bash: "bash",
  zsh: "bash",
  css: "css",
  html: "xml",
  sql: "sql",
  c: "c",
  cpp: "cpp",
  h: "c",
};

function highlightLines(content: string, relPath: string): string[] {
  const ext = relPath.split(".").pop()?.toLowerCase() ?? "";
  const lang = EXT_LANG_MAP[ext];
  const rawLines = content.split("\n");
  // Skip highlighting very large files to keep UI instant
  if (content.length > 160_000) {
    return rawLines.map((l) => escapeHtml(l));
  }
  try {
    const html =
      lang && hljs.getLanguage(lang)
        ? hljs.highlight(content, { language: lang, ignoreIllegals: true }).value
        : hljs.highlightAuto(content).value;
    return html.split("\n");
  } catch {
    return rawLines.map((l) => escapeHtml(l));
  }
}

function escapeHtml(s: string): string {
  return s
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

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

function isJsonPath(relPath: string): boolean {
  return relPath.toLowerCase().endsWith(".json");
}

function isSvgPath(relPath: string): boolean {
  return relPath.toLowerCase().endsWith(".svg");
}

export function PreviewStage({
  target,
  loading,
  error,
  hasActiveSession,
  session,
  viewKey,
  viewMeta,
  initialScrollTop,
  scrollToLineReq,
  tabs,
  activeTabKey,
  onSelectTab,
  onCloseTab,
  onFileSaved,
  annotations: propAnnotations,
  onAddAnnotation,
  onRemoveAnnotation,
  onClearAnnotations,
  onUpdateViewMeta,
  onScrollChange,
  onToggleDiffStaged,
  onSendToTui,
  onOpenFileLink,
  hideTabBar = false,
  embeddedHeader = false,
  headerActionsHost = null,
  onPinTab,
  onClose,
}: PreviewStageProps) {
  const [copied, setCopied] = useState(false);
  const [sent, setSent] = useState(false);
  const [reviewSent, setReviewSent] = useState(false);
  const [lightbox, setLightbox] = useState<{ src: string; alt: string } | null>(null);
  const [standaloneImgErr, setStandaloneImgErr] = useState(false);
  const [editing, setEditing] = useState(false);
  const [draftContent, setDraftContent] = useState("");
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [lineChanges, setLineChanges] = useState<GitFileLineChangesResponse | null>(null);
  const [lineChangesRev, setLineChangesRev] = useState(0);
  const [annotatingRef, setAnnotatingRef] = useState<string | null>(null);
  const [annotationDraft, setAnnotationDraft] = useState("");
  const [localAnnotationsMap, setLocalAnnotationsMap] = useState<Record<string, PreviewAnnotation[]>>({});
  const viewerRef = useRef<HTMLDivElement | null>(null);
  const restoringScrollRef = useRef(false);
  const lastScrolledSeqRef = useRef(0);

  const sessionKey = session?.id ?? "__none__";
  const annotations = propAnnotations ?? (localAnnotationsMap[sessionKey] ?? []);

  const { selStart, selEnd, visibleLines } = viewMeta;
  const fileContent = target?.kind === "file" ? target.data.content : "";
  const fileRelPath = target?.kind === "file" ? target.data.rel_path : "";
  const fileIsBinary = target?.kind === "file" ? target.data.is_binary : true;
  const fileTruncated = target?.kind === "file" ? target.data.truncated : false;
  const structuredDiff = target?.kind === "diff" ? (target.structured ?? null) : null;
  const diffText = target?.kind === "diff" ? target.data.diff : "";

  const isMarkdown = Boolean(target?.kind === "file" && !fileIsBinary && isMarkdownPath(fileRelPath));
  const isSvg = Boolean(target?.kind === "file" && !fileIsBinary && isSvgPath(fileRelPath));
  const isJson = Boolean(target?.kind === "file" && !fileIsBinary && isJsonPath(fileRelPath));
  const isImageFile = Boolean(
    target?.kind === "file" &&
      isImagePath(fileRelPath) &&
      session &&
      session.node.kind !== "ssh",
  );
  const standaloneImageUrl =
    isImageFile && session ? harborApi.sessionRawFileUrl(session.id, fileRelPath) : null;
  const markdownMode: "rendered" | "source" = isMarkdown
    ? (viewMeta.markdownView ?? "rendered")
    : "source";
  const jsonMode: "tree" | "source" = isJson
    ? (viewMeta.jsonView ?? (fileTruncated ? "source" : "tree"))
    : "source";
  const svgMode: "rendered" | "source" = isSvg
    ? (viewMeta.svgView ?? (standaloneImageUrl && !standaloneImgErr ? "rendered" : "source"))
    : "rendered";
  const diffMode: "unified" | "split" = viewMeta.diffMode ?? "unified";
  const canEditFile = Boolean(
    target?.kind === "file" &&
      !fileIsBinary &&
      !fileTruncated &&
      session &&
      session.node.kind !== "ssh",
  );

  useEffect(() => {
    setStandaloneImgErr(false);
    setEditing(false);
    setSaveError(null);
  }, [viewKey, standaloneImageUrl]);

  useEffect(() => {
    if (
      target?.kind !== "file" ||
      fileIsBinary ||
      !fileRelPath ||
      !session?.id ||
      session.node.kind === "ssh"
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
  }, [target?.kind, fileIsBinary, fileRelPath, session?.id, session?.node.kind, lineChangesRev]);

  const gitLineSets = useMemo(() => {
    return {
      added: new Set(lineChanges?.added ?? []),
      modified: new Set(lineChanges?.modified ?? []),
      deletedAfter: new Set(lineChanges?.deleted_after ?? []),
    };
  }, [lineChanges]);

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

  const highlightedFileLines = useMemo(() => {
    if (fileIsBinary || !fileRelPath) return [];
    return highlightLines(fileContent, fileRelPath);
  }, [fileContent, fileRelPath, fileIsBinary]);

  const renderedMarkdownHtml = useMemo(() => {
    if (!isMarkdown || markdownMode !== "rendered") return "";
    return renderMarkdownToSafeHtml(fileContent, {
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
        if (resolved?.kind === "workspace" && session.node.kind !== "ssh") {
          return harborApi.sessionRawFileUrl(session.id, resolved.relPath);
        }
        return null;
      },
    });
  }, [isMarkdown, markdownMode, fileContent, fileRelPath, session]);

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
  }, [viewKey, target?.kind, loading, markdownMode, jsonMode, svgMode, diffMode, editing]);

  useEffect(() => {
    if (!scrollToLineReq || scrollToLineReq.seq === lastScrolledSeqRef.current) return;
    if (
      loading ||
      !viewerRef.current ||
      editing ||
      (isMarkdown && markdownMode !== "source") ||
      (isJson && jsonMode !== "source") ||
      (isSvg && svgMode !== "source") ||
      target?.kind !== "file"
    ) {
      return;
    }
    const lineEl = viewerRef.current.querySelector<HTMLElement>(
      `.code-line[data-line="${scrollToLineReq.line}"]`,
    );
    if (lineEl) {
      lastScrolledSeqRef.current = scrollToLineReq.seq;
      lineEl.scrollIntoView({ block: "center" });
    }
  }, [
    scrollToLineReq,
    loading,
    editing,
    isMarkdown,
    markdownMode,
    isJson,
    jsonMode,
    isSvg,
    svgMode,
    target?.kind,
    viewKey,
  ]);

  const handleSaveFile = useCallback(async () => {
    if (!session || target?.kind !== "file" || saving) return;
    setSaving(true);
    setSaveError(null);
    try {
      const res = await harborApi.writeSessionFile(session.id, {
        path: target.data.rel_path,
        content: draftContent,
      });
      setEditing(false);
      setLineChangesRev((r) => r + 1);
      onPinTab?.();
      onFileSaved?.(res.rel_path, draftContent, res.size);
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  }, [session, target, saving, draftContent, onFileSaved]);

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
    } else if (canOpenLocalPath()) {
      void openDesktopPath(resolved.absPath);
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
    return target.data.file_path ? `@${repoPrefix}${target.data.file_path}` : `@${target.data.repo_rel_path}`;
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

  const handleSendRef = () => {
    if (!refString || !hasActiveSession) return;
    onSendToTui(`${refString} `);
    setSent(true);
    window.setTimeout(() => setSent(false), 1200);
  };

  const handleLineClick = (lineNum: number, shiftKey: boolean) => {
    if (shiftKey && selStart !== null) {
      onUpdateViewMeta({ selEnd: lineNum });
    } else if (selStart === lineNum && selEnd === null) {
      onUpdateViewMeta({ selStart: null, selEnd: null });
    } else {
      onUpdateViewMeta({ selStart: lineNum, selEnd: null });
    }
  };

  const rangeMin = selStart !== null ? Math.min(selStart, selEnd ?? selStart) : null;
  const rangeMax = selStart !== null ? Math.max(selStart, selEnd ?? selStart) : null;

  const pushAnnotation = (nextRef: string, rawComment: string) => {
    const comment = rawComment.trim();
    if (!comment) return;
    const item: PreviewAnnotation = {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      refString: nextRef,
      comment,
    };
    if (onAddAnnotation) {
      onAddAnnotation(item);
    } else {
      setLocalAnnotationsMap((prev) => ({
        ...prev,
        [sessionKey]: [...(prev[sessionKey] ?? []), item],
      }));
    }
    setAnnotatingRef(null);
    setAnnotationDraft("");
  };

  const removeAnnotation = (id: string) => {
    if (onRemoveAnnotation) {
      onRemoveAnnotation(id);
    } else {
      setLocalAnnotationsMap((prev) => ({
        ...prev,
        [sessionKey]: (prev[sessionKey] ?? []).filter((a) => a.id !== id),
      }));
    }
  };

  const handleSendAllReview = () => {
    if (!hasActiveSession || annotations.length === 0) return;
    const lines = annotations.map((a) => `- ${a.refString}: ${a.comment}`);
    onSendToTui(`Review comments:\n${lines.join("\n")}\n`);
    if (onClearAnnotations) {
      onClearAnnotations();
    } else {
      setLocalAnnotationsMap((prev) => ({ ...prev, [sessionKey]: [] }));
    }
    setReviewSent(true);
    window.setTimeout(() => setReviewSent(false), 1400);
  };

  const visibleFileLines = highlightedFileLines.slice(0, visibleLines);
  const hasMoreFileLines = highlightedFileLines.length > visibleLines;
  const visibleDiffRows = diffRows.slice(0, visibleLines);
  const hasMoreDiffRows = diffRows.length > visibleLines;
  const visibleSplitEntries = splitDiffEntries.slice(0, visibleLines);
  const hasMoreSplitEntries = splitDiffEntries.length > visibleLines;
  const canAnnotate = Boolean(
    target && (target.kind === "diff" || (target.kind === "file" && selStart !== null)),
  );

  const actionControls = (
    <>
      {target?.kind === "file" && target.data.truncated && (
        <span className="tag tag-accent" style={{ flexShrink: 0 }}>
          truncated
        </span>
      )}
      {target?.kind === "diff" && target.data.commit && (
        <span className="tag tag-accent" style={{ flexShrink: 0 }}>
          {target.data.commit.slice(0, 7)}
        </span>
      )}

      {isMarkdown && !editing && (
        <div className="mini-toggle">
          <button
            type="button"
            className={`mini-toggle-btn ${markdownMode === "rendered" ? "active" : ""}`}
            onClick={() => onUpdateViewMeta({ markdownView: "rendered" })}
          >
            Preview
          </button>
          <button
            type="button"
            className={`mini-toggle-btn ${markdownMode === "source" ? "active" : ""}`}
            onClick={() => onUpdateViewMeta({ markdownView: "source" })}
          >
            Source
          </button>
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

      {isSvg && !editing && standaloneImageUrl && !standaloneImgErr && (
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
        <div className="mini-toggle">
          <button
            type="button"
            className={`mini-toggle-btn ${!target.data.staged ? "active" : ""}`}
            onClick={() => onToggleDiffStaged(false)}
          >
            Unstaged
          </button>
          <button
            type="button"
            className={`mini-toggle-btn ${target.data.staged ? "active" : ""}`}
            onClick={() => onToggleDiffStaged(true)}
          >
            Staged
          </button>
        </div>
      )}

      {target?.kind === "diff" &&
        ((structuredDiff?.files.length ?? 0) > 0 || diffRows.length > 0) && (
          <div className="mini-toggle">
            <button
              type="button"
              className={`mini-toggle-btn ${diffMode === "unified" ? "active" : ""}`}
              onClick={() => onUpdateViewMeta({ diffMode: "unified" })}
            >
              Unified
            </button>
            <button
              type="button"
              className={`mini-toggle-btn ${diffMode === "split" ? "active" : ""}`}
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
            setDraftContent(fileContent);
            setSaveError(null);
            setEditing(true);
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
              setEditing(false);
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
          {sent ? "Sent" : "To TUI"}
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

      {!embeddedHeader && (
        <button
          type="button"
          className="icon-btn"
          onClick={onClose}
          aria-label="Close Preview"
          title="Collapse Preview (Cmd/Ctrl+E)"
        >
          <X size={14} />
        </button>
      )}
    </>
  );

  return (
    <section
      className={embeddedHeader ? "wb-preview-content" : "pane pane-preview"}
      aria-label="Preview Stage"
    >
      {embeddedHeader && headerActionsHost ? createPortal(actionControls, headerActionsHost) : null}
      {!hideTabBar && tabs && tabs.length > 0 && (
        <div className="preview-tab-bar" role="tablist" aria-label="Preview Tabs">
          {tabs.map((tab) => {
            const active = tab.key === activeTabKey;
            return (
              <div
                key={tab.key}
                role="tab"
                aria-selected={active}
                data-preview-tab={tab.key}
                className={`preview-tab ${active ? "active" : ""}`}
                onClick={() => onSelectTab?.(tab.key)}
                onAuxClick={(e) => {
                  if (e.button === 1) {
                    e.preventDefault();
                    onCloseTab?.(tab.key);
                  }
                }}
                title={tab.title ?? tab.label}
              >
                {tab.kind === "diff" ? (
                  <GitCompareArrows size={12} color="var(--status-warn)" />
                ) : (
                  <FileCode2 size={12} color="var(--accent)" />
                )}
                <span className="preview-tab-label">{tab.label}</span>
                <button
                  type="button"
                  className="preview-tab-close"
                  aria-label={`Close ${tab.label}`}
                  onClick={(e) => {
                    e.stopPropagation();
                    onCloseTab?.(tab.key);
                  }}
                >
                  <X size={11} />
                </button>
              </div>
            );
          })}
        </div>
      )}

      {!embeddedHeader && (
        <div className="preview-toolbar">
          <div
            style={{
              display: "flex",
              alignItems: "center",
              gap: 7,
              minWidth: 0,
              flex: "1 1 110px",
              overflow: "hidden",
            }}
          >
            {target?.kind === "diff" ? (
              <GitCompareArrows size={14} color="var(--status-warn)" style={{ flexShrink: 0 }} />
            ) : (
              <FileCode2 size={14} color="var(--accent)" style={{ flexShrink: 0 }} />
            )}
            <span className="preview-filepath" title={refString || "Preview"}>
              {target?.kind === "file"
                ? target.data.rel_path
                : target?.kind === "diff"
                  ? target.data.commit
                    ? `${target.data.repo_rel_path} · commit ${target.data.commit.slice(0, 7)}`
                    : `${target.data.repo_rel_path}${target.data.file_path ? ` / ${target.data.file_path}` : " (all changes)"}`
                  : "Preview"}
            </span>
            {target?.kind === "file" && (
              <span className="tag" style={{ flexShrink: 0 }}>
                {(target.data.size / 1024).toFixed(1)} KB
              </span>
            )}
          </div>

          <div
            style={{
              display: "flex",
              alignItems: "center",
              gap: 4,
              flexWrap: "wrap",
              maxWidth: "100%",
            }}
          >
            {actionControls}
          </div>
        </div>
      )}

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
          <span className="tag tag-accent" style={{ flexShrink: 0 }}>
            {annotatingRef}
          </span>
          <input
            type="text"
            className="input"
            style={{ flex: 1, fontSize: 12, padding: "4px 8px" }}
            placeholder="Write a review comment for this reference..."
            value={annotationDraft}
            autoFocus
            onChange={(e) => setAnnotationDraft(e.target.value)}
          />
          <button
            type="submit"
            className="btn-primary"
            style={{ padding: "4px 10px", fontSize: 11.5 }}
            disabled={!annotationDraft.trim()}
          >
            Add
          </button>
          <button
            type="button"
            className="btn-ghost"
            style={{ padding: "4px 8px", fontSize: 11.5 }}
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
        editing ? (
          <div className="cm-editor-shell">
            <CodeMirrorEditor
              relPath={fileRelPath}
              value={draftContent}
              lineChanges={lineChanges}
              onChange={setDraftContent}
              onSave={() => void handleSaveFile()}
            />
          </div>
        ) : isImageFile &&
          standaloneImageUrl &&
          (target.data.is_binary || (isSvg && svgMode === "rendered")) &&
          !standaloneImgErr ? (
          <div className="image-preview-stage">
            <img
              src={standaloneImageUrl}
              alt={target.data.rel_path}
              className="image-preview-img"
              onClick={() => setLightbox({ src: standaloneImageUrl, alt: target.data.rel_path })}
              onError={() => setStandaloneImgErr(true)}
            />
            <div className="image-preview-meta">
              <span>{target.data.rel_path}</span>
              <span>{(target.data.size / 1024).toFixed(1)} KB</span>
              <span>Click image to zoom</span>
            </div>
          </div>
        ) : target.data.is_binary ? (
          <div className="empty-state">
            <div>Binary file ({target.data.size} bytes)</div>
            {session?.node.kind === "local" && canOpenLocalPath() && (
              <button
                type="button"
                className="btn-ghost"
                onClick={() =>
                  void openDesktopPath(
                    `${session.root_path.replace(/\/$/, "")}/${target.data.rel_path}`,
                  )
                }
              >
                <ExternalLink size={13} />
                Open Externally
              </button>
            )}
          </div>
        ) : isMarkdown && markdownMode === "rendered" ? (
          <div
            key={`${viewKey ?? "empty"}::md`}
            ref={viewerRef}
            className="markdown-preview"
            onScroll={handleViewerScroll}
            onClick={handleMarkdownClick}
            onErrorCapture={handleMarkdownErrorCapture}
            dangerouslySetInnerHTML={{ __html: renderedMarkdownHtml }}
          />
        ) : isJson && jsonMode === "tree" ? (
          <div
            key={`${viewKey ?? "empty"}::json`}
            ref={viewerRef}
            className="code-viewer json-tree-scroll"
            onScroll={handleViewerScroll}
          >
            <JsonTreeView content={fileContent} />
          </div>
        ) : (
          <div
            key={viewKey ?? "empty-file"}
            ref={viewerRef}
            className="code-viewer"
            onScroll={handleViewerScroll}
          >
            {visibleFileLines.map((htmlLine, idx) => {
              const lineNum = idx + 1;
              const selected =
                rangeMin !== null && rangeMax !== null && lineNum >= rangeMin && lineNum <= rangeMax;
              const gitChange = gitLineSets.added.has(lineNum)
                ? "added"
                : gitLineSets.modified.has(lineNum)
                  ? "modified"
                  : gitLineSets.deletedAfter.has(lineNum)
                    ? "deleted_after"
                    : null;
              const gitCls = gitChange
                ? `git-line-${gitChange === "deleted_after" ? "deleted-after" : gitChange}`
                : "";
              return (
                <div
                  key={idx}
                  data-line={lineNum}
                  data-git-change={gitChange ?? undefined}
                  className={`code-line ${selected ? "selected" : ""} ${gitCls}`}
                >
                  <button
                    className="code-ln"
                    onClick={(e) => handleLineClick(lineNum, e.shiftKey)}
                    title="Click or Shift+Click to select lines for @ref"
                  >
                    {lineNum}
                  </button>
                  <span
                    className="code-text"
                    dangerouslySetInnerHTML={{
                      __html: htmlLine.length > 0 ? htmlLine : " ",
                    }}
                  />
                </div>
              );
            })}
            {hasMoreFileLines && (
              <div className="code-more-bar">
                <span>
                  Showing {visibleFileLines.length.toLocaleString()} of{" "}
                  {highlightedFileLines.length.toLocaleString()} lines
                </span>
                <div style={{ display: "inline-flex", gap: 6 }}>
                  <button
                    className="btn-ghost"
                    style={{ padding: "3px 8px", fontSize: 11.5 }}
                    onClick={() =>
                      onUpdateViewMeta({ visibleLines: visibleLines + PREVIEW_LINE_STEP })
                    }
                  >
                    Show +{PREVIEW_LINE_STEP.toLocaleString()}
                  </button>
                  <button
                    className="btn-ghost"
                    style={{ padding: "3px 8px", fontSize: 11.5 }}
                    onClick={() =>
                      onUpdateViewMeta({ visibleLines: highlightedFileLines.length })
                    }
                  >
                    Show all
                  </button>
                </div>
              </div>
            )}
          </div>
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
                  style={{ padding: "3px 8px", fontSize: 11.5 }}
                  onClick={() =>
                    onUpdateViewMeta({ visibleLines: visibleLines + PREVIEW_LINE_STEP })
                  }
                >
                  Show +{PREVIEW_LINE_STEP.toLocaleString()}
                </button>
                <button
                  className="btn-ghost"
                  style={{ padding: "3px 8px", fontSize: 11.5 }}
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
                  style={{ padding: "3px 8px", fontSize: 11.5 }}
                  onClick={() =>
                    onUpdateViewMeta({ visibleLines: visibleLines + PREVIEW_LINE_STEP })
                  }
                >
                  Show +{PREVIEW_LINE_STEP.toLocaleString()}
                </button>
                <button
                  className="btn-ghost"
                  style={{ padding: "3px 8px", fontSize: 11.5 }}
                  onClick={() => onUpdateViewMeta({ visibleLines: diffRows.length })}
                >
                  Show all
                </button>
              </div>
            </div>
          )}
        </div>
      )}

      {(annotations.length > 0 || reviewSent) && (
        <div className="preview-annotations-bar" aria-label="Review Annotations">
          <div className="preview-annotations-head">
            <span style={{ fontWeight: 600, fontSize: 11.5 }}>
              Review Queue ({annotations.length})
            </span>
            <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
              {hasActiveSession && annotations.length > 0 && (
                <button
                  type="button"
                  className="icon-btn accent-action"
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
}
