import type { ITheme } from "@xterm/xterm";
import { applyDesktopZoom } from "../api/client";
import { getTerminalTheme, isTerminalThemeId, type TerminalThemeId } from "./terminalThemes";

export type TerminalRendererMode = "auto" | "dom" | "webgl";
export type TerminalCursorStyle = "bar" | "block" | "underline";

export interface AppearanceSettings {
  schemaVersion?: number;
  terminalFontFamily: string;
  terminalFontSize: number;
  terminalLineHeight: number;
  terminalLetterSpacing: number;
  terminalPadding: number;
  terminalLigatures: boolean;
  terminalCursorStyle: TerminalCursorStyle;
  terminalCursorBlink: boolean;
  copyOnSelect: boolean;
  terminalRenderer: TerminalRendererMode;
  terminalTheme: TerminalThemeId;
  terminalCustomBg: string | null;
  terminalCustomCursor: string | null;
  uiFontFamily: string;
  uiFontSize: number;
  uiZoom: number;
}

const STORAGE_KEY = "harbor:appearance:v1";
export const APPEARANCE_SCHEMA_VERSION = 2;

export const DEFAULT_TERMINAL_FONT_STACK =
  '"Maple Mono NF CN", "JetBrainsMono Nerd Font", "JetBrains Mono", "MesloLGS NF", "Symbols Nerd Font Mono", "Noto Sans Mono", "Noto Sans CJK SC", Menlo, Monaco, Consolas, monospace';

export const DEFAULT_APPEARANCE: AppearanceSettings = {
  schemaVersion: APPEARANCE_SCHEMA_VERSION,
  terminalFontFamily: DEFAULT_TERMINAL_FONT_STACK,
  terminalFontSize: 14,
  terminalLineHeight: 1.0,
  terminalLetterSpacing: 0,
  terminalPadding: 8,
  terminalLigatures: false,
  terminalCursorStyle: "bar",
  terminalCursorBlink: true,
  copyOnSelect: false,
  terminalRenderer: "auto",
  terminalTheme: "ghostty-dark",
  terminalCustomBg: null,
  terminalCustomCursor: null,
  uiFontFamily: "",
  uiFontSize: 13,
  uiZoom: 100,
};

function clampNumber(val: unknown, min: number, max: number, fallback: number): number {
  const num = typeof val === "number" ? val : Number(val);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(max, Math.max(min, num));
}

function normalizeHexColor(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  return /^#[0-9a-fA-F]{6}$/.test(trimmed) ? trimmed.toLowerCase() : null;
}

export function normalizeAppearance(
  raw: Partial<AppearanceSettings> | null | undefined,
): AppearanceSettings {
  if (!raw) return { ...DEFAULT_APPEARANCE };
  const renderer =
    raw.terminalRenderer === "dom" ||
    raw.terminalRenderer === "webgl" ||
    raw.terminalRenderer === "auto"
      ? raw.terminalRenderer
      : DEFAULT_APPEARANCE.terminalRenderer;

  const cursorStyle: TerminalCursorStyle =
    raw.terminalCursorStyle === "bar" ||
    raw.terminalCursorStyle === "block" ||
    raw.terminalCursorStyle === "underline"
      ? raw.terminalCursorStyle
      : DEFAULT_APPEARANCE.terminalCursorStyle;

  const font =
    typeof raw.terminalFontFamily === "string" && raw.terminalFontFamily.trim().length > 0
      ? raw.terminalFontFamily.trim()
      : DEFAULT_APPEARANCE.terminalFontFamily;

  const rawLineHeight =
    (raw.schemaVersion ?? 1) < APPEARANCE_SCHEMA_VERSION && raw.terminalLineHeight === 1.3
      ? 1.0
      : raw.terminalLineHeight;

  return {
    schemaVersion: APPEARANCE_SCHEMA_VERSION,
    terminalFontFamily: font,
    terminalFontSize: Math.round(
      clampNumber(raw.terminalFontSize, 11, 22, DEFAULT_APPEARANCE.terminalFontSize),
    ),
    terminalLineHeight:
      Math.round(
        clampNumber(rawLineHeight, 1.0, 1.5, DEFAULT_APPEARANCE.terminalLineHeight) * 20,
      ) / 20,
    terminalLetterSpacing:
      Math.round(
        clampNumber(raw.terminalLetterSpacing, -1, 2, DEFAULT_APPEARANCE.terminalLetterSpacing) * 2,
      ) / 2,
    terminalPadding:
      Math.round(
        clampNumber(raw.terminalPadding, 4, 18, DEFAULT_APPEARANCE.terminalPadding) / 2,
      ) * 2,
    terminalLigatures:
      typeof raw.terminalLigatures === "boolean"
        ? raw.terminalLigatures
        : DEFAULT_APPEARANCE.terminalLigatures,
    terminalCursorStyle: cursorStyle,
    terminalCursorBlink:
      typeof raw.terminalCursorBlink === "boolean"
        ? raw.terminalCursorBlink
        : DEFAULT_APPEARANCE.terminalCursorBlink,
    copyOnSelect:
      typeof raw.copyOnSelect === "boolean" ? raw.copyOnSelect : DEFAULT_APPEARANCE.copyOnSelect,
    terminalRenderer: renderer,
    terminalTheme: isTerminalThemeId(raw.terminalTheme)
      ? raw.terminalTheme
      : DEFAULT_APPEARANCE.terminalTheme,
    terminalCustomBg: normalizeHexColor(raw.terminalCustomBg),
    terminalCustomCursor: normalizeHexColor(raw.terminalCustomCursor),
    uiFontFamily: typeof raw.uiFontFamily === "string" ? raw.uiFontFamily : DEFAULT_APPEARANCE.uiFontFamily,
    uiFontSize: Math.round(clampNumber(raw.uiFontSize, 11, 18, DEFAULT_APPEARANCE.uiFontSize)),
    uiZoom: Math.round(clampNumber(raw.uiZoom, 80, 150, DEFAULT_APPEARANCE.uiZoom) / 5) * 5,
  };
}

