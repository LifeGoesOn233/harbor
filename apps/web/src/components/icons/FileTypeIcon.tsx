export type FileIconKind =
  | "rust"
  | "ts"
  | "js"
  | "python"
  | "cpp"
  | "go"
  | "markdown"
  | "json"
  | "config"
  | "shell"
  | "style"
  | "html"
  | "sql"
  | "image"
  | "pdf"
  | "media"
  | "csv"
  | "docker"
  | "lock"
  | "git"
  | "file";

interface IconSpec {
  kind: FileIconKind;
  color: string;
}

const FILE_NAME_MAP: Record<string, IconSpec> = {
  "cargo.toml": { kind: "config", color: "#d98a54" },
  "cargo.lock": { kind: "lock", color: "#8c8378" },
  "package.json": { kind: "json", color: "#80c48e" },
  "pnpm-lock.yaml": { kind: "lock", color: "#8c8378" },
  "package-lock.json": { kind: "lock", color: "#8c8378" },
  "yarn.lock": { kind: "lock", color: "#8c8378" },
  dockerfile: { kind: "docker", color: "#6aaee6" },
  "compose.yml": { kind: "docker", color: "#6aaee6" },
  "compose.yaml": { kind: "docker", color: "#6aaee6" },
  "docker-compose.yml": { kind: "docker", color: "#6aaee6" },
  "docker-compose.yaml": { kind: "docker", color: "#6aaee6" },
  makefile: { kind: "config", color: "#c9976b" },
  "cmakelists.txt": { kind: "config", color: "#c9976b" },
  ".harbor.toml": { kind: "config", color: "#d98a54" },
  ".gitignore": { kind: "git", color: "#d4796a" },
  ".gitattributes": { kind: "git", color: "#d4796a" },
  "todo.md": { kind: "markdown", color: "#e8b35a" },
  "readme.md": { kind: "markdown", color: "#7eb6e6" },
};

const EXT_MAP: Record<string, IconSpec> = {
  rs: { kind: "rust", color: "#de8c64" },
  ts: { kind: "ts", color: "#6aaee6" },
  tsx: { kind: "ts", color: "#7cc2f2" },
  mts: { kind: "ts", color: "#6aaee6" },
  cts: { kind: "ts", color: "#6aaee6" },
  js: { kind: "js", color: "#e6c66a" },
  jsx: { kind: "js", color: "#ebd07a" },
  mjs: { kind: "js", color: "#e6c66a" },
  cjs: { kind: "js", color: "#e6c66a" },
  py: { kind: "python", color: "#78b5e0" },
  pyi: { kind: "python", color: "#78b5e0" },
  c: { kind: "cpp", color: "#84a4e0" },
  h: { kind: "cpp", color: "#a594e0" },
  cc: { kind: "cpp", color: "#84a4e0" },
  cpp: { kind: "cpp", color: "#7da0e6" },
  cxx: { kind: "cpp", color: "#7da0e6" },
  hpp: { kind: "cpp", color: "#a594e0" },
  cu: { kind: "cpp", color: "#6cc48c" },
  cuh: { kind: "cpp", color: "#6cc48c" },
  go: { kind: "go", color: "#62c7d4" },
  md: { kind: "markdown", color: "#7eb6e6" },
  mdx: { kind: "markdown", color: "#7eb6e6" },
  json: { kind: "json", color: "#d8b467" },
  jsonc: { kind: "json", color: "#d8b467" },
  yaml: { kind: "config", color: "#c98bb8" },
  yml: { kind: "config", color: "#c98bb8" },
  toml: { kind: "config", color: "#c9976b" },
  ini: { kind: "config", color: "#a89f93" },
  conf: { kind: "config", color: "#a89f93" },
  xml: { kind: "config", color: "#cf8c68" },
  urdf: { kind: "config", color: "#cf8c68" },
  xacro: { kind: "config", color: "#cf8c68" },
  sh: { kind: "shell", color: "#7ac48f" },
  bash: { kind: "shell", color: "#7ac48f" },
  zsh: { kind: "shell", color: "#7ac48f" },
  css: { kind: "style", color: "#859ce0" },
  scss: { kind: "style", color: "#c985b2" },
  html: { kind: "html", color: "#d9825c" },
  htm: { kind: "html", color: "#d9825c" },
  sql: { kind: "sql", color: "#6ab8c9" },
  png: { kind: "image", color: "#b695db" },
  jpg: { kind: "image", color: "#b695db" },
  jpeg: { kind: "image", color: "#b695db" },
  gif: { kind: "image", color: "#b695db" },
  webp: { kind: "image", color: "#b695db" },
  svg: { kind: "image", color: "#d9a95c" },
  ico: { kind: "image", color: "#b695db" },
  pdf: { kind: "pdf", color: "#e07272" },
  mp4: { kind: "media", color: "#d988a5" },
  m4v: { kind: "media", color: "#d988a5" },
  webm: { kind: "media", color: "#d988a5" },
  mov: { kind: "media", color: "#d988a5" },
  mkv: { kind: "media", color: "#d988a5" },
  mp3: { kind: "media", color: "#77c2b3" },
  wav: { kind: "media", color: "#77c2b3" },
  ogg: { kind: "media", color: "#77c2b3" },
  flac: { kind: "media", color: "#77c2b3" },
  csv: { kind: "csv", color: "#73c28a" },
  tsv: { kind: "csv", color: "#73c28a" },
  lock: { kind: "lock", color: "#8c8378" },
  zip: { kind: "lock", color: "#a89f93" },
  tar: { kind: "lock", color: "#a89f93" },
  gz: { kind: "lock", color: "#a89f93" },
  wasm: { kind: "lock", color: "#9c8ce0" },
};

