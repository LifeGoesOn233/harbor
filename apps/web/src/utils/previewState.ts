import type { PreviewTarget } from "../components/preview/types";
import { sessionPreviewsKey } from "./storage";

export const DEFAULT_PREVIEW_VISIBLE_LINES = 1000;
const MAX_PERSISTED_SESSIONS = 64;

export interface PreviewViewMeta {
  scrollTop: number;
  visibleLines: number;
  selStart: number | null;
  selEnd: number | null;
  markdownView?: "rendered" | "source";
  diffMode?: "unified" | "split";
  jsonView?: "tree" | "source";
  htmlView?: "rendered" | "source";
  svgView?: "rendered" | "source";
  csvView?: "table" | "source";
}

export type PreviewDescriptor =
  | { kind: "file"; relPath: string }
  | { kind: "diff"; repoRelPath: string; filePath?: string; staged: boolean; commit?: string }
  | { kind: "history"; sessionId: string; title: string };

export interface PreviewDocumentEntry {
  sessionId: string;
  previewKey: string;
  descriptor: PreviewDescriptor;
  target: PreviewTarget | null;
  loading: boolean;
  error: string | null;
  view: PreviewViewMeta;
  draftContent: string | null;
  editing: boolean;
}

export interface PreviewAnnotation {
  id: string;
  refString: string;
  comment: string;
}

export function previewEntryId(sessionId: string, previewKey: string): string {
  return `${sessionId}::${previewKey}`;
}

export function descriptorShortLabel(d: PreviewDescriptor): string {
  if (d.kind === "file") {
    const parts = d.relPath.split("/");
    return parts[parts.length - 1] || d.relPath;
  }
  if (d.kind === "history") {
    return `${d.title || "session"} (history)`;
  }
  if (d.commit) {
    return `${d.repoRelPath === "." ? "git" : d.repoRelPath}@${d.commit.slice(0, 7)}`;
  }
  if (d.filePath) {
    const parts = d.filePath.split("/");
    return `${parts[parts.length - 1] || d.filePath} (diff)`;
  }
  return `${d.repoRelPath === "." ? "repo" : d.repoRelPath} (diff)`;
}

export const EMPTY_PREVIEW_VIEW: PreviewViewMeta = {
  scrollTop: 0,
  visibleLines: DEFAULT_PREVIEW_VISIBLE_LINES,
  selStart: null,
  selEnd: null,
};

export function previewDescriptorKey(d: PreviewDescriptor | null): string | null {
  if (!d) return null;
  if (d.kind === "file") {
    return `file::${d.relPath}`;
  }
  if (d.kind === "history") {
    return `history::${d.sessionId}`;
  }
  return `diff::${d.repoRelPath}::${d.filePath ?? ""}::${d.staged ? "1" : "0"}::${d.commit ?? ""}`;
}

export function descriptorsEqual(
  a: PreviewDescriptor | null,
  b: PreviewDescriptor | null,
): boolean {
  return previewDescriptorKey(a) === previewDescriptorKey(b);
}

export function previewTargetsEqual(
  a: PreviewTarget | null,
  b: PreviewTarget | null,
): boolean {
  if (a === b) return true;
  if (!a || !b || a.kind !== b.kind) return false;
  if (a.kind === "file" && b.kind === "file") {
    return (
      a.data.rel_path === b.data.rel_path &&
      a.data.size === b.data.size &&
      a.data.is_binary === b.data.is_binary &&
      a.data.truncated === b.data.truncated &&
      a.data.content === b.data.content
    );
  }
  if (a.kind === "history" && b.kind === "history") {
    return (
      a.data.session_id === b.data.session_id &&
      a.data.total_lines === b.data.total_lines &&
      a.data.truncated === b.data.truncated &&
      a.data.content === b.data.content
    );
  }
  if (a.kind === "diff" && b.kind === "diff") {
    const aFiles = a.structured?.files ?? [];
    const bFiles = b.structured?.files ?? [];
    const sameStructured =
      Boolean(a.structured) === Boolean(b.structured) &&
      aFiles.length === bFiles.length &&
      aFiles.every(
        (f, idx) =>
          f.path === bFiles[idx]?.path &&
          f.status === bFiles[idx]?.status &&
          f.old_content === bFiles[idx]?.old_content &&
          f.new_content === bFiles[idx]?.new_content,
      );
    return (
      a.data.repo_rel_path === b.data.repo_rel_path &&
      (a.data.file_path ?? null) === (b.data.file_path ?? null) &&
      a.data.staged === b.data.staged &&
      (a.data.commit ?? null) === (b.data.commit ?? null) &&
      a.data.diff === b.data.diff &&
      sameStructured
    );
  }
  return false;
}

