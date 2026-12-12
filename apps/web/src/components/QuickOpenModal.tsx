import { Search } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { harborApi } from "../api/client";
import type { FsSearchMatch, SessionSummary } from "../generated";

export type QuickOpenMode = "files" | "text";

import { formatShortcut } from "../utils/shortcuts";
import { FileTypeIcon } from "./icons/FileTypeIcon";

interface QuickOpenModalProps {
  open: boolean;
  initialMode: QuickOpenMode;
  session: SessionSummary | null;
  onClose: () => void;
  onSelectFile: (relPath: string, lineNumber?: number) => void;
}

export function QuickOpenModal({
  open,
  initialMode,
  session,
  onClose,
  onSelectFile,
}: QuickOpenModalProps) {
  const [mode, setMode] = useState<QuickOpenMode>(initialMode);
  const [query, setQuery] = useState("");
  const [caseSensitive, setCaseSensitive] = useState(false);
  const [regex, setRegex] = useState(false);
  const [files, setFiles] = useState<string[]>([]);
  const [matches, setMatches] = useState<FsSearchMatch[]>([]);
  const [truncated, setTruncated] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [cursor, setCursor] = useState(0);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const reqSeqRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    if (!open) return;
    setMode(initialMode);
    setQuery("");
    setCursor(0);
    setError(null);
    window.setTimeout(() => inputRef.current?.focus(), 0);
  }, [open, initialMode]);

  useEffect(() => {
    abortRef.current?.abort();
    abortRef.current = null;
    const seq = ++reqSeqRef.current;

    if (!open || !session) {
      setLoading(false);
      return;
    }
    if (!session.capabilities.fs_search) {
      setFiles([]);
      setMatches([]);
      setTruncated(false);
      setLoading(false);
      setError("Workspace-wide search is not supported for this session.");
      return;
    }

    const delay = mode === "files" && query.trim().length === 0 ? 0 : 120;
    const timer = window.setTimeout(() => {
      if (mode === "text" && query.trim().length === 0) {
        setMatches([]);
        setTruncated(false);
        setLoading(false);
        setError(null);
        return;
      }

      const controller = new AbortController();
      abortRef.current = controller;
      setLoading(true);
      setError(null);
      if (mode === "files") {
        void harborApi
          .quickOpenSessionFiles(session.id, query.trim(), 80, controller.signal)
          .then((res) => {
            if (controller.signal.aborted || reqSeqRef.current !== seq) return;
            setFiles(res.files);
            setTruncated(res.truncated);
            setCursor(0);
          })
          .catch((err) => {
            if (controller.signal.aborted || reqSeqRef.current !== seq) return;
            setError(err instanceof Error ? err.message : String(err));
          })
          .finally(() => {
            if (abortRef.current === controller) abortRef.current = null;
            if (reqSeqRef.current === seq) setLoading(false);
          });
      } else {
        void harborApi
          .searchSessionText(session.id, query.trim(), {
            caseSensitive,
            regex,
            limit: 100,
            signal: controller.signal,
          })
          .then((res) => {
            if (controller.signal.aborted || reqSeqRef.current !== seq) return;
            setMatches(res.matches);
            setTruncated(res.truncated);
            setCursor(0);
          })
          .catch((err) => {
            if (controller.signal.aborted || reqSeqRef.current !== seq) return;
            setError(err instanceof Error ? err.message : String(err));
          })
          .finally(() => {
            if (abortRef.current === controller) abortRef.current = null;
            if (reqSeqRef.current === seq) setLoading(false);
          });
      }
    }, delay);

    return () => {
      window.clearTimeout(timer);
      reqSeqRef.current += 1;
      abortRef.current?.abort();
      abortRef.current = null;
    };
  }, [open, session, mode, query, caseSensitive, regex]);

  if (!open) return null;

  const itemCount = mode === "files" ? files.length : matches.length;

  const pickIndex = (idx: number) => {
    if (mode === "files") {
      const f = files[idx];
      if (!f) return;
      onClose();
      onSelectFile(f);
    } else {
      const m = matches[idx];
      if (!m) return;
      onClose();
      onSelectFile(m.rel_path, m.line_number);
    }
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div
        className="cmd-palette quick-open-modal"
        onClick={(e) => e.stopPropagation()}
        onKeyDown={(e) => {
          if (e.key === "Escape") {
            e.preventDefault();
            onClose();
          } else if (e.key === "ArrowDown" && itemCount > 0) {
            e.preventDefault();
            setCursor((c) => (c + 1) % itemCount);
          } else if (e.key === "ArrowUp" && itemCount > 0) {
            e.preventDefault();
            setCursor((c) => (c - 1 + itemCount) % itemCount);
          } else if (e.key === "Enter" && itemCount > 0) {
            e.preventDefault();
            pickIndex(cursor);
          }
        }}
      >
        <div className="cmd-input-wrap">
          <Search size={15} color="var(--text-muted)" />
          <input
            ref={inputRef}
            className="cmd-input"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={
              mode === "files"
                ? "Quick open file across repositories…"
                : "Search text across repositories…"
            }
            aria-label={mode === "files" ? "Quick open file" : "Search workspace text"}
          />
          {mode === "text" && (
            <div style={{ display: "inline-flex", gap: 4 }}>
              <button
                type="button"
                className={`icon-btn ${caseSensitive ? "active" : ""}`}
                style={{ padding: "2px 6px", fontSize: "var(--ui-text-11)", fontFamily: "var(--font-ui-detail)" }}
                onClick={() => setCaseSensitive((v) => !v)}
                aria-label="Match case"
                title="Match Case"
              >
                Aa
              </button>
              <button
                type="button"
                className={`icon-btn ${regex ? "active" : ""}`}
                style={{ padding: "2px 6px", fontSize: "var(--ui-text-11)", fontFamily: "var(--font-ui-detail)" }}
                onClick={() => setRegex((v) => !v)}
                aria-label="Use regex"
                title="Regular Expression"
              >
                .*
              </button>
            </div>
          )}
          <span className="kbd">ESC</span>
        </div>

        <div className="seg-tabs">
          <button
            type="button"
            className={`seg-tab ${mode === "files" ? "active" : ""}`}
            onClick={() => {
              setMode("files");
              setCursor(0);
              window.setTimeout(() => inputRef.current?.focus(), 0);
            }}
          >
            Files ({formatShortcut("quickOpen")})
          </button>
          <button
            type="button"
            className={`seg-tab ${mode === "text" ? "active" : ""}`}
            onClick={() => {
              setMode("text");
              setCursor(0);
              window.setTimeout(() => inputRef.current?.focus(), 0);
            }}
          >
            Search Text ({formatShortcut("workspaceSearch")})
          </button>
        </div>

        <div className="cmd-list">
          {!session ? (
            <div style={{ padding: "18px 12px", textAlign: "center", color: "var(--text-muted)" }}>
              Open or select a session first.
            </div>
          ) : error ? (
            <div className="error-banner" style={{ margin: 8 }}>{error}</div>
          ) : loading && itemCount === 0 ? (
            <div style={{ padding: "18px 12px", textAlign: "center", color: "var(--text-muted)" }}>
              Searching…
            </div>
          ) : mode === "text" && query.trim().length === 0 ? (
            <div style={{ padding: "18px 12px", textAlign: "center", color: "var(--text-muted)" }}>
              Type a keyword or symbol to search across all workspace files.
            </div>
          ) : itemCount === 0 ? (
            <div style={{ padding: "18px 12px", textAlign: "center", color: "var(--text-muted)" }}>
              No matching {mode === "files" ? "files" : "lines"} found.
            </div>
          ) : mode === "files" ? (
            files.map((relPath, idx) => (
              <button
                key={relPath}
                type="button"
                className={`cmd-item ${idx === cursor ? "active" : ""}`}
                onMouseEnter={() => setCursor(idx)}
                onClick={() => pickIndex(idx)}
              >
                <span className="cmd-item-left">
                  <FileTypeIcon path={relPath} size={13} />
                  <span className="tree-name" style={{ fontWeight: 500, fontFamily: "var(--font-ui-detail)", fontSize: "var(--ui-text-12)" }}>
                    {relPath.split("/").pop() || relPath}
                  </span>
                  <span className="cmd-item-hint">{relPath}</span>
                </span>
              </button>
            ))
          ) : (
            matches.map((m, idx) => (
              <button
                key={`${m.rel_path}:${m.line_number}:${m.col_start}:${idx}`}
                type="button"
                className={`cmd-item ${idx === cursor ? "active" : ""}`}
                onMouseEnter={() => setCursor(idx)}
                onClick={() => pickIndex(idx)}
              >
                <span className="cmd-item-left" style={{ flexDirection: "column", alignItems: "flex-start", gap: 2 }}>
                  <span
                    style={{
                      display: "inline-flex",
                      alignItems: "center",
                      gap: 5,
                      fontFamily: "var(--font-ui-detail)",
                      fontSize: "var(--ui-text-11-5)",
                      color: "var(--accent)",
                    }}
                  >
                    <FileTypeIcon path={m.rel_path} size={12} />
                    {m.rel_path}:{m.line_number}
                  </span>
                  <span className="cmd-item-hint" style={{ maxWidth: "100%" }}>
                    {m.line_text}
                  </span>
                </span>
              </button>
            ))
          )}
          {truncated && (
            <div className="git-muted-note" style={{ textAlign: "center", padding: "6px 0" }}>
              Showing first {itemCount} results — refine query to narrow down
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
