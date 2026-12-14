import { Check, Copy, MessageSquarePlus, Pencil, Save, Send } from "lucide-react";
import type { PreviewViewMeta } from "../../utils/previewState";
import type { PreviewTarget } from "./types";

interface PreviewHeaderActionsProps {
  target: PreviewTarget | null;
  hasMediaPreview: boolean;
  isMarkdown: boolean;
  isHtml: boolean;
  isJson: boolean;
  isCsv: boolean;
  isSvg: boolean;
  canToggleSvgSource: boolean;
  canEditFile: boolean;
  canAnnotate: boolean;
  hasActiveSession: boolean;
  editing: boolean;
  saving: boolean;
  fileContent: string;
  draftContent: string;
  markdownMode: "rendered" | "source";
  htmlMode: "rendered" | "source";
  jsonMode: "tree" | "source";
  csvMode: "table" | "source";
  svgMode: "rendered" | "source";
  diffMode: "unified" | "split";
  hasStructuredDiff: boolean;
  isTextFallbackDiff: boolean;
  annotating: boolean;
  sent: boolean;
  copied: boolean;
  refString: string;
  onUpdateViewMeta: (patch: Partial<PreviewViewMeta>) => void;
  onToggleDiffStaged: (staged: boolean) => void;
  onStartEdit: () => void;
  onSaveEdit: () => void;
  onCancelEdit: () => void;
  onToggleAnnotate: () => void;
  onSendRef: () => void;
  onCopyRef: () => void;
}

export function PreviewHeaderActions({
  target,
  hasMediaPreview,
  isMarkdown,
  isHtml,
  isJson,
  isCsv,
  isSvg,
  canToggleSvgSource,
  canEditFile,
  canAnnotate,
  hasActiveSession,
  editing,
  saving,
  fileContent,
  draftContent,
  markdownMode,
  htmlMode,
  jsonMode,
  csvMode,
  svgMode,
  diffMode,
  hasStructuredDiff,
  isTextFallbackDiff,
  annotating,
  sent,
  copied,
  refString,
  onUpdateViewMeta,
  onToggleDiffStaged,
  onStartEdit,
  onSaveEdit,
  onCancelEdit,
  onToggleAnnotate,
  onSendRef,
  onCopyRef,
}: PreviewHeaderActionsProps) {
  const renderedModeKey = isHtml ? "htmlView" : "markdownView";
  const renderedMode = isHtml ? htmlMode : markdownMode;

  return (
    <>
      {target?.kind === "file" && target.data.truncated && !hasMediaPreview && (
        <span className="tag tag-accent" style={{ flexShrink: 0 }}>
          truncated
        </span>
      )}
      {target?.kind === "history" && (
        <>
          <span className="tag" style={{ flexShrink: 0 }}>
            {target.data.total_lines} lines
          </span>
          {target.data.truncated && (
            <span className="tag tag-accent" style={{ flexShrink: 0 }}>
              truncated
            </span>
          )}
        </>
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
              aria-pressed={renderedMode === mode}
              className={`mini-toggle-btn ${renderedMode === mode ? "active" : ""}`}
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

      {isSvg && !editing && canToggleSvgSource && (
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

      {target?.kind === "diff" && hasStructuredDiff && (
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

      {isTextFallbackDiff && (
        <span
          className="tag"
          data-testid="diff-text-fallback-badge"
          title="Structured diff is unavailable; showing plain-text unified patch"
        >
          Unified · plain text
        </span>
      )}

      {canEditFile && !editing && (
        <button
          type="button"
          className="icon-btn"
          onClick={onStartEdit}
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
            onClick={onSaveEdit}
            title="Save file changes (Ctrl/Cmd+S)"
          >
            <Save size={12} />
            {saving ? "Saving…" : "Save"}
          </button>
          <button
            type="button"
            className="icon-btn"
            disabled={saving}
            onClick={onCancelEdit}
            title="Discard changes and exit editor"
          >
            Cancel
          </button>
        </>
      )}

      {canAnnotate && !editing && (
        <button
          type="button"
          className={`icon-btn ${annotating ? "active" : ""}`}
          onClick={onToggleAnnotate}
          aria-pressed={annotating}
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
          onClick={onSendRef}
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
          onClick={onCopyRef}
          aria-label={`Copy ${refString}`}
          title={`Copy ${refString}`}
        >
          {copied ? <Check size={12} color="var(--status-ok)" /> : <Copy size={12} />}
        </button>
      )}
    </>
  );
}
