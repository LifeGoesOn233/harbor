import { defaultKeymap, history, historyKeymap, indentWithTab } from "@codemirror/commands";
import { bracketMatching, indentOnInput, syntaxHighlighting } from "@codemirror/language";
import {
  Compartment,
  EditorState,
  RangeSetBuilder,
  StateEffect,
  StateField,
  type Extension,
} from "@codemirror/state";
import { oneDarkHighlightStyle } from "@codemirror/theme-one-dark";
import {
  Decoration,
  drawSelection,
  EditorView,
  gutter,
  GutterMarker,
  highlightActiveLine,
  highlightActiveLineGutter,
  highlightSpecialChars,
  keymap,
  ViewPlugin,
  type DecorationSet,
  type ViewUpdate,
} from "@codemirror/view";
import { useEffect, useRef } from "react";
import type { GitFileLineChangesResponse } from "../../generated";
import { loadLanguageExtension } from "../../utils/cmLanguages";

export interface CodeMirrorSelectionContext {
  x: number;
  y: number;
  startLine: number;
  endLine: number;
  selectedText: string;
}

export interface CodeMirrorDocumentViewProps {
  relPath: string;
  value: string;
  editable: boolean;
  lineChanges?: GitFileLineChangesResponse | null;
  selStart: number | null;
  selEnd: number | null;
  scrollToLineReq?: { line: number; seq: number } | null;
  onScrollToLineConsumed?: (seq: number) => void;
  initialScrollTop: number;
  onChange: (nextValue: string) => void;
  onSave: () => void;
  onTextSelection: (start: number | null, end: number | null) => void;
  onLineClick: (lineNum: number, shiftKey: boolean) => void;
  onScrollChange: (scrollTop: number) => void;
  onContextMenuSelection: (ctx: CodeMirrorSelectionContext) => void;
}

type GitChangeKind = "added" | "modified" | "deleted_after";

interface DocViewMeta {
  selMin: number | null;
  selMax: number | null;
  lineKinds: Map<number, GitChangeKind>;
}

function buildLineKindsMap(
  changes: GitFileLineChangesResponse | null | undefined,
): Map<number, GitChangeKind> {
  const map = new Map<number, GitChangeKind>();
  if (!changes) return map;
  for (const ln of changes.deleted_after) {
    if (ln >= 1) map.set(ln, "deleted_after");
  }
  for (const ln of changes.modified) {
    if (ln >= 1) map.set(ln, "modified");
  }
  for (const ln of changes.added) {
    if (ln >= 1) map.set(ln, "added");
  }
  return map;
}

function buildDocViewMeta(
  selStart: number | null,
  selEnd: number | null,
  changes: GitFileLineChangesResponse | null | undefined,
): DocViewMeta {
  const selMin = selStart !== null ? Math.min(selStart, selEnd ?? selStart) : null;
  const selMax = selStart !== null ? Math.max(selStart, selEnd ?? selStart) : null;
  return {
    selMin,
    selMax,
    lineKinds: buildLineKindsMap(changes),
  };
}

const setDocMetaEffect = StateEffect.define<DocViewMeta>();

const docMetaField = StateField.define<DocViewMeta>({
  create: () => ({ selMin: null, selMax: null, lineKinds: new Map() }),
  update(value, tr) {
    for (const effect of tr.effects) {
      if (effect.is(setDocMetaEffect)) {
        return effect.value;
      }
    }
    return value;
  },
});

class GitLineMarker extends GutterMarker {
  constructor(readonly kind: GitChangeKind) {
    super();
  }

  eq(other: GutterMarker): boolean {
    return other instanceof GitLineMarker && other.kind === this.kind;
  }

  toDOM() {
    const el = document.createElement("div");
    const short = this.kind === "deleted_after" ? "deleted" : this.kind;
    el.className = `cm-git-gutter-bar cm-git-gutter-${short}`;
    el.setAttribute("data-git-change", this.kind);
    return el;
  }
}

