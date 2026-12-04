import type { SessionSummary } from "../generated";

export interface ParsedFileLink {
  rawPath: string;
  startLine?: number;
  endLine?: number;
}

export type ResolvedFileLink =
  | { kind: "workspace"; relPath: string; startLine?: number; endLine?: number }
  | { kind: "external"; absPath: string };

export interface LineFileLinkMatch {
  startIndex: number;
  endIndex: number;
  text: string;
  link: ParsedFileLink;
}

const KNOWN_EXT_SET = new Set([
  "md",
  "mdx",
  "markdown",
  "rs",
  "ts",
  "tsx",
  "js",
  "jsx",
  "mjs",
  "cjs",
  "py",
  "go",
  "c",
  "cc",
  "cpp",
  "cxx",
  "h",
  "hh",
  "hpp",
  "java",
  "kt",
  "swift",
  "rb",
  "sh",
  "bash",
  "zsh",
  "json",
  "jsonl",
  "yaml",
  "yml",
  "toml",
  "ini",
  "cfg",
  "conf",
  "xml",
  "html",
  "css",
  "scss",
  "sql",
  "lua",
  "proto",
  "txt",
  "log",
  "csv",
  "mcap",
  "urdf",
  "xacro",
  "cmake",
]);

const URL_SPAN_RE = /(?:https?|file):\/\/[^\s<>()[\]"']+/gi;

const TOKEN_RE =
  /(?:~\/|\/|\.\.?\/)?[A-Za-z0-9._@\-\u4e00-\u9fa5][A-Za-z0-9._@/\-\u4e00-\u9fa5]*(?:(?:#L\d+(?:-L?\d+)?)|(?::\d+(?:(?::\d+)|(?:-\d+))?))?/g;

const PATH_LINE_SUFFIX_RE =
  /^(.*?)(?:(?:#L(\d+)(?:-L?(\d+))?)|(?::(\d+)(?:(?::\d+)|(?:-(\d+)))?))?$/;

function splitPathAndLineSuffix(raw: string): ParsedFileLink | null {
  const m = PATH_LINE_SUFFIX_RE.exec(raw);
  if (!m) return null;
  const rawPath = m[1];
  if (!rawPath) return null;
  const startStr = m[2] ?? m[4];
  const endStr = m[3] ?? m[5];
  const startLine = startStr ? Number.parseInt(startStr, 10) : undefined;
  const endLine = endStr ? Number.parseInt(endStr, 10) : undefined;
  return {
    rawPath,
    startLine: startLine && Number.isFinite(startLine) && startLine >= 1 ? startLine : undefined,
    endLine:
      endLine && Number.isFinite(endLine) && startLine && endLine >= startLine ? endLine : undefined,
  };
}

/** Parses a `file://` URI (with optional `:line[:col]` or `#Lstart[-Lend]`) into a ParsedFileLink. */
export function parseFileUri(uri: string): ParsedFileLink | null {
  const trimmed = uri.trim();
  const match = /^file:\/\/(?:localhost)?(\/[^\s#?]+?)(?:#([^?\s]+))?$/.exec(trimmed);
  if (!match) return null;
  let pathPart = match[1];
  const fragment = match[2];
  try {
    pathPart = decodeURIComponent(pathPart);
  } catch {
    // keep raw pathPart when percent-encoding is malformed
  }
  const combined = fragment ? `${pathPart}#${fragment}` : pathPart;
  return splitPathAndLineSuffix(combined);
}

function getExtension(p: string): string {
  const base = p.split("/").pop() ?? "";
  const dot = base.lastIndexOf(".");
  if (dot <= 0 || dot === base.length - 1) return "";
  return base.slice(dot + 1).toLowerCase();
}

function isLikelyPlainFileToken(token: string): boolean {
  const parsed = splitPathAndLineSuffix(token);
  if (!parsed) return false;
  const { rawPath, startLine } = parsed;
  if (!rawPath || rawPath === "/" || rawPath === "." || rawPath === "..") return false;
  if (rawPath.includes("//") || rawPath.endsWith("/")) return false;
  // Reject bare numeric decimals / versions like 1.5.23 or timestamps like 13-13-27
  if (/^\d+(?:\.\d+)+$/.test(rawPath)) return false;

  const hasLine = startLine !== undefined;
  const ext = getExtension(rawPath);

  if (rawPath.startsWith("~/") || rawPath.startsWith("/")) {
    const segments = rawPath.replace(/^~\//, "").split("/").filter(Boolean);
    return segments.length >= 2 || Boolean(ext) || hasLine;
  }

  if (rawPath.startsWith("./") || rawPath.startsWith("../")) {
    return rawPath.length > 3;
  }

  if (rawPath.includes("/")) {
    // Avoid false positives like "rad/s" or "m/s" or "1/2" by requiring >= 2 slashes, a valid ext, or line suffix
    const slashCount = (rawPath.match(/\//g) || []).length;
    return slashCount >= 2 || /^[a-z0-9]{1,10}$/.test(ext) || hasLine;
  }

  // Bare filename without directory separator: restrict to known extensions to avoid "v0.1.0" etc.
  return KNOWN_EXT_SET.has(ext);
}

/** Finds plain-text file paths (`~/...`, `/...`, `dir/file.ext`, `file.md:12`) in a terminal line, skipping URLs. */
export function findPlainFileLinksInLine(lineText: string): LineFileLinkMatch[] {
  const skipRanges: Array<[number, number]> = [];
  URL_SPAN_RE.lastIndex = 0;
  let urlMatch: RegExpExecArray | null;
  while ((urlMatch = URL_SPAN_RE.exec(lineText)) !== null) {
    skipRanges.push([urlMatch.index, urlMatch.index + urlMatch[0].length]);
  }

  const results: LineFileLinkMatch[] = [];
  TOKEN_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = TOKEN_RE.exec(lineText)) !== null) {
    const startIndex = m.index;
    let raw = m[0];

    // Trim trailing sentence punctuation unless followed by line numbers already handled
    raw = raw.replace(/[.,;:]+$/, "");
    if (!raw) continue;
    const endIndex = startIndex + raw.length;

    // Skip anything overlapping http(s):// or file:// spans handled by WebLinks/OSC 8
    if (skipRanges.some(([s, e]) => startIndex < e && endIndex > s)) {
      continue;
    }

    // Check left boundary so we don't slice midway inside URLs or schemes like "https:" or "git@"
    if (startIndex > 0) {
      const prev = lineText[startIndex - 1];
      if (/[A-Za-z0-9._~@]/.test(prev) || (raw.startsWith("/") && prev === ":")) {
        continue;
      }
    }

    if (!isLikelyPlainFileToken(raw)) continue;
    const link = splitPathAndLineSuffix(raw);
    if (!link) continue;

    results.push({
      startIndex,
      endIndex,
      text: raw,
      link,
    });
  }

  return results;
}

export function normalizePosixPath(input: string): string {
  const isAbs = input.startsWith("/");
  const parts: string[] = [];
  for (const part of input.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (parts.length > 0 && parts[parts.length - 1] !== "..") {
        parts.pop();
      } else if (!isAbs) {
        parts.push("..");
      }
    } else {
      parts.push(part);
    }
  }
  const joined = parts.join("/");
  return isAbs ? `/${joined}` : joined;
}

function inferHomeDir(rootPath: string): string | null {
  const m = /^(\/(?:home|Users)\/[^/]+)(?:\/|$)/.exec(normalizePosixPath(rootPath));
  return m ? m[1] : null;
}

function resolveAbsFromSession(
  rawPath: string,
  rootPath: string,
  cwd: string,
): string | null {
  const trimmed = rawPath.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("~/")) {
    const home = inferHomeDir(rootPath) ?? inferHomeDir(cwd);
    if (!home) return null;
    return normalizePosixPath(`${home}/${trimmed.slice(2)}`);
  }
  if (trimmed.startsWith("/")) {
    return normalizePosixPath(trimmed);
  }
  const baseDir = cwd.startsWith("/") ? cwd : rootPath;
  if (!baseDir.startsWith("/")) return null;
  return normalizePosixPath(`${baseDir}/${trimmed}`);
}

/** Resolves a parsed link into a workspace-relative Preview target or local external path. */
export function resolveSessionFileLink(
  link: ParsedFileLink,
  session: Pick<SessionSummary, "root_path" | "cwd" | "node">,
): ResolvedFileLink | null {
  const normRoot = normalizePosixPath(session.root_path);
  const absPath = resolveAbsFromSession(link.rawPath, normRoot, session.cwd || normRoot);
  if (!absPath) return null;

  const prefix = normRoot === "/" ? "/" : `${normRoot}/`;
  if (absPath.startsWith(prefix)) {
    const relPath = absPath.slice(prefix.length);
    if (relPath) {
      return {
        kind: "workspace",
        relPath,
        startLine: link.startLine,
        endLine: link.endLine,
      };
    }
  }

  if (session.node.kind === "local") {
    return {
      kind: "external",
      absPath,
    };
  }
  return null;
}

/** Resolves an `href` inside a Markdown document into a workspace Preview target or external file. */
export function resolveMarkdownHref(
  href: string,
  currentFileRelPath: string,
  session: Pick<SessionSummary, "root_path" | "cwd" | "node">,
): ResolvedFileLink | null {
  const trimmed = href.trim();
  if (!trimmed || trimmed.startsWith("#")) return null;
  if (/^file:\/\//i.test(trimmed)) {
    const parsed = parseFileUri(trimmed);
    return parsed ? resolveSessionFileLink(parsed, session) : null;
  }
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)) {
    return null;
  }
  const parsed = splitPathAndLineSuffix(trimmed);
  if (!parsed) return null;
  if (parsed.rawPath.startsWith("/") || parsed.rawPath.startsWith("~/")) {
    return resolveSessionFileLink(parsed, session);
  }
  const currentDir = currentFileRelPath.includes("/")
    ? currentFileRelPath.slice(0, currentFileRelPath.lastIndexOf("/"))
    : "";
  const normRoot = normalizePosixPath(session.root_path);
  const baseDir = currentDir ? `${normRoot}/${currentDir}` : normRoot;
  const absPath = normalizePosixPath(`${baseDir}/${parsed.rawPath}`);
  const prefix = normRoot === "/" ? "/" : `${normRoot}/`;
  if (absPath.startsWith(prefix)) {
    const relPath = absPath.slice(prefix.length);
    if (relPath) {
      return {
        kind: "workspace",
        relPath,
        startLine: parsed.startLine,
        endLine: parsed.endLine,
      };
    }
  }
  if (session.node.kind === "local") {
    return { kind: "external", absPath };
  }
  return null;
}
