# Harbor

**Harbor** is a lightweight, Agent-First **ADE (Agent Development Environment)** for Linux and macOS.

It puts TUI coding agents (`claude`, `codex`, `agy`, and any CLI harness) at the center, natively supports **single-repo, multi-repo, and bare-repo-pool worktree** project layouts without rigid directory rules, and unifies **local development with zero-invasion SSH/SFTP remote inspection & deployment**.

## What Works Today (v0.2.1 · Protocol v3)

- **Hub + Node Rust Daemon (`harbor-daemon`)**: A single binary supporting `--mode hub` (control plane, SQLite state, local PTYs, SSH/SFTP, deduplicated node clients) and `--mode node` (stateless remote worker). Owns POSIX PTYs (`portable-pty`) with a 2 MiB scrollback buffer, 4 ms / 64 KiB output coalescing, Binary WebSocket multiplexing, and Hub-restart session continuity — closing or reloading the UI never interrupts running TUI agents.
- **Per-Project Unified Workbench (`apps/web` + Thin Frameless Electron Shell `apps/desktop`)**:
  1. **Frameless Shell, Activity Rail & Command Palette**: Integrated borderless titlebar (`frame: false` on Linux/Win, `hiddenInset` on macOS), `40px` Activity Rail, `24px` bottom Status Bar (`Commands` popover for `.harbor.toml`, forwards & log tail), UI Zoom (`Cmd/Ctrl + =/-/0`), and customizable Nerd Fonts via `GET /api/fonts` (`Maple Mono NF CN` prioritized) with crisp Linux 96 DPI subpixel rendering.
  2. **Left Sidebar** (macOS: `Cmd+B`): `Projects | States | Archived` views for `Project → Session` groups, fold-only project cards, project & session Pin / Rename / Archive / Delete, live status lights, and `Alt+A` approval jump.
  3. **Unified Multi-Tab & Free Split Stage**: Portal keep-alive `@xterm/xterm` (`Safe WebGL` + automatic DOM fallback + Alt-Screen `SIGWINCH` repaint, per-session Find in Terminal, 10 color themes + ligatures) alongside File/Diff tabs in freely splittable horizontal/vertical panes with drag-to-split, non-destructive tab closing, and VS Code-style single-click preview / double-click pinned tabs.
  4. **CodeMirror 6 Preview, Diff & Review (macOS: `Cmd+E`)**: Lifted single-row pane actions (`To TUI`, `Edit`, `Annotate`, `Copy`), `@codemirror/merge` per-file collapsible Diff (`Unified | Split`), Git line gutter markers, clickable line selection & inline review annotations pasted via **Bracketed Paste**, plus GFM Markdown + image lightbox, JSON Tree, and SVG views.
  5. **Right Context Explorer** (macOS: `Cmd+J`): Session-bound `Files`, multi-repo `Git` (Stage / Unstage / Discard / Commit, branches, Recent Commits diff, Fetch / Pull / Push), and `TODO` (`TODO.md` checklist toggles & `To TUI`), remaining browsable even when a Session is `stopped`.
- **Seamless Local + Remote Targets (SSH/SFTP + Harbor Node)**: OpenSSH config host discovery & SSH command parser (`SshTargetPicker`), SFTP file browsing (`russh-sftp` over `ssh -T -s sftp` + `ControlMaster`), interactive SSH PTYs, target-deduplicated `ssh -N -L` port forwards, remote `OSC` auto-rename, and persistent remote `harbor-daemon --mode node` workers (`docker/dev-remote/` included for local dev testing).
- **Session status & notifications**: Hooks and structured OSC 7501 distinguish working turns, human requests and outcomes; ordinary terminal activity does not resolve a request. Per-client unread results survive idle, and a reconnecting Hub restores the Remote Node snapshot.
- **Zero-Drift Type Contract (`harbor-protocol`)**: Rust structs auto-export TypeScript definitions via `ts-rs`.
- **CLI Control Client (`harbor-cli`)**: `harbor status`, `harbor projects ls/add/rm`, `harbor sessions ls/new/kill`, `harbor hook <state>`.