const ADDED_MARKER = new GitLineMarker("added");
const MODIFIED_MARKER = new GitLineMarker("modified");
const DELETED_MARKER = new GitLineMarker("deleted_after");

class LineNumberGutterMarker extends GutterMarker {
  constructor(
    readonly lineNo: number,
    readonly selected: boolean,
    readonly onClick: ((lineNum: number, shiftKey: boolean) => void) | null,
  ) {
    super();
  }

  eq(other: GutterMarker): boolean {
    return (
      other instanceof LineNumberGutterMarker &&
      other.lineNo === this.lineNo &&
      other.selected === this.selected
    );
  }

  toDOM() {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = this.selected ? "code-ln selected" : "code-ln";
    btn.dataset.line = String(this.lineNo);
    btn.textContent = String(this.lineNo);
    btn.title = "Click or Shift+Click to select lines for @ref";
    if (this.onClick) {
      const clickCb = this.onClick;
      btn.addEventListener("mousedown", (e) => {
        e.preventDefault();
        e.stopPropagation();
      });
      btn.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        clickCb(this.lineNo, e.shiftKey);
      });
    }
    return btn;
  }
}

function buildGitGutterExtension(
  doc: EditorState["doc"],
  changes: GitFileLineChangesResponse | null | undefined,
): Extension {
  if (
    !changes ||
    (changes.added.length === 0 &&
      changes.modified.length === 0 &&
      changes.deleted_after.length === 0)
  ) {
    return gutter({
      class: "cm-git-gutter",
      markers: () => new RangeSetBuilder<GutterMarker>().finish(),
    });
  }

  const lineKinds = buildLineKindsMap(changes);
  const sortedLines = Array.from(lineKinds.keys())
    .filter((ln) => ln >= 1 && ln <= doc.lines)
    .sort((a, b) => a - b);
  const gutterBuilder = new RangeSetBuilder<GutterMarker>();

  for (const ln of sortedLines) {
    const lineInfo = doc.line(ln);
    const kind = lineKinds.get(ln)!;
    gutterBuilder.add(
      lineInfo.from,
      lineInfo.from,
      kind === "added"
        ? ADDED_MARKER
        : kind === "modified"
          ? MODIFIED_MARKER
          : DELETED_MARKER,
    );
  }

  const gutterSet = gutterBuilder.finish();
  return gutter({
    class: "cm-git-gutter",
    markers: () => gutterSet,
  });
}

function buildLineDecorations(view: EditorView): DecorationSet {
  const meta = view.state.field(docMetaField);
  const builder = new RangeSetBuilder<Decoration>();
  let lastLine = -1;

  for (const { from, to } of view.visibleRanges) {
    let pos = from;
    while (pos <= to) {
      const line = view.state.doc.lineAt(pos);
      if (line.number > lastLine) {
        lastLine = line.number;
        const selected =
          meta.selMin !== null &&
          meta.selMax !== null &&
          line.number >= meta.selMin &&
          line.number <= meta.selMax;
        const gitKind = meta.lineKinds.get(line.number);
        let cls = "code-line";
        if (selected) cls += " selected";
        if (gitKind) {
          cls += ` git-line-${gitKind === "deleted_after" ? "deleted-after" : gitKind}`;
        }
        const attributes: Record<string, string> = {
          class: cls,
          "data-line": String(line.number),
        };
        if (gitKind) {
          attributes["data-git-change"] = gitKind;
        }
        builder.add(line.from, line.from, Decoration.line({ attributes }));
      }
      if (line.to >= view.state.doc.length) break;
      pos = line.to + 1;
    }
  }
  return builder.finish();
}

