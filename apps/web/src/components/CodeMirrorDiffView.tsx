import { syntaxHighlighting } from "@codemirror/language";
import { MergeView, unifiedMergeView } from "@codemirror/merge";
import { Compartment, EditorState, type Extension } from "@codemirror/state";
import { oneDarkHighlightStyle } from "@codemirror/theme-one-dark";
import { EditorView, highlightSpecialChars, lineNumbers } from "@codemirror/view";
import { ChevronDown, ChevronRight, ExternalLink, GitCommitHorizontal } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type {
  GitFileDiffEntry,
  GitFileStatusKind,
  GitStructuredDiffResponse,
} from "../generated";
import { languageFenceName, loadLanguageExtension } from "../utils/cmLanguages";
import { FileTypeIcon } from "./icons/FileTypeIcon";

export interface DiffSelectionContext {
  x: number;
  y: number;
  workspacePath: string;
  startLine: number | null;
  endLine: number | null;
  selectedText: string;
  langHint: string;
}

interface CodeMirrorDiffViewProps {
  structured: GitStructuredDiffResponse;
  mode: "unified" | "split";
  onOpenFile?: (relPath: string) => void;
  onContextMenuSelection?: (ctx: DiffSelectionContext) => void;
}

function statusBadgeMeta(status: GitFileStatusKind): { char: string; cls: string } {
  switch (status) {
    case "added":
      return { char: "A", cls: "git-badge-add" };
    case "deleted":
      return { char: "D", cls: "git-badge-del" };
    case "renamed":
      return { char: "R", cls: "git-badge-mod" };
    case "untracked":
      return { char: "?", cls: "git-badge-new" };
    case "conflicted":
      return { char: "U", cls: "git-badge-del" };
    default:
      return { char: "M", cls: "git-badge-mod" };
  }
}

const SHARED_DIFF_THEME = EditorView.theme(
  {
    "&": {
      fontSize: "12.5px",
      fontFamily: "var(--font-mono)",
      backgroundColor: "var(--bg-canvas)",
      color: "var(--text-primary)",
    },
    ".cm-scroller": {
      fontFamily: "var(--font-mono)",
      overflow: "auto",
      backgroundColor: "var(--bg-canvas)",
    },
    ".cm-gutters": {
      backgroundColor: "var(--bg-chrome)",
      borderRight: "1px solid var(--border-hairline)",
      color: "var(--text-muted)",
    },
    ".cm-gutterElement": {
      color: "var(--text-muted)",
    },
    ".cm-activeLineGutter": {
      backgroundColor: "var(--bg-elevated)",
      color: "var(--text-primary)",
    },
    ".cm-content": {
      padding: "4px 0",
      caretColor: "var(--accent)",
    },
    ".cm-cursor, .cm-dropCursor": {
      borderLeftColor: "var(--accent)",
    },
    "&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, .cm-selectionBackground, .cm-content ::selection":
      {
        backgroundColor: "rgba(218, 160, 109, 0.22)",
      },
    "&.cm-merge-b .cm-changedText, .cm-changedLine .cm-changedText": {
      backgroundColor: "rgba(126, 200, 143, 0.22)",
      backgroundImage: "none",
      textDecoration: "none",
      borderRadius: "2px",
    },
    "&.cm-merge-a .cm-changedText, .cm-deletedChunk .cm-deletedText, .cm-deletedChunk del, .cm-deletedChunk .cm-changedText":
      {
        backgroundColor: "rgba(224, 108, 108, 0.22)",
        backgroundImage: "none",
        textDecoration: "none",
        borderRadius: "2px",
      },
    ".cm-changedLine": {
      backgroundColor: "rgba(126, 200, 143, 0.08)",
    },
    ".cm-deletedChunk": {
      backgroundColor: "rgba(224, 108, 108, 0.08)",
    },
  },
  { dark: true },
);

