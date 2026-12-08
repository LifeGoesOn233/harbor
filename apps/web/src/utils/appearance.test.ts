import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  APPEARANCE_SCHEMA_VERSION,
  DEFAULT_APPEARANCE,
  DEFAULT_TERMINAL_FONT_STACK,
  formatFontStackChoice,
  loadAppearanceSettings,
  normalizeAppearance,
  resolveEffectiveTerminalXtermTheme,
  saveAppearanceSettings,
  shortFontLabel,
} from "./appearance";

describe("appearance", () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  it("returns defaults for null/undefined input", () => {
    expect(normalizeAppearance(null)).toEqual(DEFAULT_APPEARANCE);
    expect(normalizeAppearance(undefined)).toEqual(DEFAULT_APPEARANCE);
  });

  it("clamps numeric settings and validates colors, enums, and fonts", () => {
    const normalized = normalizeAppearance({
      terminalFontFamily: "  Fira Code  ",
      terminalFontSize: 99,
      terminalLineHeight: 1.23,
      terminalLetterSpacing: 5,
      terminalPadding: 9,
      terminalRenderer: "webgl",
      terminalCursorStyle: "underline",
      terminalCustomBg: "  #AABBCC ",
      terminalCustomCursor: "not-a-hex",
      uiFontSize: 3,
      uiZoom: 147,
    });

    expect(normalized.terminalFontFamily).toBe("Fira Code");
    expect(normalized.terminalFontSize).toBe(22);
    expect(normalized.terminalLineHeight).toBe(1.25);
    expect(normalized.terminalLetterSpacing).toBe(2);
    expect(normalized.terminalPadding).toBe(10);
    expect(normalized.terminalRenderer).toBe("webgl");
    expect(normalized.terminalCursorStyle).toBe("underline");
    expect(normalized.terminalCustomBg).toBe("#aabbcc");
    expect(normalized.terminalCustomCursor).toBeNull();
    expect(normalized.uiFontSize).toBe(11);
    expect(normalized.uiZoom).toBe(145);
  });

  it("migrates legacy schema v1 lineHeight 1.3 to 1.0 while keeping v2 1.3 intact", () => {
    const v1 = normalizeAppearance({ terminalLineHeight: 1.3 });
    expect(v1.schemaVersion).toBe(APPEARANCE_SCHEMA_VERSION);
    expect(v1.terminalLineHeight).toBe(1.0);

    const v2 = normalizeAppearance({
      schemaVersion: APPEARANCE_SCHEMA_VERSION,
      terminalLineHeight: 1.3,
    });
    expect(v2.terminalLineHeight).toBe(1.3);
  });

  it("persists and recovers appearance settings safely from localStorage", () => {
    const custom = normalizeAppearance({
      terminalFontSize: 16,
      terminalRenderer: "dom",
      terminalCustomBg: "#112233",
    });
    saveAppearanceSettings(custom);
    expect(loadAppearanceSettings()).toEqual(custom);

    window.localStorage.setItem("harbor:appearance:v1", "{bad-json");
    expect(loadAppearanceSettings()).toEqual(DEFAULT_APPEARANCE);
  });

  it("formats font stacks and resolves xterm custom theme overrides", () => {
    expect(shortFontLabel('"Maple Mono NF CN", monospace')).toBe("Maple Mono NF CN");
    expect(shortFontLabel("")).toBe("Monospace");
    expect(formatFontStackChoice("")).toBe(DEFAULT_TERMINAL_FONT_STACK);
    expect(formatFontStackChoice("JetBrains Mono")).toBe(
      '"JetBrains Mono", "Symbols Nerd Font Mono", "Noto Sans Mono", "Noto Sans CJK SC", monospace',
    );
    expect(formatFontStackChoice("Iosevka")).toBe(
      'Iosevka, "Symbols Nerd Font Mono", "Noto Sans Mono", "Noto Sans CJK SC", monospace',
    );

    const xtermTheme = resolveEffectiveTerminalXtermTheme({
      ...DEFAULT_APPEARANCE,
      terminalCustomBg: "#010203",
      terminalCustomCursor: "#ff00aa",
    });
    expect(xtermTheme.background).toBe("#010203");
    expect(xtermTheme.cursorAccent).toBe("#010203");
    expect(xtermTheme.cursor).toBe("#ff00aa");

    vi.restoreAllMocks();
  });
});
