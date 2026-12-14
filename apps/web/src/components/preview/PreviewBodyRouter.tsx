import { ExternalLink, FileCode2, GitCompareArrows } from "lucide-react";
import { Suspense, useId, useState, type ReactNode, type RefObject } from "react";
import { openOwnedPath } from "../../api/desktopPaths";
import type { GitFileLineChangesResponse, SessionSummary } from "../../generated";
import { createRetryableLazy } from "../../utils/retryableLazy";
import type { DiffSelectionContext } from "../CodeMirrorDiffView";
import { ChunkErrorBoundary } from "../ChunkErrorBoundary";
import type { CodeMirrorSelectionContext } from "./CodeMirrorDocumentView";
import { MediaPreview, type MediaPreviewKind } from "./MediaPreview";
import type { PreviewTarget } from "./types";

const lazyCodeMirrorDiff = createRetryableLazy(() =>
  import("../CodeMirrorDiffView").then((m) => ({ default: m.CodeMirrorDiffView })),
);
const lazyCodeMirrorDoc = createRetryableLazy(() =>
  import("./CodeMirrorDocumentView").then((m) => ({ default: m.CodeMirrorDocumentView })),
);
const lazyMarkdownBody = createRetryableLazy(() =>
  import("./MarkdownPreviewBody").then((m) => ({ default: m.MarkdownPreviewBody })),
);
const lazyJsonTree = createRetryableLazy(() =>
  import("../JsonTreeView").then((m) => ({ default: m.JsonTreeView })),
);
const lazyCsvTable = createRetryableLazy(() =>
  import("./CsvTableView").then((m) => ({ default: m.CsvTableView })),
);
const lazyHtmlGallery = createRetryableLazy(() =>
  import("./HtmlGallery").then((m) => ({ default: m.HtmlGallery })),
);

function LazyViewerSlot({
  title,
  resetKey,
  render,
}: {
  title: string;
  resetKey: string;
  render: (attemptKey: string) => ReactNode;
}) {
  const instanceId = useId();
  const [attempt, setAttempt] = useState(0);
  const attemptKey = `${instanceId}::${resetKey}::${attempt}`;
  return (
    <ChunkErrorBoundary
      variant="pane"
      title={title}
      resetKey={attemptKey}
      onRetry={() => setAttempt((n) => n + 1)}
    >
      <Suspense fallback={<div className="empty-state">Loading {title}…</div>}>
        {render(attemptKey)}
      </Suspense>
    </ChunkErrorBoundary>
  );
}

interface PreviewBodyRouterProps {
  loading: boolean;
  error: string | null;
  target: PreviewTarget | null;
  session: SessionSummary | null | undefined;
  viewKey: string | null;
  viewerRef: RefObject<HTMLDivElement | null>;
  initialScrollTop: number;
  scrollToLineReq: { line: number; seq: number } | null | undefined;
  onScrollToLineConsumed?: (seq: number) => void;
  editing: boolean;
  draftContent: string;
  fileContent: string;
  fileRelPath: string;
  fileSize: number;
  absLocalPath: string | null;
  mediaKind: MediaPreviewKind | null;
  rawFileUrl: string | null;
  mediaLoadErr: boolean;
  isHtml: boolean;
  isMarkdown: boolean;
  isJson: boolean;
  isCsv: boolean;
  htmlMode: "rendered" | "source";
  markdownMode: "rendered" | "source";
  jsonMode: "tree" | "source";
  csvMode: "table" | "source";
  diffMode: "unified" | "split";
  lineChanges: GitFileLineChangesResponse | null;
  selStart: number | null;
  selEnd: number | null;
  onMediaError: () => void;
  onImageLightbox: (src: string, alt: string) => void;
  onViewerScroll: () => void;
  onScrollChange: (scrollTop: number) => void;
  onDraftTextChange: (nextText: string) => void;
  onSaveFile: () => void;
  onTextSelection: (start: number | null, end: number | null) => void;
  onLineClick: (lineNum: number, shiftKey: boolean) => void;
  onDocumentContextMenu: (ctx: CodeMirrorSelectionContext) => void;
  onDiffContextMenu: (ctx: DiffSelectionContext) => void;
  onMarkdownContextMenu: (x: number, y: number, selectedText: string) => void;
  onOpenFileLink?: (relPath: string, opts?: { startLine?: number; endLine?: number }) => void;
  onShowToast?: (msg: string) => void;
}

