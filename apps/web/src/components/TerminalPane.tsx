import { FitAddon } from "@xterm/addon-fit";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { Terminal } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import { Play, RotateCcw, Square, Trash2 } from "lucide-react";
import { useCallback, useEffect, useRef } from "react";
import { harborWs } from "../api/client";
import { acquireWebgl, markWebglHidden, releaseWebgl } from "../api/webglPool";
import type { SessionSummary } from "../generated";
import { sessionDotClass } from "../utils/sessionUi";

interface TerminalPaneProps {
  session: SessionSummary;
  visible: boolean;
  focused: boolean;
  canResume?: boolean;
  order?: number;
  splitRole?: "left" | "right" | null;
  onFocus: () => void;
  onStop: (sessionId: string) => void;
  onRestart: (session: SessionSummary, resume?: boolean) => void;
  onDelete: (sessionId: string) => void;
}

export function TerminalPane({
  session,
  visible,
  focused,
  canResume,
  order,
  splitRole,
  onFocus,
  onStop,
  onRestart,
  onDelete,
}: TerminalPaneProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const visibleRef = useRef(visible);
  visibleRef.current = visible;
  const isStopped = session.state === "stopped";
  const isLive = !isStopped && session.state !== "exited";

  const lastSentSizeRef = useRef<{ cols: number; rows: number } | null>(null);
  const resizeTimerRef = useRef<number | null>(null);

  const fitAndResize = useCallback(
    (forceRefresh = false) => {
      const el = containerRef.current;
      const fit = fitRef.current;
      const term = termRef.current;
      if (!visibleRef.current || !el || !fit || !term) return;
      if (el.offsetWidth === 0 || el.offsetHeight === 0) return;

      try {
        fit.fit();
        const last = lastSentSizeRef.current;
        if (!last || last.cols !== term.cols || last.rows !== term.rows) {
          lastSentSizeRef.current = { cols: term.cols, rows: term.rows };
          harborWs.sendPtyResize(session.id, term.cols, term.rows);
        }
        if (forceRefresh) {
          term.refresh(0, Math.max(0, term.rows - 1));
        }
      } catch {
        // ignore transient fit errors while container is hidden
      }
    },
    [session.id],
  );

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;

    const term = new Terminal({
      cursorBlink: true,
      cursorStyle: "bar",
      fontFamily: '"JetBrains Mono", "SFMono-Regular", Menlo, Monaco, Consolas, monospace',
      fontSize: 13,
      lineHeight: 1.32,
      scrollback: 10000,
      macOptionIsMeta: true,
      allowProposedApi: true,
      theme: {
        background: "#10141a",
        foreground: "#dce4ee",
        cursor: "#38bdd4",
        cursorAccent: "#10141a",
        selectionBackground: "rgba(56, 189, 212, 0.28)",
        black: "#181e27",
        red: "#e06c75",
        green: "#47c48c",
        yellow: "#e5b567",
        blue: "#5ea1ff",
        magenta: "#c689d9",
        cyan: "#38bdd4",
        white: "#cfd8e3",
        brightBlack: "#5b6778",
        brightRed: "#f07c86",
        brightGreen: "#5fd9a0",
        brightYellow: "#f0c97e",
        brightBlue: "#7ab4ff",
        brightMagenta: "#d8a0e8",
        brightCyan: "#58d1e6",
        brightWhite: "#eef3f8",
      },
    });

    const fit = new FitAddon();
    term.loadAddon(fit);
    term.loadAddon(new WebLinksAddon());
    term.open(el);

    termRef.current = term;
    fitRef.current = fit;

    const termWin = window as Window & {
      __HARBOR_TERM_READERS__?: Map<string, () => string>;
    };
    const readers = (termWin.__HARBOR_TERM_READERS__ ??= new Map());
    readers.set(session.id, () => {
      const buf = term.buffer.active;
      const lines: string[] = [];
      for (let i = 0; i < buf.length; i++) {
        const line = buf.getLine(i);
        if (line) lines.push(line.translateToString(true));
      }
      return lines.join("\n");
    });

    const dataDisposable = term.onData((input) => {
      if (!isStopped) {
        harborWs.sendPtyInput(session.id, input);
      }
    });

    const unsubscribe = isStopped
      ? () => {}
      : harborWs.subscribeSession(session.id, (chunk) => {
          term.write(chunk);
        });

    const ro = new ResizeObserver(() => {
      if (!visibleRef.current) return;
      if (resizeTimerRef.current !== null) {
        window.clearTimeout(resizeTimerRef.current);
      }
      resizeTimerRef.current = window.setTimeout(() => {
        resizeTimerRef.current = null;
        fitAndResize(false);
      }, 100);
    });
    ro.observe(el);

    return () => {
      if (resizeTimerRef.current !== null) {
        window.clearTimeout(resizeTimerRef.current);
        resizeTimerRef.current = null;
      }
      readers.delete(session.id);
      releaseWebgl(session.id);
      ro.disconnect();
      unsubscribe();
      dataDisposable.dispose();
      term.dispose();
      termRef.current = null;
      fitRef.current = null;
      lastSentSizeRef.current = null;
    };
  }, [session.id, isStopped, fitAndResize]);

  // Manage WebGL lease, fit/refresh, and focus when visibility or focus changes
  useEffect(() => {
    if (!visible) {
      markWebglHidden(session.id);
      return;
    }

    if (termRef.current) {
      acquireWebgl(session.id, termRef.current);
    }

    const rafId = window.requestAnimationFrame(() => {
      fitAndResize(true);
      if (focused) {
        termRef.current?.focus();
      }
    });

    return () => {
      window.cancelAnimationFrame(rafId);
    };
  }, [visible, focused, session.id, fitAndResize]);

  return (
    <div
      className={`terminal-pane-wrap ${focused ? "focused" : ""} ${splitRole ? `split-${splitRole}` : ""}`}
      style={{ display: visible ? "flex" : "none", order: order ?? 0 }}
      data-session-id={session.id}
      data-session-state={session.state}
      onMouseDown={onFocus}
    >
      <div className="terminal-pane-meta">
        <span className="terminal-pane-meta-left">
          <span className={`dot ${sessionDotClass(session.state)}`} />
          <span className="terminal-pane-title">{session.title}</span>
          {session.kind === "remote_ssh_shell" && <span className="kbd">SSH</span>}
          {session.kind === "remote_node_pty" && <span className="kbd">NODE</span>}
          <span className="term-muted terminal-pane-cmd" title={session.command}>
            {session.command}
          </span>
        </span>
        <span style={{ display: "inline-flex", alignItems: "center", gap: 6, minWidth: 0 }}>
          <span className="term-muted terminal-pane-cwd" title={session.cwd}>
            {session.cwd}
          </span>
          {isLive && (
            <button
              className="icon-btn"
              style={{ padding: "1px 5px", fontSize: 10.5 }}
              onClick={(e) => {
                e.stopPropagation();
                onStop(session.id);
              }}
              title="Stop process (keep session)"
            >
              <Square size={10} />
              Stop
            </button>
          )}
        </span>
      </div>

      <div ref={containerRef} className="xterm-host" />

      {(session.state === "exited" || session.state === "stopped") && (
        <div className="exited-banner">
          <span>
            {session.state === "stopped"
              ? "Session stopped — directory & Git remain browsable in Explorer."
              : `Process exited${session.exit_code !== null ? ` (code ${session.exit_code})` : ""}.`}
          </span>
          <div style={{ display: "flex", gap: 6 }}>
            <button
              className="btn-primary"
              style={{ padding: "3px 8px", fontSize: 11.5 }}
              onClick={() => onRestart(session, false)}
            >
              <RotateCcw size={12} />
              Restart
            </button>
            {canResume && (
              <button
                className="btn-ghost"
                style={{ padding: "3px 8px", fontSize: 11.5 }}
                onClick={() => onRestart(session, true)}
              >
                <Play size={12} />
                Resume
              </button>
            )}
            <button
              className="btn-ghost"
              style={{ padding: "3px 8px", fontSize: 11.5 }}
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
}
