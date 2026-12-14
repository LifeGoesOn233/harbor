import { create } from "zustand";
import { getActiveDaemonProfile, harborApi, hubScopeKey } from "../api/client";
import type { PreviewTarget } from "../components/preview/types";
import {
  EMPTY_PREVIEW_VIEW,
  loadPersistedPreviewEntries,
  previewDescriptorKey,
  previewEntryId,
  previewTargetsEqual,
  savePersistedPreviewEntries,
  type PreviewDescriptor,
  type PreviewDocumentEntry,
  type PreviewViewMeta,
} from "../utils/previewState";

export const MAX_CLOSED_PREVIEW_CACHE = 24;

export interface ScrollToLineTarget {
  sessionId: string;
  previewKey: string;
  line: number;
  seq: number;
}

export interface LastClosedPreview {
  projectId: string;
  sessionId: string;
  descriptor: PreviewDescriptor;
}

export interface PreviewStoreState {
  scope: string;
  entries: Record<string, PreviewDocumentEntry>;
  scrollToLineTarget: ScrollToLineTarget | null;
  lastClosedPreview: LastClosedPreview | null;

  hydrateForScope: (scope: string) => void;
  loadPreview: (
    sessionId: string,
    descriptor: PreviewDescriptor,
    opts?: { silent?: boolean; resetView?: boolean },
  ) => Promise<boolean>;
  updateViewMeta: (
    sessionId: string,
    previewKey: string,
    patch: Partial<PreviewViewMeta>,
  ) => void;
  setScrollTop: (sessionId: string, previewKey: string, scrollTop: number) => void;
  getScrollTop: (sessionId: string, previewKey: string) => number;
  setDraft: (
    sessionId: string,
    previewKey: string,
    draftContent: string | null,
    editing: boolean,
  ) => void;
  markFileSaved: (
    sessionId: string,
    relPath: string,
    nextContent: string,
    newSize: number,
  ) => void;
  requestScrollToLine: (sessionId: string, previewKey: string, line: number) => void;
  clearScrollToLine: (seq: number) => void;
  setLastClosedPreview: (last: LastClosedPreview | null) => void;
  removeSessions: (sessionIds: readonly string[]) => void;
  pruneClosedEntries: (openEntryIds: ReadonlySet<string>, maxClosedCache?: number) => void;
  flushPersist: () => void;
}

const scrollMap: Record<string, number> = {};
const inFlightControllers = new Map<string, AbortController>();
const reqSeqByEntry = new Map<string, number>();
const accessSeqByEntry = new Map<string, number>();
let accessSeq = 0;
let persistTimer: number | null = null;
let scrollToLineSeq = 0;

function touchAccess(entryId: string) {
  accessSeq += 1;
  accessSeqByEntry.set(entryId, accessSeq);
}

function seedScrollMap(entries: Record<string, PreviewDocumentEntry>) {
  for (const key of Object.keys(scrollMap)) {
    delete scrollMap[key];
  }
  accessSeqByEntry.clear();
  for (const [id, entry] of Object.entries(entries)) {
    scrollMap[id] = entry.view.scrollTop;
    touchAccess(id);
  }
}

function abortAllInFlight() {
  for (const controller of inFlightControllers.values()) {
    controller.abort();
  }
  inFlightControllers.clear();
  reqSeqByEntry.clear();
}

function isAbortError(err: unknown): boolean {
  return err instanceof DOMException
    ? err.name === "AbortError"
    : typeof err === "object" && err !== null && (err as { name?: string }).name === "AbortError";
}

function schedulePersist(get: () => PreviewStoreState) {
  if (typeof window === "undefined") return;
  if (persistTimer !== null) {
    window.clearTimeout(persistTimer);
  }
  persistTimer = window.setTimeout(() => {
    persistTimer = null;
    const { entries, scope } = get();
    savePersistedPreviewEntries(entries, scrollMap, scope);
  }, 250);
}

const initialScope = hubScopeKey(getActiveDaemonProfile());
const initialEntries = loadPersistedPreviewEntries(initialScope);
seedScrollMap(initialEntries);