function FileDiffSection({
  entry,
  repoRelPath,
  mode,
  defaultOpen,
  onOpenFile,
  onContextMenuSelection,
}: {
  entry: GitFileDiffEntry;
  repoRelPath: string;
  mode: "unified" | "split";
  defaultOpen: boolean;
  onOpenFile?: (relPath: string) => void;
  onContextMenuSelection?: (ctx: DiffSelectionContext) => void;
}) {
  const [open, setOpen] = useState(defaultOpen);
  const hostRef = useRef<HTMLDivElement | null>(null);
  const mergeRef = useRef<MergeView | null>(null);
  const unifiedRef = useRef<EditorView | null>(null);
  const badge = statusBadgeMeta(entry.status);
  const workspacePath =
    repoRelPath === "." ? entry.path : `${repoRelPath}/${entry.path}`;

  useEffect(() => {
    const parent = hostRef.current;
    if (!parent || !open || entry.is_binary) return;
    parent.innerHTML = "";
    let cancelled = false;
    const langComp = new Compartment();

    const baseExts: Extension[] = [
      lineNumbers(),
      highlightSpecialChars(),
      EditorState.readOnly.of(true),
      EditorView.editable.of(false),
      syntaxHighlighting(oneDarkHighlightStyle),
      SHARED_DIFF_THEME,
      langComp.of([]),
    ];

    if (mode === "split") {
      const mv = new MergeView({
        parent,
        a: {
          doc: entry.old_content,
          extensions: baseExts,
        },
        b: {
          doc: entry.new_content,
          extensions: baseExts,
        },
        highlightChanges: true,
        gutter: true,
        collapseUnchanged: { margin: 3, minSize: 4 },
      });
      mergeRef.current = mv;
      void loadLanguageExtension(entry.path).then((ext) => {
        if (cancelled || !ext) return;
        mv.a.dispatch({ effects: langComp.reconfigure(ext) });
        mv.b.dispatch({ effects: langComp.reconfigure(ext) });
      });
      return () => {
        cancelled = true;
        mergeRef.current = null;
        mv.destroy();
      };
    }

    const view = new EditorView({
      parent,
      state: EditorState.create({
        doc: entry.new_content,
        extensions: [
          ...baseExts,
          unifiedMergeView({
            original: entry.old_content,
            highlightChanges: true,
            gutter: true,
            mergeControls: false,
            syntaxHighlightDeletions: true,
            collapseUnchanged: { margin: 3, minSize: 4 },
          }),
        ],
      }),
    });
    unifiedRef.current = view;
    void loadLanguageExtension(entry.path).then((ext) => {
      if (cancelled || !ext) return;
      view.dispatch({ effects: langComp.reconfigure(ext) });
    });
    return () => {
      cancelled = true;
      unifiedRef.current = null;
      view.destroy();
    };
  }, [entry.path, entry.old_content, entry.new_content, entry.is_binary, mode, open]);

  const handleDiffContextMenu = (e: React.MouseEvent<HTMLDivElement>) => {
    if (!onContextMenuSelection) return;
    e.preventDefault();
    e.stopPropagation();

    const mv = mergeRef.current;
    const uv = unifiedRef.current;
    let targetView: EditorView | null = uv;
    if (mv) {
      const targetNode = e.target as Node | null;
      targetView = targetNode && mv.a.dom.contains(targetNode) ? mv.a : mv.b;
    }

    let startLine: number | null = null;
    let endLine: number | null = null;
    let selectedText = "";
    if (targetView) {
      const sel = targetView.state.selection.main;
      if (sel.from !== sel.to) {
        startLine = targetView.state.doc.lineAt(sel.from).number;
        endLine = targetView.state.doc.lineAt(Math.max(sel.from, sel.to - 1)).number;
        selectedText = targetView.state.doc.sliceString(sel.from, sel.to);
      } else {
        const pos = targetView.posAtCoords({ x: e.clientX, y: e.clientY });
        if (pos !== null) {
          const ln = targetView.state.doc.lineAt(pos).number;
          startLine = ln;
          endLine = ln;
        }
      }
    }

    onContextMenuSelection({
      x: e.clientX,
      y: e.clientY,
      workspacePath,
      startLine,
      endLine,
      selectedText,
      langHint: languageFenceName(entry.path),
    });
  };

  return (
    <div
      className="cm-diff-file"
      data-diff-file={entry.path}
      data-diff-mode={mode}
    >
      <div
        className="cm-diff-file-head"
        onClick={() => setOpen((v) => !v)}
        role="button"
        tabIndex={0}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            setOpen((v) => !v);
          }
        }}
      >
        <div className="cm-diff-file-left">
          {open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
          <span className={`git-badge ${badge.cls}`}>{badge.char}</span>
          <FileTypeIcon path={entry.path} size={13} />
          <span className="cm-diff-file-path" title={workspacePath}>
            {entry.old_path ? `${entry.old_path} → ${entry.path}` : entry.path}
          </span>
          {entry.truncated && <span className="tag tag-accent">truncated</span>}
        </div>
        <div className="cm-diff-file-right">
          <span className="cm-diff-stats">
            {entry.additions > 0 && <span className="cm-diff-add">+{entry.additions}</span>}
            {entry.deletions > 0 && <span className="cm-diff-del">-{entry.deletions}</span>}
          </span>
          {onOpenFile && entry.status !== "deleted" && (
            <button
              type="button"
              className="icon-btn"
              onClick={(e) => {
                e.stopPropagation();
                onOpenFile(workspacePath);
              }}
              title={`Open ${workspacePath}`}
              aria-label={`Open ${entry.path}`}
            >
              <ExternalLink size={11} />
            </button>
          )}
        </div>
      </div>

      {open &&
        (entry.is_binary ? (
          <div className="cm-diff-binary-note">Binary file changed</div>
        ) : (
          <div
            ref={hostRef}
            className="cm-diff-merge-host"
            onContextMenu={handleDiffContextMenu}
          />
        ))}
    </div>
  );
}

