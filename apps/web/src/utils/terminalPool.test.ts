import { describe, expect, it } from "vitest";
import { computeMountedTerminalIds } from "./terminalPool";

describe("terminalPool", () => {
  it("keeps visible terminals first and caps hidden open (12) and hidden closed (8) MRU slots", () => {
    const visible = new Set(["s-vis-1", "s-vis-2"]);
    const openIds = Array.from({ length: 13 }, (_, idx) => `s-open-${idx + 1}`);
    const closedIds = Array.from({ length: 9 }, (_, idx) => `s-closed-${idx + 1}`);
    const openTabs = new Set([...visible, ...openIds]);
    const alive = new Set([...openTabs, ...closedIds]);

    const prevOrder = [
      "s-deleted",
      ...openIds.slice(0, 6),
      ...closedIds.slice(0, 4),
      ...openIds.slice(6),
      ...closedIds.slice(4),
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

    // Hidden open capped at 12 (s-open-13 dropped).
    expect(mounted).toContain("s-open-12");
    expect(mounted).not.toContain("s-open-13");

    // Hidden closed capped at 8 (s-closed-9 dropped).
    expect(mounted).toContain("s-closed-8");
    expect(mounted).not.toContain("s-closed-9");
  });

  it("mounts visible stopped sessions while immediately evicting hidden stopped sessions", () => {
    const mounted = computeMountedTerminalIds({
      prevOrder: ["s-live-closed", "s-stopped-hidden", "s-stopped-open"],
      visibleIds: new Set(["s-stopped-visible"]),
      openTabSessionIds: new Set(["s-stopped-visible", "s-stopped-open"]),
      aliveActiveIds: new Set([
        "s-stopped-visible",
        "s-live-closed",
        "s-stopped-hidden",
        "s-stopped-open",
      ]),
      warmableHiddenIds: new Set(["s-live-closed"]),
    });

    expect(mounted).toEqual(["s-stopped-visible", "s-live-closed"]);
  });
});
