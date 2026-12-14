import type { FitAddon } from "@xterm/addon-fit";
import type { SearchAddon } from "@xterm/addon-search";
import type { Terminal } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import {
  ChevronDown,
  ChevronUp,
  ClipboardPaste,
  Columns2,
  Copy,
  Download,
  Eraser,
  History,
  Play,
  RotateCcw,
  Rows2,
  Search,
  Trash2,
  X,
} from "lucide-react";
import { memo, useCallback, useEffect, useRef, useState } from "react";
import { getDroppedFilePath, harborApi, harborWs } from "../api/client";
import { desktopOwnsPaths } from "../api/desktopPaths";
import type { SessionSummary } from "../generated";
import { useTerminalLifecycle } from "../hooks/useTerminalLifecycle";
import { useTerminalSearch } from "../hooks/useTerminalSearch";
import { type AppearanceSettings } from "../utils/appearance";
import { displayState, sessionExitCode } from "../utils/sessionStatus";
import { MenuAction, ViewportContextMenu } from "./ViewportContextMenu";

interface TerminalPaneProps {
  session: SessionSummary;
  visible: boolean;
  focused: boolean;
  appearance: AppearanceSettings;
  canResume?: boolean;
  searchTriggerSeq?: number;
  onFocus: (sessionId: string) => void;
  onUserInput?: (sessionId: string) => void;
  onRestart: (session: SessionSummary, resume?: boolean) => void;
  onDelete: (sessionId: string) => void;
  onSplitWithDirection?: (sessionId: string, dir: "horizontal" | "vertical") => void;
  onOpenFileLink?: (
    session: SessionSummary,
    relPath: string,
    opts?: { startLine?: number; endLine?: number },
  ) => void;
  onOpenFullHistory?: (session: SessionSummary) => void;
}

function shellQuotePath(rawPath: string): string {
  if (/^[A-Za-z0-9_./:~@-]+$/.test(rawPath)) {
    return rawPath;
  }
  return `'${rawPath.replaceAll("'", "'\\''")}'`;
}

