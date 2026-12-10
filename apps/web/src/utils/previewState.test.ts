import { beforeEach, describe, expect, it } from "vitest";
import {
  DEFAULT_PREVIEW_VISIBLE_LINES,
  EMPTY_PREVIEW_VIEW,
  descriptorShortLabel,
  descriptorsEqual,
  loadPersistedPreviewEntries,
  previewDescriptorKey,
  previewEntryId,
  previewTargetsEqual,
  savePersistedPreviewEntries,
  type PreviewDescriptor,
  type PreviewDocumentEntry,
} from "./previewState";

describe("previewState", () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  it("builds deterministic keys, labels, and descriptor comparisons", () => {
    const fileDesc: PreviewDescriptor = { kind: "file", relPath: "src/main.rs" };
    const diffFile: PreviewDescriptor = {
      kind: "diff",
      repoRelPath: "apps/web",
      filePath: "src/App.tsx",
      staged: true,
    };
    const commitDiff: PreviewDescriptor = {
      kind: "diff",
      repoRelPath: ".",
      staged: false,
      commit: "abcdef1234567890",
    };

    expect(previewDescriptorKey(null)).toBeNull();
    expect(previewDescriptorKey(fileDesc)).toBe("file::src/main.rs");
    expect(previewDescriptorKey(diffFile)).toBe("diff::apps/web::src/App.tsx::1::");
    expect(previewDescriptorKey(commitDiff)).toBe("diff::.::::0::abcdef1234567890");

    expect(descriptorsEqual(fileDesc, { kind: "file", relPath: "src/main.rs" })).toBe(true);
    expect(descriptorsEqual(fileDesc, diffFile)).toBe(false);

    expect(descriptorShortLabel(fileDesc)).toBe("main.rs");
    expect(descriptorShortLabel(diffFile)).toBe("App.tsx (diff)");
    expect(descriptorShortLabel(commitDiff)).toBe("git@abcdef1");
    expect(descriptorShortLabel({ kind: "diff", repoRelPath: ".", staged: false })).toBe(
      "repo (diff)",
    );
  });

  it("compares file and structured diff preview targets accurately", () => {
    const fileTarget = {
      kind: "file" as const,
      data: {
        rel_path: "README.md",
        abs_path: "/repo/README.md",
        size: 5,
        is_binary: false,
        truncated: false,
        content: "hello",
      },
    };
    expect(previewTargetsEqual(fileTarget, { ...fileTarget, data: { ...fileTarget.data } })).toBe(true);
    expect(
      previewTargetsEqual(fileTarget, {
        ...fileTarget,
        data: { ...fileTarget.data, content: "changed" },
      }),
    ).toBe(false);

    const diffA = {
      kind: "diff" as const,
      data: {
        repo_rel_path: ".",
        file_path: "a.ts",
        staged: false,
        commit: null,
        diff: "@@ -1 +1 @@",
      },
      structured: {
        repo_rel_path: ".",
        file_path: "a.ts",
        staged: false,
        commit: null,
        commit_subject: null,
        commit_author: null,
        commit_date: null,
        truncated_files: false,
        files: [
          {
            path: "a.ts",
            old_path: null,
            status: "modified" as const,
            old_content: "a",
            new_content: "b",
            is_binary: false,
            truncated: false,
            additions: 1,
            deletions: 1,
          },
        ],
      },
    };
    expect(previewTargetsEqual(diffA, structuredClone(diffA))).toBe(true);
    const diffB = structuredClone(diffA);
    diffB.structured!.files[0].new_content = "c";
    expect(previewTargetsEqual(diffA, diffB)).toBe(false);
  });

  it("round-trips >12 preview entries per session without truncation, migrates legacy entries, and preserves scope isolation", () => {
    const entries: Record<string, PreviewDocumentEntry> = {};
    const scrollMap: Record<string, number> = {};
    for (let i = 0; i < 15; i++) {
      const desc: PreviewDescriptor = { kind: "file", relPath: `src/file-${i}.ts` };
      const key = previewDescriptorKey(desc)!;
      const id = previewEntryId("s1", key);
      entries[id] = {
        sessionId: "s1",
        previewKey: key,
        descriptor: desc,
        target: null,
        loading: false,
        error: null,
        view: {
          ...EMPTY_PREVIEW_VIEW,
          scrollTop: i * 10,
          visibleLines: DEFAULT_PREVIEW_VISIBLE_LINES + i,
          markdownView: "source",
        },
        draftContent: null,
        editing: false,
      };
      scrollMap[id] = i * 20;
    }

    savePersistedPreviewEntries(entries, scrollMap, ":hub-a");
    expect(loadPersistedPreviewEntries(":hub-b")).toEqual({});

    const loaded = loadPersistedPreviewEntries(":hub-a");
    expect(Object.keys(loaded)).toHaveLength(15);
    expect(loaded[previewEntryId("s1", "file::src/file-0.ts")]?.view.scrollTop).toBe(0);
    expect(loaded[previewEntryId("s1", "file::src/file-14.ts")]?.view.scrollTop).toBe(280);

    // Legacy v1 shape with top-level descriptor and malformed entries migrates cleanly.
    window.localStorage.setItem(
      "harbor.sessionPreviews.v1:hub-a",
      JSON.stringify({
        bad0: "not-an-object",
        bad1: { open: true, descriptor: { kind: "file", relPath: "" }, view: null },
        s2: {
          open: false,
          descriptor: { kind: "file", relPath: "notes.md" },
          view: { scrollTop: -10, selStart: null, selEnd: 5, markdownView: "rendered" },
        },
      }),
    );
    const sanitized = loadPersistedPreviewEntries(":hub-a");
    expect(Object.keys(sanitized)).toEqual([previewEntryId("s2", "file::notes.md")]);
    expect(sanitized[previewEntryId("s2", "file::notes.md")]?.view).toEqual({
      scrollTop: 0,
      visibleLines: DEFAULT_PREVIEW_VISIBLE_LINES,
      selStart: null,
      selEnd: null,
      markdownView: "rendered",
    });
  });
});
