# Harbor ADE Visual & Desktop Design System (`docs/DESIGN.md`)

**Active Direction**: **C3 · Warm Obsidian Islands（暖炭浮岛工作台）** · **Decision Record**: [ADR 0003](adr/0003-warm-obsidian-islands-ui-and-desktop-rendering.md)

Harbor is an Agent-First ADE where terminal TUIs (`claude`, `codex`, `agy`, `ssh`, shells) and code/diff review take center stage. Every visual token, spacing rule, and Electron shell choice serves sustained focus without visual noise or Linux/macOS rendering drift.

---

## 1. Core Principles (5 Non-Negotiable Rules · Operate Mode)

1. **工具退后，TUI 与代码做主角（Minimal Chrome, Maximum Canvas）**：
   - The tool disappears into the work. Remove redundant card-in-card bordered boxes inside islands (`.project-card`, `.sidebar-session-row`, `.session-context-pill`, `.repo-card`); separate regions using restrained 3-step tonal elevation, `6px` trough gutters (`--island-gap`), and `1px` warm hairline dividers (`--border-hairline: rgba(237, 233, 226, 0.06)`).
2. **顶栏一体化（最多两层横向 Chrome）**：
   - **Desktop (`@harbor/desktop`)** removes native GNOME/GTK titlebars (`frame: false` on Linux/Windows; `titleBarStyle: "hiddenInset"` on macOS) and merges brand context, centered `Cmd/Ctrl+K` Command Palette trigger, panel toggles, and custom window controls (`─ □ ×`) into one `38px` integrated titlebar.
   - Center stage merges controls cleanly into the `34px` Tab Strip (container-query responsive down to `1024×640` with zero tab clipping). Single-pane mode keeps **≤ 2 top horizontal chrome layers** by placing the single-pane `Stop` action directly in the `34px` Tab Strip (leaving the terminal canvas 100% unobstructed); the compact `25px` per-pane `.terminal-pane-meta` header renders inline only in Split View.
3. **语义色克制（Restrained Semantic Palette）**：
   - Terracotta amber (`#d98a54`) is reserved strictly for active focus indicators (`2px` accent strips), the single primary CTA per surface, and semantic `Done` state.
   - Passive toggles (topbar sidebar/preview/split buttons, Activity Rail buttons, session counters, Git branch tags) remain quiet neutral ivory/stone, and redundant `local` badges are omitted so Chrome never competes with `claude` / `codex` ANSI output.
4. **排版清晰 + 用户可控（Clear Typography & User Control）**：
   - Reject mechanical ALL-CAPS headings; use sentence case with compact scale contrast, WCAG AA muted text (`--text-muted: #8c8378`, ≥ 4.7:1 on `#1a1816`), `tabular-nums` on line numbers/counters/status bar, and deliberate `::selection` highlights.
   - Omit didactic explanations, filler tutorials, and roadmap teasers from empty states and modals; keep copy strictly action- and state-focused.
   - Terminal & code monospace font (Nerd Font / `Maple Mono NF CN`), font size, line height, and UI zoom (`webFrame.setZoomFactor`) are exposed as first-class persisted user settings.
5. **所有交互态完整且安静（Quiet Secondary Actions, Complete States & Motion Discipline）**：
   - Secondary and destructive row actions (`+`, `Stop`, `×`, quick `@path` paste) reveal smoothly on hover/focus-within, with explicit destructive hover tint (`--status-err`).
   - Every interactive control defines complete `default / hover (@media (hover: hover)) / focus-visible / :not(:disabled):active (scale 0.96) / disabled` states, `140–170ms cubic-bezier(0.2, 0, 0, 1)` named-property transitions, `@media (prefers-reduced-motion: reduce)` fallback, `overscroll-behavior: contain` on scrollable panels/overlays, and full keyboard reachability (`tabIndex={0}` + `aria-label`).

---

### Session 状态图标

侧栏、Tab、States 和命令面板复用同一套 Lucide 图形和可访问名称。需要回答用问句气泡，审批用盾牌，阻塞用禁止符号。明确执行中用开口环，每 1.1 秒旋转一周，减少动态效果时显示静态环。其余状态均保持静止。

完成用圆勾，轮次失败用圆叉，中断用暂停。进程主动停止用方块，正常退出用退出门，非零退出用八角警示并显示退出码。轮次未知但进程存活时使用终端图形和 Running，连接中断用断开插头。侧栏显示文字，紧凑入口保留图形的可访问名称；折叠 Project 仍显示待处理数量。[共享图标与标签](../apps/web/src/components/SessionStateBadge.tsx)

