import { Minus, Plus, RotateCcw } from "lucide-react";
import { useEffect, useMemo } from "react";
import {
  DEFAULT_APPEARANCE,
  formatFontStackChoice,
  type AppearanceSettings,
  type TerminalCursorStyle,
  type TerminalRendererMode,
} from "../utils/appearance";
import { getTerminalTheme, TERMINAL_THEMES } from "../utils/terminalThemes";

interface SettingsModalProps {
  open: boolean;
  appearance: AppearanceSettings;
  systemFonts: string[];
  onChange: (next: AppearanceSettings) => void;
  onClose: () => void;
}

export function SettingsModal({
  open,
  appearance,
  systemFonts,
  onChange,
  onClose,
}: SettingsModalProps) {
  const recommendedFonts = useMemo(() => {
    const monoOrNerd = systemFonts.filter((name) =>
      /(nerd|nf|mono|code|consolas|menlo|iosevka|fira|meslo|hack|sarasa)/i.test(name),
    );
    return monoOrNerd.slice(0, 8);
  }, [systemFonts]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, onClose]);

  if (!open) return null;

  const setPatch = (patch: Partial<AppearanceSettings>) => {
    onChange({ ...appearance, ...patch });
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal" onClick={(e) => e.stopPropagation()} style={{ width: 520 }}>
        <h2>Appearance & Terminal Settings</h2>

        <div className="field">
          <label htmlFor="settings-font-family">Terminal & Code Font Family (Nerd Font)</label>
          <input
            id="settings-font-family"
            list="harbor-system-fonts"
            value={appearance.terminalFontFamily}
            onChange={(e) => setPatch({ terminalFontFamily: e.target.value })}
            placeholder='"Maple Mono NF CN", "JetBrainsMono Nerd Font", monospace'
          />
          <datalist id="harbor-system-fonts">
            {systemFonts.map((font) => (
              <option key={font} value={formatFontStackChoice(font)}>
                {font}
              </option>
            ))}
          </datalist>
          {recommendedFonts.length > 0 && (
            <div style={{ display: "flex", gap: 6, flexWrap: "wrap", marginTop: 4 }}>
              {recommendedFonts.map((font) => {
                const isSelected = appearance.terminalFontFamily
                  .toLowerCase()
                  .includes(font.toLowerCase());
                return (
                  <button
                    key={font}
                    type="button"
                    className={`location-chip ${isSelected ? "active" : ""}`}
                    onClick={() => setPatch({ terminalFontFamily: formatFontStackChoice(font) })}
                    title={`Use ${font} with Nerd Font & CJK fallbacks`}
                  >
                    {font}
                  </button>
                );
              })}
            </div>
          )}
        </div>

        <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12 }}>
          <div className="field">
            <label htmlFor="settings-font-size">
              Font Size ({appearance.terminalFontSize} px)
            </label>
            <input
              id="settings-font-size"
              type="range"
              min={11}
              max={22}
              step={1}
              value={appearance.terminalFontSize}
              onChange={(e) => setPatch({ terminalFontSize: Number(e.target.value) })}
              style={{ padding: 0, border: "none", background: "transparent" }}
            />
          </div>

          <div className="field">
            <label htmlFor="settings-line-height">
              Line Height ({appearance.terminalLineHeight.toFixed(2)})
            </label>
            <input
              id="settings-line-height"
              type="range"
              min={1.15}
              max={1.6}
              step={0.05}
              value={appearance.terminalLineHeight}
              onChange={(e) => setPatch({ terminalLineHeight: Number(e.target.value) })}
              style={{ padding: 0, border: "none", background: "transparent" }}
            />
          </div>
        </div>

        <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12 }}>
          <div className="field">
            <label htmlFor="settings-letter-spacing">
              Letter Spacing ({appearance.terminalLetterSpacing} px)
            </label>
            <input
              id="settings-letter-spacing"
              type="range"
              min={-1}
              max={2}
              step={0.5}
              value={appearance.terminalLetterSpacing}
              onChange={(e) => setPatch({ terminalLetterSpacing: Number(e.target.value) })}
              style={{ padding: 0, border: "none", background: "transparent" }}
            />
          </div>

          <div className="field">
            <label htmlFor="settings-padding">
              Terminal Padding ({appearance.terminalPadding} px)
            </label>
            <input
              id="settings-padding"
              type="range"
              min={4}
              max={18}
              step={2}
              value={appearance.terminalPadding}
              onChange={(e) => setPatch({ terminalPadding: Number(e.target.value) })}
              style={{ padding: 0, border: "none", background: "transparent" }}
            />
          </div>
        </div>

        <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12 }}>
          <div className="field">
            <label>Cursor Style & Blink</label>
            <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
              <div className="seg-tabs" style={{ padding: 0, borderBottom: "none", flex: 1 }}>
                {(
                  [
                    ["bar", "Bar"],
                    ["block", "Block"],
                    ["underline", "Line"],
                  ] as Array<[TerminalCursorStyle, string]>
                ).map(([style, label]) => (
                  <button
                    key={style}
                    type="button"
                    className={`seg-tab ${appearance.terminalCursorStyle === style ? "active" : ""}`}
                    onClick={() => setPatch({ terminalCursorStyle: style })}
                  >
                    {label}
                  </button>
                ))}
              </div>
              <label className="settings-check" title="Blink terminal cursor">
                <input
                  type="checkbox"
                  checked={appearance.terminalCursorBlink}
                  onChange={(e) => setPatch({ terminalCursorBlink: e.target.checked })}
                />
                <span>Blink</span>
              </label>
            </div>
          </div>

          <div className="field">
            <label>Typography & Selection</label>
            <div style={{ display: "flex", alignItems: "center", gap: 12, minHeight: 28 }}>
              <label
                className="settings-check"
                title="Enables font ligatures (liga/calt); automatically uses the DOM renderer for multi-cell glyph shaping."
              >
                <input
                  type="checkbox"
                  aria-label="Enable font ligatures"
                  checked={appearance.terminalLigatures}
                  onChange={(e) => setPatch({ terminalLigatures: e.target.checked })}
                />
                <span>Ligatures (DOM)</span>
              </label>
              <label
                className="settings-check"
                title="Automatically copy text selected in the terminal to clipboard"
              >
                <input
                  type="checkbox"
                  aria-label="Copy selected text automatically"
                  checked={appearance.copyOnSelect}
                  onChange={(e) => setPatch({ copyOnSelect: e.target.checked })}
                />
                <span>Copy on Select</span>
              </label>
            </div>
          </div>
        </div>

        <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12 }}>
          <div className="field">
            <label>UI Scale / Zoom (Ctrl/Cmd +/-/0)</label>
            <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
              <button
                type="button"
                className="btn-ghost"
                style={{ padding: "5px 8px" }}
                onClick={() => setPatch({ uiZoom: Math.max(80, appearance.uiZoom - 10) })}
                title="Zoom Out"
              >
                <Minus size={13} />
              </button>
              <button
                type="button"
                className="btn-ghost"
                style={{ flex: 1 }}
                onClick={() => setPatch({ uiZoom: 100 })}
                title="Reset Zoom to 100%"
              >
                {appearance.uiZoom}%
              </button>
              <button
                type="button"
                className="btn-ghost"
                style={{ padding: "5px 8px" }}
                onClick={() => setPatch({ uiZoom: Math.min(150, appearance.uiZoom + 10) })}
                title="Zoom In"
              >
                <Plus size={13} />
              </button>
            </div>
          </div>

          <div className="field">
            <label>Terminal Renderer</label>
            <div className="seg-tabs" style={{ padding: 0, borderBottom: "none" }}>
              {(
                [
                  ["auto", "Auto"],
                  ["dom", "DOM"],
                  ["webgl", "WebGL"],
                ] as Array<[TerminalRendererMode, string]>
              ).map(([mode, label]) => (
                <button
                  key={mode}
                  type="button"
                  className={`seg-tab ${appearance.terminalRenderer === mode ? "active" : ""}`}
                  onClick={() => setPatch({ terminalRenderer: mode })}
                  title={
                    mode === "auto"
                      ? "Uses DOM fallback when hardware WebGL is unavailable"
                      : undefined
                  }
                >
                  {label}
                </button>
              ))}
            </div>
          </div>
        </div>

        <div className="field">
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
            <label>Terminal Color Theme ({TERMINAL_THEMES.length} Presets)</label>
            {(appearance.terminalCustomBg || appearance.terminalCustomCursor) && (
              <button
                type="button"
                className="mini-link-btn"
                onClick={() => setPatch({ terminalCustomBg: null, terminalCustomCursor: null })}
              >
                Reset Custom Colors
              </button>
            )}
          </div>
          <div className="theme-grid">
            {TERMINAL_THEMES.map((theme) => {
              const selected = appearance.terminalTheme === theme.id;
              return (
                <button
                  key={theme.id}
                  type="button"
                  className={`theme-card ${selected ? "active" : ""}`}
                  onClick={() => setPatch({ terminalTheme: theme.id })}
                  title={theme.description}
                >
                  <span className="theme-card-name">{theme.name}</span>
                  <span className="theme-swatches" aria-hidden="true">
                    {theme.swatches.map((hex, i) => (
                      <span
                        key={i}
                        className="theme-swatch"
                        style={{ backgroundColor: hex }}
                      />
                    ))}
                  </span>
                </button>
              );
            })}
          </div>
          <div className="custom-color-row">
            <label className="settings-check">
              <span>Custom BG</span>
              <input
                type="color"
                value={
                  appearance.terminalCustomBg ||
                  getTerminalTheme(appearance.terminalTheme).xterm.background ||
                  "#141518"
                }
                onChange={(e) => setPatch({ terminalCustomBg: e.target.value })}
              />
            </label>
            <label className="settings-check">
              <span>Custom Cursor</span>
              <input
                type="color"
                value={
                  appearance.terminalCustomCursor ||
                  getTerminalTheme(appearance.terminalTheme).xterm.cursor ||
                  "#e5a05c"
                }
                onChange={(e) => setPatch({ terminalCustomCursor: e.target.value })}
              />
            </label>
          </div>
        </div>

        <div className="modal-actions" style={{ justifyContent: "space-between" }}>
          <button
            type="button"
            className="btn-ghost"
            onClick={() => onChange({ ...DEFAULT_APPEARANCE })}
          >
            <RotateCcw size={13} />
            Reset Defaults
          </button>
          <button type="button" className="btn-primary" onClick={onClose}>
            Done
          </button>
        </div>
      </div>
    </div>
  );
}
