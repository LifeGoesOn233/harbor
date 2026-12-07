import type { SessionSummary } from "../generated";

interface SessionStateProps {
  state: SessionSummary["state"];
  exitCode?: number | null;
}

export function SessionStateGlyph({ state, exitCode }: SessionStateProps) {
  switch (state) {
    case "working":
      return (
        <svg
          width={12}
          height={12}
          viewBox="0 0 16 16"
          fill="none"
          className="state-glyph dot-ok state-working spin-icon"
          data-state-glyph="working"
          aria-hidden="true"
        >
          <circle cx="8" cy="8" r="5.5" stroke="currentColor" strokeOpacity="0.22" strokeWidth="1.75" />
          <path
            d="M8 2.5A5.5 5.5 0 0 1 13.5 8"
            stroke="currentColor"
            strokeWidth="1.85"
            strokeLinecap="round"
          />
          <path
            d="M8 13.5A5.5 5.5 0 0 1 2.5 8"
            stroke="currentColor"
            strokeOpacity="0.65"
            strokeWidth="1.65"
            strokeLinecap="round"
          />
        </svg>
      );
    case "waiting_approval":
      return (
        <svg
          width={12}
          height={12}
          viewBox="0 0 16 16"
          fill="none"
          className="state-glyph dot-warn dot-pulse"
          data-state-glyph="waiting_approval"
          aria-hidden="true"
        >
          <circle cx="8" cy="8" r="6" fill="currentColor" fillOpacity="0.16" stroke="currentColor" strokeWidth="1.45" />
          <path d="M8 4.6v4.1" stroke="currentColor" strokeWidth="1.65" strokeLinecap="round" />
          <circle cx="8" cy="11.2" r="0.95" fill="currentColor" />
        </svg>
      );
    case "done":
      return (
        <svg
          width={12}
          height={12}
          viewBox="0 0 16 16"
          fill="none"
          className="state-glyph dot-done"
          data-state-glyph="done"
          aria-hidden="true"
        >
          <circle cx="8" cy="8" r="6" fill="currentColor" fillOpacity="0.16" stroke="currentColor" strokeWidth="1.45" />
          <path
            d="M5.2 8.2l1.95 1.95L11 6.1"
            stroke="currentColor"
            strokeWidth="1.65"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      );
    case "exited":
      if (exitCode !== null && exitCode !== undefined && exitCode !== 0) {
        return (
          <svg
            width={12}
            height={12}
            viewBox="0 0 16 16"
            fill="none"
            className="state-glyph dot-err"
            data-state-glyph="exited_error"
            aria-hidden="true"
          >
            <circle cx="8" cy="8" r="6" fill="currentColor" fillOpacity="0.14" stroke="currentColor" strokeWidth="1.45" />
            <path
              d="M5.75 5.75l4.5 4.5M10.25 5.75l-4.5 4.5"
              stroke="currentColor"
              strokeWidth="1.55"
              strokeLinecap="round"
            />
          </svg>
        );
      }
      return (
        <svg
          width={12}
          height={12}
          viewBox="0 0 16 16"
          fill="none"
          className="state-glyph dot-idle state-exited"
          data-state-glyph="exited_clean"
          aria-hidden="true"
        >
          <rect
            x="2.5"
            y="2.5"
            width="11"
            height="11"
            rx="3"
            fill="currentColor"
            fillOpacity="0.1"
            stroke="currentColor"
            strokeWidth="1.35"
          />
          <path
            d="M5.4 8.2l1.8 1.75 3.45-3.6"
            stroke="currentColor"
            strokeWidth="1.45"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      );
    case "stopped":
      return (
        <svg
          width={11}
          height={11}
          viewBox="0 0 16 16"
          fill="none"
          className="state-glyph dot-idle state-stopped"
          data-state-glyph="stopped"
          aria-hidden="true"
        >
          <circle cx="8" cy="8" r="5.6" stroke="currentColor" strokeOpacity="0.6" strokeWidth="1.35" />
          <rect x="5.6" y="5.6" width="4.8" height="4.8" rx="1" fill="currentColor" fillOpacity="0.72" />
        </svg>
      );
    case "idle":
    default:
      return (
        <svg
          width={11}
          height={11}
          viewBox="0 0 16 16"
          fill="none"
          className="state-glyph dot-idle state-idle"
          data-state-glyph="idle"
          aria-hidden="true"
        >
          <circle cx="8" cy="8" r="5.4" stroke="currentColor" strokeOpacity="0.75" strokeWidth="1.4" />
          <circle cx="8" cy="8" r="1.9" fill="currentColor" />
        </svg>
      );
  }
}

export function SessionStatePill({ state, exitCode }: SessionStateProps) {
  switch (state) {
    case "working":
      return <span className="state-pill state-pill-working">Working</span>;
    case "waiting_approval":
      return <span className="state-pill state-pill-warn">Approval</span>;
    case "done":
      return <span className="state-pill state-pill-done">Done</span>;
    case "exited":
      if (exitCode !== null && exitCode !== undefined && exitCode !== 0) {
        return <span className="state-pill state-pill-err">Exit {exitCode}</span>;
      }
      return <span className="state-pill state-pill-exited">Exited</span>;
    case "stopped":
      return <span className="state-pill state-pill-stopped">Stopped</span>;
    case "idle":
    default:
      return null;
  }
}