## 2. Color Tokens & Concentric Geometry (Warm Obsidian)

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
| **Muted Text / Line Numbers (AA ≥ 4.7:1)** | `--text-muted` | `#8c8378` |
| **Terracotta Amber Accent** | `--accent` | `#d98a54` |
| **Accent RGB Triplet** | `--accent-rgb` | `217, 138, 84` |
| **On-Accent Foreground** | `--accent-fg` | `#18130f` |
| **Accent Soft Fill** | `--accent-soft` | `rgba(var(--accent-rgb), 0.15)` |
| **Accent Border** | `--accent-border` | `rgba(var(--accent-rgb), 0.36)` |
| **Hairline Divider** | `--border-hairline` | `rgba(237, 233, 226, 0.06)` |
| **Border (Subtle / Strong)** | `--border-subtle` / `--border-strong` | `rgba(237, 233, 226, 0.065)` / `rgba(237, 233, 226, 0.14)` |
| **OK / Done** | `--status-ok` / `--status-done` | `#66c289` |
| **Working** | `--status-working` | `#5dbcd2` |
| **Waiting Approval / Needs Input** | `--status-warn` | `#f0b44c` |
| **Error / Failed** | `--status-err` | `#e57373` |
| **Exited / Stopped / Idle** | `--status-exited` / `--status-stopped` / `--status-idle` | `#8f9bb3` / `#726b63` / `#9b9286` |
| **Concentric Radii** | `--radius-{modal,island,md,sm}` | `12px` modal · `10px` island · `6px` row/ctrl (`padding: 5px` inside island) · `4px` badge |

---

## 3. Typography, Nerd Fonts & Cross-Platform Crispness

1. **Terminal & Code Monospace Stack** (`--font-mono`, user-customizable via `SettingsModal` & `appearanceStore`):
   ```text
   "Maple Mono NF CN", "JetBrainsMono Nerd Font", "JetBrains Mono", "MesloLGS NF", "Symbols Nerd Font Mono", "Noto Sans Mono", "Noto Sans CJK SC", Menlo, Monaco, Consolas, monospace
   ```
2. **Linux 1x (96 DPI) Subpixel Clarity**:
   - Do **not** apply `-webkit-font-smoothing: antialiased` globally on Linux 1x displays, which disables RGB subpixel hinting and blurs small dark-mode text.
   - Restrict `-webkit-font-smoothing: antialiased` strictly to `@media (-webkit-min-device-pixel-ratio: 2), (min-resolution: 192dpi)`.
3. **First-Class User Customization** (`appearanceStore` / `localStorage` persisted, accessible from bottom Status Bar & Activity Rail):
   - Custom monospace / Nerd Font family (enumerated locally in browser/Chromium via `queryLocalFonts()` with built-in suggested family fallback; zero daemon font scanning per [ADR 0004](adr/0004-daemon-frontend-responsibilities.md))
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
│ ● daemon v0.2.1 · Hub v5   local:main   Maple Mono NF CN · 13.5px    100%  │ 24px Status Bar
└────────────────────────────────────────────────────────────────────────────┘
```

- **Activity Rail (`40px`)**：Quick toggles for Projects Sidebar, Command Palette (`Ctrl/Cmd+K`), Explorer Git tab, New Session, and Font/Appearance Settings (`Ctrl/Cmd+,`).
- **Status Bar (`24px`)**：Displays daemon connection pill (`.daemon-pill`), focused session node/branch summary, clickable active font indicator, and clickable UI zoom control.

---

## 5. Terminal Reattach & Layout Invariants & Global Shortcuts

### Full-Screen TUI Reattach & Resize Stability (`agy` / `codex` / `claude`)
1. **Fit Local Before Subscribe & Zero Spurious `SIGWINCH`**: Mount `@xterm/xterm` and call `fitLocalOnly()` before `subscribe_session`, deferring `sendPtyResize` until `PtySync` reports server `(cols, rows)`; sash drags freeze both `term.resize()` and `sendPtyResize()` with `0ms` synchronous commit on pointer release, while OS window resize uses a single `150ms` trailing-edge debounce.
2. **Shadow VT Snapshot Hydration & Flow Control**: Cold reattach transfers at most `1,000` clean `Format::Vt` rows compressed via `permessage-deflate` (keeping `scrollback: 10000` while attached), suppresses automated query echoes cleanly (`hydratingRef` + server `had_detached_reply`), acknowledges live writes every `8 KiB`, coalesces live chunks per `rAF`, and refreshes WebGL texture atlases (`clearTextureAtlas()` + `refresh()`) on visibility/context recovery; full `10 MiB` clean history opens read-only via `Open Full History`.
3. **Layout-Preserving Hidden Terminal Dock**: Background kept-alive terminals hide with `visibility: hidden; pointer-events: none; position: absolute` while preserving dimensions and `scrollTop`, preventing `display: none` reflow glitches and tab-switch flicker.

### Standard Workbench Shortcuts
| Action | Linux / Windows | macOS |
| :--- | :--- | :--- |
| Command Palette | `Ctrl + Shift + K` | `Cmd + K` |
| Quick Open File | `Ctrl + Shift + O` | `Cmd + P` |
| Search in Workspace | `Ctrl + Shift + P` | `Cmd + Shift + P` |
| Find in Terminal | `Ctrl + Shift + F` | `Cmd + F` |
| Settings & Shortcuts | `Ctrl + ,` | `Cmd + ,` |
| Toggle Projects Sidebar | — (unbound for `tmux`/`shell`) | `Cmd + B` |
| Toggle Preview Stage | — (unbound for `readline`) | `Cmd + E` |
| Toggle Explorer Sidebar | — (unbound for terminal) | `Cmd + J` |
| Next Attention Session | `Alt + A` | `Alt + A` |
| UI Zoom In / Out / Reset | `Ctrl + = / - / 0` | `Cmd + = / - / 0` |
