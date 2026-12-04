import { defaultKeymap, history, historyKeymap, indentWithTab } from "@codemirror/commands";
import { bracketMatching, indentOnInput } from "@codemirror/language";
import { Compartment, EditorState, RangeSetBuilder, type Extension } from "@codemirror/state";
import { oneDark } from "@codemirror/theme-one-dark";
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
  lineNumbers,
  type DecorationSet,
} from "@codemirror/view";
import { useEffect, useRef } from "react";
import type { GitFileLineChangesResponse } from "../generated";
import { languageExtensionFor } from "../utils/cmLanguages";

interface CodeMirrorEditorProps {
  relPath: string;
  value: string;
  lineChanges?: GitFileLineChangesResponse | null;
  onChange: (nextValue: string) => void;
  onSave: () => void;
}

class GitLineMarker extends GutterMarker {
  constructor(readonly kind: "added" | "modified" | "deleted") {
    super();
  }

  toDOM() {
    const el = document.createElement("div");
    el.className = `cm-git-gutter-bar cm-git-gutter-${this.kind}`;
    el.setAttribute("data-git-change", this.kind === "deleted" ? "deleted_after" : this.kind);
    return el;
  }
}

const ADDED_MARKER = new GitLineMarker("added");
const MODIFIED_MARKER = new GitLineMarker("modified");
const DELETED_MARKER = new GitLineMarker("deleted");

const ADDED_LINE_DECO = Decoration.line({ attributes: { class: "cm-git-line-added" } });
const MODIFIED_LINE_DECO = Decoration.line({ attributes: { class: "cm-git-line-modified" } });

function buildGitExtension(
  doc: EditorState["doc"],
  changes: GitFileLineChangesResponse | null | undefined,
): Extension {
  if (
    !changes ||
    (changes.added.length === 0 &&
      changes.modified.length === 0 &&
      changes.deleted_after.length === 0)
  ) {
    return [];
  }

  const lineKinds = new Map<number, "added" | "modified" | "deleted">();
  for (const ln of changes.deleted_after) {
    if (ln >= 1 && ln <= doc.lines) lineKinds.set(ln, "deleted");
  }
  for (const ln of changes.modified) {
    if (ln >= 1 && ln <= doc.lines) lineKinds.set(ln, "modified");
  }
  for (const ln of changes.added) {
    if (ln >= 1 && ln <= doc.lines) lineKinds.set(ln, "added");
  }

  const sortedLines = Array.from(lineKinds.keys()).sort((a, b) => a - b);
  const gutterBuilder = new RangeSetBuilder<GutterMarker>();
  const decoBuilder = new RangeSetBuilder<Decoration>();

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
    if (kind === "added") {
      decoBuilder.add(lineInfo.from, lineInfo.from, ADDED_LINE_DECO);
    } else if (kind === "modified") {
      decoBuilder.add(lineInfo.from, lineInfo.from, MODIFIED_LINE_DECO);
    }
  }

  const gutterSet = gutterBuilder.finish();
  const decoSet: DecorationSet = decoBuilder.finish();

  return [
    gutter({
      class: "cm-git-gutter",
      markers: () => gutterSet,
    }),
    EditorView.decorations.of(decoSet),
  ];
}

export function CodeMirrorEditor({
  relPath,
  value,
  lineChanges,
  onChange,
  onSave,
}: CodeMirrorEditorProps) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const viewRef = useRef<EditorView | null>(null);
  const gitCompartmentRef = useRef(new Compartment());
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  const onSaveRef = useRef(onSave);
  onSaveRef.current = onSave;
  const lineChangesRef = useRef(lineChanges);
  lineChangesRef.current = lineChanges;

  useEffect(() => {
    const parent = hostRef.current;
    if (!parent) return;

    const gitCompartment = gitCompartmentRef.current;
    const initState = EditorState.create({ doc: value });

    const extensions: Extension[] = [
      lineNumbers(),
      gitCompartment.of(buildGitExtension(initState.doc, lineChangesRef.current)),
      highlightActiveLineGutter(),
      highlightActiveLine(),
      highlightSpecialChars(),
      history(),
      drawSelection(),
      indentOnInput(),
      bracketMatching(),
      oneDark,
      EditorView.theme({
        "&": {
          height: "100%",
          fontSize: "12.5px",
          fontFamily: "var(--font-mono)",
          backgroundColor: "var(--bg-canvas)",
        },
        ".cm-scroller": {
          overflow: "auto",
          fontFamily: "var(--font-mono)",
        },
        ".cm-gutters": {
          backgroundColor: "var(--bg-chrome)",
          borderRight: "1px solid var(--border-hairline)",
          color: "var(--text-muted)",
        },
      }),
      keymap.of([
        ...defaultKeymap,
        ...historyKeymap,
        indentWithTab,
        {
          key: "Mod-s",
          run: () => {
            onSaveRef.current();
            return true;
          },
        },
      ]),
      EditorView.updateListener.of((update) => {
        if (update.docChanged) {
          onChangeRef.current(update.state.doc.toString());
        }
      }),
    ];

    const lang = languageExtensionFor(relPath);
    if (lang) {
      extensions.push(lang);
    }

    const view = new EditorView({
      state: EditorState.create({ doc: value, extensions }),
      parent,
    });
    viewRef.current = view;

    return () => {
      view.destroy();
      viewRef.current = null;
    };
  }, [relPath]);

  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    view.dispatch({
      effects: gitCompartmentRef.current.reconfigure(
        buildGitExtension(view.state.doc, lineChanges),
      ),
    });
  }, [lineChanges, value]);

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

  return <div ref={hostRef} className="cm-editor-host" data-testid="cm-editor-host" />;
}
