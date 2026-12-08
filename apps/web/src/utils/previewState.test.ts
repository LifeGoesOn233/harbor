import { beforeEach, describe, expect, it } from "vitest";
import {
  DEFAULT_PREVIEW_VISIBLE_LINES,
  EMPTY_PREVIEW_VIEW,
  descriptorShortLabel,
  descriptorsEqual,
  loadPersistedPreviews,
  previewDescriptorKey,
  previewTargetsEqual,
  savePersistedPreviews,
  type PreviewDescriptor,
  type SessionPreviewState,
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

  it("round-trips persisted previews with scrollMap, scope isolation, and sanitization", () => {
    const readmeDesc: PreviewDescriptor = { kind: "file", relPath: "README.md" };
    const appDesc: PreviewDescriptor = { kind: "file", relPath: "src/App.tsx" };
    const diffDesc: PreviewDescriptor = {
      kind: "diff",
      repoRelPath: ".",
      filePath: "src/App.tsx",
      staged: false,
    };

    const tabs = [readmeDesc, appDesc, diffDesc].map((descriptor, idx) => ({
      key: previewDescriptorKey(descriptor)!,
      descriptor,
      target: null,
      loading: false,
      error: null,
      view: {
        ...EMPTY_PREVIEW_VIEW,
        scrollTop: idx * 25,
        visibleLines: DEFAULT_PREVIEW_VISIBLE_LINES + idx,
        ...(descriptor.kind === "file" ? { markdownView: "source" as const } : { diffMode: "split" as const }),
      },
    }));

    const map: Record<string, SessionPreviewState> = {
      __none__: {
        open: true,
        target: null,
        descriptor: appDesc,
        loading: false,
        error: null,
        view: EMPTY_PREVIEW_VIEW,
      },
      s1: {
        open: true,
        target: null,
        descriptor: diffDesc,
        loading: false,
        error: null,
        view: {
          ...EMPTY_PREVIEW_VIEW,
          scrollTop: 50,
          selStart: 10,
          selEnd: 20,
          diffMode: "split",
        },
        tabs,
        activeTabKey: previewDescriptorKey(diffDesc),
      },
    };

    savePersistedPreviews(
      map,
      {
        [`s1::${previewDescriptorKey(readmeDesc)}`]: 120,
        [`s1::${previewDescriptorKey(diffDesc)}`]: 420,
      },
      "::hub-a",
    );

    expect(loadPersistedPreviews("::hub-b")).toEqual({});

    const loaded = loadPersistedPreviews("::hub-a");
    expect(loaded.__none__).toBeUndefined();
    expect(loaded.s1.open).toBe(true);
    expect(loaded.s1.descriptor).toEqual(diffDesc);
    expect(loaded.s1.view.scrollTop).toBe(420);
    expect(loaded.s1.view.diffMode).toBe("split");
    expect(loaded.s1.tabs?.map((t) => t.descriptor)).toEqual([readmeDesc, appDesc, diffDesc]);
    expect(loaded.s1.tabs?.[0]?.view.scrollTop).toBe(120);
    expect(loaded.s1.tabs?.[2]?.view.scrollTop).toBe(420);

    window.localStorage.setItem(
      "harbor.sessionPreviews.v1::hub-a",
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
    const sanitized = loadPersistedPreviews("::hub-a");
    expect(sanitized.bad0).toBeUndefined();
    expect(sanitized.bad1?.open).toBe(false);
    expect(sanitized.bad1?.descriptor).toBeNull();
    expect(sanitized.s2.view).toEqual({
      scrollTop: 0,
      visibleLines: DEFAULT_PREVIEW_VISIBLE_LINES,
      selStart: null,
      selEnd: null,
      markdownView: "rendered",
    });
  });
});
