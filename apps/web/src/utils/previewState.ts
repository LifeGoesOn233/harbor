import type { PreviewTarget } from "../components/PreviewStage";

export const DEFAULT_PREVIEW_VISIBLE_LINES = 1000;
export const MAX_PREVIEW_TABS = 12;
const STORAGE_KEY = "harbor.sessionPreviews.v1";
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
  | { kind: "diff"; repoRelPath: string; filePath?: string; staged: boolean; commit?: string };

export interface PreviewTabState {
  key: string;
  descriptor: PreviewDescriptor;
  target: PreviewTarget | null;
  loading: boolean;
  error: string | null;
  view: PreviewViewMeta;
}

export interface PreviewAnnotation {
  id: string;
  refString: string;
  comment: string;
}

export interface SessionPreviewState {
  open: boolean;
  target: PreviewTarget | null;
  descriptor: PreviewDescriptor | null;
  loading: boolean;
  error: string | null;
  view: PreviewViewMeta;
  tabs?: PreviewTabState[];
  activeTabKey?: string | null;
}

export function descriptorShortLabel(d: PreviewDescriptor): string {
  if (d.kind === "file") {
    const parts = d.relPath.split("/");
    return parts[parts.length - 1] || d.relPath;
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

export const EMPTY_SESSION_PREVIEW: SessionPreviewState = {
  open: false,
  target: null,
  descriptor: null,
  loading: false,
  error: null,
  view: EMPTY_PREVIEW_VIEW,
};

export function previewDescriptorKey(d: PreviewDescriptor | null): string | null {
  if (!d) return null;
  if (d.kind === "file") {
    return `file::${d.relPath}`;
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
  open: boolean;
  descriptor: PreviewDescriptor | null;
  view: PreviewViewMeta;
  tabs?: PersistedPreviewTabEntry[];
  activeTabKey?: string | null;
}

function isValidDescriptor(value: unknown): value is PreviewDescriptor {
  if (!value || typeof value !== "object") return false;
  const v = value as Record<string, unknown>;
  if (v.kind === "file") {
    return typeof v.relPath === "string" && v.relPath.length > 0;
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

/** Loads persisted per-session preview metadata from localStorage; targets hydrate on demand. */
export function loadPersistedPreviews(scope = ""): Record<string, SessionPreviewState> {
  if (typeof window === "undefined") return {};
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY + scope);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};

    const result: Record<string, SessionPreviewState> = {};
    for (const [sessionId, entry] of Object.entries(parsed as Record<string, unknown>)) {
      if (!sessionId || sessionId === "__none__") continue;
      if (!entry || typeof entry !== "object") continue;
      const rec = entry as Record<string, unknown>;
      const open = typeof rec.open === "boolean" ? rec.open : false;
      const descriptor = isValidDescriptor(rec.descriptor)
        ? sanitizeDescriptor(rec.descriptor)
        : null;
      const view = normalizeViewMeta(rec.view);

      const rawTabs = Array.isArray(rec.tabs) ? rec.tabs : [];
      const tabs: PreviewTabState[] = [];
      for (const rt of rawTabs) {
        if (!rt || typeof rt !== "object") continue;
        const rto = rt as Record<string, unknown>;
        if (!isValidDescriptor(rto.descriptor)) continue;
        const d = sanitizeDescriptor(rto.descriptor);
        const key = previewDescriptorKey(d);
        if (!key || tabs.some((t) => t.key === key)) continue;
        tabs.push({
          key,
          descriptor: d,
          target: null,
          loading: false,
          error: null,
          view: normalizeViewMeta(rto.view),
        });
      }
      if (descriptor) {
        const activeKey = previewDescriptorKey(descriptor);
        if (activeKey && !tabs.some((t) => t.key === activeKey)) {
          tabs.push({
            key: activeKey,
            descriptor,
            target: null,
            loading: false,
            error: null,
            view,
          });
        }
      }
      const activeTabKey =
        typeof rec.activeTabKey === "string" && tabs.some((t) => t.key === rec.activeTabKey)
          ? rec.activeTabKey
          : previewDescriptorKey(descriptor);

      if (!open && !descriptor && tabs.length === 0) continue;
      result[sessionId] = {
        open: Boolean(open && descriptor),
        target: null,
        descriptor,
        loading: false,
        error: null,
        view,
        tabs: tabs.slice(-MAX_PREVIEW_TABS),
        activeTabKey,
      };
    }
    return result;
  } catch {
    return {};
  }
}

/** Saves per-session preview descriptors and view metadata (without file content) to localStorage. */
export function savePersistedPreviews(
  map: Record<string, SessionPreviewState>,
  scrollMap: Record<string, number>,
  scope = "",
): void {
  if (typeof window === "undefined") return;
  try {
    const entries: Array<[string, PersistedSessionPreviewEntry]> = [];
    for (const [sessionId, state] of Object.entries(map)) {
      if (!sessionId || sessionId === "__none__") continue;
      const hasTabs = (state.tabs?.length ?? 0) > 0;
      if (!state.open && !state.descriptor && !hasTabs) continue;
      const activeKey = state.activeTabKey ?? previewDescriptorKey(state.descriptor);
      const activeScroll =
        (activeKey ? scrollMap[`${sessionId}::${activeKey}`] : undefined) ??
        scrollMap[sessionId] ??
        state.view.scrollTop;
      const persistedTabs = (state.tabs ?? []).slice(-MAX_PREVIEW_TABS).map((tab) => {
        const tabScroll =
          scrollMap[`${sessionId}::${tab.key}`] ??
          (tab.key === activeKey ? activeScroll : tab.view.scrollTop);
        return {
          key: tab.key,
          descriptor: tab.descriptor,
          view: {
            ...(tab.key === activeKey ? state.view : tab.view),
            scrollTop: Number.isFinite(tabScroll) && tabScroll >= 0 ? tabScroll : 0,
          },
        };
      });
      entries.push([
        sessionId,
        {
          open: state.open,
          descriptor: state.descriptor,
          view: {
            ...state.view,
            scrollTop: Number.isFinite(activeScroll) && activeScroll >= 0 ? activeScroll : 0,
          },
          tabs: persistedTabs,
          activeTabKey: activeKey,
        },
      ]);
    }
    const capped =
      entries.length > MAX_PERSISTED_SESSIONS
        ? entries.slice(entries.length - MAX_PERSISTED_SESSIONS)
        : entries;
    window.localStorage.setItem(STORAGE_KEY + scope, JSON.stringify(Object.fromEntries(capped)));
  } catch {
    // ignore quota or privacy-mode storage errors
  }
}
