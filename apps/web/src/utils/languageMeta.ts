export interface LanguageMeta {
  key: string;
  label: string;
}

/** Resolves pure metadata for a file path without importing any CodeMirror modules. */
export function resolveLanguageMeta(relPath: string): LanguageMeta | null {
  const normalized = relPath.trim().replaceAll("\\", "/");
  const base = (normalized.split("/").pop() ?? "").toLowerCase();
  const ext = base.includes(".") ? (base.split(".").pop() ?? "") : "";

  if (base === "dockerfile" || base.startsWith("dockerfile.")) {
    return { key: "dockerfile", label: "Dockerfile" };
  }
  if (base === "cmakelists.txt" || ext === "cmake") {
    return { key: "cmake", label: "CMake" };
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
    };
  }
  if (base === "cargo.lock" || ext === "toml") {
    return { key: "toml", label: "TOML" };
  }

  switch (ext) {
    case "rs":
      return { key: "rust", label: "Rust" };
    case "ts":
    case "mts":
    case "cts":
      return { key: "ts", label: "TypeScript" };
    case "tsx":
      return { key: "tsx", label: "TSX" };
    case "js":
    case "mjs":
    case "cjs":
      return { key: "js", label: "JavaScript" };
    case "jsx":
      return { key: "jsx", label: "JSX" };
    case "py":
    case "pyi":
      return { key: "python", label: "Python" };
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
      return { key: "cpp", label: ext === "c" || ext === "h" ? "C" : "C++" };
    case "go":
      return { key: "go", label: "Go" };
    case "json":
    case "jsonc":
      return { key: "json", label: "JSON" };
    case "yaml":
    case "yml":
      return { key: "yaml", label: "YAML" };
    case "md":
    case "mdx":
    case "markdown":
      return { key: "markdown", label: "Markdown" };
    case "css":
    case "scss":
    case "less":
      return { key: "css", label: "CSS" };
    case "html":
    case "htm":
    case "vue":
    case "svelte":
      return { key: "html", label: "HTML" };
    case "xml":
    case "svg":
    case "urdf":
    case "xacro":
    case "sdf":
    case "launch":
    case "plist":
      return { key: "xml", label: "XML" };
    case "sql":
      return { key: "sql", label: "SQL" };
    case "sh":
    case "bash":
    case "zsh":
    case "fish":
      return { key: "shell", label: "Shell" };
    case "proto":
      return { key: "protobuf", label: "Protobuf" };
    case "lua":
      return { key: "lua", label: "Lua" };
    case "ini":
    case "cfg":
    case "conf":
    case "properties":
      return { key: "properties", label: "Config" };
    case "diff":
    case "patch":
      return { key: "diff", label: "Diff" };
    case "rb":
      return { key: "ruby", label: "Ruby" };
    case "java":
      return { key: "java", label: "Java" };
    case "kt":
    case "kts":
      return { key: "kotlin", label: "Kotlin" };
    case "cs":
      return { key: "csharp", label: "C#" };
    case "scala":
      return { key: "scala", label: "Scala" };
    default:
      return null;
  }
}

/** Returns a human-friendly language label for a repository-relative path, if known. */
export function languageDisplayName(relPath: string): string | null {
  return resolveLanguageMeta(relPath)?.label ?? null;
}

/** Returns a markdown code fence language hint (e.g. `rust`, `ts`, `cpp`) for snippets. */
export function languageFenceName(relPath: string): string {
  return resolveLanguageMeta(relPath)?.key ?? "";
}