## Using the Linux release archive

Verify the accompanying checksum with `sha256sum -c harbor-v0.2.1-linux-x64.tar.gz.sha256`, then extract the archive. Run `./harbor-daemon` to start a local Hub and `./harbor status` to inspect it. To open the desktop workbench, run `electron apps/desktop/electron/main.mjs` from the extracted directory with Electron 45 installed. Keep the directory structure intact; Electron is not bundled.

## Next steps

The Phase 1 follow-up fixes are documented in [the changelog](CHANGELOG.md). Architecture review precedes Phase 2; persistent task drafts, handoff and exact resume remain future work.

See the [ordered checklist](TODO.md) and [behavioral baseline](docs/e2e-baseline.md) for acceptance criteria. In the current worktree the command palette and Quick Open use `Ctrl+Shift+K` and `Ctrl+Shift+O` on Linux/Windows, or `Cmd+K` and `Cmd+P` on macOS. See **Settings → Shortcuts** for the full list.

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

### Connect a Mac desktop to a Linux Hub

Start the Hub on Linux, then keep an SSH tunnel open on the Mac. This example assumes the Hub listens on port 4747 on Linux.

```bash
ssh -NT -o ExitOnForwardFailure=yes -L 127.0.0.1:14747:127.0.0.1:4747 user@linux-host
```

In the Mac checkout, build and start the desktop client. Remote mode uses Linux paths for projects and sessions. If the tunnel disconnects, the client can retry the same Hub.

```bash
pnpm build:web
HARBOR_REMOTE_HUB=1 HARBOR_PORT=14747 pnpm start:desktop
```

## Testing & E2E

```bash
# 1. Rust unit & protocol tests
pnpm test:rust

# 2. Build daemon/CLI binaries + web dist (needed for E2E & Electron smoke)
cargo build -p harbor-daemon -p harbor-cli && pnpm build:web

# 3. Full automated E2E suite (Web + Docker Fake SSH + Docker Fake Node + Electron)
pnpm test:e2e:all

# Right-edge composition and PTY input (separate from the four suites; not a native IME test)
pnpm exec playwright test --project=ime-right-edge

# Individual suites:
pnpm test:e2e            # Web workbench UI + Stop/Restart lifecycle
pnpm test:e2e:remote     # Docker Fake SSH (SFTP + SSH PTY + deduplicated forwards)
pnpm test:e2e:node       # Docker Fake Node (Hub <-> remote --mode node + Hub restart)
pnpm test:e2e:electron   # Electron desktop shell smoke test

# Opt-in live GLM acceptance (requires local `claude`, `codex`, and ~/.config/magpie/plugin-auth.json)
pnpm test:e2e:real-agents

# Render & export all key UI states as PNG + HTML gallery (artifacts/ui-snapshots/)
pnpm capture:ui

# Linux only: explicitly open Electron on your desktop for native IME/window-manager checks
HARBOR_E2E_NATIVE_DESKTOP=1 pnpm test:e2e:electron

# Interactive Playwright UI debugger (opens the debugger window)
pnpm test:e2e:ui
```

On Linux, automated Electron smoke tests and captures use Chromium’s headless Ozone platform: they render the production BrowserWindow without connecting to your desktop display or requiring Xvfb. This does not validate OS candidate windows, native window focus, or compositor-specific rendering. Use the native opt-in above for those checks. Other platforms retain the native Electron window.

`capture:ui` saves numbered PNGs and `index.html` into `artifacts/ui-snapshots/` (override via `HARBOR_UI_SNAPSHOT_DIR`). Remote E2E runs automatically isolate SSH host discovery and OpenSSH client invocations via `HARBOR_SSH_CONFIG` and `HARBOR_SSH_CONTROL_DIR`, leaving `~/.ssh/config` and `~/.ssh/known_hosts` untouched.

Project 动物图标取自 [Twemoji v14.0.2](https://github.com/twitter/twemoji/tree/v14.0.2/assets/72x72)，© Twitter, Inc. 和其他贡献者，采用 [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) 授权。应用内附原始 PNG，可离线使用。
