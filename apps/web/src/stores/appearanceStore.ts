import { create } from "zustand";
import {
  applyAppearanceToDocument,
  loadAppearanceSettings,
  normalizeAppearance,
  saveAppearanceSettings,
  type AppearanceSettings,
} from "../utils/appearance";

export interface AppearanceStoreState {
  appearance: AppearanceSettings;
  setAppearance: (next: AppearanceSettings) => void;
  zoomDelta: (delta: number) => void;
  zoomReset: () => void;
}

const initialAppearance = loadAppearanceSettings();
if (typeof document !== "undefined") {
  applyAppearanceToDocument(initialAppearance);
}

export const useAppearanceStore = create<AppearanceStoreState>((set, get) => ({
  appearance: initialAppearance,
  setAppearance: (next) => {
    const normalized = normalizeAppearance(next);
    saveAppearanceSettings(normalized);
    applyAppearanceToDocument(normalized);
    set({ appearance: normalized });
  },
  zoomDelta: (delta) => {
    const curr = get().appearance;
    get().setAppearance({ ...curr, uiZoom: curr.uiZoom + delta });
  },
  zoomReset: () => {
    const curr = get().appearance;
    get().setAppearance({ ...curr, uiZoom: 100 });
  },
}));
