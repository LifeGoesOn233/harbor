import type { SessionSummary } from "../generated";

export function sessionDotClass(state: SessionSummary["state"]): string {
  switch (state) {
    case "working":
      return "dot-ok dot-working dot-pulse";
    case "waiting_approval":
      return "dot-warn dot-pulse";
    case "done":
      return "dot-done";
    case "exited":
      return "dot-err";
    default:
      return "dot-idle";
  }
}
