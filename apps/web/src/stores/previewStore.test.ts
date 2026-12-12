import { beforeEach, describe, expect, it, vi } from "vitest";
import { savePersistedPreviewEntries } from "../utils/previewState";

const apiMocks = vi.hoisted(() => ({
  readSessionFile: vi.fn(),
  getSessionGitDiff: vi.fn(),
  getSessionGitCommitDiff: vi.fn(),
  getSessionGitStructuredDiff: vi.fn(),
}));

vi.mock("../api/client", () => ({
  getActiveDaemonProfile: () => ({ id: "default", name: "Local Hub", url: "" }),
  hubScopeKey: (p: { id: string; url: string }) => (p.id === "default" ? "" : `:${p.url}`),
  harborApi: apiMocks,
}));

describe("previewStore", () => {
  beforeEach(async () => {
    window.localStorage.clear();
    vi.clearAllMocks();
    const { usePreviewStore } = await import("./previewStore");
    usePreviewStore.getState().hydrateForScope("");
  });

  it("keeps more than 12 concurrent preview entries without truncation", async () => {
    apiMocks.readSessionFile.mockImplementation(async (_sid: string, relPath: string) => ({
      rel_path: relPath,
      size: 10,
      is_binary: false,
      truncated: false,
      content: `content:${relPath}`,
    }));

    const { usePreviewStore } = await import("./previewStore");
    const store = usePreviewStore.getState();

    await Promise.all(
      Array.from({ length: 15 }, (_, idx) =>
        store.loadPreview("s1", { kind: "file", relPath: `file-${idx}.ts` }),
      ),
    );
    store.flushPersist();

    expect(Object.keys(usePreviewStore.getState().entries)).toHaveLength(15);
    expect(usePreviewStore.getState().entries["s1::file::file-0.ts"]?.target).not.toBeNull();
    expect(usePreviewStore.getState().entries["s1::file::file-14.ts"]?.target).not.toBeNull();

    // Hydrate from persisted storage cleanly without losing any of the 15 tabs.
    savePersistedPreviewEntries(usePreviewStore.getState().entries, {}, "");
    usePreviewStore.getState().hydrateForScope("");
    expect(Object.keys(usePreviewStore.getState().entries)).toHaveLength(15);
  });

  it("aborts stale in-flight request when loadPreview reloads the same entry", async () => {
    const signals: AbortSignal[] = [];
    let rejectFirst!: (err: unknown) => void;
    apiMocks.readSessionFile
      .mockImplementationOnce(
        (_sid: string, _relPath: string, signal?: AbortSignal) =>
          new Promise((_, rej) => {
            if (signal) signals.push(signal);
            rejectFirst = rej;
          }),
      )
      .mockImplementationOnce(async (_sid: string, relPath: string, signal?: AbortSignal) => {
        if (signal) signals.push(signal);
        return {
          rel_path: relPath,
          size: 5,
          is_binary: false,
          truncated: false,
          content: "fresh",
        };
      });

    const { usePreviewStore } = await import("./previewStore");
    const first = usePreviewStore
      .getState()
      .loadPreview("s1", { kind: "file", relPath: "notes.md" });
    expect(signals).toHaveLength(1);
    expect(signals[0]?.aborted).toBe(false);

    const second = usePreviewStore
      .getState()
      .loadPreview("s1", { kind: "file", relPath: "notes.md" });
    expect(signals[0]?.aborted).toBe(true);

    rejectFirst(new DOMException("Aborted", "AbortError"));
    await Promise.all([first, second]);

    const entry = usePreviewStore.getState().entries["s1::file::notes.md"];
    expect(entry?.error).toBeNull();
    expect(entry?.target?.kind).toBe("file");
    if (entry?.target?.kind === "file") {
      expect(entry.target.data.content).toBe("fresh");
    }
  });

  it("preserves draftContent/editing across views and scopes scrollToLineTarget", async () => {
    apiMocks.readSessionFile.mockResolvedValue({
      rel_path: "README.md",
      size: 5,
      is_binary: false,
      truncated: false,
      content: "hello",
    });

    const { usePreviewStore } = await import("./previewStore");
    await usePreviewStore
      .getState()
      .loadPreview("s1", { kind: "file", relPath: "README.md" });

    usePreviewStore.getState().setDraft("s1", "file::README.md", "edited text", true);
    expect(usePreviewStore.getState().entries["s1::file::README.md"]?.draftContent).toBe(
      "edited text",
    );
    expect(usePreviewStore.getState().entries["s1::file::README.md"]?.editing).toBe(true);

    usePreviewStore.getState().markFileSaved("s1", "README.md", "edited text", 11);
    expect(usePreviewStore.getState().entries["s1::file::README.md"]?.editing).toBe(false);
    expect(usePreviewStore.getState().entries["s1::file::README.md"]?.draftContent).toBeNull();

    usePreviewStore.getState().requestScrollToLine("s1", "file::README.md", 42);
    expect(usePreviewStore.getState().scrollToLineTarget).toMatchObject({
      sessionId: "s1",
      previewKey: "file::README.md",
      line: 42,
    });
  });

  it("bounds closed clean preview cache while protecting open tabs and unsaved drafts", async () => {
    apiMocks.readSessionFile.mockImplementation(async (_sid: string, relPath: string) => ({
      rel_path: relPath,
      size: 12,
      is_binary: false,
      truncated: false,
      content: `body:${relPath}`,
    }));

    const { MAX_CLOSED_PREVIEW_CACHE, usePreviewStore } = await import("./previewStore");
    const { useWorkbenchStore } = await import("./workbenchStore");
    useWorkbenchStore.getState().hydrateForScope("");

    const store = usePreviewStore.getState();
    const openKeys: string[] = [];

    // Open 15 pinned tabs, keeping dirty drafts on the first two.
    for (let i = 0; i < 15; i++) {
      const relPath = `open-${i}.ts`;
      openKeys.push(`s1::file::${relPath}`);
      await store.loadPreview("s1", { kind: "file", relPath });
    }
    store.setDraft("s1", "file::open-0.ts", "unsaved-0", true);
    store.setDraft("s1", "file::open-1.ts", "unsaved-1", true);

    // Browse 100 ephemeral closed files in sequence and prune against the 15 open tabs.
    const openSet = new Set(openKeys);
    for (let i = 0; i < 100; i++) {
      await store.loadPreview("s1", { kind: "file", relPath: `ephemeral-${i}.ts` });
      store.pruneClosedEntries(openSet);
    }

    const entries = usePreviewStore.getState().entries;
    // Bound holds: 15 open tabs + <= MAX_CLOSED_PREVIEW_CACHE closed clean tabs.
    expect(Object.keys(entries).length).toBeLessThanOrEqual(15 + MAX_CLOSED_PREVIEW_CACHE);
    for (const k of openKeys) {
      expect(entries[k]).toBeDefined();
    }
    expect(entries["s1::file::open-0.ts"]?.draftContent).toBe("unsaved-0");
    expect(entries["s1::file::open-1.ts"]?.draftContent).toBe("unsaved-1");
    // Oldest closed clean files were evicted while newest closed files remain cached.
    expect(entries["s1::file::ephemeral-0.ts"]).toBeUndefined();
    expect(entries["s1::file::ephemeral-99.ts"]).toBeDefined();
  });

  it("clears scrollToLineTarget on consume, cleans closed/scroll metadata on removeSessions, and skips viewMeta update on failed load", async () => {
    const { usePreviewStore } = await import("./previewStore");
    const { useWorkbenchStore } = await import("./workbenchStore");
    useWorkbenchStore.getState().hydrateForScope("");

    apiMocks.readSessionFile.mockRejectedValueOnce(new Error("read failed"));
    const loadedFail = await usePreviewStore
      .getState()
      .loadPreview("s1", { kind: "file", relPath: "fail.ts" });
    expect(loadedFail).toBe(false);

    // openPreviewInWorkbench must NOT apply viewMeta/scrollToLineTarget if loadPreview failed.
    apiMocks.readSessionFile.mockRejectedValueOnce(new Error("read failed"));
    useWorkbenchStore
      .getState()
      .openPreviewInWorkbench("s1", "proj-1", { kind: "file", relPath: "fail.ts" }, [], {
        startLine: 55,
      });
    await new Promise((r) => setTimeout(r, 10));
    expect(usePreviewStore.getState().scrollToLineTarget).toBeNull();

    // Clear scrollToLineTarget once consumed.
    usePreviewStore.getState().requestScrollToLine("s1", "file::ok.ts", 12);
    const seq = usePreviewStore.getState().scrollToLineTarget!.seq;
    usePreviewStore.getState().clearScrollToLine(seq);
    expect(usePreviewStore.getState().scrollToLineTarget).toBeNull();

    // removeSessions cleans lastClosedPreview & scrollToLineTarget belonging to removed session.
    usePreviewStore.getState().setLastClosedPreview({
      projectId: "proj-1",
      sessionId: "s1",
      descriptor: { kind: "file", relPath: "ok.ts" },
    });
    usePreviewStore.getState().requestScrollToLine("s1", "file::ok.ts", 9);
    usePreviewStore.getState().removeSessions(["s1"]);
    expect(usePreviewStore.getState().lastClosedPreview).toBeNull();
    expect(usePreviewStore.getState().scrollToLineTarget).toBeNull();
  });
});
