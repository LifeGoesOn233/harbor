# Harbor ADE Visual & Desktop Design System (`docs/DESIGN.md`)

**Active Direction**: **C3 · Warm Obsidian Islands（暖炭浮岛工作台）** · **Decision Record**: [ADR 0003](adr/0003-warm-obsidian-islands-ui-and-desktop-rendering.md)

Harbor is an Agent-First ADE where terminal TUIs (`claude`, `codex`, `agy`, `ssh`, shells) and code/diff review take center stage. Every visual token, spacing rule, and Electron shell choice serves sustained focus without visual noise or Linux/macOS rendering drift.

---

## 1. Core Principles (Operate Mode)

1. **Minimal Chrome, Maximum Canvas**：The tool disappears into the work. Remove redundant card-in-card wrappers; separate work areas cleanly using deep trough gutters (`6px`) and restrained 1px warm hairlines.
2. **Unified Frameless Topbar (≤ 2 Top Chrome Layers)**：
   - **Desktop (`@harbor/desktop`)** removes native GNOME/GTK titlebars (`frame: false` on Linux/Windows; `titleBarStyle: "hiddenInset"` on macOS) and embeds brand context, centered `Ctrl/Cmd+K` Command Palette trigger, pane toggles, and custom window controls (`─ □ ×`) into one `38px` integrated titlebar.
   - Center stage pairs the `32px` Tab Strip (`+ Shell`, `Session`, `◫ Split`, multi-repo `cwd`) with a compact `26px` per-pane meta strip (`.terminal-pane-meta`) for split-view focus identification and per-pane `■ Stop`.
3. **Concentric Warm Geometry**：
   - Main Window: `12px` (`--radius-win`)
   - Floating Islands (`ActivityRail`, `LeftSidebar`, `AgentStage`, `PreviewStage`, `RightSidebar`): `10px` (`--radius-island`) with `6px` trough gutters (`--island-gap`)
   - Controls, Tabs, List Rows, Modals: `7px` (`--radius-md`)
   - Badges, Tags, Inline Diff Lines: `4px` (`--radius-sm`)
4. **Restrained Semantic Palette**：Primary terracotta amber (`#d98a54`) marks active focus, primary CTAs, and active selection only. Status lights (`#6bc48c` OK / `#e8b35a` Approval / `#e06c6c` Error / `#d98a54` Done) carry clear semantic meaning without competing with TUI ANSI output.
5. **Quiet Secondary Actions & Complete States**：Tree row actions (`+`, `Stop`, `×`, quick `@path` paste) reveal cleanly on hover/focus-visible. Redundant `local` badges are omitted in favor of `NODE` / `SSH` remote indicators only.

---

## 2. Color Tokens (Warm Obsidian)

| Role | Token | Hex / Value |
| :--- | :--- | :--- |
| **Deep Trough (Island Gutter)** | `--bg-trough` | `#0d0c0b` |
| **Terminal / Main Canvas** | `--bg-terminal` | `#131210` |
| **Preview Surface** | `--bg-preview` | `#161412` |
| **Sidebar / Island Panel** | `--bg-panel` | `#171513` |
| **Integrated Chrome (Topbar / Statusbar)** | `--bg-chrome` | `#1a1816` |
| **Elevated Control / Hover Surface** | `--bg-elevated` | `#23201d` |
| **Hover Tint** | `--bg-hover` | `rgba(237, 233, 226, 0.055)` |
| **Primary Ivory Text** | `--text-primary` | `#ede9e2` |
| **Secondary Text** | `--text-secondary` | `#a89f93` |
| **Muted Text / Line Numbers** | `--text-muted` | `#7c7368` |
| **Terracotta Amber Accent** | `--accent` | `#d98a54` |
| **On-Accent Foreground** | `--accent-fg` | `#18130f` |
| **Accent Soft Fill** | `--accent-soft` | `rgba(217, 138, 84, 0.15)` |
| **Accent Border** | `--accent-border` | `rgba(217, 138, 84, 0.36)` |
| **Hairline Border (Subtle / Strong)** | `--border-subtle` / `--border-strong` | `rgba(237, 233, 226, 0.08)` / `rgba(237, 233, 226, 0.16)` |
| **Working / OK** | `--status-ok` | `#6bc48c` |
| **Waiting Approval / Modified** | `--status-warn` | `#e8b35a` |
| **Error / Exited** | `--status-err` | `#e06c6c` |

---

## 3. Typography, Nerd Fonts & Cross-Platform Crispness

