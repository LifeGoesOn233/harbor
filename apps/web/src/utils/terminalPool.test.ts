import { describe, expect, it } from "vitest";
import { computeMountedTerminalIds } from "./terminalPool";

describe("terminalPool", () => {
  it("keeps visible terminals first and caps hidden open (6) and hidden closed (2) MRU slots", () => {
    const visible = new Set(["s-vis-1", "s-vis-2"]);
    const openTabs = new Set([
      "s-vis-1",
      "s-vis-2",
      "s-open-1",
      "s-open-2",
      "s-open-3",
      "s-open-4",
      "s-open-5",
      "s-open-6",
      "s-open-7",
    ]);
    const alive = new Set([
      ...openTabs,
      "s-closed-1",
      "s-closed-2",
      "s-closed-3",
    ]);

    const prevOrder = [
      "s-deleted",
      "s-open-1",
      "s-closed-1",
      "s-open-2",
      "s-open-3",
      "s-closed-2",
      "s-open-4",
      "s-open-5",
      "s-closed-3",
      "s-open-6",
      "s-open-7",
      "s-vis-1",
    ];

    const mounted = computeMountedTerminalIds({
      prevOrder,
      visibleIds: visible,
      openTabSessionIds: openTabs,
      aliveActiveIds: alive,
    });

    // Deleted session evicted immediately; visible promoted to front.
    expect(mounted).not.toContain("s-deleted");
    expect(mounted.slice(0, 2)).toEqual(["s-vis-1", "s-vis-2"]);

    // Hidden open capped at 6 (s-open-7 dropped).
    expect(mounted).toContain("s-open-6");
    expect(mounted).not.toContain("s-open-7");

    // Hidden closed capped at 2 (s-closed-3 dropped).
    expect(mounted).toContain("s-closed-1");
    expect(mounted).toContain("s-closed-2");
    expect(mounted).not.toContain("s-closed-3");
  });
});
