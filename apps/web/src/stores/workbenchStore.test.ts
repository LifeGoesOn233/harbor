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

  it("restores pre-maximize sidebars when switching Hubs and prevents archived session ghost tabs", async () => {
    const store = useWorkbenchStore.getState();
    expect(store.showLeft).toBe(true);
    expect(store.showRight).toBe(true);

    store.toggleMaximizeStage();
    expect(useWorkbenchStore.getState().stageMaximized).toBe(true);
    expect(useWorkbenchStore.getState().showLeft).toBe(false);
    expect(useWorkbenchStore.getState().showRight).toBe(false);

    useWorkbenchStore.getState().hydrateForScope(":http://remote:4747");
    expect(useWorkbenchStore.getState().stageMaximized).toBe(false);
    expect(useWorkbenchStore.getState().showLeft).toBe(true);
    expect(useWorkbenchStore.getState().showRight).toBe(true);

    const { useHubStore } = await import("./hubStore");
    const { workbenchActions } = await import("./workbenchActions");
    useHubStore.setState({
      sessions: [
        {
          id: "arch-1",
          project_id: "proj-1",
          title: "Archived",
          workload: "shell",
          node: { kind: "local" },
          root_path: "/repo",
          preset_id: null,
          command: "bash",
          args: [],
          cwd: "/repo",
          repos: [],
          commands: [],
          forwards: [],
          archived: true,
          created_at: "2026-01-01T00:00:00Z",
          facts: {
            generation: "g1",
            seq: 1,
            process: "stopped",
            turn: "unknown",
            source: "none",
          },
          capabilities: {
            fs_list: true,
            fs_read: true,
            fs_write: true,
            fs_raw: true,
            fs_search: true,
            paste_image: false,
            git: false,
            forwards: false,
          },
        },
      ],
    });
    workbenchActions.selectSession("proj-1", "arch-1");
    expect(useWorkbenchStore.getState().layouts["proj-1"]).toBeUndefined();
  });
});
