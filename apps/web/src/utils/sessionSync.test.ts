import { describe, expect, it } from "vitest";
import type { SessionFacts, SessionSummary } from "../generated";
import {
  SupersededGenerationTracker,
  mergeMonotonicFacts,
  mergeSessionSnapshot,
} from "./sessionSync";

function makeFacts(overrides?: Partial<SessionFacts>): SessionFacts {
  return {
    generation: "g1",
    seq: 1,
    process: "running",
    turn: "unknown",
    source: "none",
    ...overrides,
  };
}

function makeSession(
  id: string,
  projectId: string,
  createdAt: string,
  factsOverrides?: Partial<SessionFacts>,
): SessionSummary {
  return {
    id,
    project_id: projectId,
    title: id,
    workload: "shell",
    capabilities: {
      fs_list: true,
      fs_read: true,
      fs_raw: true,
      fs_write: true,
      fs_search: true,
      paste_image: true,
      git: false,
      forwards: false,
    },
    node: { kind: "local" },
    root_path: "/tmp",
    cwd: "/tmp",
    preset_id: "shell",
    command: "/bin/sh",
    args: [],
    facts: makeFacts(factsOverrides),
    repos: [],
    commands: [],
    forwards: [],
    archived: false,
    created_at: createdAt,
  };
}

describe("sessionSync", () => {
  it("preserves newer scoped project additions and deletions against a delayed full snapshot", () => {
    const s1 = makeSession("s1", "p1", "2026-01-01T00:00:00Z");
    const s2 = makeSession("s2", "p1", "2026-01-01T00:01:00Z");
    const p2Old = makeSession("s3", "p2", "2026-01-01T00:02:00Z");
    const p2New = makeSession("s4", "p2", "2026-01-01T00:03:00Z");

    // Current UI already reflects scoped snapshot req=2 for p1 ([s1, s2]).
    const current = [s1, s2, p2Old];
    // Delayed full snapshot req=1 has stale p1 ([s1] without s2) and fresh p2 ([p2New]).
    const merged = mergeSessionSnapshot({
      current,
      snapshot: [s1, p2New],
      scope: undefined,
      request: 1,
      initialGenerations: new Map([
        ["s1", "g1"],
        ["s2", "g1"],
        ["s3", "g1"],
      ]),
      scopedWatermarks: { p1: 2 },
    });

    expect(merged.map((s) => s.id)).toEqual(["s1", "s2", "s4"]);

    // Delayed full snapshot req=1 also must not resurrect a session deleted by scoped req=2.
    const afterDelete = mergeSessionSnapshot({
      current: [p2Old],
      snapshot: [s1, p2New],
      scope: undefined,
      request: 1,
      initialGenerations: new Map([["s3", "g1"]]),
      scopedWatermarks: { p1: 2 },
    });
    expect(afterDelete.map((s) => s.id)).toEqual(["s4"]);

    // Newer full snapshot req=3 supersedes scoped req=2.
    const superseded = mergeSessionSnapshot({
      current,
      snapshot: [s1, p2New],
      scope: undefined,
      request: 3,
      initialGenerations: new Map(),
      scopedWatermarks: { p1: 2 },
    });
    expect(superseded.map((s) => s.id)).toEqual(["s1", "s4"]);
  });

  it("merges facts monotonically within a generation and accepts new generations", () => {
    const exited = makeFacts({ generation: "g1", seq: 4, process: "exited", exit_code: 7 });
    const staleRunning = makeFacts({ generation: "g1", seq: 2, process: "running" });
    expect(mergeMonotonicFacts(exited, staleRunning)).toEqual(exited);

    const newerGeneration = makeFacts({ generation: "g2", seq: 0, process: "running" });
    expect(mergeMonotonicFacts(exited, newerGeneration)).toEqual(newerGeneration);
  });

  it("rejects delayed stopped facts from superseded generations", () => {
    const superseded = new SupersededGenerationTracker();
    const g1Running = makeFacts({ generation: "g1", seq: 2, process: "running" });
    const g2Running = makeFacts({ generation: "g2", seq: 0, process: "running" });
    const merged = mergeMonotonicFacts(g1Running, g2Running, { sessionId: "s1", superseded });
    expect(merged).toEqual(g2Running);
    expect(superseded.isSuperseded("s1", "g1")).toBe(true);

    // Delayed event or snapshot from superseded g1 must never revert g2 back to stopped.
    const lateG1Stopped = makeFacts({ generation: "g1", seq: 99, process: "stopped" });
    expect(mergeMonotonicFacts(g2Running, lateG1Stopped, { sessionId: "s1", superseded })).toEqual(
      g2Running,
    );
  });
});
