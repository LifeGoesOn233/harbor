# Harbor

**Harbor** is a lightweight, Agent-First **ADE (Agent Development Environment)** for Linux and macOS.

It puts TUI coding agents (`claude`, `codex`, `agy`, and any CLI harness) at the center, natively supports **single-repo, multi-repo, and bare-repo-pool worktree** project layouts without rigid directory rules, and unifies **local development with zero-invasion SSH/SFTP remote inspection & deployment**.

## What Works Today (v0.2.0 · Protocol v3)

- **Hub + Node Rust Daemon (`harbor-daemon`)**: A single binary supporting `--mode hub` (control plane, SQLite state, local PTYs, SSH/SFTP, deduplicated node clients) and `--mode node` (stateless remote worker). Owns POSIX PTYs (`portable-pty`) with a 2 MiB scrollback buffer, 4 ms / 64 KiB output coalescing, Binary WebSocket multiplexing, and Hub-restart session continuity — closing or reloading the UI never interrupts running TUI agents.
- **Per-Project Unified Workbench (`apps/web` + Thin Frameless Electron Shell `apps/desktop`)**:
  1. **Frameless Shell, Activity Rail & Command Palette** (`Cmd/Ctrl+K` / `Cmd/Ctrl+P` / `Cmd/Ctrl+Shift+P` / `Cmd/Ctrl+,`): Integrated borderless titlebar (`frame: false` on Linux/Win, `hiddenInset` on macOS), `40px` Activity Rail, `24px` bottom Status Bar (`Commands` popover for `.harbor.toml`, forwards & log tail), UI Zoom (`Cmd/Ctrl + =/-/0`), and customizable Nerd Fonts via `GET /api/fonts` (`Maple Mono NF CN` prioritized) with crisp Linux 96 DPI subpixel rendering.
  2. **Left Sidebar** (`Cmd/Ctrl+B`): `Projects | States | Archived` views for `Project → Session` groups, fold-only project cards, project & session Pin / Rename / Archive / Delete, live status lights, and `Alt+A` approval jump.
  3. **Unified Multi-Tab & Free Split Stage**: Portal keep-alive `@xterm/xterm` (`Safe WebGL` + automatic DOM fallback + Alt-Screen `SIGWINCH` repaint, per-session Find in Terminal, 10 color themes + ligatures) alongside File/Diff tabs in freely splittable horizontal/vertical panes with drag-to-split, non-destructive tab closing, and VS Code-style single-click preview / double-click pinned tabs.
  4. **CodeMirror 6 Preview, Diff & Review (`Cmd/Ctrl+E`)**: Lifted single-row pane actions (`To TUI`, `Edit`, `Annotate`, `Copy`), `@codemirror/merge` per-file collapsible Diff (`Unified | Split`), Git line gutter markers, clickable line selection & inline review annotations pasted via **Bracketed Paste**, plus GFM Markdown + image lightbox, JSON Tree, and SVG views.
  5. **Right Context Explorer** (`Cmd/Ctrl+J`): Session-bound `Files`, multi-repo `Git` (Stage / Unstage / Discard / Commit, branches, Recent Commits diff, Fetch / Pull / Push), and `TODO` (`TODO.md` checklist toggles & `To TUI`), remaining browsable even when a Session is `stopped`.
- **Seamless Local + Remote Targets (SSH/SFTP + Harbor Node)**: OpenSSH config host discovery & SSH command parser (`SshTargetPicker`), SFTP file browsing (`russh-sftp` over `ssh -T -s sftp` + `ControlMaster`), interactive SSH PTYs, target-deduplicated `ssh -N -L` port forwards, remote `OSC` auto-rename, and persistent remote `harbor-daemon --mode node` workers (`docker/dev-remote/` included for local dev testing).
- **Three-Layer Agent State Machine & Native Notifications**: L1 `harbor hook <working|waiting_approval|idle|done>` (`$HARBOR_SESSION_ID` / `$HARBOR_HOOK_URL`), L2 streaming `vte` bypass parser (`OSC 7501` / `OSC 9` / `OSC 777;notify`), L3 3s idle watchdog + exit code, surfaced as sidebar/tab status dots and click-to-focus Electron desktop notifications.
- **Zero-Drift Type Contract (`harbor-protocol`)**: Rust structs auto-export TypeScript definitions via `ts-rs`.
- **CLI Control Client (`harbor-cli`)**: `harbor status`, `harbor projects ls/add/rm`, `harbor sessions ls/new/kill`, `harbor hook <state>`.

## Documentation

- [Product Roadmap & Multi-Machine Domain Model](docs/roadmap.md)
- [Visual & Desktop Design System (C3 Warm Obsidian Islands)](docs/DESIGN.md)
- [Architecture & Product Design](docs/architecture.md)
- [Daemon RPC & Binary WebSocket Protocol](docs/protocol.md)
- [Local Handoff Guide](docs/HANDOFF.md)
- [ADR 0001: Daemon & UI Decoupling](docs/adr/0001-daemon-ui-decoupling.md)
- [ADR 0002: Thin Electron Desktop Shell](docs/adr/0002-electron-desktop-shell.md)
- [ADR 0003: Warm Obsidian Islands UI & Desktop Rendering](docs/adr/0003-warm-obsidian-islands-ui-and-desktop-rendering.md)
- [Changelog](CHANGELOG.md)

## Quick Start

Prerequisites: Rust (1.88+), Node.js 22+, `pnpm`.

```bash
# 1. Install frontend dependencies
pnpm install

# 2. Start the persistent Rust daemon (Terminal 1)
cargo run -p harbor-daemon

# 3. Launch the Web workbench UI (Terminal 2)
pnpm --filter @harbor/web dev

# Or launch the Electron desktop app
pnpm --filter @harbor/desktop dev
```

## Testing & E2E

```bash
# 1. Rust unit & protocol tests
pnpm test:rust

# 2. Build daemon/CLI binaries + web dist (needed for E2E & Electron smoke)
cargo build -p harbor-daemon -p harbor-cli && pnpm build:web

# 3. Full automated E2E suite (Web + Docker Fake SSH + Docker Fake Node + Electron)
pnpm test:e2e:all

# Individual suites:
pnpm test:e2e            # Web workbench UI + Stop/Restart lifecycle
pnpm test:e2e:remote     # Docker Fake SSH (SFTP + SSH PTY + deduplicated forwards)
pnpm test:e2e:node       # Docker Fake Node (Hub <-> remote --mode node + Hub restart)
pnpm test:e2e:electron   # Electron desktop shell smoke test

# Opt-in live GLM acceptance (requires local `claude`, `codex`, and ~/.config/magpie/plugin-auth.json)
pnpm test:e2e:real-agents

# Render & export all key UI states as PNG + HTML gallery (artifacts/ui-snapshots/)
pnpm capture:ui

# Interactive Playwright UI debugger
pnpm test:e2e:ui
```

`capture:ui` saves numbered PNGs and `index.html` into `artifacts/ui-snapshots/` (override via `HARBOR_UI_SNAPSHOT_DIR`). Remote E2E runs automatically isolate SSH host discovery and OpenSSH client invocations via `HARBOR_SSH_CONFIG` and `HARBOR_SSH_CONTROL_DIR`, leaving `~/.ssh/config` and `~/.ssh/known_hosts` untouched.
