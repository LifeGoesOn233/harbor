import { FitAddon } from "@xterm/addon-fit";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { WebglAddon } from "@xterm/addon-webgl";
import { Terminal } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import { RotateCcw, Trash2 } from "lucide-react";
import { useEffect, useRef } from "react";
import { harborWs } from "../api/client";
import type { SessionSummary } from "../generated";

interface TerminalPaneProps {
  session: SessionSummary;
  visible: boolean;
  focused: boolean;
  onFocus: () => void;
  onRestart: (session: SessionSummary) => void;
  onKill: (sessionId: string) => void;
}

export function TerminalPane({
  session,
  visible,
  focused,
  onFocus,
  onRestart,
  onKill,
}: TerminalPaneProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);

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

    // WebGL acceleration with graceful Canvas/DOM fallback for Linux WebKitGTK
    try {
      const webgl = new WebglAddon();
      webgl.onContextLoss(() => {
        webgl.dispose();
      });
      term.loadAddon(webgl);
    } catch {
      // fallback to default renderer
    }

    termRef.current = term;
    fitRef.current = fit;

    const sendSize = () => {
      if (!el.offsetWidth || !el.offsetHeight) return;
      try {
        fit.fit();
        harborWs.sendPtyResize(session.id, term.cols, term.rows);
      } catch {
        // ignore transient fit errors while container is hidden
      }
    };

    const dataDisposable = term.onData((input) => {
      harborWs.sendPtyInput(session.id, input);
    });

    const unsubscribe = harborWs.subscribeSession(session.id, (chunk) => {
      term.write(chunk);
    });

    const ro = new ResizeObserver(() => {
      requestAnimationFrame(sendSize);
    });
    ro.observe(el);

    // Trigger initial fit shortly after mount
    const initTimer = window.setTimeout(sendSize, 40);

    return () => {
      window.clearTimeout(initTimer);
      ro.disconnect();
      unsubscribe();
      dataDisposable.dispose();
      term.dispose();
      termRef.current = null;
      fitRef.current = null;
    };
  }, [session.id]);

  // Refit and focus whenever tab becomes visible or focused
  useEffect(() => {
    if (!visible) return;
    const timer = window.setTimeout(() => {
      const el = containerRef.current;
      const fit = fitRef.current;
      const term = termRef.current;
      if (el && fit && term && el.offsetWidth > 0 && el.offsetHeight > 0) {
        try {
          fit.fit();
          harborWs.sendPtyResize(session.id, term.cols, term.rows);
        } catch {
          // ignore
        }
        if (focused) {
          term.focus();
        }
      }
    }, 20);
    return () => window.clearTimeout(timer);
  }, [visible, focused, session.id]);

  return (
    <div
      className={`terminal-pane-wrap ${focused ? "focused" : ""}`}
      style={{ display: visible ? "flex" : "none" }}
      onMouseDown={onFocus}
    >
      <div className="terminal-pane-meta">
        <span style={{ display: "inline-flex", alignItems: "center", gap: 6, minWidth: 0 }}>
          <span
            className={`dot ${
              session.state === "working"
                ? "dot-ok dot-pulse"
                : session.state === "waiting_approval"
                  ? "dot-warn"
                  : session.state === "exited"
                    ? "dot-err"
                    : "dot-idle"
            }`}
          />
          <span style={{ color: "var(--text-primary)", fontWeight: 500 }}>{session.title}</span>
          <span className="term-muted" style={{ overflow: "hidden", textOverflow: "ellipsis" }}>
            {session.command}
          </span>
        </span>
        <span className="term-muted" style={{ fontSize: 11, flexShrink: 0 }}>
          {session.cwd}
        </span>
      </div>

      <div ref={containerRef} className="xterm-host" />

      {session.state === "exited" && (
        <div className="exited-banner">
          <span>
            Process exited{session.exit_code !== null ? ` (code ${session.exit_code})` : ""}.
          </span>
          <div style={{ display: "flex", gap: 6 }}>
            <button className="btn-primary" style={{ padding: "3px 8px", fontSize: 11.5 }} onClick={() => onRestart(session)}>
              <RotateCcw size={12} />
              Restart
            </button>
            <button className="btn-ghost" style={{ padding: "3px 8px", fontSize: 11.5 }} onClick={() => onKill(session.id)}>
              <Trash2 size={12} />
              Dismiss
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