const virtualLineDecorationsPlugin = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;
    constructor(view: EditorView) {
      this.decorations = buildLineDecorations(view);
    }
    update(update: ViewUpdate) {
      const metaChanged = update.transactions.some((tr) =>
        tr.effects.some((e) => e.is(setDocMetaEffect)),
      );
      if (update.viewportChanged || update.docChanged || metaChanged) {
        this.decorations = buildLineDecorations(update.view);
      }
    }
  },
  {
    decorations: (v) => v.decorations,
  },
);

const SHARED_DOC_THEME = EditorView.theme(
  {
    "&": {
      height: "100%",
      fontSize: "12.5px",
      fontFamily: "var(--font-mono)",
      backgroundColor: "var(--bg-preview)",
      color: "var(--text-primary)",
    },
    ".cm-scroller": {
      overflow: "auto",
      fontFamily: "var(--font-mono)",
      lineHeight: "1.6",
      backgroundColor: "var(--bg-preview)",
    },
    ".cm-gutters": {
      backgroundColor: "var(--bg-chrome)",
      borderRight: "1px solid var(--border-hairline)",
      color: "var(--text-muted)",
    },
    ".cm-gutterElement": {
      color: "var(--text-muted)",
    },
    ".cm-activeLine": {
      backgroundColor: "rgba(255, 255, 255, 0.03)",
    },
    ".cm-activeLineGutter": {
      backgroundColor: "var(--bg-elevated)",
      color: "var(--text-primary)",
    },
    ".cm-content": {
      padding: "8px 0",
      caretColor: "var(--accent)",
    },
    ".cm-cursor, .cm-dropCursor": {
      borderLeftColor: "var(--accent)",
    },
    "&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, .cm-selectionBackground, .cm-content ::selection":
      {
        backgroundColor: "rgba(var(--accent-rgb), 0.22)",
      },
    ".cm-line": {
      padding: "0 14px 0 8px",
    },
    ".cm-line.code-line.selected": {
      backgroundColor: "var(--accent-soft)",
    },
  },
  { dark: true },
);

function buildEditableExtensions(editable: boolean): Extension {
  return [
    EditorState.readOnly.of(!editable),
    EditorView.editable.of(editable),
    ...(editable ? [highlightActiveLine(), highlightActiveLineGutter()] : [
      // The non-contenteditable viewer still needs focus for CodeMirror selection keys.
      EditorView.contentAttributes.of({ tabindex: "0", "aria-readonly": "true" }),
    ]),
  ];
}