1. **Terminal & Code Monospace Stack** (`--font-mono`, user-customizable via `SettingsModal` & `/api/fonts`):
   ```text
   "Maple Mono NF CN", "JetBrainsMono Nerd Font", "JetBrains Mono", "MesloLGS NF", "Symbols Nerd Font Mono", "Noto Sans Mono", "Noto Sans CJK SC", Menlo, Monaco, Consolas, monospace
   ```
2. **Linux 1x (96 DPI) Subpixel Clarity**:
   - Do **not** apply `-webkit-font-smoothing: antialiased` globally on Linux 1x displays, which disables RGB subpixel hinting and blurs small dark-mode text.
   - Restrict `-webkit-font-smoothing: antialiased` strictly to `@media (-webkit-min-device-pixel-ratio: 2), (min-resolution: 192dpi)`.
3. **First-Class User Customization** (`localStorage` persisted, accessible from bottom Status Bar & Activity Rail):
   - Custom monospace / Nerd Font family (auto-discovered via `GET /api/fonts` with `fc-list`)
   - Terminal font size (`11–20px`, default `13.5px`) & line height (`1.15–1.6`, default `1.35`)
   - UI Zoom (`80%–150%`, default `100%`, wired to Electron `webFrame.setZoomFactor` via `Ctrl/Cmd + = / - / 0`)
   - Terminal renderer mode (`Auto (Safe)` / `DOM` / `WebGL`) — `Auto` probes `WEBGL_debug_renderer_info` and automatically falls back to the DOM renderer when Mesa DRI permissions fail or SwiftShader software rendering is active.

---

## 4. Workbench Anatomy (C3 Floating Islands)

```text
┌────────────────────────────────────────────────────────────────────────────┐
│ [H] Harbor   [        Search projects, sessions, files…  Ctrl K        ] ─□×│ 38px Frameless Topbar
├─┬──────────┬─────────────────────────────────┬─────────────────┬───────────┤
│◫│ Projects │ [● Claude] [● Codex ×]  ■ +  ◫ │ pty.rs  To TUI ×│ Files Git │
│⌕├──────────┼─────────────────────────────────┼─────────────────┼───────────┤
│⎇│▾ charming│ ╭─ OpenAI Codex                 │ + killed_expl.. │ ▾ crates/ │
│◈│  ● Codex │ › Ask Codex to inspect…         │ @pty.rs#L422    │   ● pty.rs│
│Aa│  ◐ Claude│                                 │                 │   · node  │
├─┴──────────┴─────────────────────────────────┴─────────────────┴───────────┤
│ ● daemon v0.1.0 · Hub v3   local:main   Maple Mono NF CN · 13.5px    100%  │ 24px Status Bar
└────────────────────────────────────────────────────────────────────────────┘
```

- **Activity Rail (`40px`)**：Quick toggles for Projects Sidebar, Command Palette (`Ctrl/Cmd+K`), Explorer Git tab, New Session, and Font/Appearance Settings (`Ctrl/Cmd+,`).
- **Status Bar (`24px`)**：Displays daemon connection pill (`.daemon-pill`), focused session node/branch summary, clickable active font indicator, and clickable UI zoom control.

---

## 5. Alt-Screen Reattach Invariants & Global Shortcuts

### Full-Screen TUI Reattach (`codex` / `claude`)
1. **Fit Before Subscribe**: Mount `@xterm/xterm` and compute real `cols × rows` via `FitAddon.fit()` before sending `subscribe_session`, avoiding 80×24 scrollback distortion.
2. **Replay Query Guard**: Suppress automated terminal query responses (`ESC[6n` DSR / DA / OSC color replies) for 450 ms after subscribe so buffered scrollback never echoes escape sequences back into live PTYs.
3. **Same-Size `SIGWINCH` Bounce**: `harbor-daemon` tracks `in_alt_screen` (`?1049h` / `?47h` / `?1047h`); if a client reattaches with unchanged dimensions, `PtyManager::resize` briefly steps `rows - 1 -> rows` so full-screen TUIs force-repaint.

### Standard Workbench Shortcuts
| Shortcut | Action |
| :--- | :--- |
| `Cmd/Ctrl + K` | Open Command Palette |
| `Cmd/Ctrl + ,` | Open Appearance, Nerd Font & Zoom Settings |
| `Cmd/Ctrl + B` | Toggle Projects Sidebar |
| `Cmd/Ctrl + E` | Toggle Preview Stage |
| `Cmd/Ctrl + J` | Toggle Explorer Right Sidebar |
| `Cmd/Ctrl + =` / `-` / `0` | UI Zoom In / Out / Reset `100%` |
