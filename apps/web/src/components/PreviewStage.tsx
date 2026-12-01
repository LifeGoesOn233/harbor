import { Check, Copy, FileCode2, X } from "lucide-react";
import { useState } from "react";
import type { FsReadResponse } from "../generated";

interface PreviewStageProps {
  file: FsReadResponse | null;
  loading: boolean;
  error: string | null;
  onClose: () => void;
}

export function PreviewStage({ file, loading, error, onClose }: PreviewStageProps) {
  const [copied, setCopied] = useState(false);

  const handleCopyRef = async () => {
    if (!file) return;
    try {
      await navigator.clipboard.writeText(`@${file.rel_path}`);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    } catch {
      // ignore clipboard errors in restricted environments
    }
  };

  return (
    <section className="pane pane-preview" aria-label="Preview Stage">
      <div className="preview-toolbar">
        <div style={{ display: "flex", alignItems: "center", gap: 7, minWidth: 0 }}>
          <FileCode2 size={14} color="var(--accent)" />
          <span className="preview-filepath" title={file?.rel_path ?? "Preview"}>
            {file ? file.rel_path : "Preview"}
          </span>
          {file && <span className="tag">{(file.size / 1024).toFixed(1)} KB</span>}
          {file?.truncated && <span className="tag tag-accent">truncated</span>}
        </div>
        <div style={{ display: "flex", alignItems: "center", gap: 4 }}>
          {file && (
            <button
              className="icon-btn"
              onClick={handleCopyRef}
              title="Copy @path reference for TUI agent"
            >
              {copied ? <Check size={13} color="var(--status-ok)" /> : <Copy size={13} />}
              {copied ? "Copied" : "@ref"}
            </button>
          )}
          <button className="icon-btn" onClick={onClose} title="Collapse Preview (Cmd/Ctrl+E)">
            <X size={14} />
          </button>
        </div>
      </div>

      {loading ? (
        <div className="empty-state">Loading file preview…</div>
      ) : error ? (
        <div className="empty-state">
          <div className="error-banner">{error}</div>
        </div>
      ) : !file ? (
        <div className="empty-state">
          <FileCode2 size={24} />
          <div>Click any file in the Right Sidebar to preview it here.</div>
          <div style={{ fontSize: 11.5 }}>
            Press <span className="kbd">⌘E</span> / <span className="kbd">Ctrl+E</span> anytime to
            collapse or expand this panel.
          </div>
        </div>
      ) : file.is_binary ? (
        <div className="empty-state">
          <div>Binary file preview ({file.size} bytes)</div>
          <div style={{ fontSize: 11.5 }}>Rich media preview lands in Phase 3.</div>
        </div>
      ) : (
        <div className="code-viewer">
          {file.content.split("\n").map((line, idx) => (
            <div key={idx} className="code-line">
              <span className="code-ln">{idx + 1}</span>
              <span className="code-text">{line.length > 0 ? line : " "}</span>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}
