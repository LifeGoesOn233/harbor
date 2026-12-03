import hljs from "highlight.js";
import { Check, Copy, FileCode2, GitCompareArrows, Send, X } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import type { FsReadResponse, GitDiffResponse } from "../generated";

export type PreviewTarget =
  | { kind: "file"; data: FsReadResponse }
  | { kind: "diff"; data: GitDiffResponse };

interface PreviewStageProps {
  target: PreviewTarget | null;
  loading: boolean;
  error: string | null;
  hasActiveSession: boolean;
  onToggleDiffStaged: (staged: boolean) => void;
  onSendToTui: (text: string) => void;
  onClose: () => void;
}

const INITIAL_PREVIEW_LINES = 1000;
const PREVIEW_LINE_STEP = 1000;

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
      line.startsWith("deleted file mode")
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

export function PreviewStage({
  target,
  loading,
  error,
  hasActiveSession,
  onToggleDiffStaged,
  onSendToTui,
  onClose,
}: PreviewStageProps) {
  const [copied, setCopied] = useState(false);
  const [sent, setSent] = useState(false);
  const [selStart, setSelStart] = useState<number | null>(null);
  const [selEnd, setSelEnd] = useState<number | null>(null);
  const [visibleLines, setVisibleLines] = useState(INITIAL_PREVIEW_LINES);

  useEffect(() => {
    setSelStart(null);
    setSelEnd(null);
    setVisibleLines(INITIAL_PREVIEW_LINES);
  }, [target]);

  const highlightedFileLines = useMemo(() => {
    if (!target || target.kind !== "file" || target.data.is_binary) return [];
    return highlightLines(target.data.content, target.data.rel_path);
  }, [target]);

  const diffRows = useMemo(() => {
    if (!target || target.kind !== "diff") return [];
    return parseUnifiedDiff(target.data.diff);
  }, [target]);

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
      setSelEnd(lineNum);
    } else if (selStart === lineNum && selEnd === null) {
      setSelStart(null);
      setSelEnd(null);
    } else {
      setSelStart(lineNum);
      setSelEnd(null);
    }
  };

  const rangeMin = selStart !== null ? Math.min(selStart, selEnd ?? selStart) : null;
  const rangeMax = selStart !== null ? Math.max(selStart, selEnd ?? selStart) : null;

  const visibleFileLines = highlightedFileLines.slice(0, visibleLines);
  const hasMoreFileLines = highlightedFileLines.length > visibleLines;
  const visibleDiffRows = diffRows.slice(0, visibleLines);
  const hasMoreDiffRows = diffRows.length > visibleLines;

  return (
    <section className="pane pane-preview" aria-label="Preview Stage">
      <div className="preview-toolbar">
        <div style={{ display: "flex", alignItems: "center", gap: 7, minWidth: 0 }}>
          {target?.kind === "diff" ? (
            <GitCompareArrows size={14} color="var(--status-warn)" />
          ) : (
            <FileCode2 size={14} color="var(--accent)" />
          )}
          <span className="preview-filepath" title={refString || "Preview"}>
            {target?.kind === "file"
              ? target.data.rel_path
              : target?.kind === "diff"
                ? `${target.data.repo_rel_path}${target.data.file_path ? ` / ${target.data.file_path}` : " (all changes)"}`
                : "Preview"}
          </span>
          {target?.kind === "file" && (
            <span className="tag">{(target.data.size / 1024).toFixed(1)} KB</span>
          )}
          {target?.kind === "file" && target.data.truncated && (
            <span className="tag tag-accent">truncated</span>
          )}
        </div>

        <div style={{ display: "flex", alignItems: "center", gap: 4, flexShrink: 0 }}>
          {target?.kind === "diff" && (
            <div className="mini-toggle">
              <button
                className={`mini-toggle-btn ${!target.data.staged ? "active" : ""}`}
                onClick={() => onToggleDiffStaged(false)}
              >
                Unstaged
              </button>
              <button
                className={`mini-toggle-btn ${target.data.staged ? "active" : ""}`}
                onClick={() => onToggleDiffStaged(true)}
              >
                Staged
              </button>
            </div>
          )}

          {target && hasActiveSession && (
            <button
              className="icon-btn accent-action"
              onClick={handleSendRef}
              title={`Paste ${refString} directly into active TUI session`}
            >
              {sent ? <Check size={12} /> : <Send size={12} />}
              {sent ? "Sent" : "To TUI"}
            </button>
          )}

          {target && (
            <button
              className="icon-btn"
              onClick={handleCopyRef}
              aria-label={`Copy ${refString}`}
              title={`Copy ${refString}`}
            >
              {copied ? <Check size={12} color="var(--status-ok)" /> : <Copy size={12} />}
            </button>
          )}

          <button
            className="icon-btn"
            onClick={onClose}
            aria-label="Close Preview"
            title="Collapse Preview (Cmd/Ctrl+E)"
          >
            <X size={14} />
          </button>
        </div>
      </div>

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
        target.data.is_binary ? (
          <div className="empty-state">
            <div>Binary file ({target.data.size} bytes)</div>
          </div>
        ) : (
          <div className="code-viewer">
            {visibleFileLines.map((htmlLine, idx) => {
              const lineNum = idx + 1;
              const selected =
                rangeMin !== null && rangeMax !== null && lineNum >= rangeMin && lineNum <= rangeMax;
              return (
                <div
                  key={idx}
                  className={`code-line ${selected ? "selected" : ""}`}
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
                    onClick={() => setVisibleLines((n) => n + PREVIEW_LINE_STEP)}
                  >
                    Show +{PREVIEW_LINE_STEP.toLocaleString()}
                  </button>
                  <button
                    className="btn-ghost"
                    style={{ padding: "3px 8px", fontSize: 11.5 }}
                    onClick={() => setVisibleLines(highlightedFileLines.length)}
                  >
                    Show all
                  </button>
                </div>
              </div>
            )}
          </div>
        )
      ) : diffRows.length === 0 ? (
        <div className="empty-state">
          <GitCompareArrows size={24} />
          <div>No {target.data.staged ? "staged" : "unstaged"} diff for this selection.</div>
        </div>
      ) : (
        <div className="code-viewer diff-viewer">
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
                  onClick={() => setVisibleLines((n) => n + PREVIEW_LINE_STEP)}
                >
                  Show +{PREVIEW_LINE_STEP.toLocaleString()}
                </button>
                <button
                  className="btn-ghost"
                  style={{ padding: "3px 8px", fontSize: 11.5 }}
                  onClick={() => setVisibleLines(diffRows.length)}
                >
                  Show all
                </button>
              </div>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
