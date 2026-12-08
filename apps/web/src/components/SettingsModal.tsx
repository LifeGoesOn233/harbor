import { Minus, Plus, RotateCcw } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import {
  DEFAULT_APPEARANCE,
  formatFontStackChoice,
  type AppearanceSettings,
  type TerminalCursorStyle,
  type TerminalRendererMode,
} from "../utils/appearance";
import {
  formatShortcut,
  isMacPlatform,
  SHORTCUT_DEFINITIONS,
  TERMINAL_LOCAL_SHORTCUTS,
} from "../utils/shortcuts";
import {
  discoverLocalFontsWithSource,
  type LocalFontDiscoverySource,
} from "../utils/localFonts";
import { getTerminalTheme, TERMINAL_THEMES } from "../utils/terminalThemes";

type SettingsTab = "appearance" | "shortcuts";

interface SettingsModalProps {
  open: boolean;
  appearance: AppearanceSettings;
  initialTab?: SettingsTab;
  onChange: (next: AppearanceSettings) => void;
  onClose: () => void;
}

export function SettingsModal({
  open,
  appearance,
  initialTab = "appearance",
  onChange,
  onClose,
}: SettingsModalProps) {
  const [activeTab, setActiveTab] = useState<SettingsTab>(initialTab);
  const [localFonts, setLocalFonts] = useState<string[]>([]);
  const [fontSource, setFontSource] = useState<LocalFontDiscoverySource | null>(null);
  const isMac = isMacPlatform();

  useEffect(() => {
    if (!open) return;
    setActiveTab(initialTab);
    let cancelled = false;
    void discoverLocalFontsWithSource().then((result) => {
      if (!cancelled) {
        setLocalFonts(result.fonts);
        setFontSource(result.source);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [open, initialTab]);

  const recommendedFonts = useMemo(() => {
    const monoOrNerd = localFonts.filter((name) =>
      /(nerd|nf|mono|code|consolas|menlo|iosevka|fira|meslo|hack|sarasa)/i.test(name),
    );
    return monoOrNerd.slice(0, 8);
  }, [localFonts]);

  const uiFontOptions = useMemo(() => {
    const defaults = ["system-ui", "sans-serif", "serif", "monospace"];
    const seen = new Set(defaults.map((f) => f.toLowerCase()));
    const merged = [...defaults];
    for (const font of localFonts) {
      const key = font.toLowerCase();
      if (!seen.has(key)) {
        seen.add(key);
        merged.push(font);
      }
    }
    return merged;
  }, [localFonts]);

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
      <div className="modal" onClick={(e) => e.stopPropagation()} style={{ width: 540 }}>
        <div className="settings-modal-head">
          <h2 style={{ margin: 0 }}>Settings</h2>
          <div className="seg-tabs" role="tablist" style={{ padding: 0, borderBottom: "none" }}>
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === "appearance"}
              className={`seg-tab ${activeTab === "appearance" ? "active" : ""}`}
              onClick={() => setActiveTab("appearance")}
            >
              Appearance
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === "shortcuts"}
              className={`seg-tab ${activeTab === "shortcuts" ? "active" : ""}`}
              onClick={() => setActiveTab("shortcuts")}
            >
              Shortcuts
            </button>
          </div>
        </div>

        {activeTab === "shortcuts" ? (
          <div className="shortcuts-panel" data-testid="settings-shortcuts-panel">
            <div className="shortcuts-policy-note">
              {isMac
                ? "macOS binds Harbor commands to Cmd while forwarding all Ctrl+A..Z keys directly to your shell, tmux, and TUI agents."
                : "Terminal-first policy: all bare Ctrl+A..Z keys pass straight through to tmux, readline, Vim, and TUI agents. Harbor only claims Ctrl+Shift+*, Alt+A, Ctrl+,, and Zoom keys."}
            </div>

            <div className="shortcuts-section">
              <div className="shortcuts-section-title">Global Workbench Shortcuts</div>
              <div className="shortcuts-table">
                {SHORTCUT_DEFINITIONS.map((def) => {
                  const binding = formatShortcut(def.id, isMac);
                  return (
                    <div key={def.id} className="shortcut-row">
                      <div className="shortcut-row-info">
                        <span className="shortcut-row-label">{def.label}</span>
                        <span className="shortcut-row-desc">{def.description}</span>
                      </div>
                      <span className={`kbd ${binding ? "" : "muted"}`}>
                        {binding || "Passed to PTY"}
                      </span>
                    </div>
                  );
                })}
              </div>
            </div>

            <div className="shortcuts-section">
              <div className="shortcuts-section-title">Terminal Input & Clipboard</div>
              <div className="shortcuts-table">
                {TERMINAL_LOCAL_SHORTCUTS.map((item) => (
                  <div key={item.label} className="shortcut-row">
                    <div className="shortcut-row-info">
                      <span className="shortcut-row-label">{item.label}</span>
                      <span className="shortcut-row-desc">{item.note}</span>
                    </div>
                    <span className="kbd">{item.binding}</span>
                  </div>
                ))}
              </div>
            </div>
          </div>
        ) : (
          <>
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
            {localFonts.map((font) => (
              <option key={font} value={formatFontStackChoice(font)}>
                {font}
              </option>
            ))}
          </datalist>
          {recommendedFonts.length > 0 && (
            <div style={{ marginTop: 4 }}>
              {fontSource && (
                <div
                  data-testid="settings-font-source"
                  style={{
                    fontSize: "var(--ui-text-11)",
                    color: "var(--text-muted)",
                    marginBottom: 4,
                  }}
                >
                  {fontSource === "installed"
                    ? "Installed local fonts"
                    : "Suggested fonts (local font enumeration unavailable)"}
                </div>
              )}
              <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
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
            </div>
          )}
        </div>

        <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12 }}>
          <div className="field">
            <label htmlFor="settings-font-size">
              Terminal Font Size ({appearance.terminalFontSize} px)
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
              min={1.0}
              max={1.5}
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

        <div className="field">
          <label htmlFor="settings-ui-font-family">Workbench Font Family</label>
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <input
              id="settings-ui-font-family"
              list="harbor-ui-fonts"
              value={appearance.uiFontFamily}
              onChange={(e) => setPatch({ uiFontFamily: e.target.value })}
              placeholder="System default"
              style={{ flex: 1, minWidth: 0 }}
            />
            <datalist id="harbor-ui-fonts">
              {uiFontOptions.map((font) => (
                <option key={font} value={font} />
              ))}
            </datalist>
            <button
              type="button"
              className="btn-ghost"
              onClick={() => setPatch({ uiFontFamily: DEFAULT_APPEARANCE.uiFontFamily })}
            >
              Reset Workbench Font Family
            </button>
          </div>
        </div>

        <div className="field">
          <label htmlFor="settings-ui-font-size">Workbench Font Size ({appearance.uiFontSize} px)</label>
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <input
              id="settings-ui-font-size"
              type="range"
              min={11}
              max={18}
              step={1}
              value={appearance.uiFontSize}
              onChange={(e) => setPatch({ uiFontSize: Number(e.target.value) })}
              style={{ flex: 1, padding: 0, border: "none", background: "transparent" }}
            />
            <button
              type="button"
              className="btn-ghost"
              onClick={() => setPatch({ uiFontSize: DEFAULT_APPEARANCE.uiFontSize })}
            >
              Reset Workbench Font Size
            </button>
          </div>
        </div>

        <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12 }}>
          <div className="field">
            <label>Page Scale / Zoom (Ctrl/Cmd +/-/0)</label>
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
                      ? "Uses crisp subpixel DOM on Linux 1x (96 DPI) and hardware WebGL on HiDPI / GPU-accelerated displays"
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
          </>
        )}

        <div className="modal-actions" style={{ justifyContent: "space-between" }}>
          {activeTab === "appearance" ? (
            <button
              type="button"
              className="btn-ghost"
              onClick={() => onChange({ ...DEFAULT_APPEARANCE })}
            >
              <RotateCcw size={13} />
              Reset Defaults
            </button>
          ) : (
            <span />
          )}
          <button type="button" className="btn-primary" onClick={onClose}>
            Done
          </button>
        </div>
      </div>
    </div>
  );
}
