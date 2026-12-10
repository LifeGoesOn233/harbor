import { beforeEach, describe, expect, it } from "vitest";
import {
  cleanupProjectStorage,
  collapsedProjectPrefix,
  loadCollapsedProjects,
  loadReadResults,
  saveReadResults,
  sessionPreviewsKey,
  setCollapsedProject,
  workbenchLayoutsKey,
} from "./storage";

describe("storage utilities", () => {
  beforeEach(() => {
    window.localStorage.clear();
    window.sessionStorage.clear();
  });

  it("constructs hub-scoped storage keys", () => {
    expect(workbenchLayoutsKey("")).toBe("harbor.workbenchLayouts.v3");
    expect(workbenchLayoutsKey(":http://hub:4321")).toBe(
      "harbor.workbenchLayouts.v3:http://hub:4321",
    );
    expect(sessionPreviewsKey("")).toBe("harbor.sessionPreviews.v1");
    expect(collapsedProjectPrefix("")).toBe("harbor.collapsedProject.v1:default:");
  });

  it("migrates legacy origin-keyed collapsed projects on default scope", () => {
    const legacyKey = `harbor.collapsedProject.v1:${encodeURIComponent("http://localhost:4321")}:proj-1`;
    window.localStorage.setItem(legacyKey, "1");

    const loaded = loadCollapsedProjects("", "http://localhost:4321");
    expect(loaded).toEqual({ "proj-1": true });
    expect(window.localStorage.getItem(legacyKey)).toBeNull();
    expect(
      window.localStorage.getItem(`${collapsedProjectPrefix("")}proj-1`),
    ).toBe("1");

    setCollapsedProject("", "proj-1", false);
    expect(loadCollapsedProjects("")).toEqual({});
  });

  it("persists read results per hub scope in sessionStorage", () => {
    saveReadResults("", { s1: "turn-1" });
    saveReadResults(":http://remote:4321", { s1: "turn-9" });

    expect(loadReadResults("")).toEqual({ s1: "turn-1" });
    expect(loadReadResults(":http://remote:4321")).toEqual({ s1: "turn-9" });
  });

  it("cleans up deleted project layouts, collapsed flag, and orphaned previews", () => {
    window.localStorage.setItem(`${collapsedProjectPrefix("")}proj-1`, "1");
    window.localStorage.setItem(
      workbenchLayoutsKey(""),
      JSON.stringify({ "proj-1": { root: {}, focusedPaneId: "p1" }, "proj-2": { root: {}, focusedPaneId: "p2" } }),
    );
    window.localStorage.setItem(
      sessionPreviewsKey(""),
      JSON.stringify({
        s1: { tabs: [{ key: "file::README.md", descriptor: { kind: "file", relPath: "README.md" }, view: {} }] },
        s2: { tabs: [{ key: "file::other.md", descriptor: { kind: "file", relPath: "other.md" }, view: {} }] },
      }),
    );

    cleanupProjectStorage("", "proj-1", ["s1"]);

    expect(window.localStorage.getItem(`${collapsedProjectPrefix("")}proj-1`)).toBeNull();
    const layouts = JSON.parse(window.localStorage.getItem(workbenchLayoutsKey("")) ?? "{}");
    expect(Object.keys(layouts)).toEqual(["proj-2"]);
    const previews = JSON.parse(window.localStorage.getItem(sessionPreviewsKey("")) ?? "{}");
    expect(Object.keys(previews)).toEqual(["s2"]);
  });
});
