import { applyDesktopZoom } from "../api/client";

export type TerminalRendererMode = "auto" | "dom" | "webgl";

export interface AppearanceSettings {
  terminalFontFamily: string;
  terminalFontSize: number;
  terminalLineHeight: number;
  terminalRenderer: TerminalRendererMode;
  uiZoom: number;
}

const STORAGE_KEY = "harbor:appearance:v1";

export const DEFAULT_TERMINAL_FONT_STACK =
  '"Maple Mono NF CN", "JetBrainsMono Nerd Font", "JetBrains Mono", "MesloLGS NF", "Symbols Nerd Font Mono", "Noto Sans Mono", "Noto Sans CJK SC", Menlo, Monaco, Consolas, monospace';

export const DEFAULT_APPEARANCE: AppearanceSettings = {
  terminalFontFamily: DEFAULT_TERMINAL_FONT_STACK,
  terminalFontSize: 13.5,
  terminalLineHeight: 1.35,
  terminalRenderer: "auto",
  uiZoom: 100,
};

function clampNumber(val: unknown, min: number, max: number, fallback: number): number {
  const num = typeof val === "number" ? val : Number(val);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(max, Math.max(min, num));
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

  const font =
    typeof raw.terminalFontFamily === "string" && raw.terminalFontFamily.trim().length > 0
      ? raw.terminalFontFamily.trim()
      : DEFAULT_APPEARANCE.terminalFontFamily;

  return {
    terminalFontFamily: font,
    terminalFontSize: Math.round(clampNumber(raw.terminalFontSize, 11, 20, DEFAULT_APPEARANCE.terminalFontSize) * 2) / 2,
    terminalLineHeight: Math.round(clampNumber(raw.terminalLineHeight, 1.15, 1.6, DEFAULT_APPEARANCE.terminalLineHeight) * 20) / 20,
    terminalRenderer: renderer,
    uiZoom: Math.round(clampNumber(raw.uiZoom, 80, 150, DEFAULT_APPEARANCE.uiZoom) / 5) * 5,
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
  document.documentElement.style.setProperty("--font-mono", settings.terminalFontFamily);
  const handledByElectron = applyDesktopZoom(settings.uiZoom);
  if (!handledByElectron) {
    document.documentElement.style.zoom =
      settings.uiZoom === 100 ? "" : `${settings.uiZoom / 100}`;
  }
}
