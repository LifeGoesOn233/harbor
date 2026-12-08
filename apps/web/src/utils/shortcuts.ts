export type ShortcutId =
  | "commandPalette"
  | "quickOpen"
  | "workspaceSearch"
  | "terminalSearch"
  | "maximizeStage"
  | "nextApproval"
  | "settings"
  | "zoomIn"
  | "zoomOut"
  | "zoomReset"
  | "toggleLeftSidebar"
  | "toggleRightSidebar"
  | "togglePreviewStage";

export interface KeyCombo {
  key: string;
  meta?: boolean;
  ctrl?: boolean;
  shift?: boolean;
  alt?: boolean;
  altKeys?: string[];
}

export interface ShortcutDefinition {
  id: ShortcutId;
  label: string;
  description: string;
  category: "Navigation" | "Search & View" | "Terminal & Layout";
  mac: KeyCombo | null;
  other: KeyCombo | null;
}

export const SHORTCUT_DEFINITIONS: readonly ShortcutDefinition[] = [
  {
    id: "commandPalette",
    label: "Command Palette",
    description: "Jump to any project, session, or command",
    category: "Navigation",
    mac: { key: "k", meta: true },
    other: { key: "k", ctrl: true, shift: true },
  },
  {
    id: "quickOpen",
    label: "Quick Open File",
    description: "Fuzzy find files in the active session workspace",
    category: "Navigation",
    mac: { key: "p", meta: true },
    other: { key: "o", ctrl: true, shift: true },
  },
  {
    id: "nextApproval",
    label: "Next Session Needing Attention",
    description: "Jump to the next session waiting for user input",
    category: "Navigation",
    mac: { key: "a", alt: true },
    other: { key: "a", alt: true },
  },
  {
    id: "workspaceSearch",
    label: "Search in Workspace",
    description: "Full-text search across workspace repositories",
    category: "Search & View",
    mac: { key: "p", meta: true, shift: true },
    other: { key: "p", ctrl: true, shift: true },
  },
  {
    id: "terminalSearch",
    label: "Find in Terminal",
    description: "Search active terminal scrollback buffer",
    category: "Search & View",
    mac: { key: "f", meta: true },
    other: { key: "f", ctrl: true, shift: true },
  },
  {
    id: "settings",
    label: "Settings & Shortcuts",
    description: "Open Appearance, Font, Renderer, and Shortcuts",
    category: "Search & View",
    mac: { key: ",", meta: true },
    other: { key: ",", ctrl: true },
  },
  {
    id: "maximizeStage",
    label: "Toggle Maximize Terminal Stage",
    description: "Hide or restore sidebars and preview panes",
    category: "Terminal & Layout",
    mac: { key: "m", meta: true, shift: true },
    other: { key: "m", ctrl: true, shift: true },
  },
  {
    id: "toggleLeftSidebar",
    label: "Toggle Projects Sidebar",
    description: "Unbound on Linux/Windows so Ctrl+B passes to tmux/shell",
    category: "Terminal & Layout",
    mac: { key: "b", meta: true },
    other: null,
  },
  {
    id: "toggleRightSidebar",
    label: "Toggle Explorer Sidebar",
    description: "Unbound on Linux/Windows so Ctrl+J passes to terminal",
    category: "Terminal & Layout",
    mac: { key: "j", meta: true },
    other: null,
  },
  {
    id: "togglePreviewStage",
    label: "Toggle Preview Stage",
    description: "Unbound on Linux/Windows so Ctrl+E passes to readline",
    category: "Terminal & Layout",
    mac: { key: "e", meta: true },
    other: null,
  },
  {
    id: "zoomIn",
    label: "Zoom In",
    description: "Increase UI scale by 10%",
    category: "Terminal & Layout",
    mac: { key: "=", meta: true, altKeys: ["+"] },
    other: { key: "=", ctrl: true, altKeys: ["+"] },
  },
  {
    id: "zoomOut",
    label: "Zoom Out",
    description: "Decrease UI scale by 10%",
    category: "Terminal & Layout",
    mac: { key: "-", meta: true },
    other: { key: "-", ctrl: true },
  },
  {
    id: "zoomReset",
    label: "Reset Zoom to 100%",
    description: "Restore default UI zoom level",
    category: "Terminal & Layout",
    mac: { key: "0", meta: true },
    other: { key: "0", ctrl: true },
  },
] as const;

