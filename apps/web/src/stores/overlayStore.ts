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
  daemonPopoverAutoOpened: boolean;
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
  openPopover: (popover: Exclude<ActivePopover, null>, opts?: { auto?: boolean }) => void;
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
  daemonPopoverAutoOpened: false,
  dragPayload: null,
  contextMenuCount: 0,

  openSettings: (tab = "appearance") =>
    set({ activeModal: "settings", settingsInitialTab: tab, activePopover: null, daemonPopoverAutoOpened: false }),
  toggleSettings: () =>
    set((s) => ({
      activeModal: s.activeModal === "settings" ? null : "settings",
      settingsInitialTab: "appearance",
      activePopover: null,
      daemonPopoverAutoOpened: false,
    })),
  openCommandPalette: () => set({ activeModal: "cmdPalette", activePopover: null, daemonPopoverAutoOpened: false }),
  toggleCommandPalette: () =>
    set((s) => ({
      activeModal: s.activeModal === "cmdPalette" ? null : "cmdPalette",
      activePopover: null,
      daemonPopoverAutoOpened: false,
    })),
  openQuickOpen: (mode) =>
    set({ activeModal: "quickOpen", quickOpenMode: mode, activePopover: null, daemonPopoverAutoOpened: false }),
  openCreateProject: () => set({ activeModal: "createProject", activePopover: null, daemonPopoverAutoOpened: false }),
  openNewSession: (target) =>
    set({ activeModal: "newSession", sessionModalTarget: target, activePopover: null, daemonPopoverAutoOpened: false }),
  closeModal: (expected) =>
    set((s) => (!expected || s.activeModal === expected ? { activeModal: null } : s)),
  openPopover: (popover, opts) =>
    set({
      activePopover: popover,
      daemonPopoverAutoOpened: Boolean(opts?.auto && popover === "daemon"),
    }),
  togglePopover: (popover) =>
    set((s) => ({
      activePopover: s.activePopover === popover ? null : popover,
      daemonPopoverAutoOpened: false,
    })),
  closePopover: () => set({ activePopover: null, daemonPopoverAutoOpened: false }),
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
      daemonPopoverAutoOpened: false,
      dragPayload: null,
      contextMenuCount: 0,
    }),
}));
