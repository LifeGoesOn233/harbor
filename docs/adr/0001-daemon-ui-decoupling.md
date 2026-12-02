# ADR 0001: Decouple `harbor-daemon` (Rust) from `harbor-ui` (Desktop Shell + React/TS)

- **Status**: Accepted (desktop shell updated from Tauri v2 to Electron in [ADR 0002](0002-electron-desktop-shell.md))
- **Date**: 2026-12-01

## Context

Harbor is an Agent-First ADE targeting Linux and macOS, centered on running multiple concurrent TUI coding agents (`claude`, `codex`, `agy`, etc.) alongside IDE-grade file preview, multi-repo Git diff review, and zero-invasion SSH/SFTP remote inspection.

We evaluated three architectural options:
1. Pure TypeScript / Electron monolith
2. Pure Rust + GPUI (`gpui-kit`) native desktop app
3. **Decoupled Rust background daemon (`harbor-daemon`) + thin Tauri v2 shell wrapping a React/TypeScript frontend (`apps/web`)**

## Decision

Adopt **Option 3**:
- All system-heavy, stateful, and long-lived concerns (POSIX PTY lifecycle, scrollback buffers, agent state detection, Git repo/worktree discovery, local/SFTP filesystem abstraction, SQLite state, ripgrep search) live in an independent Rust daemon binary (`harbor-daemon`).
- The desktop UI (`apps/desktop`) is a thin Tauri v2 wrapper around a standalone React/TypeScript SPA (`apps/web`), communicating with `harbor-daemon` over local HTTP + WebSocket (with binary frames for PTY streams).
- Cross-language data contracts live exclusively in `crates/harbor-protocol` and are exported to TypeScript via `ts-rs`.

## Consequences

### Positive
- **Zero-loss TUI session survival**: Closing, crashing, or hot-reloading the UI window never terminates running TUI agent processes.
- **Best-in-class file preview & UI velocity**: Direct access to mature web code editors, diff reviewers, Markdown/image/web previewers, and rapid UI iteration.
- **High performance & low footprint**: Rust handles concurrency, PTY I/O, SSH/SFTP multiplexing, and Git/file operations; Tauri avoids bundling Chromium/Node.
- **Future optionality**: Because `harbor-daemon` is UI-agnostic, the same daemon can serve browser sessions, a CLI (`harbor-cli`), a future native GPUI client, or even be deployed as an optional remote Linux daemon without rewriting core logic.

### Trade-offs
- Requires maintaining two build toolchains (`cargo` + `pnpm`), mitigated by `ts-rs` automated type export and unified `justfile` commands.
- Frontend terminal rendering must handle both macOS WKWebView and Linux WebKitGTK cleanly (WebGL with Canvas/DOM fallback).