export function CodeMirrorDocumentView({
  relPath,
  value,
  editable,
  lineChanges,
  selStart,
  selEnd,
  scrollToLineReq,
  onScrollToLineConsumed,
  initialScrollTop,
  onChange,
  onSave,
  onTextSelection,
  onLineClick,
  onScrollChange,
  onContextMenuSelection,
}: CodeMirrorDocumentViewProps) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const viewRef = useRef<EditorView | null>(null);
  const editableCompRef = useRef(new Compartment());
  const languageCompRef = useRef(new Compartment());
  const gitGutterCompRef = useRef(new Compartment());
  const lastHandledScrollSeqRef = useRef(0);

  const editableRef = useRef(editable);
  editableRef.current = editable;
  const selStartRef = useRef(selStart);
  selStartRef.current = selStart;
  const selEndRef = useRef(selEnd);
  selEndRef.current = selEnd;
  const lineChangesRef = useRef(lineChanges);
  lineChangesRef.current = lineChanges;
  const initialScrollTopRef = useRef(initialScrollTop);
  initialScrollTopRef.current = initialScrollTop;

  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  const onSaveRef = useRef(onSave);
  onSaveRef.current = onSave;
  const onTextSelectionRef = useRef(onTextSelection);
  onTextSelectionRef.current = onTextSelection;
  const onLineClickRef = useRef(onLineClick);
  onLineClickRef.current = onLineClick;
  const onScrollChangeRef = useRef(onScrollChange);
  onScrollChangeRef.current = onScrollChange;
  const onScrollToLineConsumedRef = useRef(onScrollToLineConsumed);
  onScrollToLineConsumedRef.current = onScrollToLineConsumed;
  const onContextMenuRef = useRef(onContextMenuSelection);
  onContextMenuRef.current = onContextMenuSelection;

  useEffect(() => {
    const parent = hostRef.current;
    if (!parent) return;

    let cancelled = false;
    const editableComp = editableCompRef.current;
    const languageComp = languageCompRef.current;
    const gitGutterComp = gitGutterCompRef.current;

    const initMeta = buildDocViewMeta(selStartRef.current, selEndRef.current, lineChangesRef.current);
    const seedState = EditorState.create({ doc: value });

    const clickableLineGutter = gutter({
      class: "cm-lineNumbers cm-harbor-ln-gutter",
      lineMarker: (view, line) => {
        const docLine = view.state.doc.lineAt(line.from);
        if (docLine.from !== line.from) return null;
        const meta = view.state.field(docMetaField);
        const selected =
          meta.selMin !== null &&
          meta.selMax !== null &&
          docLine.number >= meta.selMin &&
          docLine.number <= meta.selMax;
        return new LineNumberGutterMarker(docLine.number, selected, (ln, shift) => {
          const range = view.state.selection.main;
          if (!range.empty) view.dispatch({ selection: { anchor: range.head } });
          onLineClickRef.current(ln, shift);
        });
      },
      lineMarkerChange: (update) =>
        update.docChanged ||
        update.transactions.some((tr) => tr.effects.some((e) => e.is(setDocMetaEffect))),
      initialSpacer: (view) =>
        new LineNumberGutterMarker(Math.max(99, view.state.doc.lines), false, null),
      updateSpacer: (spacer, update) => {
        const prevDigits = String((spacer as LineNumberGutterMarker).lineNo).length;
        const nextDigits = String(Math.max(99, update.state.doc.lines)).length;
        return prevDigits === nextDigits
          ? spacer
          : new LineNumberGutterMarker(Math.max(99, update.state.doc.lines), false, null);
      },
    });

    const view = new EditorView({
      state: EditorState.create({
        doc: value,
        extensions: [
          docMetaField.init(() => initMeta),
          clickableLineGutter,
          gitGutterComp.of(buildGitGutterExtension(seedState.doc, lineChangesRef.current)),
          editableComp.of(buildEditableExtensions(editableRef.current)),
          languageComp.of([]),
          virtualLineDecorationsPlugin,
          highlightSpecialChars(),
          history(),
          drawSelection(),
          indentOnInput(),
          bracketMatching(),
          syntaxHighlighting(oneDarkHighlightStyle),
          SHARED_DOC_THEME,
          keymap.of([
            ...defaultKeymap,
            ...historyKeymap,
            indentWithTab,
            {
              key: "Mod-s",
              run: () => {
                if (!editableRef.current) return false;
                onSaveRef.current();
                return true;
              },
            },
          ]),
          EditorView.updateListener.of((update) => {
            if (update.selectionSet) {
              const { doc, selection } = update.state;
              const range = selection.main;
              if (!range.empty) {
                // A selection ending at the next line's start excludes that line.
                const start = doc.lineAt(range.from).number;
                const end = doc.lineAt(range.to - 1).number;
                if (start !== selStartRef.current || end !== selEndRef.current) {
                  onTextSelectionRef.current(start, end);
                }
              } else if (!update.startState.selection.main.empty) {
                onTextSelectionRef.current(null, null);
              }
            }
            if (update.docChanged && editableRef.current) {
              onChangeRef.current(update.state.doc.toString());
            }
          }),
        ],
      }),
      parent,
    });
    viewRef.current = view;

    const scrollDom = view.scrollDOM;
    const onScroll = () => {
      onScrollChangeRef.current(scrollDom.scrollTop);
    };
    scrollDom.addEventListener("scroll", onScroll, { passive: true });

    const hadPendingScrollToLine = Boolean(
      scrollToLineReq && scrollToLineReq.seq !== lastHandledScrollSeqRef.current,
    );
    const rafId = window.requestAnimationFrame(() => {
      if (!hadPendingScrollToLine && initialScrollTopRef.current > 0) {
        scrollDom.scrollTop = initialScrollTopRef.current;
      }
    });

    void loadLanguageExtension(relPath).then((ext) => {
      if (cancelled || !ext || viewRef.current !== view) return;
      view.dispatch({ effects: languageComp.reconfigure(ext) });
    });

    return () => {
      cancelled = true;
      window.cancelAnimationFrame(rafId);
      scrollDom.removeEventListener("scroll", onScroll);
      view.destroy();
      viewRef.current = null;
    };
  }, [relPath]);

  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    view.dispatch({
      effects: editableCompRef.current.reconfigure(buildEditableExtensions(editable)),
    });
    if (editable) {
      view.focus();
    }
  }, [editable]);

  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    view.dispatch({
      effects: [
        setDocMetaEffect.of(buildDocViewMeta(selStart, selEnd, lineChanges)),
        gitGutterCompRef.current.reconfigure(buildGitGutterExtension(view.state.doc, lineChanges)),
      ],
    });
  }, [lineChanges]);

  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    view.dispatch({
      effects: setDocMetaEffect.of(buildDocViewMeta(selStart, selEnd, lineChangesRef.current)),
    });
  }, [selStart, selEnd]);

  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    const current = view.state.doc.toString();
    if (current !== value) {
      view.dispatch({
        changes: { from: 0, to: current.length, insert: value },
      });
    }
  }, [value]);

  useEffect(() => {
    const view = viewRef.current;
    if (!view || !scrollToLineReq || scrollToLineReq.seq === lastHandledScrollSeqRef.current) {
      return;
    }
    const totalLines = view.state.doc.lines;
    if (totalLines < 1) return;
    const targetLine = Math.min(totalLines, Math.max(1, scrollToLineReq.line));
    lastHandledScrollSeqRef.current = scrollToLineReq.seq;
    const lineInfo = view.state.doc.line(targetLine);
    view.dispatch({
      effects: EditorView.scrollIntoView(lineInfo.from, { y: "center" }),
    });
    onScrollToLineConsumedRef.current?.(scrollToLineReq.seq);
  }, [scrollToLineReq, value]);

  const handleContextMenu = (e: React.MouseEvent<HTMLDivElement>) => {
    const view = viewRef.current;
    if (!view) return;
    e.preventDefault();
    e.stopPropagation();

    const doc = view.state.doc;
    const sel = view.state.selection.main;
    let startLine = 1;
    let endLine = 1;
    let selectedText = "";

    if (sel.from !== sel.to) {
      startLine = doc.lineAt(sel.from).number;
      endLine = doc.lineAt(Math.max(sel.from, sel.to - 1)).number;
      selectedText = doc.sliceString(sel.from, sel.to);
    } else if (selStart !== null) {
      startLine = Math.min(doc.lines, Math.max(1, Math.min(selStart, selEnd ?? selStart)));
      endLine = Math.min(doc.lines, Math.max(1, Math.max(selStart, selEnd ?? selStart)));
      const fromPos = doc.line(startLine).from;
      const toPos = doc.line(endLine).to;
      selectedText = doc.sliceString(fromPos, toPos);
    } else {
      const pos = view.posAtCoords({ x: e.clientX, y: e.clientY });
      if (pos !== null) {
        const ln = doc.lineAt(pos).number;
        startLine = ln;
        endLine = ln;
      }
    }

    onContextMenuRef.current({
      x: e.clientX,
      y: e.clientY,
      startLine,
      endLine,
      selectedText,
    });
  };

  return (
    <div
      ref={hostRef}
      className="code-viewer cm-editor-shell cm-doc-host"
      data-testid={editable ? "cm-editor-host" : "cm-code-viewer"}
      onContextMenu={handleContextMenu}
    />
  );
}