export function PreviewBodyRouter({
  loading,
  error,
  target,
  session,
  viewKey,
  viewerRef,
  initialScrollTop,
  scrollToLineReq,
  onScrollToLineConsumed,
  editing,
  draftContent,
  fileContent,
  fileRelPath,
  fileSize,
  absLocalPath,
  mediaKind,
  rawFileUrl,
  mediaLoadErr,
  isHtml,
  isMarkdown,
  isJson,
  isCsv,
  htmlMode,
  markdownMode,
  jsonMode,
  csvMode,
  diffMode,
  lineChanges,
  selStart,
  selEnd,
  onMediaError,
  onImageLightbox,
  onViewerScroll,
  onScrollChange,
  onDraftTextChange,
  onSaveFile,
  onTextSelection,
  onLineClick,
  onDocumentContextMenu,
  onDiffContextMenu,
  onMarkdownContextMenu,
  onOpenFileLink,
  onShowToast,
}: PreviewBodyRouterProps) {
  if (loading) {
    return <div className="empty-state">Loading preview…</div>;
  }
  if (error) {
    return (
      <div className="empty-state">
        <div className="error-banner">{error}</div>
      </div>
    );
  }
  if (!target) {
    return (
      <div className="empty-state">
        <FileCode2 size={22} />
        <div>No file open</div>
      </div>
    );
  }

  let body: React.ReactNode;
  if (target.kind === "file") {
    if (!editing && mediaKind && rawFileUrl && !mediaLoadErr) {
      body = (
        <MediaPreview
          kind={mediaKind}
          rawUrl={rawFileUrl}
          relPath={fileRelPath}
          fileSize={fileSize}
          onOpenExternally={
            absLocalPath ? () => openOwnedPath(session?.node.kind, absLocalPath) : undefined
          }
          onImageLightbox={onImageLightbox}
          onImageError={onMediaError}
        />
      );
    } else if (!editing && target.data.is_binary) {
      body = (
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
      );
    } else if (!editing && isHtml && session && htmlMode === "rendered") {
      body = (
        <LazyViewerSlot
          title="HTML preview"
          resetKey={`${viewKey ?? "html"}::html`}
          render={(attempt) => {
            const HtmlGallery = lazyHtmlGallery.getComponent(attempt);
            return (
              <HtmlGallery
                key={`${session.id}:${fileRelPath}`}
                sessionId={session.id}
                path={fileRelPath}
                content={fileContent}
              />
            );
          }}
        />
      );
    } else if (!editing && isMarkdown && markdownMode === "rendered") {
      body = (
        <LazyViewerSlot
          title="markdown viewer"
          resetKey={`${viewKey ?? "md"}::md`}
          render={(attempt) => {
            const MarkdownPreviewBody = lazyMarkdownBody.getComponent(attempt);
            return (
              <MarkdownPreviewBody
                viewKey={viewKey}
                fileContent={fileContent}
                fileRelPath={fileRelPath}
                session={session}
                loading={loading}
                editing={editing}
                initialScrollTop={initialScrollTop}
                viewerRef={viewerRef}
                onScroll={onViewerScroll}
                onOpenFileLink={onOpenFileLink}
                onImageLightbox={onImageLightbox}
                onContextMenu={onMarkdownContextMenu}
                onShowToast={onShowToast}
              />
            );
          }}
        />
      );
    } else if (!editing && isJson && jsonMode === "tree") {
      body = (
        <div
          key={`${viewKey ?? "empty"}::json`}
          ref={viewerRef}
          className="code-viewer json-tree-scroll"
          onScroll={onViewerScroll}
        >
          <LazyViewerSlot
            title="JSON viewer"
            resetKey={`${viewKey ?? "json"}::json`}
            render={(attempt) => {
              const JsonTreeView = lazyJsonTree.getComponent(attempt);
              return <JsonTreeView content={fileContent} />;
            }}
          />
        </div>
      );
    } else if (!editing && isCsv && csvMode === "table") {
      body = (
        <div
          key={`${viewKey ?? "empty"}::csv`}
          ref={viewerRef}
          className="code-viewer csv-viewer-scroll"
          onScroll={onViewerScroll}
        >
          <LazyViewerSlot
            title="table viewer"
            resetKey={`${viewKey ?? "csv"}::csv`}
            render={(attempt) => {
              const CsvTableView = lazyCsvTable.getComponent(attempt);
              return (
                <CsvTableView
                  content={fileContent}
                  delimiter={fileRelPath.toLowerCase().endsWith(".tsv") ? "\t" : ","}
                />
              );
            }}
          />
        </div>
      );
    } else {
      body = (
        <LazyViewerSlot
          title="code editor"
          resetKey={`${viewKey ?? "doc"}::cm`}
          render={(attempt) => {
            const CodeMirrorDocumentView = lazyCodeMirrorDoc.getComponent(attempt);
            return (
              <CodeMirrorDocumentView
                relPath={fileRelPath}
                value={editing ? draftContent : fileContent}
                editable={editing}
                lineChanges={lineChanges}
                selStart={selStart}
                selEnd={selEnd}
                scrollToLineReq={scrollToLineReq}
                onScrollToLineConsumed={onScrollToLineConsumed}
                initialScrollTop={initialScrollTop}
                onChange={onDraftTextChange}
                onSave={onSaveFile}
                onTextSelection={onTextSelection}
                onLineClick={onLineClick}
                onScrollChange={onScrollChange}
                onContextMenuSelection={onDocumentContextMenu}
              />
            );
          }}
        />
      );
    }
  } else if (target.kind === "history") {
    body = (
      <LazyViewerSlot
        title="session history viewer"
        resetKey={`${viewKey ?? "hist"}::cm`}
        render={(attempt) => {
          const CodeMirrorDocumentView = lazyCodeMirrorDoc.getComponent(attempt);
          return (
            <CodeMirrorDocumentView
              relPath={`${target.data.session_id}.log`}
              value={target.data.content}
              editable={false}
              lineChanges={null}
              selStart={selStart}
              selEnd={selEnd}
              scrollToLineReq={scrollToLineReq}
              onScrollToLineConsumed={onScrollToLineConsumed}
              initialScrollTop={initialScrollTop}
              onChange={() => {}}
              onSave={() => {}}
              onTextSelection={onTextSelection}
              onLineClick={onLineClick}
              onScrollChange={onScrollChange}
              onContextMenuSelection={onDocumentContextMenu}
            />
          );
        }}
      />
    );
  } else {
    const structuredDiff = target.structured ?? null;
    if (structuredDiff && structuredDiff.files.length > 0) {
      body = (
        <div
          key={`${viewKey ?? "empty-diff"}::cm::${diffMode}`}
          ref={viewerRef}
          className="code-viewer cm-diff-scroll"
          onScroll={onViewerScroll}
        >
          <LazyViewerSlot
            title="diff viewer"
            resetKey={`${viewKey ?? "diff"}::${diffMode}`}
            render={(attempt) => {
              const CodeMirrorDiffView = lazyCodeMirrorDiff.getComponent(attempt);
              return (
                <CodeMirrorDiffView
                  structured={structuredDiff}
                  mode={diffMode}
                  onOpenFile={(relPath) => onOpenFileLink?.(relPath)}
                  onContextMenuSelection={onDiffContextMenu}
                />
              );
            }}
          />
        </div>
      );
    } else if (target.data.diff.trim().length > 0) {
      body = (
        <div key={viewKey ?? "empty-diff"} style={{ display: "flex", flexDirection: "column", flex: 1, minHeight: 0 }}>
          <div className="diff-fallback-notice" data-testid="diff-text-fallback-notice">
            Structured diff unavailable — displaying unified plain-text patch.
          </div>
          <pre
            ref={viewerRef as RefObject<HTMLPreElement | null>}
            className="code-viewer diff-viewer"
            onScroll={onViewerScroll}
          >
            {target.data.diff}
          </pre>
        </div>
      );
    } else {
      body = (
        <div className="empty-state">
          <GitCompareArrows size={24} />
          <div>No {target.data.staged ? "staged" : "unstaged"} diff for this selection.</div>
        </div>
      );
    }
  }

  return <>{body}</>;
}
