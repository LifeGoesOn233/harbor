import {
  Ban, Circle, CircleCheck, CirclePause, CircleX, LoaderCircle, LogOut,
  MessageCircleQuestion, OctagonAlert, ShieldQuestion, Square, Terminal, Unplug,
} from "lucide-react";
import type { SessionSummary } from "../generated";
import { displayState, sessionExitCode, type DisplayState } from "../utils/sessionStatus";

const states = {
  offline: [Unplug, "Disconnected", "dot-idle", "muted"],
  running: [Terminal, "Running", "dot-idle", "muted"],
  working: [LoaderCircle, "Working", "state-working spin-icon", "working"],
  waiting_approval: [ShieldQuestion, "Approval", "dot-warn", "warn"],
  needs_input: [MessageCircleQuestion, "Needs input", "dot-warn", "warn"],
  blocked: [Ban, "Blocked", "dot-warn", "warn"],
  done: [CircleCheck, "Done", "dot-done", "done"],
  failed: [CircleX, "Turn failed", "dot-err", "err"],
  interrupted: [CirclePause, "Interrupted", "dot-idle", "muted"],
  idle: [Circle, "Idle", "state-idle", "muted"],
  stopped: [Square, "Stopped", "state-stopped", "stopped"],
  exited: [LogOut, "Exited", "state-exited", "exited"],
} as const;

function details(state: DisplayState, exitCode?: number | null) {
  if (state === "exited" && exitCode != null && exitCode !== 0) {
    return [OctagonAlert, `Exit ${exitCode}`, "dot-err", "err"] as const;
  }
  return states[state];
}

type Props = { state: DisplayState; exitCode?: number | null };
export function sessionStateLabel(state: DisplayState, exitCode?: number | null) {
  return details(state, exitCode)[1];
}

export function sessionStateDescription(s: SessionSummary, state: DisplayState) {
  const exitCode = sessionExitCode(s);
  const lines: string[] = [sessionStateLabel(state, exitCode)];
  if (state === "offline") lines.push(`Last known: ${sessionStateLabel(displayState(s), exitCode)}`);
  if (state === "running") lines.push("Turn status unknown");
  const facts = s.facts;
  if (facts && facts.source !== "none") lines.push(`Source: ${facts.source === "hook" ? "agent hook" : "OSC 7501"}`);
  if (facts?.last_turn_outcome) {
    const { result, at_ms } = facts.last_turn_outcome;
    lines.push(`Last turn: ${result} · ${new Date(at_ms).toLocaleString()}`);
  }
  return lines.join("\n");
}

export function SessionStateGlyph({ state, exitCode }: Props) {
  const [Icon, label, color] = details(state, exitCode);
  return <Icon className={`state-glyph ${color}`} size="1em" aria-label={label} role="img" data-state-glyph={state} />;
}

export function SessionStatePill({ state, exitCode }: Props) {
  const [, label, , color] = details(state, exitCode);
  return <span className={`state-pill state-pill-${color}`}>{label}</span>;
}
