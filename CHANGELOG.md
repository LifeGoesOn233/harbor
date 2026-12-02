# Changelog

All notable changes to Harbor are documented in this file.

## [0.1.0] - 2026-12-02

Initial **MVP (`v0.1.0`)** release of Harbor — Agent-First ADE (Agent Development Environment) for Linux and macOS.

### Highlights

- **Decoupled Rust Daemon (`harbor-daemon`) + `harbor` CLI**:
  - Owns POSIX PTYs (`portable-pty`) with 2 MiB scrollback replay, 4 ms / 64 KiB output coalescing, and clean SIGTERM/SIGINT session & tunnel teardown.
  - Persistent SQLite project registry supporting zero-constraint directory auto-discovery (plain folder, single Git repo, multi-repo folder, bare-repo worktrees via `.git` + `commondir`).
  - Type-safe Rust ↔ TypeScript contract generated via `ts-rs` (`crates/harbor-protocol` → `apps/web/src/generated/`).
- **Four-Pane Agent Workbench (`@harbor/web` + Thin Electron Shell `@harbor/desktop`)**:
  - Keep-Alive terminal pool with WebGL LRU context leasing (max 6 concurrent WebGL contexts, automatic DOM fallback) and side-by-side split view.
  - Syntax-highlighted file preview (`highlight.js`) with UTF-8 char-boundary-safe 512 KiB truncation, line/range selection (`@file#L10-L25`), and **Bracketed Paste** (`To TUI`).
  - Concurrent multi-repo Git status (`porcelain=v2`) & unified diff viewer with Unstaged/Staged toggling and synthesized diffs for untracked files.
- **Zero-Invasion Remote Workspaces (SSH + SFTP + Port Forwards)**:
  - OpenSSH host discovery (`~/.ssh/config` or `$HARBOR_SSH_CONFIG`), SFTP file browsing (`russh-sftp` over `ssh -T -s sftp` + `ControlMaster`), remote SSH PTYs, `.harbor.toml` remote commands, and lifecycle-managed `ssh -N -L` port forwards.
- **Three-Layer Agent State Machine & Native Notifications**:
  - L1 `harbor hook <working|waiting_approval|idle|done>` CLI endpoint + `$HARBOR_SESSION_ID` / `$HARBOR_HOOK_URL` env injection.
  - L2 streaming `vte` bypass parser for `OSC 7501`, `OSC 9`, and `OSC 777;notify`.
  - L3 3s output idle watchdog + exit code state tracking, surfaced as sidebar/tab status lights and native Electron click-to-focus desktop notifications.
- **Playwright + Docker Fake SSH E2E & Visual Snapshot Suite**:
  - Cross-stack automated E2E suites for Web workbench, Docker Fake SSH (`SFTP` / `SSH PTY` / port forwards), real Electron shell, plus `pnpm capture:ui` visual gallery rendering.

### Deferred to Next Phase

- Bare Repo Pool management UI & API (`clone --bare`, `fetch --all --prune`, `worktree add/remove`).
- Visual UI redesign & frontend optimization pass (CodeMirror 6 / `@pierre/diffs` diff annotations, bundle code-splitting, virtualized preview).
