import { AlertCircle, CheckCircle2, Loader2, Square, XCircle } from "lucide-react";
import type { SessionSummary } from "../generated";

interface SessionStateProps {
  state: SessionSummary["state"];
  exitCode?: number | null;
}

export function SessionStateGlyph({ state, exitCode }: SessionStateProps) {
  switch (state) {
    case "working":
      return <Loader2 size={11} className="state-glyph dot-ok spin-icon" aria-hidden="true" />;
    case "waiting_approval":
      return <AlertCircle size={12} className="state-glyph dot-warn dot-pulse" aria-hidden="true" />;
    case "done":
      return <CheckCircle2 size={11} className="state-glyph dot-done" aria-hidden="true" />;
    case "exited":
      if (exitCode !== null && exitCode !== undefined && exitCode !== 0) {
        return <XCircle size={11} className="state-glyph dot-err" aria-hidden="true" />;
      }
      return <Square size={9} className="state-glyph dot-idle" aria-hidden="true" />;
    case "stopped":
      return <Square size={9} className="state-glyph dot-idle" aria-hidden="true" />;
    case "idle":
    default:
      return <span className="dot dot-idle dot-idle-ring" aria-hidden="true" />;
  }
}

export function SessionStatePill({ state, exitCode }: SessionStateProps) {
  switch (state) {
    case "working":
      return <span className="state-pill state-pill-ok">Working</span>;
    case "waiting_approval":
      return <span className="state-pill state-pill-warn">Approval</span>;
    case "done":
      return <span className="state-pill state-pill-done">Done</span>;
    case "exited":
      if (exitCode !== null && exitCode !== undefined && exitCode !== 0) {
        return <span className="state-pill state-pill-err">Exit {exitCode}</span>;
      }
      return <span className="state-pill state-pill-muted">Exited</span>;
    case "stopped":
      return <span className="state-pill state-pill-muted">Stopped</span>;
    case "idle":
    default:
      return null;
  }
}