interface PersistedPreviewTabEntry {
  key: string;
  descriptor: PreviewDescriptor;
  view: PreviewViewMeta;
}

interface PersistedSessionPreviewEntry {
  tabs: PersistedPreviewTabEntry[];
}

function isValidDescriptor(value: unknown): value is PreviewDescriptor {
  if (!value || typeof value !== "object") return false;
  const v = value as Record<string, unknown>;
  if (v.kind === "file") {
    return typeof v.relPath === "string" && v.relPath.length > 0;
  }
  if (v.kind === "history") {
    return typeof v.sessionId === "string" && typeof v.title === "string";
  }
  if (v.kind === "diff") {
    return (
      typeof v.repoRelPath === "string" &&
      (v.filePath === undefined || typeof v.filePath === "string") &&
      typeof v.staged === "boolean" &&
      (v.commit === undefined || typeof v.commit === "string")
    );
  }
  return false;
}

function sanitizeDescriptor(d: PreviewDescriptor): PreviewDescriptor {
  if (d.kind === "file") {
    return { kind: "file", relPath: d.relPath };
  }
  if (d.kind === "history") {
    return { kind: "history", sessionId: d.sessionId, title: d.title };
  }
  return {
    kind: "diff",
    repoRelPath: d.repoRelPath,
    ...(d.filePath !== undefined ? { filePath: d.filePath } : {}),
    staged: d.staged,
    ...(d.commit !== undefined ? { commit: d.commit } : {}),
  };
}

function normalizeViewMeta(value: unknown): PreviewViewMeta {
  if (!value || typeof value !== "object") return { ...EMPTY_PREVIEW_VIEW };
  const v = value as Record<string, unknown>;
  const scrollTop =
    typeof v.scrollTop === "number" && Number.isFinite(v.scrollTop) && v.scrollTop >= 0
      ? v.scrollTop
      : 0;
  const visibleLines =
    typeof v.visibleLines === "number" &&
    Number.isFinite(v.visibleLines) &&
    v.visibleLines >= DEFAULT_PREVIEW_VISIBLE_LINES
      ? Math.round(v.visibleLines)
      : DEFAULT_PREVIEW_VISIBLE_LINES;
  const selStart =
    typeof v.selStart === "number" && Number.isInteger(v.selStart) && v.selStart >= 1
      ? v.selStart
      : null;
  const selEnd =
    typeof v.selEnd === "number" && Number.isInteger(v.selEnd) && v.selEnd >= 1
      ? v.selEnd
      : null;
  const markdownView =
    v.markdownView === "rendered" || v.markdownView === "source"
      ? v.markdownView
      : undefined;
  const diffMode =
    v.diffMode === "unified" || v.diffMode === "split" ? v.diffMode : undefined;
  const jsonView =
    v.jsonView === "tree" || v.jsonView === "source" ? v.jsonView : undefined;
  const svgView =
    v.svgView === "rendered" || v.svgView === "source" ? v.svgView : undefined;
  const csvView =
    v.csvView === "table" || v.csvView === "source" ? v.csvView : undefined;
  return {
    scrollTop,
    visibleLines,
    selStart,
    selEnd: selStart !== null ? selEnd : null,
    ...(markdownView ? { markdownView } : {}),
    ...(v.htmlView === "rendered" || v.htmlView === "source" ? { htmlView: v.htmlView } : {}),
    ...(diffMode ? { diffMode } : {}),
    ...(jsonView ? { jsonView } : {}),
    ...(svgView ? { svgView } : {}),
    ...(csvView ? { csvView } : {}),
  };
}

