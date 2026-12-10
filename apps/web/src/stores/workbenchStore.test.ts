import { beforeEach, describe, expect, it } from "vitest";
import { findTabLocation, focusOrOpenTerminalTab, listPanes } from "../utils/workbenchLayout";
import { deriveWorkbenchContext } from "./workbenchSelectors";
import { GLOBAL_SURFACE_KEY, useWorkbenchStore } from "./workbenchStore";

describe("workbenchStore global vs project surfaces", () => {
  beforeEach(() => {
    window.localStorage.clear();
    useWorkbenchStore.getState().hydrateForScope("");
  });

  it("renders global surface tabs even when there are no projects or sessions and preserves both surface layouts", () => {
    const store = useWorkbenchStore.getState();
    store.setActiveSurface("global");
    store.openSurfaceInWorkbench(
      GLOBAL_SURFACE_KEY,
      {
        id: "surface:inbox",
        kind: "surface",
        surfaceId: "inbox",
        title: "Agent Inbox",
      },
      [],
    );

    const globalCtx = deriveWorkbenchContext(
      [],
      [],
      useWorkbenchStore.getState().activeProjectId,
      useWorkbenchStore.getState().layouts,
      useWorkbenchStore.getState().activeSurface,
    );
    expect(globalCtx.activeSurface).toBe("global");
    expect(globalCtx.activeLayoutKey).toBe(GLOBAL_SURFACE_KEY);
    expect(findTabLocation(globalCtx.currentLayout.root, "surface:inbox")?.tab).toMatchObject({
      kind: "surface",
      surfaceId: "inbox",
      title: "Agent Inbox",
    });

    // Switch back to project surface, update a project layout, then return to global surface.
    store.setActiveSurface("project");
    store.setActiveProjectId("proj-1");
    store.updateLayout(
      "proj-1",
      (prev) =>
        focusOrOpenTerminalTab(prev, "sess-1", { preview: false }),
      [],
    );
    store.setActiveSurface("global");

    const returnedCtx = deriveWorkbenchContext(
      [],
      [],
      useWorkbenchStore.getState().activeProjectId,
      useWorkbenchStore.getState().layouts,
      useWorkbenchStore.getState().activeSurface,
    );
    expect(listPanes(returnedCtx.currentLayout.root)[0]?.tabs.map((t) => t.id)).toEqual([
      "surface:inbox",
    ]);
  });
});
