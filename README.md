# Harbor

**Harbor** is a lightweight, Agent-First **ADE (Agent Development Environment)** for Linux and macOS.

It puts TUI coding agents (`claude`, `codex`, `agy`, and any CLI harness) at the center, natively supports **single-repo, multi-repo, and bare-repo-pool worktree** project layouts without rigid directory rules, and unifies **local development with zero-invasion SSH/SFTP remote inspection & deployment**.

## Architecture

- **`harbor-daemon`** (Rust: `tokio` + `axum` + `rusqlite`): Independent persistent local background daemon owning POSIX PTYs, multi-repo Git discovery, unified Local/SFTP filesystem drivers, and TUI agent state tracking. Closing or crashing the UI never terminates running agents.
- **`harbor-protocol`** (Rust + `ts-rs`): Single source of truth for RPC/WebSocket schemas, automatically exporting TypeScript bindings into `apps/web/src/generated/`.
- **`harbor-core`** (Rust): Pure domain engine (layout-agnostic repo discovery, optional `.harbor.toml` loader, `WorkspaceFs` trait, built-in TUI presets).
- **`harbor-cli`** (Rust): Command-line interface for controlling `harbor-daemon` (and letting agents drive Harbor).
- **`apps/web`** (React + TypeScript + Vite): Four-pane workbench UI (`Left Sidebar` · `Agent TUI Stage` · `Toggleable Preview Stage` · `Right Sidebar`), runnable directly in a browser or inside Tauri.
- **`apps/desktop`** (Tauri v2): Thin macOS / Linux desktop shell bundling `apps/web` and managing `harbor-daemon`.

## Documentation

- [Architecture & Product Design](docs/architecture.md)
- [Daemon RPC & Binary WebSocket Protocol](docs/protocol.md)
- [ADR 0001: Daemon & UI Decoupling](docs/adr/0001-daemon-ui-decoupling.md)

## Quick Start (Development)

Prerequisites: Rust (1.88+), Node.js 22+, `pnpm`. On Linux, Tauri also requires `libwebkit2gtk-4.1-dev`, `libgtk-3-dev`, `librsvg2-dev`, and `libayatana-appindicator3-dev`.

```bash
# 1. Install frontend dependencies
pnpm install

# 2. Export TypeScript bindings from Rust protocol crate
pnpm run typegen

# 3. Start the Rust daemon (Terminal 1)
cargo run -p harbor-daemon

# 4. Start the Web workbench UI (Terminal 2)
pnpm --filter @harbor/web dev

# Or launch the Tauri v2 desktop shell
pnpm --filter @harbor/desktop tauri dev
```