export function resolveFileIconSpec(filePath: string): IconSpec {
  const base = (filePath.split("/").pop() || filePath).toLowerCase();
  if (FILE_NAME_MAP[base]) {
    return FILE_NAME_MAP[base];
  }
  if (base.startsWith(".env")) {
    return { kind: "config", color: "#e0b35a" };
  }
  if (base.startsWith("dockerfile.")) {
    return { kind: "docker", color: "#6aaee6" };
  }
  const dotIdx = base.lastIndexOf(".");
  if (dotIdx > 0 && dotIdx < base.length - 1) {
    const ext = base.slice(dotIdx + 1);
    if (EXT_MAP[ext]) return EXT_MAP[ext];
  }
  return { kind: "file", color: "var(--text-muted)" };
}

interface FileTypeIconProps {
  path: string;
  size?: number;
  className?: string;
}

export function FileTypeIcon({ path, size = 13, className }: FileTypeIconProps) {
  const { kind, color } = resolveFileIconSpec(path);

  const renderGlyph = () => {
    switch (kind) {
      case "rust":
        return (
          <>
            <circle cx="8" cy="8" r="4.5" stroke="currentColor" strokeWidth="1.45" />
            <circle cx="8" cy="8" r="1.5" fill="currentColor" />
            <path
              d="M8 1.8v1.4M8 12.8v1.4M1.8 8h1.4M12.8 8h1.4M3.6 3.6l1 1M11.4 11.4l1 1M12.4 3.6l-1 1M4.6 11.4l-1 1"
              stroke="currentColor"
              strokeWidth="1.35"
              strokeLinecap="round"
            />
          </>
        );
      case "ts":
      case "js":
        return (
          <>
            <rect
              x="2.2"
              y="2.2"
              width="11.6"
              height="11.6"
              rx="2.3"
              fill="currentColor"
              fillOpacity="0.14"
              stroke="currentColor"
              strokeWidth="1.35"
            />
            {kind === "ts" ? (
              <path
                d="M4.6 6.5h3.2M6.2 6.5v4.6M11.4 7a1.3 1.3 0 0 0-2.1.75c0 1.25 2.2 1.05 2.2 2.35a1.25 1.25 0 0 1-2.25.6"
                stroke="currentColor"
                strokeWidth="1.35"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            ) : (
              <path
                d="M6.8 6.3v3.7a1.2 1.2 0 0 1-2.2.65M11.3 6.95a1.3 1.3 0 0 0-2.05.75c0 1.2 2.15 1 2.15 2.3a1.25 1.25 0 0 1-2.2.6"
                stroke="currentColor"
                strokeWidth="1.35"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            )}
          </>
        );
      case "python":
      case "go":
      case "cpp":
        return (
          <>
            <path
              d="M5.4 5L2.6 8l2.8 3M10.6 5l2.8 3-2.8 3M8.9 3.6l-1.8 8.8"
              stroke="currentColor"
              strokeWidth="1.45"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </>
        );
      case "markdown":
        return (
          <>
            <rect
              x="2"
              y="3"
              width="12"
              height="10"
              rx="2"
              fill="currentColor"
              fillOpacity="0.1"
              stroke="currentColor"
              strokeWidth="1.35"
            />
            <path
              d="M4.3 10.2V6l1.9 2.2L8.1 6v4.2M11.1 5.9v4m0 0l-1.3-1.3m1.3 1.3l1.3-1.3"
              stroke="currentColor"
              strokeWidth="1.3"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </>
        );
      case "json":
        return (
          <path
            d="M6 3.2c-1.3 0-1.5.75-1.5 1.7v1.3c0 .8-.55 1.4-1.3 1.8.75.4 1.3 1 1.3 1.8v1.3c0 .95.2 1.7 1.5 1.7M10 3.2c1.3 0 1.5.75 1.5 1.7v1.3c0 .8.55 1.4 1.3 1.8-.75.4-1.3 1-1.3 1.8v1.3c0 .95-.2 1.7-1.5 1.7"
            stroke="currentColor"
            strokeWidth="1.45"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        );
      case "config":
      case "html":
      case "style":
        return (
          <>
            <path
              d="M3.2 5h9.6M3.2 8h9.6M3.2 11h9.6"
              stroke="currentColor"
              strokeWidth="1.35"
              strokeLinecap="round"
            />
            <circle cx="5.4" cy="5" r="1.25" fill="var(--bg-panel)" stroke="currentColor" strokeWidth="1.3" />
            <circle cx="10.4" cy="8" r="1.25" fill="var(--bg-panel)" stroke="currentColor" strokeWidth="1.3" />
            <circle cx="6.6" cy="11" r="1.25" fill="var(--bg-panel)" stroke="currentColor" strokeWidth="1.3" />
          </>
        );
      case "shell":
        return (
          <>
            <rect
              x="2.2"
              y="2.7"
              width="11.6"
              height="10.6"
              rx="2"
              fill="currentColor"
              fillOpacity="0.1"
              stroke="currentColor"
              strokeWidth="1.35"
            />
            <path
              d="M4.8 6l2.2 2-2.2 2M8.2 10h2.8"
              stroke="currentColor"
              strokeWidth="1.4"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </>
        );
      case "sql":
      case "csv":
        return (
          <>
            <rect x="2.4" y="2.6" width="11.2" height="10.8" rx="1.8" stroke="currentColor" strokeWidth="1.35" />
            <path
              d="M2.4 6.2h11.2M6.2 6.2v7.2M10 6.2v7.2M2.4 9.8h11.2"
              stroke="currentColor"
              strokeWidth="1.15"
            />
          </>
        );
      case "image":
        return (
          <>
            <rect x="2.2" y="2.6" width="11.6" height="10.8" rx="2" stroke="currentColor" strokeWidth="1.35" />
            <circle cx="5.7" cy="6" r="1.05" fill="currentColor" />
            <path
              d="M3.2 11.7l2.9-3.1 2.2 2.1 1.7-1.6 2.8 2.6"
              stroke="currentColor"
              strokeWidth="1.3"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </>
        );
      case "media":
        return (
          <>
            <rect x="2.2" y="2.8" width="11.6" height="10.4" rx="2" stroke="currentColor" strokeWidth="1.35" />
            <path d="M6.6 5.6l4 2.4-4 2.4V5.6z" fill="currentColor" />
          </>
        );
      case "pdf":
        return (
          <>
            <path
              d="M4 2h5.2L12.8 5.6V13a1.2 1.2 0 0 1-1.2 1.2H4A1.2 1.2 0 0 1 2.8 13V3.2A1.2 1.2 0 0 1 4 2z"
              fill="currentColor"
              fillOpacity="0.12"
              stroke="currentColor"
              strokeWidth="1.35"
              strokeLinejoin="round"
            />
            <path
              d="M5.4 10.6c1.5-2.6 2.1-4.8 1.9-5.2-.3-.4-1.2 1.7.7 3.7 1.3 1.4 3 1.2 2.8.6-.2-.6-2.4-.1-5.4.9z"
              stroke="currentColor"
              strokeWidth="1.2"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </>
        );
      case "docker":
        return (
          <>
            <path
              d="M2.2 8.6h10.7c-.2 2.9-2.2 4.6-5.2 4.6-3.1 0-5.1-1.5-5.5-4.6z"
              fill="currentColor"
              fillOpacity="0.14"
              stroke="currentColor"
              strokeWidth="1.35"
              strokeLinejoin="round"
            />
            <path
              d="M4.5 6.4h1.6v1.8H4.5zM7 6.4h1.6v1.8H7zM9.5 6.4h1.6v1.8H9.5zM7 4h1.6v1.8H7z"
              stroke="currentColor"
              strokeWidth="1.15"
            />
          </>
        );
      case "git":
        return (
          <>
            <circle cx="5" cy="4.2" r="1.4" stroke="currentColor" strokeWidth="1.35" />
            <circle cx="5" cy="11.8" r="1.4" stroke="currentColor" strokeWidth="1.35" />
            <circle cx="11.2" cy="6.6" r="1.4" stroke="currentColor" strokeWidth="1.35" />
            <path
              d="M5 5.6v4.8M11.2 8c0 1.8-1.4 2.4-4.8 2.4"
              stroke="currentColor"
              strokeWidth="1.35"
              strokeLinecap="round"
            />
          </>
        );
      case "lock":
        return (
          <>
            <rect x="3.4" y="7" width="9.2" height="6.6" rx="1.6" stroke="currentColor" strokeWidth="1.35" />
            <path d="M5.5 7V5.2a2.5 2.5 0 0 1 5 0V7" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" />
          </>
        );
      case "file":
      default:
        return (
          <>
            <path
              d="M4 2h5.2L12.6 5.4V13a1.2 1.2 0 0 1-1.2 1.2H4A1.2 1.2 0 0 1 2.8 13V3.2A1.2 1.2 0 0 1 4 2z"
              stroke="currentColor"
              strokeWidth="1.35"
              strokeLinejoin="round"
            />
            <path d="M9 2v3.6h3.6" stroke="currentColor" strokeWidth="1.25" strokeLinejoin="round" />
          </>
        );
    }
  };

  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      className={className}
      data-file-icon-kind={kind}
      style={{ color, flexShrink: 0 }}
      aria-hidden="true"
    >
      {renderGlyph()}
    </svg>
  );
}