/**
 * Loads persisted per-document preview entries keyed by `previewEntryId(sessionId, previewKey)`.
 * Supports both unified v4 entries and legacy SessionPreviewState snapshots without truncating >12 tabs.
 */
export function loadPersistedPreviewEntries(scope = ""): Record<string, PreviewDocumentEntry> {
  if (typeof window === "undefined") return {};
  try {
    const raw = window.localStorage.getItem(sessionPreviewsKey(scope));
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};

    const result: Record<string, PreviewDocumentEntry> = {};
    for (const [sessionId, entry] of Object.entries(parsed as Record<string, unknown>)) {
      if (!sessionId || sessionId === "__none__") continue;
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
      const rec = entry as Record<string, unknown>;
      const seenKeys = new Set<string>();

      const rawTabs = Array.isArray(rec.tabs) ? rec.tabs : [];
      for (const rt of rawTabs) {
        if (!rt || typeof rt !== "object") continue;
        const rto = rt as Record<string, unknown>;
        if (!isValidDescriptor(rto.descriptor)) continue;
        const descriptor = sanitizeDescriptor(rto.descriptor);
        const previewKey = previewDescriptorKey(descriptor);
        if (!previewKey || seenKeys.has(previewKey)) continue;
        seenKeys.add(previewKey);
        const id = previewEntryId(sessionId, previewKey);
        result[id] = {
          sessionId,
          previewKey,
          descriptor,
          target: null,
          loading: false,
          error: null,
          view: normalizeViewMeta(rto.view),
          draftContent: null,
          editing: false,
        };
      }

      // Migrate legacy top-level descriptor if not already in tabs[].
      if (isValidDescriptor(rec.descriptor)) {
        const descriptor = sanitizeDescriptor(rec.descriptor);
        const previewKey = previewDescriptorKey(descriptor);
        if (previewKey && !seenKeys.has(previewKey)) {
          const id = previewEntryId(sessionId, previewKey);
          result[id] = {
            sessionId,
            previewKey,
            descriptor,
            target: null,
            loading: false,
            error: null,
            view: normalizeViewMeta(rec.view),
            draftContent: null,
            editing: false,
          };
        }
      }
    }
    return result;
  } catch {
    return {};
  }
}

/** Persists all open preview descriptors and view metadata without artificial tab-count eviction. */
export function savePersistedPreviewEntries(
  entries: Record<string, PreviewDocumentEntry>,
  scrollMap: Record<string, number>,
  scope = "",
): void {
  if (typeof window === "undefined") return;
  try {
    const bySession = new Map<string, PersistedPreviewTabEntry[]>();
    for (const entry of Object.values(entries)) {
      if (!entry.sessionId || entry.sessionId === "__none__") continue;
      if (entry.descriptor.kind === "history") continue;
      const scrollKey = previewEntryId(entry.sessionId, entry.previewKey);
      const scrollTop = scrollMap[scrollKey] ?? entry.view.scrollTop;
      const list = bySession.get(entry.sessionId) ?? [];
      list.push({
        key: entry.previewKey,
        descriptor: entry.descriptor,
        view: {
          ...entry.view,
          scrollTop: Number.isFinite(scrollTop) && scrollTop >= 0 ? scrollTop : 0,
        },
      });
      bySession.set(entry.sessionId, list);
    }

    const sessionEntries: Array<[string, PersistedSessionPreviewEntry]> = Array.from(
      bySession.entries(),
    ).map(([sessionId, tabs]) => [sessionId, { tabs }]);
    const capped =
      sessionEntries.length > MAX_PERSISTED_SESSIONS
        ? sessionEntries.slice(sessionEntries.length - MAX_PERSISTED_SESSIONS)
        : sessionEntries;
    window.localStorage.setItem(
      sessionPreviewsKey(scope),
      JSON.stringify(Object.fromEntries(capped)),
    );
  } catch {
    // ignore storage quota or privacy-mode storage errors
  }
}
