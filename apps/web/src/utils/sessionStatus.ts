import { createContext, useContext, useEffect, useState } from "react";
import type { SessionSummary } from "../generated";
import { loadReadResults, saveReadResults } from "./storage";

export type DisplayState =
  | "working"
  | "waiting_approval"
  | "idle"
  | "done"
  | "stopped"
  | "exited"
  | "needs_input"
  | "blocked"
  | "running"
  | "failed"
  | "interrupted"
  | "offline";

type ReadResults = Record<string, string>;
export const SessionStatusContext = createContext<(s: SessionSummary) => DisplayState>(displayState);

function resultKey(session: SessionSummary) {
  const outcome = session.facts.last_turn_outcome;
  return outcome && `${session.facts.generation}/${outcome.id}`;
}

export function isSessionStopped(session: SessionSummary): boolean {
  return session.facts.process !== "running";
}

export function isSessionLive(session: SessionSummary): boolean {
  return session.facts.process === "running";
}

export function sessionExitCode(session: SessionSummary): number | null {
  return session.facts.exit_code ?? null;
}

export function displayState(session: SessionSummary, readResults: ReadResults = {}): DisplayState {
  const facts = session.facts;
  if (facts.process !== "running") return facts.process;
  const result = facts.last_turn_outcome;
  switch (facts.turn) {
    case "approval": return "waiting_approval";
    case "blocked": case "needs_input": case "working": return facts.turn;
    case "unknown": return "running";
    case "idle":
      if (!result || readResults[session.id] === resultKey(session)) return "idle";
      break;
  }
  if (result?.result === "interrupted" || result?.result === "failed") return result.result;
  return "done";
}

export function needsAttention(state: DisplayState) {
  return state === "waiting_approval" || state === "needs_input" || state === "blocked";
}

export function useDisplayState() {
  return useContext(SessionStatusContext);
}

// A tab remembers which result it has seen independently of other Hub clients.
export function useReadResults(scope: string, watched: SessionSummary | null) {
  const [state, setState] = useState<{ scope: string; read: ReadResults }>(() => ({
    scope,
    read: loadReadResults(scope),
  }));
  const sessionId = watched?.id;
  const key = watched && resultKey(watched);
  useEffect(() => {
    setState((prev) =>
      prev.scope === scope ? prev : { scope, read: loadReadResults(scope) },
    );
  }, [scope]);
  useEffect(() => {
    if (!sessionId || !key) return;
    const acknowledge = () => {
      if (!document.hasFocus() || document.hidden) return;
      setState((prev) => {
        if (prev.scope !== scope || prev.read[sessionId] === key) return prev;
        return { scope, read: { ...prev.read, [sessionId]: key } };
      });
    };
    acknowledge();
    window.addEventListener("focus", acknowledge);
    document.addEventListener("visibilitychange", acknowledge);
    return () => {
      window.removeEventListener("focus", acknowledge);
      document.removeEventListener("visibilitychange", acknowledge);
    };
  }, [scope, sessionId, key]);
  useEffect(() => {
    if (state.scope === scope) {
      saveReadResults(scope, state.read);
    }
  }, [state, scope]);
  return state.scope === scope ? state.read : loadReadResults(scope);
}
