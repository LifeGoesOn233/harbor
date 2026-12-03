import { FitAddon } from "@xterm/addon-fit";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { Terminal } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import { Play, RotateCcw, Square, Trash2 } from "lucide-react";
import { useCallback, useEffect, useRef } from "react";
import { harborWs } from "../api/client";
import { acquireWebgl, markWebglHidden, releaseWebgl } from "../api/webglPool";
import type { SessionSummary } from "../generated";
import type { AppearanceSettings } from "../utils/appearance";
import { sessionDotClass } from "../utils/sessionUi";

interface TerminalPaneProps {
  session: SessionSummary;
  visible: boolean;
  focused: boolean;
  appearance: AppearanceSettings;
  canResume?: boolean;
  order?: number;
  splitRole?: "left" | "right" | null;
  onFocus: () => void;
  onStop: (sessionId: string) => void;
  onRestart: (session: SessionSummary, resume?: boolean) => void;
  onDelete: (sessionId: string) => void;
}

const WARM_OBSIDIAN_XTERM_THEME = {
  background: "#131210",
  foreground: "#ede9e2",
  cursor: "#d98a54",
  cursorAccent: "#18130f",
  selectionBackground: "rgba(217, 138, 84, 0.28)",
  black: "#1a1816",
  red: "#e06c6c",
  green: "#6bc48c",
  yellow: "#e8b35a",
  blue: "#7aa8e8",
  magenta: "#c696d4",
  cyan: "#6cb8b4",
  white: "#dbd4ca",
  brightBlack: "#6d655b",
  brightRed: "#ee8282",
  brightGreen: "#83d6a2",
  brightYellow: "#f2c574",
  brightBlue: "#93bbf0",
  brightMagenta: "#d6ade2",
  brightCyan: "#84cbc7",
  brightWhite: "#f7f4ee",
};

// Matches terminal query responses auto-emitted during buffered replay (e.g. DSR ESC[6n -> ESC[row;colR)
const TERMINAL_QUERY_REPLY_RE = /^\x1b(\[[?>0-9;]*[cRn]|\](10|11);)/;