export function CodeMirrorDiffView({
  structured,
  mode,
  onOpenFile,
  onContextMenuSelection,
}: CodeMirrorDiffViewProps) {
  const totalAdd = structured.files.reduce((sum, f) => sum + f.additions, 0);
  const totalDel = structured.files.reduce((sum, f) => sum + f.deletions, 0);

  return (
    <div className="cm-diff-container" data-testid="cm-diff-viewer" data-diff-mode={mode}>
      {structured.commit && (
        <div className="cm-diff-commit-banner">
          <div className="cm-diff-commit-title">
            <GitCommitHorizontal size={13} color="var(--accent)" />
            <span className="commit-hash">{structured.commit.slice(0, 7)}</span>
            <span className="tree-name">{structured.commit_subject ?? "Commit changes"}</span>
          </div>
          <div className="cm-diff-commit-meta">
            {structured.commit_author && <span>{structured.commit_author}</span>}
            {structured.commit_date && <span>· {structured.commit_date}</span>}
            <span>
              · {structured.files.length} {structured.files.length === 1 ? "file" : "files"}
            </span>
            <span className="cm-diff-stats">
              <span className="cm-diff-add">+{totalAdd}</span>
              <span className="cm-diff-del">-{totalDel}</span>
            </span>
          </div>
        </div>
      )}

      {structured.files.map((entry, idx) => (
        <FileDiffSection
          key={`${entry.path}::${entry.old_path ?? ""}`}
          entry={entry}
          repoRelPath={structured.repo_rel_path}
          mode={mode}
          defaultOpen={idx < 8 || structured.files.length <= 12}
          onOpenFile={onOpenFile}
          onContextMenuSelection={onContextMenuSelection}
        />
      ))}

      {structured.truncated_files && (
        <div className="git-muted-note" style={{ padding: "8px 12px" }}>
          Showing first {structured.files.length} changed files. Select individual files in Git for more.
        </div>
      )}
    </div>
  );
}
