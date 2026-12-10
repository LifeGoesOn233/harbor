import { create } from "zustand";
import type { QuickOpenMode } from "../components/QuickOpenModal";
import type { NodeRef } from "../generated";
import type { WorkbenchDragPayload } from "../utils/workbenchLayout";

export type ActiveModal =
  | null
  | "settings"
  | "cmdPalette"
  | "quickOpen"
  | "createProject"
  | "newSession";

export type ActivePopover = null | "daemon" | "nodes" | "run";

export interface SessionModalTarget {
  projectId: string;
  node?: NodeRef;
  path?: string;
}

export interface OverlayStoreState {
  activeModal: ActiveModal;
  settingsInitialTab: "appearance" | "shortcuts";
  quickOpenMode: QuickOpenMode;
  sessionModalTarget: SessionModalTarget | null;
  activePopover: ActivePopover;
  dragPayload: WorkbenchDragPayload | null;
  contextMenuCount: number;

  openSettings: (tab?: "appearance" | "shortcuts") => void;
  toggleSettings: () => void;
  openCommandPalette: () => void;
  toggleCommandPalette: () => void;
  openQuickOpen: (mode: QuickOpenMode) => void;
  openCreateProject: () => void;
  openNewSession: (target: SessionModalTarget) => void;
  closeModal: (expected?: Exclude<ActiveModal, null>) => void;
  togglePopover: (popover: Exclude<ActivePopover, null>) => void;
  closePopover: () => void;
  setDragPayload: (payload: WorkbenchDragPayload | null) => void;
  registerContextMenu: () => () => void;
  resetOverlays: () => void;
}

export const selectHasBlockingOverlay = (s: OverlayStoreState): boolean =>
  Boolean(s.activeModal || s.activePopover || s.dragPayload || s.contextMenuCount > 0);

export const useOverlayStore = create<OverlayStoreState>((set) => ({
  activeModal: null,
  settingsInitialTab: "appearance",
  quickOpenMode: "files",
  sessionModalTarget: null,
  activePopover: null,
  dragPayload: null,
  contextMenuCount: 0,

  openSettings: (tab = "appearance") =>
    set({ activeModal: "settings", settingsInitialTab: tab, activePopover: null }),
  toggleSettings: () =>
    set((s) => ({
      activeModal: s.activeModal === "settings" ? null : "settings",
      settingsInitialTab: "appearance",
      activePopover: null,
    })),
  openCommandPalette: () => set({ activeModal: "cmdPalette", activePopover: null }),
  toggleCommandPalette: () =>
    set((s) => ({
      activeModal: s.activeModal === "cmdPalette" ? null : "cmdPalette",
      activePopover: null,
    })),
  openQuickOpen: (mode) =>
    set({ activeModal: "quickOpen", quickOpenMode: mode, activePopover: null }),
  openCreateProject: () => set({ activeModal: "createProject", activePopover: null }),
  openNewSession: (target) =>
    set({ activeModal: "newSession", sessionModalTarget: target, activePopover: null }),
  closeModal: (expected) =>
    set((s) => (!expected || s.activeModal === expected ? { activeModal: null } : s)),
  togglePopover: (popover) =>
    set((s) => ({ activePopover: s.activePopover === popover ? null : popover })),
  closePopover: () => set({ activePopover: null }),
  setDragPayload: (dragPayload) => set({ dragPayload }),
  registerContextMenu: () => {
    let active = true;
    set((s) => ({ contextMenuCount: s.contextMenuCount + 1 }));
    return () => {
      if (!active) return;
      active = false;
      set((s) => ({ contextMenuCount: Math.max(0, s.contextMenuCount - 1) }));
    };
  },
  resetOverlays: () =>
    set({
      activeModal: null,
      sessionModalTarget: null,
      activePopover: null,
      dragPayload: null,
      contextMenuCount: 0,
    }),
}));
