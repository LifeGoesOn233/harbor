import { javascript } from "@codemirror/lang-javascript";
import { json } from "@codemirror/lang-json";
import { markdown } from "@codemirror/lang-markdown";
import { python } from "@codemirror/lang-python";
import { rust } from "@codemirror/lang-rust";
import type { Extension } from "@codemirror/state";

/** Maps a repository-relative path to its CodeMirror 6 language extension. */
export function languageExtensionFor(relPath: string): Extension | null {
  const ext = relPath.split(".").pop()?.toLowerCase() ?? "";
  switch (ext) {
    case "rs":
      return rust();
    case "ts":
    case "tsx":
      return javascript({ typescript: true, jsx: ext === "tsx" });
    case "js":
    case "jsx":
    case "mjs":
    case "cjs":
      return javascript({ typescript: false, jsx: ext === "jsx" });
    case "py":
      return python();
    case "json":
      return json();
    case "md":
    case "mdx":
    case "markdown":
      return markdown();
    default:
      return null;
  }
}