export function resolveEffectiveTerminalXtermTheme(settings: AppearanceSettings): ITheme {
  const base = getTerminalTheme(settings.terminalTheme).xterm;
  return {
    ...base,
    ...(settings.terminalCustomBg
      ? { background: settings.terminalCustomBg, cursorAccent: settings.terminalCustomBg }
      : {}),
    ...(settings.terminalCustomCursor ? { cursor: settings.terminalCustomCursor } : {}),
  };
}

export function loadAppearanceSettings(): AppearanceSettings {
  if (typeof window === "undefined") return { ...DEFAULT_APPEARANCE };
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return { ...DEFAULT_APPEARANCE };
    return normalizeAppearance(JSON.parse(raw) as Partial<AppearanceSettings>);
  } catch {
    return { ...DEFAULT_APPEARANCE };
  }
}

export function saveAppearanceSettings(settings: AppearanceSettings): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(settings));
  } catch {
    // ignore storage quota / privacy mode errors
  }
}

export function shortFontLabel(fontFamily: string): string {
  const first = fontFamily.split(",")[0]?.trim().replace(/^["']|["']$/g, "");
  return first || "Monospace";
}

export function formatFontStackChoice(primaryFont: string): string {
  const clean = primaryFont.trim().replace(/^["']|["']$/g, "");
  if (!clean) return DEFAULT_TERMINAL_FONT_STACK;
  const quoted = /\s/.test(clean) ? `"${clean}"` : clean;
  return `${quoted}, "Symbols Nerd Font Mono", "Noto Sans Mono", "Noto Sans CJK SC", monospace`;
}

export function applyAppearanceToDocument(settings: AppearanceSettings): void {
  if (typeof document === "undefined") return;
  const uiFont = settings.uiFontFamily.trim();
  document.documentElement.style.setProperty(
    "--workbench-font", CSS.supports("font-family", uiFont) ? uiFont : "",
  );
  document.documentElement.style.setProperty("--font-mono", settings.terminalFontFamily);
  document.documentElement.style.setProperty(
    "--ui-font-scale", String(settings.uiFontSize / DEFAULT_APPEARANCE.uiFontSize),
  );
  const theme = getTerminalTheme(settings.terminalTheme);
  document.documentElement.style.setProperty(
    "--bg-terminal",
    settings.terminalCustomBg || theme.xterm.background || "#141518",
  );
  document.documentElement.style.setProperty(
    "--terminal-padding",
    `${settings.terminalPadding}px`,
  );
  const handledByElectron = applyDesktopZoom(settings.uiZoom);
  if (!handledByElectron) {
    document.documentElement.style.zoom =
      settings.uiZoom === 100 ? "" : `${settings.uiZoom / 100}`;
  }
}
