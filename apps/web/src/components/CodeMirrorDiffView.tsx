import { MergeView, unifiedMergeView } from "@codemirror/merge";
import { EditorState, type Extension } from "@codemirror/state";
import { oneDark } from "@codemirror/theme-one-dark";
import { EditorView, highlightSpecialChars, lineNumbers } from "@codemirror/view";
import { ChevronDown, ChevronRight, ExternalLink, GitCommitHorizontal } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type {
  GitFileDiffEntry,
  GitFileStatusKind,
  GitStructuredDiffResponse,
} from "../generated";
import { languageExtensionFor } from "../utils/cmLanguages";

interface CodeMirrorDiffViewProps {
  structured: GitStructuredDiffResponse;
  mode: "unified" | "split";
  onOpenFile?: (relPath: string) => void;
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

const SHARED_DIFF_THEME = EditorView.theme({
  "&": {
    fontSize: "12.5px",
    fontFamily: "var(--font-mono)",
    backgroundColor: "var(--bg-canvas)",
  },
  ".cm-scroller": {
    fontFamily: "var(--font-mono)",
    overflow: "auto",
  },
  ".cm-gutters": {
    backgroundColor: "var(--bg-chrome)",
    borderRight: "1px solid var(--border-hairline)",
    color: "var(--text-muted)",
  },
  ".cm-content": {
    padding: "4px 0",
  },
});

function FileDiffSection({
  entry,
  repoRelPath,
  mode,
  defaultOpen,
  onOpenFile,
}: {
  entry: GitFileDiffEntry;
  repoRelPath: string;
  mode: "unified" | "split";
  defaultOpen: boolean;
  onOpenFile?: (relPath: string) => void;
}) {
  const [open, setOpen] = useState(defaultOpen);
  const hostRef = useRef<HTMLDivElement | null>(null);
  const badge = statusBadgeMeta(entry.status);
  const workspacePath =
    repoRelPath === "." ? entry.path : `${repoRelPath}/${entry.path}`;

  useEffect(() => {
    const parent = hostRef.current;
    if (!parent || !open || entry.is_binary) return;
    parent.innerHTML = "";

    const baseExts: Extension[] = [
      lineNumbers(),
      highlightSpecialChars(),
      EditorState.readOnly.of(true),
      EditorView.editable.of(false),
      oneDark,
      SHARED_DIFF_THEME,
    ];
    const lang = languageExtensionFor(entry.path);
    if (lang) baseExts.push(lang);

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
      return () => {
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
    return () => {
      view.destroy();
    };
  }, [entry.path, entry.old_content, entry.new_content, entry.is_binary, mode, open]);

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
          <div ref={hostRef} className="cm-diff-merge-host" />
        ))}
    </div>
  );
}

export function CodeMirrorDiffView({
  structured,
  mode,
  onOpenFile,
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
