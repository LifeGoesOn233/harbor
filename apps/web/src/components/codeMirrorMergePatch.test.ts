// @vitest-environment jsdom
import { syntaxHighlighting } from "@codemirror/language";
import { unifiedMergeView } from "@codemirror/merge";
import { Compartment, EditorState } from "@codemirror/state";
import { oneDarkHighlightStyle } from "@codemirror/theme-one-dark";
import { EditorView } from "@codemirror/view";
import { afterEach, describe, expect, it } from "vitest";
import { loadLanguageExtension } from "../utils/cmLanguages";

describe("@codemirror/merge harbor patch", () => {
  const views: EditorView[] = [];

  afterEach(() => {
    while (views.length > 0) {
      views.pop()?.destroy();
    }
    document.body.innerHTML = "";
  });

  it("marks partial-line inline diffs with .cm-inlineFragment without marking full-line replacements", () => {
    const parent = document.createElement("div");
    document.body.appendChild(parent);

    const view = new EditorView({
      parent,
      state: EditorState.create({
        doc: "const alpha = 2;\n// separator\nyyyyyyyy\n",
        extensions: [
          unifiedMergeView({
            original: "const alpha = 1;\n// separator\nxxxxxxxx\n",
            highlightChanges: true,
            gutter: true,
            mergeControls: false,
          }),
        ],
      }),
    });
    views.push(view);

    const inlineChanged = Array.from(
      parent.querySelectorAll(".cm-changedText.cm-inlineFragment"),
    );
    expect(inlineChanged.some((el) => el.textContent === "2")).toBe(true);
    const inlineDeleted = Array.from(
      parent.querySelectorAll(".cm-deletedChunk .cm-deletedText.cm-inlineFragment"),
    );
    expect(inlineDeleted.some((el) => el.textContent === "1")).toBe(true);

    // A full-line replacement without inline partial bounds gets .cm-changedText/.cm-deletedText
    // without .cm-inlineFragment.
    const fullLineChanged = Array.from(parent.querySelectorAll(".cm-changedText")).filter((el) =>
      el.textContent?.includes("yyyyyyyy"),
    );
    expect(fullLineChanged).toHaveLength(1);
    expect(fullLineChanged[0].classList.contains("cm-inlineFragment")).toBe(false);

    const fullLineDeleted = Array.from(parent.querySelectorAll(".cm-deletedChunk .cm-deletedText")).filter(
      (el) => el.textContent?.includes("xxxxxxxx"),
    );
    expect(fullLineDeleted).toHaveLength(1);
    expect(fullLineDeleted[0].classList.contains("cm-inlineFragment")).toBe(false);
  });

  const hasSyntaxHighlightSpan = (root: Element) =>
    Array.from(root.querySelectorAll(".cm-deletedChunk span")).some((el) =>
      el.className
        .trim()
        .split(/\s+/)
        .some((cls) => cls.length > 0 && cls !== "cm-deletedText" && cls !== "cm-inlineFragment"),
    );

  it("respects configurable syntaxHighlightDeletionsMaxLength for deleted chunks", async () => {
    const tsExt = await loadLanguageExtension("sample.ts");
    expect(tsExt).not.toBeNull();

    const longDeletedLines = Array.from(
      { length: 120 },
      (_, idx) => `export const removedItem${idx} = ${idx};`,
    ).join("\n");
    const original = `${longDeletedLines}\nexport const kept = true;\n`;
    expect(original.length).toBeGreaterThan(3200);
    const current = "export const kept = true;\n";

    const mountWithLimit = (limit: number) => {
      const parent = document.createElement("div");
      document.body.appendChild(parent);
      const view = new EditorView({
        parent,
        state: EditorState.create({
          doc: current,
          extensions: [
            syntaxHighlighting(oneDarkHighlightStyle),
            tsExt!,
            unifiedMergeView({
              original,
              mergeControls: false,
              syntaxHighlightDeletions: true,
              syntaxHighlightDeletionsMaxLength: limit,
            }),
          ],
        }),
      });
      views.push(view);
      return parent;
    };

    const allowedParent = mountWithLimit(10_000);
    expect(hasSyntaxHighlightSpan(allowedParent)).toBe(true);

    const cappedParent = mountWithLimit(10);
    expect(cappedParent.querySelector(".cm-deletedChunk")).not.toBeNull();
    expect(hasSyntaxHighlightSpan(cappedParent)).toBe(false);
  });

  it("invalidates cached deleted-chunk widgets when language facet is reconfigured", async () => {
    const tsExt = await loadLanguageExtension("sample.ts");
    expect(tsExt).not.toBeNull();

    const parent = document.createElement("div");
    document.body.appendChild(parent);
    const langComp = new Compartment();

    const view = new EditorView({
      parent,
      state: EditorState.create({
        doc: "export const active = 2;\n",
        extensions: [
          syntaxHighlighting(oneDarkHighlightStyle),
          langComp.of([]),
          unifiedMergeView({
            original: "export const legacyValue = 1;\nexport const active = 2;\n",
            mergeControls: false,
            syntaxHighlightDeletions: true,
          }),
        ],
      }),
    });
    views.push(view);

    expect(parent.querySelector(".cm-deletedChunk")).not.toBeNull();
    expect(hasSyntaxHighlightSpan(parent)).toBe(false);

    view.dispatch({ effects: langComp.reconfigure(tsExt!) });

    expect(hasSyntaxHighlightSpan(parent)).toBe(true);
  });
});
