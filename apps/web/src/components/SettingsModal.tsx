import { Minus, Plus, RotateCcw } from "lucide-react";
import { useEffect, useMemo } from "react";
import {
  DEFAULT_APPEARANCE,
  formatFontStackChoice,
  type AppearanceSettings,
  type TerminalRendererMode,
} from "../utils/appearance";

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
              max={20}
              step={0.5}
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
                >
                  {label}
                </button>
              ))}
            </div>
          </div>
        </div>

        <div style={{ fontSize: 12, color: "var(--text-muted)" }}>
          Auto renderer uses crisp DOM rendering when Linux Mesa DRI hardware WebGL is unavailable,
          preventing blank terminal frames.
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