export const usePreviewStore = create<PreviewStoreState>((set, get) => ({
  scope: initialScope,
  entries: initialEntries,
  scrollToLineTarget: null,
  lastClosedPreview: null,

  hydrateForScope: (scope) => {
    abortAllInFlight();
    if (persistTimer !== null) {
      window.clearTimeout(persistTimer);
      persistTimer = null;
    }
    const nextEntries = loadPersistedPreviewEntries(scope);
    seedScrollMap(nextEntries);
    set({
      scope,
      entries: nextEntries,
      scrollToLineTarget: null,
      lastClosedPreview: null,
    });
  },

  loadPreview: async (sessionId, descriptor, opts) => {
    const previewKey = previewDescriptorKey(descriptor);
    if (!previewKey) return false;
    const entryId = previewEntryId(sessionId, previewKey);
    const expectedScope = get().scope;
    touchAccess(entryId);

    inFlightControllers.get(entryId)?.abort();
    const controller = new AbortController();
    inFlightControllers.set(entryId, controller);
    const reqSeq = (reqSeqByEntry.get(entryId) ?? 0) + 1;
    reqSeqByEntry.set(entryId, reqSeq);

    if (opts?.resetView) {
      scrollMap[entryId] = 0;
    }

    set((s) => {
      const existing = s.entries[entryId];
      const nextView = opts?.resetView
        ? { ...EMPTY_PREVIEW_VIEW }
        : (existing?.view ?? { ...EMPTY_PREVIEW_VIEW });
      const nextTarget = existing?.target ?? null;
      const nextLoading = opts?.silent ? (existing?.loading ?? false) : !nextTarget || !opts?.silent;
      const nextError = opts?.silent ? (existing?.error ?? null) : null;
      return {
        entries: {
          ...s.entries,
          [entryId]: {
            sessionId,
            previewKey,
            descriptor,
            target: nextTarget,
            loading: nextTarget ? Boolean(!opts?.silent && !existing) : nextLoading,
            error: nextError,
            view: nextView,
            draftContent: existing?.draftContent ?? null,
            editing: existing?.editing ?? false,
          },
        },
      };
    });
    schedulePersist(get);

    try {
      let nextTarget: PreviewTarget;
      if (descriptor.kind === "file") {
        nextTarget = {
          kind: "file",
          data: await harborApi.readSessionFile(sessionId, descriptor.relPath, controller.signal),
        };
      } else if (descriptor.kind === "history") {
        nextTarget = {
          kind: "history",
          data: await harborApi.getSessionHistory(descriptor.sessionId, controller.signal),
          title: descriptor.title,
        };
      } else {
        try {
          const structured = await harborApi.getSessionGitStructuredDiff(
            sessionId,
            descriptor.repoRelPath,
            {
              file: descriptor.filePath,
              staged: descriptor.staged,
              commit: descriptor.commit,
              signal: controller.signal,
            },
          );
          nextTarget = {
            kind: "diff",
            data: {
              repo_rel_path: descriptor.repoRelPath,
              file_path: descriptor.filePath ?? null,
              staged: descriptor.staged,
              commit: descriptor.commit ?? null,
              diff: "",
            },
            structured,
          };
        } catch (err) {
          if (controller.signal.aborted || isAbortError(err)) throw err;
          nextTarget = descriptor.commit
            ? {
                kind: "diff",
                data: await harborApi.getSessionGitCommitDiff(
                  sessionId,
                  descriptor.repoRelPath,
                  descriptor.commit,
                  controller.signal,
                ),
              }
            : {
                kind: "diff",
                data: await harborApi.getSessionGitDiff(
                  sessionId,
                  descriptor.repoRelPath,
                  descriptor.filePath,
                  descriptor.staged,
                  controller.signal,
                ),
              };
        }
      }

      if (
        controller.signal.aborted ||
        reqSeqByEntry.get(entryId) !== reqSeq ||
        get().scope !== expectedScope
      ) {
        return false;
      }

      set((s) => {
        const curr = s.entries[entryId];
        if (!curr) return s;
        if (opts?.silent && previewTargetsEqual(curr.target, nextTarget)) {
          return {
            entries: {
              ...s.entries,
              [entryId]: { ...curr, loading: false, error: null },
            },
          };
        }
        return {
          entries: {
            ...s.entries,
            [entryId]: {
              ...curr,
              target: nextTarget,
              loading: false,
              error: null,
            },
          },
        };
      });
      schedulePersist(get);
      return true;
    } catch (err) {
      if (
        controller.signal.aborted ||
        isAbortError(err) ||
        reqSeqByEntry.get(entryId) !== reqSeq ||
        get().scope !== expectedScope
      ) {
        return false;
      }
      const message = err instanceof Error ? err.message : String(err);
      set((s) => {
        const curr = s.entries[entryId];
        if (!curr) return s;
        if (opts?.silent && curr.target) {
          return {
            entries: {
              ...s.entries,
              [entryId]: { ...curr, loading: false },
            },
          };
        }
        return {
          entries: {
            ...s.entries,
            [entryId]: {
              ...curr,
              target: null,
              loading: false,
              error: message,
            },
          },
        };
      });
      schedulePersist(get);
      return false;
    } finally {
      if (inFlightControllers.get(entryId) === controller) {
        inFlightControllers.delete(entryId);
      }
    }
  },

  updateViewMeta: (sessionId, previewKey, patch) => {
    const entryId = previewEntryId(sessionId, previewKey);
    touchAccess(entryId);
    set((s) => {
      const curr = s.entries[entryId];
      if (!curr) return s;
      return {
        entries: {
          ...s.entries,
          [entryId]: {
            ...curr,
            view: { ...curr.view, ...patch },
          },
        },
      };
    });
    schedulePersist(get);
  },

  setScrollTop: (sessionId, previewKey, scrollTop) => {
    const entryId = previewEntryId(sessionId, previewKey);
    scrollMap[entryId] = scrollTop;
    schedulePersist(get);
  },

  getScrollTop: (sessionId, previewKey) => {
    const entryId = previewEntryId(sessionId, previewKey);
    return scrollMap[entryId] ?? get().entries[entryId]?.view.scrollTop ?? 0;
  },

  setDraft: (sessionId, previewKey, draftContent, editing) => {
    const entryId = previewEntryId(sessionId, previewKey);
    touchAccess(entryId);
    set((s) => {
      const curr = s.entries[entryId];
      if (!curr) return s;
      if (curr.draftContent === draftContent && curr.editing === editing) return s;
      return {
        entries: {
          ...s.entries,
          [entryId]: {
            ...curr,
            draftContent,
            editing,
          },
        },
      };
    });
  },

  markFileSaved: (sessionId, relPath, nextContent, newSize) => {
    const previewKey = previewDescriptorKey({ kind: "file", relPath });
    if (!previewKey) return;
    const entryId = previewEntryId(sessionId, previewKey);
    touchAccess(entryId);
    const nextTarget: PreviewTarget = {
      kind: "file",
      data: {
        rel_path: relPath,
        size: newSize,
        is_binary: false,
        truncated: false,
        content: nextContent,
      },
    };
    set((s) => {
      const curr = s.entries[entryId];
      if (!curr) return s;
      return {
        entries: {
          ...s.entries,
          [entryId]: {
            ...curr,
            target: nextTarget,
            loading: false,
            error: null,
            draftContent: null,
            editing: false,
          },
        },
      };
    });
    schedulePersist(get);
  },

  requestScrollToLine: (sessionId, previewKey, line) => {
    scrollToLineSeq += 1;
    set({
      scrollToLineTarget: {
        sessionId,
        previewKey,
        line,
        seq: scrollToLineSeq,
      },
    });
  },

  clearScrollToLine: (seq) =>
    set((s) => (s.scrollToLineTarget?.seq === seq ? { scrollToLineTarget: null } : s)),

  setLastClosedPreview: (lastClosedPreview) => set({ lastClosedPreview }),

  removeSessions: (sessionIds) => {
    if (sessionIds.length === 0) return;
    const doomed = new Set(sessionIds);
    for (const key of Array.from(inFlightControllers.keys())) {
      const sid = key.split("::", 1)[0];
      if (doomed.has(sid)) {
        inFlightControllers.get(key)?.abort();
        inFlightControllers.delete(key);
        reqSeqByEntry.delete(key);
      }
    }
    for (const key of Object.keys(scrollMap)) {
      const sid = key.split("::", 1)[0];
      if (doomed.has(sid)) {
        delete scrollMap[key];
        accessSeqByEntry.delete(key);
      }
    }
    set((s) => {
      let changed = false;
      const next = { ...s.entries };
      for (const [id, entry] of Object.entries(next)) {
        if (doomed.has(entry.sessionId)) {
          delete next[id];
          changed = true;
        }
      }
      const clearLastClosed =
        s.lastClosedPreview !== null && doomed.has(s.lastClosedPreview.sessionId);
      const clearScrollTarget =
        s.scrollToLineTarget !== null && doomed.has(s.scrollToLineTarget.sessionId);
      if (!changed && !clearLastClosed && !clearScrollTarget) return s;
      return {
        ...(changed ? { entries: next } : {}),
        ...(clearLastClosed ? { lastClosedPreview: null } : {}),
        ...(clearScrollTarget ? { scrollToLineTarget: null } : {}),
      };
    });
    schedulePersist(get);
  },

  pruneClosedEntries: (openEntryIds, maxClosedCache = MAX_CLOSED_PREVIEW_CACHE) => {
    const currentEntries = get().entries;
    const closedClean: Array<{ id: string; seq: number }> = [];
    for (const [id, entry] of Object.entries(currentEntries)) {
      if (openEntryIds.has(id) || entry.editing || entry.draftContent !== null) {
        continue;
      }
      closedClean.push({ id, seq: accessSeqByEntry.get(id) ?? 0 });
    }
    if (closedClean.length <= maxClosedCache) return;
    closedClean.sort((a, b) => b.seq - a.seq);
    const toEvict = closedClean.slice(maxClosedCache).map((item) => item.id);
    for (const id of toEvict) {
      inFlightControllers.get(id)?.abort();
      inFlightControllers.delete(id);
      reqSeqByEntry.delete(id);
      accessSeqByEntry.delete(id);
      delete scrollMap[id];
    }
    set((s) => {
      let changed = false;
      const next = { ...s.entries };
      for (const id of toEvict) {
        if (id in next) {
          delete next[id];
          changed = true;
        }
      }
      return changed ? { entries: next } : s;
    });
    schedulePersist(get);
  },

  flushPersist: () => {
    if (persistTimer !== null) {
      window.clearTimeout(persistTimer);
      persistTimer = null;
    }
    const { entries, scope } = get();
    savePersistedPreviewEntries(entries, scrollMap, scope);
  },
}));
