import { describe, expect, it } from "vitest";
import type { SessionCapabilities, SessionFacts, SessionSummary } from "../generated";
import { displayState, isSessionLive, isSessionStopped, needsAttention, sessionExitCode } from "./sessionStatus";

const LOCAL_CAPS: SessionCapabilities = {
  fs_list: true,
  fs_read: true,
  fs_write: true,
  fs_raw: true,
  fs_search: true,
  paste_image: true,
  git: true,
  forwards: false,
};

function makeFacts(overrides: Partial<SessionFacts> = {}): SessionFacts {
  return {
    generation: "gen-1",
    seq: 1,
    process: "running",
    turn: "idle",
    source: "hook",
    ...overrides,
  };
}

function makeSession(overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id: "sess-1",
    project_id: "proj-1",
    title: "Shell",
    workload: "shell",
    capabilities: LOCAL_CAPS,
    node: { kind: "local" },
    root_path: "/repo",
    preset_id: null,
    command: "bash",
    args: [],
    cwd: "/repo",
    facts: makeFacts(),
    repos: [],
    commands: [],
    forwards: [],
    archived: false,
    created_at: "2026-01-01T00:00:00Z",
    ...overrides,
  };
}

describe("sessionStatus", () => {
  it("maps process states stopped and exited before turn states", () => {
    expect(
      displayState(
        makeSession({
          facts: makeFacts({ process: "stopped", turn: "working" }),
        }),
      ),
    ).toBe("stopped");
    expect(
      displayState(
        makeSession({
          facts: makeFacts({ process: "exited", turn: "ended" }),
        }),
      ),
    ).toBe("exited");
  });

  it("derives isSessionLive, isSessionStopped, and sessionExitCode from facts", () => {
    const running = makeSession({ facts: makeFacts({ process: "running" }) });
    const stopped = makeSession({ facts: makeFacts({ process: "stopped" }) });
    const exited = makeSession({ facts: makeFacts({ process: "exited", exit_code: 7 }) });

    expect(isSessionLive(running)).toBe(true);
    expect(isSessionStopped(running)).toBe(false);
    expect(sessionExitCode(running)).toBeNull();

    expect(isSessionLive(stopped)).toBe(false);
    expect(isSessionStopped(stopped)).toBe(true);
    expect(sessionExitCode(stopped)).toBeNull();

    expect(isSessionLive(exited)).toBe(false);
    expect(isSessionStopped(exited)).toBe(true);
    expect(sessionExitCode(exited)).toBe(7);
  });

  it("maps active turn states accurately", () => {
    expect(displayState(makeSession({ facts: makeFacts({ turn: "approval" }) }))).toBe(
      "waiting_approval",
    );
    expect(displayState(makeSession({ facts: makeFacts({ turn: "blocked" }) }))).toBe("blocked");
    expect(displayState(makeSession({ facts: makeFacts({ turn: "needs_input" }) }))).toBe(
      "needs_input",
    );
    expect(displayState(makeSession({ facts: makeFacts({ turn: "working" }) }))).toBe("working");
    expect(displayState(makeSession({ facts: makeFacts({ turn: "unknown" }) }))).toBe("running");
  });

  it("distinguishes unread vs acknowledged turn outcomes when idle", () => {
    const finishedSession = makeSession({
      id: "s-fin",
      facts: makeFacts({
        generation: "g7",
        turn: "idle",
        last_turn_outcome: { id: "t-1", result: "finished", at_ms: 1000 },
      }),
    });
    expect(displayState(finishedSession, {})).toBe("done");
    expect(displayState(finishedSession, { "s-fin": "g7/t-1" })).toBe("idle");
    expect(displayState(finishedSession, { "s-fin": "g7/t-0" })).toBe("done");

    const failedSession = makeSession({
      id: "s-fail",
      facts: makeFacts({
        generation: "g7",
        turn: "idle",
        last_turn_outcome: { id: "t-2", result: "failed", at_ms: 2000 },
      }),
    });
    expect(displayState(failedSession, {})).toBe("failed");
    expect(displayState(failedSession, { "s-fail": "g7/t-2" })).toBe("idle");

    const interruptedSession = makeSession({
      id: "s-int",
      facts: makeFacts({
        generation: "g7",
        turn: "idle",
        last_turn_outcome: { id: "t-3", result: "interrupted", at_ms: 3000 },
      }),
    });
    expect(displayState(interruptedSession, {})).toBe("interrupted");
    expect(displayState(interruptedSession, { "s-int": "g7/t-3" })).toBe("idle");

    const cleanIdle = makeSession({
      facts: makeFacts({ turn: "idle", last_turn_outcome: undefined }),
    });
    expect(displayState(cleanIdle, {})).toBe("idle");
  });

  it("marks only approval, needs_input, and blocked as needsAttention", () => {
    expect(needsAttention("waiting_approval")).toBe(true);
    expect(needsAttention("needs_input")).toBe(true);
    expect(needsAttention("blocked")).toBe(true);

    for (const s of [
      "idle",
      "working",
      "running",
      "done",
      "failed",
      "interrupted",
      "stopped",
      "exited",
      "offline",
    ] as const) {
      expect(needsAttention(s)).toBe(false);
    }
  });
});