export const TerminalPane = memo(function TerminalPane({
  session,
  visible,
  focused,
  appearance,
  canResume,
  searchTriggerSeq,
  onFocus,
  onUserInput,
  onRestart,
  onDelete,
  onSplitWithDirection,
  onOpenFileLink,
  onOpenFullHistory,
}: TerminalPaneProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const searchRef = useRef<SearchAddon | null>(null);
  const visibleRef = useRef(visible);
  visibleRef.current = visible;
  const focusedRef = useRef(focused);
  focusedRef.current = focused;
  const appearanceRef = useRef(appearance);
  appearanceRef.current = appearance;
  const sessionRef = useRef(session);
  sessionRef.current = session;
  const onOpenFileLinkRef = useRef(onOpenFileLink);
  onOpenFileLinkRef.current = onOpenFileLink;
  const onFocusRef = useRef(onFocus);
  onFocusRef.current = onFocus;
  const onUserInputRef = useRef(onUserInput);
  onUserInputRef.current = onUserInput;
  const onSplitWithDirectionRef = useRef(onSplitWithDirection);
  onSplitWithDirectionRef.current = onSplitWithDirection;

  const [linkHint, setLinkHint] = useState<string | null>(null);
  const [contextMenu, setContextMenu] = useState<{ x: number; y: number } | null>(null);
  const [dragOver, setDragOver] = useState(false);
  const toastTimerRef = useRef<number | null>(null);

  const showTempToast = useCallback((msg: string) => {
    setLinkHint(msg);
    if (toastTimerRef.current !== null) {
      window.clearTimeout(toastTimerRef.current);
    }
    toastTimerRef.current = window.setTimeout(() => {
      toastTimerRef.current = null;
      setLinkHint((curr) => (curr === msg ? null : curr));
    }, 2400);
  }, []);

  useEffect(() => () => {
    if (toastTimerRef.current !== null) {
      window.clearTimeout(toastTimerRef.current);
      toastTimerRef.current = null;
    }
  }, []);

  const search = useTerminalSearch({
    searchRef,
    termRef,
    appearanceRef,
    visible,
    focused,
    searchTriggerSeq,
  });

  const { historyBanner, loadMoreHistory } = useTerminalLifecycle({
    session,
    visible,
    focused,
    appearance,
    containerRef,
    termRef,
    fitRef,
    searchRef,
    visibleRef,
    focusedRef,
    appearanceRef,
    sessionRef,
    onFocusRef,
    onUserInputRef,
    onOpenFileLinkRef,
    onOpenSearch: search.openSearch,
    onSearchResults: search.setSearchResult,
    onLinkHint: setLinkHint,
    onShowTempToast: showTempToast,
  });

  const isInactive = session.facts.process !== "running";
  const exitCode = sessionExitCode(session);

  const handlePasteCapture = async (e: React.ClipboardEvent<HTMLDivElement>) => {
    if (isInactive) return;
    const items = e.clipboardData?.items;
    if (!items) return;
    const hasPlainText = Array.from(items).some(
      (item) => item.kind === "string" && item.type === "text/plain",
    );
    const imgItem = Array.from(items).find(
      (item) => item.kind === "file" && item.type.startsWith("image/"),
    );
    if (!imgItem || hasPlainText || !session.capabilities.paste_image) return;
    const file = imgItem.getAsFile();
    if (!file) return;
    e.preventDefault();
    e.stopPropagation();
    try {
      const saved = await harborApi.pasteSessionImage(session.id, file);
      harborWs.sendPtyInput(
        session.id,
        `${shellQuotePath(saved.path)} `,
        sessionRef.current.facts.generation,
      );
      showTempToast(`Injected screenshot: ${saved.path}`);
    } catch (err) {
      showTempToast(err instanceof Error ? err.message : "Failed to paste screenshot");
    }
  };

  const handleDropFiles = async (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    setDragOver(false);
    if (isInactive) return;
    const files = Array.from(e.dataTransfer?.files ?? []);
    if (files.length === 0) return;
    const injected: string[] = [];
    for (const file of files) {
      const localPath = desktopOwnsPaths(session.node.kind) ? getDroppedFilePath(file) : null;
      if (localPath) {
        injected.push(shellQuotePath(localPath));
      } else if (file.type.startsWith("image/") && session.capabilities.paste_image) {
        try {
          const saved = await harborApi.pasteSessionImage(session.id, file);
          injected.push(shellQuotePath(saved.path));
        } catch {
          // ignore
        }
      }
    }
    if (injected.length > 0) {
      harborWs.sendPtyInput(
        session.id,
        `${injected.join(" ")} `,
        sessionRef.current.facts.generation,
      );
      showTempToast(`Injected ${injected.length} dropped path(s)`);
    }
  };

  const handleExportLog = () => {
    const term = termRef.current;
    if (!term) return;
    const buf = term.buffer.active;
    const lines: string[] = [];
    for (let i = 0; i < buf.length; i++) {
      const line = buf.getLine(i);
      if (line) lines.push(line.translateToString(true));
    }
    const trimmed = lines.join("\n").replace(/\n+$/, "\n");
    const blob = new Blob([trimmed], { type: "text/plain;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    const safeName = session.title.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-|-$/g, "");
    a.href = url;
    a.download = `${safeName || "harbor-session"}.log`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
    setContextMenu(null);
    showTempToast(`Exported log (${lines.length} lines)`);
  };

  const handleContextPaste = async () => {
    setContextMenu(null);
    if (isInactive) return;
    try {
      const txt = await navigator.clipboard?.readText();
      if (txt) {
        harborWs.sendPtyInput(
          session.id,
          `\x1b[200~${txt}\x1b[201~`,
          sessionRef.current.facts.generation,
        );
        termRef.current?.focus();
      }
    } catch {
      // ignore clipboard permission errors
    }
  };

  return (
    <div
      className={`terminal-pane-wrap ${focused ? "focused" : ""}`}
      style={visible ? undefined : { visibility: "hidden", pointerEvents: "none" }}
      data-session-id={session.id}
      data-session-state={displayState(session)}
      onMouseDown={() => onFocusRef.current(session.id)}
      onPasteCapture={(e) => void handlePasteCapture(e)}
      onDragOver={(e) => {
        if (!isInactive && e.dataTransfer?.types.includes("Files")) {
          e.preventDefault();
          e.dataTransfer.dropEffect = "copy";
          setDragOver(true);
        }
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
          setDragOver(false);
        }
      }}
      onDrop={(e) => void handleDropFiles(e)}
    >
      <div
        className={`xterm-host ${appearance.terminalLigatures ? "xterm-ligatures" : ""}`}
        onContextMenu={(e) => {
          e.preventDefault();
          onFocusRef.current(session.id);
          setContextMenu({ x: e.clientX, y: e.clientY });
        }}
      >
        <div ref={containerRef} className="xterm-mount" />
      </div>

      {dragOver && (
        <div className="term-drop-overlay">
          <div>Drop files to insert path into terminal</div>
        </div>
      )}

      {contextMenu && (
        <ViewportContextMenu
          x={contextMenu.x}
          y={contextMenu.y}
          label="Terminal Context Menu"
          onClose={() => setContextMenu(null)}
        >
          <MenuAction
            icon={Copy}
            shortcut="Ctrl+Shift+C"
            disabled={!termRef.current?.hasSelection()}
            onClick={() => {
              const sel = termRef.current?.getSelection();
              if (sel) void navigator.clipboard?.writeText(sel).catch(() => {});
              setContextMenu(null);
            }}
          >
            Copy
          </MenuAction>
          <MenuAction
            icon={ClipboardPaste}
            shortcut="Ctrl+Shift+V"
            disabled={isInactive}
            onClick={() => void handleContextPaste()}
          >
            Paste
          </MenuAction>
          <MenuAction
            icon={Eraser}
            onClick={() => {
              termRef.current?.clear();
              setContextMenu(null);
            }}
          >
            Clear Buffer
          </MenuAction>
          <MenuAction
            icon={Search}
            shortcut="Ctrl+Shift+F"
            onClick={() => {
              setContextMenu(null);
              search.openSearch();
            }}
          >
            Find in Terminal
          </MenuAction>
          {onSplitWithDirection && (
            <>
              <div className="term-ctx-sep" />
              <MenuAction
                icon={Columns2}
                onClick={() => {
                  setContextMenu(null);
                  onSplitWithDirectionRef.current?.(session.id, "horizontal");
                }}
              >
                Split Right (Horizontal)
              </MenuAction>
              <MenuAction
                icon={Rows2}
                onClick={() => {
                  setContextMenu(null);
                  onSplitWithDirectionRef.current?.(session.id, "vertical");
                }}
              >
                Split Down (Vertical)
              </MenuAction>
            </>
          )}
          <div className="term-ctx-sep" />
          {onOpenFullHistory && (
            <MenuAction
              icon={History}
              onClick={() => {
                setContextMenu(null);
                onOpenFullHistory(session);
              }}
            >
              Open Full History
            </MenuAction>
          )}
          <MenuAction icon={Download} onClick={handleExportLog}>
            Export Session Log (.log)
          </MenuAction>
        </ViewportContextMenu>
      )}

      {linkHint && <div className="term-link-hint">{linkHint}</div>}

      {session.facts.process !== "stopped" &&
        historyBanner &&
        historyBanner.truncated &&
        (historyBanner.atTop || historyBanner.loading) && (
          <div
            className="term-history-banner"
            role="status"
            aria-live="polite"
            onMouseDown={(e) => e.stopPropagation()}
            onClick={(e) => e.stopPropagation()}
          >
            <span className="term-history-label">
              Showing latest {historyBanner.snapshotRows.toLocaleString()} /{" "}
              {historyBanner.totalRows.toLocaleString()} lines
            </span>
            {historyBanner.snapshotRows < 10_000 &&
              historyBanner.totalRows > historyBanner.snapshotRows && (
                <button
                  type="button"
                  className="term-history-btn term-history-btn-primary"
                  disabled={historyBanner.loading}
                  onClick={loadMoreHistory}
                >
                  <ChevronUp size={12} aria-hidden="true" />
                  <span>
                    {historyBanner.loading
                      ? "Loading…"
                      : `Load +${Math.min(
                          2000,
                          Math.min(10_000, historyBanner.totalRows) - historyBanner.snapshotRows,
                        ).toLocaleString()}`}
                  </span>
                </button>
              )}
            {onOpenFullHistory && (
              <button
                type="button"
                className="term-history-btn"
                onClick={() => onOpenFullHistory(session)}
              >
                <History size={12} aria-hidden="true" />
                <span>Full History</span>
              </button>
            )}
          </div>
        )}

      {search.searchOpen && (
        <div
          className="term-search-bar"
          onClick={(e) => e.stopPropagation()}
          onMouseDown={(e) => e.stopPropagation()}
        >
          <input
            ref={search.searchInputRef}
            className="term-search-input"
            value={search.searchQuery}
            onChange={(e) => search.setSearchQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                e.preventDefault();
                search.closeSearch();
              } else if (e.key === "Enter") {
                e.preventDefault();
                search.runSearch(e.shiftKey ? "prev" : "next", false);
              }
            }}
            placeholder="Find in terminal…"
            aria-label="Find in terminal"
          />
          {search.searchQuery.length > 0 && (
            <span className="term-search-count">
              {search.searchResult && search.searchResult.resultCount > 0
                ? `${search.searchResult.resultIndex + 1}/${search.searchResult.resultCount}`
                : "0/0"}
            </span>
          )}
          <button
            type="button"
            className={`icon-btn ${search.searchCaseSensitive ? "active" : ""}`}
            style={{ padding: "2px 5px", fontSize: "var(--ui-text-11)", fontFamily: "var(--font-ui-detail)" }}
            onClick={() => search.setSearchCaseSensitive((v) => !v)}
            aria-label="Match case"
            title="Match Case"
          >
            Aa
          </button>
          <button
            type="button"
            className={`icon-btn ${search.searchRegex ? "active" : ""}`}
            style={{ padding: "2px 5px", fontSize: "var(--ui-text-11)", fontFamily: "var(--font-ui-detail)" }}
            onClick={() => search.setSearchRegex((v) => !v)}
            aria-label="Use regular expression"
            title="Regular Expression"
          >
            .*
          </button>
          <button
            type="button"
            className="icon-btn"
            style={{ padding: 2 }}
            onClick={() => search.runSearch("prev", false)}
            aria-label="Previous match"
            title="Previous Match (Shift+Enter)"
          >
            <ChevronUp size={13} />
          </button>
          <button
            type="button"
            className="icon-btn"
            style={{ padding: 2 }}
            onClick={() => search.runSearch("next", false)}
            aria-label="Next match"
            title="Next Match (Enter)"
          >
            <ChevronDown size={13} />
          </button>
          <button
            type="button"
            className="icon-btn"
            style={{ padding: 2 }}
            onClick={search.closeSearch}
            aria-label="Close terminal search"
            title="Close (Escape)"
          >
            <X size={13} />
          </button>
        </div>
      )}

      {session.facts.process !== "running" && (
        <div className="exited-banner">
          <span>
            {session.facts.process === "stopped"
              ? session.node.kind === "ssh"
                ? "SSH session disconnected"
                : "Session stopped"
              : session.node.kind === "ssh"
                ? `SSH disconnected${exitCode !== null ? ` (code ${exitCode}${exitCode === 255 ? " — check host/key/network" : ""})` : ""}.`
                : `Process exited${exitCode !== null ? ` (code ${exitCode})` : ""}.`}
          </span>
          <div style={{ display: "flex", gap: 6 }}>
            <button
              className="btn-primary"
              style={{ padding: "3px 9px", fontSize: "var(--ui-text-12)" }}
              onClick={() => onRestart(session, false)}
            >
              <RotateCcw size={12} />
              {session.node.kind === "ssh" ? "Reconnect SSH" : "Restart"}
            </button>
            {canResume && (
              <button
                className="btn-ghost"
                style={{ padding: "3px 9px", fontSize: "var(--ui-text-12)" }}
                onClick={() => onRestart(session, true)}
              >
                <Play size={12} />
                Resume
              </button>
            )}
            <button
              className="btn-ghost"
              style={{ padding: "3px 9px", fontSize: "var(--ui-text-12)" }}
              onClick={() => onDelete(session.id)}
            >
              <Trash2 size={12} />
              Delete
            </button>
          </div>
        </div>
      )}
    </div>
  );
});
