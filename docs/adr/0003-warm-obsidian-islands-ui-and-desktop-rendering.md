# ADR 0003: Warm Obsidian Islands UI System & Cross-Platform Desktop Rendering

- **Status**: Accepted (extends [ADR 0001](0001-daemon-ui-decoupling.md) & [ADR 0002](0002-electron-desktop-shell.md); amended by [ADR 0004](0004-daemon-frontend-responsibilities.md) & [ADR 0005](0005-nodecore-ssh-bootstrap-and-frontend-store-architecture.md): `GET /api/fonts` was retired in favor of frontend local font discovery, `@xterm/addon-webgl` loads lazily, and alt-screen reattach uses `vte` tracking + `PtySync` snapshot boundaries instead of `rows - 1` bounces)
- **Date**: 2026-12-02

## Context

Dogfooding Harbor's native Electron desktop shell ([ADR 0002](0002-electron-desktop-shell.md)) on Linux X11 (`2560×1440` / `4K` 96 DPI displays with GNOME Shell and proprietary NVIDIA drivers) exposed four concrete compatibility and visual-system gaps:

1. **Fragmented native chrome**: Default `frame: true` stacked a native GNOME titlebar atop Harbor's topbar, terminal tab strip, and session meta strip (4 horizontal bars), wasting vertical canvas and visually detaching the shell from the OS.
2. **Blurry 1x rendering & missing zoom controls**: Unconditional `-webkit-font-smoothing: antialiased` disabled RGB subpixel hinting on Linux 1x (96 DPI) monitors, making 11–13px dark-mode typography blurry, with no persistent zoom (`Ctrl/Cmd + = / - / 0`).
3. **Hardcoded monospace font & missing Nerd Font support**: Hardcoding `"JetBrains Mono"` failed on machines with alternative Nerd Fonts (such as `Maple Mono NF CN`), breaking Powerline/TUI glyphs with no UI setting to customize fonts.
4. **Blank Alt-Screen TUI restoration (`codex`)**: Restoring an existing full-screen alt-screen TUI session could render a solid black canvas because (a) Linux GPU-sandboxed Mesa DRI `Permission denied` errors left `xterm-addon-webgl` emitting silent blank frames, (b) buffered scrollback replayed into an unfitted `80×24` terminal, (c) replayed `ESC[6n` DSR queries echoed garbage back into the PTY, and (d) same-size `TIOCSWINSZ` ioctls did not emit `SIGWINCH`.

In addition, early prototype CSS mixed bordered card boxes (`.project-card`, `.session-context-pill`), all-caps labels, and scattered bright cyan accents, reducing visual calm around colorful TUI agent output.

## Decision

Adopt the **C3 · Warm Obsidian Islands** visual and desktop rendering standard (canonical token & layout specification in [`docs/DESIGN.md`](../DESIGN.md)):

1. **Operate-Mode Visual Restraint & Concentric Geometry**:
   - Standardize on the **Warm Obsidian** palette (`#0d0c0b` trough, `#131210` terminal canvas, `#171513` island panels, `#1a1816` chrome, `#23201d` elevated controls, `#ede9e2` ivory text, `#d98a54` terracotta amber accent) so UI chrome recedes behind code diffs and `claude` / `codex` TUI palettes.
   - Separate work areas as floating islands (`10px` radius, `6px` trough gutters, subtle `1px` hairlines) with concentric inner radii (`7px` controls/rows, `4px` badges); eliminate nested bordered cards inside sidebars and reveal secondary row actions only on hover/focus.
2. **Frameless Integrated Topbar, Activity Rail & 24px Status Bar**:
   - Configure Electron `BrowserWindow` with `frame: false` and custom window controls (`─ □ ×`) on Linux/Windows, and `titleBarStyle: "hiddenInset"` on macOS.
   - Compress top chrome into a `38px` integrated topbar (brand context + centered `Cmd/Ctrl+K` Command Palette trigger + pane toggles + window controls) paired with a `40px` left Activity Rail and a `24px` bottom Status Bar (`daemon-pill`, active branch/node, font chip, zoom readout).
3. **Linux 1x Clarity, Nerd Font Discovery & Zoom**:
   - Restrict `-webkit-font-smoothing: antialiased` strictly to HiDPI (`@media (min-resolution: 192dpi)`) so 96 DPI Linux displays retain crisp RGB subpixel hinting.
   - Add `GET /api/fonts` (`fc-list` discovery prioritizing Nerd/Mono families such as `Maple Mono NF CN`), expose a persisted `AppearanceSettings` modal (`Cmd/Ctrl+,`), and wire `Cmd/Ctrl + = / - / 0` to Electron `webFrame.setZoomFactor`.
4. **Alt-Screen TUI Reattach & Safe WebGL Policy**:
   - Probe `webgl2` via `WEBGL_debug_renderer_info`; when hardware WebGL is unavailable or software-backed (`SwiftShader` / `llvmpipe`), `Auto` mode falls back cleanly to xterm's DOM renderer.
   - Require `FitAddon.fit()` before subscribing to the WS PTY stream, suppress automated terminal query replies during initial scrollback replay, and track `in_alt_screen` in `harbor-daemon` (`pty.rs`) to perform a 1-row `SIGWINCH` bounce on identical-dimension reattach so full-screen TUIs immediately repaint.

## Consequences

### Positive
- Eliminates native GNOME titlebar bloat while keeping macOS native traffic-light ergonomics (`hiddenInset`).
- Delivers razor-sharp Nerd Font typography on both 96 DPI Linux X11 and Retina macOS displays with zero manual CSS editing.
- Guarantees full-screen TUI agents (`codex`, `claude`) repaint reliably across reconnects and hardware-GPU-restricted environments.
- Establishes a single token and layout contract (`docs/DESIGN.md`) before Phase 2 UI expansion (`CodeMirror 6`, `Channel` drawers).

### Trade-offs
- Maintaining custom window caption buttons (`minimize` / `maximize` / `close`) via IPC on Linux/Windows adds small preload surface area in `apps/desktop/electron/`.
- Floating `6px` island gutters and the `24px` Status Bar trade ~36px of chrome height/width for clear spatial hierarchy; `1024×640` viewport clamping explicitly accounts for these fixed allowances.
- Falling back to the DOM xterm renderer on sandboxed Linux Mesa hosts trades GPU shader acceleration for guaranteed visibility and subpixel clarity (overrideable via `Settings -> Terminal Renderer`).