interface FolderTypeIconProps {
  name: string;
  open?: boolean;
  size?: number;
  className?: string;
}

function resolveFolderColor(name: string, open: boolean): string {
  const lower = name.toLowerCase();
  if (lower === "src" || lower === "crates" || lower === "apps" || lower === "packages") {
    return open ? "var(--accent)" : "#c98b5b";
  }
  if (lower === "tests" || lower === "test" || lower === "e2e" || lower === "__tests__") {
    return "#73c28a";
  }
  if (lower === "docs" || lower === "doc" || lower === "artifacts") {
    return "#7eb6e6";
  }
  if (lower === "docker" || lower === ".github" || lower === "scripts") {
    return "#8f9bb3";
  }
  return open ? "var(--accent)" : "var(--text-secondary)";
}

export function FolderTypeIcon({
  name,
  open = false,
  size = 13,
  className,
}: FolderTypeIconProps) {
  const color = resolveFolderColor(name, open);
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      className={className}
      style={{ color, flexShrink: 0 }}
      aria-hidden="true"
    >
      {open ? (
        <>
          <path
            d="M1.8 4.2A1.4 1.4 0 0 1 3.2 2.8h3.1l1.2 1.4h5.3a1.4 1.4 0 0 1 1.4 1.4v1H3.6l-1.8 5.2V4.2z"
            stroke="currentColor"
            strokeWidth="1.35"
            strokeLinejoin="round"
          />
          <path
            d="M3.5 6.6h10.8l-1.5 5.4a1.2 1.2 0 0 1-1.15.9H2.2l1.3-6.3z"
            fill="currentColor"
            fillOpacity="0.16"
            stroke="currentColor"
            strokeWidth="1.35"
            strokeLinejoin="round"
          />
        </>
      ) : (
        <path
          d="M1.8 4.2A1.4 1.4 0 0 1 3.2 2.8h3.1l1.2 1.4h5.3a1.4 1.4 0 0 1 1.4 1.4v6.2a1.4 1.4 0 0 1-1.4 1.4H3.2a1.4 1.4 0 0 1-1.4-1.4V4.2z"
          fill="currentColor"
          fillOpacity="0.12"
          stroke="currentColor"
          strokeWidth="1.35"
          strokeLinejoin="round"
        />
      )}
    </svg>
  );
}
