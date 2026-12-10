import { create } from "zustand";
import type { PreviewAnnotation } from "../utils/previewState";

export interface DraftItem extends PreviewAnnotation {
  sourceKind: "file" | "diff" | "terminal";
  createdAt: number;
}

export interface DraftStoreState {
  itemsBySession: Record<string, DraftItem[]>;
  addAnnotation: (
    sessionId: string,
    ann: PreviewAnnotation,
    sourceKind?: DraftItem["sourceKind"],
  ) => void;
  removeAnnotation: (sessionId: string, id: string) => void;
  clearSession: (sessionId: string) => void;
  reset: () => void;
}

const EMPTY_ITEMS: DraftItem[] = [];

export function selectSessionDraftItems(
  state: DraftStoreState,
  sessionId: string,
): DraftItem[] {
  return state.itemsBySession[sessionId] ?? EMPTY_ITEMS;
}

export const useDraftStore = create<DraftStoreState>((set) => ({
  itemsBySession: {},
  addAnnotation: (sessionId, ann, sourceKind = "file") =>
    set((s) => ({
      itemsBySession: {
        ...s.itemsBySession,
        [sessionId]: [
          ...(s.itemsBySession[sessionId] ?? []),
          { ...ann, sourceKind, createdAt: Date.now() },
        ],
      },
    })),
  removeAnnotation: (sessionId, id) =>
    set((s) => ({
      itemsBySession: {
        ...s.itemsBySession,
        [sessionId]: (s.itemsBySession[sessionId] ?? []).filter((item) => item.id !== id),
      },
    })),
  clearSession: (sessionId) =>
    set((s) => {
      if (!(sessionId in s.itemsBySession)) return s;
      const next = { ...s.itemsBySession };
      delete next[sessionId];
      return { itemsBySession: next };
    }),
  reset: () => set({ itemsBySession: {} }),
}));