export const TERMINAL_LOCAL_SHORTCUTS: readonly { label: string; binding: string; note: string }[] = [
  {
    label: "Copy Selection",
    binding: "Ctrl+Shift+C",
    note: "Copies active terminal selection to clipboard",
  },
  {
    label: "Paste Bracketed",
    binding: "Ctrl+Shift+V",
    note: "Pastes text or image safely into the active shell/TUI",
  },
  {
    label: "All Bare Ctrl+A..Z",
    binding: "Passed to PTY",
    note: "Ctrl+C/K/E/B/P/N/R/W/J go straight to shell, tmux, Vim, and TUI agents",
  },
];

export function isMacPlatform(): boolean {
  if (typeof navigator === "undefined") return false;
  return /mac|iphone|ipad/i.test(navigator.platform || navigator.userAgent);
}

function activeCombo(def: ShortcutDefinition, isMac: boolean): KeyCombo | null {
  return isMac ? def.mac : def.other;
}

export function formatCombo(combo: KeyCombo | null, isMac = isMacPlatform()): string {
  if (!combo) return "";
  const keyLabel = combo.key === " " ? "Space" : combo.key.toUpperCase();
  if (isMac) {
    const parts: string[] = [];
    if (combo.ctrl) parts.push("⌃");
    if (combo.alt) parts.push("⌥");
    if (combo.shift) parts.push("⇧");
    if (combo.meta) parts.push("⌘");
    parts.push(keyLabel);
    return parts.join("");
  }
  const parts: string[] = [];
  if (combo.ctrl) parts.push("Ctrl");
  if (combo.alt) parts.push("Alt");
  if (combo.shift) parts.push("Shift");
  if (combo.meta) parts.push("Meta");
  parts.push(keyLabel);
  return parts.join("+");
}

export function formatShortcut(id: ShortcutId, isMac = isMacPlatform()): string {
  const def = SHORTCUT_DEFINITIONS.find((d) => d.id === id);
  if (!def) return "";
  return formatCombo(activeCombo(def, isMac), isMac);
}

export function matchCombo(ev: KeyboardEvent, combo: KeyCombo | null): boolean {
  if (!combo) return false;
  const lower = ev.key.toLowerCase();
  const keyMatched =
    lower === combo.key || Boolean(combo.altKeys?.some((altKey) => lower === altKey));
  if (!keyMatched) return false;
  if (Boolean(ev.metaKey) !== Boolean(combo.meta)) return false;
  if (Boolean(ev.ctrlKey) !== Boolean(combo.ctrl)) return false;
  if (Boolean(ev.altKey) !== Boolean(combo.alt)) return false;
  // Allow Shift+= producing '+' on ANSI keyboards to match zoomIn without failing shift check
  const allowShiftOnPlus = lower === "+" && !combo.shift;
  if (!allowShiftOnPlus && Boolean(ev.shiftKey) !== Boolean(combo.shift)) return false;
  return true;
}

export function matchGlobalShortcut(
  ev: KeyboardEvent,
  isMac = isMacPlatform(),
): ShortcutId | null {
  for (const def of SHORTCUT_DEFINITIONS) {
    const combo = activeCombo(def, isMac);
    if (matchCombo(ev, combo)) {
      return def.id;
    }
  }
  return null;
}

export function shouldBypassTerminalKeyEvent(
  ev: KeyboardEvent,
  isMac = isMacPlatform(),
): boolean {
  return matchGlobalShortcut(ev, isMac) !== null;
}
