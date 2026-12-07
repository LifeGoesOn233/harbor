import { StreamLanguage } from "@codemirror/language";
import type { Extension } from "@codemirror/state";

interface LanguageSpec {
  key: string;
  label: string;
  load: () => Promise<Extension>;
}

const languageCache = new Map<string, Promise<Extension>>();

function resolveLanguageSpec(relPath: string): LanguageSpec | null {
  const normalized = relPath.trim().replaceAll("\\", "/");
  const base = (normalized.split("/").pop() ?? "").toLowerCase();
  const ext = base.includes(".") ? (base.split(".").pop() ?? "") : "";

  if (base === "dockerfile" || base.startsWith("dockerfile.")) {
    return {
      key: "dockerfile",
      label: "Dockerfile",
      load: async () =>
        StreamLanguage.define((await import("@codemirror/legacy-modes/mode/dockerfile")).dockerFile),
    };
  }
  if (base === "cmakelists.txt" || ext === "cmake") {
    return {
      key: "cmake",
      label: "CMake",
      load: async () =>
        StreamLanguage.define((await import("@codemirror/legacy-modes/mode/cmake")).cmake),
    };
  }
  if (
    base === "makefile" ||
    base === "gnumakefile" ||
    base === ".bashrc" ||
    base === ".zshrc" ||
    base === ".bash_profile" ||
    base === ".env" ||
    base.startsWith(".env.") ||
    base === ".gitignore"
  ) {
    return {
      key: "shell",
      label: base === "makefile" || base === "gnumakefile" ? "Makefile" : "Shell",
      load: async () =>
        StreamLanguage.define((await import("@codemirror/legacy-modes/mode/shell")).shell),
    };
  }
  if (base === "cargo.lock" || ext === "toml") {
    return {
      key: "toml",
      label: "TOML",
      load: async () =>
        StreamLanguage.define((await import("@codemirror/legacy-modes/mode/toml")).toml),
    };
  }

  switch (ext) {
    case "rs":
      return {
        key: "rust",
        label: "Rust",
        load: async () => (await import("@codemirror/lang-rust")).rust(),
      };
    case "ts":
    case "mts":
    case "cts":
      return {
        key: "ts",
        label: "TypeScript",
        load: async () => (await import("@codemirror/lang-javascript")).javascript({ typescript: true }),
      };
    case "tsx":
      return {
        key: "tsx",
        label: "TSX",
        load: async () =>
          (await import("@codemirror/lang-javascript")).javascript({ typescript: true, jsx: true }),
      };
    case "js":
    case "mjs":
    case "cjs":
      return {
        key: "js",
        label: "JavaScript",
        load: async () => (await import("@codemirror/lang-javascript")).javascript(),
      };
    case "jsx":
      return {
        key: "jsx",
        label: "JSX",
        load: async () => (await import("@codemirror/lang-javascript")).javascript({ jsx: true }),
      };
    case "py":
    case "pyi":
      return {
        key: "python",
        label: "Python",
        load: async () => (await import("@codemirror/lang-python")).python(),
      };
    case "c":
    case "h":
    case "cc":
    case "cpp":
    case "cxx":
    case "hh":
    case "hpp":
    case "hxx":
    case "cu":
    case "cuh":
      return {
        key: "cpp",
        label: ext === "c" || ext === "h" ? "C" : "C++",
        load: async () => (await import("@codemirror/lang-cpp")).cpp(),
      };
    case "go":
      return {
        key: "go",
        label: "Go",
        load: async () => (await import("@codemirror/lang-go")).go(),
      };
    case "json":
    case "jsonc":
      return {
        key: "json",
        label: "JSON",
        load: async () => (await import("@codemirror/lang-json")).json(),
      };
    case "yaml":
    case "yml":
      return {
        key: "yaml",
        label: "YAML",
        load: async () => (await import("@codemirror/lang-yaml")).yaml(),
      };
    case "md":
    case "mdx":
    case "markdown":
      return {
        key: "markdown",
        label: "Markdown",
        load: async () => (await import("@codemirror/lang-markdown")).markdown(),
      };
    case "css":
    case "scss":
    case "less":
      return {
        key: "css",
        label: "CSS",
        load: async () => (await import("@codemirror/lang-css")).css(),
      };
    case "html":
    case "htm":
    case "vue":
    case "svelte":
      return {
        key: "html",
        label: "HTML",
        load: async () => (await import("@codemirror/lang-html")).html(),
      };
    case "xml":
    case "svg":
    case "urdf":
    case "xacro":
    case "sdf":
    case "launch":
    case "plist":
      return {
        key: "xml",
        label: "XML",
        load: async () => (await import("@codemirror/lang-xml")).xml(),
      };
    case "sql":
      return {
        key: "sql",
        label: "SQL",
        load: async () => (await import("@codemirror/lang-sql")).sql(),
      };
    case "sh":
    case "bash":
    case "zsh":
    case "fish":
      return {
        key: "shell",
        label: "Shell",
        load: async () =>
          StreamLanguage.define((await import("@codemirror/legacy-modes/mode/shell")).shell),
      };
    case "proto":
      return {
        key: "protobuf",
        label: "Protobuf",
        load: async () =>
          StreamLanguage.define((await import("@codemirror/legacy-modes/mode/protobuf")).protobuf),
      };
    case "lua":
      return {
        key: "lua",
        label: "Lua",
        load: async () =>
          StreamLanguage.define((await import("@codemirror/legacy-modes/mode/lua")).lua),
      };
    case "ini":
    case "cfg":
    case "conf":
    case "properties":
      return {
        key: "properties",
        label: "Config",
        load: async () =>
          StreamLanguage.define(
            (await import("@codemirror/legacy-modes/mode/properties")).properties,
          ),
      };
    case "diff":
    case "patch":
      return {
        key: "diff",
        label: "Diff",
        load: async () =>
          StreamLanguage.define((await import("@codemirror/legacy-modes/mode/diff")).diff),
      };
    case "rb":
      return {
        key: "ruby",
        label: "Ruby",
        load: async () =>
          StreamLanguage.define((await import("@codemirror/legacy-modes/mode/ruby")).ruby),
      };
    case "java":
      return {
        key: "java",
        label: "Java",
        load: async () =>
          StreamLanguage.define((await import("@codemirror/legacy-modes/mode/clike")).java),
      };
    case "kt":
    case "kts":
      return {
        key: "kotlin",
        label: "Kotlin",
        load: async () =>
          StreamLanguage.define((await import("@codemirror/legacy-modes/mode/clike")).kotlin),
      };
    case "cs":
      return {
        key: "csharp",
        label: "C#",
        load: async () =>
          StreamLanguage.define((await import("@codemirror/legacy-modes/mode/clike")).csharp),
      };
    case "scala":
      return {
        key: "scala",
        label: "Scala",
        load: async () =>
          StreamLanguage.define((await import("@codemirror/legacy-modes/mode/clike")).scala),
      };
    default:
      return null;
  }
}

/** Asynchronously lazy-loads and caches the CodeMirror 6 language extension for a file path. */
export async function loadLanguageExtension(relPath: string): Promise<Extension | null> {
  const spec = resolveLanguageSpec(relPath);
  if (!spec) return null;
  let pending = languageCache.get(spec.key);
  if (!pending) {
    pending = spec.load();
    languageCache.set(spec.key, pending);
  }
  try {
    return await pending;
  } catch {
    languageCache.delete(spec.key);
    return null;
  }
}

/** Returns a human-friendly language label for a repository-relative path, if known. */
export function languageDisplayName(relPath: string): string | null {
  return resolveLanguageSpec(relPath)?.label ?? null;
}

/** Returns a markdown code fence language hint (e.g. `rust`, `ts`, `cpp`) for snippets. */
export function languageFenceName(relPath: string): string {
  return resolveLanguageSpec(relPath)?.key ?? "";
}
