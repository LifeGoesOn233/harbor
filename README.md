# Harbor

**Harbor** is a lightweight, Agent-First **ADE (Agent Development Environment)** for Linux and macOS.

It puts TUI coding agents (`claude`, `codex`, `agy`, and any CLI harness) at the center, natively supports **single-repo, multi-repo, and bare-repo-pool worktree** project layouts without rigid directory rules, and unifies **local development with zero-invasion SSH/SFTP remote inspection & deployment**.

## What Works Today (Phase 1 — V0.1 MVP)

- **Decoupled Rust Daemon (`harbor-daemon`)**: Owns real POSIX PTYs (`portable-pty`) with a 2 MiB scrollback buffer, idle watchdog, and Binary WebSocket multiplexing — closing or reloading the UI never interrupts running TUI agents.
- **Four-Pane Workbench (`apps/web` + Electron `apps/desktop`)**:
  1. **Left Sidebar** (`Cmd/Ctrl+B`): Projects (auto-detecting single-repo, multi-repo, bare worktree, or plain directory), nested live PTY sessions with status dots, TUI presets, and SSH remote targets.
  2. **Agent TUI Stage**: Live `@xterm/xterm` (WebGL + automatic Canvas/DOM fallback), multi-tab & side-by-side split view, and sub-repo `cwd` picker for multi-repo projects.
  3. **Toggleable Preview Stage** (`Cmd/Ctrl+E`): Syntax-highlighted code viewer (`highlight.js`) with clickable line-range selection (`@file#L10-L25`) + **Bracketed Paste** straight into your active TUI session, plus unified multi-repo Git diff viewer (Unstaged / Staged toggle).
  4. **Right Sidebar** (`Cmd/Ctrl+J`): Environment switcher (`Local` / `.harbor.toml` SSH targets), live file tree (with quick `@ref` paste), real multi-repo Git status & diff launcher, and `.harbor.toml` commands/port forwards.
- **Zero-Drift Type Contract (`harbor-protocol`)**: Rust structs auto-export TypeScript definitions via `ts-rs`.
- **CLI Control Client (`harbor-cli`)**: `harbor status`, `harbor projects ls/add/rm`, `harbor sessions ls/new/kill`.

## Documentation

- [Architecture & Product Design](docs/architecture.md)
- [Daemon RPC & Binary WebSocket Protocol](docs/protocol.md)
- [ADR 0001: Daemon & UI Decoupling](docs/adr/0001-daemon-ui-decoupling.md)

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

## Testing & Fake SSH E2E

```bash
# 1. Rust unit & protocol tests
pnpm test:rust

# 2. Build daemon/CLI binaries + web dist (needed for E2E & Electron smoke)
cargo build -p harbor-daemon -p harbor-cli && pnpm build:web

# 3. Web UI rendering & interaction suite (isolated daemon + temp workspaces)
pnpm test:e2e

# 4. Docker Fake SSH end-to-end suite (SFTP + SSH PTY + port forwards; requires Docker)
pnpm test:e2e:remote

# 5. Real Electron shell smoke test
pnpm test:e2e:electron

# 6. Render & export all key UI states as PNG + HTML gallery (artifacts/ui-snapshots/)
pnpm capture:ui

# Interactive Playwright UI debugger
pnpm test:e2e:ui
```

`capture:ui` saves numbered PNGs and `index.html` into `artifacts/ui-snapshots/` (override via `HARBOR_UI_SNAPSHOT_DIR`). Remote E2E runs automatically isolate SSH host discovery and OpenSSH client invocations via `HARBOR_SSH_CONFIG` and `HARBOR_SSH_CONTROL_DIR`, leaving `~/.ssh/config` and `~/.ssh/known_hosts` untouched.