export function TerminalPane({
  session,
  visible,
  focused,
  appearance,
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
  const appearanceRef = useRef(appearance);
  appearanceRef.current = appearance;

  const isStopped = session.state === "stopped";
  const isLive = !isStopped && session.state !== "exited";

  const lastSentSizeRef = useRef<{ cols: number; rows: number } | null>(null);
  const resizeTimerRef = useRef<number | null>(null);
  const unsubRef = useRef<(() => void) | null>(null);
  const replayGuardUntilRef = useRef(0);

  const fitAndResize = useCallback(
    (forceRefresh = false, forceSendResize = false) => {
      const el = containerRef.current;
      const fit = fitRef.current;
      const term = termRef.current;
      if (!visibleRef.current || !el || !fit || !term) return;
      if (el.offsetWidth === 0 || el.offsetHeight === 0) return;

      try {
        fit.fit();
        const last = lastSentSizeRef.current;
        if (forceSendResize || !last || last.cols !== term.cols || last.rows !== term.rows) {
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

  const ensureSubscribed = useCallback(() => {
    const term = termRef.current;
    if (isStopped || !term || unsubRef.current !== null) return;
    replayGuardUntilRef.current = Date.now() + 450;
    unsubRef.current = harborWs.subscribeSession(session.id, (chunk) => {
      term.write(chunk);
    });
  }, [session.id, isStopped]);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;

    const app = appearanceRef.current;
    const term = new Terminal({
      cursorBlink: true,
      cursorStyle: "bar",
      fontFamily: app.terminalFontFamily,
      fontSize: app.terminalFontSize,
      lineHeight: app.terminalLineHeight,
      scrollback: 10000,
      macOptionIsMeta: true,
      customGlyphs: true,
      allowProposedApi: true,
      theme: WARM_OBSIDIAN_XTERM_THEME,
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
      if (isStopped) return;
      if (Date.now() < replayGuardUntilRef.current && TERMINAL_QUERY_REPLY_RE.test(input)) {
        return;
      }
      harborWs.sendPtyInput(session.id, input);
    });

    const ro = new ResizeObserver(() => {
      if (!visibleRef.current) return;
      if (resizeTimerRef.current !== null) {
        window.clearTimeout(resizeTimerRef.current);
      }
      resizeTimerRef.current = window.setTimeout(() => {
        resizeTimerRef.current = null;
        fitAndResize(false, false);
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
      unsubRef.current?.();
      unsubRef.current = null;
      dataDisposable.dispose();
      term.dispose();
      termRef.current = null;
      fitRef.current = null;
      lastSentSizeRef.current = null;
    };
  }, [session.id, isStopped, fitAndResize]);

  // Fit BEFORE subscribing on first visibility so alt-screen TUIs (codex/claude) replay & SIGWINCH cleanly
  useEffect(() => {
    if (!visible) {
      markWebglHidden(session.id);
      return;
    }

    if (termRef.current) {
      acquireWebgl(session.id, termRef.current, appearanceRef.current.terminalRenderer);
    }

    const attachAndFocus = () => {
      const firstAttach = unsubRef.current === null;
      fitAndResize(true, firstAttach);
      ensureSubscribed();
      if (focused) {
        termRef.current?.focus();
      }
    };

    const el = containerRef.current;
    if (el && el.offsetWidth > 0 && el.offsetHeight > 0) {
      attachAndFocus();
    }

    const rafId = window.requestAnimationFrame(() => {
      attachAndFocus();
    });

    return () => {
      window.cancelAnimationFrame(rafId);
    };
  }, [visible, focused, session.id, fitAndResize, ensureSubscribed]);

  // Live-update font / size / lineHeight / renderer without dropping PTY scrollback
  useEffect(() => {
    const term = termRef.current;
    if (!term) return;
    term.options.fontFamily = appearance.terminalFontFamily;
    term.options.fontSize = appearance.terminalFontSize;
    term.options.lineHeight = appearance.terminalLineHeight;
    if (visibleRef.current) {
      acquireWebgl(session.id, term, appearance.terminalRenderer);
      fitAndResize(true, false);
    }
  }, [
    session.id,
    appearance.terminalFontFamily,
    appearance.terminalFontSize,
    appearance.terminalLineHeight,
    appearance.terminalRenderer,
    fitAndResize,
  ]);

  return (
    <div
      className={`terminal-pane-wrap ${focused ? "focused" : ""} ${splitRole ? `split-${splitRole}` : ""}`}
      style={{ display: visible ? "flex" : "none", order: order ?? 0 }}
      data-session-id={session.id}
      data-session-state={session.state}
      onMouseDown={onFocus}
    >
      {Boolean(splitRole) && (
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
                style={{ padding: "1px 6px", fontSize: 11.5 }}
                onClick={(e) => {
                  e.stopPropagation();
                  onStop(session.id);
                }}
                aria-label={`Stop ${session.title}`}
                title="Stop process (keep session)"
              >
                <Square size={9} fill="currentColor" />
                Stop
              </button>
            )}
          </span>
        </div>
      )}

      <div ref={containerRef} className="xterm-host" />

      {(session.state === "exited" || session.state === "stopped") && (
        <div className="exited-banner">
          <span>
            {session.state === "stopped"
              ? "Session stopped"
              : `Process exited${session.exit_code !== null ? ` (code ${session.exit_code})` : ""}.`}
          </span>
          <div style={{ display: "flex", gap: 6 }}>
            <button
              className="btn-primary"
              style={{ padding: "3px 9px", fontSize: 12 }}
              onClick={() => onRestart(session, false)}
            >
              <RotateCcw size={12} />
              Restart
            </button>
            {canResume && (
              <button
                className="btn-ghost"
                style={{ padding: "3px 9px", fontSize: 12 }}
                onClick={() => onRestart(session, true)}
              >
                <Play size={12} />
                Resume
              </button>
            )}
            <button
              className="btn-ghost"
              style={{ padding: "3px 9px", fontSize: 12 }}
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
