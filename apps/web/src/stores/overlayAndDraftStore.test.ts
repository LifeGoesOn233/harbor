import { beforeEach, describe, expect, it } from "vitest";
import { useDraftStore, selectSessionDraftItems } from "./draftStore";
import { selectHasBlockingOverlay, useOverlayStore } from "./overlayStore";

describe("overlayStore and draftStore", () => {
  beforeEach(() => {
    useOverlayStore.getState().resetOverlays();
    useDraftStore.getState().reset();
  });

  it("computes selectHasBlockingOverlay across modals, popovers, drag state, and context menus", () => {
    expect(selectHasBlockingOverlay(useOverlayStore.getState())).toBe(false);

    useOverlayStore.getState().openSettings();
    expect(selectHasBlockingOverlay(useOverlayStore.getState())).toBe(true);
    // Scoped closeModal("newSession") must NOT dismiss an active "settings" modal.
    useOverlayStore.getState().closeModal("newSession");
    expect(useOverlayStore.getState().activeModal).toBe("settings");
    useOverlayStore.getState().closeModal("settings");
    expect(selectHasBlockingOverlay(useOverlayStore.getState())).toBe(false);

    useOverlayStore.getState().togglePopover("run");
    expect(selectHasBlockingOverlay(useOverlayStore.getState())).toBe(true);
    useOverlayStore.getState().closePopover();
    expect(selectHasBlockingOverlay(useOverlayStore.getState())).toBe(false);

    const unregisterA = useOverlayStore.getState().registerContextMenu();
    const unregisterB = useOverlayStore.getState().registerContextMenu();
    expect(useOverlayStore.getState().contextMenuCount).toBe(2);
    expect(selectHasBlockingOverlay(useOverlayStore.getState())).toBe(true);

    // Calling the same unregister twice is idempotent.
    unregisterA();
    unregisterA();
    expect(useOverlayStore.getState().contextMenuCount).toBe(1);
    expect(selectHasBlockingOverlay(useOverlayStore.getState())).toBe(true);
    unregisterB();
    expect(selectHasBlockingOverlay(useOverlayStore.getState())).toBe(false);
  });

  it("manages per-session draft annotations and keeps empty selector referentially stable", () => {
    const emptyA = selectSessionDraftItems(useDraftStore.getState(), "missing");
    const emptyB = selectSessionDraftItems(useDraftStore.getState(), "other");
    expect(emptyA).toBe(emptyB);

    useDraftStore.getState().addAnnotation("s1", {
      id: "ann-1",
      refString: "README.md:10",
      comment: "fix typo",
    });
    expect(selectSessionDraftItems(useDraftStore.getState(), "s1")).toHaveLength(1);

    useDraftStore.getState().removeAnnotation("s1", "ann-1");
    expect(selectSessionDraftItems(useDraftStore.getState(), "s1")).toHaveLength(0);

    useDraftStore.getState().addAnnotation("s1", {
      id: "ann-2",
      refString: "README.md:12",
      comment: "clarify",
    });
    useDraftStore.getState().clearSession("s1");
    expect(useDraftStore.getState().itemsBySession.s1).toBeUndefined();
  });
});
